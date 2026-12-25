// A whole snow day, end to end through doCheckAndPost: the evening before, a 5 AM delay, the
// delay turned into a closure, a repeat check, and the next morning back to normal. Discord and
// the HCPSS page are stand-ins; the storm context sources (outages, roads, snowfall, districts)
// answer 503, which they must survive (context never breaks a status post). The clock is set
// to the Eastern-time moments each step happens at.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { doCheckAndPost } from '../src/check.js';

function makeKv(store = new Map()) {
  return {
    store,
    async get(key) { return store.has(key) ? store.get(key) : null; },
    async put(key, val) { store.set(key, val); },
    async delete(key) { store.delete(key); },
    async list({ prefix }) {
      return { keys: [...store.keys()].filter(k => k.startsWith(prefix)).map(name => ({ name })), list_complete: true };
    }
  };
}

function statusHtml(date, title, body) {
  return `<html><body><section id="status-block" class="status">
    <div class="card">
      <h2><span class="status-date">${date}</span><span>${title}</span></h2>
      <p>${body}</p>
    </div>
  </section></body></html>`;
}

function mockWorld(t, page) {
  const calls = { posts: [], deletes: [], context: [] };
  let id = 0;
  t.mock.method(globalThis, 'fetch', async (url, opts = {}) => {
    const u = String(url);
    const method = opts.method || 'GET';
    if (u.startsWith('https://status.hcpss.org')) return new Response(page.html, { status: 200 });
    if (u.startsWith('https://discord.com/')) {
      if (method === 'DELETE') { calls.deletes.push(u); return new Response(null, { status: 204 }); }
      if (method === 'POST') {
        calls.posts.push({ url: u, body: JSON.parse(opts.body || '{}') });
        return new Response(JSON.stringify({ id: `m${++id}`, channel_id: 'dm' }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    }
    // Storm context (BGE/Kubra outages, CHART roads, NWS, district sites): down. Must not matter.
    calls.context.push(u);
    return new Response('down', { status: 503 });
  });
  return calls;
}

// 2027-01-20 is a Wednesday, a school day; Eastern time is UTC-5 in January.
const clockOn = new WeakSet();
function at(t, isoUtc) {
  if (clockOn.has(t)) return t.mock.timers.setTime(Date.parse(isoUtc));
  clockOn.add(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(isoUtc) });
}
const channelPosts = (calls) => calls.posts.filter(p => p.url.includes('/channels/chan-g1/messages'));
const dmOpens = (calls) => calls.posts.filter(p => p.url.includes('/users/@me/channels'));

function makeEnv() {
  const kv = makeKv();
  kv.store.set('config:g1', JSON.stringify({
    alert_channel_id: 'chan-g1',
    ping_role_ids: { default: ['role-weather'] },
    status_ping_roles: { schools_closed: 'role-closed' }
  }));
  kv.store.set('guild_index', JSON.stringify(['g1']));
  kv.store.set('dm_subscribers:g1', JSON.stringify(['user9']));
  kv.store.set('news_signal_cache', JSON.stringify({ at: Date.now(), signal: null }));
  // A Winter Storm Warning overnight: storm mode, and the storm sections on the post.
  kv.store.set('weather_alerts_cache', JSON.stringify([{
    event: 'Winter Storm Warning', severity: 'Severe', headline: 'Winter Storm Warning until 1 PM EST',
    endsMs: Date.parse('2027-01-20T18:00:00Z'), onset: '2027-01-19T23:00:00Z'
  }]));
  return { STATUS_KV: kv, DISCORD_BOT_TOKEN: 'token', DISCORD_GUILD_ID: '' };
}

test('a snow day: delay at 5 AM, upgraded to a closure, then back to normal', async (t) => {
  const page = { html: statusHtml('January 19, 2027', 'Normal Operations', 'All schools and offices are open.') };
  const calls = mockWorld(t, page);
  const env = makeEnv();

  // 9 PM the night before: the evening post (normal, no pings).
  at(t, '2027-01-20T02:00:00Z');
  let r = await doCheckAndPost(env, { source: 'manual', guildId: 'g1' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(channelPosts(calls).length, 1);
  assert.equal(channelPosts(calls)[0].body.content || '', '', 'normal operations pings nobody');
  assert.equal(env.STATUS_KV.store.get('last_message_id:g1'), 'm1');

  // 5:02 AM: HCPSS posts the delay; the page watcher's hook sees it.
  at(t, '2027-01-20T10:02:00Z');
  page.html = statusHtml('January 20, 2027', 'Schools Open 2 Hours Late', 'All schools open two hours late; morning pre-K is canceled. Offices open on time.');
  r = await doCheckAndPost(env, { source: 'hook' });
  assert.equal(r.ok, true, JSON.stringify(r));
  let posts = channelPosts(calls);
  assert.equal(posts.length, 2, 'the delay is posted');
  const delay = posts[1].body;
  assert.equal(delay.content, '<@&role-weather>', 'the delay pings the default role');
  assert.deepEqual(delay.allowed_mentions, { roles: ['role-weather'] });
  assert.match(JSON.stringify(delay.embeds), /Schools Open 2 Hours Late/);
  assert.ok(calls.deletes.some(u => u.endsWith('/channels/chan-g1/messages/m1')), 'last night\'s post is deleted');
  assert.equal(dmOpens(calls).length, 1, 'the subscriber gets a DM');
  let history = JSON.parse(env.STATUS_KV.store.get('status_history'));
  assert.equal(history[0].status_key, 'schools_open_2_hours_late');

  // 5:20 AM: the watcher fires again with nothing new: no repost, no ping, no DM.
  at(t, '2027-01-20T10:20:00Z');
  r = await doCheckAndPost(env, { source: 'hook' });
  assert.equal(r.skipped, true);
  assert.equal(channelPosts(calls).length, 2);
  assert.equal(dmOpens(calls).length, 1);

  // 7:50 AM: the delay becomes a closure.
  at(t, '2027-01-20T12:50:00Z');
  page.html = statusHtml('January 20, 2027', 'Schools Closed', 'The two-hour delay has been changed to a closure. All schools are closed today; offices open at 10 a.m.');
  r = await doCheckAndPost(env, { source: 'hook' });
  assert.equal(r.ok, true, JSON.stringify(r));
  posts = channelPosts(calls);
  assert.equal(posts.length, 3, 'the closure is posted');
  const closed = posts[2].body;
  assert.equal(closed.content, '<@&role-closed>', 'a closure pings its own role');
  assert.match(JSON.stringify(closed.embeds), /Schools Closed/);
  const delayId = env.STATUS_KV.store.get('last_message_id:g1');
  assert.ok(calls.deletes.some(u => u.endsWith('/messages/m2')), 'the delay post is deleted');
  assert.equal(dmOpens(calls).length, 2, 'the subscriber hears about the closure too');
  history = JSON.parse(env.STATUS_KV.store.get('status_history'));
  assert.equal(history[0].status_key, 'schools_closed');
  assert.ok(delayId);

  // Every post fits Discord's limits (10 embeds, 6,000 characters).
  for (const p of channelPosts(calls)) {
    assert.ok(p.body.embeds.length <= 10);
    const size = p.body.embeds.reduce((n, e) => n + (e.title || '').length + (e.description || '').length +
      (e.fields || []).reduce((m, f) => m + f.name.length + f.value.length, 0) + ((e.footer && e.footer.text) || '').length, 0);
    assert.ok(size <= 6000, `post size ${size}`);
  }

  // The next morning: back to normal, the closure post replaced, no pings.
  at(t, '2027-01-21T10:30:00Z');
  env.STATUS_KV.store.set('weather_alerts_cache', JSON.stringify([]));
  env.STATUS_KV.store.delete('last_good_scrape');
  page.html = statusHtml('January 21, 2027', 'Normal Operations', 'All schools and offices are open.');
  r = await doCheckAndPost(env, { source: 'hook' });
  assert.equal(r.ok, true, JSON.stringify(r));
  posts = channelPosts(calls);
  assert.equal(posts.length, 4);
  assert.equal(posts[3].body.content || '', '', 'back to normal pings nobody');
  assert.ok(calls.deletes.some(u => u.endsWith('/messages/m' + String(Number(delayId.slice(1))))), 'the closure post is deleted');
});

test('storm mode: a scheduled 5:15 AM tick with a storm alert posts the delay only when it changed', async (t) => {
  const page = { html: statusHtml('January 20, 2027', 'Normal Operations', 'All schools and offices are open.') };
  const calls = mockWorld(t, page);
  const env = makeEnv();
  // No regular check matches 5:15, so this is a storm-mode tick.
  env.STATUS_KV.store.set('config:g1', JSON.stringify({
    alert_channel_id: 'chan-g1', check_schedule: ['06:00'], ping_role_ids: { default: ['role-weather'] }
  }));

  at(t, '2027-01-20T10:00:00Z');   // 5:00 AM: baseline, unchanged since last night
  env.STATUS_KV.store.set('last_known_status', JSON.stringify({ hcpss: 'normal_operations' }));
  await doCheckAndPost(env, { source: 'scheduled' });
  const before = channelPosts(calls).length;

  at(t, '2027-01-20T10:15:00Z');   // 5:15 AM storm tick: the page now says closed
  env.STATUS_KV.store.delete('last_good_scrape');
  page.html = statusHtml('January 20, 2027', 'Schools Closed', 'All schools are closed today.');
  const r = await doCheckAndPost(env, { source: 'scheduled' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(channelPosts(calls).length, before + 1, 'storm mode posts the change');
  assert.equal(channelPosts(calls).at(-1).body.content, '<@&role-weather>');

  at(t, '2027-01-20T10:30:00Z');   // 5:30 AM storm tick: nothing new, nothing posted
  env.STATUS_KV.store.delete('last_good_scrape');
  await doCheckAndPost(env, { source: 'scheduled' });
  assert.equal(channelPosts(calls).length, before + 1);
});
