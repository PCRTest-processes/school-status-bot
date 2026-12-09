import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handleInteraction } from '../src/interactions.js';
import { isRealYmd, runHistoryCommand, runCalendarCommand } from '../src/commands.js';
import { verifyDiscordRequest, dmUser } from '../src/discord.js';
import { listCalendarEvents } from '../src/calendar.js';

function makeKv(seed = {}) {
  const store = new Map(Object.entries(seed));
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

const ctx = { waitUntil() {} };

test('join-log review buttons refuse members without staff access', async (t) => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    calls.push(String(url));
    return new Response('{}', { status: 200 });
  });
  const env = { STATUS_KV: makeKv(), DISCORD_BOT_TOKEN: 'tok', DISCORD_GUILD_ID: '' };
  for (const id of ['join_approve_u2_r1', 'join_fill_u2_r1', 'join_bot_u2', 'join_ask_u2_r1', 'join_deny_u2_r1']) {
    const resp = await handleInteraction({
      type: 3,
      guild_id: 'g1',
      member: { permissions: '0', roles: [], user: { id: 'u9' } },
      message: { embeds: [{ description: '**Set name:** Someone' }] },
      data: { custom_id: id }
    }, env, ctx);
    const out = await resp.json();
    assert.equal(out.type, 4, id);
    assert.match(out.data.content, /permission/, id);
  }
  assert.ok(!calls.some(u => u.includes('/roles/')), 'no role may be granted');
});

test('isRealYmd rejects impossible dates', () => {
  assert.equal(isRealYmd('2026-12-25'), true);
  assert.equal(isRealYmd('2028-02-29'), true);
  assert.equal(isRealYmd('2026-02-30'), false);
  assert.equal(isRealYmd('2026-13-01'), false);
  assert.equal(isRealYmd('2026-1-1'), false);
});

test('verifyDiscordRequest rejects stale timestamps before checking the signature', async () => {
  const body = new Request('https://x', { method: 'POST', body: '{}' });
  const old = String(Math.floor(Date.now() / 1000) - 3600);
  assert.equal(await verifyDiscordRequest(body, '00', old, '00'), false);
});

test('dmUser reports failure when the message itself is refused', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url) => String(url).endsWith('/users/@me/channels')
    ? new Response(JSON.stringify({ id: 'dm1' }), { status: 200 })
    : new Response('{"code":50007}', { status: 403 }));
  assert.equal(await dmUser({ DISCORD_BOT_TOKEN: 'tok' }, 'u1', 'hi'), false);
});

test('/history stays under the embed description limit with long entries', async () => {
  const history = Array.from({ length: 10 }, (_, i) => ({
    timestamp: Date.now() - i * 1000, date: 'Jan 1, 2027', status: 'x'.repeat(2000), status_key: 'schools_closed'
  }));
  const env = { STATUS_KV: makeKv({ status_history: JSON.stringify(history) }) };
  const out = await runHistoryCommand(env, '');
  assert.ok(out.embeds[0].description.length <= 4096, `length ${out.embeds[0].description.length}`);
  assert.match(out.embeds[0].description, /#1/);
});

test('/calendar does not skip a day across the spring DST change', async (t) => {
  // 11:30 PM EST on Sat Mar 13, 2027: DST starts at 2 AM Sunday, so now + 24h
  // is 12:30 AM EDT Monday and Sunday used to be skipped.
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2027-03-14T04:30:00Z') });
  const env = { STATUS_KV: makeKv({ 'calendar_event:g1:2027-03-14': 'Sunday thing' }) };
  const out = await runCalendarCommand(env, 'g1');
  assert.match(out.embeds[0].description, /Sunday thing/);
  assert.match(out.embeds[0].description, /Mar 14, 2027/);
});

test('listCalendarEvents follows the KV list cursor', async () => {
  const pages = [
    { keys: [{ name: 'calendar_event:g1:2027-01-01' }], list_complete: false, cursor: 'c1' },
    { keys: [{ name: 'calendar_event:g1:2027-01-02' }], list_complete: true }
  ];
  const env = {
    STATUS_KV: {
      async list({ cursor }) { return cursor ? pages[1] : pages[0]; },
      async get(key) { return `event ${key.slice(-2)}`; }
    }
  };
  const events = await listCalendarEvents(env, 'g1');
  assert.deepEqual(events.map(e => e.dateStr), ['2027-01-01', '2027-01-02']);
});
