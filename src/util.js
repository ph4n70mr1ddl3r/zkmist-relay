// Small shared utilities: bigint-safe JSON, logging, HTTP helpers.

import { BlockList, isIP } from 'node:net';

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

export const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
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

/**
 * RPC URLs commonly embed secrets (path API keys, query tokens, userinfo), and
 * viem puts the full URL in its error messages. Keep only the origin.
 */
function redactUrls(s) {
  return s.replace(/\b(?:https?|wss?):\/\/[^\s"'<>]+/gi, (raw) => {
    try {
      const u = new URL(raw);
      const bare = u.pathname === '/' && !u.search && !u.hash && !u.username && !u.password;
      return bare ? raw : `${u.protocol}//${u.host}/<redacted>`;
    } catch {
      return '<redacted url>';
    }
  });
}

/**
 * One-line-safe error message (strip newlines/CRs from any embedded text).
 * Also strips JSON-RPC request bodies that viem embeds in HTTP errors
 * ("Request body: {…}"): those can carry claim calldata — proof bytes,
 * nullifier, recipient — which must never reach logs, especially for claims
 * that never broadcast (e.g. RPC-outage fatals). URLs are reduced to their
 * origin (see redactUrls). The useful parts of the error (host, Details,
 * Version) survive.
 */
export function oneLine(s) {
  return redactUrls(String(s ?? ''))
    .replace(
      /Request body:[\s\S]*?(?=(?:\n|^)\s*(?:Details:|Version:|URL:|Request body:)|$)/g,
      'Request body: <stripped>',
    )
    .replace(/[\r\n]+/g, ' | ')
    .slice(0, 500);
}

/**
 * Rate-limit key from an X-Forwarded-For header (TRUST_PROXY=1 mode).
 * The LAST hop is the one appended by the reverse proxy closest to us;
 * leftmost entries are client-controlled and trivially spoofed, so they
 * must never be trusted for rate limiting. The chosen hop must ALSO parse
 * as a literal IP address: a misconfigured proxy that forwards the client's
 * header untouched would otherwise let the client mint unlimited fresh keys
 * (or inject garbage keys) by rotating the tail. Returns null when absent,
 * garbage, or not an IP (caller falls back to the socket address).
 */
export function clientIpFromXff(xff) {
  if (typeof xff !== 'string' || xff.length === 0) return null;
  const hops = xff.split(',');
  const last = hops[hops.length - 1].trim();
  if (!last || isIP(last) === 0) return null;
  return last;
}

/**
 * Rate-limit key for an IP. An IPv6 customer controls at least a whole /64, so
 * the key is that prefix — per-address keys could be rotated endlessly. IPv4
 * (also in IPv4-mapped form) is used as is.
 */
export function rateLimitKey(ip) {
  if (isIP(ip) !== 6) return ip;
  let host;
  try {
    host = new URL(`http://[${ip.split('%')[0]}]`).hostname.slice(1, -1); // canonical form
  } catch {
    return ip;
  }
  const [head, tail] = host.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = [...left, ...Array(8 - left.length - right.length).fill('0'), ...right].map((g) => parseInt(g, 16));
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    return [groups[6] >> 8, groups[6] & 255, groups[7] >> 8, groups[7] & 255].join('.');
  }
  return groups.slice(0, 4).map((g) => g.toString(16)).join(':') + '::/64';
}

/**
 * True if the direct socket peer looks like a local/reverse-proxy address
 * (loopback, RFC1918 private, IPv6 ULA/link-local, or IPv6-mapped forms of
 * those). Used to gate X-Forwarded-For trust: XFF is honored only when the
 * request actually arrives FROM the proxy, so a client with direct access
 * cannot forge its own XFF header to rotate rate-limit keys.
 * `trusted` (see parseProxyList) adds proxies at other addresses.
 */
export function isProxyPeer(remoteAddress, trusted = null) {
  if (typeof remoteAddress !== 'string' || remoteAddress.length === 0) return false;
  let host = remoteAddress.trim().toLowerCase();
  if (host.startsWith('::ffff:')) host = host.slice('::ffff:'.length); // IPv6-mapped IPv4
  if (trusted && isIP(host) && trusted.check(host, `ipv${isIP(host)}`)) return true;
  if (host === '::1') return true; // IPv6 loopback
  if (/^127\.\d+\.\d+\.\d+$/.test(host)) return true; // IPv4 loopback
  if (/^10\.\d+\.\d+\.\d+$/.test(host)) return true; // RFC1918 10/8
  if (/^192\.168\.\d+\.\d+$/.test(host)) return true; // RFC1918 192.168/16
  {
    const m = host.match(/^172\.(\d+)\.\d+\.\d+$/);
    if (m) {
      const second = Number(m[1]);
      if (second >= 16 && second <= 31) return true; // RFC1918 172.16/12
    }
  }
  if (host.startsWith('fc') || host.startsWith('fd')) return true; // IPv6 ULA fc00::/7
  if (/^fe[89ab]/.test(host)) return true; // IPv6 link-local fe80::/10
  return false;
}

/** Comma-separated IPs and CIDR ranges → BlockList; null if empty. Throws on anything else. */
export function parseProxyList(raw) {
  const entries = (raw ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (entries.length === 0) return null;
  const list = new BlockList();
  for (const entry of entries) {
    const [ip, prefix, ...rest] = entry.split('/');
    const version = isIP(ip);
    const bits = prefix === undefined ? (version === 6 ? 128 : 32) : /^\d{1,3}$/.test(prefix) ? Number(prefix) : NaN;
    // A /0 would let every client choose its own rate-limit key.
    if (!version || rest.length > 0 || !(bits >= 1 && bits <= (version === 6 ? 128 : 32))) {
      throw new Error(`"${entry.slice(0, 60)}" is not an IP address or CIDR range`);
    }
    list.addSubnet(ip, bits, `ipv${version}`);
  }
  return list;
}

/** An error whose status, message and extra fields are meant for the client. */
export function httpError(status, message, extra = undefined) {
  const err = new Error(message);
  err.status = status;
  err.expose = true;
  if (extra) err.extra = extra;
  return err;
}

/**
 * Response for a failed request. Only httpError() messages go to clients. Having
 * a status is not enough: viem's HTTP errors have one too, and their message
 * contains the RPC URL with its key.
 */
export function errorResponse(e) {
  if (e?.expose !== true) return { status: 500, payload: { error: 'internal error' } };
  return { status: e.status, payload: { error: e.message, ...(e.extra ?? {}) } };
}
