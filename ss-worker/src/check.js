// The core check-and-post loop plus scraper health tracking (consecutive
// failure alerts and recovery notices).

import { getEasternTimeStr, matchesScheduleTime, scheduleSlotYmd, formatYmdNY, formatStatusDate, stormTickSlot, middayTickSlot, conversionTickSlot } from './timeutil.js';
import { getStatusCards, validateScrape, alertCardOf, statusDateInfo } from './scraper.js';
import { isClosureStatus, recordClosureDay } from './abday.js';
import { getActiveWeatherAlerts, hasStormAlert } from './weather.js';
import { getDistrictStatuses, getDistrictMeta, DISTRICT_STATUS_TO_KEY, DISTRICT_STATUS_LABELS } from './districts.js';
import { trackStatusHistory, getStatusHistory } from './history.js';
import { notifySubscribers } from './subscriptions.js';
import { getConfig, getEffectiveConfig } from './config.js';
import { buildStatusPayload } from './embeds.js';
import { postMessageToChannel, discordFetch } from './discord.js';
import { postLog } from './panel.js';
import { logAction } from './actionlog.js';
import { getBlockedGuilds } from './blocklist.js';
import { noSchoolReason } from './session.js';
import { dispatchVoiceAnnouncement } from './voice.js';
import { ALL_STATUS_LABELS } from './constants.js';
import { recordAnalyticsEvent } from './analytics.js';
import { clearStaleHeadsUp } from './headsup.js';

const MAX_FAILURES_THRESHOLD = 3;

// True when the history records a 2-hour-delay announcement made today —
// the signal that keeps conversion-watch checks running past the morning
// window (delays regularly get upgraded to closures by ~9 AM). Pure;
// exported for tests.
export function delayAnnouncedToday(history, todayYmd) {
  return (Array.isArray(history) ? history : []).some(h =>
    h && h.status_key === 'schools_open_2_hours_late' &&
    formatYmdNY(new Date(h.timestamp)) === todayYmd
  );
}

// After this many consecutive failed posts to a guild's alert channel, warn
// the log channel and DM the server owner — the most likely causes (deleted
// channel, revoked permissions) are silent otherwise and the server just
// stops getting updates.
const ALERT_CHANNEL_FAILURE_THRESHOLD = 3;

async function recordAlertPostFailure(env, guildId, channelId, logChannelId) {
  const failKey = `alert_post_failures:${guildId}`;
  const failures = (parseInt(await env.STATUS_KV.get(failKey), 10) || 0) + 1;
  await env.STATUS_KV.put(failKey, String(failures));

  // Fire the escalation exactly once per streak.
  if (failures !== ALERT_CHANNEL_FAILURE_THRESHOLD) return;

  const warning = `🚨 **Alert channel broken?** The bot has failed to post to <#${channelId}> ` +
    `**${failures} times in a row**. Check that the channel still exists and the bot has ` +
    `**View Channel**, **Send Messages**, and **Embed Links** there — or pick a new alert ` +
    `channel in the control panel. Status updates are NOT reaching members until this is fixed.`;

  await postLog(env, logChannelId, warning, {}, guildId);

  // The log channel may be broken too, so also try to DM the server owner.
  try {
    const token = env.DISCORD_BOT_TOKEN;
    const guildResp = await discordFetch(`https://discord.com/api/v10/guilds/${guildId}`, {
      headers: { Authorization: `Bot ${token}` }
    });
    if (!guildResp.ok) return;
    const ownerId = (await guildResp.json()).owner_id;
    if (!ownerId) return;

    const chResp = await discordFetch('https://discord.com/api/v10/users/@me/channels', {
      method: 'POST',
      headers: { Authorization: `Bot ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ recipient_id: ownerId })
    });
    if (!chResp.ok) return;
    const dmChannel = await chResp.json();
    await discordFetch(`https://discord.com/api/v10/channels/${dmChannel.id}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bot ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: warning })
    });
  } catch (e) {
    console.error('Owner DM for broken alert channel failed:', e);
  }
}

async function handleScraperFailure(env, logChannelId, config, error) {
  const currentFailures = Number(await env.STATUS_KV.get('scraper_failures_count') || 0) + 1;
  await env.STATUS_KV.put('scraper_failures_count', String(currentFailures));

  if (currentFailures >= MAX_FAILURES_THRESHOLD) {
    if (config && config.toggle_error_alerts === false) {
      return;
    }
    const alreadyAlerted = await env.STATUS_KV.get('scraper_failure_alerted') === 'true';
    if (!alreadyAlerted) {
      await env.STATUS_KV.put('scraper_failure_alerted', 'true');

      const staffRoles = [
        ...(Array.isArray(config.staff_role_ids) ? config.staff_role_ids : []),
        ...(config.staff_role_id ? [config.staff_role_id] : [])
      ];
      const uniqueStaffRoles = [...new Set(staffRoles)];
      const pingText = uniqueStaffRoles.length ? uniqueStaffRoles.map(id => `<@&${id}>`).join(' ') + ' ' : '';
      const errorMessage = error && error.message ? error.message : 'Unknown scraping error';

      const token = env.DISCORD_BOT_TOKEN;
      if (token && logChannelId) {
        await discordFetch(`https://discord.com/api/v10/channels/${logChannelId}/messages`, {
          method: 'POST',
          headers: {
            Authorization: `Bot ${token}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            content: `⚠️ ${pingText}**SCRAPER FAILURE ALERT!**\nThe HCPSS status scraper has failed **${currentFailures} consecutive times**.\n` +
                     `• Latest Error: \`${errorMessage}\`\n` +
                     `• This warning will not repeat until the scraper recovers.`,
            allowed_mentions: uniqueStaffRoles.length ? { roles: uniqueStaffRoles } : { parse: [] }
          })
        }).catch(() => {});
      }
    }
  }
}

