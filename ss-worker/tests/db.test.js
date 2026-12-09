import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  createD1KvAdapter,
  initEnv,
  getD1Stats,
  buildD1Section,
  formatBytes,
  formatPrecisePercent,
  recordEmailToD1,
  searchEmailsInD1,
  getEmailStats,
  recordStatusToD1,
  recordWeatherEventToD1,
  getStatusHistoryFromD1,
  getWeatherEventsFromD1,
  ensureKvTable,
  atomicListAdd,
  atomicListRemove,
  atomicMapSet
} from '../src/db.js';
import { createSqliteD1 } from './_sqlite_d1.js';
import { setSubscriber, getSubscribers } from '../src/subscriptions.js';

test('atomic list/map helpers apply each change in one statement (no lost updates)', async (t) => {
  const d1 = await createSqliteD1();
  if (!d1) return t.skip('node:sqlite unavailable');
  const legacy = createMockKv({ 'dm_subscribers:g1': JSON.stringify(['old']) });
  const env = { DB: d1, STATUS_KV: legacy };
  initEnv(env);

  // Two "simultaneous" subscribes: both land, and the legacy KV list is kept.
  await Promise.all([setSubscriber(env, 'g1', 'a', true), setSubscriber(env, 'g1', 'b', true)]);
  assert.deepEqual((await getSubscribers(env, 'g1')).sort(), ['a', 'b', 'old']);

  // Idempotent add, then remove.
  assert.deepEqual(await atomicListAdd(env, 'dm_subscribers:g1', 'a', 500), ['old', 'a', 'b']);
  assert.deepEqual(await atomicListRemove(env, 'dm_subscribers:g1', 'old'), ['a', 'b']);
  // The cap holds.
  assert.deepEqual(await atomicListAdd(env, 'dm_subscribers:g1', 'c', 2), ['a', 'b']);

  assert.deepEqual(await atomicMapSet(env, 'school_subs:g1', '123', 'Centennial'), { 123: 'Centennial' });
  assert.deepEqual(await atomicMapSet(env, 'school_subs:g1', '456', 'Howard'), { 123: 'Centennial', 456: 'Howard' });
  assert.deepEqual(await atomicMapSet(env, 'school_subs:g1', '123', null), { 456: 'Howard' });
});

test('ensureKvTable drops TTL-only rows that lost their expiry, once', async (t) => {
  const d1 = await createSqliteD1();
  if (!d1) return t.skip('node:sqlite unavailable');
  d1._db.exec('CREATE TABLE kv_store (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires_at INTEGER)');
  d1._db.exec("INSERT INTO kv_store VALUES ('context_hook_cooldown:news', '1', NULL)");
  d1._db.exec("INSERT INTO kv_store VALUES ('context_hook_cooldown:aqi', '1', 99999999999)");
  d1._db.exec("INSERT INTO kv_store VALUES ('config:1', '{}', NULL)");
  await ensureKvTable(d1);
  const keys = d1._db.prepare('SELECT key FROM kv_store ORDER BY key').all().map(r => r.key);
  assert.deepEqual(keys, ['config:1', 'context_hook_cooldown:aqi']);
  // Recorded as done, so a copy written later (by anything) is left alone.
  assert.ok(d1._db.prepare("SELECT 1 FROM kv_migrations WHERE name = 'ttl_repair_v1'").get());
});

