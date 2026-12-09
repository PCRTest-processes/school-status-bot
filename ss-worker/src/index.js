// Worker entry point: HTTP routing (health check, signed Discord interactions,
// manual trigger) and the cron-driven scheduled check.

import { jsonResponse, verifyDiscordRequest, dmOwner } from './discord.js';
import { getRequestToken, tokenMatches, isGreeterAuthorized } from './auth.js';
import { getConfig } from './config.js';
import { handleInteraction } from './interactions.js';
import { doCheckAndPost } from './check.js';
import { maybeSendMorningDigests } from './digest.js';
import { maybeSendHeadsUp } from './headsup.js';
import { maybeSendBusAlerts } from './busalerts.js';
import { checkNewMembersAndDM, checkLegacyJoinLogs } from './greeter.js';
import { maybeCleanupDepartedGuilds } from './cleanup.js';
import { maybeSendYearRecap } from './recap.js';
import { maybeRefreshStormEmbeds } from './stormrefresh.js';
import { maybeUpdateDecisionWatch, maybeCleanupDecisionWatch } from './decisionwatch.js';
import { maybeSendAqiAlerts } from './aqi.js';
import { maybeSendWeatherAlertNotices, maybeCleanupExpiredAlertNotices } from './weatheralerts.js';
import { clearWeatherAlertCache } from './weather.js';
import { clearDistrictCache } from './districts.js';
import { clearNewsSignalCache } from './crosscheck.js';
import { clearSnowfallCache } from './snowfall.js';
import { clearAqiCaches } from './aqi.js';
import { CONTEXT_HOOK_COOLDOWN_SECONDS, contextHookCooldownKey } from './hookmode.js';
import { handlePushData } from './pushdata.js';
import { logAction, logDetail, logActionError } from './actionlog.js';
import { maybeTrackOutlookAccuracy } from './outlookaccuracy.js';
import { maybeWatchServerMembership } from './serverwatch.js';
import { maybeSweepSourceHealth } from './sourcehealth.js';
import { TERMS_MD, PRIVACY_MD, legalPageResponse } from './legal.js';
import { statusPageResponse } from './statuspage.js';
import { LOGS_PATH, logsPageResponse } from './workerlogs.js';
import { recordWatcherError } from './watcherhealth.js';
import { isHeartbeatMinute } from './timeutil.js';
import { maybeRunKvBackup, runKvBackup } from './backup.js';
import { handleEmailHook } from './emailhook.js';
import { initEnv } from './db.js';
import { processAlertQueueBatch } from './queue.js';
import { SCREENSHOT_CACHE_KEY, captureStatusPageScreenshot } from './screenshot.js';
import { recordAnalyticsEvent } from './analytics.js';

function validateManualTrigger(request, env) {
  if (!env.MANUAL_TRIGGER_TOKEN) {
    return new Response('Manual trigger disabled: MANUAL_TRIGGER_TOKEN is not configured.', { status: 403 });
  }

  if (!tokenMatches(getRequestToken(request), env.MANUAL_TRIGGER_TOKEN)) {
    return new Response('Forbidden', { status: 403 });
  }

  return null;
}

// The public status page is unauthenticated, so a failure there must not turn
// every visit into an owner DM. One DM per hour per failure streak.
const STATUS_PAGE_DM_KEY = 'statuspage_error_dm';
const STATUS_PAGE_DM_TTL_SECONDS = 3600;
let statusPageDmAt = 0;

async function dmOwnerAboutStatusPage(env, e) {
  const now = Date.now();
  if (now - statusPageDmAt < STATUS_PAGE_DM_TTL_SECONDS * 1000) return;
  statusPageDmAt = now;
  try {
    if (env.STATUS_KV) {
      if (await env.STATUS_KV.get(STATUS_PAGE_DM_KEY)) return;
      await env.STATUS_KV.put(STATUS_PAGE_DM_KEY, '1', { expirationTtl: STATUS_PAGE_DM_TTL_SECONDS });
    }
  } catch {}
  await dmOwner(env, `🚨 **Status page error:** ${e && e.message ? e.message : e}`);
}

// Discord rejects an embed whose title passes 256 or description passes 4,096
// characters, which used to lose the whole forwarded post.
function clampStr(text, limit) {
  const s = String(text || '');
  return s.length <= limit ? s : `${s.slice(0, limit - 1).trimEnd()}…`;
}

