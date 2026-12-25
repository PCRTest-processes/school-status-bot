import { delay, formatStatusDate, formatYmdNY } from './timeutil.js';

export const HCPSS_URL = 'https://status.hcpss.org';

const LAST_GOOD_SCRAPE_KEY = 'last_good_scrape';
// Don't serve cached status older than this — a day-old status is worse than an
// honest error embed.
const STALE_MAX_MS = 24 * 60 * 60 * 1000;

export async function fetchHtml(url, { retries = 1, retryDelayMs = 800 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const r = await fetch(url);
      if (!r.ok) throw new Error('Fetch failed ' + r.status);
      return await r.text();
    } catch (e) {
      lastErr = e;
      if (attempt < retries) await delay(retryDelayMs);
    }
  }
  throw lastErr;
}

// Results younger than this are served from KV without re-scraping. Public
// /status lets any member trigger a check, so this makes command spam free
// and keeps request volume to the HCPSS site bounded regardless of usage.
const FRESH_CACHE_MS = 60 * 1000;

// A successful scrape whose cards match the KV copy skips the KV rewrite
// unless the copy is older than this — writes are the scarce KV resource
// (1,000/day free vs 100,000 reads), and on a quiet day every scrape used to
// spend one rewriting an identical status. The hourly rewrite keeps the
// stale-fallback timestamp honest and the 24h fallback window reachable.
const REWRITE_MAX_AGE_MS = 60 * 60 * 1000;

// Per-isolate memory of the last successful scrape. When a KV rewrite was
// skipped the KV `at` goes stale, so this is what keeps the 60s anti-spam
// window working for repeat traffic landing on the same isolate. Only
// honored when its cards agree with the KV copy (a mismatch means another
// isolate saw the page change).
let memCache = null;

// Test hook: clears the per-isolate scrape memory.
export function resetScrapeMemCache() {
  memCache = null;
}

// Fetches and parses the live status page. On success the parsed cards are
// cached in KV; on failure the last good scrape (if recent enough) is returned
// with stale=true so callers can post a "last known status" instead of an error.
// bypassFreshCache skips the 60s cache read (the /status-hook push path must
// see the post-change page even if a scheduled check cached it seconds ago)
// while keeping the last-good scrape intact as the stale fallback.
export async function getStatusCards(env, { bypassFreshCache = false } = {}) {
  let priorRaw;
  if (!bypassFreshCache && env && env.STATUS_KV) {
    try {
      priorRaw = await env.STATUS_KV.get(LAST_GOOD_SCRAPE_KEY);
      if (priorRaw) {
        const parsed = JSON.parse(priorRaw);
        if (parsed && Array.isArray(parsed.cards)) {
          if (Date.now() - parsed.at <= FRESH_CACHE_MS) {
            return { cards: parsed.cards, error: null, stale: false, staleAt: 0 };
          }
          if (memCache && Date.now() - memCache.at <= FRESH_CACHE_MS &&
              memCache.cardsJson === JSON.stringify(parsed.cards)) {
            return { cards: memCache.cards, error: null, stale: false, staleAt: 0 };
          }
        }
      }
    } catch {}
  }

  try {
    const html = await fetchHtml(HCPSS_URL);
    const cards = extractCards(html);
    const cardsJson = JSON.stringify(cards);
    if (env && env.STATUS_KV) {
      try {
        if (priorRaw === undefined) {
          priorRaw = await env.STATUS_KV.get(LAST_GOOD_SCRAPE_KEY);
        }
        let shouldWrite = true;
        if (priorRaw) {
          const prior = JSON.parse(priorRaw);
          if (prior && JSON.stringify(prior.cards) === cardsJson &&
              Date.now() - prior.at < REWRITE_MAX_AGE_MS) {
            shouldWrite = false;
          }
        }
        if (shouldWrite) {
          await env.STATUS_KV.put(LAST_GOOD_SCRAPE_KEY, JSON.stringify({ at: Date.now(), cards }));
        }
      } catch {}
    }
    memCache = { at: Date.now(), cardsJson, cards };
    return { cards, error: null, stale: false, staleAt: 0 };
  } catch (err) {
    if (env && env.STATUS_KV) {
      try {
        const raw = await env.STATUS_KV.get(LAST_GOOD_SCRAPE_KEY);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed && Array.isArray(parsed.cards) && Date.now() - parsed.at <= STALE_MAX_MS) {
            return { cards: parsed.cards, error: err, stale: true, staleAt: parsed.at };
          }
        }
      } catch {}
    }
    return { cards: null, error: err, stale: false, staleAt: 0 };
  }
}

