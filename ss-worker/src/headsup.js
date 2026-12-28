// Night-before heads-up: a 7:00 PM ET post when the Closure Outlook reaches
// High or Very High while the guild's district still shows Normal Operations —
// so families hear "tomorrow looks rough" the evening before instead of at 5 AM.
// The watch keeps running every 15 minutes until 11:45 PM: if the outlook
// climbs a tier after the first post (or first reaches High later in the
// evening), an escalation update goes out — one post per tier per night.
// On by default (it only ever fires on high-outlook storm evenings);
// toggle_heads_up in Feature Toggles turns it off.
// Guilds following a neighboring district get a heads-up built from that
// district's own weather zone, county, and announcement source.

import { getEasternTimeStr, eveningTickSlot, formatYmdNY } from './timeutil.js';
import { getActiveWeatherAlerts, hasStormAlert, formatWeatherAlertLines } from './weather.js';
import {
  getDistrictStatuses,
  formatDistrictLines,
  getDistrictMeta,
  DISTRICT_STATUS_TO_KEY,
  statusKeyToDistrictStatus,
  HCPSS_COUNTY
} from './districts.js';
import { computeClosureOutlook, formatOutlookLines, OUTLOOK_LEVELS } from './outlook.js';
import { getSnowfallForecast, formatSnowfallLines } from './snowfall.js';
import { getCountyOutagePicture } from './outages.js';
import { getChartIncidents, formatRoadLines } from './roads.js';
import { getStatusCards, determineStatusKey, alertCardOf, statusDateInfo, HCPSS_URL } from './scraper.js';
import { getConfig, getEffectiveConfig } from './config.js';
import { trackOldMessage } from './statusmsgs.js';
import { discordFetch } from './discord.js';
import { logAction } from './actionlog.js';
import { noSchoolReason, addDaysYmd } from './session.js';

export const HEADS_UP_TIME = '19:00';
export const HEADS_UP_LEVELS = ['high', 'very_high'];

export const OUTLOOK_RANK = { none: 0, low: 1, moderate: 2, high: 3, very_high: 4 };

export function shouldSendHeadsUp(outlook, statusKey) {
  return !!outlook &&
    HEADS_UP_LEVELS.includes(outlook.level) &&
    statusKey === 'normal_operations';
}

// A guild's per-night state is "<ymd>|<level>" — the highest tier already
// announced that evening. A new post goes out only for a strictly higher tier.
export function parseHeadsUpState(raw) {
  const [ymd, level] = String(raw || '').split('|');
  // Entries written before escalation existed are a bare ymd: treat them as
  // already announced at the top tier so a deploy never double-posts.
  return { ymd: ymd || '', level: level || (ymd ? 'very_high' : 'none') };
}

export function shouldEscalate(state, todayYmd, newLevel) {
  if (state.ymd !== todayYmd) return true;
  return (OUTLOOK_RANK[newLevel] || 0) > (OUTLOOK_RANK[state.level] || 0);
}

// Builds everything one district's heads-up needs (outlook, embed fields,
// link), or null when that district's evening doesn't warrant one. The data
// getters are all KV-cached, so sharing across districts is free.
// Status that matters for *tomorrow*. At 7 PM the HCPSS page often still
// shows this morning's delay or early dismissal; that said nothing about
// tomorrow but suppressed the heads-up. A card dated before tomorrow counts as
// "nothing announced for tomorrow yet". Pure; exported for tests.
export function statusKeyForTomorrow(cards, tomorrowYmd, now = new Date()) {
  if (!cards) return 'normal_operations';
  const key = determineStatusKey(cards);
  if (key === 'normal_operations' || !tomorrowYmd) return key;
  const card = alertCardOf(cards);
  const ymd = card && card.date ? statusDateInfo(card.date, now).ymd : '';
  return ymd && ymd < tomorrowYmd ? 'normal_operations' : key;
}