function httpUrlOrNull(value) {
  if (typeof value !== 'string') return null;
  try {
    const u = new URL(value.trim());
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : null;
  } catch {
    return null;
  }
}

// Cloudflare Email Routing hands the Worker anything sent to the routed
// address, so a sender check is the only thing standing between a stranger's
// email and a post in every server. Default: HCPSS's own domains; add more
// (e.g. the owner's forwarding address) in EMAIL_ALLOWED_SENDERS as a comma
// list of addresses or @domains.
const DEFAULT_EMAIL_DOMAINS = ['hcpss.org', 'schoolmessenger.com'];

export function isAllowedEmailSender(from, env = {}, authResults = '') {
  const addr = String(from || '').trim().toLowerCase();
  const at = addr.lastIndexOf('@');
  if (at < 1) return false;
  // A sender that failed DMARC is a forged From address.
  if (/\bdmarc=fail\b/i.test(String(authResults || ''))) return false;
  const domain = addr.slice(at + 1);
  const extra = String(env.EMAIL_ALLOWED_SENDERS || '')
    .split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
  const domains = [...DEFAULT_EMAIL_DOMAINS, ...extra.filter(x => x.startsWith('@')).map(x => x.slice(1))];
  if (extra.includes(addr)) return true;
  return domains.some(d => domain === d || domain.endsWith(`.${d}`));
}

