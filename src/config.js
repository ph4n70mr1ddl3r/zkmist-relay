// Configuration from environment (optionally a local .env file, loaded natively).

import { parseEther, parseGwei } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { LEVELS, log, oneLine, parseProxyList } from './util.js';

/**
 * Load .env if present (native since Node 20.12/21.7 — real env vars win).
 * Older 20.x builds lack process.loadEnvFile; warn instead of silently
 * ignoring the file (a silently-unread .env looks like broken config).
 */
export function loadEnvFile() {
  if (typeof process.loadEnvFile !== 'function') {
    log('warn', 'this Node version lacks process.loadEnvFile (< 20.12) — .env files are ignored; export env vars directly or upgrade Node');
    return;
  }
  try {
    process.loadEnvFile();
  } catch (e) {
    if (e?.code === 'ENOENT') return; // no .env file — fine, rely on real env vars
    // The file EXISTS but could not be applied (unreadable, not a regular
    // file, …). A silently-unread .env looks like broken config — warn.
    log('warn', '.env exists but could NOT be loaded — its settings are IGNORED; fix the file or export env vars directly', {
      error: oneLine(e?.message ?? String(e)),
    });
  }
}

/**
 * RPC URLs commonly embed secrets: path API keys (e.g. Infura v3 project IDs),
 * query-string keys (provider tokens) or userinfo. Only the origin is safe to
 * log — the full URL is never emitted.
 */
export function redactUrl(url) {
  try {
    return new URL(url).origin;
  } catch {
    return '<unparseable rpc url>';
  }
}

function intEnv(env, name, def, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  const raw = env[name];
  if (raw === undefined || raw === '') return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`Invalid ${name}=${raw} (expected integer in [${min}, ${max}])`);
  }
  return n;
}

/**
 * Strict boolean env var. An unrecognized value is fatal: DRY_RUN=true being
 * silently read as "off" would broadcast real transactions.
 */
function boolEnv(env, name, def) {
  const raw = (env[name] ?? '').trim().toLowerCase();
  if (raw === '') return def;
  if (['1', 'true', 'yes', 'on'].includes(raw)) return true;
  if (['0', 'false', 'no', 'off'].includes(raw)) return false;
  throw new Error(`Invalid ${name}=${env[name]} (expected 1 or 0)`);
}

/** ETH-denominated env var → exact wei bigint (avoids float rounding). */
function ethEnv(env, name, def, { min = 0n } = {}) {
  const raw = env[name];
  const v = raw === undefined || raw === '' ? def : raw;
  let wei;
  try {
    wei = parseEther(String(v));
  } catch {
    throw new Error(`Invalid ${name}=${v} (expected an ETH amount, e.g. ${def})`);
  }
  if (wei < min) {
    throw new Error(`Invalid ${name}=${v} (must be >= ${min} wei)`);
  }
  return wei;
}

/** Fee cap in gwei → wei. */
function gweiEnv(env, name, def) {
  const raw = env[name] || def;
  let wei = 0n;
  try {
    wei = parseGwei(String(raw).trim());
  } catch { /* reported below */ }
  if (wei <= 0n) throw new Error(`Invalid ${name}=${raw} (expected a gwei amount above 0, e.g. ${def})`);
  return wei;
}

/** RPC endpoint. A typo must fail here: at startup it would look like an outage and be retried forever. */
function rpcUrlEnv(env) {
  const raw = env.BASE_RPC_URL?.trim() || 'https://mainnet.base.org';
  let protocol = null;
  try {
    ({ protocol } = new URL(raw));
  } catch { /* reported below */ }
  // The value is not echoed: it may contain an API key.
  if (protocol !== 'http:' && protocol !== 'https:') throw new Error('Invalid BASE_RPC_URL (expected an http:// or https:// URL)');
  return raw;
}

function logLevelEnv(env) {
  const level = env.LOG_LEVEL?.trim().toLowerCase() || 'info';
  if (!Object.hasOwn(LEVELS, level)) {
    throw new Error(`Invalid LOG_LEVEL=${env.LOG_LEVEL} (expected ${Object.keys(LEVELS).join(', ')})`);
  }
  return level;
}

function trustedProxiesEnv(env) {
  try {
    return parseProxyList(env.TRUSTED_PROXIES);
  } catch (e) {
    throw new Error(`Invalid TRUSTED_PROXIES: ${e.message}`);
  }
}

