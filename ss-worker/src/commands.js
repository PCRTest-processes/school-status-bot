// Slash command runners and control-panel quick-action handlers.

import { EPHEMERAL_FLAG, ALL_STATUS_LABELS, STATUS_LABELS, SCHOOL_CALENDAR_EVENTS } from './constants.js';
import { formatCheckedAt, formatStatusDate, formatYmdNY, getEasternTimeStr, isInStormWindow, nextScheduledTime, formatScheduleTimeLabel } from './timeutil.js';
import { HCPSS_URL, getStatusCards, determineStatusKey } from './scraper.js';
import { getStatusHistory, computeIncidentStats, getYearlyStats, schoolYearLabel, INCIDENT_KEYS, distinctIncidents } from './history.js';
import { getDistrictStatuses, formatDistrictLines, getDistrictMeta, statusKeyToDistrictStatus, HCPSS_COUNTY, DISTRICTS } from './districts.js';
import { buildDecisionWatchEntries, buildDecisionWatchDescription } from './decisionwatch.js';
import { getCommandOption, getInvokerId, updateInteractionOriginal } from './discord.js';
import { getConfig, setConfig, getEffectiveConfig, setOverride, clearOverride, getActiveOverride, canUseCommands } from './config.js';
import { refreshPanelMessage } from './panel.js';
import { doCheckAndPost, maybePushMemberCheckChange } from './check.js';
import { footerWithCheckedAt, buildStatusPayload } from './embeds.js';
import { getCalendarEvent, putCalendarEvent, deleteCalendarEvent, listCalendarEvents } from './calendar.js';
import { noSchoolReason, calendarExhaustion, addDaysYmd } from './session.js';
import { getSourceHealth, formatSourceHealth } from './sourcehealth.js';
import { getActiveWeatherAlerts, getCachedWeatherAlerts, formatWeatherAlertLines, hasStormAlert, DEFAULT_NWS_ZONE } from './weather.js';
import { computeClosureOutlook, formatOutlookLines, OUTLOOK_LEVELS } from './outlook.js';
import { getBgeOutages, getCountyOutage, outagePercent, getCountyOutagePicture, getKubraUtilitySummaries } from './outages.js';
import { getSnowfallForecast, formatSnowfallLines } from './snowfall.js';
import { getOutlookPredictions, summarizeOutlookAccuracy, formatOutlookAccuracyLines } from './outlookaccuracy.js';
import { computeSnowDayBudget } from './snowbudget.js';
import { toggleSubscriber, getSubscribers } from './subscriptions.js';
import { getSchoolSubscriptions, setSchoolSubscription, clearSchoolSubscription, MAX_SCHOOL_NAME_LENGTH } from './schoolsubs.js';
import { getGreetedUserIds } from './greeter.js';
import { TERMS_MD, PRIVACY_MD } from './legal.js';
import { buildLogsUrl } from './workerlogs.js';
import { logAction } from './actionlog.js';
import { dispatchVoiceAnnouncement } from './voice.js';

export async function runCalendarCommand(env, guildId = '') {
  const checkedAt = new Date();
  const events = [];

  // This server's dynamic events overlay the built-in school calendar.
  const dynamicByDate = {};
  if (env && env.STATUS_KV) {
    try {
      for (const e of await listCalendarEvents(env, guildId)) dynamicByDate[e.dateStr] = e.eventStr;
    } catch {}
  }

  // Step by calendar day, not by 24 hours: late on the night before the
  // spring DST change, now + 24h lands two calendar days ahead and skipped a day.
  const todayYmd = formatYmdNY(checkedAt);
  for (let i = 0; i < 7; i++) {
    const ymd = addDaysYmd(todayYmd, i);
    const event = dynamicByDate[ymd] || SCHOOL_CALENDAR_EVENTS[ymd];
    if (event) {
      const [y, m, d] = ymd.split('-').map(Number);
      // Noon UTC is the same calendar day in Eastern time.
      events.push({ ymd, dateStr: formatStatusDate(new Date(Date.UTC(y, m - 1, d, 12))), event });
    }
  }

  const embed = {
    title: '🗓️ HCPSS Upcoming Calendar Events (Next 7 Days)',
    color: 3066993,
    timestamp: checkedAt.toISOString(),
    footer: { text: 'School Status' }
  };

  if (events.length === 0) {
    embed.description = 'No scheduled closures or events in the next 7 days.';
  } else {
    embed.description = events.map(e => `**${e.dateStr}**\n${e.event}`).join('\n\n');
  }

  return {
    embeds: [embed],
    flags: EPHEMERAL_FLAG
  };
}

// The shared text lives in legal.js, which also serves it as web pages at
// GET /terms and GET /privacy.
export function runTermsCommand() {
  return {
    embeds: [{
      title: '📄 School Status — Terms and Conditions',
      color: 0x5865F2,
      description: TERMS_MD,
      timestamp: new Date().toISOString(),
      footer: { text: 'School Status' }
    }],
    flags: EPHEMERAL_FLAG
  };
}

export function runPrivacyCommand() {
  return {
    embeds: [{
      title: '🔒 School Status — Privacy Policy',
      color: 0x5865F2,
      description: PRIVACY_MD,
      timestamp: new Date().toISOString(),
      footer: { text: 'School Status' }
    }],
    flags: EPHEMERAL_FLAG
  };
}

export function runWidgetCommand(env = {}) {
  const baseUrl = (env && env.PUBLIC_BASE_URL) || 'https://ss-worker.kodymcmonagle808.workers.dev';
  const apiUrl = `${baseUrl}/api/status`;

  const scriptableSnippet = `// HCPSS Status Widget for Scriptable (iOS)
const req = new Request("${apiUrl}");
const data = await req.loadJSON();

let w = new ListWidget();
w.backgroundColor = new Color("#1e1f22");

let t1 = w.addText("🏫 " + (data.districtName || "HCPSS Status"));
t1.font = Font.boldSystemFont(12);
t1.textColor = new Color("#949ba4");

w.addSpacer(4);
let t2 = w.addText(data.statusText || "Normal Operations");
t2.font = Font.boldSystemFont(16);
t2.textColor = (data.status === "schools_closed" || data.status === "schools_and_offices_closed") 
  ? new Color("#ed4245") 
  : new Color("#57f287");

w.addSpacer(4);
let t3 = w.addText(data.abDay ? ("Today: " + data.abDay + " Day") : "Regular Schedule");
t3.font = Font.systemFont(13);
t3.textColor = new Color("#dbdee1");

Script.setWidget(w);
Script.complete();`;

  return {
    embeds: [{
      title: '📱 iOS / iPhone Live School Status Widget Setup',
      color: 0x3498DB,
      description:
        `Track live school operating status and A/B days right from your iPhone Home Screen or Lock Screen!\n\n` +
        `**📡 Live API Endpoint:**\n` +
        `\`${apiUrl}\`\n\n` +
        `━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
        `### 🚀 Method 1: Apple Shortcuts (No Apps to Install!)\n` +
        `1. Open the built-in **Shortcuts** app on your iPhone and tap **+** (New Shortcut).\n` +
        `2. Add action: **Get Contents of URL** ➔ enter \`${apiUrl}\`\n` +
        `3. Add action: **Get Dictionary Value** ➔ Key: \`statusText\`\n` +
        `4. Add action: **Show Result** (or **Show Notification**).\n` +
        `5. On your Home Screen, touch & hold ➔ tap **+** top-left ➔ search **Shortcuts** ➔ add your widget!\n\n` +
        `━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
        `### ⚡ Method 2: Scriptable App (Live Home Screen Widget)\n` +
        `1. Download **[Scriptable](https://apps.apple.com/app/scriptable/id1405459188)** from the App Store (Free).\n` +
        `2. Open Scriptable, tap **+**, paste the code below, and name it **HCPSS Status**:\n` +
        `\`\`\`javascript\n${scriptableSnippet}\n\`\`\`\n` +
        `3. On your Home Screen, touch & hold ➔ tap **+** ➔ add a **Scriptable** widget.\n` +
        `4. Tap the widget in jiggle mode ➔ choose **HCPSS Status** as the script.\n\n` +
        `━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
        `### 🎨 Method 3: Widgy Widgets App\n` +
        `1. Download **[Widgy Widgets](https://apps.apple.com/app/widgy-widgets/id1524540481)** from the App Store.\n` +
        `2. Add a Text layer ➔ set Data to **External JSON** with URL: \`${apiUrl}\`\n` +
        `3. Select the key \`statusText\` or \`abDayLine\`.\n\n` +
        `*Updates automatically from official school status feeds.*`,
      footer: { text: 'School Status · iPhone Widget Guide' },
      timestamp: new Date().toISOString()
    }],
    flags: EPHEMERAL_FLAG
  };
}

// Deferred: scrapes the live status page and edits the ephemeral response.
export async function runStatusCommand(body, env) {
  const guildId = body.guild_id || '';
  const builtStatus = await buildStatusPayload(env, {
    footer: 'School Status - Only you can see this',
    guildId,
    // /status scrapes the live page, so this really is a fresh check.
    checkedAt: new Date()
  });
  await updateInteractionOriginal(env, body.token, {
    content: '',
    embeds: builtStatus.payload.embeds
  });
  // If this member's check just revealed a status change, push the channel
  // posts out now instead of waiting for the next poll.
  await maybePushMemberCheckChange(env, builtStatus, guildId);
}

