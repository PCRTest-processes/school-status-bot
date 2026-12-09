/* global FormData, Blob */
import { EPHEMERAL_FLAG } from './constants.js';
import { interactionResponse, deferredInteractionResponse, getCommandOption, getInvokerId } from './discord.js';
import { chsmapBase64 } from './mapAsset.js';
import { graph } from './graphData.js';
import { findPath } from './pathfinding.js';
import UPNG from 'upng-js';

// A member's class schedule is personal data, so it is stored per server
// (`class_schedule:<guild>:<user>`, purged with the server's data and listed
// in /mydata) and expires after a school year. The old `schedule:<user>` key
// was global, never expired, and nothing could find it to delete it; it is
// moved to the new key (and removed) the first time it is read.
export const CLASS_SCHEDULE_TTL_SECONDS = 365 * 24 * 60 * 60;

export function classScheduleKey(guildId, userId) {
  return `class_schedule:${guildId || 'dm'}:${userId}`;
}

async function readSchedule(env, guildId, userId) {
  const key = classScheduleKey(guildId, userId);
  const current = await env.STATUS_KV.get(key);
  if (current) return current;
  const legacyKey = `schedule:${userId}`;
  const legacy = await env.STATUS_KV.get(legacyKey);
  if (legacy) {
    await env.STATUS_KV.put(key, legacy, { expirationTtl: CLASS_SCHEDULE_TTL_SECONDS });
    await env.STATUS_KV.delete(legacyKey).catch(() => {});
  }
  return legacy;
}

// "P1" / "p 1" → "P-1": the map names portables "P-#", and the old note told
// members to re-run setup by hand instead of the bot just reading it right.
export function normalizeRoom(room) {
  if (room === null || room === undefined) return room;
  const s = String(room).trim();
  const m = /^p\s*-?\s*(\d+)$/i.exec(s);
  return m ? `P-${m[1]}` : s;
}

export async function handleSetupClasses(body, env) {
  const userId = getInvokerId(body);
  const guildId = body.guild_id || '';
  const options = body.data?.options || [];
  const opt = name => normalizeRoom(getCommandOption(options, name));
  const p1 = opt('p1');
  const p2 = opt('p2');
  const p3 = opt('p3');
  const p4a = opt('p4a');
  const p4b = opt('p4b');
  const p5 = opt('p5');
  const p6 = opt('p6');
  const lunch_a = getCommandOption(options, 'lunch_a');
  const lunch_b = getCommandOption(options, 'lunch_b');

  const schedule = { p1, p2, p3, p4a, p4b, p5, p6, lunch_a, lunch_b };

  await env.STATUS_KV.put(classScheduleKey(guildId, userId), JSON.stringify(schedule), { expirationTtl: CLASS_SCHEDULE_TTL_SECONDS });
  await env.STATUS_KV.delete(`schedule:${userId}`).catch(() => {});

  return interactionResponse({
    content: `✅ Your schedule has been saved for this server! You can now use \`/mapmyclass [day]\` to see your route.\n\nPortable rooms can be typed as \`P1\` or \`P-1\`. Your schedule is kept for one school year and is deleted if the server removes the bot or runs \`/mydata delete\`.`,
    flags: EPHEMERAL_FLAG
  });
}

function drawLine(png, x0, y0, x1, y1) {
  const dx = Math.abs(x1 - x0);
  const dy = Math.abs(y1 - y0);
  const sx = (x0 < x1) ? 1 : -1;
  const sy = (y0 < y1) ? 1 : -1;
  let err = dx - dy;

  let currX = x0, currY = y0;
  while (true) {
    // 5x5 brush
    for (let bx = -2; bx <= 2; bx++) {
      for (let by = -2; by <= 2; by++) {
        const px = currX + bx;
        const py = currY + by;
        if (px >= 0 && px < png.width && py >= 0 && py < png.height) {
          const idx = (png.width * py + px) << 2;
          png.data[idx] = 255;   // R
          png.data[idx+1] = 0;   // G
          png.data[idx+2] = 0;   // B
          png.data[idx+3] = 255; // A
        }
      }
    }

    if (currX === x1 && currY === y1) break;
    const e2 = 2 * err;
    if (e2 > -dy) { err -= dy; currX += sx; }
    if (e2 < dx) { err += dx; currY += sy; }
  }
}

// The map's cafeteria is "903 Cafeteria"; looking for a room named exactly
// "903" or "Cafeteria" never matched, so lunch was never on the route.
export function cafeteriaRoomName(roomMapping) {
  const keys = Object.keys(roomMapping || {});
  return keys.find(k => /cafeteria/i.test(k)) || keys.find(k => /^903\b/.test(k)) || null;
}