function createMockD1() {
  const store = new Map(); // key -> { value, expires_at }
  const emailStore = new Map(); // `${id}:${guild_id}` -> emailRecord
  const statusStore = []; // list of status events
  const weatherStore = new Map(); // id -> weather event

  return {
    _store: store,
    _emailStore: emailStore,
    _statusStore: statusStore,
    _weatherStore: weatherStore,
    prepare(sql) {
      let bound = [];
      const stmt = {
        bind(...args) {
          bound = args;
          return stmt;
        },
        async first() {
          if (sql.includes('SELECT value, expires_at FROM kv_store WHERE key = ?')) {
            const key = bound[0];
            const item = store.get(key);
            return item ? { value: item.value, expires_at: item.expires_at } : null;
          }
          if (sql.includes('SELECT count(*) AS total_keys')) {
            let totalBytes = 0;
            for (const [, v] of store) {
              totalBytes += (v.value || '').length;
            }
            return { total_keys: store.size, total_bytes: totalBytes };
          }
          if (sql.includes('FROM status_history')) {
            return { cnt: statusStore.length };
          }
          if (sql.includes('FROM weather_events')) {
            return { cnt: weatherStore.size };
          }
          if (sql.includes('FROM emails') && sql.includes('SELECT count(*) AS cnt')) {
            return { cnt: emailStore.size };
          }
          if (sql.includes('COUNT(*) AS total')) {
            const [, , guildId] = bound;
            let total = 0;
            let past7Days = 0;
            let past30Days = 0;
            const now = Date.now();
            const sevenDays = now - (7 * 24 * 60 * 60 * 1000);
            const thirtyDays = now - (30 * 24 * 60 * 60 * 1000);
            for (const [, e] of emailStore) {
              if (e.guild_id === guildId) {
                total++;
                if (e.ts >= sevenDays) past7Days++;
                if (e.ts >= thirtyDays) past30Days++;
              }
            }
            return { total, past_7_days: past7Days, past_30_days: past30Days };
          }
          return null;
        },
        async run() {
          if (sql.includes('INSERT INTO kv_store')) {
            const [key, value, expiresAt] = bound;
            store.set(key, { value, expires_at: expiresAt ?? null });
            return { success: true };
          }
          if (sql.includes('DELETE FROM kv_store WHERE key = ?')) {
            const [key] = bound;
            store.delete(key);
            return { success: true };
          }
          if (sql.includes('INSERT INTO status_history')) {
            const [districtId, statusKey, statusText, statusDate, timestamp] = bound;
            statusStore.unshift({
              id: statusStore.length + 1,
              district_id: districtId,
              status_key: statusKey,
              status_text: statusText,
              status_date: statusDate,
              timestamp
            });
            return { success: true };
          }
          if (sql.includes('INSERT INTO weather_events')) {
            const [id, event, severity, headline, description, zone, county, effective, expires, timestamp] = bound;
            weatherStore.set(id, {
              id,
              event,
              severity,
              headline,
              description,
              zone,
              county,
              effective,
              expires,
              timestamp
            });
            return { success: true };
          }
          if (sql.includes('INSERT INTO emails')) {
            const [id, guildId, subject, body, channelId, messageId, ts, url, imageUrl, aiSummary] = bound;
            emailStore.set(`${id}:${guildId}`, {
              id,
              guild_id: guildId,
              subject,
              body,
              channel_id: channelId,
              message_id: messageId,
              ts,
              url,
              image_url: imageUrl,
              ai_summary: aiSummary
            });
            return { success: true };
          }
          return { success: true };
        },
        async all() {
          if (sql.includes('FROM status_history')) {
            const [districtId, limit] = bound;
            const filtered = statusStore.filter(s => s.district_id === districtId).slice(0, limit);
            return { results: filtered, success: true };
          }
          if (sql.includes('FROM weather_events')) {
            const [limit] = bound;
            const list = Array.from(weatherStore.values()).sort((a, b) => b.timestamp - a.timestamp).slice(0, limit);
            return { results: list, success: true };
          }
          if (sql.includes('WHERE substr(key, 1, ?) = ?')) {
            const [, prefix, nowSec, limit] = bound;
            const results = [];
            for (const [k, v] of Array.from(store.entries()).sort(([a], [b]) => a.localeCompare(b))) {
              if (k.startsWith(prefix) && (v.expires_at == null || v.expires_at > nowSec)) {
                results.push({ key: k });
                if (results.length >= limit) break;
              }
            }
            return { results, success: true };
          }
          if (sql.includes('SELECT key FROM kv_store')) {
            const [nowSec, limit] = bound;
            const results = [];
            for (const [k, v] of Array.from(store.entries()).sort(([a], [b]) => a.localeCompare(b))) {
              if (v.expires_at == null || v.expires_at > nowSec) {
                results.push({ key: k });
                if (results.length >= limit) break;
              }
            }
            return { results, success: true };
          }
          if (sql.includes('FROM emails') && sql.includes('guild_id = ?')) {
            const [guildId, searchPattern, , limit] = bound;
            const cleanPattern = searchPattern.replace(/%/g, '').toLowerCase();
            const results = [];
            for (const [, e] of emailStore) {
              if (e.guild_id === guildId) {
                const subMatch = (e.subject || '').toLowerCase().includes(cleanPattern);
                const bodyMatch = (e.body || '').toLowerCase().includes(cleanPattern);
                if (subMatch || bodyMatch) {
                  results.push(e);
                  if (results.length >= limit) break;
                }
              }
            }
            return { results, success: true };
          }
          return { results: [], success: true };
        }
      };
      return stmt;
    }
  };
}

