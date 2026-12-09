// Regression tests for the December 2026 bug hunt (50 fixes). Each test names
// the behaviour it locks in.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import worker, { isAllowedEmailSender } from '../src/index.js';
import { determineStatusKey, validateScrape, alertCardOf } from '../src/scraper.js';
import { scheduleSlotYmd, matchesScheduleTime } from '../src/timeutil.js';
import { enforceMessageBudget, splitEmbeds, embedTotalSize } from '../src/embeds.js';
import { closureDatesFromHistory, ymdFromDisplayDate, getABDay, getClosureDates, recordClosureDay } from '../src/abday.js';
import { distinctIncidents, computeIncidentStats } from '../src/history.js';
import { extractEmailBodyFromRaw, emailMatchesSchoolFilter } from '../src/emailhook.js';
import { cafeteriaRoomName, normalizeRoom, classScheduleKey } from '../src/mapcommands.js';
import { graph } from '../src/graphData.js';
import { weatherEventRecord, unmarkForRetry } from '../src/weatheralerts.js';
import { statusKeyForTomorrow } from '../src/headsup.js';
import { getConfig, getEffectiveConfig, resetHomeGuildCache } from '../src/config.js';
import { timingSafeEqualStr, isGreeterAuthorized } from '../src/auth.js';
import { recordWatcherError } from '../src/watcherhealth.js';
import { statusAnnouncement } from '../src/check.js';
import { DEFAULT_LOG_CHANNEL_ID } from '../src/constants.js';

function makeKv(entries = {}) {
  const store = new Map(Object.entries(entries));
  return {
    store,
    async get(k) { return store.has(k) ? store.get(k) : null; },
    async put(k, v) { store.set(k, typeof v === 'string' ? v : JSON.stringify(v)); },
    async delete(k) { store.delete(k); },
    async list({ prefix = '' } = {}) {
      return { keys: [...store.keys()].filter(k => k.startsWith(prefix)).map(name => ({ name })), list_complete: true };
    }
  };
}

const ctx = { waitUntil() {} };

// --- Security ---

test('/api/config, /api/temp_dj and /api/log refuse callers without the greeter token', async () => {
  const env = { STATUS_KV: makeKv({ 'config:g1': JSON.stringify({ alert_channel_id: 'c1' }) }), DISCORD_BOT_TOKEN: 'bot-token' };
  const open = await worker.fetch(new Request('https://w/api/config?guild_id=g1'), env, ctx);
  assert.equal(open.status, 403);
  const dj = await worker.fetch(new Request('https://w/api/temp_dj?guild_id=g1&user_id=u'), env, ctx);
  assert.equal(dj.status, 403);
  const log = await worker.fetch(new Request('https://w/api/log', { method: 'POST', body: JSON.stringify({ guild_id: 'g1', message: 'fake' }) }), env, ctx);
  assert.equal(log.status, 403);

  const authed = await worker.fetch(new Request('https://w/api/config?guild_id=g1', { headers: { Authorization: 'Bearer bot-token' } }), env, ctx);
  assert.equal(authed.status, 200);
  assert.equal((await authed.json()).alert_channel_id, 'c1');

  env.GREETER_API_SECRET = 'shared';
  assert.equal(isGreeterAuthorized(new Request('https://w', { headers: { Authorization: 'Bearer shared' } }), env), true);
  assert.equal(isGreeterAuthorized(new Request('https://w', { headers: { Authorization: 'Bearer nope' } }), env), false);
});

test('secrets are compared in constant time and an unset secret never matches', () => {
  assert.equal(timingSafeEqualStr('abc', 'abc'), true);
  assert.equal(timingSafeEqualStr('abc', 'abd'), false);
  assert.equal(timingSafeEqualStr('abc', 'abcd'), false);
  assert.equal(isGreeterAuthorized(new Request('https://w', { headers: { Authorization: 'Bearer ' } }), {}), false);
});