async function buildHeadsUpContext(env, districtId, tomorrowYmd = '') {
  const isHcpss = districtId === 'hcpss';
  const meta = isHcpss ? null : getDistrictMeta(districtId);
  if (!isHcpss && !meta) return null;

  const zone = isHcpss ? undefined : meta.nwsZone;
  const county = isHcpss ? HCPSS_COUNTY : meta.county;
  const name = isHcpss ? 'Howard County' : meta.name;

  const alerts = zone ? await getActiveWeatherAlerts(env, zone) : await getActiveWeatherAlerts(env);
  if (!hasStormAlert(alerts)) return null;

  const districtStatuses = await getDistrictStatuses(env);

  // The neighbor list for the outlook: everyone but this district, plus HCPSS
  // itself when the primary district is a neighbor.
  let statusKey = 'normal_operations';
  let neighbors;
  if (isHcpss) {
    neighbors = districtStatuses;
    const fetched = await getStatusCards(env);
    statusKey = statusKeyForTomorrow(fetched.cards, tomorrowYmd);
  } else {
    const mine = districtStatuses.find(d => d.id === districtId);
    if (!mine || mine.status === 'unavailable') return null;
    statusKey = DISTRICT_STATUS_TO_KEY[mine.status] || 'unknown_alert';
    neighbors = districtStatuses.filter(d => d.id !== districtId);
    try {
      const fetched = await getStatusCards(env);
      if (fetched.cards) {
        neighbors = [
          { id: 'hcpss', name: 'Howard Co.', status: statusKeyToDistrictStatus(statusKeyForTomorrow(fetched.cards, tomorrowYmd)), detail: '' },
          ...neighbors
        ];
      }
    } catch {}
  }

  const outagePicture = await getCountyOutagePicture(env, county);
  const outlook = computeClosureOutlook(alerts, neighbors, {
    outagePercent: outagePicture.percent
  });
  if (!shouldSendHeadsUp(outlook, statusKey)) return null;

  return {
    outlook,
    name,
    // The snowfall forecast comes from the Howard County gridpoint, so label
    // it honestly for guilds following a neighboring district.
    snowName: isHcpss ? name : 'Region',
    url: isHcpss ? HCPSS_URL : meta.url,
    snowLines: formatSnowfallLines(await getSnowfallForecast(env)),
    alertLines: formatWeatherAlertLines(alerts),
    districtLines: formatDistrictLines(neighbors),
    outageLine: outagePicture.line,
    roadLines: formatRoadLines(await getChartIncidents(env), county)
  };
}

// Runs from the per-minute cron on evening quarter-hour ticks; sends at most
// one post per outlook tier per guild per night. Never throws.
// --- The heads-up's own message: one at a time, gone once it's old news ---
//
// The heads-up is a status post (outlook, weather alerts, outages, roads), and it
// has to clean up after itself the way the status post does. It used to post a
// new message for every tier it climbed and never delete anything, so a rough
// evening left the first heads-up, its escalation update, and both of them
// still sitting there under the next morning's real status. Now each post
// replaces the one before it, and the first status post on a later day (the
// morning it was warning about) removes it.
//
// Stored as `ymd|channelId|messageId` under `headsup_msg:<guild>`. The TTL is a
// backstop only: it lets a key nothing came back for expire on its own instead
// of costing a delete.
const HEADS_UP_MSG_TTL_S = 3 * 86400;

export function headsUpMessageValue(ymd, channelId, messageId) {
  return `${ymd}|${channelId}|${messageId}`;
}

export function parseHeadsUpMessage(raw) {
  const parts = String(raw || '').split('|');
  if (parts.length !== 3 || !/^\d{4}-\d{2}-\d{2}$/.test(parts[0]) || !/^\d+$/.test(parts[1]) || !/^\d+$/.test(parts[2])) return null;
  return { ymd: parts[0], channelId: parts[1], messageId: parts[2] };
}

// Deletes a heads-up message. Already gone (404) counts as done. Never throws.
export async function deleteHeadsUpMessage(env, msg) {
  if (!msg) return true;
  try {
    const resp = await discordFetch(`https://discord.com/api/v10/channels/${msg.channelId}/messages/${msg.messageId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}` }
    });
    if (resp.ok || resp.status === 404) return true;
    console.error(`Heads-up delete failed (${msg.channelId}/${msg.messageId}): ${resp.status}`);
    return false;
  } catch (e) {
    console.error('Heads-up delete threw:', e);
    return false;
  }
}

