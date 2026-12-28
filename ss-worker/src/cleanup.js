// Purges KV data for guilds the bot is no longer a member of, keeping the
// Privacy Policy's promise that server data is deleted automatically after
// the bot is removed. Runs from the cron tick at most once per day.

import { removeFromBlocklist } from './blocklist.js';

const CLEANUP_DAY_KEY = 'last_guild_cleanup_day';

// Every exact KV key that stores data for a single guild. Keep in sync with
// the modules that write them (config, panel, check, digest, headsup,
// subscriptions, greeter, interactions).
function guildKeys(guildId) {
  return [
    `config:${guildId}`,
    `override:${guildId}`,
    `setup_done:${guildId}`,
    `panel_logs:${guildId}`,
    `panel_page:${guildId}`,
    `last_check_latency:${guildId}`,
    `last_check_time:${guildId}`,
    `last_message_id:${guildId}`,
    `last_channel_id:${guildId}`,
    `log_panel_message_id:${guildId}`,
    `dm_subscribers:${guildId}`,
    `school_subs:${guildId}`,
    `decision_watch:${guildId}`,
    `last_digest_day:${guildId}`,
    `last_headsup_day:${guildId}`,
    `headsup_msg:${guildId}`,
    `last_sched_slot:${guildId}`,
    `greeter_last_run_date:${guildId}`,
    `greeted_users:${guildId}`,
    `last_recap_year:${guildId}`,
    `last_aqi_day:${guildId}`,
    // Legacy: the storm-recap feature was removed, but any dedupe keys written
    // before then must still be purged on removal (Privacy Policy promise).
    `last_storm_recap:${guildId}`,
    `alert_post_failures:${guildId}`,
    `nws_alerts_seen:${guildId}`,
    `email_logs:${guildId}`,
    `joinlogs_config:${guildId}`,
    `dank_channel:${guildId}`,
    `dank_role:${guildId}`,
    `staffapp_channel:${guildId}`,
    `staffapp_role:${guildId}`,
    // Legacy join-logs scan state (greeter.js): the processed set is a list
    // of member user IDs, so it has to go with the rest.
    `joinlogs_legacy_done_v3:${guildId}`,
    `joinlogs_processed_v3:${guildId}`,
    // Owner-set panel tab visibility for this server.
    `disabled_panel_tabs:${guildId}`
  ];
}

// Key families with per-guild prefixes and variable suffixes.
function guildPrefixes(guildId) {
  return [
    `calendar_event:${guildId}:`,
    `greeted:${guildId}:`,
    `status_msg:${guildId}:`,
    `dank_applied:${guildId}:`,
    `staffapp_applied:${guildId}:`,
    `social_hook:${guildId}:`,
    // Members' /setupclasses schedules (personal data).
    `class_schedule:${guildId}:`
  ];
}

// The email archive (D1) and its search index (Vectorize) hold a copy of
// every email posted to the server, keyed by guild. KV-only purging left both
// behind, against the Privacy Policy's promise. Never throws.
export async function purgeGuildArchive(env, guildId) {
  if (!env || !env.DB || !guildId) return { emails: 0 };
  let ids = [];
  try {
    const res = await env.DB.prepare('SELECT id FROM emails WHERE guild_id = ?').bind(String(guildId)).all();
    ids = (res && Array.isArray(res.results) ? res.results : []).map(r => String(r.id));
  } catch {
    return { emails: 0 };
  }
  if (ids.length && env.VECTORIZE && typeof env.VECTORIZE.deleteByIds === 'function') {
    const vectorIds = ids.map(id => `email:${guildId}:${id}`);
    for (let i = 0; i < vectorIds.length; i += 100) {
      try { await env.VECTORIZE.deleteByIds(vectorIds.slice(i, i + 100)); } catch (e) {
        console.error('Vectorize purge failed:', e);
      }
    }
  }
  try {
    await env.DB.prepare('DELETE FROM emails WHERE guild_id = ?').bind(String(guildId)).run();
  } catch (e) {
    console.error('Email archive purge failed:', e);
  }
  return { emails: ids.length };
}

// Returns 'in', 'out', or 'unknown'. Only a definitive 404 Unknown Guild
// (code 10004) counts as 'out' — rate limits, network errors, and anything
// ambiguous must never trigger a purge.
async function botGuildMembership(env, guildId) {
  try {
    const resp = await fetch(`https://discord.com/api/v10/guilds/${guildId}`, {
      headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}` }
    });
    if (resp.ok) return 'in';
    if (resp.status === 404) {
      const data = await resp.json().catch(() => null);
      if (data && data.code === 10004) return 'out';
    }
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

// Also used by /mydata delete for on-demand purges.
export async function purgeGuildData(env, guildId) {
  for (const key of guildKeys(guildId)) {
    await env.STATUS_KV.delete(key).catch(() => {});
  }

  // A departed guild has no business staying on the owner blocklist.
  await removeFromBlocklist(env, guildId);

  await purgeGuildArchive(env, guildId);

  for (const prefix of guildPrefixes(guildId)) {
    let cursor = undefined;
    do {
      const listResult = await env.STATUS_KV.list({ prefix, cursor });
      for (const key of listResult.keys) {
        await env.STATUS_KV.delete(key.name).catch(() => {});
      }
      cursor = listResult.list_complete ? undefined : listResult.cursor;
    } while (cursor);
  }
}

export async function removeFromGuildIndex(env, guildId) {
  try {
    const rawIndex = await env.STATUS_KV.get('guild_index');
    if (!rawIndex) return;
    const index = JSON.parse(rawIndex);
    if (!Array.isArray(index) || !index.includes(guildId)) return;
    await env.STATUS_KV.put('guild_index', JSON.stringify(index.filter(id => id !== guildId)));
  } catch (e) {
    console.error('Failed to update guild index during cleanup:', e);
  }
}

// Once per UTC day: find every guild with stored config, ask Discord whether
// the bot is still in it, and purge the data of guilds it has left.
export async function maybeCleanupDepartedGuilds(env) {
  if (!env || !env.STATUS_KV || !env.DISCORD_BOT_TOKEN) return { purged: [] };

  const todayStr = new Date().toISOString().split('T')[0];
  const lastRun = await env.STATUS_KV.get(CLEANUP_DAY_KEY);
  if (lastRun === todayStr) return { purged: [] };
  await env.STATUS_KV.put(CLEANUP_DAY_KEY, todayStr);

  let guildIds = [];
  try {
    let cursor = undefined;
    do {
      const listResult = await env.STATUS_KV.list({ prefix: 'config:', cursor });
      for (const key of listResult.keys) {
        guildIds.push(key.name.replace(/^config:/, ''));
      }
      cursor = listResult.list_complete ? undefined : listResult.cursor;
    } while (cursor);
  } catch (e) {
    console.error('Cleanup: failed to list configs:', e);
    return { purged: [] };
  }

  // 'config:default' belongs to the env-configured primary guild, not a
  // per-guild record — only real snowflake IDs can be checked and purged.
  guildIds = guildIds.filter(id => /^\d+$/.test(id));

  const purged = [];
  for (const guildId of guildIds) {
    const membership = await botGuildMembership(env, guildId);
    if (membership !== 'out') continue;
    try {
      await purgeGuildData(env, guildId);
      await removeFromGuildIndex(env, guildId);
      purged.push(guildId);
      console.log(`Cleanup: purged data for departed guild ${guildId}`);
    } catch (e) {
      console.error(`Cleanup: failed to purge guild ${guildId}:`, e);
    }
  }

  return { purged };
}
