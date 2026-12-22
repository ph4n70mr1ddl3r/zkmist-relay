// Integration tests: the REAL server (src/server.js) against a minimal fake
// Base JSON-RPC — no network, no key, DRY_RUN. Locks in HTTP-layer behavior
// that unit tests can't reach:
//   1. boot pinning + /health + /api/status
//   2. dry-run claim happy path (validation → pre-flight → free simulation)
//   3. 409 when the nullifier is already claimed on-chain
//   4. direct-mode rate limit uses the NORMAL per-IP budget (RATE_MAX, not
//      RATE_MAX × FALLBACK_RATE_MULTIPLIER — the 20× budget is only for the
//      shared proxy-fallback bucket)
//   5. oversized body → the client actually RECEIVES the 413 JSON (the socket
//      must not be destroyed before the response flushes)
// Run: npm test

import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { getFunctionSelector, toHex } from 'viem';

const REPO_ROOT = path.resolve(new URL('..', import.meta.url).pathname);
const MERKLE_ROOT = '0x00cf0fa589ba3f949eec2774dca17df0c00a99497b31d70b76767d4dba38c0ba';
const AIRDROP = '0x4c750652c84ce52215c093bd693f63defdbae14a';
const SEL = {
  merkleRoot: getFunctionSelector('merkleRoot()'),
  windowOpen: getFunctionSelector('isClaimWindowOpen()'),
  claimed: getFunctionSelector('isClaimed(bytes32)'),
  totalClaims: getFunctionSelector('totalClaims()'),
  remaining: getFunctionSelector('claimsRemaining()'),
};

/** Claim a free TCP port (bind :0, read it, release — small race, fine for tests). */
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

/** 32-byte ABI word for uint256/bool returns (viem decodes strictly). */
const word = (n) => '0x' + n.toString(16).padStart(64, '0');

/** Minimal JSON-RPC stub answering everything the server touches in DRY_RUN. */
function startFakeRpc({ claimedNullifiers = [] } = {}) {
  // Mutable test controls: failFastEthCall simulates an RPC outage for eth_call
  // only (other methods keep working); ethCalls counts attempts so tests can
  // assert that negative-cached failures issue ZERO upstream reads.
  const state = { failFastEthCall: false, ethCalls: 0 };
  const handle = (method, params) => {
    switch (method) {
      case 'eth_chainId':
        return toHex(8453n);
      case 'eth_blockNumber':
        return toHex(48275440n);
      case 'eth_call': {
        state.ethCalls++;
        if (state.failFastEthCall) throw new Error('fake rpc: eth_call outage');
        const data = params?.[0]?.data ?? '0x';
        if (data.startsWith(SEL.merkleRoot)) return MERKLE_ROOT;
        if (data.startsWith(SEL.windowOpen)) return word(1n);
        if (data.startsWith(SEL.claimed)) {
          const nullifier = '0x' + data.slice(2 + 8);
          return claimedNullifiers.includes(nullifier) ? word(1n) : word(0n);
        }
        if (data.startsWith(SEL.totalClaims)) return word(0n);
        if (data.startsWith(SEL.remaining)) return word(1_000_000n);
        return word(0n);
      }
      case 'eth_getBlockByNumber':
        return { baseFeePerGas: toHex(1_000n), number: toHex(48275440n) };
      case 'eth_maxPriorityFeePerGas':
        return toHex(1n);
      case 'eth_estimateGas':
        return toHex(404_000n);
      default:
        throw new Error('fake rpc: unsupported method ' + method);
    }
  };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      let out;
      try {
        const { method, params, id } = JSON.parse(body);
        out = JSON.stringify({ jsonrpc: '2.0', id, result: handle(method, params) });
      } catch (e) {
        out = JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32000, message: String(e.message ?? e) } });
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(out);
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, state })));
}