export function runHelpCommand() {
  return {
    embeds: [{
      title: '📖 School Status — Commands & Features',
      color: 0x5865F2,
      description:
        '**For everyone:**\n' +
        '• `/status` — check the current operating status (only you see it)\n' +
        '• `/snowday` — closing/delay outlook from weather alerts, nearby districts, and outages\n' +
        '• `/calendar` — scheduled closures and events in the next 7 days\n' +
        '• `/history` — the last 10 operating status changes\n' +
        '• `/districts` — what neighboring school districts have announced\n' +
        '• `/outages` — current BGE power outage counts by county\n' +
        '• `/stats` — closure days, delays, and scraper statistics\n' +
        '• `/notify` — get a DM whenever the operating status changes (run again to stop)\n' +
        '• `/myschool` — register your school to get DMed when a notice mentions it\n' +
        '• `/searchemails` — search through archived school announcement emails\n' +
        '• `/widget` — set up live school status on your iPhone / iOS Home Screen\n' +
        '• `/screenshot` — view a live screenshot of the official HCPSS status website\n' +
        '• `/requestannouncement` — submit an announcement request (summary + optional story link) to staff\n' +
        '• `/terms` · `/privacy` — the bot\'s Terms and Privacy Policy\n\n' +
        '**Buttons on status posts:**\n' +
        '• **Check again** — re-check privately · **🔔 Notify Me** — same as `/notify`\n' +
        '• **📸 Official Screenshot** — view live website screenshot (only you see it)\n' +
        '• **Role dropdown** — pick which status changes ping you\n\n' +
        '**For bot staff:**\n' +
        '• `/post-status` — publish a fresh status post now\n' +
        '• `/override` — force a displayed status for 1–30 days\n' +
        '• `/districtchannel` — route neighboring county updates to dedicated channels\n' +
        '• `/events` — add/remove custom calendar events\n' +
        '• `/announce` — post a custom announcement embed\n' +
        '• `/health` — scraper, posting, and storm-mode health at a glance\n' +
        '• `/refresh-panel` — refresh the control panel in the log channel\n\n' +
        '**For administrators:**\n' +
        '• `/setup` — first-time setup wizard (channels, roles, notifications)\n' +
        '• `/mydata` — view or delete everything the bot stores for this server\n\n' +
        '*Automatic features (storm mode, morning digest, night-before heads-up, bus alerts, and more) are configured in the control panel in your log channel.*',
      timestamp: new Date().toISOString(),
      footer: { text: 'School Status · Unofficial — always verify with hcpss.org' }
    }],
    flags: EPHEMERAL_FLAG
  };
}

// Deferred: fetches weather, district, and outage signals, then edits the
// ephemeral response with the on-demand Closure Outlook.
export async function runSnowdayCommand(body, env) {
  const checkedAt = new Date();
  const alerts = await getActiveWeatherAlerts(env);
  const districts = await getDistrictStatuses(env);
  const outageSummary = await getBgeOutages(env);
  const outlook = computeClosureOutlook(alerts, districts, {
    outagePercent: outagePercent(getCountyOutage(outageSummary, HCPSS_COUNTY))
  });

  const embed = {
    title: '❄️ Snow Day Outlook',
    color: outlook.level === 'very_high' ? 0xE74C3C
      : outlook.level === 'high' ? 0xE67E22
      : outlook.level === 'moderate' ? 0xF1C40F
      : 0x95A5A6,
    timestamp: checkedAt.toISOString(),
    footer: { text: footerWithCheckedAt('School Status · Unofficial estimate', checkedAt) }
  };

  if (outlook.level === 'none') {
    embed.description = '⚪ **No storm signals right now.**\n\n' +
      'No active winter weather alerts for Howard County, and no nearby districts have announced closings or delays. ' +
      'Sorry — looks like a regular school day. 📚';
  } else {
    const meta = OUTLOOK_LEVELS[outlook.level] || OUTLOOK_LEVELS.low;
    embed.description = formatOutlookLines(outlook);
    const fields = [];
    const snowLines = formatSnowfallLines(await getSnowfallForecast(env));
    const alertLines = formatWeatherAlertLines(alerts);
    const districtLines = formatDistrictLines(districts);
    if (snowLines) fields.push({ name: '🌨️ Snowfall Forecast', value: snowLines });
    if (alertLines) fields.push({ name: '⛅ Active Weather Alerts', value: alertLines });
    if (districtLines) fields.push({ name: '🏫 Nearby Districts', value: districtLines });
    if (fields.length) embed.fields = fields;
    embed.title = `❄️ Snow Day Outlook — ${meta.label}`;
  }

  await updateInteractionOriginal(env, body.token, { content: '', embeds: [embed] });
}

export async function runNotifyCommand(body, env) {
  const guildId = body.guild_id || '';
  const userId = getInvokerId(body);
  if (!userId) {
    return { content: '❌ Could not determine your user ID.', flags: EPHEMERAL_FLAG };
  }
  const result = await toggleSubscriber(env, guildId, userId);
  if (result.full) {
    return { content: '❌ The subscriber list for this server is full.', flags: EPHEMERAL_FLAG };
  }
  return {
    content: result.subscribed
      ? "🔔 **Subscribed!** I'll DM you whenever the HCPSS operating status changes (not on every scheduled repost). Make sure DMs from this server's members are enabled. Run `/notify` again to unsubscribe."
      : '🔕 **Unsubscribed.** You will no longer get DMs when the status changes.',
    flags: EPHEMERAL_FLAG
  };
}

// /myschool — register (or clear) the school whose School-Specific Notices
// should be DMed to you. Open to everyone; only affects the invoker.
export async function runMySchoolCommand(body, env) {
  const guildId = body.guild_id || '';
  const userId = getInvokerId(body);
  if (!userId) {
    return { content: '❌ Could not determine your user ID.', flags: EPHEMERAL_FLAG };
  }

  const options = body && body.data && Array.isArray(body.data.options) ? body.data.options : [];
  const sub = options[0] && options[0].type === 1 ? options[0] : null;
  const subName = sub && sub.name ? String(sub.name) : '';
  const subOptions = sub && Array.isArray(sub.options) ? sub.options : [];

  if (subName === 'set') {
    const nameRaw = getCommandOption(subOptions, 'name');
    const name = (nameRaw ? String(nameRaw) : '').replace(/\s+/g, ' ').trim();
    if (name.length < 3 || name.length > MAX_SCHOOL_NAME_LENGTH) {
      return {
        content: `❌ Please give a school name between 3 and ${MAX_SCHOOL_NAME_LENGTH} characters (e.g. \`Centennial High\`).`,
        flags: EPHEMERAL_FLAG
      };
    }
    const result = await setSchoolSubscription(env, guildId, userId, name);
    if (result.full) {
      return { content: '❌ The school subscription list for this server is full.', flags: EPHEMERAL_FLAG };
    }
    return {
      content: `🏫 **Got it!** I'll DM you when a School-Specific Notice mentions **${name}**. ` +
        'Make sure DMs from this server\'s members are enabled. Run `/myschool clear` to stop.',
      flags: EPHEMERAL_FLAG
    };
  }

  if (subName === 'clear') {
    const removed = await clearSchoolSubscription(env, guildId, userId);
    return {
      content: removed
        ? `🔕 Cleared — you'll no longer get DMs about **${removed}**.`
        : 'You don\'t have a school registered here. Use `/myschool set` to pick one.',
      flags: EPHEMERAL_FLAG
    };
  }

  const subs = await getSchoolSubscriptions(env, guildId);
  const mine = subs[userId];
  return {
    content: mine
      ? `🏫 You're subscribed to notices mentioning **${mine}**. Use \`/myschool set\` to change it or \`/myschool clear\` to stop.`
      : 'You don\'t have a school registered here. Use `/myschool set` to pick one and get DMed when a notice mentions it.',
    flags: EPHEMERAL_FLAG
  };
}