export async function handleMapMyClass(body, env, ctx = null) {
  const userId = getInvokerId(body);
  const options = body.data?.options || [];
  const day = getCommandOption(options, 'day');

  const scheduleRaw = await readSchedule(env, body.guild_id || '', userId);
  if (!scheduleRaw) {
    return interactionResponse({
      content: `❌ I don't have your schedule yet. Please run \`/setupclasses\` first!`,
      flags: EPHEMERAL_FLAG
    });
  }

  // Do this async to not block the interaction response
  const generateRoute = (async () => {
    try {
      const schedule = JSON.parse(scheduleRaw);

      let sequence = [];
      let lunchPeriod = 'Unknown';
      if (day === 'A') {
        lunchPeriod = schedule.lunch_a || schedule.lunch || 'Unknown';
        sequence = [schedule.p1, schedule.p2, `Lunch (${lunchPeriod})`, schedule.p3, schedule.p4a];
      } else {
        lunchPeriod = schedule.lunch_b || schedule.lunch || 'Unknown';
        sequence = [schedule.p4b, schedule.p5, `Lunch (${lunchPeriod})`, schedule.p6];
      }

      // Find coordinates for the rooms
      const pts = [];
      for (let r of sequence) {
        if (!r) continue;
        r = normalizeRoom(r);
        if (r.toLowerCase().includes('lunch')) {
          const cafeteria = cafeteriaRoomName(graph.roomMapping);
          if (cafeteria) pts.push(cafeteria);
          continue;
        }
        const rmMatch = r.replace(/[^0-9A-Za-z-]/g, '').toUpperCase();
        let matchName = null;
        for (const k of Object.keys(graph.roomMapping)) {
            if (k.replace(/[^0-9A-Za-z-]/g, '').toUpperCase() === rmMatch) {
                matchName = k;
                break;
            }
        }
        if (matchName) {
            pts.push(matchName);
        } else if (graph.roomMapping[rmMatch]) {
            pts.push(rmMatch);
        }
      }

      const routeStr = sequence.filter(Boolean).join(' ➔ ');

      const rawMap = Uint8Array.from(atob(chsmapBase64), c => c.charCodeAt(0));
      const img = UPNG.decode(rawMap.buffer);
      const rgba = UPNG.toRGBA8(img)[0];
      const imageObj = {
        width: img.width,
        height: img.height,
        data: new Uint8Array(rgba)
      };

      if (pts.length > 1) {
        // Transform coordinates from chsmap.github.io graph to the chsmap.png image
        const transformX = x => x * 0.89005 + 11.225;
        const transformY = y => y * 0.88835 - 12.277;

        for (let i = 0; i < pts.length - 1; i++) {
          const path = findPath(graph, pts[i], pts[i+1]);
          if (path && path.length > 1) {
            for (let j = 0; j < path.length - 1; j++) {
              drawLine(imageObj, 
                Math.round(transformX(path[j].x)), Math.round(transformY(path[j].y)), 
                Math.round(transformX(path[j+1].x)), Math.round(transformY(path[j+1].y))
              );
            }
          } else {
            const startId = graph.roomMapping[pts[i]];
            const endId = graph.roomMapping[pts[i+1]];
            if (startId && endId) {
              drawLine(imageObj, 
                Math.round(transformX(graph.nodes[startId].x)), Math.round(transformY(graph.nodes[startId].y)), 
                Math.round(transformX(graph.nodes[endId].x)), Math.round(transformY(graph.nodes[endId].y))
              );
            }
          }
        }
      }

      const encoded = UPNG.encode([imageObj.data.buffer], imageObj.width, imageObj.height, 0);
      const pngBuffer = new Uint8Array(encoded);

      // Construct multipart payload to send the file via Discord webhook
      const applicationId = env.DISCORD_APPLICATION_ID;
      const interactionToken = body.token;
      
      const payload = {
        embeds: [{
          title: `${day} Day Route`,
          description: `**Your Route:**\n${routeStr}\n\n*Note: Map lines are drawn straight between known room locations.*`,
          color: 0x3498db,
          image: { url: 'attachment://route.png' }
        }],
        attachments: [{
          id: 0,
          description: "Map with drawn route",
          filename: "route.png"
        }]
      };

      const formData = new FormData();
      formData.append('payload_json', JSON.stringify(payload));
      formData.append('files[0]', new Blob([pngBuffer], { type: 'image/png' }), 'route.png');

      await fetch(`https://discord.com/api/v10/webhooks/${applicationId}/${interactionToken}/messages/@original`, {
        method: 'PATCH',
        body: formData
      });
    } catch (e) {
      const applicationId = env.DISCORD_APPLICATION_ID;
      const interactionToken = body.token;
      await fetch(`https://discord.com/api/v10/webhooks/${applicationId}/${interactionToken}/messages/@original`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          content: `❌ Error generating map: ${e.message}`
        })
      });
    }
  })();

  if (ctx && typeof ctx.waitUntil === 'function') {
    ctx.waitUntil(generateRoute);
  }

  return deferredInteractionResponse();
}
