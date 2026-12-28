// Every message the bot replaces comes down: the storm watchdog and the normal checks share one
// record, a delete that fails is tried again, two checks at once leave one post, and a weather
// notice goes when its alert is over, also when that's before the time it first gave.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSqliteD1 } from './_sqlite_d1.js';
import { initEnv } from '../src/db.js';
import { doCheckAndPost } from '../src/check.js';
import { StormWatchdogWorkflow } from '../src/stormworkflow.js';
import { maybeCleanupExpiredAlertNotices, takeEndedEarly } from '../src/weatheralerts.js';

function makeKv(entries = {}) {
  const store = new Map(Object.entries(entries));
  return {
    store,
    async get(key) { return store.has(key) ? store.get(key) : null; },
    async put(key, val) { store.set(key, String(val)); },
    async delete(key) { store.delete(key); },
    async list({ prefix = '' }) { return { keys: [...store.keys()].filter(k => k.startsWith(prefix)).map(name => ({ name })), list_complete: true }; }
  };
}

const page = (title, body) => `<html><body><section id="status-block" class="status"><div class="card">
  <h2><span class="status-date">January 20, 2027</span><span>${title}</span></h2><p>${body}</p></div></section></body></html>`;

// Discord with one channel, the status page, and NWS.
function world(t, { up = [] } = {}) {
  const w = { channel: new Set(up), posts: 0, refuse: new Set(), nws: [], nwsDown: false, html: page('Normal Operations', 'All schools and offices are open.') };
  let id = 5000n;
  t.mock.method(globalThis, 'fetch', async (url, opts = {}) => {
    const u = String(url), method = opts.method || 'GET';
    if (u.startsWith('https://status.hcpss.org')) return new Response(w.html, { status: 200 });
    if (u.startsWith('https://api.weather.gov/alerts/active/zone/')) {
      if (w.nwsDown) return new Response('down', { status: 503 });
      return new Response(JSON.stringify({ features: w.nws.map(event => ({ properties: { event, status: 'Actual', severity: 'Severe', ends: '2099-01-01T00:00:00Z' } })) }), { status: 200 });
    }
    const m = /\/channels\/77\/messages(?:\/(\d+))?$/.exec(u);
    if (m && method === 'POST') { const mid = String(++id); w.channel.add(mid); w.posts++; return new Response(JSON.stringify({ id: mid }), { status: 200 }); }
    if (m && method === 'DELETE') {
      if (w.refuse.has(m[1])) return new Response('{}', { status: 403 });
      return new Response(null, { status: w.channel.delete(m[1]) ? 204 : 404 });
    }
    if (u.startsWith('https://discord.com/')) return new Response(JSON.stringify({ id: '1' }), { status: 200 });
    return new Response('down', { status: 503 });
  });
  w.up = () => [...w.channel].sort();
  return w;
}

const settings = {
  'config:123456789012345678': JSON.stringify({ alert_channel_id: '77', status_ping_roles: { normal_operations: '9' } }),
  guild_index: JSON.stringify(['123456789012345678']), weather_alerts_cache: '[]'
};
const G = '123456789012345678';
const base = (kv, more = {}) => ({ STATUS_KV: kv, DISCORD_BOT_TOKEN: 'token', DISCORD_GUILD_ID: '', ...more });
const steps = { async do(_name, fn) { return fn(); }, async sleep() {} };

test('the storm watchdog uses the same record as the normal checks, and clears up what it left before', async (t) => {
  const DB = await createSqliteD1();
  if (!DB) return t.skip('no node:sqlite');
  // As it was in the real channel: the normal check's post (1001) and the watchdog's (1002), each in its own record.
  const w = world(t, { up: ['1001', '1002'] });
  const old = makeKv({ ...settings, [`last_message_id:${G}`]: '1002', [`last_channel_id:${G}`]: '77' });
  const raw = () => base(old, { DB });
  const env = initEnv(raw());
  await env.STATUS_KV.put(`last_message_id:${G}`, '1001');
  await env.STATUS_KV.put(`last_channel_id:${G}`, '77');

  await doCheckAndPost(env, { source: 'manual', guildId: G });
  assert.deepEqual(w.up(), ['5001'], 'both old ones are gone');
  assert.equal(old.store.has(`last_message_id:${G}`), false, 'and the old record with them');

  // The watchdog, on an unchanged status: no post, no ping. On a changed one: a post that replaces the last.
  await new StormWatchdogWorkflow({}, raw()).run({}, steps);
  assert.deepEqual([w.up(), w.posts], [['5001'], 1]);
  w.html = page('Schools Closed', 'All schools are closed today.');
  await env.STATUS_KV.delete('last_good_scrape');
  await new StormWatchdogWorkflow({}, raw()).run({}, steps);
  assert.deepEqual([w.up(), w.posts], [['5002'], 2]);
  assert.equal(await env.STATUS_KV.get(`last_message_id:${G}`), '5002');
  assert.equal(old.store.has(`last_message_id:${G}`), false, 'nothing is written to the old storage any more');

  await doCheckAndPost(env, { source: 'manual', guildId: G });
  assert.deepEqual(w.up(), ['5003']);
});