function createMockKv(seed = {}) {
  const map = new Map(Object.entries(seed));
  return {
    _map: map,
    async get(key, options) {
      if (!map.has(key)) return null;
      const val = map.get(key);
      if (options === 'json' || options?.type === 'json') {
        try { return JSON.parse(val); } catch { return null; }
      }
      return val;
    },
    async put(key, value) {
      map.set(key, typeof value === 'string' ? value : JSON.stringify(value));
    },
    async delete(key) {
      map.delete(key);
    },
    async list(options = {}) {
      const prefix = options.prefix || '';
      const keys = [];
      for (const k of map.keys()) {
        if (!prefix || k.startsWith(prefix)) {
          keys.push({ name: k });
        }
      }
      return { keys, list_complete: true };
    }
  };
}

test('createD1KvAdapter: put and get work with strings and json', async () => {
  const d1 = createMockD1();
  const adapter = createD1KvAdapter(d1);

  await adapter.put('test_key', 'hello_world');
  const res = await adapter.get('test_key');
  assert.equal(res, 'hello_world');

  await adapter.put('json_key', JSON.stringify({ school: 'Centennial' }));
  const jsonRes = await adapter.get('json_key', 'json');
  assert.deepEqual(jsonRes, { school: 'Centennial' });
});

test('createD1KvAdapter: respects expiration TTL', async () => {
  const d1 = createMockD1();
  const adapter = createD1KvAdapter(d1);

  await adapter.put('expired_key', 'old_val', { expiration: 1000 });
  const expired = await adapter.get('expired_key');
  assert.equal(expired, null);

  await adapter.put('active_key', 'new_val', { expirationTtl: 3600 });
  const active = await adapter.get('active_key');
  assert.equal(active, 'new_val');
});

test('createD1KvAdapter: falls back to legacy KV without copying (the copy lost the TTL)', async () => {
  const d1 = createMockD1();
  const fallbackKv = createMockKv({ legacy_item: 'from_kv_store' });
  const adapter = createD1KvAdapter(d1, fallbackKv);

  const res = await adapter.get('legacy_item');
  assert.equal(res, 'from_kv_store');

  // KV's get() can't report the key's expiry, so a copy would never expire.
  assert.equal(d1._store.has('legacy_item'), false);

  // The next write moves it into D1 for real.
  await adapter.put('legacy_item', 'new');
  assert.equal(await adapter.get('legacy_item'), 'new');
});

