// Configuration from environment (optionally a local .env file, loaded natively).

import { privateKeyToAccount } from 'viem/accounts';
import { log, oneLine } from './util.js';

/** Load .env if present (Node >= 20.6 native). */
export function loadEnvFile() {
  try {
    process.loadEnvFile();
  } catch {
    /* no .env file — fine, rely on real env vars */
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

function numEnv(env, name, def, { min = 0, max = Number.MAX_VALUE } = {}) {
  const raw = env[name];
  if (raw === undefined || raw === '') return def;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min || n > max) {
    throw new Error(`Invalid ${name}=${raw} (expected number in [${min}, ${max}])`);
  }
  return n;
}

export function loadConfig(env = process.env) {
  const dryRun = (env.DRY_RUN ?? '0') === '1';

  let account = null;
  let relayAddress = null;
  const key = env.RELAY_PRIVATE_KEY;
  if (key && key.trim() && !/^0x0{64}$/i.test(key.trim())) {
    try {
      account = privateKeyToAccount(key.trim());
      relayAddress = account.address;
    } catch (e) {
      throw new Error(`RELAY_PRIVATE_KEY is not a valid secp256k1 private key: ${oneLine(e.message)}`);
    }
  } else if (!dryRun) {
    throw new Error(
      'RELAY_PRIVATE_KEY is required unless DRY_RUN=1 (keyless validate+simulate mode). ' +
        'Generate a FRESH Base wallet for the relay: `cast wallet new`, then fund it with Base ETH.'
    );
  }

  const config = {
    dryRun,
    account, // viem LocalAccount or null
    relayAddress, // checksummed donation/gas address or null
    rpcUrl: env.BASE_RPC_URL || 'https://mainnet.base.org',
    host: env.HOST || '127.0.0.1',
    port: intEnv(env, 'PORT', 8080, { min: 1, max: 65535 }),
    minRelayBalanceWei: BigInt(Math.round(numEnv(env, 'MIN_RELAY_BALANCE_ETH', 0.02, { min: 0 }) * 1e18)),
    maxQueue: intEnv(env, 'MAX_QUEUE', 64, { min: 1, max: 10_000 }),
    rateWindowMs: intEnv(env, 'RATE_WINDOW_MIN', 60, { min: 1, max: 60 * 24 * 30 }) * 60_000,
    rateMax: intEnv(env, 'RATE_MAX', 5, { min: 1, max: 10_000 }),
    trustProxy: (env.TRUST_PROXY ?? '0') === '1',
    donationConfirmations: intEnv(env, 'DONATION_CONFIRMATIONS', 8, { min: 1, max: 1000 }),
    donationScanFrom: env.DONATION_SCAN_FROM ? BigInt(env.DONATION_SCAN_FROM) : null,
    dataDir: env.DATA_DIR || './data',
    logLevel: env.LOG_LEVEL || 'info',
  };

  log('info', 'config loaded', {
    dryRun: config.dryRun,
    rpcUrl: config.rpcUrl,
    relayAddress: config.relayAddress,
    listen: `${config.host}:${config.port}`,
    minRelayBalanceEth: Number(config.minRelayBalanceWei) / 1e18,
    maxQueue: config.maxQueue,
    rate: `${config.rateMax} per ${config.rateWindowMs / 60000}min/IP`,
    donationConfirmations: config.donationConfirmations,
    donationScanFrom: config.donationScanFrom,
  });
  return config;
}