// Called after a status post: a heads-up from an earlier evening is old news
// once the morning's status is up, so it goes. One from tonight stays (an
// evening scheduled check would otherwise remove the warning it's next to).
// A read on every status post, a delete only when there's one to remove.
export async function clearStaleHeadsUp(env, guildId, todayYmd) {
  if (!env || !env.STATUS_KV || !guildId) return false;
  const key = `headsup_msg:${guildId}`;
  const raw = await env.STATUS_KV.get(key);
  if (!raw) return false;
  const msg = parseHeadsUpMessage(raw);
  if (msg && msg.ymd >= todayYmd) return false;
  // Kept if the delete didn't go through, so the next status post tries again.
  if (!(await deleteHeadsUpMessage(env, msg))) return false;
  await env.STATUS_KV.delete(key);
  return true;
}

// Who the heads-up pings: the default weather role, or — on a server that only
// set up per-hazard roles (winter, heat, ...) — the winter role, since a
// possible closing or delay is a winter-weather call. With neither it pings
// nobody (it used to with only per-hazard roles set, so the heads-up went out
// silently on exactly the servers most likely to want it).
export function headsUpPingRoles(pingRoleIds) {
  const map = pingRoleIds && typeof pingRoleIds === 'object' ? pingRoleIds : {};
  if (Array.isArray(map)) return map.filter(Boolean);
  const pick = (k) => (Array.isArray(map[k]) ? map[k].filter(Boolean) : []);
  return pick('default').length ? pick('default') : pick('winter');
}