// /mydata view — fulfills the Privacy Policy's promise that admins can see a
// summary of what the bot stores for their server.
export async function runMyDataViewCommand(env, guildId) {
  const stored = await getConfig(env, guildId);
  const cfg = getEffectiveConfig(stored);
  const subscribers = await getSubscribers(env, guildId);
  let schoolSubCount = 0;
  try { schoolSubCount = Object.keys(await getSchoolSubscriptions(env, guildId)).length; } catch {}
  let calendarCount = 0;
  try { calendarCount = (await listCalendarEvents(env, guildId)).length; } catch {}
  let greetedCount = 0;
  try { greetedCount = (await getGreetedUserIds(env, guildId)).size; } catch {}
  const setupDone = await env.STATUS_KV.get(`setup_done:${guildId}`);
  const rawLogs = await env.STATUS_KV.get(`panel_logs:${guildId}`);
  let logCount = 0;
  if (rawLogs) {
    try { logCount = JSON.parse(rawLogs).length; } catch {}
  }

  const pingRoleCount = Object.values(cfg.status_ping_roles || {}).filter(Boolean).length;

  // Everything else stored per server, so this page matches what
  // `/mydata delete` actually removes (it used to leave most of it out).
  const countPrefix = async (prefix) => {
    let n = 0;
    let cursor;
    try {
      do {
        const res = await env.STATUS_KV.list({ prefix, cursor });
        n += (res.keys || []).length;
        cursor = res.list_complete ? undefined : res.cursor;
      } while (cursor);
    } catch {}
    return n;
  };
  let emailLogCount = 0;
  try {
    const raw = await env.STATUS_KV.get(`email_logs:${guildId}`);
    const parsed = raw ? JSON.parse(raw) : [];
    emailLogCount = Array.isArray(parsed) ? parsed.length : 0;
  } catch {}
  let archivedEmails = 0;
  if (env.DB) {
    try {
      const row = await env.DB.prepare('SELECT count(*) AS cnt FROM emails WHERE guild_id = ?').bind(String(guildId)).first();
      archivedEmails = Number(row && row.cnt) || 0;
    } catch {}
  }
  const socialHooks = await countPrefix(`social_hook:${guildId}:`);
  const classSchedules = await countPrefix(`class_schedule:${guildId}:`);
  const applications = (await countPrefix(`dank_applied:${guildId}:`)) + (await countPrefix(`staffapp_applied:${guildId}:`));
  const joinLogsSet = !!(await env.STATUS_KV.get(`joinlogs_config:${guildId}`));

  return {
    embeds: [{
      title: '🗄️ Data Stored for This Server',
      color: 0x34495E,
      description:
        'Everything the bot keeps for this server, per the Privacy Policy (`/privacy`):\n\n' +
        `• **Server ID**: \`${guildId || '(unknown)'}\`\n` +
        `• **Setup completed**: ${setupDone === 'true' ? 'Yes' : 'No'}\n` +
        `• **Configured channels**: alerts ${cfg.alert_channel_id ? `<#${cfg.alert_channel_id}>` : '*(not set)*'} · logs ${cfg.log_channel_id ? `<#${cfg.log_channel_id}>` : '*(not set)*'}\n` +
        `• **Staff role(s)**: ${(Array.isArray(stored.staff_role_ids) && stored.staff_role_ids.length > 0) ? stored.staff_role_ids.map(id => `<@&${id}>`).join(', ') : (stored.staff_role_id ? `<@&${stored.staff_role_id}>` : '*(none — Administrators only)*')}\n` +
        `• **Notification ping roles**: ${pingRoleCount} configured\n` +
        `• **Server settings**: feature toggles, check schedule, embed colors/footer\n` +
        `• **DM subscribers**: ${subscribers.length} user ID(s) (opted in via 🔔 or \`/notify\`)\n` +
        `• **School subscriptions**: ${schoolSubCount} user(s) registered a school via \`/myschool\`\n` +
        `• **Welcomed members**: ${greetedCount} user ID(s) (so nobody is greeted twice)\n` +
        `• **Custom calendar events**: ${calendarCount}\n` +
        `• **Class schedules**: ${classSchedules} member(s) saved room numbers via \`/setupclasses\`\n` +
        `• **Application records**: ${applications} user ID(s) that applied (so nobody applies twice)\n` +
        `• **Join-log settings**: ${joinLogsSet ? 'configured (channel and role IDs)' : 'not set'}\n` +
        `• **Social webhook links**: ${socialHooks}\n` +
        `• **School email notices**: ${emailLogCount} recent post(s) listed, ${archivedEmails} email(s) archived for search (subject, text and AI summary)\n` +
        `• **Panel log lines**: ${logCount} (the control panel's Recent Logs list)\n` +
        `• **Bookkeeping**: last posted message/channel IDs, last check timestamps\n\n` +
        'Members are stored only as Discord user IDs, except for the class schedules above. ' +
        'Archived school emails keep their full text.\n' +
        'Use `/mydata delete` to erase all of it, or simply remove the bot — departed servers are purged automatically within a day.\n' +
        'Separately, the bot writes an operational log of its own actions (what it posted, which settings ' +
        'changed and by whom) to its hosting platform, readable on the panel\'s **System Logs** page. ' +
        'Those lines age out on the platform\'s schedule in a few days and `/mydata delete` does not reach them.',
      timestamp: new Date().toISOString(),
      footer: { text: 'School Status' }
    }],
    flags: EPHEMERAL_FLAG
  };
}

// /mydata delete — a destructive action, so it asks for confirmation first.
export function runMyDataDeletePrompt() {
  return {
    content: '⚠️ **Delete all server data?**\n\n' +
      'This permanently erases everything the bot stores for this server: configuration, ' +
      'notification role mappings, DM subscriber list, school subscriptions, custom calendar events, ' +
      'welcomed-member records, and system logs. The bot will stop posting here until `/setup` is run again.\n\n' +
      'Are you sure?',
    components: [{
      type: 1,
      components: [
        { type: 2, style: 4, label: 'Yes, delete everything', custom_id: 'mydata_delete_confirm' },
        { type: 2, style: 2, label: 'Cancel', custom_id: 'mydata_delete_cancel' }
      ]
    }],
    flags: EPHEMERAL_FLAG
  };
}

// History entries recorded before this guild was set up are hidden, so each
// server's history starts at its own setup. Guilds without a created_at
// (configured before the field existed) see the full district history.
async function getGuildJoinedAt(env, guildId) {
  if (!guildId) return 0;
  const stored = await getConfig(env, guildId);
  return Number(stored.created_at) || 0;
}

// Guilds following a neighboring district read that district's own history and
// yearly stats; everyone else gets the HCPSS ones. Returns '' for HCPSS.
async function getGuildHistoryDistrict(env, guildId) {
  if (!guildId) return '';
  const cfg = getEffectiveConfig(await getConfig(env, guildId));
  return cfg.primary_district && cfg.primary_district !== 'hcpss' ? cfg.primary_district : '';
}

export async function runHistoryCommand(env, guildId = '') {
  const checkedAt = new Date();
  const joinedAt = await getGuildJoinedAt(env, guildId);
  const districtId = await getGuildHistoryDistrict(env, guildId);
  const meta = districtId ? getDistrictMeta(districtId) : null;
  const history = (await getStatusHistory(env, districtId)).filter(h => h.timestamp >= joinedAt);

  const embed = {
    title: meta ? `📜 ${meta.name} Schools — Recent Status History` : '📜 HCPSS Recent Status History',
    color: 3066993,
    timestamp: checkedAt.toISOString(),
    footer: { text: `School Status · ${history.length} change(s) recorded${joinedAt ? ' since this server was set up' : ''}` }
  };

  if (history.length === 0) {
    embed.description = 'No status history recorded yet. History starts recording on changes.';
  } else {
    // Each entry is a full status post, so ten long ones ran past Discord's
    // 4,096-character description limit and the reply was rejected outright.
    // Clamp each entry and stop adding entries once the budget is spent.
    const SEP = '\n\n___\n\n';
    const BUDGET = 4000;
    let description = '';
    history.slice(0, 10).forEach((h, index) => {
      const timeStr = formatCheckedAt(new Date(h.timestamp));
      let status = String(h.status || '');
      if (status.length > 600) status = `${status.slice(0, 599).trimEnd()}…`;
      const entry = `**#${index + 1} - ${h.date || 'Unknown Date'}**\n*Detected at: ${timeStr}*\n${status}`;
      const next = description ? `${description}${SEP}${entry}` : entry;
      if (next.length <= BUDGET) description = next;
    });
    embed.description = description;
  }

  return {
    embeds: [embed],
    flags: EPHEMERAL_FLAG
  };
}

export async function runDistrictsCommand(env, guildId = '') {
  const checkedAt = new Date();
  const districts = await getDistrictStatuses(env);

  // The neighbor list only covers the six surrounding counties, so add HCPSS
  // itself from the status page and pin the guild's own district to the top.
  let primaryId = 'hcpss';
  try {
    const cfg = getEffectiveConfig(await getConfig(env, guildId));
    if (cfg.primary_district) primaryId = cfg.primary_district;
  } catch {}

  let hcpssEntry = null;
  try {
    const fetched = await getStatusCards(env);
    if (fetched.cards) {
      hcpssEntry = {
        id: 'hcpss',
        name: 'Howard Co. (HCPSS)',
        status: statusKeyToDistrictStatus(determineStatusKey(fetched.cards)),
        detail: ''
      };
    }
  } catch {}

  const entries = buildDecisionWatchEntries(districts, hcpssEntry, primaryId);

  return {
    embeds: [{
      title: '🏫 School Districts — Operating Status',
      color: 3447003,
      description: buildDecisionWatchDescription(entries, primaryId) ||
        'No district information available right now.',
      timestamp: checkedAt.toISOString(),
      footer: { text: footerWithCheckedAt('School Status · 📍 your district · Cached up to 10 min', checkedAt) }
    }],
    flags: EPHEMERAL_FLAG
  };
}