async function handleScraperSuccess(env, logChannelId, config) {
  const failures = Number(await env.STATUS_KV.get('scraper_failures_count') || 0);
  if (failures === 0) {
    // A clean scrape also clears a drift incident. Read first: deletes share
    // the 1,000/day quota, and this used to spend one on every clean scrape
    // whether or not an incident was open.
    try {
      if (await env.STATUS_KV.get('scraper_drift_alerted')) {
        await env.STATUS_KV.delete('scraper_drift_alerted');
      }
    } catch {}
    return;
  }

  await env.STATUS_KV.put('scraper_failures_count', '0');

  const wasAlerted = await env.STATUS_KV.get('scraper_failure_alerted') === 'true';
  if (!wasAlerted) return;
  await env.STATUS_KV.delete('scraper_failure_alerted');
  try { await env.STATUS_KV.delete('scraper_drift_alerted'); } catch {}

  // Staff got a failure alert, so close the loop with a recovery notice.
  if (config && config.toggle_error_alerts === false) return;
  const token = env.DISCORD_BOT_TOKEN;
  if (token && logChannelId) {
    await discordFetch(`https://discord.com/api/v10/channels/${logChannelId}/messages`, {
      method: 'POST',
      headers: {
        Authorization: `Bot ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        content: `✅ **Scraper recovered.** The HCPSS status scraper is working again after **${failures} consecutive failure(s)**.`,
        allowed_mentions: { parse: [] }
      })
    }).catch(() => {});
  }
}

// Staff alert for page format drift: the scrape parsed, but its titles match
// nothing the classifier knows. Fires once per incident (cleared on the next
// clean scrape) so a redesign doesn't spam the log channel every minute.
async function handleFormatDrift(env, targetGuildIds, getCfg, reason) {
  try {
    if (await env.STATUS_KV.get('scraper_drift_alerted')) return;
    await env.STATUS_KV.put('scraper_drift_alerted', '1');
  } catch { return; }
  const firstGuild = targetGuildIds.length ? targetGuildIds[0] : '';
  let cfg = null;
  try { cfg = firstGuild ? await getCfg(firstGuild) : getEffectiveConfig(await getConfig(env, env.DISCORD_GUILD_ID)); } catch {}
  if (cfg && cfg.toggle_error_alerts === false) return;
  const staffRoles = [
    ...(Array.isArray(cfg && cfg.staff_role_ids) ? cfg.staff_role_ids : []),
    ...(cfg && cfg.staff_role_id ? [cfg.staff_role_id] : [])
  ];
  const uniqueStaffRoles = [...new Set(staffRoles)];
  const pingText = uniqueStaffRoles.length ? uniqueStaffRoles.map(id => `<@&${id}>`).join(' ') + ' ' : '';
  const logChannelId = cfg && cfg.log_channel_id;
  const token = env.DISCORD_BOT_TOKEN;
  if (!token || !logChannelId) return;
  await discordFetch(`https://discord.com/api/v10/channels/${logChannelId}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bot ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      content: `⚠️ ${pingText}**STATUS PAGE FORMAT DRIFT!**\nThe HCPSS status page changed shape and the bot held this check instead of posting.\n` +
               `• Reason: \`${reason}\`\n` +
               `• No status was posted. The last known good status is still shown.`,
      allowed_mentions: uniqueStaffRoles.length ? { roles: uniqueStaffRoles } : { parse: [] }
    })
  }).catch(() => {});
}

// The scraper is shared by every server, so its failure alert is an operator
// alert: it goes to one server's log channel, and the staff roles it pings and
// the on/off switch it obeys must come from that same server. It used to read
// the switch and roles from the home server but post into whichever server
// happened to be first in the list — pinging role IDs that don't exist there.
async function handleScraperSuccessOrFailure(env, scrapeFailed, error, targetGuildIds) {
  const alertGuildId = env.DISCORD_GUILD_ID || (targetGuildIds.length > 0 ? targetGuildIds[0] : '');
  const alertConfig = getEffectiveConfig(await getConfig(env, alertGuildId));
  const logChannelId = alertConfig.log_channel_id;

  if (scrapeFailed) {
    await handleScraperFailure(env, logChannelId, alertConfig, error);
  } else {
    await handleScraperSuccess(env, logChannelId, alertConfig);
  }
}

