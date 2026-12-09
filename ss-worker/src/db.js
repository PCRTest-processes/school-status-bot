// Cloudflare D1 database adapter for school-status-bot.
//
// Provides transparent SQLite-backed storage for all bot operations, upgrading
// daily write quotas from KV's 1,000 writes/day to D1's 100,000 writes/day,
// daily read quotas to 5,000,000 reads/day, and storage to 5 GB for free.
//
// Automatically falls back to STATUS_KV for legacy keys not yet migrated,
// ensuring zero-downtime backward compatibility.

// Per database binding, not per module: a single flag meant a second binding
// (tests, or a preview environment) never got its table created.
const _kvTableEnsured = new WeakSet();

/**
 * Ensures the kv_store table exists in D1 SQLite.
 */
export async function ensureKvTable(db) {
  if (!db || _kvTableEnsured.has(db)) return;
  try {
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS kv_store (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        expires_at INTEGER
      )
    `).run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_kv_store_expires ON kv_store(expires_at)').run();
    _kvTableEnsured.add(db);
    await repairTtlLostRows(db);
  } catch (err) {
    console.error('ensureKvTable error:', err);
  }
}

// Keys that are only ever written with a TTL. The KV→D1 read fallback used to
// copy such values into D1 with no expiry, so a cooldown or a cache copied
// that way never expired (a copied context-hook cooldown would block that hook
// for good). Any row of these families with no expiry is one of those copies:
// dropping it just means the next reader refetches. Runs once per database.
export const TTL_ONLY_KEY_PREFIXES = [
  'analytics_sql_cache', 'aqi_cache', 'news_signal_cache', 'district_status_cache',
  'email_hook_seen:', 'statuspage_error_dm', 'context_hook_cooldown:', 'kv_usage_cache',
  'bge_outage_cache', 'pepco_outage_cache', 'pe_outage_cache', 'cf_deployments_cache',
  'guild_names_cache', 'chart_incidents_cache', 'snowfall_forecast_cache',
  'observed_snowfall_cache', 'storm_workflow_active', 'weather_alerts_cache'
];
// Kept in its own table so the marker never shows up as stored data (lists,
// backups, /mydata, the owner stats).
const TTL_REPAIR_MARKER = 'ttl_repair_v1';

async function repairTtlLostRows(db) {
  try {
    await db.prepare('CREATE TABLE IF NOT EXISTS kv_migrations (name TEXT PRIMARY KEY, done_at INTEGER)').run();
    const done = await db.prepare('SELECT 1 AS ok FROM kv_migrations WHERE name = ?').bind(TTL_REPAIR_MARKER).first();
    if (done) return;
    for (const prefix of TTL_ONLY_KEY_PREFIXES) {
      await db.prepare('DELETE FROM kv_store WHERE expires_at IS NULL AND substr(key, 1, ?) = ?')
        .bind(prefix.length, prefix).run();
    }
    await db.prepare('INSERT INTO kv_migrations (name, done_at) VALUES (?, ?) ON CONFLICT(name) DO NOTHING')
      .bind(TTL_REPAIR_MARKER, Date.now()).run();
  } catch (err) {
    console.error('TTL repair failed:', err);
  }
}

/**
 * Creates a KV-compatible adapter backed by Cloudflare D1 (SQLite).
 *
 * @param {object} db - Cloudflare D1 database binding (env.DB)
 * @param {object} [fallbackKv] - Legacy Cloudflare KV namespace (env.STATUS_KV)
 * @returns {object} An object implementing get, put, delete, and list
 */
export function createD1KvAdapter(db, fallbackKv = null) {
  return {
    async get(key, options = {}) {
      if (!key) return null;
      try {
        await ensureKvTable(db);
        const nowSec = Math.floor(Date.now() / 1000);
        const row = await db.prepare(
          'SELECT value, expires_at FROM kv_store WHERE key = ?'
        ).bind(String(key)).first();

        if (row) {
          if (row.expires_at != null && Number(row.expires_at) <= nowSec) {
            return null;
          }
          const val = row.value;
          if (options === 'json' || options?.type === 'json') {
            try { return JSON.parse(val); } catch { return null; }
          }
          return val;
        }
      } catch (err) {
        console.error('D1 get error:', err);
      }

      // A key still only in the legacy KV namespace is served from there, and
      // stays there until it is next written (writes land in D1). It is not
      // copied across on read: KV's get() doesn't report the key's expiry, so
      // a copy had none, and every cache and cooldown copied that way became
      // permanent.
      if (fallbackKv && typeof fallbackKv.get === 'function') {
        const fallbackVal = await fallbackKv.get(key, options);
        if (fallbackVal !== null && fallbackVal !== undefined) {
          return fallbackVal;
        }
      }

      return null;
    },

    async put(key, value, options = {}) {
      if (!key) return;
      await ensureKvTable(db);
      let expiresAt = null;
      const nowSec = Math.floor(Date.now() / 1000);
      if (options?.expirationTtl) {
        expiresAt = nowSec + Number(options.expirationTtl);
      } else if (options?.expiration) {
        expiresAt = Number(options.expiration);
      }

      const valStr = typeof value === 'string' ? value : JSON.stringify(value);

      try {
        await db.prepare(
          `INSERT INTO kv_store (key, value, expires_at)
           VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET
             value = excluded.value,
             expires_at = excluded.expires_at`
        ).bind(String(key), valStr, expiresAt).run();
      } catch (err) {
        console.error('D1 put error:', err);
        if (fallbackKv && typeof fallbackKv.put === 'function') {
          await fallbackKv.put(key, value, options);
        }
      }
    },

    async delete(key) {
      if (!key) return;
      await ensureKvTable(db);
      try {
        await db.prepare('DELETE FROM kv_store WHERE key = ?').bind(String(key)).run();
      } catch (err) {
        console.error('D1 delete error:', err);
      }
      if (fallbackKv && typeof fallbackKv.delete === 'function') {
        try { await fallbackKv.delete(key); } catch {}
      }
    },

    // Pages through D1 and the legacy KV namespace together. Every page used
    // to report list_complete: true and ignore the cursor, so callers that
    // follow cursors (backups, purges, calendar listings, departed-server
    // cleanup) silently never saw anything past the first 1,000 keys. The
    // cursor now carries both sides' positions. A key present in both stores
    // can be listed twice across pages; every caller tolerates that.
    async list(options = {}) {
      await ensureKvTable(db);
      const prefix = options.prefix || '';
      const limit = Math.min(Number(options.limit) || 1000, 1000);
      const nowSec = Math.floor(Date.now() / 1000);
      const state = decodeListCursor(options.cursor);

      const keys = [];
      const seen = new Set();
      if (!state.dd) {
        try {
          const stmt = db.prepare(
            `SELECT key FROM kv_store
             WHERE substr(key, 1, ?) = ?
               AND key > ?
               AND (expires_at IS NULL OR expires_at > ?)
             ORDER BY key
             LIMIT ?`
          ).bind(prefix.length, prefix, state.d, nowSec, limit + 1);
          const res = await stmt.all();
          const rows = res && Array.isArray(res.results) ? res.results : [];
          const page = rows.slice(0, limit);
          for (const r of page) {
            keys.push({ name: r.key });
            seen.add(r.key);
          }
          if (rows.length > limit && page.length) {
            state.d = page[page.length - 1].key;
          } else {
            state.dd = true;
          }
        } catch (err) {
          console.error('D1 list error:', err);
          state.dd = true;
        }
      }

      if (!state.kd && fallbackKv && typeof fallbackKv.list === 'function') {
        try {
          const fbOpts = { limit };
          if (options.prefix) fbOpts.prefix = options.prefix;
          if (state.k) fbOpts.cursor = state.k;
          const fbRes = await fallbackKv.list(fbOpts);
          for (const k of (fbRes && Array.isArray(fbRes.keys)) ? fbRes.keys : []) {
            if (!seen.has(k.name)) {
              keys.push(k);
              seen.add(k.name);
            }
          }
          if (fbRes && fbRes.list_complete === false && fbRes.cursor) {
            state.k = fbRes.cursor;
          } else {
            state.kd = true;
          }
        } catch {
          state.kd = true;
        }
      } else {
        state.kd = true;
      }

      const complete = state.dd && state.kd;
      return complete
        ? { keys, list_complete: true }
        : { keys, list_complete: false, cursor: encodeListCursor(state) };
    },

    // The legacy namespace, for one-off migrations that must read it directly.
    _fallback: fallbackKv
  };
}

/**
 * Initializes the environment storage. When env.DB is present, replaces
 * env.STATUS_KV with the D1 adapter.
 *
 * @param {object} env - Cloudflare Worker environment object
 * @returns {object} The environment object
 */
export function initEnv(env) {
  if (env && env.DB && !env._d1_wrapped) {
    env.STATUS_KV = createD1KvAdapter(env.DB, env.STATUS_KV);
    env._d1_wrapped = true;
  }
  return env;
}

// Combined D1 + KV list position. Exported for tests.
export function encodeListCursor(state) {
  return btoa(encodeURIComponent(JSON.stringify(state)));
}

export function decodeListCursor(cursor) {
  const fresh = { d: '', dd: false, k: '', kd: false };
  if (!cursor) return fresh;
  try {
    const s = JSON.parse(decodeURIComponent(atob(String(cursor))));
    return {
      d: typeof s.d === 'string' ? s.d : '',
      dd: !!s.dd,
      k: typeof s.k === 'string' ? s.k : '',
      kd: !!s.kd
    };
  } catch {
    return fresh;
  }
}

// --- Atomic list/map updates ---
//
// Subscriber lists are one JSON value per server, updated read-modify-write:
// two members clicking 🔔 at the same moment both read the old list and the
// second write erased the first subscription. With D1 bound, each change is
// one SQL statement instead, so SQLite applies them one after the other. These
// return null without D1, and callers fall back to read-modify-write.

// A key still only in the legacy KV namespace is moved into D1 first, or the
// statement would start a fresh list and drop everyone already on it. These
// keys have no TTL, so nothing is lost by copying.
async function migrateKeyToD1(env, key) {
  const db = env.DB;
  const row = await db.prepare('SELECT 1 AS ok FROM kv_store WHERE key = ?').bind(key).first();
  if (row) return;
  const legacy = env.STATUS_KV && env.STATUS_KV._fallback;
  if (!legacy || typeof legacy.get !== 'function') return;
  const val = await legacy.get(key);
  if (val === null || val === undefined) return;
  await db.prepare('INSERT INTO kv_store (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING')
    .bind(key, typeof val === 'string' ? val : JSON.stringify(val)).run();
}

async function readJsonFromD1(db, key) {
  const row = await db.prepare('SELECT value FROM kv_store WHERE key = ?').bind(key).first();
  if (!row) return null;
  try { return JSON.parse(row.value); } catch { return null; }
}

// Adds `item` to the JSON array at `key` unless present or the list holds
// `max` entries already. Returns the list afterwards, or null without D1.
export async function atomicListAdd(env, key, item, max) {
  if (!env || !env.DB) return null;
  await ensureKvTable(env.DB);
  await migrateKeyToD1(env, key);
  await env.DB.prepare(
    `INSERT INTO kv_store (key, value) VALUES (?1, json_array(?2))
     ON CONFLICT(key) DO UPDATE SET value = CASE
       WHEN EXISTS (SELECT 1 FROM json_each(kv_store.value) WHERE json_each.value = ?2) THEN kv_store.value
       WHEN json_array_length(kv_store.value) >= ?3 THEN kv_store.value
       ELSE json_insert(kv_store.value, '$[#]', ?2) END`
  ).bind(key, String(item), Number(max)).run();
  const list = await readJsonFromD1(env.DB, key);
  return Array.isArray(list) ? list : [];
}

export async function atomicListRemove(env, key, item) {
  if (!env || !env.DB) return null;
  await ensureKvTable(env.DB);
  await migrateKeyToD1(env, key);
  await env.DB.prepare(
    `UPDATE kv_store SET value = (
       SELECT json_group_array(j.value) FROM json_each(kv_store.value) AS j WHERE j.value != ?2
     ) WHERE key = ?1`
  ).bind(key, String(item)).run();
  const list = await readJsonFromD1(env.DB, key);
  return Array.isArray(list) ? list : [];
}

// Sets (or, with value null, removes) one field of the JSON object at `key`.
// Returns the object afterwards, or null without D1.
export async function atomicMapSet(env, key, field, value) {
  if (!env || !env.DB) return null;
  await ensureKvTable(env.DB);
  await migrateKeyToD1(env, key);
  const path = `$."${String(field).replace(/"/g, '')}"`;
  if (value === null || value === undefined) {
    await env.DB.prepare('UPDATE kv_store SET value = json_remove(value, ?2) WHERE key = ?1')
      .bind(key, path).run();
  } else {
    await env.DB.prepare(
      `INSERT INTO kv_store (key, value) VALUES (?1, json_object(?3, ?4))
       ON CONFLICT(key) DO UPDATE SET value = json_set(kv_store.value, ?2, ?4)`
    ).bind(key, path, String(field).replace(/"/g, ''), String(value)).run();
  }
  const obj = await readJsonFromD1(env.DB, key);
  return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {};
}

/**
 * Formats byte counts into human-readable strings.
 */
export function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * Queries D1 for database stats (total keys and approximate storage used).
 *
 * @param {object} db - Cloudflare D1 database binding
 * @returns {Promise<object|null>} Stats object or null if unavailable
 */
export async function getD1Stats(db) {
  if (!db) return null;
  try {
    await ensureKvTable(db);
    const row = await db.prepare(
      'SELECT count(*) AS total_keys, coalesce(sum(length(value)), 0) AS total_bytes FROM kv_store'
    ).first();

    let statusCount = 0;
    let weatherCount = 0;
    let emailCount = 0;
    try {
      const sRow = await db.prepare('SELECT count(*) AS cnt FROM status_history').first();
      statusCount = Number(sRow?.cnt || 0);
    } catch {}
    try {
      const wRow = await db.prepare('SELECT count(*) AS cnt FROM weather_events').first();
      weatherCount = Number(wRow?.cnt || 0);
    } catch {}
    try {
      const eRow = await db.prepare('SELECT count(*) AS cnt FROM emails').first();
      emailCount = Number(eRow?.cnt || 0);
    } catch {}

    return {
      configured: true,
      ok: true,
      totalKeys: Number(row?.total_keys || 0),
      totalBytes: Number(row?.total_bytes || 0),
      statusCount,
      weatherCount,
      emailCount
    };
  } catch (err) {
    return {
      configured: true,
      ok: false,
      error: err && err.message ? err.message : String(err)
    };
  }
}

/**
 * Formats a percentage with up to specified decimals (default 7).
 * Accurately represents fractions down to 0.0000001%.
 */
export function formatPrecisePercent(value, max, decimals = 7) {
  const val = Number(value) || 0;
  const total = Number(max) || 0;
  if (total <= 0 || val <= 0) return (0).toFixed(decimals) + '%';
  const pct = (val / total) * 100;
  return `${pct.toFixed(decimals)}%`;
}

function commas(n) {
  return String(Math.round(Number(n) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function filledCount(value, max, segments = 20) {
  return Math.min(segments, Math.max(0, Math.round(((Number(value) || 0) / (Number(max) || 1)) * segments)));
}

function barFromFilled(filled, segments = 20) {
  const f = Math.max(0, Math.min(segments, filled));
  return '`' + '■'.repeat(f) + ' '.repeat(segments - f) + '`';
}

function easternResetLabel(now) {
  const d = new Date(now);
  const nextUtcMidnight = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 0, 0);
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short'
  }).format(nextUtcMidnight);
}

/**
 * Formats D1 database stats with visual progress bars and precise percentage (up to 0.0000001%).
 *
 * @param {object} stats - Stats returned by getD1Stats
 * @param {object} [usage] - Cloudflare analytics usage (reads, writes, etc.)
 * @param {number} [now] - Current timestamp
 * @returns {string} Formatted markdown text
 */
export function buildD1Section(stats, usage = null, now = Date.now()) {
  if (!stats) return 'D1 database not bound.';
  if (!stats.ok) return `⚠️ D1 error: ${stats.error}`;

  const storageBytes = 5 * 1024 * 1024 * 1024; // 5 GB
  const storagePct = formatPrecisePercent(stats.totalBytes, storageBytes, 7);

  const items = [];
  if (stats.statusCount != null && stats.statusCount > 0) items.push(`${stats.statusCount} status changes`);
  if (stats.weatherCount != null && stats.weatherCount > 0) items.push(`${stats.weatherCount} weather alerts`);
  if (stats.emailCount != null && stats.emailCount > 0) items.push(`${stats.emailCount} emails`);
  const details = items.length ? ` (${items.join(' · ')})` : '';

  const writesUsed = Number(usage?.writes) || 0;
  const readsUsed = Number(usage?.reads) || 0;
  const writesLimit = 100000;
  const readsLimit = 5000000;

  const writesPct = formatPrecisePercent(writesUsed, writesLimit, 7);
  const readsPct = formatPrecisePercent(readsUsed, readsLimit, 7);

  const writeDot = (writesUsed / writesLimit) >= 0.9 ? '🔴' : (writesUsed / writesLimit) >= 0.7 ? '🟡' : '🟢';
  const readDot = (readsUsed / readsLimit) >= 0.9 ? '🔴' : (readsUsed / readsLimit) >= 0.7 ? '🟡' : '🟢';
  const storageDot = (stats.totalBytes / storageBytes) >= 0.9 ? '🔴' : (stats.totalBytes / storageBytes) >= 0.7 ? '🟡' : '🟢';

  return `🟢 **Active Storage Engine** — \`school-status-db\`\n` +
    `• **Active Records:** ${stats.totalKeys.toLocaleString()} keys${details}\n` +
    `• **Free-Plan Daily Budget (100,000 / day writes · 5,000,000 / day reads · resets ${easternResetLabel(now)}):**\n\n` +
    `${writeDot} ✍️ **Daily Writes** — ${commas(writesUsed)} / ${commas(writesLimit)} / day · ${writesPct}\n` +
    `${barFromFilled(filledCount(writesUsed, writesLimit))}\n` +
    `${readDot} 📖 **Daily Reads** — ${commas(readsUsed)} / ${commas(readsLimit)} / day · ${readsPct}\n` +
    `${barFromFilled(filledCount(readsUsed, readsLimit))}\n` +
    `${storageDot} 💾 **Storage Used** — ${formatBytes(stats.totalBytes)} / 5 GB · ${storagePct}\n` +
    `${barFromFilled(filledCount(stats.totalBytes, storageBytes))}\n\n` +
    `> All status changes, weather delays, emails, and bot operations store in Cloudflare D1.`;
}

/**
 * Ensures status history and weather events tables exist in D1 SQLite.
 */
export async function ensureStatusTables(db) {
  if (!db) return;
  try {
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS status_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        district_id TEXT NOT NULL DEFAULT 'hcpss',
        status_key TEXT,
        status_text TEXT,
        status_date TEXT,
        timestamp INTEGER NOT NULL,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      )
    `).run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_status_history_district_ts ON status_history(district_id, timestamp DESC)').run();

    await db.prepare(`
      CREATE TABLE IF NOT EXISTS weather_events (
        id TEXT PRIMARY KEY,
        event TEXT NOT NULL,
        severity TEXT,
        headline TEXT,
        description TEXT,
        zone TEXT,
        county TEXT,
        effective INTEGER,
        expires INTEGER,
        timestamp INTEGER NOT NULL,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      )
    `).run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_weather_events_ts ON weather_events(timestamp DESC)').run();
  } catch (err) {
    console.error('ensureStatusTables error:', err);
  }
}

/**
 * Records an HCPSS or neighboring district status change into D1 SQLite.
 */
export async function recordStatusToD1(db, { districtId = 'hcpss', statusKey = '', statusText = '', statusDate = '', timestamp = Date.now() }) {
  if (!db) return;
  try {
    await ensureStatusTables(db);
    await db.prepare(`
      INSERT INTO status_history (district_id, status_key, status_text, status_date, timestamp)
      VALUES (?, ?, ?, ?, ?)
    `).bind(
      String(districtId || 'hcpss'),
      String(statusKey || ''),
      String(statusText || ''),
      String(statusDate || ''),
      Number(timestamp) || Date.now()
    ).run();
  } catch (err) {
    console.error('recordStatusToD1 error:', err);
  }
}

/**
 * Records an NWS weather alert or weather delay notice into D1 SQLite.
 */
export async function recordWeatherEventToD1(db, { id, event, severity = '', headline = '', description = '', zone = '', county = '', effective = 0, expires = 0, timestamp = Date.now() }) {
  if (!db || !id) return;
  try {
    await ensureStatusTables(db);
    await db.prepare(`
      INSERT INTO weather_events (id, event, severity, headline, description, zone, county, effective, expires, timestamp)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        event = excluded.event,
        severity = excluded.severity,
        headline = excluded.headline,
        description = excluded.description,
        zone = excluded.zone,
        county = excluded.county,
        effective = excluded.effective,
        expires = excluded.expires,
        timestamp = excluded.timestamp
    `).bind(
      String(id),
      String(event || 'Weather Alert'),
      String(severity || ''),
      String(headline || ''),
      String(description || ''),
      String(zone || ''),
      String(county || ''),
      Number(effective) || 0,
      Number(expires) || 0,
      Number(timestamp) || Date.now()
    ).run();
  } catch (err) {
    console.error('recordWeatherEventToD1 error:', err);
  }
}

/**
 * Retrieves recorded status history events from D1 SQLite.
 */
export async function getStatusHistoryFromD1(db, districtId = 'hcpss', limit = 20) {
  if (!db) return [];
  try {
    await ensureStatusTables(db);
    const res = await db.prepare(`
      SELECT id, district_id, status_key, status_text, status_date, timestamp, created_at
      FROM status_history
      WHERE district_id = ?
      ORDER BY timestamp DESC
      LIMIT ?
    `).bind(String(districtId || 'hcpss'), Math.min(Number(limit) || 20, 100)).all();
    return (res && Array.isArray(res.results)) ? res.results : [];
  } catch (err) {
    console.error('getStatusHistoryFromD1 error:', err);
    return [];
  }
}

/**
 * Retrieves recorded weather events from D1 SQLite.
 */
export async function getWeatherEventsFromD1(db, limit = 20) {
  if (!db) return [];
  try {
    await ensureStatusTables(db);
    const res = await db.prepare(`
      SELECT id, event, severity, headline, description, zone, county, effective, expires, timestamp, created_at
      FROM weather_events
      ORDER BY timestamp DESC
      LIMIT ?
    `).bind(Math.min(Number(limit) || 20, 100)).all();
    return (res && Array.isArray(res.results)) ? res.results : [];
  } catch (err) {
    console.error('getWeatherEventsFromD1 error:', err);
    return [];
  }
}

/**
 * Ensures the emails archive table exists in D1 SQLite.
 */
export async function ensureEmailsTable(db) {
  if (!db) return;
  try {
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS emails (
        id TEXT,
        guild_id TEXT,
        subject TEXT,
        body TEXT,
        channel_id TEXT,
        message_id TEXT,
        ts INTEGER,
        url TEXT,
        image_url TEXT,
        ai_summary TEXT,
        PRIMARY KEY (id, guild_id)
      )
    `).run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_emails_guild_ts ON emails(guild_id, ts DESC)').run();
  } catch (err) {
    console.error('ensureEmailsTable error:', err);
  }
}