// Member command: current BGE outage counts for every county in the feed,
// any time — not just when storm embeds happen to show them. The guild's own
// county (from its primary district) is pinned to the top.
export async function runOutagesCommand(env, guildId = '') {
  const checkedAt = new Date();
  let county = HCPSS_COUNTY;
  try {
    const cfg = getEffectiveConfig(await getConfig(env, guildId));
    const meta = cfg.primary_district && cfg.primary_district !== 'hcpss' ? getDistrictMeta(cfg.primary_district) : null;
    if (meta) county = meta.county;
  } catch {}

  const summary = await getBgeOutages(env);
  const kubraSummaries = await getKubraUtilitySummaries(env);
  if (!summary && !kubraSummaries.length) {
    return {
      embeds: [{
        title: '🔌 Power Outages',
        color: 0xE67E22,
        description: 'The utility outage feeds are unavailable right now — try again in a few minutes, or check [BGE\'s outage map](https://outagemap.bge.com).',
        timestamp: checkedAt.toISOString(),
        footer: { text: 'School Status' }
      }],
      flags: EPHEMERAL_FLAG
    };
  }

  let totalOut = 0;
  const sections = [];

  // The guild's own county first, merged across every utility serving it.
  const picture = await getCountyOutagePicture(env, county);
  if (picture.entry) {
    const pinnedLine = picture.line ||
      `🔌 **0** of ${picture.entry.served.toLocaleString('en-US')} customers without power in ${county} County`;
    sections.push(`📍 ${pinnedLine}`);
  }

  const countyLine = (name, c) => {
    const pct = outagePercent(c);
    const pctStr = c.out > 0 ? ` (${pct >= 0.1 ? pct.toFixed(1) : pct.toFixed(2)}%)` : '';
    const emoji = c.out === 0 ? '🟢' : pct >= 5 ? '🔴' : '🟠';
    return `${emoji} **${name}**: ${c.out.toLocaleString('en-US')} of ${c.served.toLocaleString('en-US')} customers out${pctStr}`;
  };

  // BGE's counties by most customers out, then the other utilities' counties.
  if (summary) {
    const names = Object.keys(summary.counties).sort((a, b) =>
      (summary.counties[b].out - summary.counties[a].out) || a.localeCompare(b));
    const lines = names.map(name => {
      totalOut += summary.counties[name].out;
      return countyLine(name, summary.counties[name]);
    });
    const stormNote = summary.stormMode
      ? '\n⚡ *BGE has activated storm mode — restoration estimates may be delayed.*'
      : '';
    sections.push(`**BGE**\n${lines.join('\n')}${stormNote}`);
  }

  for (const { label, summary: s } of kubraSummaries) {
    const names = Object.keys(s.counties).sort((a, b) =>
      (s.counties[b].out - s.counties[a].out) || a.localeCompare(b));
    if (!names.length) continue;
    const lines = names.map(name => {
      totalOut += s.counties[name].out;
      return countyLine(name, s.counties[name]);
    });
    sections.push(`**${label}**\n${lines.join('\n')}`);
  }

  return {
    embeds: [{
      title: '🔌 Power Outages by County',
      url: 'https://outagemap.bge.com',
      color: totalOut > 0 ? 0xE67E22 : 0x2ECC71,
      description: `${sections.join('\n\n')}\n\n**Total**: ${totalOut.toLocaleString('en-US')} customers without power`,
      timestamp: checkedAt.toISOString(),
      footer: { text: footerWithCheckedAt('School Status · Cached up to 10 min', checkedAt) }
    }],
    flags: EPHEMERAL_FLAG
  };
}

// /health — staff-facing operational snapshot: scraper health, this server's
// last check and post, the next scheduled slot, and storm-mode state. All
// reads are KV or cache so the reply fits inside the interaction deadline.
export async function runHealthCommand(env, guildId = '') {
  const checkedAt = new Date();
  const cfg = getEffectiveConfig(await getConfig(env, guildId));

  let stats = {};
  try {
    const rawStats = await env.STATUS_KV.get('status_stats');
    if (rawStats) stats = JSON.parse(rawStats) || {};
  } catch {}
  const scrapesTotal = stats.scrapes_total || 0;
  const scrapesFailed = stats.scrapes_failed || 0;
  const uptimePct = scrapesTotal > 0 ? (((scrapesTotal - scrapesFailed) / scrapesTotal) * 100).toFixed(2) : '100.00';
  const failureStreak = Number(await env.STATUS_KV.get('scraper_failures_count') || 0);

  const lastCheckMs = Number(await env.STATUS_KV.get(`last_check_time:${guildId}`)) || 0;
  const latency = await env.STATUS_KV.get(`last_check_latency:${guildId}`);
  const lastMsgId = await env.STATUS_KV.get(`last_message_id:${guildId}`);
  const lastChanId = await env.STATUS_KV.get(`last_channel_id:${guildId}`);
  const alertFailures = Number(await env.STATUS_KV.get(`alert_post_failures:${guildId}`)) || 0;

  let guildCount = null;
  try {
    const rawIndex = await env.STATUS_KV.get('guild_index');
    if (rawIndex) {
      const parsed = JSON.parse(rawIndex);
      if (Array.isArray(parsed)) guildCount = parsed.filter(Boolean).length;
    }
  } catch {}

  // Storm state from the cached weather read — never waits on an NWS fetch.
  const meta = cfg.primary_district && cfg.primary_district !== 'hcpss' ? getDistrictMeta(cfg.primary_district) : null;
  const alerts = await getCachedWeatherAlerts(env, meta && meta.nwsZone ? meta.nwsZone : DEFAULT_NWS_ZONE);
  const stormAlert = hasStormAlert(alerts);
  const etStr = getEasternTimeStr(checkedAt);
  const inWindow = isInStormWindow(etStr);

  const schedule = Array.isArray(cfg.check_schedule) ? cfg.check_schedule : [];
  const next = nextScheduledTime(schedule, etStr);

  const todayYmd = formatYmdNY(checkedAt);
  const sessionReason = noSchoolReason(todayYmd, cfg.primary_district || 'hcpss');
  const calExhaustion = calendarExhaustion(todayYmd);
  const sourceHealth = await getSourceHealth(env);

  const scraperEmoji = failureStreak >= 3 ? '🔴' : failureStreak > 0 ? '🟠' : '🟢';
  const lines = [
    `**Scraper (all servers):**`,
    `• ${scraperEmoji} Consecutive failures: \`${failureStreak}\``,
    `• Success rate: \`${uptimePct}%\` over \`${scrapesTotal}\` checks`,
    guildCount !== null ? `• Serving \`${guildCount}\` server(s)` : null,
    ``,
    `**This server:**`,
    `• Last check: ${lastCheckMs ? `<t:${Math.floor(lastCheckMs / 1000)}:R>` : '*none recorded*'}${latency ? ` (\`${latency}ms\`)` : ''}`,
    `• Last status post: ${lastMsgId && lastChanId ? `[jump to message](https://discord.com/channels/${guildId}/${lastChanId}/${lastMsgId})` : '*none tracked*'}`,
    alertFailures > 0 ? `• 🔴 Alert channel: \`${alertFailures}\` consecutive failed post(s) — check permissions on <#${cfg.alert_channel_id}>` : `• 🟢 Alert channel: ${cfg.alert_channel_id ? `<#${cfg.alert_channel_id}>` : '*(not set)*'}`,
    `• Next scheduled check: ${next ? `**${formatScheduleTimeLabel(next.time)} ET**${next.tomorrow ? ' (tomorrow)' : ''}` : '*no schedule configured*'}`,
    ``,
    `**Storm mode:**`,
    `• ${cfg.toggle_storm_mode !== false ? '🟢 Enabled' : '🔴 Disabled'} — windows 4:30–7:30 AM & 10 AM–2 PM ET`,
    `• Storm alert active${meta ? ` (${meta.name})` : ' (Howard Co.)'}: ${stormAlert ? '🌨️ **Yes**' : 'No'}${inWindow && stormAlert ? ' — extra checks running now' : ''}`,
    `• ${cfg.toggle_session_gate !== false ? '🟢' : '🔴'} School in session today: ${sessionReason ? `**No** — ${sessionReason}` : '**Yes**'}${sessionReason && cfg.toggle_session_gate !== false ? ' (storm alerts held)' : ''}`,
    ``,
    `**Data sources:**`,
    formatSourceHealth(sourceHealth, checkedAt.getTime()),
    calExhaustion.warn
      ? `• ⚠️ Built-in school calendar ends **${calExhaustion.endsOn}** (${calExhaustion.daysLeft} day(s) left) — add next year's dates to \`constants.js\``
      : null
  ].filter(l => l !== null);

  return {
    embeds: [{
      title: '🩺 School Status — Health Check',
      color: failureStreak >= 3 || alertFailures >= 3 ? 0xE74C3C : 0x2ECC71,
      description: lines.join('\n'),
      timestamp: checkedAt.toISOString(),
      footer: { text: 'School Status · Weather state from cache (≤10 min old)' }
    }],
    flags: EPHEMERAL_FLAG
  };
}

// System Logs hands out a link to the web page rather than an embed. The old
// version pasted the 25-line KV history into one description; on a normal week
// that measured ~4,950 characters against Discord's 4,096 limit, so Discord
// rejected the response and the click read as "the application did not
// respond". The page also shows far more than the panel's 25 lines, because it
// reads Cloudflare's log store directly (see workerlogs.js) instead of the KV
// history — and that costs no KV at all.
export async function runLogsCommand(env, guildId = '', invokerId = null) {
  const ownerId = String(env.OWNER_ID || '').trim();
  const isOwner = !!ownerId && invokerId === ownerId;
  const url = await buildLogsUrl(env, { guildId, all: isOwner });

  if (!url) {
    return {
      content: '⚠️ The System Logs page is not configured on this Worker ' +
        '(`PUBLIC_BASE_URL` is unset). Recent activity is still listed on the panel\'s **Recent Logs** page.',
      flags: EPHEMERAL_FLAG
    };
  }

  return {
    embeds: [{
      title: '📋 School Status — System Logs',
      color: 10181046, // Purple
      description:
        'Everything the Worker did, live from Cloudflare\'s log store — status checks, watcher posts, ' +
        'config edits, and any failure.\n\n' +
        `**[Open System Logs](${url})**\n\n` +
        `The page filters by level and window (2h → 48h). ${isOwner ? 'Owner link: every server.' : 'Scoped to this server.'} ` +
        'The link expires in 30 minutes — open this action again for a fresh one.',
      timestamp: new Date().toISOString(),
      footer: { text: 'School Status · the link is the credential — treat it like one' }
    }],
    components: [{
      type: 1,
      components: [{ type: 2, style: 5, label: 'Open System Logs', emoji: { name: '📋' }, url }]
    }],
    flags: EPHEMERAL_FLAG
  };
}