function startRelay({ port, rpcPort, rateMax, dataDir, logLevel = 'warn' }) {
  const proc = spawn(
    process.execPath,
    ['src/server.js'],
    {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        DRY_RUN: '1',
        PORT: String(port),
        HOST: '127.0.0.1',
        BASE_RPC_URL: `http://127.0.0.1:${rpcPort}`,
        RATE_MAX: String(rateMax),
        RATE_WINDOW_MIN: '60',
        DATA_DIR: dataDir,
        LOG_LEVEL: logLevel,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  let log = '';
  proc.stdout.on('data', (c) => (log += c));
  proc.stderr.on('data', (c) => (log += c));
  return { proc, log };
}

const until = async (fn, ms = 10_000, ctx = '') => {
  const deadline = Date.now() + ms;
  while (!(await fn())) {
    if (Date.now() > deadline) throw new Error('timeout' + (ctx ? `: ${ctx}` : ''));
    await new Promise((r) => setTimeout(r, 50));
  }
};

/** Wait for a relay instance to accept requests (polls /health — no log parsing). */
const waitHealthy = async (port, ctx) => {
  await until(async () => (await request(port, 'GET', '/health')).status === 200, 10_000, ctx);
};

function request(port, method, reqPath, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: reqPath,
        method,
        headers: body ? { 'Content-Type': 'application/json' } : {},
      },
      (res) => {
        let b = '';
        res.on('data', (c) => (b += c));
        res.on('end', () => resolve({ status: res.statusCode, body: b }));
      }
    );
    req.on('error', (e) => resolve({ status: 0, body: '', error: e.code ?? e.message }));
    req.end(body ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined);
  });
}

// ── valid proof file (passes validateProofFile) ─────────────────────────────
const VALID_PROOF = {
  version: 2,
  proofFormatVersion: 2,
  proof: '0x' + 'ab'.repeat(1376),
  nullifier: '0x' + '01'.padStart(64, '0'),
  recipient: '0x1111111111111111111111111111111111111111',
  claimAmount: '10000000000000000000000',
  contractAddress: AIRDROP,
  chainId: 8453,
};

