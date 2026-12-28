// Which messages the bot still has to take out of the status channel.
//
// A status post replaces the one before it. The id of every status message is
// kept (`status_msg:<guild>:<message>` = channel) until Discord says it's gone,
// so a delete that fails, or two checks posting at the same moment, no longer
// leave a message nothing remembers: the next status post takes it down.

import { discordFetch } from './discord.js';

// A message Discord keeps refusing to delete isn't tried forever.
const TRACK_TTL_S = 14 * 24 * 60 * 60;

const trackPrefix = (guildId) => `status_msg:${guildId}:`;

// Already gone (404) counts as done. Never throws.
async function deleteMessage(env, channelId, messageId) {
  try {
    const resp = await discordFetch(`https://discord.com/api/v10/channels/${channelId}/messages/${messageId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}` }
    });
    if (resp.ok || resp.status === 404) return true;
    console.error(`Old message delete failed (${channelId}/${messageId}): ${resp.status}`);
  } catch (e) {
    console.error('Old message delete threw:', e);
  }
  return false;
}

// Remember a message for the next status post to delete.
export async function trackOldMessage(env, guildId, channelId, messageId) {
  if (!guildId || !channelId || !messageId) return;
  try {
    await env.STATUS_KV.put(trackPrefix(guildId) + messageId, String(channelId), { expirationTtl: TRACK_TTL_S });
  } catch (e) {
    console.error('Tracking a message failed:', e);
  }
}

// Discord ids grow with time. A check that posted after this one is newer, and
// its message is the one that stays.
function isOlder(id, than) {
  if (!/^\d+$/.test(id) || !/^\d+$/.test(than)) return id !== than;
  return BigInt(id) < BigInt(than);
}

// The storm watchdog kept its own record in the old KV namespace until it was
// moved to the same storage as everything else, so its last post was never
// deleted. Takes that message down and forgets the record. Once there is none,
// this isolate doesn't look again.
const oldRecordChecked = new Set();

export async function clearOldStorageStatus(env, guildId, keepId = null) {
  const old = env && env.STATUS_KV && env.STATUS_KV._fallback;
  if (!old || typeof old.get !== 'function' || !guildId || oldRecordChecked.has(guildId)) return false;
  try {
    const [messageId, channelId] = await Promise.all([
      old.get(`last_message_id:${guildId}`),
      old.get(`last_channel_id:${guildId}`)
    ]);
    if (messageId && channelId) {
      const current = keepId || await env.STATUS_KV.get(`last_message_id:${guildId}`);
      // Nothing newer on record: this still is the status message.
      if (!current || current === messageId) return false;
      if (!(await deleteMessage(env, channelId, messageId))) return false;
      await old.delete(`last_message_id:${guildId}`);
      await old.delete(`last_channel_id:${guildId}`);
    }
    oldRecordChecked.add(guildId);
    return !!messageId;
  } catch (e) {
    console.error('Old status record cleanup failed:', e);
    return false;
  }
}

// Called once a new status message is up: it becomes the tracked one, and every
// older one goes.
export async function replaceStatusMessage(env, guildId, channelId, messageId) {
  const kv = env.STATUS_KV;
  const own = String(messageId);
  const previousId = await kv.get(`last_message_id:${guildId}`);
  const previousChannelId = await kv.get(`last_channel_id:${guildId}`);

  await trackOldMessage(env, guildId, channelId, own);
  await kv.put(`last_message_id:${guildId}`, own);
  await kv.put(`last_channel_id:${guildId}`, channelId);

  const old = new Map();   // message id -> channel id
  try {
    const listed = await kv.list({ prefix: trackPrefix(guildId) });
    for (const { name } of listed.keys) {
      const id = name.slice(trackPrefix(guildId).length);
      if (isOlder(id, own)) old.set(id, await kv.get(name) || channelId);
    }
  } catch (e) {
    console.error('Listing old status messages failed:', e);
  }
  const tracked = new Set(old.keys());
  if (previousId && isOlder(previousId, own)) old.set(previousId, previousChannelId || channelId);

  for (const [id, chan] of old) {
    if (await deleteMessage(env, chan, id)) {
      if (tracked.has(id)) await kv.delete(trackPrefix(guildId) + id).catch(() => {});
    } else if (!tracked.has(id)) {
      await trackOldMessage(env, guildId, chan, id);
    }
  }
  await clearOldStorageStatus(env, guildId, own);
}