test('inbound email: only allowed senders, never a DMARC-failed one', () => {
  assert.equal(isAllowedEmailSender('news@hcpss.org', {}), true);
  assert.equal(isAllowedEmailSender('alerts@mail.schoolmessenger.com', {}), true);
  assert.equal(isAllowedEmailSender('prankster@gmail.com', {}), false);
  assert.equal(isAllowedEmailSender('me@gmail.com', { EMAIL_ALLOWED_SENDERS: 'me@gmail.com' }), true);
  assert.equal(isAllowedEmailSender('x@forward.example', { EMAIL_ALLOWED_SENDERS: '@forward.example' }), true);
  assert.equal(isAllowedEmailSender('news@hcpss.org', {}, 'mx; dmarc=fail header.from=hcpss.org'), false);
  assert.equal(isAllowedEmailSender('evilhcpss.org@x.com', {}), false);
});

test('inbound email from a stranger is dropped before anything posts', async (t) => {
  const posts = [];
  t.mock.method(globalThis, 'fetch', async (url) => { posts.push(String(url)); return new Response('{}'); });
  const env = { STATUS_KV: makeKv({ guild_index: JSON.stringify(['g1']), 'config:g1': JSON.stringify({ alert_channel_id: 'c1' }) }), DISCORD_BOT_TOKEN: 't' };
  const message = {
    from: 'prankster@gmail.com',
    headers: new Map([['subject', 'SCHOOLS CLOSED FOREVER']]),
    raw: 'Subject: x\r\n\r\nfake'
  };
  await worker.email(message, env, ctx);
  assert.equal(posts.length, 0);
});

test('the home server\'s log channel and staff role are not applied to other servers', async () => {
  resetHomeGuildCache();
  const env = { STATUS_KV: makeKv({ 'config:other': JSON.stringify({ alert_channel_id: 'a' }) }), DISCORD_GUILD_ID: 'home' };
  const other = getEffectiveConfig(await getConfig(env, 'other'));
  assert.equal(other.log_channel_id, undefined);
  assert.deepEqual(other.staff_role_ids, []);
  const home = getEffectiveConfig(await getConfig(env, 'home'));
  assert.equal(home.log_channel_id, DEFAULT_LOG_CHANNEL_ID);

  // The owner-panel "main server" counts as home too.
  resetHomeGuildCache();
  const env2 = { STATUS_KV: makeKv({ main_guild_id: 'main1' }) };
  assert.equal((await getConfig(env2, 'main1')).log_channel_id, DEFAULT_LOG_CHANNEL_ID);
  assert.equal((await getConfig(env2, 'nope')).log_channel_id, undefined);
  resetHomeGuildCache();
});

// --- Status classification ---

test('classifier: whole words, title first, strict body phrases', () => {
  const k = (title, body = '') => determineStatusKey([{ title, body }]);
  assert.equal(k('Weather Notice', 'Information related to the winter storm.'), 'unknown_alert');
  assert.equal(k('Weather Alert', 'Nearly all bus routes are normal.'), 'unknown_alert');
  assert.equal(k('Schools Open 2 Hours Late', 'If conditions worsen, schools closed will be posted.'), 'schools_open_2_hours_late');
  assert.equal(k('Schools Open 1 Hour Late'), 'schools_open_2_hours_late');
  assert.equal(k('Schools Close 2 Hours Early'), 'schools_close_3_hours_early');
  assert.equal(k('Schools and Offices Closed'), 'schools_and_offices_closed');
  assert.equal(k('Inclement Weather Update', 'All schools are closed today.'), 'schools_closed');
  assert.equal(k('Inclement Weather Update', 'Buses may be delayed.'), 'unknown_alert');
});

test('drift check accepts real delay/activity titles', () => {
  for (const title of ['Schools Open 1 Hour Late', 'Schools Open 90 Minutes Late', 'Schools Open on Time, Afternoon Activities Cancelled']) {
    assert.equal(validateScrape([{ title }]).ok, true, title);
  }
  assert.equal(validateScrape([{ title: 'Lorem ipsum dolor' }]).ok, false);
});

