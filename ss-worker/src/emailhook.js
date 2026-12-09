// HCPSS announcement emails, pushed by the external watcher
// (gas/nws-alert-watcher.js) from the bot owner's Gmail. HCPSS sometimes
// emails families about things that never appear on the status page or the
// news feed — this forwards those into each guild's alert channel as a side
// notice. Never part of a status post; per-guild toggleable
// (toggle_email_alerts); HCPSS-primary guilds only (a guild following
// Frederick has no use for Howard's mailing list).

import { discordFetch } from './discord.js';
import { getConfig, getEffectiveConfig } from './config.js';
import { logAction } from './actionlog.js';
import { postLog } from './panel.js';
import { generateEmailSummary } from './ai.js';
import { recordEmailToD1 } from './db.js';
import { indexEmailVector } from './vectorize.js';
import { recordAnalyticsEvent } from './analytics.js';

// Dedupe window for Gmail message ids. The Apps Script only re-sends when a
// worker ack was lost, so a week of memory is plenty.
const SEEN_TTL_SECONDS = 7 * 24 * 60 * 60;

// --- A small MIME reader ---
//
// The old extractor treated every line starting with "--" as a part boundary
// (so a "-- " signature, or "--- Original message ---", ate the text after
// it), never decoded base64 or quoted-printable (so most real school emails
// posted as gibberish like "Q2xvc2Vk…" or "=E2=80=99"), and kept every part,
// posting the plain-text and HTML copies of the same email back to back. This
// follows the declared boundaries, decodes each part, and keeps one: the plain
// text if there is one, else the HTML converted to text.

function splitHeadersAndBody(raw) {
  const m = /\r?\n\r?\n/.exec(raw);
  if (!m) return { headerText: '', body: raw };
  return { headerText: raw.slice(0, m.index), body: raw.slice(m.index + m[0].length) };
}

function parseHeaders(headerText) {
  const headers = {};
  const unfolded = headerText.replace(/\r?\n[ \t]+/g, ' ');
  for (const line of unfolded.split(/\r?\n/)) {
    const i = line.indexOf(':');
    if (i <= 0) continue;
    headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
  }
  return headers;
}

function headerParam(value, name) {
  const m = new RegExp(`${name}\\s*=\\s*(?:"([^"]*)"|([^;\\s]+))`, 'i').exec(String(value || ''));
  return m ? (m[1] !== undefined ? m[1] : m[2]) : '';
}

function bytesToText(bytes, charset) {
  try {
    return new TextDecoder(charset || 'utf-8', { fatal: false }).decode(bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes);
  }
}

export function decodeQuotedPrintable(text, charset = 'utf-8') {
  const s = String(text || '').replace(/=\r?\n/g, '');
  const bytes = [];
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '=' && /^[0-9A-Fa-f]{2}$/.test(s.slice(i + 1, i + 3))) {
      bytes.push(parseInt(s.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      for (const b of new TextEncoder().encode(c)) bytes.push(b);
    }
  }
  return bytesToText(new Uint8Array(bytes), charset);
}

function decodeBase64(text, charset = 'utf-8') {
  try {
    const bin = atob(String(text || '').replace(/[^A-Za-z0-9+/=]/g, ''));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytesToText(bytes, charset);
  } catch {
    return '';
  }
}

function decodeTransfer(body, encoding, charset) {
  const enc = String(encoding || '').toLowerCase();
  if (enc === 'base64') return decodeBase64(body, charset);
  if (enc === 'quoted-printable') return decodeQuotedPrintable(body, charset);
  return body;
}