export async function runStatsCommand(env, guildId = '') {
  const checkedAt = new Date();
  const joinedAt = await getGuildJoinedAt(env, guildId);
  const districtId = await getGuildHistoryDistrict(env, guildId);
  const meta = districtId ? getDistrictMeta(districtId) : null;
  let stats = {};
  try {
    const rawStats = await env.STATUS_KV.get('status_stats');
    if (rawStats) {
      stats = JSON.parse(rawStats) || {};
    }
  } catch (e) {
    stats = {};
  }

  const scrapesTotal = stats.scrapes_total || 0;
  const scrapesFailed = stats.scrapes_failed || 0;
  const scrapesSuccess = Math.max(0, scrapesTotal - scrapesFailed);
  const uptimePct = scrapesTotal > 0 ? ((scrapesSuccess / scrapesTotal) * 100).toFixed(2) : '100.00';

  const incidentLabels = Object.fromEntries(INCIDENT_KEYS.map(k => [k, ALL_STATUS_LABELS[k]]));

  const fullHistory = await getStatusHistory(env, districtId);
  const history = fullHistory.filter(h => h.timestamp >= joinedAt);

  // All-time counts: servers set up after tracking began only count changes
  // they were around for; the original deployment keeps the global counters
  // (which include entries that have rolled off the capped history). District
  // guilds always count from their district's history.
  const countsDisplay = Object.entries(incidentLabels).map(([key, label]) => {
    const count = (joinedAt || districtId)
      ? distinctIncidents(history).filter(h => h.status_key === key).length
      : (stats[key] || 0);
    return `• **${label}**: ${count}`;
  }).join('\n');

  const yearStats = computeIncidentStats(history, checkedAt);
  const yearCountsDisplay = Object.entries(incidentLabels).map(([key, label]) => {
    return `• **${label}**: ${yearStats.year[key] || 0}`;
  }).join('\n');
  const lastIncidentStr = yearStats.lastIncident
    ? `<t:${Math.floor(yearStats.lastIncident.timestamp / 1000)}:D> — *${yearStats.lastIncident.date || 'Unknown date'}*`
    : '*None recorded*';

  // Inclement weather day budget (HCPSS-specific: the budget number comes from
  // the HCPSS calendar, so district guilds don't see it). District-wide, so it
  // uses the unfiltered history rather than the since-setup view.
  let budgetLine = '';
  if (!districtId) {
    const budget = computeSnowDayBudget(fullHistory, checkedAt);
    budgetLine = `\n• ❄️ **Inclement Weather Budget**: \`${budget.used}/${budget.budget}\` built-in days used` +
      (budget.over > 0 ? ` (**${budget.over} over** — makeup days likely)` : '');
  }

  // Previous school years from the persistent archive (current year excluded —
  // it's already shown above). District-wide, so it uses the unfiltered history.
  const yearly = await getYearlyStats(env, fullHistory, districtId);
  const currentLabel = schoolYearLabel(checkedAt);
  const pastYearLines = Object.keys(yearly)
    .filter(label => label !== currentLabel)
    .sort()
    .reverse()
    .slice(0, 3)
    .map(label => {
      const y = yearly[label];
      const closures = (y.schools_closed || 0) + (y.schools_and_offices_closed || 0);
      const delays = y.schools_open_2_hours_late || 0;
      const early = y.schools_close_3_hours_early || 0;
      return `• **${label}**: ❄️ ${closures} closure(s) · 🕑 ${delays} delay(s) · 🏃 ${early} early closing(s)`;
    });
  const pastYearsSection = pastYearLines.length
    ? `\n\n**Previous School Years (district-wide):**\n${pastYearLines.join('\n')}`
    : '';

  // Closure Outlook track record (HCPSS-based; graded the day after each
  // storm-evening prediction). Only shown once at least one night is graded.
  let outlookSection = '';
  try {
    const accuracyLines = formatOutlookAccuracyLines(summarizeOutlookAccuracy(await getOutlookPredictions(env)));
    if (accuracyLines) {
      outlookSection = `\n\n**🔮 Closure Outlook Track Record:**\n${accuracyLines}`;
    }
  } catch {}

  const embed = {
    title: meta ? `📊 School Status — ${meta.name} Statistics` : '📊 School Status - Statistics',
    color: 0x34495E,
    description: `**Scraper Diagnostics (all servers):**\n` +
                 `• Total Checks: \`${scrapesTotal}\`\n` +
                 `• Scraper Success Rate: \`${uptimePct}%\` (\`${scrapesSuccess}/${scrapesTotal}\` successful)\n\n` +
                 `**This School Year (${currentLabel}):**\n` +
                 `• ❄️ **Closure Days**: \`${yearStats.snowDays}\`\n` +
                 `• 🕑 **2-Hour Delays**: \`${yearStats.delays}\`\n` +
                 `• 🏃 **Early Closings**: \`${yearStats.earlyCloses}\`\n` +
                 `• 📌 **Last Incident**: ${lastIncidentStr}` +
                 budgetLine +
                 pastYearsSection + outlookSection + `\n\n` +
                 `**Status Changes (This School Year):**\n` +
                 `${yearCountsDisplay}\n\n` +
                 `**Status Changes (${joinedAt ? 'Since Server Setup' : 'All-Time'}):**\n` +
                 `${countsDisplay}`,
    timestamp: checkedAt.toISOString(),
    footer: { text: 'School Status' }
  };

  return {
    embeds: [embed],
    flags: EPHEMERAL_FLAG
  };
}

// True for a YYYY-MM-DD string naming a date that exists. Exported for tests.
export function isRealYmd(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ''));
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

export async function runEventsCommand(body, env) {
  const options = body && body.data && body.data.options;
  const sub = Array.isArray(options) && options[0] && options[0].type === 1 ? options[0] : null;
  const subName = sub && sub.name ? String(sub.name) : '';
  const subOptions = sub && Array.isArray(sub.options) ? sub.options : [];
  const guildId = body.guild_id || '';
  const invokerId = getInvokerId(body);

  if (subName === 'add') {
    const dateRaw = getCommandOption(subOptions, 'date');
    const eventRaw = getCommandOption(subOptions, 'event');

    const dateStr = (dateRaw ? String(dateRaw) : '').trim();
    const eventStr = (eventRaw ? String(eventRaw) : '').trim();

    // The format check alone let impossible dates like 2026-02-30 or
    // 2026-13-01 through: stored, listed, and never matched by any real day.
    if (!isRealYmd(dateStr)) {
      await updateInteractionOriginal(env, body.token, {
        content: '❌ Invalid date. Please use a real date in `YYYY-MM-DD` format (e.g. `2026-12-25`).',
        embeds: []
      });
      return;
    }

    // An empty event is stored as '', which every reader treats as "no event".
    if (!eventStr) {
      await updateInteractionOriginal(env, body.token, {
        content: '❌ Please describe the event.',
        embeds: []
      });
      return;
    }

    await putCalendarEvent(env, guildId, dateStr, eventStr.slice(0, 200));

    logAction(`Calendar event added: **${dateStr}** - *${eventStr}*${invokerId ? ` by <@${invokerId}>` : ''}.`, { guildId });

    await updateInteractionOriginal(env, body.token, {
      content: `✅ Added calendar event for **${dateStr}**: *${eventStr}*`,
      embeds: []
    });
    return;
  }

  if (subName === 'remove') {
    const dateRaw = getCommandOption(subOptions, 'date');
    const dateStr = (dateRaw ? String(dateRaw) : '').trim();

    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
      await updateInteractionOriginal(env, body.token, {
        content: '❌ Invalid date format. Please use `YYYY-MM-DD` (e.g. `2026-12-25`).',
        embeds: []
      });
      return;
    }

    const existing = await getCalendarEvent(env, guildId, dateStr);
    if (!existing) {
      await updateInteractionOriginal(env, body.token, {
        content: `⚠️ No dynamic calendar event found for date **${dateStr}**.`,
        embeds: []
      });
      return;
    }

    await deleteCalendarEvent(env, guildId, dateStr);

    logAction(`Calendar event removed for date: **${dateStr}**${invokerId ? ` by <@${invokerId}>` : ''}.`, { guildId });

    await updateInteractionOriginal(env, body.token, {
      content: `✅ Removed calendar event for **${dateStr}** (was: *${existing}*)`,
      embeds: []
    });
    return;
  }

  if (subName === 'list') {
    let events;
    try {
      events = await listCalendarEvents(env, guildId);
    } catch (e) {
      await updateInteractionOriginal(env, body.token, {
        content: `❌ Failed to list calendar events: ${e.message}`,
        embeds: []
      });
      return;
    }

    const embed = {
      title: '🗓️ Dynamic School Calendar Events',
      color: 3066993,
      timestamp: new Date().toISOString(),
      footer: { text: 'School Status' }
    };

    if (events.length === 0) {
      embed.description = 'No dynamic calendar events configured. Events added via `/events add` will show up here.';
    } else {
      // Clamp: the list grows with every event ever added, and past 4,096
      // characters Discord rejects the edit, leaving the reply stuck on
      // "thinking…".
      const lines = events.map(e => `• **${e.dateStr}**: ${e.eventStr}`);
      let description = '';
      let shown = 0;
      for (const line of lines) {
        const next = description ? `${description}\n${line}` : line;
        if (next.length > 3900) break;
        description = next;
        shown++;
      }
      if (shown < lines.length) description += `\n…and ${lines.length - shown} more.`;
      embed.description = description;
    }

    await updateInteractionOriginal(env, body.token, {
      content: '',
      embeds: [embed]
    });
    return;
  }

  await updateInteractionOriginal(env, body.token, { content: 'Invalid events command.', embeds: [] });
}

