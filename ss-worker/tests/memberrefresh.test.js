// "Check again" (and /status): when a member's fresh check shows anything the posted status
// doesn't (a weather alert that came in since, outage numbers...), the posted message is edited
// in place; a check that shows nothing new changes nothing; a new status still gets a new post.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { doCheckAndPost, maybePushMemberCheckChange, statusEmbedsFingerprint } from '../src/check.js';
import { buildStatusPayload } from '../src/embeds.js';

function makeKv(store = new Map()) {
  return {
    store,
    async get(key) { return store.has(key) ? store.get(key) : null; },
    async put(key, val) { store.set(key, val); },
    async delete(key) { store.delete(key); },
    async list({ prefix }) { return { keys: [...store.keys()].filter(k => k.startsWith(prefix)).map(name => ({ name })), list_complete: true }; }
  };
}

const statusHtml = (title, body) => `<html><body><section id="status-block" class="status"><div class="card">
  <h2><span class="status-date">January 20, 2027</span><span>${title}</span></h2><p>${body}</p></div></section></body></html>`;

// A Discord that keeps what was posted, so the bot can read its own message back.
function mockWorld(t, page) {
  const messages = new Map();
  const calls = { posts: [], patches: [], gets: [] };
  let id = 0;
  t.mock.method(globalThis, 'fetch', async (url, opts = {}) => {
    const u = String(url);
    const method = opts.method || 'GET';
    if (u.startsWith('https://status.hcpss.org')) return new Response(page.html, { status: 200 });
    const m = /\/channels\/([^/]+)\/messages(?:\/([^/?]+))?$/.exec(u);
    if (u.startsWith('https://discord.com/') && m) {
      if (method === 'POST') {
        const body = JSON.parse(opts.body || '{}');
        const mid = `m${++id}`;
        // Discord hands embeds back with its own extras on them.
        messages.set(mid, { ...body, embeds: (body.embeds || []).map(e => ({ type: 'rich', ...e })) });
        calls.posts.push({ url: u, body });
        return new Response(JSON.stringify({ id: mid }), { status: 200 });
      }
      if (method === 'PATCH') {
        const body = JSON.parse(opts.body || '{}');
        calls.patches.push({ id: m[2], body });
        messages.set(m[2], { ...messages.get(m[2]), ...body });
        return new Response(JSON.stringify({ id: m[2] }), { status: 200 });
      }
      if (method === 'GET') {
        calls.gets.push(m[2]);
        return messages.has(m[2]) ? new Response(JSON.stringify(messages.get(m[2])), { status: 200 }) : new Response('{}', { status: 404 });
      }
      if (method === 'DELETE') { messages.delete(m[2]); return new Response(null, { status: 204 }); }
    }
    if (u.startsWith('https://discord.com/')) return new Response(JSON.stringify({ id: 'dm' }), { status: 200 });
    return new Response('down', { status: 503 });
  });
  return { calls, messages };
}

function makeEnv() {
  const kv = makeKv();
  kv.store.set('config:g1', JSON.stringify({ alert_channel_id: 'chan-g1', status_ping_roles: { normal_operations: 'role-normal' } }));
  kv.store.set('guild_index', JSON.stringify(['g1']));
  kv.store.set('weather_alerts_cache', JSON.stringify([]));
  kv.store.set('news_signal_cache', JSON.stringify({ at: Date.now(), signal: null }));
  return { STATUS_KV: kv, DISCORD_BOT_TOKEN: 'token', DISCORD_GUILD_ID: '' };
}

const memberCheck = async (env) => {
  const view = await buildStatusPayload(env, { footer: 'School Status - Only you can see this', guildId: 'g1', checkedAt: new Date() });
  await maybePushMemberCheckChange(env, view, 'g1');
  return view;
};