test('announcements use the page headline, under the followed district\'s name', () => {
  const cards = [{ title: 'Normal Operations' }, { title: 'Schools Close 2 Hours Early' }];
  assert.deepEqual(statusAnnouncement('schools_close_3_hours_early', 'hcpss', cards), { label: 'Schools Close 2 Hours Early', source: 'HCPSS' });
  assert.equal(statusAnnouncement('schools_closed', 'fcps', null).source.includes('HCPSS'), false);
  assert.equal(alertCardOf(cards).title, 'Schools Close 2 Hours Early');
});

// --- Schedules, embeds, A/B days, stats ---

test('a 23:58 slot matched after midnight belongs to yesterday (no second post)', () => {
  assert.equal(matchesScheduleTime('0:02', '23:58'), true);
  assert.equal(scheduleSlotYmd('2026-12-10', '0:02', '23:58'), '2026-12-09');
  assert.equal(scheduleSlotYmd('2026-12-10', '23:59', '23:58'), '2026-12-10');
  assert.equal(scheduleSlotYmd('2027-01-01', '0:01', '23:57'), '2026-12-31');
  assert.equal(scheduleSlotYmd('2026-12-10', '5:22', '5:20'), '2026-12-10');
});

test('a long announcement stays under Discord\'s 6,000-character message limit', () => {
  const para = 'The Howard County Public School System will be closed today due to weather. '.repeat(12) + '\n';
  const embeds = splitEmbeds('Status', para.repeat(9), 'https://x', 1, 'School Status', new Date());
  embeds[0].fields = [{ name: 'Weather', value: 'x'.repeat(900) }];
  const out = enforceMessageBudget(embeds);
  const total = out.reduce((s, e) => s + embedTotalSize(e), 0);
  assert.ok(total <= 6000, `total ${total}`);
  assert.match(out[out.length - 1].description, /continued on the official status page/);
});

test('A/B: a closure counts on the day it applies to, plus recorded closure days', async () => {
  assert.equal(ymdFromDisplayDate('HCPSS Status for Jan 12, 2027'), '2027-01-12');
  // Announced the evening before (Jan 11, 8 PM ET) for Jan 12.
  const history = [{ status_key: 'schools_closed', date: 'HCPSS Status for Jan 12, 2027', timestamp: Date.UTC(2027, 0, 12, 1, 0) }];
  const dates = closureDatesFromHistory(history);
  assert.ok(dates.has('2027-01-12'));
  assert.ok(!dates.has('2027-01-11'));

  const env = { STATUS_KV: makeKv() };
  assert.equal(await recordClosureDay(env, '2027-01-13'), true);
  assert.equal(await recordClosureDay(env, '2027-01-13'), false);
  const all = await getClosureDates(env, history);
  assert.ok(all.has('2027-01-12') && all.has('2027-01-13'));
  // Two closure days in a row freeze the rotation for both.
  assert.equal(getABDay('2027-01-14', all), getABDay('2027-01-12'));
});

test('stats count a re-worded closure once', () => {
  const day = Date.UTC(2027, 0, 12, 11, 0);
  const history = [
    { status_key: 'schools_closed', date: 'HCPSS Status for Jan 12, 2027', timestamp: day + 3600e3 },
    { status_key: 'schools_closed', date: 'HCPSS Status for Jan 12, 2027', timestamp: day }
  ];
  assert.equal(distinctIncidents(history).length, 1);
  assert.equal(computeIncidentStats(history, new Date(day)).year.schools_closed, 1);
});

// --- Email ---

test('email bodies are decoded (base64, quoted-printable) and keep signatures', () => {
  const b64 = btoa('Schools are closed today.');
  const mp = `Content-Type: multipart/alternative; boundary="B"\r\n\r\n--B\r\nContent-Type: text/plain\r\nContent-Transfer-Encoding: base64\r\n\r\n${b64}\r\n--B\r\nContent-Type: text/html\r\n\r\n<p>dup</p>\r\n--B--`;
  assert.equal(extractEmailBodyFromRaw(mp), 'Schools are closed today.');
  const qp = 'Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\nWe=E2=80=99re closed.\r\n\r\n-- \r\nHCPSS\r\n';
  assert.equal(extractEmailBodyFromRaw(qp), 'We’re closed.\n\n--\nHCPSS');
});

