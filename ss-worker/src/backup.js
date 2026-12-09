// Exports the entire KV namespace to Cloudflare R2 on a weekly schedule
// (and on manual trigger), completely free with zero GitHub Actions required.
//
// Stored as:
//   kv_backup_<YYYY-MM-DD>.json
//   kv_backup_latest.json
//
// Automatically prunes historical backups older than 90 days.

import { logAction } from './actionlog.js';
import { postMessageToChannel } from './discord.js';

export const BACKUP_DATE_KEY = 'last_kv_backup_date';
export const BACKUP_ATTEMPT_KEY = 'last_kv_backup_attempt';
const BACKUP_FAIL_NOTICE_KEY = 'last_kv_backup_fail_notice';
const BACKUP_RETRY_MS = 60 * 60 * 1000;

/**
 * Runs a full KV export and writes the snapshot to the Cloudflare R2 bucket.
 */
export async function runKvBackup(env) {
  if (!env || !env.STATUS_KV || !env.BACKUPS_BUCKET) {
    throw new Error('STATUS_KV and BACKUPS_BUCKET must be bound to run KV backup');
  }

  const entries = {};
  let cursor = undefined;

  do {
    const res = await env.STATUS_KV.list({ limit: 1000, cursor });
    if (!res || !res.keys) break;

    for (const item of res.keys) {
      const val = await env.STATUS_KV.get(item.name);
      if (val !== null) {
        entries[item.name] = val;
      }
    }

    cursor = res.list_complete ? undefined : res.cursor;
  } while (cursor);

  const now = new Date();
  const todayStr = now.toISOString().split('T')[0];
  const keyCount = Object.keys(entries).length;

  const backupData = {
    exportedAt: now.toISOString(),
    keyCount,
    entries
  };

  const payload = JSON.stringify(backupData, null, 2);
  const datedFilename = `kv_backup_${todayStr}.json`;

  // Write dated snapshot
  await env.BACKUPS_BUCKET.put(datedFilename, payload, {
    httpMetadata: { contentType: 'application/json' },
    customMetadata: {
      exportedAt: backupData.exportedAt,
      keyCount: String(keyCount)
    }
  });

  // Write pointer to latest snapshot
  await env.BACKUPS_BUCKET.put('kv_backup_latest.json', payload, {
    httpMetadata: { contentType: 'application/json' },
    customMetadata: {
      exportedAt: backupData.exportedAt,
      keyCount: String(keyCount)
    }
  });

  // Record last run date
  await env.STATUS_KV.put(BACKUP_DATE_KEY, todayStr);

  logAction(`Backed up ${keyCount} KV keys to Cloudflare R2 (${datedFilename})`);

  // Prune backups older than 90 days
  try {
    const listed = await env.BACKUPS_BUCKET.list({ prefix: 'kv_backup_' });
    if (listed && listed.objects) {
      const ninetyDaysMs = 90 * 24 * 60 * 60 * 1000;
      const cutoff = now.getTime() - ninetyDaysMs;

      for (const obj of listed.objects) {
        if (obj.key === 'kv_backup_latest.json') continue;
        if (obj.uploaded && new Date(obj.uploaded).getTime() < cutoff) {
          await env.BACKUPS_BUCKET.delete(obj.key);
          console.log(`Pruned old R2 backup: ${obj.key}`);
        }
      }
    }
  } catch (err) {
    console.error('Failed to prune old R2 backups:', err);
  }

  return {
    ok: true,
    filename: datedFilename,
    keyCount,
    exportedAt: backupData.exportedAt
  };
}

/**
 * Runs a full D1 SQL database export and writes the snapshot to the Cloudflare R2 bucket.
 */
