import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shouldSendHeadsUp, parseHeadsUpState, shouldEscalate, HEADS_UP_LEVELS, HEADS_UP_TIME,
  headsUpMessageValue, parseHeadsUpMessage, clearStaleHeadsUp, headsUpPingRoles } from '../src/headsup.js';

test('shouldSendHeadsUp fires only on high/very_high outlook with normal operations', () => {
  assert.equal(shouldSendHeadsUp({ level: 'high' }, 'normal_operations'), true);
  assert.equal(shouldSendHeadsUp({ level: 'very_high' }, 'normal_operations'), true);
  assert.equal(shouldSendHeadsUp({ level: 'moderate' }, 'normal_operations'), false);
  assert.equal(shouldSendHeadsUp({ level: 'low' }, 'normal_operations'), false);
  assert.equal(shouldSendHeadsUp({ level: 'none' }, 'normal_operations'), false);
});

test('shouldSendHeadsUp stays quiet once HCPSS has already announced', () => {
  assert.equal(shouldSendHeadsUp({ level: 'very_high' }, 'schools_closed'), false);
  assert.equal(shouldSendHeadsUp({ level: 'high' }, 'schools_open_2_hours_late'), false);
  assert.equal(shouldSendHeadsUp(null, 'normal_operations'), false);
});

test('heads-up constants are sane', () => {
  assert.deepEqual(HEADS_UP_LEVELS, ['high', 'very_high']);
  assert.match(HEADS_UP_TIME, /^\d{1,2}:\d{2}$/);
});

test('parseHeadsUpState reads the day|level format and legacy bare days', () => {
  assert.deepEqual(parseHeadsUpState('2027-01-20|high'), { ymd: '2027-01-20', level: 'high' });
  // Entries written before escalation existed count as the top tier.
  assert.deepEqual(parseHeadsUpState('2027-01-20'), { ymd: '2027-01-20', level: 'very_high' });
  assert.deepEqual(parseHeadsUpState(null), { ymd: '', level: 'none' });
});

test('shouldEscalate fires on the first post of the night and on tier climbs only', () => {
  const today = '2027-01-20';
  // Nothing sent tonight yet (yesterday's state or none at all).
  assert.equal(shouldEscalate(parseHeadsUpState(null), today, 'high'), true);
  assert.equal(shouldEscalate(parseHeadsUpState('2027-01-19|very_high'), today, 'high'), true);
  // Already announced high: only very_high posts again.
  assert.equal(shouldEscalate(parseHeadsUpState('2027-01-20|high'), today, 'high'), false);
  assert.equal(shouldEscalate(parseHeadsUpState('2027-01-20|high'), today, 'very_high'), true);
  // Never de-escalates.
  assert.equal(shouldEscalate(parseHeadsUpState('2027-01-20|very_high'), today, 'high'), false);
  // Legacy bare-day entries never double-post on deploy day.
  assert.equal(shouldEscalate(parseHeadsUpState('2027-01-20'), today, 'very_high'), false);
});

test('parseHeadsUpMessage reads what headsUpMessageValue writes, and nothing else', () => {
  assert.deepEqual(parseHeadsUpMessage(headsUpMessageValue('2027-01-20', '111', '222')), { ymd: '2027-01-20', channelId: '111', messageId: '222' });
  assert.equal(parseHeadsUpMessage(null), null);
  assert.equal(parseHeadsUpMessage('2027-01-20|111'), null);
  assert.equal(parseHeadsUpMessage('yesterday|111|222'), null);
  assert.equal(parseHeadsUpMessage('2027-01-20|abc|222'), null);
});

// A KV and Discord stand-in: which messages were deleted, and what's left in KV.
function fakeEnv(entries = {}, deleteStatus = 204) {
  const kv = new Map(Object.entries(entries));
  const deleted = [];
  globalThis.fetch = async (url, init = {}) => {
    const m = /\/channels\/(\d+)\/messages\/(\d+)$/.exec(String(url));
    if (m && init.method === 'DELETE') {
      deleted.push(`${m[1]}/${m[2]}`);
      return new Response(null, { status: deleteStatus });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  const env = {
    DISCORD_BOT_TOKEN: 't',
    STATUS_KV: {
      get: async (k) => (kv.has(k) ? kv.get(k) : null),
      put: async (k, v) => { kv.set(k, v); },
      delete: async (k) => { kv.delete(k); }
    }
  };
  return { env, kv, deleted };
}

test('the morning status post removes last night\'s heads-up', async () => {
  const { env, kv, deleted } = fakeEnv({ 'headsup_msg:g1': '2027-01-20|111|222' });
  assert.equal(await clearStaleHeadsUp(env, 'g1', '2027-01-21'), true);
  assert.deepEqual(deleted, ['111/222']);
  assert.equal(kv.has('headsup_msg:g1'), false);
});

test('a status post the same evening leaves tonight\'s heads-up up', async () => {
  const { env, kv, deleted } = fakeEnv({ 'headsup_msg:g1': '2027-01-20|111|222' });
  assert.equal(await clearStaleHeadsUp(env, 'g1', '2027-01-20'), false);
  assert.deepEqual(deleted, []);
  assert.equal(kv.get('headsup_msg:g1'), '2027-01-20|111|222');
});

test('no heads-up: nothing deleted, nothing written', async () => {
  const { env, kv, deleted } = fakeEnv();
  assert.equal(await clearStaleHeadsUp(env, 'g1', '2027-01-21'), false);
  assert.deepEqual(deleted, []);
  assert.equal(kv.size, 0);
});

test('a heads-up already deleted by hand still clears; a failed delete is kept for next time', async () => {
  let t = fakeEnv({ 'headsup_msg:g1': '2027-01-20|111|222' }, 404);
  assert.equal(await clearStaleHeadsUp(t.env, 'g1', '2027-01-21'), true);
  assert.equal(t.kv.has('headsup_msg:g1'), false);
  t = fakeEnv({ 'headsup_msg:g1': '2027-01-20|111|222' }, 500);
  assert.equal(await clearStaleHeadsUp(t.env, 'g1', '2027-01-21'), false);
  assert.equal(t.kv.get('headsup_msg:g1'), '2027-01-20|111|222', 'kept so the next status post retries');
});

test('the heads-up pings the default role, or the winter role when only per-hazard roles are set', () => {
  assert.deepEqual(headsUpPingRoles({ default: ['d1'], winter: ['w1'] }), ['d1']);
  assert.deepEqual(headsUpPingRoles({ winter: ['w1'], heat: ['h1'] }), ['w1']);
  assert.deepEqual(headsUpPingRoles({ heat: ['h1'] }), []);
  assert.deepEqual(headsUpPingRoles(['legacy']), ['legacy']);
  assert.deepEqual(headsUpPingRoles(null), []);
});