export async function maybeSendHeadsUp(env) {
  if (!env || !env.STATUS_KV) return { sent: 0 };
  const now = new Date();
  const slot = eveningTickSlot(getEasternTimeStr(now));
  if (!slot) return { sent: 0 };

  const todayYmd = formatYmdNY(now);
  const slotVal = `${todayYmd} ${slot}`;
  if (await env.STATUS_KV.get('last_headsup_slot') === slotVal) return { sent: 0 };
  await env.STATUS_KV.put('last_headsup_slot', slotVal);

  let guildIds = [];
  const rawIndex = await env.STATUS_KV.get('guild_index');
  if (rawIndex) {
    try {
      const parsed = JSON.parse(rawIndex);
      if (Array.isArray(parsed)) guildIds = parsed.filter(Boolean);
    } catch {}
  }
  if (env.DISCORD_GUILD_ID && !guildIds.includes(env.DISCORD_GUILD_ID)) {
    guildIds.push(env.DISCORD_GUILD_ID);
  }

  // The heads-up is about *tomorrow*, so that is the day the session gate has
  // to ask about — a Sunday-evening post is about Monday, and a Dec 26 post
  // about a day inside winter break shouldn't go out at all.
  const tomorrowYmd = addDaysYmd(todayYmd, 1);

  // Cheap pass first: only guilds that want a heads-up and could still climb
  // a tier tonight (very_high is the ceiling — nothing left to announce).
  const wanting = [];
  for (const gid of guildIds) {
    const cfg = getEffectiveConfig(await getConfig(env, gid));
    if (cfg.toggle_heads_up === false || !cfg.alert_channel_id) continue;
    if (cfg.toggle_session_gate !== false &&
        noSchoolReason(tomorrowYmd, cfg.primary_district || 'hcpss')) continue;
    const state = parseHeadsUpState(await env.STATUS_KV.get(`last_headsup_day:${gid}`));
    if (state.ymd === todayYmd && state.level === 'very_high') continue;
    wanting.push({ gid, cfg, state });
  }
  if (!wanting.length) return { sent: 0 };

  // One context per distinct primary district; null means "no heads-up tonight".
  const contexts = new Map();

  let sent = 0;
  const token = env.DISCORD_BOT_TOKEN;
  for (const { gid, cfg, state } of wanting) {
    const primary = cfg.primary_district && cfg.primary_district !== 'hcpss' ? cfg.primary_district : 'hcpss';
    if (!contexts.has(primary)) {
      try {
        contexts.set(primary, await buildHeadsUpContext(env, primary, tomorrowYmd));
      } catch (e) {
        console.error(`Heads-up context failed for district ${primary}:`, e);
        contexts.set(primary, null);
      }
    }
    const ctx = contexts.get(primary);
    if (!ctx) continue;
    if (!shouldEscalate(state, todayYmd, ctx.outlook.level)) continue;

    // A repeat post tonight is an escalation update, not the first heads-up.
    const isEscalation = state.ymd === todayYmd;

    // Mark before posting so a delayed cron tick can't double-post.
    await env.STATUS_KV.put(`last_headsup_day:${gid}`, `${todayYmd}|${ctx.outlook.level}`);

    const levelMeta = OUTLOOK_LEVELS[ctx.outlook.level];
    const embed = {
      title: isEscalation
        ? `🌙 Outlook Update: Now ${levelMeta ? levelMeta.label : 'Higher'}`
        : '🌙 Heads-Up: Possible Closing or Delay Tomorrow',
      url: ctx.url,
      color: ctx.outlook.level === 'very_high' ? 0xE74C3C : 0xE67E22,
      description: (isEscalation
          ? `The Closure Outlook has climbed since this evening's heads-up.\n\n`
          : '') +
        `${formatOutlookLines(ctx.outlook)}\n\n` +
        `Districts usually announce weather closings and delays by early morning. ` +
        `Storm mode will check every 15 minutes from 4:30–7:30 AM ET and post the moment anything changes.`,
      timestamp: now.toISOString(),
      footer: { text: `${cfg.alert_embed_footer || 'School Status'} · Night-Before Heads-Up` }
    };
    const fields = [];
    if (ctx.snowLines) fields.push({ name: `🌨️ Snowfall Forecast — ${ctx.snowName}`, value: ctx.snowLines });
    if (ctx.alertLines) fields.push({ name: '⛅ Active Weather Alerts', value: ctx.alertLines });
    if (ctx.outageLine) fields.push({ name: `🔌 Power Outages — ${ctx.name}`, value: ctx.outageLine });
    if (ctx.roadLines) fields.push({ name: `🛣️ Road Conditions — ${ctx.name}`, value: ctx.roadLines });
    if (ctx.districtLines) fields.push({ name: '🏫 Nearby Districts', value: ctx.districtLines });
    if (fields.length) embed.fields = fields;

    const pingsEnabled = cfg.toggle_pings !== false;
    // ping_role_ids is an object keyed by alert category since the ping-roles
    // expansion (getEffectiveConfig migrates the legacy flat array into
    // `default`), so the old Array.isArray check never matched and the
    // heads-up never pinged anyone.
    const roleIds = pingsEnabled ? headsUpPingRoles(cfg.ping_role_ids) : [];
    const content = roleIds.length ? roleIds.map(id => `<@&${id}>`).join(' ') : '';

    // The one it replaces (tonight's earlier heads-up, or an older one nothing cleared).
    const previous = parseHeadsUpMessage(await env.STATUS_KV.get(`headsup_msg:${gid}`));

    try {
      const resp = await discordFetch(`https://discord.com/api/v10/channels/${cfg.alert_channel_id}/messages`, {
        method: 'POST',
        headers: {
          Authorization: `Bot ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          content,
          embeds: [embed],
          allowed_mentions: roleIds.length ? { roles: roleIds } : { parse: [] }
        })
      });
      if (resp.ok) {
        sent++;
        const posted = await resp.json().catch(() => null);
        if (posted && posted.id) {
          await env.STATUS_KV.put(`headsup_msg:${gid}`, headsUpMessageValue(todayYmd, cfg.alert_channel_id, String(posted.id)),
            { expirationTtl: HEADS_UP_MSG_TTL_S });
        }
        // Only now, with the new one up: a failed post never leaves the channel with neither.
        if (previous && !(posted && String(posted.id) === previous.messageId) && !(await deleteHeadsUpMessage(env, previous))) {
          // Its record now names the new one: the next status post takes this one down.
          await trackOldMessage(env, gid, previous.channelId, previous.messageId);
        }
        logAction(`🌙 Night-before ${isEscalation ? 'outlook escalation' : 'heads-up'} (${ctx.outlook.level}) posted to <#${cfg.alert_channel_id}>.`, { guildId: gid });
      } else {
        console.error(`Heads-up post failed for guild ${gid}: ${resp.status}`);
      }
    } catch (e) {
      console.error('Heads-up post failed:', e);
    }
  }
  return { sent };
}