export async function runD1Backup(env) {
  if (!env || !env.DB || !env.BACKUPS_BUCKET) {
    throw new Error('DB and BACKUPS_BUCKET must be bound to run D1 backup');
  }

  const [statuses, weather, emails] = await Promise.all([
    env.DB.prepare('SELECT * FROM status_history ORDER BY id ASC').all().then(r => r?.results || []).catch(() => []),
    env.DB.prepare('SELECT * FROM weather_events ORDER BY timestamp ASC').all().then(r => r?.results || []).catch(() => []),
    env.DB.prepare('SELECT * FROM emails ORDER BY ts ASC').all().then(r => r?.results || []).catch(() => [])
  ]);

  const now = new Date();
  const todayStr = now.toISOString().split('T')[0];
  const totalRecords = statuses.length + weather.length + emails.length;

  const backupData = {
    exportedAt: now.toISOString(),
    totalRecords,
    counts: {
      statusHistory: statuses.length,
      weatherEvents: weather.length,
      emails: emails.length
    },
    tables: {
      status_history: statuses,
      weather_events: weather,
      emails
    }
  };

  const payload = JSON.stringify(backupData, null, 2);
  const datedFilename = `d1_backup_${todayStr}.json`;

  await env.BACKUPS_BUCKET.put(datedFilename, payload, {
    httpMetadata: { contentType: 'application/json' },
    customMetadata: {
      exportedAt: backupData.exportedAt,
      totalRecords: String(totalRecords)
    }
  });

  await env.BACKUPS_BUCKET.put('d1_backup_latest.json', payload, {
    httpMetadata: { contentType: 'application/json' },
    customMetadata: {
      exportedAt: backupData.exportedAt,
      totalRecords: String(totalRecords)
    }
  });

  logAction(`💾 Backed up ${totalRecords} D1 database records to Cloudflare R2 (${datedFilename})`);

  // Prune D1 backups older than 90 days
  try {
    const listed = await env.BACKUPS_BUCKET.list({ prefix: 'd1_backup_' });
    if (listed && listed.objects) {
      const ninetyDaysMs = 90 * 24 * 60 * 60 * 1000;
      const cutoff = now.getTime() - ninetyDaysMs;

      for (const obj of listed.objects) {
        if (obj.key === 'd1_backup_latest.json') continue;
        if (obj.uploaded && new Date(obj.uploaded).getTime() < cutoff) {
          await env.BACKUPS_BUCKET.delete(obj.key);
          console.log(`Pruned old D1 R2 backup: ${obj.key}`);
        }
      }
    }
  } catch (err) {
    console.error('Failed to prune old D1 R2 backups:', err);
  }

  return {
    ok: true,
    filename: datedFilename,
    records: totalRecords,
    counts: backupData.counts,
    exportedAt: backupData.exportedAt,
    backupData
  };
}

/**
 * Scheduled check: runs on Mondays (UTC) if not already run today.
 */
export async function maybeRunKvBackup(env) {
  if (!env || !env.STATUS_KV || !env.BACKUPS_BUCKET) return null;

  const now = new Date();
  // Monday is UTC day 1
  if (now.getUTCDay() !== 1) return null;

  const todayStr = now.toISOString().split('T')[0];
  const lastRun = await env.STATUS_KV.get(BACKUP_DATE_KEY);
  if (lastRun === todayStr) return null;

  // A failed backup used to be retried on every cron tick for the rest of the
  // Monday — re-reading every stored key and posting a failure message to
  // Discord each minute. Now: at most one attempt an hour, and one failure
  // message a day.
  const lastAttempt = Number(await env.STATUS_KV.get(BACKUP_ATTEMPT_KEY) || 0);
  if (Date.now() - lastAttempt < BACKUP_RETRY_MS) return null;
  await env.STATUS_KV.put(BACKUP_ATTEMPT_KEY, String(Date.now()), { expirationTtl: 2 * 24 * 3600 });

  try {
    const kvResult = await runKvBackup(env);
    if (env.DB) {
      await runD1Backup(env).catch(e => console.error('Weekly D1 backup failed:', e));
    }
    return kvResult;
  } catch (err) {
    console.error('Scheduled KV backup to R2 failed:', err);
    logAction(`Scheduled KV backup to R2 failed: ${err && err.message ? err.message : err}`, { level: 'error' });
    try {
      if (await env.STATUS_KV.get(BACKUP_FAIL_NOTICE_KEY) === todayStr) return null;
      await env.STATUS_KV.put(BACKUP_FAIL_NOTICE_KEY, todayStr, { expirationTtl: 2 * 24 * 3600 });
      const channelId = env.DISCORD_LOG_CHANNEL_ID || '1524911607942221965';
      await postMessageToChannel(env, {
        __channelId: channelId,
        content: `❌ **KV backup failed** — R2 export did not run: ${err && err.message ? err.message : err}`
      });
    } catch (e) {
      console.error('Failed to post backup failure to Discord:', e);
    }
    return null;
  }
}