// What a status change is called in DMs and voice: the page's own headline
// (a 1-hour delay or a 2-hour early dismissal must not be read out as the
// generic "2 Hours Late" / "3 Hours Early" key label), under the name of the
// district the server actually follows.
export function statusAnnouncement(statusKey, primary, cards) {
  let label = ALL_STATUS_LABELS[statusKey] || statusKey;
  let source = 'HCPSS';
  if (primary && primary !== 'hcpss') {
    const meta = getDistrictMeta(primary);
    source = meta ? meta.name : primary.toUpperCase();
  } else {
    const card = alertCardOf(cards);
    if (card && card.title) label = card.title;
  }
  return { label, source };
}

export async function doCheckAndPost(env, options = {}) {
  const start = Date.now();
  const isScheduled = options.source === 'scheduled';
  // Change-only mode: the external page watcher (source 'hook') or a member
  // check that spotted a difference (changeOnly: true). Skips schedule
  // matching, bypasses the 60s scrape cache, and — like a storm check —
  // posts only where the status changed. Panel-scheduled posts still fire
  // at their times regardless of change.
  const isHook = options.source === 'hook' || options.changeOnly === true;

  // Guild configs are needed in up to four places per run (schedule matching,
  // storm-zone probe, primary-district map, posting) — read each one once.
  const configCache = new Map();
  const getCfg = async (gid) => {
    if (!configCache.has(gid)) {
      configCache.set(gid, getEffectiveConfig(await getConfig(env, gid)));
    }
    return configCache.get(gid);
  };

  // Determine target guilds to post/check for.
  let targetGuildIds = [];
  if (options.guildId) {
    targetGuildIds = [options.guildId];
  } else {
    // Scheduled runs fire every minute, so read the cached guild index instead of
    // doing a KV list operation (list ops are limited to 1,000/day on the free plan).
    // Hook runs use it too — they can burst on a stormy day.
    let haveIndex = false;
    if (isScheduled || isHook) {
      const rawIndex = await env.STATUS_KV.get('guild_index');
      if (rawIndex) {
        try {
          const parsedIndex = JSON.parse(rawIndex);
          if (Array.isArray(parsedIndex)) {
            targetGuildIds = parsedIndex.filter(Boolean);
            haveIndex = true;
          }
        } catch {}
      }
    }

    if (!haveIndex) {
      // Collect all guilds from KV keys starting with 'config:'
      try {
        const listResult = await env.STATUS_KV.list({ prefix: 'config:' });
        targetGuildIds = listResult.keys.map(k => k.name.replace(/^config:/, '')).filter(Boolean);
        // The rebuilt index must not resurrect owner-blocked guilds.
        const blocked = await getBlockedGuilds(env);
        if (blocked.length) {
          targetGuildIds = targetGuildIds.filter(gid => !blocked.includes(gid));
        }
        if (isScheduled) {
          await env.STATUS_KV.put('guild_index', JSON.stringify(targetGuildIds));
        }
      } catch (e) {
        console.error('Failed to list configs in KV:', e);
      }
    }

    // Ensure default guild from environment is included if configured
    if (env.DISCORD_GUILD_ID && !targetGuildIds.includes(env.DISCORD_GUILD_ID)) {
      targetGuildIds.push(env.DISCORD_GUILD_ID);
    }
  }

  let activeGuildIds = [...targetGuildIds];
  let isStormCheck = false;

  if (isScheduled) {
    const now = new Date();
    const currentEtStr = getEasternTimeStr(now);
    const todayYmd = formatYmdNY(now);
    const matchedGuilds = [];
    for (const guildId of targetGuildIds) {
      const config = await getCfg(guildId);
      const schedule = Array.isArray(config.check_schedule) ? config.check_schedule : [];
      const matchedTime = schedule.find(schedTime => matchesScheduleTime(currentEtStr, schedTime));
      if (!matchedTime) continue;

      // Dedupe: the cron fires every minute and the match window is 5 minutes
      // wide, so skip guilds whose matched slot already ran today. KV is
      // eventually consistent, so a same-minute cron overlap could in theory
      // read a stale slot and double-fire — tolerable because the new post
      // deletes the previous one, so members never see a duplicate.
      const slotKey = `last_sched_slot:${guildId}`;
      const slotVal = `${scheduleSlotYmd(todayYmd, currentEtStr, matchedTime)} ${matchedTime}`;
      const lastSlot = await env.STATUS_KV.get(slotKey);
      if (lastSlot === slotVal) continue;
      await env.STATUS_KV.put(slotKey, slotVal);

      matchedGuilds.push(guildId);
    }
    activeGuildIds = matchedGuilds;

    // Storm mode: when no regular check matched, run extra checks every 15
    // minutes while a storm/heat alert is active — during the 4:30-7:30 AM ET
    // decision window (closings/delays) and the 10 AM-2 PM ET midday window
    // (early dismissals). Storm checks only post (and ping) if the status changed.
    if (activeGuildIds.length === 0) {
      let stormSlot = stormTickSlot(currentEtStr) || middayTickSlot(currentEtStr);
      let isConversionWatch = false;

      // Conversion watch: with a 2-hour delay announced this morning, keep
      // checking 7:45-9:30 for the delay-to-closure upgrade. The delay itself
      // is the signal — no storm alert required (it may have expired).
      if (!stormSlot) {
        const convSlot = conversionTickSlot(currentEtStr);
        if (convSlot) {
          let delayed = delayAnnouncedToday(await getStatusHistory(env), todayYmd);
          if (!delayed) {
            const primaries = new Set();
            for (const gid of targetGuildIds) {
              const p = (await getCfg(gid)).primary_district;
              if (p && p !== 'hcpss') primaries.add(p);
            }
            for (const id of primaries) {
              if (delayAnnouncedToday(await getStatusHistory(env, id), todayYmd)) {
                delayed = true;
                break;
              }
            }
          }
          if (delayed) {
            stormSlot = convSlot;
            isConversionWatch = true;
          }
        }
      }

      if (!stormSlot) {
        return { ok: true, skipped: true, message: 'No guilds scheduled for this time.' };
      }

      // A closing or delay only means something if school was going to happen.
      // The status page reads Normal Operations straight through winter break,
      // so without this the storm ticks would check — and post — on days no
      // school was ever scheduled. Runs before the NWS probe and the slot
      // write so a break costs neither a fetch nor a KV write.
      const sessionGuildIds = [];
      for (const gid of targetGuildIds) {
        const cfg = await getCfg(gid);
        if (cfg.toggle_session_gate !== false &&
            noSchoolReason(todayYmd, cfg.primary_district || 'hcpss')) continue;
        sessionGuildIds.push(gid);
      }
      if (sessionGuildIds.length === 0) {
        return { ok: true, skipped: true, message: 'Storm window, but school is not in session today.' };
      }

      if (!isConversionWatch) {
        // An alert in the default (Howard) zone or in any guild's primary
        // district's zone opens the window — a guild following Frederick still
        // gets storm checks when only Frederick is under a warning.
        let stormZoneAlert = hasStormAlert(await getActiveWeatherAlerts(env));
        if (!stormZoneAlert) {
          const zones = new Set();
          for (const gid of sessionGuildIds) {
            const meta = getDistrictMeta((await getCfg(gid)).primary_district);
            if (meta && meta.nwsZone) zones.add(meta.nwsZone);
          }
          for (const zone of zones) {
            if (hasStormAlert(await getActiveWeatherAlerts(env, zone))) {
              stormZoneAlert = true;
              break;
            }
          }
        }
        if (!stormZoneAlert) {
          return { ok: true, skipped: true, message: 'Storm window, but no storm alert active.' };
        }
      }
      const slotVal = `${todayYmd} ${stormSlot}`;
      if (await env.STATUS_KV.get('last_storm_slot') === slotVal) {
        return { ok: true, skipped: true, message: 'Storm slot already checked.' };
      }
      await env.STATUS_KV.put('last_storm_slot', slotVal);
      isStormCheck = true;
      activeGuildIds = [...sessionGuildIds];
    }
  }

  if (activeGuildIds.length === 0) {
    return { ok: true, skipped: true, message: 'No guilds scheduled for this time.' };
  }

  // 1. Fetch HTML and extract cards once (falls back to the cached last-good
  // scrape when the live page is unreachable). A hook run must see the
  // post-change page, so it skips the 60s fresh cache.
  const fetched = await getStatusCards(env, { bypassFreshCache: isHook });
  const cards = fetched.cards;
  const error = fetched.cards ? null : fetched.error;
  const isStale = fetched.stale;
  const staleAt = fetched.staleAt;
  const scrapeFailed = !!fetched.error;
  const latency = Date.now() - start;

  // 1b. Validate a FRESH scrape before it becomes the status of record. A
  // stale fallback is already-known-good, so it skips validation. An
  // unrecognized title means HCPSS changed their wording or the page drifted:
  // hold the post, alert staff once per incident, and treat this run as a
  // scrape failure so the failure streak keeps working.
  let driftAlert = null;
  if (!isStale && cards && !scrapeFailed) {
    let priorCards = null;
    try {
      const priorRaw = await env.STATUS_KV.get('last_good_scrape');
      if (priorRaw) priorCards = JSON.parse(priorRaw).cards;
    } catch {}
    const validation = validateScrape(cards, priorCards);
    if (!validation.ok) {
      driftAlert = validation.reason;
      await handleFormatDrift(env, targetGuildIds, getCfg, driftAlert);
      await handleScraperSuccessOrFailure(env, true, new Error(driftAlert), targetGuildIds);
      return { ok: false, isError: true, error: driftAlert, message: `Format drift detected: ${driftAlert}` };
    }
  }

  // Increment check counts in KV
  try {
    let stats = {};
    const rawStats = await env.STATUS_KV.get('status_stats');
    if (rawStats) {
      stats = JSON.parse(rawStats) || {};
    }
    stats.scrapes_total = (stats.scrapes_total || 0) + 1;
    if (scrapeFailed) {
      stats.scrapes_failed = (stats.scrapes_failed || 0) + 1;
    }
    await env.STATUS_KV.put('status_stats', JSON.stringify(stats));
  } catch (e) {
    console.error('Failed to update scraper statistics:', e);
  }

  // Fetch status once using a default/live payload to determine global history/failures tracking.
  const liveStatusResult = await buildStatusPayload(env, {
    includeComponents: true,
    cards,
    error,
    stale: isStale,
    staleAt,
    // This pass just scraped, so it is the check the footer should report.
    checkedAt: new Date()
  });

  const firstEmbedGlobal = liveStatusResult.payload.embeds && liveStatusResult.payload.embeds[0];
  const liveStatusTextGlobal = firstEmbedGlobal ? (firstEmbedGlobal.description || '') : '';

  // Track global status history on change. A stale fallback repeats the cached
  // status, so it can never register as a change (or trigger DM notifications).
  let statusChanged = false;
  if (!liveStatusResult.isOverride && !liveStatusResult.isError && !isStale) {
    const lastKnownStatus = await env.STATUS_KV.get('last_known_status');
    if (lastKnownStatus !== liveStatusTextGlobal) {
      statusChanged = lastKnownStatus !== null;
      if (firstEmbedGlobal) {
        const statusTitle = firstEmbedGlobal.title || '';
        await trackStatusHistory(env, liveStatusTextGlobal, statusTitle, liveStatusResult.statusKey);
      }
      await env.STATUS_KV.put('last_known_status', liveStatusTextGlobal);
    }
    // A/B days: note the day this closure applies to, every day it's in effect
    // (history only sees the first day of a multi-day closure). One write per
    // closure day; nothing at all on a normal day.
    if (cards && isClosureStatus(liveStatusResult.statusKey)) {
      const card = alertCardOf(cards);
      const info = statusDateInfo(card && card.date, new Date());
      try { await recordClosureDay(env, info.ymd); } catch {}
    }
  }

  // Guilds with a non-HCPSS primary district track changes against their own
  // district's announcements, not the HCPSS status page.
  const guildPrimaries = new Map();
  const guildDistrictChannels = new Map();
  for (const gid of targetGuildIds) {
    const cfg = await getCfg(gid);
    guildPrimaries.set(gid, cfg.primary_district || 'hcpss');
    if (cfg.district_channels && typeof cfg.district_channels === 'object') {
      guildDistrictChannels.set(gid, cfg.district_channels);
    }
  }
  const primaryDistrictIds = new Set([...guildPrimaries.values()].filter(id => id !== 'hcpss'));
  for (const distMap of guildDistrictChannels.values()) {
    for (const d of Object.keys(distMap)) {
      if (d && d !== 'hcpss') primaryDistrictIds.add(d);
    }
  }
  const changedDistricts = new Set();
  if (primaryDistrictIds.size) {
    try {
      const districtStatuses = await getDistrictStatuses(env);
      for (const id of primaryDistrictIds) {
        const d = districtStatuses.find(x => x.id === id);
        if (!d || d.status === 'unavailable') continue;
        const sig = `${d.status}|${d.detail || ''}`;
        const key = `last_district_status:${id}`;
        const prev = await env.STATUS_KV.get(key);
        if (prev !== sig) {
          // First observation is a baseline, not a change.
          if (prev !== null) {
            changedDistricts.add(id);
            // District guilds get their own /history and /stats, so record the
            // change into that district's history like HCPSS changes are.
            const label = DISTRICT_STATUS_LABELS[d.status] || 'Announcement';
            const statusText = d.detail && d.status !== 'none' ? `**${label}**\n${d.detail}` : `**${label}**`;
            await trackStatusHistory(env, statusText, formatStatusDate(new Date()), DISTRICT_STATUS_TO_KEY[d.status] || 'unknown_alert', id);
          }
          await env.STATUS_KV.put(key, sig);
        }
      }
    } catch (e) {
      console.error('District change tracking failed:', e);
    }
  }

  // Storm checks and hook runs are silent unless the status actually changed —
  // no reposts, no pings, just fast detection of a new announcement. (A hook
  // ping for a page change that doesn't alter the parsed status — markup
  // tweaks, typo fixes — ends here.)
  if ((isStormCheck || isHook) && !statusChanged && changedDistricts.size === 0) {
    await handleScraperSuccessOrFailure(env, scrapeFailed, fetched.error, targetGuildIds);
    recordAnalyticsEvent(env, {
      event: 'scrape',
      status: 'unchanged',
      durationMs: Date.now() - start,
      detail: isHook ? 'hook' : 'storm'
    });
    return { ok: true, skipped: true, message: `${isHook ? 'Hook' : 'Storm'} check: status unchanged.` };
  }

  const results = [];
  const sourceLabel = isStormCheck ? 'storm-mode' : (options.source || 'unknown');

  // A scheduled check only targets the servers whose slot matched, but the
  // change it detects is global: `last_known_status` now holds the new text,
  // so no later run will ever see it as a change again. Every other server
  // whose source changed therefore gets its change-only post (and its DMs and
  // voice announcement) in this same run, exactly as a hook run would give it.
  const changeOnlyGuilds = new Set();
  if (isScheduled && !isStormCheck && (statusChanged || changedDistricts.size > 0)) {
    const active = new Set(activeGuildIds);
    for (const gid of targetGuildIds) {
      if (active.has(gid)) continue;
      const p = guildPrimaries.get(gid) || 'hcpss';
      const srcChanged = p === 'hcpss' ? statusChanged : changedDistricts.has(p);
      const distMap = guildDistrictChannels.get(gid);
      const distChanged = !!distMap && Object.keys(distMap).some(d => changedDistricts.has(d));
      if (srcChanged || distChanged) changeOnlyGuilds.add(gid);
    }
  }

  for (const guildId of [...activeGuildIds, ...changeOnlyGuilds]) {
    const config = await getCfg(guildId);
    const changeOnly = isStormCheck || isHook || changeOnlyGuilds.has(guildId);

    // Deliver updates to any configured secondary district channels
    const districtChannels = guildDistrictChannels.get(guildId);
    if (districtChannels && changedDistricts.size > 0) {
      for (const [subDist, subChanId] of Object.entries(districtChannels)) {
        if (subChanId && changedDistricts.has(subDist)) {
          try {
            const distMeta = getDistrictMeta(subDist);
            const distStatuses = await getDistrictStatuses(env);
            const distStat = distStatuses.find(x => x.id === subDist);
            const label = DISTRICT_STATUS_LABELS[distStat?.status] || 'Status Update';
            const detail = distStat?.detail ? `\n\n> ${distStat.detail}` : '';
            const color = distStat?.status === 'closed' ? 0xE74C3C : (distStat?.status === 'delayed' ? 0xE67E22 : 0x3498DB);
            await postMessageToChannel(env, {
              __channelId: subChanId,
              embeds: [{
                title: `🏫 ${distMeta?.name || subDist.toUpperCase()} — Status Change`,
                color,
                description: `**${label}**${detail}\n\n*Live update detected by district watcher.*`,
                timestamp: new Date().toISOString(),
                footer: { text: `${config.alert_embed_footer || 'School Status'} · District Watcher` }
              }]
            });
            logAction(`📢 District status change for ${distMeta?.name || subDist} posted to <#${subChanId}>.`, { guildId });
          } catch (e) {
            console.error(`District channel post failed for ${subDist} in guild ${guildId}:`, e);
          }
        }
      }
    }
    // The storm-mode toggle covers hook posts too: both are "off-schedule
    // posts when the status changes", and a guild that turned that off wants
    // its posts only at the panel-scheduled times.
    if (changeOnly && config.toggle_storm_mode === false) {
      results.push({ guildId, ok: true, skipped: true, reason: 'Storm mode disabled' });
      continue;
    }
    const primary = guildPrimaries.get(guildId) || config.primary_district || 'hcpss';
    const guildSourceChanged = primary === 'hcpss' ? statusChanged : changedDistricts.has(primary);
    if (changeOnly && !guildSourceChanged) {
      results.push({ guildId, ok: true, skipped: true, reason: 'Storm check: no change for this guild\'s district' });
      continue;
    }
    const channelId = config.alert_channel_id || (guildId === env.DISCORD_GUILD_ID ? env.DISCORD_CHANNEL_ID : null);
    const logChannelId = config.log_channel_id;
    if (!channelId) {
      // Guild hasn't configured an alert channel yet, but we should still update check timestamp & control panel
      await postLog(
        env,
        logChannelId,
        null,
        { latency },
        guildId
      );
      results.push({ guildId, ok: true, skipped: true, reason: 'No alert channel configured' });
      continue;
    }
    // ping_role_ids is an object keyed by NWS category since the ping-roles
    // expansion; legacy flat arrays migrate to { default: [...] } in
    // getEffectiveConfig (which getCfg already applied). The status-post
    // fallback here is the default category only.
    const pingMap = config.ping_role_ids && typeof config.ping_role_ids === 'object' && !Array.isArray(config.ping_role_ids)
      ? config.ping_role_ids
      : {};
    const pingRoleIds = Array.isArray(pingMap.default) ? pingMap.default : [];

    // Get the status payload for THIS guild (incorporates any active override for this guild)
    const builtStatus = await buildStatusPayload(env, {
      includeComponents: true,
      guildId,
      cards,
      error,
      stale: isStale,
      staleAt,
      checkedAt: new Date()
    });

    const statusKey = builtStatus.statusKey || 'normal_operations';

    let roleId = undefined;
    if (config.status_ping_roles) {
      roleId = config.status_ping_roles[statusKey];
    }

    let rolesToPing = [];
    if (roleId) {
      rolesToPing = [roleId];
    } else if (roleId === undefined && statusKey !== 'normal_operations') {
      rolesToPing = pingRoleIds;
    }

    const pingsEnabled = config.toggle_pings !== false;
    const content = (pingsEnabled && rolesToPing.length) ? rolesToPing.map(id => `<@&${id}>`).join(' ') : '';
    const payload = {
      ...builtStatus.payload,
      content,
      allowed_mentions: (pingsEnabled && rolesToPing.length) ? { roles: rolesToPing } : { parse: [] },
      __channelId: channelId
    };

    // Every check posts the latest status, changed or not (the previous status
    // message is deleted after the new one goes out). The only exception is a
    // scraper error during a scheduled or hook run — the failure alert system
    // covers that; only explicit manual checks show the error embed.
    const shouldPostAlert = (!isScheduled && !isHook) || !builtStatus.isError;

    let postedMessageId = null;
    if (shouldPostAlert) {
      const postResult = await postMessageToChannel(env, payload);
      if (!postResult.ok) {
        const postError = await postResult.text();
        await postLog(
          env,
          logChannelId,
          `❌ HCPSS status check failed (source: ${sourceLabel}): ${postError}`,
          { latency },
          guildId
        );
        await recordAlertPostFailure(env, guildId, channelId, logChannelId);
        results.push({ guildId, ok: false, error: postError, status: postResult.status });
        continue;
      }

      // A successful post ends any broken-channel failure streak. Only spend a
      // delete (1,000/day quota) when a streak is actually recorded.
      try {
        if (await env.STATUS_KV.get(`alert_post_failures:${guildId}`)) {
          await env.STATUS_KV.delete(`alert_post_failures:${guildId}`);
        }
      } catch {}

      const postedMessage = await postResult.json();
      postedMessageId = postedMessage.id;

      const previousMessageId = await env.STATUS_KV.get(`last_message_id:${guildId}`);
      const previousChannelId = await env.STATUS_KV.get(`last_channel_id:${guildId}`);

      await env.STATUS_KV.put(`last_message_id:${guildId}`, postedMessageId);
      await env.STATUS_KV.put(`last_channel_id:${guildId}`, channelId);

      if (previousMessageId && previousMessageId !== postedMessageId) {
        const deleteChannelId = previousChannelId || channelId;
        await discordFetch(`https://discord.com/api/v10/channels/${deleteChannelId}/messages/${previousMessageId}`, {
          method: 'DELETE',
          headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}` }
        }).catch(() => {});
      }
      // Last night's heads-up (weather alerts, outages, roads) goes with the old
      // status: it was never deleted, so it piled up under each morning's post.
      await clearStaleHeadsUp(env, guildId, formatYmdNY(new Date())).catch(() => {});

      await postLog(
        env,
        logChannelId,
        `${isStale ? '⚠️' : isStormCheck ? '🌨️' : (isHook || changeOnlyGuilds.has(guildId)) ? '📡' : '✅'} HCPSS status check posted${isStale ? ' (stale fallback — live page unreachable)' : isStormCheck ? ' (storm mode detected a status change)' : (isHook || changeOnlyGuilds.has(guildId)) ? ' (off-schedule change detected)' : ''} (source: ${sourceLabel}${options.invokerId ? `, by: <@${options.invokerId}>` : ''}) to <#${channelId}>. [Jump to Message](https://discord.com/channels/${guildId}/${channelId}/${postedMessageId})`,
        { latency },
        guildId
      );

      // DM subscribers and announce in active voice channels when status actually changed.
      if (guildSourceChanged && !builtStatus.isOverride) {
        const { label: statusLabel, source } = statusAnnouncement(statusKey, primary, cards);
        await dispatchVoiceAnnouncement(env, guildId, `${source} Status Update (${statusLabel})`);

        const dmCount = await notifySubscribers(env, guildId, builtStatus.payload.embeds, source);
        if (dmCount > 0) {
          // A detail of the post logged just above, not its own panel entry.
          logAction(`🔔 Status change DM sent to ${dmCount} subscriber(s).`, { guildId });
        }
      }

      results.push({ guildId, ok: true, id: postedMessageId });
    } else {
      // Scheduled check hit a scraper error: don't post the error embed on a schedule.
      await postLog(
        env,
        logChannelId,
        `⚠️ HCPSS status check errored (source: ${sourceLabel}) — error status not posted.`,
        { latency },
        guildId
      );
      results.push({ guildId, ok: true, skipped: true });
    }
  }

  // Handle global scraper success/failure tracking. A stale fallback still
  // counts as a scrape failure so consecutive-failure alerts keep working.
  await handleScraperSuccessOrFailure(env, scrapeFailed, fetched.error, targetGuildIds);

  const successCount = results.filter(r => r.ok).length;
  const failureCount = results.filter(r => !r.ok).length;
  const isErr = liveStatusResult.isError || failureCount > 0;

  const firstSuccessId = results.find(r => r.ok && r.id)?.id || null;

  recordAnalyticsEvent(env, {
    event: 'scrape',
    status: isErr ? 'error' : (liveStatusResult.statusKey || 'ok'),
    durationMs: Date.now() - start,
    detail: `guilds:${targetGuildIds.length},ok:${successCount},err:${failureCount}`
  });

  return {
    ok: failureCount === 0,
    id: firstSuccessId,
    isError: isErr,
    error: liveStatusResult.error && liveStatusResult.error.message,
    message: `Processed ${targetGuildIds.length} guilds. Success: ${successCount}, Failures: ${failureCount}`
  };
}

// A member's private /status or Check-again click just rendered the current
// page; if what they saw differs from the tracked status, run the change-only
// pass so the channel posts go out now instead of waiting for the next poll.
// The pass re-verifies against a live scrape and dedupes, so a stale view or
// a race between two clicks still can't double-post. Never throws.
export async function maybePushMemberCheckChange(env, builtStatus, guildId) {
  try {
    if (!env || !env.STATUS_KV || !builtStatus || builtStatus.isOverride || builtStatus.isError) return;
    const config = getEffectiveConfig(await getConfig(env, guildId));
    const first = builtStatus.payload && Array.isArray(builtStatus.payload.embeds) ? builtStatus.payload.embeds[0] : null;
    const text = first ? (first.description || '') : '';
    if (!text) return;
    // District-primary guilds see their district's announcements — the HCPSS
    // text comparison below only fits HCPSS views. (The change-only pass does
    // track district changes, but it needs an HCPSS-side trigger signal.)
    if (!config.primary_district || config.primary_district === 'hcpss') {
      const last = await env.STATUS_KV.get('last_known_status');
      if (last !== null && last !== text) {
        // The status itself changed: a new post, with its pings.
        await doCheckAndPost(env, { source: 'member-check', changeOnly: true });
        return;
      }
    }
    // Same status, but anything else this check saw that the posted one doesn't
    // show (a new weather alert, outage numbers, roads, the calendar line):
    // the posted status is brought up to date in place. No new post, no ping.
    await maybeRefreshPostedStatus(env, builtStatus, guildId);
  } catch (e) {
    console.error('Member-check change push failed:', e);
  }
}

// What a status embed shows, without what only says when it was checked or
// who sees it (the footer, the timestamp) — so a member's private view and the
// posted message compare equal when they say the same thing. Pure; exported
// for tests.
export function statusEmbedsFingerprint(embeds) {
  const t = (v) => String(v ?? '').trim();
  return JSON.stringify((Array.isArray(embeds) ? embeds : []).map(e => ({
    title: t(e && e.title),
    url: t(e && e.url),
    description: t(e && e.description),
    fields: (e && Array.isArray(e.fields) ? e.fields : []).map(f => [t(f && f.name), t(f && f.value)])
  })));
}

// Edits the posted status message when a fresh check shows something it
// doesn't. Reads the posted message back from Discord to compare (a Discord
// read, no KV write); edits embeds and buttons only, so its role mentions stay
// and nobody is pinged again. Returns whether it edited. Never throws.
export async function maybeRefreshPostedStatus(env, builtStatus, guildId) {
  try {
    if (!env || !env.STATUS_KV || !env.DISCORD_BOT_TOKEN || !guildId) return false;
    if (!builtStatus || builtStatus.isOverride || builtStatus.isError || builtStatus.stale) return false;
    const [messageId, channelId] = await Promise.all([
      env.STATUS_KV.get(`last_message_id:${guildId}`),
      env.STATUS_KV.get(`last_channel_id:${guildId}`)
    ]);
    if (!messageId || !channelId) return false;
    const url = `https://discord.com/api/v10/channels/${channelId}/messages/${messageId}`;
    const posted = await discordFetch(url, { headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}` } });
    if (!posted.ok) return false;   // (deleted, or no access: the next scheduled check reposts)
    const message = await posted.json();
    const seen = builtStatus.payload && builtStatus.payload.embeds;
    if (statusEmbedsFingerprint(message && message.embeds) === statusEmbedsFingerprint(seen)) return false;

    // Rebuilt the way the channel shows it (its own footer, its buttons), from
    // the check that just ran.
    const fresh = await buildStatusPayload(env, { includeComponents: true, guildId, checkedAt: new Date() });
    if (fresh.isError || fresh.isOverride) return false;
    const resp = await discordFetch(url, {
      method: 'PATCH',
      headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ embeds: fresh.payload.embeds, components: fresh.payload.components || [] })
    });
    if (!resp.ok) return false;
    logAction('🔄 A member\'s check saw something new: the posted status was updated in place.', { guildId });
    return true;
  } catch (e) {
    console.error('Posted status refresh failed:', e);
    return false;
  }
}
