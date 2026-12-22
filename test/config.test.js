// Unit tests for .env loading: a missing file is silent, an existing but
// unloadable file warns loudly (instead of being silently ignored), and a
// valid file is applied. Run: npm test

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadEnvFile, loadConfig, redactUrl } from '../src/config.js';

/** Capture log() output (warn/info go through console.log) around fn(). */
function captureConsoleLogs(fn) {
  const lines = [];
  const orig = console.log;
  console.log = (...args) => lines.push(args.join(' '));
  try {
    fn();
  } finally {
    console.log = orig;
  }
  return lines;
}

// loadEnvFile() resolves `.env` relative to CWD, so each test runs in an
// isolated temp dir. Safe here: node --test runs each test FILE in its own
// process, so chdir never leaks into other files.
function withTempCwd(dir, fn) {
  const cwd = process.cwd();
  process.chdir(dir);
  try {
    return fn();
  } finally {
    process.chdir(cwd);
  }
}

test('missing .env file is silent (no warning)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zkmist-env-missing-'));
  try {
    const lines = withTempCwd(dir, () => captureConsoleLogs(() => loadEnvFile()));
    assert.equal(lines.length, 0, 'no .env present → no warnings');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('existing but unloadable .env warns loudly that it is ignored', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zkmist-env-broken-'));
  try {
    // A directory named .env is deterministically unreadable as a file on
    // every Node version (EISDIR / ERR_INVALID_ARG_TYPE — anything but ENOENT).
    fs.mkdirSync(path.join(dir, '.env'));
    const lines = withTempCwd(dir, () => captureConsoleLogs(() => loadEnvFile()));
    assert.equal(lines.length, 1, 'exactly one warning');
    assert.ok(lines[0].includes('.env'), 'warning mentions .env');
    assert.ok(lines[0].includes('IGNORED'), 'warning says the settings are ignored');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('valid .env is loaded (KEY=VALUE applied, no warnings)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zkmist-env-valid-'));
  try {
    fs.writeFileSync(path.join(dir, '.env'), 'ZKMIST_CONFIG_TEST_VAR=works\n');
    const lines = withTempCwd(dir, () => captureConsoleLogs(() => loadEnvFile()));
    assert.equal(lines.length, 0, 'valid .env → no warnings');
    assert.equal(process.env.ZKMIST_CONFIG_TEST_VAR, 'works');
  } finally {
    delete process.env.ZKMIST_CONFIG_TEST_VAR;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('redactUrl: only the origin is logged — path/query/userinfo may embed RPC keys', () => {
  assert.equal(redactUrl('https://mainnet.base.org'), 'https://mainnet.base.org');
  assert.equal(redactUrl('https://mainnet.infura.io/v3/SECRET_PROJECT_ID'), 'https://mainnet.infura.io');
  assert.equal(redactUrl('https://user:pass@rpc.example.com/v1?api_key=secret'), 'https://rpc.example.com');
  assert.equal(redactUrl('http://127.0.0.1:8545'), 'http://127.0.0.1:8545'); // port kept
  assert.equal(redactUrl('not a url'), '<unparseable rpc url>');
});

test('TRUST_PROXY=1 warns at boot that XFF must be set by the proxy (fallback bucket exists)', () => {
  const lines = captureConsoleLogs(() => loadConfig({ DRY_RUN: '1', TRUST_PROXY: '1' }));
  assert.ok(
    lines.some((l) => l.includes('TRUST_PROXY') && l.includes('X-Forwarded-For')),
    'boot warning must explain the XFF requirement'
  );
});

test('DRY_RUN / TRUST_PROXY accept common spellings and refuse anything unrecognized', () => {
  const load = (env) => {
    let cfg;
    captureConsoleLogs(() => (cfg = loadConfig(env)));
    return cfg;
  };
  const RELAY_PRIVATE_KEY = '0x' + '01'.repeat(32);
  for (const v of ['1', 'true', 'TRUE', 'yes', 'on', ' 1 ']) {
    assert.equal(load({ DRY_RUN: v, RELAY_PRIVATE_KEY }).dryRun, true, `DRY_RUN=${v}`);
  }
  for (const v of ['0', 'false', 'no', 'off', '', undefined]) {
    assert.equal(load({ DRY_RUN: v, RELAY_PRIVATE_KEY }).dryRun, false, `DRY_RUN=${v}`);
  }
  assert.throws(() => load({ DRY_RUN: 'ture', RELAY_PRIVATE_KEY }), /Invalid DRY_RUN/);
  assert.throws(() => load({ DRY_RUN: '1', TRUST_PROXY: 'maybe' }), /Invalid TRUST_PROXY/);
});

test('default minimum balance strands at most 0.001 ETH of donations', () => {
  let cfg;
  captureConsoleLogs(() => (cfg = loadConfig({ DRY_RUN: '1' })));
  assert.equal(cfg.minRelayBalanceWei, 10n ** 15n);
});

test('MAX_FEE_GWEI: defaults to 0.5, rejects zero and garbage', () => {
  const load = (MAX_FEE_GWEI) => {
    let cfg;
    captureConsoleLogs(() => (cfg = loadConfig({ DRY_RUN: '1', MAX_FEE_GWEI })));
    return cfg.maxFeePerGasWei;
  };
  assert.equal(load(undefined), 500_000_000n);
  assert.equal(load('2'), 2_000_000_000n);
  for (const bad of ['0', '-1', 'lots']) assert.throws(() => load(bad), /Invalid MAX_FEE_GWEI/, bad);
});

test('a blank DONATION_SCAN_FROM means unset, not block 0', () => {
  const load = (DONATION_SCAN_FROM) => {
    let cfg;
    captureConsoleLogs(() => (cfg = loadConfig({ DRY_RUN: '1', DONATION_SCAN_FROM })));
    return cfg.donationScanFrom;
  };
  assert.equal(load('  '), null);
  assert.equal(load('0'), 0n);
  assert.equal(load(' 42 '), 42n);
});

test('LOG_LEVEL, BASE_RPC_URL and TRUSTED_PROXIES: typos refuse to start, and the URL is not echoed', () => {
  const load = (env) => {
    let cfg;
    captureConsoleLogs(() => (cfg = loadConfig({ DRY_RUN: '1', ...env })));
    return cfg;
  };
  assert.equal(load({}).logLevel, 'info');
  assert.equal(load({ LOG_LEVEL: ' WARN ' }).logLevel, 'warn');
  for (const bad of ['verbose', 'toString']) assert.throws(() => load({ LOG_LEVEL: bad }), /Invalid LOG_LEVEL/);

  assert.equal(load({}).rpcUrl, 'https://mainnet.base.org');
  assert.equal(load({ BASE_RPC_URL: ' http://127.0.0.1:8545 ' }).rpcUrl, 'http://127.0.0.1:8545');
  for (const bad of ['rpc.example/SECRET', 'wss://rpc.example/SECRET']) {
    assert.throws(() => load({ BASE_RPC_URL: bad }), (e) => /Invalid BASE_RPC_URL/.test(e.message) && !e.message.includes('SECRET'));
  }

  assert.equal(load({ TRUSTED_PROXIES: ' ' }).trustedProxies, null);
  assert.throws(() => load({ TRUSTED_PROXIES: 'proxy.example' }), /Invalid TRUSTED_PROXIES/);
  const lines = captureConsoleLogs(() => loadConfig({ DRY_RUN: '1', TRUSTED_PROXIES: '203.0.113.7' }));
  assert.ok(lines.some((l) => l.includes('no effect')), 'set without TRUST_PROXY');
});

test('RELAY_PRIVATE_KEY: 0x is optional; anything but 32 bytes of hex is refused without echoing it', () => {
  const quiet = (env) => {
    let config;
    captureConsoleLogs(() => (config = loadConfig(env)));
    return config;
  };
  const address = quiet({ RELAY_PRIVATE_KEY: '0x' + '01'.repeat(32) }).relayAddress;
  assert.equal(quiet({ RELAY_PRIVATE_KEY: ` ${'01'.repeat(32)} ` }).relayAddress, address);
  for (const key of ['01'.repeat(33), '0x' + '01'.repeat(33), '0x1234', '0x' + 'zz'.repeat(32), '0x' + 'ff'.repeat(32)]) {
    assert.throws(() => quiet({ RELAY_PRIVATE_KEY: key }), (e) => {
      assert.match(e.message, /RELAY_PRIVATE_KEY is not a valid/);
      assert.ok(!e.message.includes(key.slice(2)) && !e.message.includes(String(2n ** 256n - 1n)), e.message);
      return true;
    }, key);
  }
  for (const zeros of ['0'.repeat(64), '0x' + '0'.repeat(64)]) {
    assert.throws(() => quiet({ RELAY_PRIVATE_KEY: zeros }), /required unless DRY_RUN/);
  }
});