test('the watchdog\'s old post also goes without waiting for a new status', async (t) => {
  const DB = await createSqliteD1();
  if (!DB) return t.skip('no node:sqlite');
  const gid = '223456789012345678';
  const w = world(t, { up: ['1001', '1002'] });
  const old = makeKv({ guild_index: JSON.stringify([gid]), [`last_message_id:${gid}`]: '1002', [`last_channel_id:${gid}`]: '77' });
  const env = initEnv(base(old, { DB }));
  const pass = () => maybeCleanupExpiredAlertNotices(env, new Date('2027-01-20T15:04:00Z'));

  await pass();
  assert.deepEqual(w.up(), ['1001', '1002'], 'no newer one on record: it is the status message');
  await env.STATUS_KV.put(`last_message_id:${gid}`, '1001');
  w.refuse.add('1002');
  await pass();
  assert.deepEqual(w.up(), ['1001', '1002']);
  w.refuse.clear();
  await pass();
  assert.deepEqual(w.up(), ['1001'], 'the one on record stays');
});

test('a status message that would not delete is tried again with the next post', async (t) => {
  const w = world(t);
  const env = base(makeKv(settings));
  await doCheckAndPost(env, { source: 'manual', guildId: G });
  w.refuse.add('5001');
  await doCheckAndPost(env, { source: 'manual', guildId: G });
  assert.deepEqual(w.up(), ['5001', '5002']);
  w.refuse.clear();
  await doCheckAndPost(env, { source: 'manual', guildId: G });
  assert.deepEqual(w.up(), ['5003'], 'it used to be forgotten here');
  assert.deepEqual([...env.STATUS_KV.store.keys()].filter(k => k.startsWith('status_msg:')), [`status_msg:${G}:5003`]);
});

test('checks at the same moment leave one status', async (t) => {
  const w = world(t);
  const env = base(makeKv(settings));
  await doCheckAndPost(env, { source: 'manual', guildId: G });
  await Promise.all([1, 2, 3].map(() => doCheckAndPost(env, { source: 'manual', guildId: G })));
  await doCheckAndPost(env, { source: 'manual', guildId: G });
  assert.deepEqual(w.up(), ['5005']);
});

test('a weather notice goes when its alert ends early, not at the time it first gave', async (t) => {
  const w = world(t, { up: ['11', '12'] });
  const until = Date.parse('2027-01-20T23:00:00Z');
  const seenKey = `nws_alerts_seen:${G}`;
  const env = base(makeKv({ ...settings, [seenKey]: JSON.stringify({
    'Flood Watch': { until, tier: 'r', msgs: [{ m: '11', c: '77' }] },
    'High Wind Watch': { until, tier: 'r', msgs: [{ m: '12', c: '77' }] }
  }) }));
  env.STATUS_KV.store.delete('weather_alerts_cache');
  const pass = async (min) => { env.STATUS_KV.store.delete('weather_alerts_cache'); await maybeCleanupExpiredAlertNotices(env, new Date(`2027-01-20T15:${min}:00Z`)); };

  w.nwsDown = true;
  await pass('04'); await pass('09');
  assert.deepEqual(w.up(), ['11', '12'], 'NWS not answering says nothing about an alert');
  w.nwsDown = false;
  w.nws = ['Flood Watch', 'Wind Advisory'];   // the watch became an advisory
  await pass('14');
  assert.deepEqual(w.up(), ['11', '12'], 'missing once could be a product being replaced');
  w.refuse.add('12');
  await pass('19');
  w.refuse.clear();
  await pass('24');
  assert.deepEqual(w.up(), ['11'], 'gone (tried again after Discord refused), and the active one stays');
  assert.deepEqual(Object.keys(JSON.parse(env.STATUS_KV.store.get(seenKey))), ['Flood Watch']);
  w.nws = [];
  await pass('29'); await pass('34');
  assert.deepEqual(w.up(), []);
  assert.equal(env.STATUS_KV.store.has(seenKey), false);
});

test('an alert that comes back in between keeps its notice', () => {
  const seen = { 'Flood Watch': { until: 100, msgs: [{ m: '1', c: '2' }] }, 'Ice Storm Warning': { until: 100, msgs: [] } };
  assert.deepEqual(takeEndedEarly(seen, [], 50), { ended: [], changed: true });
  assert.deepEqual(takeEndedEarly(seen, [{ event: 'Flood Watch' }], 55), { ended: [], changed: true });
  assert.deepEqual(takeEndedEarly(seen, [], 60).ended, [], 'counted from the start again');
  assert.deepEqual(takeEndedEarly(seen, null, 65), { ended: [], changed: false });
  assert.deepEqual(takeEndedEarly(seen, [], 70).ended, [{ event: 'Flood Watch', until: 70, msgs: [{ m: '1', c: '2' }] }]);
  assert.deepEqual(Object.keys(seen), ['Ice Storm Warning'], 'one without a message is left to run out');
});