export function extractCards(html) {
  const cards = [];
  const stripTags = s => (s || '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();

  // Try parsing the new status.hcpss.org format first
  const statusBlockMatch = html.match(/<section[^>]+id=["']status-block["'][^>]*>(.*?)<\/section>/is);
  if (statusBlockMatch) {
    const blockContent = statusBlockMatch[1];
    const divParts = blockContent.split(/<div[^>]*>/is);
    for (const part of divParts) {
      if (part.includes('status-date')) {
        const dateMatch = part.match(/<span[^>]*class=["']status-date["'][^>]*>(.*?)<\/span>/is);

        const hMatch = part.match(/<(h1|h2|h3)[^>]*>(.*?)<\/\1>/is);
        let titleText = '';
        if (hMatch) {
          const hContent = hMatch[2];
          const spans = hContent.match(/<span[^>]*>(.*?)<\/span>/gis);
          if (spans) {
            for (const span of spans) {
              if (!span.includes('status-date')) {
                titleText = stripTags(span);
                break;
              }
            }
          }
          if (!titleText) {
            const dateVal = dateMatch ? stripTags(dateMatch[1]) : '';
            titleText = stripTags(hContent).replace(dateVal, '').trim();
          }
        }

        const dateText = dateMatch ? stripTags(dateMatch[1]) : '';

        const pMatches = part.match(/<p[^>]*>(.*?)<\/p>/gis) || [];
        const bodyParts = [];
        for (const p of pMatches) {
          const pClean = stripTags(p);
          if (pClean.toLowerCase().includes('view hcpss calendar')) {
            continue;
          }
          // Drop separator-only paragraphs (a lone "-" HCPSS leaves at the end
          // of the card). They are page furniture, not status copy, and used
          // to show up as a stray dash under the status text in Discord.
          if (isNoiseParagraph(pClean)) {
            continue;
          }
          bodyParts.push(pClean);
        }
        const bodyText = bodyParts.join('\n\n');

        if (titleText || bodyText) {
          cards.push({ date: dateText, title: titleText, body: bodyText });
        }
      }
    }
  }

  // Fallback to legacy views-row format
  if (cards.length === 0) {
    const parts = html.split(/<div[^>]+class=["']views-row["'][^>]*>/i).slice(1);
    for (const p of parts) {
      const dateMatch = p.match(/<div[^>]*class=["']views-field-changed["'][^>]*>(.*?)<\/div>/is);
      const titleMatch = p.match(/<(?:h1|h2|h3)[^>]*>(.*?)<\/(?:h1|h2|h3)>/is);
      const bodyMatch = p.match(/<div[^>]*class=["']alert-content["'][^>]*>(.*?)<\/div>/is) || p.match(/<p[^>]*>(.*?)<\/p>/is);
      const dateText = stripTags(dateMatch && dateMatch[1]);
      const titleText = stripTags(titleMatch && titleMatch[1]);
      const bodyText = stripTags(bodyMatch && bodyMatch[1]);
      if (titleText || bodyText) {
        cards.push({ date: dateText, title: titleText, body: bodyText });
      }
    }
  }

  return cards;
}

// HCPSS's status card sometimes ends with a stray separator paragraph — a
// lone "-" (or "–"/"—") sitting on its own line, right after the "View HCPSS
// Calendar" link. It carries no information, but the scraper used to copy it
// verbatim into the card body, so the Discord embed showed a random dash
// under the status text.
//
// A paragraph made up of nothing but separator characters is noise, not
// status copy. Exported for tests.
const SEPARATOR_ONLY_RE = /^[-–—_=•·*]+$/;

// True when a paragraph is empty or contains only separator punctuation.
export function isNoiseParagraph(text) {
  const s = String(text || '').trim();
  if (!s) return true;
  return SEPARATOR_ONLY_RE.test(s);
}

// Strips noise paragraphs out of an already-assembled body. The scraper
// filters them at parse time, but the cached `last_good_scrape` cards in KV
// were written before this fix and still carry the dash — this cleans them
// up on the way into the embed.
export function cleanBody(body) {
  const s = String(body || '');
  if (!s.trim()) return '';
  const parts = s.split(/\n{2,}/).map(p => p.trim()).filter(p => p && !isNoiseParagraph(p));
  return parts.join('\n\n');
}

export function assembleDescription(cards) {
  if (!cards.length) {
    return '## **Normal Operations**\n\nStaff and students report in accordance with the HCPSS calendar.';
  }
  return cards.map(c => {
    let md = '';
    if (c.title) md += `## **${c.title}**\n\n`;
    const body = cleanBody(c.body);
    if (body) md += `${body}\n`;
    return md;
  }).join('\n___\n\n');
}

// The card that carries the status: the first one that isn't Normal
// Operations, else the first card. Shared by every reader so the headline a
// surface shows always matches the status it was classified as.
export function alertCardOf(cards) {
  const list = Array.isArray(cards) ? cards : [];
  return list.find(c => c && c.title && !/normal operations/i.test(c.title)) || list[0] || null;
}

// Classifies one piece of text. `strict` is for card bodies: a body is prose
// ("buses may be delayed", "if conditions worsen, schools closed…"), so only
// unambiguous status phrases count there. Titles are short and say the
// status outright, so single words count — but always as whole words: a bare
// substring test read "related" as late, "nearly" as early and "enclosed" as
// closed.
function classifyText(text, strict) {
  const t = String(text || '').toLowerCase();
  if (!t) return null;
  if (/\bschools? and offices? (are |will be )?closed\b/.test(t) ||
    /\bschools? (are |will be )?closed\b[^.]{0,20}\band offices? (are |will be )?(also )?closed\b/.test(t)) return 'schools_and_offices_closed';
  if (/\bschools? (are |will be |remain |will remain )?closed\b/.test(t)) return 'schools_closed';
  const late = /\b(open|opening|start|starting|begin|beginning)s?\b[^.]{0,40}\b(late|delayed)\b/.test(t) ||
    /\b(\d+|one|two|three|90|ninety)[- ](hours?|minutes?)\s+late\b/.test(t) ||
    /\b(delayed opening|late opening)\b/.test(t);
  if (late) return 'schools_open_2_hours_late';
  // ("Early Closing" is an early dismissal, not a closure: it has to be caught
  // before the loose /closing/ fallback below reads it as one.)
  const early = /\b(close|closing|dismiss|dismissing|dismissal)s?\b[^.]{0,40}\bearly\b/.test(t) ||
    /\b(\d+|one|two|three|ninety)[- ](hours?|minutes?)\s+early\b/.test(t) ||
    /\bearly (dismissal|closing|closure|release)\b/.test(t);
  if (early) return 'schools_close_3_hours_early';
  // "Schools Open on Time" is HCPSS's all-clear after a storm watch: normal
  // operations, not an unknown alert (a red post that pinged everyone).
  // Closed, late and early were all ruled out above, so an "offices open on
  // time" inside a closure or delay notice never gets here.
  if (/\b(open|opens|opening|operating)\b[^.]{0,30}\bon time\b/.test(t)) return 'normal_operations';
  if (strict) return null;
  if (/\bclosed\b|\bclosing\b|\bclosure\b/.test(t)) return 'schools_closed';
  if (/\blate\b|\bdelay(ed|s)?\b/.test(t)) return 'schools_open_2_hours_late';
  if (/\bearly\b/.test(t)) return 'schools_close_3_hours_early';
  return null;
}

export function determineStatusKey(cards) {
  if (!cards || cards.length === 0) {
    return 'normal_operations';
  }

  const isNormal = cards.every(c => !c.title || /normal operations/i.test(c.title));
  if (isNormal) {
    return 'normal_operations';
  }

  const alertCard = cards.find(c => c.title && !/normal operations/i.test(c.title));
  if (!alertCard) return 'normal_operations';

  // The title decides; the body is only consulted when the title says nothing
  // about the status (e.g. "Inclement Weather Update"). A delay card whose body
  // mentions what happens "if schools closed later" is still a delay.
  return classifyText(alertCard.title, false) ||
    classifyText(alertCard.body, true) ||
    'unknown_alert';
}

// Titles the bot knows how to classify. Anything else is either a new HCPSS
// status wording or page drift — callers hold the post and alert staff
// instead of publishing a status the classifier can't read.
const KNOWN_TITLE_PATTERNS = [
  /normal operations/i,
  /schools closed/i,
  /schools and offices closed/i,
  /2 hours late/i,
  /two hours late/i,
  /3 hours early/i,
  /three hours early/i,
  /early dismissal/i,
  /\blate\b/i,
  /\bearly\b/i,
  /\bon time\b/i,
  /\bopen/i,
  /cancel/i,
  /dismiss/i,
  /postpone/i,
  /delay/i,
  /clos/i,
  /virtual/i,
  /remote/i,
  /alert/i,
  /notice/i,
  /emergency/i,
  /weather/i,
  /snow/i,
  /hurricane/i,
  /tornado/i
];

// Validates a fresh scrape before it becomes the status of record.
// Returns { ok: true } or { ok: false, reason }. Pure; exported for tests.
export function validateScrape(cards, priorCards) {
  const list = Array.isArray(cards) ? cards : [];
  if (!list.length) return { ok: true, empty: true };
  for (const c of list) {
    const title = String((c && c.title) || '');
    if (!title) continue; // body-only cards carry no status signal
    if (!KNOWN_TITLE_PATTERNS.some(re => re.test(title))) {
      return { ok: false, reason: `unrecognized status title: ${title.slice(0, 80)}` };
    }
  }
  // A format break usually changes the card count too — flag a sudden jump
  // so staff look at the page, but don't block on count alone.
  if (Array.isArray(priorCards) && priorCards.length && Math.abs(list.length - priorCards.length) > 2) {
    return { ok: false, reason: `card count jumped ${priorCards.length} -> ${list.length}` };
  }
  return { ok: true };
}

const MONTH_NAMES = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

// Resolves the status date from the site's date text (e.g. "July 14, 2026") as a plain
// calendar day, without any timezone conversion that could shift it to the previous day.
export function statusDateInfo(dateText, fallbackDate) {
  const cleaned = dateText
    ? String(dateText).replace(/,\s*\d{1,2}:\d{2}\s*[AP]M\s*[A-Z]{2,4}$/i, '').trim()
    : '';

  if (cleaned) {
    const m = cleaned.match(/([A-Za-z]+)\.?\s+(\d{1,2}),?\s+(\d{4})/);
    if (m) {
      const monthIdx = MONTH_NAMES.indexOf(m[1].toLowerCase().slice(0, 3));
      if (monthIdx >= 0) {
        const day = parseInt(m[2], 10);
        const year = parseInt(m[3], 10);
        const utcDate = new Date(Date.UTC(year, monthIdx, day));
        return {
          display: new Intl.DateTimeFormat('en-US', {
            timeZone: 'UTC',
            month: 'short',
            day: 'numeric',
            year: 'numeric'
          }).format(utcDate),
          ymd: `${year}-${String(monthIdx + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`
        };
      }
    }
    return { display: cleaned, ymd: formatYmdNY(fallbackDate) };
  }

  return { display: formatStatusDate(fallbackDate), ymd: formatYmdNY(fallbackDate) };
}