test('the school filter actually filters', () => {
  assert.equal(emailMatchesSchoolFilter('Centennial', 'Wilde Lake concert', 'Howard County Public School System'), false);
  assert.equal(emailMatchesSchoolFilter('Centennial', 'Closure', 'All HCPSS schools are closed.'), true);
  assert.equal(emailMatchesSchoolFilter('Centennial', 'Centennial dismissal', ''), true);
});

// --- Class map ---

test('lunch routes to the cafeteria; portables accept P1; schedules are per server', () => {
  assert.equal(cafeteriaRoomName(graph.roomMapping), '903 Cafeteria');
  assert.equal(normalizeRoom('P1'), 'P-1');
  assert.equal(normalizeRoom('p - 6'), 'P-6');
  assert.equal(normalizeRoom('101'), '101');
  assert.equal(classScheduleKey('g1', 'u1'), 'class_schedule:g1:u1');
});

// --- Weather alerts ---

test('weather alerts are logged with a stable id and their real end time', () => {
  const a = { event: 'Winter Storm Warning', severity: 'Moderate', headline: 'h', onsetMs: 1000, endsMs: 5000 };
  const r1 = weatherEventRecord(a, { zone: 'MDC027', county: 'Howard', nowMs: 1 });
  const r2 = weatherEventRecord(a, { zone: 'MDC027', county: 'Howard', nowMs: 999 });
  assert.equal(r1.id, r2.id);
  assert.equal(r1.expires, 5000);
  assert.equal(r1.effective, 1000);
});

test('a failed notice post is retried; an upgrade keeps the earlier notice id', () => {
  const seen = {
    'Winter Storm Warning': { until: 9, tier: 'r', msgs: [] },
    'Severe Thunderstorm Warning': { until: 9, tier: 'e', msgs: [{ m: '1', c: 'c' }] }
  };
  unmarkForRetry(seen, [{ event: 'Winter Storm Warning' }, { event: 'Severe Thunderstorm Warning' }]);
  assert.equal(seen['Winter Storm Warning'], undefined);
  assert.deepEqual(seen['Severe Thunderstorm Warning'], { until: 9, tier: 'r', msgs: [{ m: '1', c: 'c' }] });
});

test('the evening heads-up ignores this morning\'s status', () => {
  const cards = [{ title: 'Schools Open 2 Hours Late', date: 'December 9, 2026' }];
  assert.equal(statusKeyForTomorrow(cards, '2026-12-10'), 'normal_operations');
  const tomorrowCards = [{ title: 'Schools Closed', date: 'December 10, 2026' }];
  assert.equal(statusKeyForTomorrow(tomorrowCards, '2026-12-10'), 'schools_closed');
});

// --- Owner DMs ---

test('a failing watcher is reported (DMed) at most once an hour', async () => {
  const env = { STATUS_KV: makeKv() };
  assert.equal(await recordWatcherError(env, 'check', new Error('boom')), true);
  assert.equal(await recordWatcherError(env, 'check', new Error('boom')), false);
  assert.equal(await recordWatcherError(env, 'digest', new Error('boom')), true);
});

test('/api/status: unknown district is a 404, and the date is YYYY-MM-DD', async (t) => {
  const env = { STATUS_KV: makeKv() };
  const res = await worker.fetch(new Request('https://w/api/status?district=nowhere'), env, ctx);
  assert.equal(res.status, 404);

  const html = '<section id="status-block"><div><h2><span class="status-date">December 9, 2026</span><span>Schools Closed</span></h2><p>Closed.</p></div></section>';
  t.mock.method(globalThis, 'fetch', async () => new Response(html));
  const ok = await (await worker.fetch(new Request('https://w/api/status'), env, ctx)).json();
  assert.equal(ok.date, '2026-12-09');
  assert.equal(ok.status, 'schools_closed');
});