test('createD1KvAdapter: list follows the cursor past the first page', async (t) => {
  const d1 = await createSqliteD1();
  if (!d1) return t.skip('node:sqlite unavailable');
  const kvItems = {};
  for (let i = 0; i < 5; i++) kvItems[`p:kv${i}`] = 'x';
  const fallbackKv = createMockKv(kvItems);
  const adapter = createD1KvAdapter(d1, fallbackKv);
  for (let i = 0; i < 5; i++) await adapter.put(`p:d1_${i}`, 'y');

  const names = new Set();
  let cursor;
  let pages = 0;
  do {
    const res = await adapter.list({ prefix: 'p:', limit: 2, cursor });
    for (const k of res.keys) names.add(k.name);
    cursor = res.list_complete ? undefined : res.cursor;
    pages++;
  } while (cursor && pages < 20);
  assert.equal(names.size, 10, `saw ${[...names].join(',')}`);
  assert.ok(pages > 1, 'needed more than one page');
});

test('createD1KvAdapter: delete removes from both D1 and fallback', async () => {
  const d1 = createMockD1();
  const fallbackKv = createMockKv({ item_to_del: 'val' });
  const adapter = createD1KvAdapter(d1, fallbackKv);

  await adapter.put('item_to_del', 'val_in_d1');
  await adapter.delete('item_to_del');

  assert.equal(await adapter.get('item_to_del'), null);
  assert.equal(fallbackKv._map.has('item_to_del'), false);
});

test('createD1KvAdapter: list merges D1 and fallback keys', async () => {
  const d1 = createMockD1();
  const fallbackKv = createMockKv({ 'guild_cfg:111': 'a', 'guild_cfg:222': 'b' });
  const adapter = createD1KvAdapter(d1, fallbackKv);

  await adapter.put('guild_cfg:333', 'c');
  await adapter.put('other_key', 'd');

  const listRes = await adapter.list({ prefix: 'guild_cfg:' });
  const names = listRes.keys.map(k => k.name).sort();
  assert.deepEqual(names, ['guild_cfg:111', 'guild_cfg:222', 'guild_cfg:333']);
});

test('initEnv: wraps env.STATUS_KV when env.DB is present', () => {
  const d1 = createMockD1();
  const originalKv = createMockKv();
  const env = { DB: d1, STATUS_KV: originalKv };

  initEnv(env);
  assert.ok(env._d1_wrapped);
  assert.notEqual(env.STATUS_KV, originalKv);
});

test('initEnv: does nothing when env.DB is missing', () => {
  const originalKv = createMockKv();
  const env = { STATUS_KV: originalKv };

  initEnv(env);
  assert.equal(env._d1_wrapped, undefined);
  assert.equal(env.STATUS_KV, originalKv);
});

test('getD1Stats: returns record count and byte count', async () => {
  const d1 = createMockD1();
  const adapter = createD1KvAdapter(d1);

  await adapter.put('k1', 'value_one');
  await adapter.put('k2', 'value_two');

  const stats = await getD1Stats(d1);
  assert.equal(stats.ok, true);
  assert.equal(stats.totalKeys, 2);
  assert.equal(stats.totalBytes, 18);
});

test('buildD1Section: formats human-readable embed string', () => {
  const stats = { ok: true, totalKeys: 42, totalBytes: 1024 * 1024 };
  const text = buildD1Section(stats);
  assert.match(text, /100,000 \/ day/);
  assert.match(text, /5,000,000 \/ day/);
  assert.match(text, /42 keys/);
  assert.match(text, /1.00 MB \/ 5 GB/);
});

test('formatBytes: handles B, KB, MB', () => {
  assert.equal(formatBytes(500), '500 B');
  assert.equal(formatBytes(2048), '2.0 KB');
  assert.equal(formatBytes(5 * 1024 * 1024), '5.00 MB');
});

test('formatPrecisePercent: computes accurate percentages up to 0.0000001% (7 decimals)', () => {
  assert.equal(formatPrecisePercent(0, 100000), '0.0000000%');
  const storageBytes = 5 * 1024 * 1024 * 1024;
  const used24Kb = 24 * 1024;
  assert.equal(formatPrecisePercent(used24Kb, storageBytes), '0.0004578%');
  assert.equal(formatPrecisePercent(1, 100000), '0.0010000%');
  assert.equal(formatPrecisePercent(78, 5000000), '0.0015600%');
});

