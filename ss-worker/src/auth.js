// Shared-secret checks for the Worker's non-Discord HTTP endpoints.

import { MANUAL_TRIGGER_HEADER } from './constants.js';

// Length-independent, constant-time string comparison, so a wrong token can't
// be guessed one character at a time from response timing.
export function timingSafeEqualStr(a, b) {
  const x = String(a || '');
  const y = String(b || '');
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    diff |= (x.charCodeAt(i) || 0) ^ (y.charCodeAt(i) || 0);
  }
  return diff === 0;
}

// The token a caller sent: `Authorization: Bearer <t>` (or `Bot <t>`), else
// the manual-trigger header.
export function getRequestToken(request) {
  const auth = request.headers.get('authorization') || '';
  const m = /^(?:bearer|bot)\s+(.+)$/i.exec(auth.trim());
  if (m) return m[1].trim();
  const headerToken = request.headers.get(MANUAL_TRIGGER_HEADER);
  return headerToken ? headerToken.trim() : '';
}

// True when `provided` matches the configured secret. An unset secret never
// matches, so a missing secret can't open the endpoint.
export function tokenMatches(provided, secret) {
  if (!secret || !provided) return false;
  return timingSafeEqualStr(provided, secret);
}

// The music/greeter bot (ss-greeter) reads guild config and writes log lines
// through /api/config, /api/temp_dj and /api/log. Those used to be open to the
// whole internet. The greeter now sends GREETER_API_SECRET when that is set,
// or the bot token it already has: the same bot account runs both halves, so
// the token is a secret both sides already share.
export function isGreeterAuthorized(request, env) {
  const provided = getRequestToken(request);
  if (!provided || !env) return false;
  return tokenMatches(provided, env.GREETER_API_SECRET) ||
    tokenMatches(provided, env.DISCORD_BOT_TOKEN);
}