export async function runPostStatusCommand(body, env) {
  const invokerId = getInvokerId(body);
  const guildId = body.guild_id || '';
  const result = await doCheckAndPost(env, { source: 'command', invokerId, guildId });
  if (result.ok) {
    await updateInteractionOriginal(env, body.token, {
      content: result.isError ? 'Posted the HCPSS error status embed.' : 'Posted the latest HCPSS status.',
      embeds: []
    });
    return;
  }

  await updateInteractionOriginal(env, body.token, {
    content: `Could not post status: ${result.error || result.status}`,
    embeds: []
  });
}

export async function runManualStatusCommand(body, env) {
  const options = body && body.data && body.data.options;
  const invokerId = getInvokerId(body);
  const guildId = body.guild_id || '';

  const sub = Array.isArray(options) && options[0] && options[0].type === 1 ? options[0] : null;
  const subName = sub && sub.name ? String(sub.name) : '';
  const subOptions = sub && Array.isArray(sub.options) ? sub.options : (Array.isArray(options) ? options : []);

  if (subName === 'clear') {
    await clearOverride(env, guildId);
    const result = await doCheckAndPost(env, { source: 'override-clear', invokerId, guildId });
    const message = result && result.ok
      ? '✅ **Manual status cleared.** Returned to live district scraper mode and updated the alert channel.'
      : `✅ **Manual status cleared.** Returned to live scraper mode. (Alert channel update: ${result && (result.error || result.status) ? (result.error || result.status) : 'ok'})`;
    await updateInteractionOriginal(env, body.token, { content: message, embeds: [] });
    return;
  }

  if (subName === 'view' || subName === 'status' || (!subName && subOptions.length === 0)) {
    const active = await getActiveOverride(env, guildId);
    if (!active) {
      await updateInteractionOriginal(env, body.token, {
        content: '🟢 **Live Scraper Mode Active**\nNo manual school status is currently set. The bot is automatically posting live updates from the district website.',
        embeds: []
      });
      return;
    }
    const hours = Math.max(0, Math.ceil((active.until - Date.now()) / (1000 * 60 * 60)));
    const days = Math.ceil(hours / 24);
    const label = active.status_label || ALL_STATUS_LABELS[active.status_key] || active.status_key;
    await updateInteractionOriginal(env, body.token, {
      content: `⚠️ **Active Manual School Status**\n` +
               `• **Operation**: \`${label}\`\n` +
               `• **Notes**: *${active.details || 'None provided'}*\n` +
               `• **Headline**: *${active.title || 'None'}*\n` +
               `• **Time Remaining**: \`${days} day(s)\` (~${hours} hours)\n` +
               (active.created_by ? `• **Set By**: <@${active.created_by}>\n\n` : '\n') +
               `*Use \`/manualstatus clear\` to return to live scraper mode.*`,
      embeds: []
    });
    return;
  }

  if (subName !== 'set' && subName !== '') {
    await updateInteractionOriginal(env, body.token, { content: '❌ Invalid command. Use `/manualstatus set`, `/manualstatus clear`, or `/manualstatus view`.', embeds: [] });
    return;
  }

  const statusRaw = getCommandOption(subOptions, 'operation') || getCommandOption(subOptions, 'status');
  const notesRaw = getCommandOption(subOptions, 'notes') || getCommandOption(subOptions, 'details');
  const daysRaw = getCommandOption(subOptions, 'days');
  const titleRaw = getCommandOption(subOptions, 'headline') || getCommandOption(subOptions, 'title');

  const statusKey = statusRaw ? String(statusRaw) : '';
  const statusLabel = STATUS_LABELS[statusKey];
  if (!statusLabel) {
    await updateInteractionOriginal(env, body.token, {
      content: '❌ Invalid operation selection. Choose from: Normal Operations, Schools Closed, Schools and Offices Closed, Schools Open 2 Hours Late, or Schools Close 3 Hours Early.',
      embeds: []
    });
    return;
  }

  const notes = (notesRaw ? String(notesRaw) : '').trim();
  const title = (titleRaw ? String(titleRaw) : '').trim();
  const daysParsed = Number.isFinite(Number(daysRaw)) ? Math.trunc(Number(daysRaw)) : 1;
  const days = Math.max(1, Math.min(30, daysParsed));

  const now = Date.now();
  const until = now + days * 24 * 60 * 60 * 1000;

  await setOverride(env, guildId, {
    status_key: statusKey,
    status_label: statusLabel,
    title: title || null,
    details: notes || null,
    created_at: now,
    created_by: invokerId || null,
    until
  });

  logAction(`🏫 Manual school status set: **${statusLabel}**${notes ? ` ("${notes}")` : ''} for **${days} day(s)**${invokerId ? ` by <@${invokerId}>` : ''}.`, { guildId });

  // Post the new status immediately to the alert channel and update the control panel
  await doCheckAndPost(env, { source: 'override-set', invokerId, guildId });
  await dispatchVoiceAnnouncement(env, guildId, `HCPSS Status Update (${statusLabel})`);

  await updateInteractionOriginal(env, body.token, {
    content: `🏫 **Manual School Status Activated!**\n` +
             `• **Operation**: \`${statusLabel}\`\n` +
             `• **Notes**: *${notes || 'None'}*\n` +
             `• **Duration**: \`${days} day(s)\`\n\n` +
             `The alert channel has been updated with this status. Use \`/manualstatus clear\` to return to live scraper mode.`,
    embeds: []
  });
}

export const runOverrideCommand = runManualStatusCommand;

export async function handlePanelSpeed(body, env) {
  const start = Date.now();
  let ok = false;
  let statusText = '';
  let responseSize = 0;
  let redirected = false;
  try {
    const r = await fetch(HCPSS_URL);
    ok = r.ok;
    statusText = `${r.status} ${r.statusText}`;
    redirected = r.redirected;
    const txt = await r.text();
    responseSize = txt.length;
  } catch (e) {
    statusText = e.message;
  }
  const duration = Date.now() - start;
  await updateInteractionOriginal(env, body.token, {
    content: `⚡ **Scraper Speed Test Results:**\n` +
             `• HTTP Status: \`${statusText}\`\n` +
             `• Fetch Time: \`${duration}ms\`\n` +
             `• Response Size: \`${responseSize.toLocaleString()} bytes\`\n` +
             `• Redirected: \`${redirected ? 'Yes' : 'No'}\`\n` +
             `• Result: ${ok ? '🟢 OK' : '🔴 Failed'}`,
    embeds: []
  });
}

export async function handlePanelKvDebug(body, env) {
  const guildId = body.guild_id || '';
  const lines = [];

  const kvKeys = [
    `config:${guildId || env.DISCORD_GUILD_ID}`,
    `panel_logs:${guildId}`,
    `last_check_latency:${guildId}`,
    `last_check_time:${guildId}`,
    `last_message_id:${guildId}`,
    `last_channel_id:${guildId}`,
    `override:${guildId || env.DISCORD_GUILD_ID}`,
    `status_stats`,
    `status_history`,
    `yearly_stats`,
    `last_known_status`,
    `last_good_scrape`,
    `weather_alerts_cache`,
    `news_signal_cache`,
    `dm_subscribers:${guildId}`,
    `school_subs:${guildId}`,
    `decision_watch:${guildId}`,
    `scraper_failures_count`,
    `scraper_failure_alerted`,
    `log_panel_message_id:${guildId}`,
    `setup_done:${guildId}`,
    `outlook_predictions`
  ];

  for (const key of kvKeys) {
    const val = await env.STATUS_KV.get(key);
    if (val !== null) {
      const preview = val.length > 80 ? val.slice(0, 80) + '…' : val;
      lines.push(`\`${key}\`\n  → \`${preview}\``);
    } else {
      lines.push(`\`${key}\`\n  → *(not set)*`);
    }
  }

  await updateInteractionOriginal(env, body.token, {
    content: `🗄️ **KV Store Diagnostic Snapshot**\n\n${lines.join('\n')}`,
    embeds: []
  });
}

export async function handlePanelCheck(body, env) {
  const invokerId = getInvokerId(body);
  const guildId = body.guild_id || '';
  const result = await doCheckAndPost(env, { source: 'panel-trigger', invokerId, guildId });
  const content = result.ok
    ? (result.isError ? '⚠️ Posted the HCPSS error status embed.' : '✅ Posted the latest HCPSS status.')
    : `❌ Could not post status: ${result.error || result.status}`;
  await updateInteractionOriginal(env, body.token, {
    content,
    embeds: []
  });
}

export async function handlePanelRefresh(body, env) {
  const guildId = body.guild_id || '';
  const stored = await getConfig(env, guildId);
  const config = getEffectiveConfig(stored);
  const logChannelId = config.log_channel_id;
  if (logChannelId) {
    await refreshPanelMessage(env, logChannelId, guildId);
  }
  await updateInteractionOriginal(env, body.token, {
    content: '✅ Control panel updated.',
    embeds: []
  });
}