test('recordEmailToD1 and searchEmailsInD1: stores and queries announcements', async () => {
  const d1 = createMockD1();
  await recordEmailToD1(d1, {
    id: 'msg-1',
    guildId: 'g1',
    subject: 'Centennial High School Field Trip Information',
    body: 'Please submit your permission slips by Friday.',
    channelId: 'c1',
    messageId: 'm1',
    ts: Date.now(),
    url: 'https://hcpss.org/view/1'
  });

  await recordEmailToD1(d1, {
    id: 'msg-2',
    guildId: 'g1',
    subject: 'Winter Weather Advisory - Two Hour Delay',
    body: 'HCPSS schools opening 2 hours late.',
    channelId: 'c1',
    messageId: 'm2',
    ts: Date.now(),
    url: 'https://hcpss.org/view/2'
  });

  const tripResults = await searchEmailsInD1(d1, 'g1', 'field trip');
  assert.equal(tripResults.length, 1);
  assert.equal(tripResults[0].subject, 'Centennial High School Field Trip Information');

  const weatherResults = await searchEmailsInD1(d1, 'g1', 'delay');
  assert.equal(weatherResults.length, 1);
  assert.equal(weatherResults[0].subject, 'Winter Weather Advisory - Two Hour Delay');

  const stats = await getEmailStats(d1, 'g1');
  assert.equal(stats.total, 2);
  assert.equal(stats.past7Days, 2);
});

test('recordStatusToD1 and getStatusHistoryFromD1: records status changes into D1', async () => {
  const d1 = createMockD1();
  const now = Date.now();

  await recordStatusToD1(d1, {
    districtId: 'hcpss',
    statusKey: 'closed',
    statusText: 'Schools Closed due to Winter Storm',
    statusDate: 'Monday, Feb 2',
    timestamp: now
  });

  await recordStatusToD1(d1, {
    districtId: 'hcpss',
    statusKey: 'two_hour_delay',
    statusText: 'Schools opening 2 hours late',
    statusDate: 'Tuesday, Feb 3',
    timestamp: now + 1000
  });

  const history = await getStatusHistoryFromD1(d1, 'hcpss', 5);
  assert.equal(history.length, 2);
  assert.equal(history[0].status_key, 'two_hour_delay');
  assert.equal(history[1].status_key, 'closed');
});

test('recordWeatherEventToD1 and getWeatherEventsFromD1: records weather delays and advisories into D1', async () => {
  const d1 = createMockD1();
  const now = Date.now();

  await recordWeatherEventToD1(d1, {
    id: 'nws-wwa-1',
    event: 'Winter Weather Advisory',
    severity: 'Moderate',
    headline: 'Winter Weather Advisory issued for Howard County',
    description: 'Snow expected. Total snow accumulations of 2 to 4 inches.',
    zone: 'MDZ010',
    county: 'Howard',
    effective: now,
    expires: now + 3600000,
    timestamp: now
  });

  const events = await getWeatherEventsFromD1(d1, 5);
  assert.equal(events.length, 1);
  assert.equal(events[0].id, 'nws-wwa-1');
  assert.equal(events[0].event, 'Winter Weather Advisory');
  assert.equal(events[0].county, 'Howard');
});

test('buildD1Section includes status changes, weather alerts, and emails breakdown', () => {
  const stats = {
    ok: true,
    totalKeys: 150,
    totalBytes: 204800,
    statusCount: 12,
    weatherCount: 5,
    emailCount: 8
  };
  const section = buildD1Section(stats);
  assert.match(section, /150 keys \(12 status changes · 5 weather alerts · 8 emails\)/);
  assert.match(section, /100,000 \/ day/);
});