export default {
  async fetch(request, env, ctx) {
    initEnv(env);
    const url = new URL(request.url);

    if (request.method === 'GET') {
      if (url.pathname === '/') {
        // Public read-only status page (the 60s scrape cache bounds load).
        try {
          return await statusPageResponse(env);
        } catch (e) {
          console.error('Status page failed:', e);
          await dmOwnerAboutStatusPage(env, e);
          return new Response('Status page unavailable.', { status: 500 });
        }
      }
      if (url.pathname === '/terms') {
        return legalPageResponse('Terms and Conditions', TERMS_MD);
      }
      if (url.pathname === '/privacy') {
        return legalPageResponse('Privacy Policy', PRIVACY_MD);
      }
      if (url.pathname === '/api/status' || url.pathname === '/status.json') {
        try {
          const { getStatusCards, determineStatusKey, statusDateInfo, alertCardOf } = await import('./scraper.js');
          const { formatYmdNY } = await import('./timeutil.js');
          const { getABDay, formatABDayLine, getClosureDates } = await import('./abday.js');
          const { getDistrictMeta, getDistrictStatuses, DISTRICT_STATUS_LABELS } = await import('./districts.js');

          const district = (url.searchParams.get('district') || 'hcpss').toLowerCase();
          const now = new Date();
          // Eastern calendar date: the UTC date rolls over at 7-8 PM ET, which
          // reported tomorrow's date and A/B day every evening.
          const todayYmd = formatYmdNY(now);

          if (district !== 'hcpss') {
            const meta = getDistrictMeta(district);
            if (!meta) {
              return new Response(JSON.stringify({ ok: false, error: `Unknown district: ${district}` }), {
                status: 404,
                headers: { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' }
              });
            }
            const distStatuses = await getDistrictStatuses(env);
            const dist = distStatuses.find(d => d.id === district);
            const statusKey = dist?.status || 'none';
            const statusText = dist?.detail || DISTRICT_STATUS_LABELS[dist?.status] || 'No announcement';

            const payload = {
              ok: true,
              district,
              districtName: meta?.name || district.toUpperCase(),
              status: statusKey,
              statusText,
              date: todayYmd,
              abDay: null,
              abDayLine: 'A/B days apply to HCPSS only',
              timestamp: now.toISOString(),
              source: meta?.url || 'https://status.hcpss.org'
            };

            return new Response(JSON.stringify(payload, null, 2), {
              status: 200,
              headers: {
                'Content-Type': 'application/json; charset=utf-8',
                'Access-Control-Allow-Origin': '*',
                'Cache-Control': 'public, max-age=60'
              }
            });
          }

          let cards = [];
          try {
            const res = await getStatusCards(env);
            cards = Array.isArray(res) ? res : (Array.isArray(res?.cards) ? res.cards : []);
          } catch {}

          // Scraped cards are { date, title, body } — they carry no statusKey or
          // status field, so reading those always reported Normal Operations,
          // even on a closure day. Classify them the same way the posts do.
          const activeCard = alertCardOf(cards);
          // Snow days freeze the rotation, so the API must read the same
          // closure days the Discord post does or the two disagree.
          const abDay = getABDay(todayYmd, await getClosureDates(env));
          const cardDate = activeCard && activeCard.date ? statusDateInfo(activeCard.date, now) : null;

          const payload = {
            ok: true,
            district: 'hcpss',
            districtName: 'Howard County Public Schools (HCPSS)',
            status: determineStatusKey(cards),
            statusText: (activeCard && activeCard.title) || 'Normal Operations',
            date: cardDate ? cardDate.ymd : todayYmd,
            dateText: (activeCard && activeCard.date) || '',
            abDay: abDay || null,
            abDayLine: formatABDayLine(abDay) || 'No A/B day scheduled today',
            timestamp: now.toISOString(),
            source: 'https://status.hcpss.org'
          };

          return new Response(JSON.stringify(payload, null, 2), {
            status: 200,
            headers: {
              'Content-Type': 'application/json; charset=utf-8',
              'Access-Control-Allow-Origin': '*',
              'Cache-Control': 'public, max-age=60'
            }
          });
        } catch (e) {
          console.error('/api/status error:', e);
          return new Response(JSON.stringify({ ok: false, error: e.message }), {
            status: 500,
            headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }
          });
        }
      }
      if (url.pathname === '/screenshot.png') {
        try {
          if (env && env.BACKUPS_BUCKET) {
            const obj = await env.BACKUPS_BUCKET.get(SCREENSHOT_CACHE_KEY);
            if (obj) {
              const ab = await obj.arrayBuffer();
              recordAnalyticsEvent(env, { event: 'screenshot', status: 'web_r2', detail: '/screenshot.png' });
              return new Response(ab, {
                status: 200,
                headers: {
                  'Content-Type': 'image/png',
                  'Cache-Control': 'public, max-age=300',
                  'X-Screenshot-Cache': 'r2'
                }
              });
            }
          }
          if (env && env.BROWSER) {
            const shot = await captureStatusPageScreenshot(env);
            recordAnalyticsEvent(env, {
              event: 'screenshot',
              status: shot.cached ? 'web_mem' : 'web_fresh',
              detail: '/screenshot.png'
            });
            return new Response(shot.buffer, {
              status: 200,
              headers: {
                'Content-Type': 'image/png',
                'Cache-Control': 'public, max-age=300',
                'X-Screenshot-Cache': shot.cached ? 'memory' : 'fresh'
              }
            });
          }
          return new Response('No screenshot cached yet.', { status: 404 });
        } catch (e) {
          console.error('/screenshot.png failed:', e);
          return new Response('Screenshot unavailable.', { status: 500 });
        }
      }
      if (url.pathname === LOGS_PATH) {
        // System Logs, read live from Cloudflare's log store. Access is the
        // signed link the control panel mints; no KV is touched either way.
        try {
          return await logsPageResponse(env, url);
        } catch (e) {
          console.error('Logs page failed:', e);
          return new Response('Log page unavailable.', { status: 500 });
        }
      }
      if (url.pathname === '/health') {
        // Operational snapshot on top of the liveness check: how many servers
        // are being served and whether the scraper is currently struggling.
        let guilds = null;
        let scraperFailureStreak = null;
        let lastStatusChangeAt = null;
        let lastCronTickAt = null;
        if (env.STATUS_KV) {
          try {
            const rawIndex = await env.STATUS_KV.get('guild_index');
            if (rawIndex) {
              const parsed = JSON.parse(rawIndex);
              if (Array.isArray(parsed)) guilds = parsed.filter(Boolean).length;
            }
            scraperFailureStreak = Number(await env.STATUS_KV.get('scraper_failures_count') || 0);
            const rawHistory = await env.STATUS_KV.get('status_history');
            if (rawHistory) {
              const hist = JSON.parse(rawHistory);
              if (Array.isArray(hist) && hist[0] && hist[0].timestamp) {
                lastStatusChangeAt = new Date(hist[0].timestamp).toISOString();
              }
            }
            const rawTick = Number(await env.STATUS_KV.get('last_cron_tick') || 0);
            if (rawTick > 0) lastCronTickAt = new Date(rawTick).toISOString();
          } catch {}
        }
        return jsonResponse({
          ok: true,
          worker: 'ss-worker',
          gitSha: env.GIT_SHA || null,
          timestamp: new Date().toISOString(),
          manualTriggerConfigured: !!env.MANUAL_TRIGGER_TOKEN,
          r2BackupsConfigured: !!env.BACKUPS_BUCKET,
          guilds,
          scraperFailureStreak,
          lastStatusChangeAt,
          lastCronTickAt
        });
      }
      
      if (url.pathname === '/api/config') {
        // Only the greeter bot may read a server's settings.
        if (!isGreeterAuthorized(request, env)) return new Response('Forbidden', { status: 403 });
        const guildId = url.searchParams.get('guild_id');
        if (!guildId || !env.STATUS_KV) return new Response('Bad Request', { status: 400 });
        try {
          const rawJoinLogs = await env.STATUS_KV.get(`joinlogs_config:${guildId}`);
          const joinlogs = rawJoinLogs ? JSON.parse(rawJoinLogs) : null;
          // The greeter reads a few top-level config fields (music channel/VC and
          // the keyword auto-reply channel) to decide what to do in Discord, so
          // return the stored guild config alongside the join-logs settings.
          const config = await getConfig(env, guildId);
          return jsonResponse({
            ...(config && typeof config === 'object' ? config : {}),
            joinlogs
          });
        } catch (err) {
          return new Response('Error fetching config', { status: 500 });
        }
      }

      if (url.pathname === '/api/temp_dj') {
        if (!isGreeterAuthorized(request, env)) return new Response('Forbidden', { status: 403 });
        const guildId = url.searchParams.get('guild_id');
        const userId = url.searchParams.get('user_id');
        if (!guildId || !userId || !env.STATUS_KV) return new Response('Bad Request', { status: 400 });
        try {
          const isTemp = await env.STATUS_KV.get(`temp_dj_${guildId}_${userId}`);
          return jsonResponse({ is_temp_dj: !!isTemp });
        } catch (err) {
          return new Response('Error fetching temp_dj', { status: 500 });
        }
      }

      if (url.pathname === '/api/backup/latest') {
        const manualTriggerError = validateManualTrigger(request, env);
        if (manualTriggerError) return manualTriggerError;
        if (!env.BACKUPS_BUCKET) return new Response('R2 BACKUPS_BUCKET not configured', { status: 503 });
        const obj = await env.BACKUPS_BUCKET.get('kv_backup_latest.json');
        if (!obj) return new Response('No backup found', { status: 404 });
        return new Response(obj.body, {
          headers: {
            'Content-Type': 'application/json',
            'Content-Disposition': 'attachment; filename="kv_backup_latest.json"'
          }
        });
      }

      return new Response('SS Worker: POST signed Discord interactions here, or POST with a manual trigger token to publish a check.', { status: 200 });
    }

    if (request.method !== 'POST') {
      return new Response('Method not allowed', { status: 405 });
    }

    // Push hooks for the external poller (gas/nws-alert-watcher.js): it
    // watches the NWS alert feeds and the HCPSS status page on Google's free
    // timed triggers and calls here only when something changes. Same
    // bearer-token shape as the manual trigger, separate shared secret.
    if (url.pathname === '/nws-hook' || url.pathname === '/status-hook' || url.pathname === '/refresh-hook' || url.pathname === '/context-hook' || url.pathname === '/push-data' || url.pathname === '/email-hook') {
      if (!env.NWS_HOOK_SECRET) {
        return new Response('Push hooks disabled: NWS_HOOK_SECRET is not configured.', { status: 403 });
      }
      if (!tokenMatches(getRequestToken(request), env.NWS_HOOK_SECRET)) {
        return new Response('Forbidden', { status: 403 });
      }
    }

    // The watcher fetched the external feeds itself and is handing over the
    // bodies of the ones that changed. The Worker parses them with its own
    // parsers and writes the results straight into the cache keys the readers
    // use: one KV write per changed source, no delete, and no outbound fetch.
    // This supersedes /context-hook (kept below for the older watcher build,
    // which stays deployed until the new script is pasted into Apps Script).

    // The music bot (ss-greeter) reports its actions here. This used to sit
    // inside the GET branch behind a `method === 'POST'` check, so it could
    // never match and every music-bot log line was dropped with a 403.
    if (url.pathname === '/api/log') {
      // Anyone could write fake lines into any server's System Logs here.
      if (!isGreeterAuthorized(request, env)) return new Response('Forbidden', { status: 403 });
      try {
        const body = await request.json();
        if (body && body.guild_id && body.message) {
          logAction(`🎵 [Music Bot] ${String(body.message).slice(0, 500)}`, { guildId: String(body.guild_id) });
        }
        return jsonResponse({ success: true });
      } catch (err) {
        return new Response('Error logging', { status: 500 });
      }
    }

    if (url.pathname === '/social-hook') {
      const guildId = url.searchParams.get('guild_id');
      const token = url.searchParams.get('token');
      if (!guildId || !token) {
        return new Response('Missing parameters', { status: 400 });
      }

      // Verify the token
      if (!/^\d{5,25}$/.test(guildId) || !/^[0-9a-f]{32}$/.test(token)) {
        return new Response('Invalid or revoked webhook token', { status: 401 });
      }
      const channelId = await env.STATUS_KV.get(`social_hook:${guildId}:${token}`);
      if (!channelId) {
        return new Response('Invalid or revoked webhook token', { status: 401 });
      }

      let payload;
      try {
        payload = await request.json();
      } catch {
        return new Response('Invalid JSON payload', { status: 400 });
      }

      // Build list of posts to send.
      // Supports two formats:
      //   1. Apify "run finished" webhook: { resource: { defaultDatasetId } }
      //   2. Direct: { text, author, url, image }
      let posts = [];

      if (payload.resource && payload.resource.defaultDatasetId) {
        // Apify webhook — fetch actual scraped posts from the dataset
        const datasetId = payload.resource.defaultDatasetId;
        try {
          const dataResp = await fetch(`https://api.apify.com/v2/datasets/${encodeURIComponent(String(datasetId))}/items?clean=true&limit=5`);
          if (dataResp.ok) {
            const items = await dataResp.json();
            for (const item of Array.isArray(items) ? items : []) {
              // Facebook Posts Scraper returns video/reel data with these fields:
              // - thumbnail / image.uri / preferred_thumbnail.image.uri -> the image
              // - canonical_uri_with_fallback / url / permalink_url -> the link
              // - caption slug is embedded in the canonical URL path

              // Get the image
              const postImage =
                item.thumbnail ||
                (item.image && item.image.uri) ||
                (item.preferred_thumbnail && item.preferred_thumbnail.image && item.preferred_thumbnail.image.uri) ||
                null;

              // Get the link
              const postLink =
                item.canonical_uri_with_fallback ||
                item.permalink_url ||
                item.url ||
                null;

              // Extract caption from the canonical URL slug (e.g. /videos/i-scream-you-scream-.../)
              let postText = item.text || item.postText || item.message || item.description || '';
              if (!postText && postLink) {
                const slugMatch = postLink.match(/\/(?:videos|posts|reel)\/([^/]+)\//);
                if (slugMatch && slugMatch[1] && !/^\d+$/.test(slugMatch[1])) {
                  postText = slugMatch[1].replace(/-/g, ' ');
                  // Capitalize first letter
                  postText = postText.charAt(0).toUpperCase() + postText.slice(1);
                }
              }

              const postAuthor = item.pageName || item.authorName || item.username || 'HCPSS';
              const isVideo = item.__typename === 'Video' || !!item.videoDeliveryLegacyFields;

              if (postText || postImage) {
                posts.push({ text: postText, author: postAuthor, postUrl: postLink, image: postImage, isVideo });
              }
            }
          }
        } catch (e) {
          return new Response('Failed to fetch Apify dataset: ' + e.message, { status: 500 });
        }
      } else {
        // Direct format
        const { text, author, url: postUrl, image } = payload;
        if (text || image) posts.push({ text, author, postUrl, image });
      }

      if (posts.length === 0) {
        return jsonResponse({ success: true, posted: 0 });
      }

      // Post each item to Discord
      let posted = 0;
      for (const { text, author, postUrl, image, isVideo } of posts) {
        const typeLabel = isVideo ? '🎬 New Video from' : '📢 New Post from';
        const embed = {
          title: clampStr(author ? `${typeLabel} ${author}` : '📢 New Social Media Post', 256),
          description: clampStr(text, 4096),
          url: httpUrlOrNull(postUrl),
          color: 0x4267B2, // Facebook blue
          timestamp: new Date().toISOString(),
          footer: { text: isVideo ? 'Facebook Video' : 'Facebook Post' }
        };
        const imageUrl = httpUrlOrNull(image);
        if (imageUrl) embed.image = { url: imageUrl };
        const postResp = await fetch(`https://discord.com/api/v10/channels/${channelId}/messages`, {
          method: 'POST',
          headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ embeds: [embed], allowed_mentions: { parse: [] } })
        });
        if (postResp.ok) posted++;
      }

      // logAction is synchronous and takes (message, { guildId }); it was
      // called as (env, guildId, message), which logged "[object Object]" and
      // handed waitUntil a non-promise.
      logAction(`📢 Forwarded ${posted} social post(s) to <#${channelId}>`, { guildId });

      return jsonResponse({ success: true, posted });
    }

    if (url.pathname === '/push-data') {
      let payload = null;
      try { payload = await request.json(); } catch {}
      const result = await handlePushData(env, payload || {});
      if (result.written && result.written.length) {
        // Console only — see logDetail. A stored feed is not news, and at one
        // push every few minutes it drowned the log channel.
        logDetail(`Watcher pushed fresh data: ${result.written.join(', ')}.`);
      }
      if (result.skipped && result.skipped.length) {
        logActionError(`Watcher push skipped (unparseable or unwritable): ${result.skipped.join(', ')}.`);
      }
      // A zone's alert set moved, so run the issuance scan now. This is not
      // optional: shouldScanThisMinute drops the cron scan to once an hour
      // (minute :06) whenever NWS_HOOK_SECRET is set, on the assumption that
      // the push path forces a scan the moment alerts change. /nws-hook did
      // that; when the collector moved to /push-data the forced scan was left
      // behind, so a freshly pushed warning sat in KV unannounced for up to 59
      // minutes — visible in the embed the moment anyone pressed Check now,
      // which is exactly how the gap showed up. Quiet hours and the per-guild
      // seen map still apply inside, so forcing it can't double-post.
      const weatherChanged = (result.written || []).some(n => n.startsWith('weather:'));
      // A changed feed can change what a posted storm embed should say; this
      // pass is power-threat-gated and edit-throttled, so it is nearly free on
      // a quiet day. When weather changes, it bypasses the gate and dedupe so
      // the status embed updates immediately to show the new alert.
      ctx.waitUntil((async () => {
        const now = new Date();
        if (weatherChanged) {
          try {
            await maybeSendWeatherAlertNotices(env, now, { force: true });
          } catch (e) {
            console.error('Push-data weather notice scan failed', e);
          }
        }
        try {
          await maybeRefreshStormEmbeds(env, now, {
            force: true,
            bypassGate: weatherChanged,
            bypassDedupe: weatherChanged
          });
        } catch (e) {
          console.error('Push-data storm refresh failed', e);
        }
      })());
      return jsonResponse(result, result.ok ? 200 : 400);
    }

    if (url.pathname === '/refresh-hook') {
      ctx.waitUntil(maybeRefreshStormEmbeds(env, new Date(), {
        force: true,
        refreshContextCaches: true
      }).catch(e => {
        console.error('Refresh hook failed', e);
      }));
      return jsonResponse({ ok: true });
    }

    // A context source with no dedicated hook changed (district feeds, HCPSS
    // news RSS, snowfall forecast, AQI): drop its cache so the next reader
    // fetches live instead of waiting out the hook-armed TTL. A per-source
    // cooldown caps the KV churn a noisy fingerprint could cause. Posted
    // storm embeds also refresh so their context lines update — that pass is
    // power-threat-gated and edit-throttled, so a quiet-day ping costs
    // almost nothing.
    if (url.pathname === '/context-hook') {
      let source = '';
      try {
        const body = await request.json();
        if (body && typeof body.source === 'string') source = body.source.trim().toLowerCase();
      } catch {}
      const clearers = {
        districts: clearDistrictCache,
        news: clearNewsSignalCache,
        snowfall: clearSnowfallCache,
        aqi: clearAqiCaches
      };
      if (!clearers[source]) {
        return jsonResponse({ ok: false, error: 'source must be one of: ' + Object.keys(clearers).join(', ') }, 400);
      }
      if (env.STATUS_KV) {
        const cooldownKey = contextHookCooldownKey(source);
        if (await env.STATUS_KV.get(cooldownKey)) {
          return jsonResponse({ ok: true, source, throttled: true });
        }
        await env.STATUS_KV.put(cooldownKey, '1', { expirationTtl: CONTEXT_HOOK_COOLDOWN_SECONDS }).catch(() => {});
      }
      await clearers[source](env);
      ctx.waitUntil(maybeRefreshStormEmbeds(env, new Date(), {
        force: true
      }).catch(e => {
        console.error('Context hook storm refresh failed', e);
      }));
      return jsonResponse({ ok: true, source });
    }

    // The status page changed: run a change-only check pass now. Posts land
    // only in guilds whose source status actually changed (the parsed status
    // is re-verified, so cosmetic page edits stay silent), while the
    // panel-scheduled posts keep firing at their times regardless.
    if (url.pathname === '/status-hook') {
      ctx.waitUntil(doCheckAndPost(env, { source: 'hook' }).catch(e => {
        console.error('Status hook check failed', e);
      }));
      return jsonResponse({ ok: true });
    }

    if (url.pathname === '/nws-hook') {
      let zone = '';
      try {
        const body = await request.json();
        if (body && typeof body.zone === 'string') zone = body.zone.trim().toUpperCase();
      } catch {}
      if (!/^[A-Z]{3}\d{3}$/.test(zone)) {
        return jsonResponse({ ok: false, error: 'zone must be a NWS zone code like MDC027' }, 400);
      }
      await clearWeatherAlertCache(env, zone);
      // The forced pass refetches the zone live (its cache was just dropped);
      // quiet hours and per-guild dedupe still apply inside. A changed alert
      // set also refreshes any posted storm embeds so their weather lines
      // stay current (no-op unless a power-threat warning is active, or bypassed
      // because weather just changed).
      ctx.waitUntil((async () => {
        await maybeSendWeatherAlertNotices(env, new Date(), { force: true }).catch(e => {
          console.error('NWS hook scan failed', e);
        });
        await maybeRefreshStormEmbeds(env, new Date(), {
          force: true,
          bypassGate: true,
          bypassDedupe: true
        }).catch(e => {
          console.error('NWS hook storm refresh failed', e);
        });
      })());
      return jsonResponse({ ok: true, zone });
    }

    if (url.pathname === '/email-hook') {
      let payload;
      try {
        payload = await request.json();
      } catch {
        return jsonResponse({ ok: false, error: 'Invalid JSON payload' }, 400);
      }
      const result = await handleEmailHook(env, payload);
      return jsonResponse(result, result.ok ? 200 : 400);
    }

    const sig = request.headers.get('x-signature-ed25519');
    const ts = request.headers.get('x-signature-timestamp');
    if (sig && ts) {
      const ok = await verifyDiscordRequest(request.clone(), sig, ts, env.DISCORD_PUBLIC_KEY);
      if (!ok) return new Response('Invalid request signature', { status: 401 });

      const body = await request.json();
      // Slash commands and panel clicks record themselves through postLog,
      // which re-renders the control panel and writes the ACT| line. Nothing
      // extra is owed here — Discord's 3-second deadline is not something a
      // log post is allowed to eat into.
      return await handleInteraction(body, env, ctx);
    }

    const manualTriggerError = validateManualTrigger(request, env);
    if (manualTriggerError) return manualTriggerError;

    if (url.pathname === '/api/backup') {
      try {
        const result = await runKvBackup(env);
        return jsonResponse(result);
      } catch (err) {
        console.error('Manual backup failed:', err);
        return jsonResponse({ ok: false, error: err.message }, 500);
      }
    }

    try {
      const result = await doCheckAndPost(env, { source: 'manual' });
      if (!result.isError) {
        return new Response(`Success: ${result.message}`, { status: 200 });
      }
      return new Response('Scraper check failed: ' + result.error, { status: 500 });
    } catch (err) {
      await dmOwner(env, `🚨 **Manual trigger error:** ${err && err.message ? err.message : err}`);
      return new Response('Error: ' + err.message, { status: 500 });
    }
  },

  async scheduled(event, env, ctx) {
    initEnv(env);
    ctx.waitUntil((async () => {
      // Heartbeat for the external uptime monitor: proves the cron itself is
      // firing (a dead cron is otherwise invisible). Clock-gated to one write
      // per half hour — see isHeartbeatMinute for why the interval and the
      // monitor's MAX_CRON_AGE_MINUTES have to move together.
      try {
        if (env.STATUS_KV && isHeartbeatMinute(new Date())) {
          await env.STATUS_KV.put('last_cron_tick', String(Date.now()));
        }
      } catch (e) {
        console.error('Heartbeat write failed', e);
      }

      // Every watcher decides for itself whether this minute matters, and each
      // is isolated so one failure never blocks the rest. A watcher that did
      // nothing logs nothing — a quiet tick produces no lines at all, and only
      // a failure or a real action shows up in the log store.
      const watchers = [
        ['check', () => doCheckAndPost(env, { source: 'scheduled' })],
        ['digest', () => maybeSendMorningDigests(env)],
        ['headsup', () => maybeSendHeadsUp(env)],
        ['busalerts', () => maybeSendBusAlerts(env)],
        ['greeter', () => checkNewMembersAndDM(env)],
        ['legacyjoinlogs', () => checkLegacyJoinLogs(env)],
        ['stormrefresh', () => maybeRefreshStormEmbeds(env)],
        ['decisionwatch', () => maybeUpdateDecisionWatch(env)],
        ['decisionwatch-cleanup', () => maybeCleanupDecisionWatch(env)],
        ['outlookaccuracy', () => maybeTrackOutlookAccuracy(env)],
        ['aqi', () => maybeSendAqiAlerts(env)],
        ['weatheralerts', () => maybeSendWeatherAlertNotices(env)],
        ['weatheralerts-cleanup', () => maybeCleanupExpiredAlertNotices(env)],
        ['recap', () => maybeSendYearRecap(env)],
        ['cleanup', () => maybeCleanupDepartedGuilds(env)],
        ['serverwatch', () => maybeWatchServerMembership(env)],
        ['sourcehealth', () => maybeSweepSourceHealth(env)],
        ['backup', () => maybeRunKvBackup(env)]
      ];

      for (const [name, run] of watchers) {
        try {
          await run();
        } catch (e) {
          console.error(`${name} run failed`, e);
          logActionError(`Watcher "${name}" threw: ${e && e.message ? e.message : e}`);
          // Code errors go to the owner via DM, not to a server's control panel
          // channel — at most once an hour per watcher (the same throttle as the
          // error counter), or a watcher that keeps throwing DMs every minute.
          const recorded = await recordWatcherError(env, name, e);
          if (recorded) await dmOwner(
            env,
            `🚨 **Watcher code error — \`${name}\` threw:**\n\`\`\`\n${(e && e.message) || String(e)}\n\`\`\``
          );
        }
      }
    })());
  },

  async queue(batch, env, ctx) {
    initEnv(env);
    await processAlertQueueBatch(batch, env, ctx);
  },

  async email(message, env, ctx) {
    initEnv(env);
    try {
      const subject = (message.headers && message.headers.get('subject')) || 'HCPSS School Notice';
      const from = message.from || '';
      const authResults = (message.headers && message.headers.get('authentication-results')) || '';
      if (!isAllowedEmailSender(from, env, authResults)) {
        logActionError(`Inbound email from a sender not on the allow list was ignored.`);
        if (typeof message.setReject === 'function') {
          try { message.setReject('Sender not allowed'); } catch {}
        }
        return;
      }
      const messageId = (message.headers && message.headers.get('message-id')) || `cf_email_${Date.now()}`;

      let bodyText = '';
      if (message.raw) {
        try {
          const rawText = await new Response(message.raw).text();
          const { extractEmailBodyFromRaw } = await import('./emailhook.js');
          bodyText = extractEmailBodyFromRaw(rawText);
        } catch (readErr) {
          console.warn('Failed to read raw email stream:', readErr);
        }
      }

      if (!bodyText) {
        // Never publish the sender's address: the subject is the notice.
        bodyText = `School notification received.\nSubject: ${subject}`;
      }

      const payload = {
        id: messageId,
        subject,
        body: bodyText,
        receivedAt: Date.now(),
        from
      };

      const result = await handleEmailHook(env, payload);
      logAction(`Inbound email processed via Cloudflare Email Routing: "${subject.slice(0, 60)}" (sent: ${result?.sent || 0})`);
    } catch (err) {
      console.error('Inbound Email worker failed:', err);
      logActionError(`Inbound email handler threw: ${err && err.message ? err.message : err}`);
    }
  }
};

export { StormWatchdogWorkflow } from './stormworkflow.js';