export function loadConfig(env = process.env) {
  const dryRun = boolEnv(env, 'DRY_RUN', false);

  let account = null;
  let relayAddress = null;
  const key = (env.RELAY_PRIVATE_KEY ?? '').trim().replace(/^0x/i, '');
  if (key && !/^0{64}$/.test(key)) {
    // Checked here: viem cuts off the first two characters unseen, so a wrong key
    // could open another wallet. The value is never echoed, and neither is viem's
    // error, which can contain it.
    if (!/^[0-9a-f]{64}$/i.test(key)) {
      throw new Error('RELAY_PRIVATE_KEY is not a valid private key (expected 64 hex digits, with or without 0x in front)');
    }
    try {
      account = privateKeyToAccount(`0x${key}`);
      relayAddress = account.address;
    } catch {
      throw new Error('RELAY_PRIVATE_KEY is not a valid secp256k1 private key (out of range)');
    }
  } else if (!dryRun) {
    throw new Error(
      'RELAY_PRIVATE_KEY is required unless DRY_RUN=1 (keyless validate+simulate mode). ' +
        'Generate a FRESH Base wallet for the relay: `cast wallet new`, then fund it with Base ETH.'
    );
  }

  let donationScanFrom = null;
  if (env.DONATION_SCAN_FROM?.trim()) { // blank = unset; BigInt(' ') would be block 0
    try {
      donationScanFrom = BigInt(String(env.DONATION_SCAN_FROM).trim());
    } catch {
      throw new Error(`Invalid DONATION_SCAN_FROM=${env.DONATION_SCAN_FROM} (expected an integer block number)`);
    }
    if (donationScanFrom < 0n) {
      throw new Error(`Invalid DONATION_SCAN_FROM=${env.DONATION_SCAN_FROM} (must be >= 0)`);
    }
  }

  const config = {
    dryRun,
    account, // viem LocalAccount or null
    relayAddress, // checksummed donation/gas address or null
    rpcUrl: rpcUrlEnv(env),
    host: env.HOST || '127.0.0.1',
    port: intEnv(env, 'PORT', 8080, { min: 1, max: 65535 }),
    minRelayBalanceWei: ethEnv(env, 'MIN_RELAY_BALANCE_ETH', '0.001'),
    maxFeePerGasWei: gweiEnv(env, 'MAX_FEE_GWEI', '0.5'),
    maxQueue: intEnv(env, 'MAX_QUEUE', 64, { min: 1, max: 10_000 }),
    rateWindowMs: intEnv(env, 'RATE_WINDOW_MIN', 60, { min: 1, max: 60 * 24 * 30 }) * 60_000,
    rateMax: intEnv(env, 'RATE_MAX', 5, { min: 1, max: 10_000 }),
    trustProxy: boolEnv(env, 'TRUST_PROXY', false),
    trustedProxies: trustedProxiesEnv(env), // BlockList or null
    donationConfirmations: intEnv(env, 'DONATION_CONFIRMATIONS', 8, { min: 1, max: 1000 }),
    donationScanFrom,
    minDonationWei: ethEnv(env, 'MIN_DONATION_ETH', '0.00001'),
    dataDir: env.DATA_DIR || './data',
    logLevel: logLevelEnv(env),
  };

  if (config.trustProxy) {
    log(
      'warn',
      'TRUST_PROXY=1 — rate limiting keys on the LAST X-Forwarded-For hop, which must be a valid IP set by YOUR proxy ' +
        '(nginx: proxy_set_header X-Forwarded-For $remote_addr;). Requests without a usable IP in that header share ' +
        'one fallback bucket with a proportionally larger budget.'
    );
  } else if (config.trustedProxies) {
    log('warn', 'TRUSTED_PROXIES has no effect while TRUST_PROXY is off');
  }

  log('info', 'config loaded', {
    dryRun: config.dryRun,
    rpcUrl: redactUrl(config.rpcUrl),
    relayAddress: config.relayAddress,
    listen: `${config.host}:${config.port}`,
    minRelayBalanceEth: Number(config.minRelayBalanceWei) / 1e18,
    maxFeeGwei: Number(config.maxFeePerGasWei) / 1e9,
    maxQueue: config.maxQueue,
    rate: `${config.rateMax} per ${config.rateWindowMs / 60000}min/IP`,
    donationConfirmations: config.donationConfirmations,
    donationScanFrom: config.donationScanFrom,
  });
  return config;
}