export async function handlePanelClearLogs(body, env) {
  const guildId = body.guild_id || '';
  const stored = await getConfig(env, guildId);
  const config = getEffectiveConfig(stored);
  const logChannelId = config.log_channel_id;

  const logKey = guildId ? `panel_logs:${guildId}` : 'panel_logs';
  await env.STATUS_KV.put(logKey, JSON.stringify([]));

  if (logChannelId) {
    await refreshPanelMessage(env, logChannelId, guildId);
  }

  await updateInteractionOriginal(env, body.token, {
    content: '✅ Cleared the panel\'s Recent Logs list. The **System Logs** page is unaffected — ' +
      'it reads Cloudflare\'s log store, which the bot cannot erase.',
    embeds: []
  });
}

export async function runAddRoleDmCommand(body, env) {
  const guildId = body.guild_id || '';
  const options = body && body.data && Array.isArray(body.data.options) ? body.data.options : [];
  const targetUserId = getCommandOption(options, 'user');
  const roleId = getCommandOption(options, 'role');
  const messageStr = getCommandOption(options, 'message');

  if (!targetUserId || !roleId || !messageStr) {
    await updateInteractionOriginal(env, body.token, {
      content: '❌ Missing required options.',
      embeds: []
    });
    return;
  }

  // 1. Add role
  const roleResp = await fetch(`https://discord.com/api/v10/guilds/${guildId}/members/${targetUserId}/roles/${roleId}`, {
    method: 'PUT',
    headers: {
      Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`,
      'X-Audit-Log-Reason': 'Role added via /addroledm command'
    }
  });

  if (!roleResp.ok) {
    await updateInteractionOriginal(env, body.token, {
      content: `❌ Failed to add role: Discord API returned ${roleResp.status}. Make sure the bot has Manage Roles permission and its role is above the target role.`,
      embeds: []
    });
    return;
  }

  // 2. DM the user
  const dmChannelResp = await fetch('https://discord.com/api/v10/users/@me/channels', {
    method: 'POST',
    headers: {
      Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ recipient_id: targetUserId })
  });

  let dmSuccess = false;
  if (dmChannelResp.ok) {
    const dmChannel = await dmChannelResp.json();
    
    // We can also include the role name if we can get it, but we only have the ID.
    // The user asked "telling them what role they got and the message".
    // We can use the role ping syntax <@&roleId> which Discord translates to the role name in DMs for the user.
    const msgResp = await fetch(`https://discord.com/api/v10/channels/${dmChannel.id}/messages`, {
      method: 'POST',
      headers: {
        Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ content: `You have been given the <@&${roleId}> role in a server!\n\nMessage from staff:\n> ${messageStr}` })
    });
    if (msgResp.ok) {
      dmSuccess = true;
    }
  }

  await updateInteractionOriginal(env, body.token, {
    content: `✅ Successfully added role <@&${roleId}> to <@${targetUserId}>.${dmSuccess ? ' DM sent.' : ' **Failed to send DM** (they might have DMs disabled).'}`,
    embeds: []
  });
}

import { DANK_MEMER_TERMS } from './constants.js';

export async function runDankStaffSetupCommand(body, env) {
  const guildId = body.guild_id || '';
  const options = body && body.data && Array.isArray(body.data.options) ? body.data.options : [];
  const channelId = getCommandOption(options, 'channel');
  const roleId = getCommandOption(options, 'role');

  if (!channelId || !roleId) {
    await updateInteractionOriginal(env, body.token, {
      content: '❌ Missing required options.',
      embeds: []
    });
    return;
  }

  await env.STATUS_KV.put(`dank_channel:${guildId}`, channelId);
  await env.STATUS_KV.put(`dank_role:${guildId}`, roleId);

  await updateInteractionOriginal(env, body.token, {
    content: `✅ Dank Memer application system configured.\n\nApplications will be sent to <#${channelId}> and approved users will receive <@&${roleId}>.`,
    embeds: []
  });
}

export async function runDankMemerCommand(body, env) {
  const guildId = body.guild_id || '';
  const invokerId = getInvokerId(body);
  
  if (!invokerId) {
    await updateInteractionOriginal(env, body.token, {
      content: '❌ Could not determine your user ID.',
      embeds: []
    });
    return;
  }

  const hasApplied = await env.STATUS_KV.get(`dank_applied:${guildId}:${invokerId}`);
  if (hasApplied === 'true') {
    await updateInteractionOriginal(env, body.token, {
      content: '❌ You have already applied for Dank Memer access and cannot apply again.',
      embeds: []
    });
    return;
  }

  const embed = {
    title: 'Dank Memer Terms & Conditions',
    description: DANK_MEMER_TERMS,
    color: 0x5865F2,
    footer: { text: 'Read the terms carefully before applying.' }
  };

  await updateInteractionOriginal(env, body.token, {
    content: '',
    embeds: [embed],
    components: [{
      type: 1,
      components: [
        { type: 2, style: 1, label: 'I Agree — Open Application', custom_id: 'btn_dank_apply' }
      ]
    }]
  });
}

export async function runStaffAppSetupCommand(body, env) {
  const guildId = body.guild_id || '';
  const options = body && body.data && Array.isArray(body.data.options) ? body.data.options : [];
  const channelId = getCommandOption(options, 'channel');
  const roleId = getCommandOption(options, 'role');

  if (!channelId || !roleId) {
    await updateInteractionOriginal(env, body.token, {
      content: '❌ Missing required options.',
      embeds: []
    });
    return;
  }

  await env.STATUS_KV.put(`staffapp_channel:${guildId}`, channelId);
  await env.STATUS_KV.put(`staffapp_role:${guildId}`, roleId);

  await updateInteractionOriginal(env, body.token, {
    content: `✅ Staff application system configured.\n\nApplications will be sent to <#${channelId}> and approved users will receive <@&${roleId}>.`,
    embeds: []
  });
}

export async function runSetupJoinLogsCommand(body, env) {
  const guildId = body.guild_id || '';
  const options = body && body.data && Array.isArray(body.data.options) ? body.data.options : [];
  const channel = getCommandOption(options, 'channel');
  const pingRole = getCommandOption(options, 'ping_role');
  const giveRole = getCommandOption(options, 'give_role');
  const removeRole = getCommandOption(options, 'remove_role') || null;

  if (!channel || !pingRole || !giveRole) {
    return { content: '\u274C Missing required options.', flags: 64 };
  }

  await env.STATUS_KV.put('joinlogs_config:' + guildId, JSON.stringify({
    channel,
    pingRole,
    giveRole,
    removeRole
  }));

  return {
    content: '\u2705 Join logs configured! When a user joins, I will post in <#' + channel + '>, ping <@&' + pingRole + '>, and give <@&' + giveRole + '>' +
      (removeRole ? ' while removing <@&' + removeRole + '>' : '') + ' after staff fills their info.',
    flags: 64
  };
}

export async function runSocialLinkCommand(body, env) {
  const guildId = body.guild_id || '';
  if (!guildId) {
    return { content: '❌ This command can only be used in a server.', flags: 64 }; // EPHEMERAL_FLAG = 64
  }

  // Check permissions - assume admin
  const member = body.member;
  const isAdmin = member && member.permissions && (BigInt(member.permissions) & 8n) === 8n; // 8 = ADMINISTRATOR
  if (!isAdmin) {
    return { content: '❌ Only server administrators can configure social webhooks.', flags: 64 };
  }

  const options = body && body.data && Array.isArray(body.data.options) ? body.data.options : [];
  const channelId = getCommandOption(options, 'channel');
  if (!channelId) {
    return { content: '❌ Please select a channel.', flags: 64 };
  }

  // One live webhook per server, stored as social_hook:<guild>:<token> → the
  // channel ID. Generating a new link revokes every earlier one: tokens used
  // to accumulate forever, so a leaked link could never be shut off.
  let revoked = 0;
  try {
    let cursor;
    do {
      const res = await env.STATUS_KV.list({ prefix: `social_hook:${guildId}:`, cursor });
      for (const k of res.keys || []) {
        await env.STATUS_KV.delete(k.name).catch(() => {});
        revoked++;
      }
      cursor = res.list_complete ? undefined : res.cursor;
    } while (cursor);
  } catch {}

  const tokenBytes = new Uint8Array(16);
  crypto.getRandomValues(tokenBytes);
  const token = Array.from(tokenBytes).map(b => b.toString(16).padStart(2, '0')).join('');

  await env.STATUS_KV.put(`social_hook:${guildId}:${token}`, channelId);

  // Use PUBLIC_BASE_URL if available, otherwise generic
  const baseUrl = env.PUBLIC_BASE_URL || 'https://ss-worker.kodymcmonagle808.workers.dev';
  const webhookUrl = `${baseUrl}/social-hook?guild_id=${guildId}&token=${token}`;

  const instructions = `✅ **Social Webhook Generated**

You can use this URL to automatically forward Facebook, Instagram, or Twitter posts into <#${channelId}> using services like **IFTTT** or **Make.com**.

**Your Webhook URL:**
\`\`\`
${webhookUrl}
\`\`\`
*(Keep this URL secret! Anyone with it can post to that channel as the bot.)*
${revoked ? `\n🔒 ${revoked} older webhook link(s) for this server were revoked and no longer work. Running \`/social-link\` again always replaces the current link.\n` : '\nIf this link ever leaks, run `/social-link` again: the new link replaces it and the old one stops working.\n'}