test('HTTP integration: boot, status, dry-run claim, 409, 429 budget, 413 delivery', { timeout: 60_000 }, async (t) => {
  const rpcA = await startFakeRpc({ claimedNullifiers: ['0x' + '02'.padStart(64, '0')] });
  t.after(() => rpcA.server.close());
  const port = await freePort();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zkmist-int-'));
  const { proc, log } = startRelay({ port, rpcPort: rpcA.port, rateMax: 10, dataDir });
  t.after(() => {
    proc.kill('SIGKILL');
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  await waitHealthy(port, 'server did not start. Log:\n' + log);

  await t.test('GET /health', async () => {
    const r = await request(port, 'GET', '/health');
    assert.equal(r.status, 200);
    assert.equal(JSON.parse(r.body).ok, true);
  });

  await t.test('GET /api/status exposes airdrop + relay state from the (fake) chain', async () => {
    const r = await request(port, 'GET', '/api/status');
    assert.equal(r.status, 200);
    const s = JSON.parse(r.body);
    assert.equal(s.airdrop.merkleRoot, MERKLE_ROOT);
    assert.equal(s.airdrop.claimWindowOpen, true);
    assert.equal(s.airdrop.claimsRemaining, '1000000');
    assert.equal(s.airdrop.totalClaims, '0');
    assert.equal(s.rpcHealthy, true);
    assert.equal(s.dryRun, true);
  });

  await t.test('POST /api/claim — valid proof passes free simulation in dry-run', async () => {
    const r = await request(port, 'POST', '/api/claim', VALID_PROOF);
    assert.equal(r.status, 200, r.body);
    const b = JSON.parse(r.body);
    assert.equal(b.dryRun, true);
    assert.equal(b.simulation, 'pass');
    assert.equal(b.gasEstimate, '404000');
    assert.equal(b.nullifier, VALID_PROOF.nullifier);
    assert.equal(b.recipient, VALID_PROOF.recipient);
  });

  await t.test('POST /api/claim — nullifier already claimed on-chain → 409 (pre-flight)', async () => {
    // The stub answers isClaimed(...) = true for this nullifier.
    const r = await request(port, 'POST', '/api/claim', {
      ...VALID_PROOF,
      nullifier: '0x' + '02'.padStart(64, '0'),
    });
    assert.equal(r.status, 409, r.body);
    assert.ok(JSON.parse(r.body).error.includes('already been claimed'));
  });

  await t.test('GET /api/claim/:id — unknown id → 404', async () => {
    const r = await request(port, 'GET', '/api/claim/00000000-0000-4000-8000-000000000000');
    assert.equal(r.status, 404);
  });

  await t.test('oversized body → the client RECEIVES a 413 JSON response (no ECONNRESET)', async () => {
    const r = await request(port, 'POST', '/api/claim', JSON.stringify({ proof: 'a'.repeat(70_000) }));
    assert.equal(r.error, undefined, 'expected an HTTP response, got a socket error: ' + r.error);
    assert.equal(r.status, 413, r.body);
    assert.ok(r.body.includes('body too large'));
  });

  await t.test('a client that disconnects mid-upload is not logged as a relay error', async () => {
    const port2 = await freePort();
    const dataDir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'zkmist-int-'));
    const relay2 = startRelay({ port: port2, rpcPort: rpcA.port, rateMax: 10, dataDir: dataDir2, logLevel: 'info' });
    t.after(() => {
      relay2.proc.kill('SIGKILL');
      fs.rmSync(dataDir2, { recursive: true, force: true });
    });
    let text = '';
    const collect = (c) => (text += c);
    relay2.proc.stdout.on('data', collect);
    relay2.proc.stderr.on('data', collect);
    await waitHealthy(port2, 'relay2 did not start');
    await new Promise((resolve) => {
      const s = net.connect(port2, '127.0.0.1', () => {
        s.write('POST /api/claim HTTP/1.1\r\nHost: x\r\nContent-Length: 5000\r\n\r\n{"a":');
        setTimeout(() => resolve(s.destroy()), 100);
      });
    });
    for (let i = 0; i < 100 && !text.includes('-> 499'); i++) await new Promise((r) => setTimeout(r, 20));
    assert.ok(text.includes('POST /api/claim -> 499'), text);
    assert.ok(!text.includes('request failed'), text);
  });

  await t.test('direct-mode rate limit uses the NORMAL budget (RATE_MAX, not ×20)', async () => {
    // Fresh relay with RATE_MAX=1: request 1 must pass the rate gate (reach
    // validation), request 2 must be 429 — NOT allowed through by the shared
    // fallback multiplier, which applies only to the proxy bucket.
    const port3 = await freePort();
    const dataDir3 = fs.mkdtempSync(path.join(os.tmpdir(), 'zkmist-int-'));
    const relay3 = startRelay({ port: port3, rpcPort: rpcA.port, rateMax: 1, dataDir: dataDir3 });
    t.after(() => {
      relay3.proc.kill('SIGKILL');
      fs.rmSync(dataDir3, { recursive: true, force: true });
    });
    await waitHealthy(port3, 'relay3 did not start:\n' + relay3.log);
    const junk = { junk: true }; // validation fails (400) — proves the rate gate was passed
    const r1 = await request(port3, 'POST', '/api/claim', junk);
    assert.equal(r1.status, 400, 'request 1 must pass the rate gate, got ' + r1.status);
    const r2 = await request(port3, 'POST', '/api/claim', junk);
    assert.equal(r2.status, 429, 'request 2 must be rate-limited, got ' + r2.status);
    const r3 = await request(port3, 'POST', '/api/claim', junk);
    assert.equal(r3.status, 429);
  });

  await t.test('requests the relay failed to serve do not use up the client\'s budget — up to a limit', async () => {
    const rpcB = await startFakeRpc();
    const port4 = await freePort();
    const dataDir4 = fs.mkdtempSync(path.join(os.tmpdir(), 'zkmist-int-'));
    const relay4 = startRelay({ port: port4, rpcPort: rpcB.port, rateMax: 1, dataDir: dataDir4 });
    t.after(() => {
      relay4.proc.kill('SIGKILL');
      rpcB.server.close();
      fs.rmSync(dataDir4, { recursive: true, force: true });
    });
    await waitHealthy(port4, 'relay4 did not start');
    const post = async () => (await request(port4, 'POST', '/api/claim', VALID_PROOF)).status;
    rpcB.state.failFastEthCall = true;
    for (let i = 0; i < 3; i++) assert.equal(await post(), 503);
    rpcB.state.failFastEthCall = false;
    assert.equal(await post(), 200, 'the one allowed claim is still available after the outage');
    assert.equal(await post(), 429);
  });

  await t.test('an outage is not a free pass to hammer the RPC', async () => {
    const rpcC = await startFakeRpc();
    const port5 = await freePort();
    const dataDir5 = fs.mkdtempSync(path.join(os.tmpdir(), 'zkmist-int-'));
    const relay5 = startRelay({ port: port5, rpcPort: rpcC.port, rateMax: 1, dataDir: dataDir5 });
    t.after(() => {
      relay5.proc.kill('SIGKILL');
      rpcC.server.close();
      fs.rmSync(dataDir5, { recursive: true, force: true });
    });
    await waitHealthy(port5, 'relay5 did not start');
    rpcC.state.failFastEthCall = true;
    const statuses = [];
    for (let i = 0; i < 11; i++) statuses.push((await request(port5, 'POST', '/api/claim', VALID_PROOF)).status);
    assert.deepEqual(statuses, [...Array(10).fill(503), 429]);
  });

  await t.test('a proxy in front without TRUST_PROXY is pointed out once, without logging any IP', async () => {
    const port6 = await freePort();
    const dataDir6 = fs.mkdtempSync(path.join(os.tmpdir(), 'zkmist-int-'));
    const relay6 = startRelay({ port: port6, rpcPort: rpcA.port, rateMax: 10, dataDir: dataDir6 });
    t.after(() => {
      relay6.proc.kill('SIGKILL');
      fs.rmSync(dataDir6, { recursive: true, force: true });
    });
    let text = '';
    relay6.proc.stdout.on('data', (c) => (text += c));
    await waitHealthy(port6, 'relay6 did not start');
    const post = (headers) =>
      fetch(`http://127.0.0.1:${port6}/api/claim`, { method: 'POST', body: '{}', headers }).then((r) => r.text());
    await post({});
    assert.ok(!text.includes('TRUST_PROXY'), text);
    for (const ip of ['203.0.113.7', '203.0.113.8']) await post({ 'X-Forwarded-For': ip });
    await until(async () => text.includes('TRUST_PROXY is off'));
    assert.equal(text.split('TRUST_PROXY is off').length, 2, 'only once');
    assert.ok(!text.includes('203.0.113'), 'no IPs in the log');
  });

  await t.test('port already in use → structured fatal-startup log + exit 1 (no raw crash)', async () => {
    const blocker = net.createServer();
    const busyPort = await new Promise((resolve) =>
      blocker.listen(0, '127.0.0.1', () => resolve(blocker.address().port))
    );
    const dataDir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'zkmist-int-eaddr-'));
    const proc2 = spawn(process.execPath, ['src/server.js'], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        DRY_RUN: '1',
        PORT: String(busyPort),
        HOST: '127.0.0.1',
        BASE_RPC_URL: `http://127.0.0.1:${rpcA.port}`,
        DATA_DIR: dataDir2,
        LOG_LEVEL: 'info',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let log2 = '';
    proc2.stdout.on('data', (c) => (log2 += c));
    proc2.stderr.on('data', (c) => (log2 += c));
    const code = await new Promise((resolve) => proc2.on('exit', (c) => resolve(c)));
    blocker.close();
    fs.rmSync(dataDir2, { recursive: true, force: true });

    assert.equal(code, 1, 'the process must still exit non-zero');
    const line = log2.split('\n').find((l) => l.includes('fatal startup error'));
    assert.ok(line, 'must log the structured fatal startup error, got:\n' + log2);
    const parsed = JSON.parse(line);
    assert.ok(
      parsed.error.includes('EADDRINUSE'),
      'the structured error must name the cause: ' + parsed.error
    );
    assert.ok(!log2.includes('node:events'), 'must not dump a raw unhandled-error stack trace');
  });

  await t.test('RPC outage: /api/status failures are negative-cached — repeats 503 instantly with zero extra eth_calls', async () => {
    rpcA.state.failFastEthCall = true;
    try {
      // Earlier subtests populated the ~6s SUCCESS cache; poll until it expires
      // and the outage is actually observed (first non-200). The polls before
      // expiry are cache hits (zero eth_calls); the first uncached one goes
      // upstream, fails, and arms the negative cache.
      const before = rpcA.state.ethCalls;
      let r1 = await request(port, 'GET', '/api/status');
      const deadline = Date.now() + 15_000;
      while (r1.status === 200 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 500));
        r1 = await request(port, 'GET', '/api/status');
      }
      assert.equal(r1.status, 503, 'status during an eth_call outage must 503, got ' + r1.status);
      // The 503 is sent as soon as ONE of its three parallel reads fails; let the
      // other two arrive, or they would be mistaken for reads by the repeat.
      await until(() => rpcA.state.ethCalls - before >= 3, 5_000, 'the first (uncached) 503 must attempt upstream reads');
      const afterFirst = rpcA.state.ethCalls - before;

      // Repeat within the TTL window: served from the negative cache —
      // instant, and it must NOT re-issue a single eth_call to the RPC.
      const t1 = Date.now();
      const r2 = await request(port, 'GET', '/api/status');
      const r2ms = Date.now() - t1;
      const delta = rpcA.state.ethCalls - (before + afterFirst);
      assert.equal(r2.status, 503);
      assert.equal(delta, 0, `repeat 503 must not touch the RPC (issued ${delta} eth_calls)`);
      assert.ok(r2ms < 1000, `repeat 503 must be immediate, took ${r2ms}ms`);
    } finally {
      rpcA.state.failFastEthCall = false;
    }
  });
});