/**
 * Records an incoming school announcement email into the D1 archive.
 */
export async function recordEmailToD1(db, { id, guildId, subject, body, channelId, messageId, ts, url, imageUrl, aiSummary }) {
  if (!db || !id || !guildId) return;
  try {
    await ensureEmailsTable(db);
    await db.prepare(`
      INSERT INTO emails (id, guild_id, subject, body, channel_id, message_id, ts, url, image_url, ai_summary)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id, guild_id) DO UPDATE SET
        subject = excluded.subject,
        body = excluded.body,
        channel_id = excluded.channel_id,
        message_id = excluded.message_id,
        ts = excluded.ts,
        url = excluded.url,
        image_url = excluded.image_url,
        ai_summary = excluded.ai_summary
    `).bind(
      String(id),
      String(guildId),
      String(subject || ''),
      String(body || ''),
      channelId ? String(channelId) : null,
      messageId ? String(messageId) : null,
      Number(ts) || Date.now(),
      url ? String(url) : null,
      imageUrl ? String(imageUrl) : null,
      aiSummary ? String(aiSummary) : null
    ).run();
  } catch (err) {
    console.error('recordEmailToD1 error:', err);
  }
}

/**
 * Searches the D1 email archive for matching subjects or content.
 */
export async function searchEmailsInD1(db, guildId, query, limit = 5) {
  if (!db || !query) return [];
  try {
    await ensureEmailsTable(db);
    const searchPattern = `%${String(query).trim()}%`;
    const lim = Math.min(Number(limit) || 5, 20);

    if (guildId) {
      const res = await db.prepare(`
        SELECT id, subject, body, channel_id, message_id, ts, url, image_url, ai_summary
        FROM emails
        WHERE guild_id = ? AND (subject LIKE ? OR body LIKE ?)
        ORDER BY ts DESC
        LIMIT ?
      `).bind(String(guildId), searchPattern, searchPattern, lim).all();
      if (res && Array.isArray(res.results) && res.results.length > 0) {
        return res.results;
      }
    }

    // Fallback: search any stored announcements
    const fallbackRes = await db.prepare(`
      SELECT id, subject, body, channel_id, message_id, ts, url, image_url, ai_summary
      FROM emails
      WHERE subject LIKE ? OR body LIKE ?
      ORDER BY ts DESC
      LIMIT ?
    `).bind(searchPattern, searchPattern, lim).all();
    return (fallbackRes && Array.isArray(fallbackRes.results)) ? fallbackRes.results : [];
  } catch (err) {
    console.error('searchEmailsInD1 error:', err);
    return [];
  }
}

/**
 * Fetches announcement email statistics for the Analytics tab.
 */
export async function getEmailStats(db, guildId) {
  if (!db || !guildId) return { total: 0, past7Days: 0, past30Days: 0 };
  try {
    await ensureEmailsTable(db);
    const now = Date.now();
    const sevenDaysAgo = now - (7 * 24 * 60 * 60 * 1000);
    const thirtyDaysAgo = now - (30 * 24 * 60 * 60 * 1000);
    const res = await db.prepare(`
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN ts >= ? THEN 1 ELSE 0 END) AS past_7_days,
        SUM(CASE WHEN ts >= ? THEN 1 ELSE 0 END) AS past_30_days
      FROM emails
      WHERE guild_id = ?
    `).bind(sevenDaysAgo, thirtyDaysAgo, String(guildId)).first();
    return {
      total: Number(res?.total || 0),
      past7Days: Number(res?.past_7_days || 0),
      past30Days: Number(res?.past_30_days || 0)
    };
  } catch (err) {
    console.error('getEmailStats error:', err);
    return { total: 0, past7Days: 0, past30Days: 0 };
  }
}