### How to set it up (Make.com Example):
1. Create a new Scenario in Make.com.
2. For the trigger, choose **Facebook Pages** -> **Watch Posts**.
3. For the action, choose **HTTP** -> **Make a request**.
4. Set URL to the webhook URL above.
5. Set Method to **POST**.
6. Set Body Type to **Raw** -> **JSON**.
7. In the body, paste this template, dragging the variables from Facebook into the correct spots:
\`\`\`json
{
  "author": "YOUR_FACEBOOK_PAGE_NAME",
  "text": "{{message}}",
  "url": "{{url}}",
  "image": "{{picture}}"
}
\`\`\`
8. Turn it on! New posts will appear in Discord automatically.`;

  return { content: instructions, flags: 64 };
}

export async function runEmailChannelCommand(body, env) {
  const guildId = body.guild_id || '';
  if (!guildId) {
    return { content: '❌ This command can only be used in a server.', flags: EPHEMERAL_FLAG };
  }

  const member = body.member;
  const isAllowed = await canUseCommands(member, env, guildId);
  if (!isAllowed) {
    return { content: '❌ Only staff and administrators can configure the email announcements channel.', flags: EPHEMERAL_FLAG };
  }

  const options = body && body.data && Array.isArray(body.data.options) ? body.data.options : [];
  let subName = '';
  let subOpts = [];
  if (options.length > 0 && options[0].type === 1) {
    subName = options[0].name;
    subOpts = Array.isArray(options[0].options) ? options[0].options : [];
  }

  const config = await getConfig(env, guildId);

  if (subName === 'set' || (!subName && getCommandOption(options, 'channel'))) {
    const channelId = subName === 'set' ? getCommandOption(subOpts, 'channel') : getCommandOption(options, 'channel');
    if (!channelId) return { content: '❌ Missing channel option.', flags: EPHEMERAL_FLAG };
    config.email_channel_id = channelId;
    await setConfig(env, guildId, config);
    return { content: `✅ School announcement emails will now be posted in <#${channelId}>.`, flags: EPHEMERAL_FLAG };
  } else if (subName === 'clear') {
    delete config.email_channel_id;
    await setConfig(env, guildId, config);
    const fallback = config.alert_channel_id ? `<#${config.alert_channel_id}>` : '*(none configured)*';
    return { content: `✅ Email channel override cleared. Announcement emails will post to your main alerts channel (${fallback}).`, flags: EPHEMERAL_FLAG };
  } else {
    const current = config.email_channel_id
      ? `<#${config.email_channel_id}>`
      : (config.alert_channel_id ? `<#${config.alert_channel_id}> (main alerts channel)` : '*(not configured)*');
    return { content: `📧 **Current Email Announcement Channel**: ${current}`, flags: EPHEMERAL_FLAG };
  }
}

export async function runSearchEmailsCommand(body, env) {
  const guildId = body.guild_id || '';
  if (!guildId) {
    return { content: '❌ This command can only be used in a server.', flags: EPHEMERAL_FLAG };
  }

  const options = body && body.data && Array.isArray(body.data.options) ? body.data.options : [];
  const query = String(getCommandOption(options, 'query') || '').trim();
  if (!query) {
    return { content: '❌ Please provide a search query (e.g. `/searchemails query:delay`).', flags: EPHEMERAL_FLAG };
  }

  let results = [];
  let searchSource = 'Cloudflare D1 Archive';
  if (env && env.VECTORIZE && env.AI) {
    try {
      const { semanticSearchEmails } = await import('./vectorize.js');
      const searchRes = await semanticSearchEmails(env, query, { guildId, topK: 5 });
      if (searchRes?.results?.length) {
        results = searchRes.results;
        searchSource = searchRes.source === 'vector' ? 'Cloudflare Vectorize (Semantic Search)' : 'Cloudflare D1 Archive';
      }
    } catch (err) {
      console.error('semanticSearchEmails error:', err);
    }
  }

  if ((!results || results.length === 0) && env && env.DB) {
    try {
      const { searchEmailsInD1 } = await import('./db.js');
      results = await searchEmailsInD1(env.DB, guildId, query, 5);
      if (results?.length) searchSource = 'Cloudflare D1 Archive';
    } catch (err) {
      console.error('searchEmailsInD1 error:', err);
    }
  }

  // Fallback to KV email_logs if D1 returned no results or is not bound
  if ((!results || results.length === 0) && env && env.STATUS_KV) {
    try {
      const rawLogs = await env.STATUS_KV.get(`email_logs:${guildId}`);
      if (rawLogs) {
        const logs = JSON.parse(rawLogs) || [];
        const q = query.toLowerCase();
        results = logs.filter(l => l.subject && l.subject.toLowerCase().includes(q)).slice(0, 5);
        if (results?.length) searchSource = 'Cloudflare KV Logs';
      }
    } catch {}
  }

  if (!results || results.length === 0) {
    return { content: `🔍 No announcement emails found matching **"${query.slice(0, 50)}"**.`, flags: EPHEMERAL_FLAG };
  }

  const lines = results.map((r, i) => {
    const tsSec = r.ts ? Math.floor(Number(r.ts) / 1000) : null;
    const dateStr = tsSec ? `<t:${tsSec}:R>` : 'recently';
    const chanId = r.channel_id || r.channelId;
    const msgId = r.message_id || r.messageId;
    const jumpLink = chanId && msgId
      ? ` · [Jump to Message](https://discord.com/channels/${guildId}/${chanId}/${msgId})`
      : '';
    const webLink = r.url ? ` · [Web View](${r.url})` : '';
    const snippet = r.ai_summary
      ? `\n> 🤖 *${r.ai_summary.slice(0, 140)}*`
      : (r.body ? `\n> ${r.body.slice(0, 100).replace(/\n+/g, ' ')}…` : '');
    return `**${i + 1}.** 📧 **${r.subject}** (${dateStr})${jumpLink}${webLink}${snippet}`;
  });

  const embed = {
    title: `🔍 School Announcement Search: "${query.slice(0, 50)}"`,
    color: 0x3498DB,
    description: lines.join('\n\n'),
    footer: { text: `Found ${results.length} result(s) · ${searchSource}` },
    timestamp: new Date().toISOString()
  };

  return { embeds: [embed], flags: EPHEMERAL_FLAG };
}

export async function runDistrictChannelCommand(body, env) {
  const guildId = body.guild_id || '';
  if (!guildId) {
    return { content: '❌ This command can only be used in a server.', flags: EPHEMERAL_FLAG };
  }

  const member = body.member;
  const isAllowed = await canUseCommands(member, env, guildId);
  if (!isAllowed) {
    return { content: '❌ Only staff and administrators can configure district notification channels.', flags: EPHEMERAL_FLAG };
  }

  const options = body && body.data && Array.isArray(body.data.options) ? body.data.options : [];
  let subName = '';
  let subOpts = [];
  if (options.length > 0 && options[0].type === 1) {
    subName = options[0].name;
    subOpts = Array.isArray(options[0].options) ? options[0].options : [];
  }

  const config = await getConfig(env, guildId);
  config.district_channels = config.district_channels && typeof config.district_channels === 'object' ? config.district_channels : {};

  if (subName === 'set') {
    const district = String(getCommandOption(subOpts, 'district') || '').trim().toLowerCase();
    const channelId = getCommandOption(subOpts, 'channel');
    if (!district || !channelId) {
      return { content: '❌ Please provide both a district and a channel. Example: `/districtchannel set district:bcps channel:#bcps-alerts`', flags: EPHEMERAL_FLAG };
    }
    const meta = getDistrictMeta(district);
    if (!meta) {
      const valid = DISTRICTS.map(d => `\`${d.id}\` (${d.name})`).join(', ');
      return { content: `❌ Unknown district \`${district}\`. Available districts: ${valid}`, flags: EPHEMERAL_FLAG };
    }
    config.district_channels[district] = channelId;
    await setConfig(env, guildId, config);
    return { content: `✅ Dedicated alerts for **${meta.name}** (\`${district.toUpperCase()}\`) will now be posted to <#${channelId}> whenever a status change occurs.`, flags: EPHEMERAL_FLAG };
  } else if (subName === 'clear') {
    const district = String(getCommandOption(subOpts, 'district') || '').trim().toLowerCase();
    if (district && district !== 'all') {
      const meta = getDistrictMeta(district);
      delete config.district_channels[district];
      await setConfig(env, guildId, config);
      return { content: `✅ District channel cleared for **${meta?.name || district.toUpperCase()}**.`, flags: EPHEMERAL_FLAG };
    } else {
      config.district_channels = {};
      await setConfig(env, guildId, config);
      return { content: '✅ All neighboring district channel subscriptions have been cleared.', flags: EPHEMERAL_FLAG };
    }
  } else {
    const entries = Object.entries(config.district_channels).filter(([, chId]) => Boolean(chId));
    if (entries.length === 0) {
      return {
        content: `🏫 **Neighboring District Channel Subscriptions**\n\nNo dedicated district channels configured yet.\n\nTo route updates from neighboring counties into dedicated channels, use:\n\`/districtchannel set district:<name> channel:<#channel>\`\n\n**Supported Districts:**\n${DISTRICTS.map(d => `• \`${d.id}\`: ${d.name}`).join('\n')}`,
        flags: EPHEMERAL_FLAG
      };
    }
    const list = entries.map(([dId, chId]) => {
      const meta = getDistrictMeta(dId);
      return `• **${meta?.name || dId.toUpperCase()}** (\`${dId}\`): <#${chId}>`;
    }).join('\n');
    return {
      content: `🏫 **Neighboring District Channel Subscriptions**\n\n${list}\n\n*Status changes for these districts will post to their dedicated channels.*`,
      flags: EPHEMERAL_FLAG
    };
  }
}
