import test from 'node:test';
import assert from 'node:assert/strict';
import { handleInteraction } from '../src/interactions.js';

test('Autocomplete: searchemails returns default suggestions when no D1 query', async () => {
  const body = {
    type: 4,
    guild_id: 'g1',
    data: {
      name: 'searchemails',
      options: [{ name: 'query', value: 'del', focused: true }]
    }
  };

  const env = {
    STATUS_KV: { get: async () => null, put: async () => {} }
  };

  const res = await handleInteraction(body, env, {});
  const data = await res.json();
  assert.equal(data.type, 8);
  assert.ok(Array.isArray(data.data.choices));
  assert.ok(data.data.choices.some(c => c.name.toLowerCase().includes('delay')));
});

test('Autocomplete: manualstatus returns status choices', async () => {
  const body = {
    type: 4,
    guild_id: 'g1',
    data: {
      name: 'manualstatus',
      options: [{ name: 'status', value: 'closed', focused: true }]
    }
  };

  const env = {
    STATUS_KV: { get: async () => null }
  };

  const res = await handleInteraction(body, env, {});
  const data = await res.json();
  assert.equal(data.type, 8);
  assert.ok(Array.isArray(data.data.choices));
  assert.ok(data.data.choices.some(c => c.value === 'schools_closed'));
});

test('Autocomplete: districtchannel returns neighboring districts', async () => {
  const body = {
    type: 4,
    guild_id: 'g1',
    data: {
      name: 'districtchannel',
      options: [
        {
          name: 'set',
          type: 1,
          options: [{ name: 'district', value: 'bcps', focused: true }]
        }
      ]
    }
  };

  const env = {
    STATUS_KV: { get: async () => null }
  };

  const res = await handleInteraction(body, env, {});
  const data = await res.json();
  assert.equal(data.type, 8);
  assert.ok(Array.isArray(data.data.choices));
  assert.ok(data.data.choices.some(c => c.value === 'bcps'));
});

test('Autocomplete: /events remove suggests this server\'s stored event dates', async () => {
  const body = {
    type: 4,
    guild_id: 'g1',
    data: {
      name: 'events',
      options: [{ type: 1, name: 'remove', options: [{ name: 'date', value: 'exam', focused: true }] }]
    }
  };

  // Events are stored as calendar_event:<guild>:<date> keys (another guild's
  // event must not show up).
  const store = new Map([
    ['calendar_event:g1:2026-12-18', 'Final Exams'],
    ['calendar_event:g1:2026-12-23', 'Winter Break'],
    ['calendar_event:g2:2026-12-19', 'Other server exam']
  ]);
  const env = {
    STATUS_KV: {
      get: async (k) => (store.has(k) ? store.get(k) : null),
      list: async ({ prefix }) => ({ keys: [...store.keys()].filter(k => k.startsWith(prefix)).map(name => ({ name })), list_complete: true })
    }
  };

  const res = await handleInteraction(body, env, {});
  const data = await res.json();
  assert.equal(data.type, 8);
  assert.ok(Array.isArray(data.data.choices));
  assert.equal(data.data.choices.length, 1);
  assert.equal(data.data.choices[0].value, '2026-12-18');
  assert.match(data.data.choices[0].name, /Final Exams/);
});
