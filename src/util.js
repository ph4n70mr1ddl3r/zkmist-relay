// Small shared utilities: bigint-safe JSON, logging, HTTP helpers.

/** Convert bigints (and nested values) to JSON-safe structures. */
export function jsonSafe(value) {
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(jsonSafe);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = jsonSafe(v);
    return out;
  }
  return value;
}

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
let minLevel = LEVELS.info;

export function setLogLevel(level) {
  minLevel = LEVELS[level] ?? LEVELS.info;
}

/**
 * Structured JSON logger.
 * PRIVACY: never log request bodies, proof JSON, raw IPs or headers.
 * Allowed identifiers: submission ids, nullifier (public post-claim), recipient, tx hashes.
 */
export function log(level, msg, fields = undefined) {
  if ((LEVELS[level] ?? LEVELS.info) < minLevel) return;
  const line = JSON.stringify({ ts: new Date().toISOString(), level, msg, ...(fields ? jsonSafe(fields) : {}) });
  if (level === 'error') console.error(line);
  else console.log(line);
}

/** One-line-safe error message (strip newlines/CRs from any embedded text). */
export function oneLine(s) {
  return String(s ?? '').replace(/[\r\n]+/g, ' | ').slice(0, 500);
}

/**
 * Rate-limit key from an X-Forwarded-For header (TRUST_PROXY=1 mode).
 * The LAST hop is the one appended by the reverse proxy closest to us;
 * leftmost entries are client-controlled and trivially spoofed, so they
 * must never be trusted for rate limiting. Returns null if absent/garbage
 * (caller falls back to the socket address).
 */
export function clientIpFromXff(xff) {
  if (typeof xff !== 'string' || xff.length === 0) return null;
  const hops = xff.split(',');
  const last = hops[hops.length - 1].trim();
  return last || null;
}

export function httpError(status, message, extra = undefined) {
  const err = new Error(message);
  err.status = status;
  if (extra) err.extra = extra;
  return err;
}