export function htmlToText(html) {
  return String(html || '')
    .replace(/<(style|script|head)[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<li[^>]*>/gi, '• ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)));
}

function tidyText(text) {
  return String(text || '')
    .replace(/\r\n?/g, '\n')
    .split('\n').map(l => l.replace(/[ \t]+/g, ' ').trimEnd()).join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// Splits a multipart body on its boundary. A part boundary is a line that is
// exactly "--<boundary>" (or "--<boundary>--" to close): anything else that
// merely starts with "--" is text.
function splitMultipart(body, boundary) {
  const lines = body.split(/\r?\n/);
  const open = `--${boundary}`;
  const close = `--${boundary}--`;
  const parts = [];
  let current = null;
  for (const line of lines) {
    const t = line.trimEnd();
    if (t === open) {
      if (current) parts.push(current.join('\n'));
      current = [];
      continue;
    }
    if (t === close) {
      if (current) parts.push(current.join('\n'));
      current = null;
      break;
    }
    if (current) current.push(line);
  }
  if (current) parts.push(current.join('\n'));
  return parts;
}

// Collects every leaf part as { type, text }. `depth` caps nesting.
function collectParts(headers, body, out, depth = 0) {
  if (depth > 5) return;
  const ctype = String(headers['content-type'] || 'text/plain').toLowerCase();
  let boundary = ctype.startsWith('multipart/') ? headerParam(headers['content-type'], 'boundary') : '';
  // Some senders omit the Content-Type header on the top part; a body that
  // opens with a "--marker" line is still multipart.
  if (!boundary) {
    const first = body.split(/\r?\n/).find(l => l.trim());
    const m = first ? /^--([^\s-][^\s]*?)\s*$/.exec(first.trim()) : null;
    if (m && !ctype.startsWith('text/html')) boundary = m[1];
  }
  if (boundary) {
    for (const part of splitMultipart(body, boundary)) {
      const { headerText, body: partBody } = splitHeadersAndBody(part.replace(/^\r?\n/, ''));
      collectParts(parseHeaders(headerText), partBody, out, depth + 1);
    }
    return;
  }
  if (/^attachment/i.test(String(headers['content-disposition'] || ''))) return;
  const charset = headerParam(headers['content-type'], 'charset') || 'utf-8';
  const text = decodeTransfer(body, headers['content-transfer-encoding'], charset);
  out.push({ type: ctype.split(';')[0].trim(), text });
}

/**
 * Extracts plain text from raw RFC 822 email content: decodes the transfer
 * encoding and keeps a single part (plain text preferred, else HTML as text).
 *
 * @param {string} raw - Raw email message text
 * @returns {string} Clean plain text body
 */
export function extractEmailBodyFromRaw(raw) {
  if (!raw || typeof raw !== 'string') return '';
  const { headerText, body } = splitHeadersAndBody(raw);
  if (!headerText) return tidyText(raw);
  const parts = [];
  collectParts(parseHeaders(headerText), body, parts);
  const plain = parts.find(p => p.type === 'text/plain' && p.text.trim());
  if (plain) return tidyText(plain.text);
  const html = parts.find(p => p.type === 'text/html' && p.text.trim());
  if (html) return tidyText(htmlToText(html.text));
  return '';
}

// A server scoped to one school gets emails that name that school, or that
// are explicitly for every school. The old test also let through anything
// containing "district" or "hcpss" — which is nearly every HCPSS email (the
// footer alone says "Howard County Public School System"), so the filter
// filtered nothing. Pure; exported for tests.
export function emailMatchesSchoolFilter(filter, subject, body) {
  const f = String(filter || '').trim().toLowerCase();
  if (!f) return true;
  const content = `${subject || ''} ${body || ''}`.toLowerCase();
  if (content.includes(f)) return true;
  return /\b(all|every) (hcpss |howard county |county )?(public )?schools\b|\bsystem-?wide\b|\ball students\b/.test(content);
}

function clamp(text, limit) {
  const s = String(text || '').trim();
  return s.length <= limit ? s : `${s.slice(0, limit - 1).trimEnd()}…`;
}

// Pure embed builder for tests. `footerText` is the guild's configured footer.
export function buildEmailEmbed({ subject, body, receivedAt, imageUrl, webLink, aiSummary }, footerText = 'School Status') {
  const ts = Number(receivedAt) > 0 ? new Date(Number(receivedAt)) : new Date();
  const embed = {
    title: clamp(`📧 ${subject}`, 256),
    description: clamp(body, 2500),
    color: 0x3498DB,
    footer: { text: `${footerText} · via HCPSS email` },
    timestamp: ts.toISOString()
  };
  if (webLink && typeof webLink === 'string' && /^https?:\/\//i.test(webLink)) {
    embed.url = webLink.trim();
  }
  if (imageUrl && typeof imageUrl === 'string' && /^https?:\/\//i.test(imageUrl)) {
    embed.image = { url: imageUrl.trim() };
  }
  if (aiSummary && typeof aiSummary === 'string' && aiSummary.trim()) {
    embed.fields = [
      {
        name: '🤖 AI Summary',
        value: clamp(aiSummary.trim(), 1024),
        inline: false
      }
    ];
  }
  return embed;
}

// Validates and posts one forwarded email to every eligible guild. Returns
// { ok, sent } or { ok: false, error } for a malformed payload. Never throws.
export async function handleEmailHook(env, payload) {
  const subject = payload && typeof payload.subject === 'string' ? payload.subject.trim() : '';
  const body = payload && typeof payload.body === 'string' ? payload.body.trim() : '';
  const id = payload && typeof payload.id === 'string' ? payload.id.trim() : '';
  if (!subject || !body || !id) {
    return { ok: false, error: 'id, subject, and body are required' };
  }

  if (!env || !env.STATUS_KV || !env.DISCORD_BOT_TOKEN) return { ok: true, sent: 0 };

  // Mark before posting so a retried delivery can't double-post.
  const seenKey = `email_hook_seen:${id}`;
  try {
    if (await env.STATUS_KV.get(seenKey)) return { ok: true, sent: 0, deduped: true };
    await env.STATUS_KV.put(seenKey, '1', { expirationTtl: SEEN_TTL_SECONDS });
  } catch {}

  let guildIds = [];
  try {
    const rawIndex = await env.STATUS_KV.get('guild_index');
    const parsed = rawIndex ? JSON.parse(rawIndex) : [];
    if (Array.isArray(parsed)) guildIds = parsed.filter(Boolean);
  } catch {}
  if (env.DISCORD_GUILD_ID && !guildIds.includes(env.DISCORD_GUILD_ID)) {
    guildIds.push(env.DISCORD_GUILD_ID);
  }

  let sent = 0;
  let aiSummary = null;
  if (env && env.AI) {
    try {
      aiSummary = await generateEmailSummary(env, { subject, body });
    } catch {}
  }

  for (const gid of guildIds) {
    try {
      const cfg = getEffectiveConfig(await getConfig(env, gid));
      if (cfg.toggle_email_alerts === false) continue;
      const targetChannelId = cfg.email_channel_id || cfg.alert_channel_id;
      if (!targetChannelId) continue;
      if (cfg.primary_district && cfg.primary_district !== 'hcpss') continue;

      // School-level filter (e.g. if guild is scoped to Centennial and email is specific to another school)
      if (cfg.school_filter && typeof cfg.school_filter === 'string' && !emailMatchesSchoolFilter(cfg.school_filter, subject, body)) {
        continue;
      }

      const useAi = cfg.toggle_ai_summary !== false;
      const embedData = {
        ...payload,
        aiSummary: useAi ? aiSummary : null
      };

      const resp = await discordFetch(`https://discord.com/api/v10/channels/${targetChannelId}/messages`, {
        method: 'POST',
        headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          embeds: [buildEmailEmbed(embedData, cfg.alert_embed_footer || 'School Status')],
          allowed_mentions: { parse: [] }
        })
      });
      if (resp.ok) {
        sent++;
        recordAnalyticsEvent(env, {
          event: 'email',
          status: 'posted',
          guildId: gid,
          detail: id
        });
        const postData = await resp.json().catch(() => null);
        const messageId = postData && postData.id;
        const jumpUrl = messageId ? `https://discord.com/channels/${gid}/${targetChannelId}/${messageId}` : '';
        logAction(`📧 HCPSS email notice ("${clamp(subject, 80)}") posted to <#${targetChannelId}>.`, { guildId: gid });

        if (env.DB) {
          try {
            await recordEmailToD1(env.DB, {
              id,
              guildId: gid,
              subject,
              body,
              channelId: targetChannelId,
              messageId: messageId || null,
              ts: Date.now(),
              url: payload.webLink || null,
              imageUrl: payload.imageUrl || null,
              aiSummary: aiSummary || null
            });
          } catch (err) {
            console.error('Failed to record email to D1:', err);
          }
        }

        if (env.VECTORIZE) {
          try {
            await indexEmailVector(env, {
              id,
              guildId: gid,
              subject,
              body,
              ts: Date.now(),
              url: payload.webLink || null
            });
          } catch (err) {
            console.error('Failed to index email in Vectorize:', err);
          }
        }

        try {
          const emailLogKey = `email_logs:${gid}`;
          let emailLogs = [];
          const rawLogs = await env.STATUS_KV.get(emailLogKey);
          if (rawLogs) {
            try { emailLogs = JSON.parse(rawLogs); } catch {}
          }
          if (!Array.isArray(emailLogs)) emailLogs = [];
          emailLogs.unshift({
            subject: clamp(subject, 100),
            channelId: targetChannelId,
            messageId: messageId || null,
            ts: Date.now(),
            url: payload.webLink || null,
            imageUrl: payload.imageUrl || null
          });
          await env.STATUS_KV.put(emailLogKey, JSON.stringify(emailLogs.slice(0, 20)));
        } catch (err) {
          console.error('Failed to save email log:', err);
        }

        if (cfg.log_channel_id) {
          const linkStr = jumpUrl ? `([Jump to Announcement](${jumpUrl}))` : `in <#${targetChannelId}>`;
          await postLog(env, cfg.log_channel_id, `📧 Email: "${clamp(subject, 40)}" posted ${linkStr}`, {}, gid).catch(() => {});
        }
      } else {
        console.error(`Email notice post failed for guild ${gid}: ${resp.status}`);
      }
    } catch (e) {
      console.error(`Email notice failed for guild ${gid}:`, e);
    }
  }
  return { ok: true, sent };
}
