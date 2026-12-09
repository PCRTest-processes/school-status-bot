// Opt-in DM notifications: users toggle via the 🔔 Notify Me button on status
// messages, and get a DM only when the operating status actually changes
// (not on every scheduled repost).
import { discordFetch } from './discord.js';
import { atomicListAdd, atomicListRemove } from './db.js';
import { enqueueAlertBatch } from './queue.js';

const MAX_SUBSCRIBERS = 500;

function subsKey(guildId) {
  return `dm_subscribers:${guildId || 'default'}`;
}

export async function getSubscribers(env, guildId) {
  const raw = await env.STATUS_KV.get(subsKey(guildId));
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

// Adds the user if absent, removes them if present.
// Returns { subscribed, count } reflecting the new state.
export async function toggleSubscriber(env, guildId, userId) {
  const subs = await getSubscribers(env, guildId);
  if (env && env.DB) {
    return setSubscriber(env, guildId, userId, !subs.includes(userId));
  }
  const idx = subs.indexOf(userId);
  let subscribed;
  if (idx >= 0) {
    subs.splice(idx, 1);
    subscribed = false;
  } else {
    if (subs.length >= MAX_SUBSCRIBERS) {
      return { subscribed: false, count: subs.length, full: true };
    }
    subs.push(userId);
    subscribed = true;
  }
  await env.STATUS_KV.put(subsKey(guildId), JSON.stringify(subs));
  return { subscribed, count: subs.length };
}

export async function isSubscribed(env, guildId, userId) {
  const subs = await getSubscribers(env, guildId);
  return subs.includes(userId);
}

export async function setSubscriber(env, guildId, userId, subscribe) {
  // One SQL statement per change when D1 is bound, so two members clicking
  // at the same moment can't erase each other's subscription.
  if (env && env.DB) {
    const after = subscribe
      ? await atomicListAdd(env, subsKey(guildId), userId, MAX_SUBSCRIBERS)
      : await atomicListRemove(env, subsKey(guildId), userId);
    if (after) {
      const isIn = after.includes(String(userId));
      if (subscribe && !isIn) return { subscribed: false, count: after.length, full: true };
      return { subscribed: isIn, count: after.length };
    }
  }
  const subs = await getSubscribers(env, guildId);
  const idx = subs.indexOf(userId);
  if (subscribe) {
    if (idx >= 0) return { subscribed: true, count: subs.length };
    if (subs.length >= MAX_SUBSCRIBERS) return { subscribed: false, count: subs.length, full: true };
    subs.push(userId);
  } else {
    if (idx >= 0) subs.splice(idx, 1);
  }
  await env.STATUS_KV.put(subsKey(guildId), JSON.stringify(subs));
  return { subscribed: subscribe, count: subs.length };
}

// DMs every subscriber of the guild the given embeds. Individual failures
// (closed DMs, blocked bot) are ignored so one user can't stall the rest.
// `source` names the district the server follows ("HCPSS", "Frederick Co.").
//
// Each DM is two Discord calls, and a Worker invocation has a fixed budget of
// outbound requests shared with everything else the check did — a server with
// a few dozen subscribers could exhaust it and silently drop DMs (and the
// posts to servers after it). With the alert queue bound, the DMs are handed
// to it instead: the consumer sends them ten at a time, each batch with its
// own budget. Returns the number sent or queued.
export async function notifySubscribers(env, guildId, embeds, source = 'HCPSS') {
  const subs = await getSubscribers(env, guildId);
  const token = env.DISCORD_BOT_TOKEN;
  if (!subs.length || !token || !Array.isArray(embeds) || !embeds.length) return 0;

  const payload = {
    content: `🔔 The ${source} operating status just changed:`,
    embeds,
    allowed_mentions: { parse: [] }
  };

  // Anything the queue refused is sent directly below — and only that, so a
  // half-queued list never DMs anyone twice.
  let start = 0;
  let queued = 0;
  if (env.ALERT_QUEUE) {
    for (; start < subs.length; start += 100) {
      const chunk = subs.slice(start, start + 100).map(userId => ({ type: 'dm_notice', userId, payload, guildId }));
      const res = await enqueueAlertBatch(env, chunk);
      if (!res.queued) break;
      queued += res.count;
    }
    if (start >= subs.length) return queued;
  }

  let sent = queued;
  for (const userId of subs.slice(start)) {
    try {
      const chRes = await discordFetch('https://discord.com/api/v10/users/@me/channels', {
        method: 'POST',
        headers: {
          Authorization: `Bot ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ recipient_id: userId })
      });
      if (!chRes.ok) continue;
      const ch = await chRes.json();

      const msgRes = await discordFetch(`https://discord.com/api/v10/channels/${ch.id}/messages`, {
        method: 'POST',
        headers: {
          Authorization: `Bot ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(payload)
      });
      if (msgRes.ok) sent++;
    } catch {}
  }
  return sent;
}