test('a member check that sees a new weather alert updates the posted status in place', async (t) => {
  const page = { html: statusHtml('Normal Operations', 'All schools and offices are open.') };
  const { calls, messages } = mockWorld(t, page);
  const env = makeEnv();

  await doCheckAndPost(env, { source: 'manual', guildId: 'g1' });
  assert.equal(calls.posts.length, 1);
  const posted = env.STATUS_KV.store.get('last_message_id:g1');

  // Nothing new: the posted one is read back, and left alone.
  await memberCheck(env);
  assert.equal(calls.patches.length, 0, 'same thing shown: no edit');
  assert.equal(calls.gets.at(-1), posted);

  // A Winter Storm Warning comes in after the post; a member clicks Check again.
  env.STATUS_KV.store.set('weather_alerts_cache', JSON.stringify([{
    event: 'Winter Storm Warning', severity: 'Severe', headline: 'Winter Storm Warning until 7 AM', endsMs: Date.now() + 6 * 3600_000
  }]));
  const view = await memberCheck(env);
  assert.match(JSON.stringify(view.payload.embeds), /Winter Storm Warning/, 'the member saw it');
  assert.equal(calls.patches.length, 1, 'the posted status was edited');
  assert.equal(calls.patches[0].id, posted, 'the same message, not a new one');
  assert.match(JSON.stringify(calls.patches[0].body.embeds), /Winter Storm Warning/);
  assert.equal('content' in calls.patches[0].body, false, 'its role mention is untouched: nobody pinged again');
  assert.ok(Array.isArray(calls.patches[0].body.components) && calls.patches[0].body.components.length, 'the buttons stay');
  assert.doesNotMatch(JSON.stringify(calls.patches[0].body.embeds), /Only you can see this/, 'the channel footer, not the private one');
  assert.equal(calls.posts.length, 1, 'no new post');
  assert.match(JSON.stringify(messages.get(posted).embeds), /Winter Storm Warning/);

  // Checked again with nothing newer: no further edit.
  await memberCheck(env);
  assert.equal(calls.patches.length, 1);
});

test('a member check that sees a new status still makes a new post', async (t) => {
  const page = { html: statusHtml('Normal Operations', 'All schools and offices are open.') };
  const { calls } = mockWorld(t, page);
  const env = makeEnv();
  await doCheckAndPost(env, { source: 'manual', guildId: 'g1' });

  page.html = statusHtml('Schools Closed', 'All schools are closed today.');
  env.STATUS_KV.store.delete('last_good_scrape');
  await memberCheck(env);
  const channelPosts = calls.posts.filter(p => p.url.includes('/channels/chan-g1/messages'));
  assert.equal(channelPosts.length, 2, 'a new post for the new status');
  assert.equal(calls.patches.length, 0);
});

test('a posted message that is gone is left for the next check to repost', async (t) => {
  const page = { html: statusHtml('Normal Operations', 'All schools and offices are open.') };
  const { calls, messages } = mockWorld(t, page);
  const env = makeEnv();
  await doCheckAndPost(env, { source: 'manual', guildId: 'g1' });
  messages.clear();
  env.STATUS_KV.store.set('weather_alerts_cache', JSON.stringify([{ event: 'Winter Storm Warning', severity: 'Severe', endsMs: Date.now() + 3600_000 }]));
  await memberCheck(env);
  assert.equal(calls.patches.length, 0);
});

test('statusEmbedsFingerprint ignores who sees it and when it was checked', () => {
  const a = [{ title: 'HCPSS Status', description: 'Normal ', footer: { text: 'School Status - Only you can see this - Last checked 5:01 AM' },
               timestamp: '2027-01-20T10:01:00Z', fields: [{ name: 'A', value: 'b', inline: true }] }];
  const b = [{ type: 'rich', title: 'HCPSS Status', description: 'Normal', footer: { text: 'School Status - Last checked 4:00 AM' },
               timestamp: '2027-01-20T09:00:00Z', fields: [{ name: 'A', value: 'b' }] }];
  assert.equal(statusEmbedsFingerprint(a), statusEmbedsFingerprint(b));
  assert.notEqual(statusEmbedsFingerprint(a), statusEmbedsFingerprint([{ ...b[0], fields: [{ name: 'A', value: 'c' }] }]));
});
