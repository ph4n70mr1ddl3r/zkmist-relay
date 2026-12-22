// End-to-end: the REAL server with a key (not DRY_RUN) and real viem clients,
// against a fake Base node that rejects malformed params like a real one does.
// Mocked clients accept any arguments, so only this catches wrong RPC calls.
// Run: npm test

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { getFunctionSelector, isAddress, keccak256, parseTransaction, toHex } from 'viem';
import { AIRDROP_ADDRESS, MERKLE_ROOT } from '../src/constants.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const word = (n) => toHex(n, { size: 32 });
const VIEWS = {
  [getFunctionSelector('merkleRoot()')]: () => MERKLE_ROOT,
  [getFunctionSelector('isClaimWindowOpen()')]: () => word(1n),
  [getFunctionSelector('totalClaims()')]: () => word(0n),
  [getFunctionSelector('claimsRemaining()')]: () => word(1_000_000n),
};
const isClaimedSel = getFunctionSelector('isClaimed(bytes32)');
const windowSel = getFunctionSelector('isClaimWindowOpen()');

const proofFor = (n) => ({
  proofFormatVersion: 2,
  proof: '0x' + 'ab'.repeat(1376),
  nullifier: word(BigInt(n)),
  recipient: '0x1111111111111111111111111111111111111111',
  contractAddress: AIRDROP_ADDRESS,
  chainId: 8453,
});

function startNode() {
  const node = { down: new Set(), mined: new Map(), block: 100, baseFee: 5_000_000n };
  const invalid = () => Object.assign(new Error('Invalid params'), { code: -32602 });
  const need = (ok) => {
    if (!ok) throw invalid();
  };
  const isTag = (t) => ['latest', 'pending'].includes(t) || /^0x[0-9a-f]+$/.test(t);
  const block = () => ({
    number: toHex(node.block), hash: word(BigInt(node.block)), baseFeePerGas: toHex(node.baseFee), transactions: [],
  });
  const methods = {
    eth_chainId: () => toHex(8453),
    eth_blockNumber: () => toHex(++node.block),
    eth_getBlockByNumber: () => block(),
    eth_maxPriorityFeePerGas: () => toHex(1_000_000n),
    eth_getBalance: ([addr, tag]) => (need(isAddress(addr ?? '') && isTag(tag)), toHex(10n ** 17n)),
    eth_getTransactionCount: ([addr, tag]) => (need(isAddress(addr ?? '') && isTag(tag)), toHex(node.mined.size)),
    eth_estimateGas: ([tx]) => (need(isAddress(tx?.to ?? '')), toHex(404_000n)),
    eth_call: ([tx]) => {
      const sel = tx.data.slice(0, 10);
      if (sel === windowSel && node.closed) return word(0n);
      if (sel !== isClaimedSel) return VIEWS[sel]();
      return word([...node.mined.values()].some((d) => d.includes(tx.data.slice(10))) ? 1n : 0n);
    },
    eth_sendRawTransaction: ([raw]) => {
      const tx = parseTransaction(raw);
      need(tx.chainId === 8453 && tx.to.toLowerCase() === AIRDROP_ADDRESS.toLowerCase());
      need(tx.nonce === node.mined.size || (tx.nonce === undefined && node.mined.size === 0));
      node.mined.set(keccak256(raw), tx.data);
      return keccak256(raw);
    },
    eth_getTransactionReceipt: ([hash]) =>
      node.mined.has(hash)
        ? {
            transactionHash: hash, status: '0x1', blockNumber: toHex(node.block), blockHash: word(1n),
            gasUsed: toHex(404_000n), cumulativeGasUsed: toHex(404_000n), effectiveGasPrice: toHex(6_000_000n),
            l1Fee: toHex(35_000_000_000n), logs: [], transactionIndex: '0x0', type: '0x2', contractAddress: null,
          }
        : null,
  };
  node.methods = methods; // tests may replace answers
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', async () => {
      const { method, params = [], id } = JSON.parse(body);
      await node.onCall?.(method);
      if (node.down.has(method)) {
        res.writeHead(500);
        return res.end('upstream down');
      }
      let out;
      try {
        out = { result: methods[method](params) };
      } catch (e) {
        out = { error: { code: e.code ?? -32601, message: e.message } };
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id, ...out }));
    });
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve(Object.assign(node, { server, port: server.address().port })))
  );
}

const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

async function until(fn, what, ms = 15_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > deadline) throw new Error('timeout: ' + what());
    await new Promise((r) => setTimeout(r, 50));
  }
}

test('live mode: claims are mined end to end; an outage is a 503 and never leaks the RPC key', { timeout: 60_000 }, async (t) => {
  const node = await startNode();
  const port = await freePort();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zkmist-live-'));
  let log = '';
  const proc = spawn(process.execPath, [path.join(ROOT, 'src/server.js')], {
    cwd: dataDir, // no .env here
    env: {
      PATH: process.env.PATH,
      RELAY_PRIVATE_KEY: '0x' + '01'.repeat(32),
      BASE_RPC_URL: `http://127.0.0.1:${node.port}/v3/SECRETKEY`,
      PORT: String(port),
      DATA_DIR: dataDir,
      RATE_MAX: '50',
    },
  });
  proc.stdout.on('data', (c) => (log += c));
  proc.stderr.on('data', (c) => (log += c));
  t.after(() => {
    proc.kill('SIGKILL');
    node.server.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const url = (p) => `http://127.0.0.1:${port}${p}`;
  const post = async (proof) => {
    const res = await fetch(url('/api/claim'), { method: 'POST', body: JSON.stringify(proof) });
    return { status: res.status, body: await res.json() };
  };
  await until(async () => (await fetch(url('/health'))).ok, () => 'server start\n' + log);

  for (const n of [1, 2]) {
    const { status, body } = await post(proofFor(n));
    assert.equal(status, 202, JSON.stringify(body));
    const final = await until(async () => {
      const rec = await (await fetch(url(body.statusUrl))).json();
      return ['mined', 'failed', 'unknown'].includes(rec.state) && rec;
    }, () => 'claim to settle\n' + log);
    assert.equal(final.state, 'mined', final.error);
    assert.ok(node.mined.has(final.txHash));
  }

  const spent = (await (await fetch(url('/api/status'))).json()).relay.stats.gasSpentWei;
  assert.equal(spent, String(2n * (404_000n * 6_000_000n + 35_000_000_000n)), 'includes the L1 fee');

  node.baseFee = 10n ** 9n; // 1 gwei: above the default MAX_FEE_GWEI
  const pricey = await post(proofFor(3));
  assert.equal(pricey.status, 503, JSON.stringify(pricey.body));
  assert.ok(pricey.body.error.includes('fees'), pricey.body.error);
  node.baseFee = 5_000_000n;

  node.down.add('eth_estimateGas');
  const outage = await post(proofFor(3));
  assert.equal(outage.status, 503, JSON.stringify(outage.body));
  assert.equal(outage.body.hint, undefined, 'a valid proof must not be blamed');

  node.down.add('eth_call');
  const dark = await until(async () => {
    const res = await fetch(url('/api/status'));
    const s = await res.json();
    return s.airdrop === null && { ...s, status: res.status };
  }, () => 'status outage');
  assert.deepEqual([dark.status, dark.rpcHealthy, dark.relay.stats.mined], [200, false, 2], "the relay's own state stays visible");
  await until(async () => log.includes('airdrop state fetch failed'), () => 'outage log');
  const landing = await (await fetch(url('/'), { headers: { accept: 'text/html' } })).text();
  assert.ok(landing.includes('0.1 ETH'), 'the last known balance is still shown during an outage');
  assert.ok(!log.includes('SECRETKEY'), 'RPC key leaked to the logs');
  assert.equal(node.mined.size, 2);
});

test('a second copy on a busy port exits without re-sending the running copy\'s tx', async (t) => {
  const node = await startNode();
  const sends = [];
  node.onCall = async (method) => {
    if (method === 'eth_sendRawTransaction') sends.push(method);
    if (method === 'eth_getBalance') await new Promise((r) => setTimeout(r, 300)); // ample time to misbehave
  };
  const busy = net.createServer();
  await new Promise((r) => busy.listen(0, '127.0.0.1', r));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zkmist-second-'));
  t.after(() => {
    busy.close();
    node.server.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const ledger = JSON.stringify({
    totalGasSpentWei: '0',
    submissions: [{
      id: 'a', state: 'pending', nullifier: word(1n), recipient: AIRDROP_ADDRESS, txHash: word(2n), txHashes: [word(2n)],
      rawTx: '0x02aa', nonce: '0', openNonce: '0',
    }],
  });
  const file = path.join(dataDir, 'submissions.json');
  fs.writeFileSync(file, ledger);
  const proc = spawn(process.execPath, [path.join(ROOT, 'src/server.js')], {
    cwd: dataDir,
    env: {
      PATH: process.env.PATH, RELAY_PRIVATE_KEY: '0x' + '01'.repeat(32), DATA_DIR: dataDir,
      BASE_RPC_URL: `http://127.0.0.1:${node.port}`, PORT: String(busy.address().port),
    },
  });
  let log = '';
  proc.stdout.on('data', (c) => (log += c));
  proc.stderr.on('data', (c) => (log += c));
  assert.equal(await new Promise((r) => proc.on('close', r)), 1);
  assert.ok(log.includes('EADDRINUSE'), log);
  assert.equal(sends.length, 0);
  assert.equal(fs.readFileSync(file, 'utf8'), ledger, 'ledger untouched');
});

test('a fatal startup error does not leak the RPC key', async () => {
  const proc = spawn(process.execPath, [path.join(ROOT, 'src/server.js')], {
    cwd: os.tmpdir(),
    env: { PATH: process.env.PATH, DRY_RUN: '1', BASE_RPC_URL: 'htps://rpc.example/v3/SECRETKEY' },
  });
  let log = '';
  proc.stdout.on('data', (c) => (log += c));
  proc.stderr.on('data', (c) => (log += c));
  assert.equal(await new Promise((r) => proc.on('close', r)), 1);
  assert.ok(log.includes('BASE_RPC_URL'), log);
  assert.ok(!log.includes('SECRETKEY'), log);
});

test('an RPC that is down at startup is waited out; the key stays out of the logs', { timeout: 30_000 }, async (t) => {
  const node = await startNode();
  node.down.add('eth_chainId');
  const booting = boot(t, node, { BASE_RPC_URL: `http://127.0.0.1:${node.port}/v3/SECRETKEY` });
  let calls = 0;
  node.onCall = async () => void calls++;
  await until(async () => calls >= 3, () => 'first attempt'); // viem's own retries
  node.down.clear();
  const relay = await booting;
  assert.match(relay.log, /the RPC does not answer/);
  assert.ok(!relay.log.includes('SECRETKEY'), relay.log);
});

test('while waiting for the RPC at startup, SIGTERM still ends the relay', { timeout: 30_000 }, async (t) => {
  const node = await startNode();
  node.down.add('eth_chainId');
  const relay = {};
  const booting = boot(t, node, {}, relay).catch(() => {});
  await until(async () => relay.log.includes('the RPC does not answer'), () => 'retry');
  relay.proc.kill('SIGTERM');
  assert.equal(await relay.exited, 0);
  relay.gone = true;
  await booting;
});

for (const [what, answers] of [
  ['another chain', { eth_chainId: () => toHex(1) }],
  ['another Merkle root', { eth_call: () => word(5n) }],
  ['no contract at the address', { eth_call: () => '0x' }],
]) {
  test(`startup exits at once if the RPC serves ${what}`, { timeout: 30_000 }, async (t) => {
    const node = await startNode();
    Object.assign(node.methods, answers);
    const relay = {};
    const booting = boot(t, node, {}, relay).catch(() => {});
    await until(async () => relay.exited, () => 'spawn');
    assert.equal(await relay.exited, 1);
    assert.match(relay.log, /fatal startup error/);
    assert.doesNotMatch(relay.log, /does not answer/);
    relay.gone = true;
    await booting;
  });
}

test('a proxy on a public address: warned about, and trusted once listed in TRUSTED_PROXIES', { timeout: 30_000 }, async (t) => {
  // Makes every connection seem to come from 203.0.113.7.
  const preload = `import net from 'node:net';
    const { emit } = net.Server.prototype;
    net.Server.prototype.emit = function (ev, sock, ...rest) {
      if (ev === 'connection') Object.defineProperty(sock, 'remoteAddress', { get: () => '203.0.113.7' });
      return emit.call(this, ev, sock, ...rest);
    };`;
  const env = { TRUST_PROXY: '1', RATE_MAX: '2', NODE_OPTIONS: `--import data:text/javascript,${encodeURIComponent(preload)}` };
  const run = async (extra) => {
    const relay = await boot(t, await startNode(), { ...env, ...extra });
    const codes = [];
    for (let i = 1; i <= 4; i++) {
      const headers = { 'X-Forwarded-For': `198.51.100.${i}` };
      codes.push((await fetch(relay.url('/api/claim'), { method: 'POST', headers, body: '{}' })).status);
    }
    return { codes, warnings: relay.log.split('add its address to TRUSTED_PROXIES').length - 1, log: relay.log };
  };
  const unknown = await run({});
  assert.deepEqual([unknown.codes, unknown.warnings], [[400, 400, 429, 429], 1]);
  assert.ok(!unknown.log.includes('203.0.113.7') && !unknown.log.includes('198.51.100.'), 'no IPs in the logs');
  const listed = await run({ TRUSTED_PROXIES: '203.0.113.0/24' });
  assert.deepEqual([listed.codes, listed.warnings], [[400, 400, 400, 400], 0]);
});

test('the documented claim command posts the newest proof file', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zkmist-home-'));
  try {
    const dir = path.join(home, '.zkmist/proofs');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'zkmist_proof_1.json'), 'old');
    fs.utimesSync(path.join(dir, 'zkmist_proof_1.json'), 1, 1);
    fs.writeFileSync(path.join(dir, 'zkmist_proof_2.json'), 'new');
    for (const file of ['README.md', 'src/server.js']) {
      const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
      const proofLine = text.match(/PROOF=\$\(.*\)/)?.[0];
      const dataArg = text.match(/--data-binary (@\S+?)(?=<|\s)/)?.[1];
      const script = `${proofLine}\nprintf %s ${dataArg}`;
      const arg = execFileSync('sh', ['-c', script], { env: { PATH: process.env.PATH, HOME: home }, encoding: 'utf8' });
      assert.equal(fs.readFileSync(arg.slice(1), 'utf8'), 'new', file);
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

/** Boot the real server in its own data dir; everything is cleaned up after the test. */
async function boot(t, node, env = {}, relay = {}) {
  const port = await freePort();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zkmist-boot-'));
  Object.assign(relay, { port, dataDir, log: '', url: (p) => `http://127.0.0.1:${port}${p}` });
  relay.proc = spawn(process.execPath, [path.join(ROOT, 'src/server.js')], {
    cwd: dataDir,
    env: {
      PATH: process.env.PATH, RELAY_PRIVATE_KEY: '0x' + '01'.repeat(32), DATA_DIR: dataDir,
      BASE_RPC_URL: `http://127.0.0.1:${node.port}`, PORT: String(port), ...env,
    },
  });
  relay.exited = new Promise((r) => relay.proc.on('close', r));
  relay.proc.stdout.on('data', (c) => (relay.log += c));
  relay.proc.stderr.on('data', (c) => (relay.log += c));
  t.after(async () => {
    relay.proc.kill('SIGKILL');
    await relay.exited;
    node.server.closeAllConnections();
    node.server.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  await until(async () => relay.gone || (await fetch(relay.url('/health'))).ok, () => 'server start\n' + relay.log);
  return relay;
}

test('a claim accepted during shutdown is on disk when the relay exits', { timeout: 30_000 }, async (t) => {
  const node = await startNode();
  const relay = await boot(t, node);
  let release;
  const held = new Promise((r) => (release = r));
  let simulating = false;
  node.onCall = async (method) => {
    if (method === 'eth_estimateGas') {
      simulating = true;
      await held;
    } else if (simulating) await new Promise(() => {}); // the queue gets no further
  };
  const post = fetch(relay.url('/api/claim'), {
    method: 'POST', headers: { connection: 'close' }, body: JSON.stringify(proofFor(7)),
  });
  await until(async () => simulating, () => 'simulation');
  relay.proc.kill('SIGTERM');
  await until(async () => relay.log.includes('shutting down'), () => 'shutdown');
  release();
  assert.equal((await post).status, 202);
  await relay.exited;
  const { submissions } = JSON.parse(fs.readFileSync(path.join(relay.dataDir, 'submissions.json'), 'utf8'));
  assert.deepEqual(submissions.map((r) => [r.nullifier, r.state]), [[word(7n), 'queued']]);
});

test('once the claim window has closed, nothing asks for donations any more', { timeout: 30_000 }, async (t) => {
  const node = await startNode();
  node.closed = true;
  const relay = await boot(t, node, { MIN_RELAY_BALANCE_ETH: '1' }); // balance is 0.1: "low"
  const html = await (await fetch(relay.url('/'), { headers: { accept: 'text/html' } })).text();
  assert.match(html, /do not send donations/);
  assert.doesNotMatch(html, /please donate|Donate gas/);
  const donate = await (await fetch(relay.url('/api/donate'))).json();
  assert.deepEqual([donate.claimsEnded, donate.donationAddress, donate.needsDonations], [true, null, false]);
  const { relay: status } = await (await fetch(relay.url('/api/status'))).json();
  assert.deepEqual([status.needsDonations, status.donateAt], [false, null]);
  const claim = await fetch(relay.url('/api/claim'), { method: 'POST', body: JSON.stringify(proofFor(1)) });
  assert.equal(claim.status, 409, 'closed, not "out of gas — please donate"');
});

test('a burst of status requests shares one upstream read; slash-filled paths are cheap', { timeout: 30_000 }, async (t) => {
  const node = await startNode();
  const relay = await boot(t, node, { DRY_RUN: '1' });
  const calls = {};
  node.onCall = async (method) => {
    calls[method] = (calls[method] ?? 0) + 1;
    await new Promise((r) => setTimeout(r, 100));
  };
  const burst = await Promise.all(Array.from({ length: 40 }, () => fetch(relay.url('/api/status')).then((r) => r.json())));
  assert.ok(burst.every((s) => s.rpcHealthy && s.fees));
  assert.equal(calls.eth_getBlockByNumber, 1);
  assert.equal(calls.eth_maxPriorityFeePerGas, 1);

  assert.equal((await fetch(relay.url('/health///'))).status, 200, 'trailing slashes are still ignored');
  const started = Date.now();
  const crafted = '/a' + '/'.repeat(15_000) + 'x';
  const codes = await Promise.all(Array.from({ length: 40 }, () => fetch(relay.url(crafted)).then((r) => r.status)));
  assert.ok(codes.every((c) => c === 404));
  assert.ok(Date.now() - started < 2_000, `took ${Date.now() - started}ms`); // was over 4s
  const lines = () => relay.log.split('\n').filter((l) => l.includes('GET /a//'));
  await until(async () => lines().length === 40, () => 'request log');
  assert.ok(lines().every((l) => l.length < 400), 'long paths are cut in the log');
});

test('DRY_RUN never asks for donations, even with a key set', { timeout: 30_000 }, async (t) => {
  const node = await startNode();
  const relay = await boot(t, node, { DRY_RUN: '1' });
  const address = '0x1a642f0E3c3aF545E7AcBD38b07251B3990914F1'; // of the test key
  const html = await (await fetch(relay.url('/'), { headers: { accept: 'text/html' } })).text();
  assert.match(html, /Donations are not accepted here/);
  const donate = await (await fetch(relay.url('/api/donate'))).text();
  const status = await (await fetch(relay.url('/api/status'))).text();
  for (const text of [html, donate, status]) {
    assert.ok(!text.toLowerCase().includes(address.toLowerCase()), text);
    assert.doesNotMatch(text, /Send native ETH/);
  }
  assert.equal(JSON.parse(donate).donationAddress, null);
});

test('a balance that was never read is null, not 0', { timeout: 30_000 }, async (t) => {
  const node = await startNode();
  node.down.add('eth_getBalance');
  const relay = await boot(t, node);
  const donate = await (await fetch(relay.url('/api/donate'))).json();
  const status = await (await fetch(relay.url('/api/status'))).json();
  assert.deepEqual([donate.balanceWei, donate.balanceEth], [null, null]);
  assert.deepEqual([status.relay.balanceWei, status.relay.balanceEth], [null, null]);
  assert.ok(donate.donationAddress);
});

test('claims arriving together cannot overfill the queue', { timeout: 30_000 }, async (t) => {
  const node = await startNode();
  const relay = await boot(t, node, { MAX_QUEUE: '2', RATE_MAX: '50' });
  let simulated = 0;
  node.onCall = async (method) => {
    if (method !== 'eth_estimateGas') return;
    if (++simulated > 10) await new Promise(() => {}); // the queue gets no further
    await new Promise((r) => setTimeout(r, 300)); // all ten are past the first check
  };
  const codes = await Promise.all(
    Array.from({ length: 10 }, (_, i) =>
      fetch(relay.url('/api/claim'), { method: 'POST', body: JSON.stringify(proofFor(i + 1)) }).then((r) => r.status))
  );
  assert.equal(codes.filter((c) => c === 202).length, 3, codes.join()); // one in progress, two waiting
  assert.equal(codes.filter((c) => c === 429).length, 7, codes.join());
});

test('a duplicate says whom the claim pays, and warns if the new proof names someone else', { timeout: 30_000 }, async (t) => {
  const node = await startNode();
  const relay = await boot(t, node, { RATE_MAX: '50' });
  const post = async (recipient) => {
    const body = JSON.stringify({ ...proofFor(1), recipient });
    return (await fetch(relay.url('/api/claim'), { method: 'POST', body })).json();
  };
  const [A, B] = ['0x' + '11'.repeat(20), '0x' + '33'.repeat(20)];
  let release;
  const held = new Promise((r) => (release = r));
  let simulations = 0;
  node.onCall = async (method) => {
    if (method === 'eth_estimateGas' && ++simulations > 1) await held; // keeps the claim queued
  };
  const first = await post(A);
  const check = (reply, state, warned) => {
    assert.deepEqual([reply.duplicate, reply.id, reply.state, reply.recipient, reply.statusUrl], [true, first.id, state, A, first.statusUrl]);
    if (warned) assert.match(reply.note, new RegExp(`NOT used.*${B}.*${A}`));
    else assert.equal(reply.note, undefined);
  };
  check(await post(A), 'queued', false);
  check(await post(B), 'queued', true);
  release();
  await until(async () => (await (await fetch(relay.url(first.statusUrl))).json()).state === 'mined', () => 'mined\n' + relay.log);
  check(await post(A), 'mined', false);
  check(await post(B), 'mined', true);
});

test('429 and 503 say when to try again, in the header too', { timeout: 30_000 }, async (t) => {
  const node = await startNode();
  const relay = await boot(t, node, { RATE_MAX: '1', RATE_WINDOW_MIN: '10' });
  const post = async (body) => {
    const res = await fetch(relay.url('/api/claim'), { method: 'POST', body });
    return { status: res.status, header: res.headers.get('retry-after'), json: await res.json() };
  };
  node.down.add('eth_call');
  const outage = await post(JSON.stringify(proofFor(1)));
  assert.deepEqual([outage.status, outage.header, outage.json.retryAfterSeconds], [503, '30', 30]);
  const bad = await post('{}');
  assert.deepEqual([bad.status, bad.header], [400, null]);
  const limited = await post('{}');
  assert.equal(limited.status, 429);
  assert.equal(limited.header, String(limited.json.retryAfterSeconds));
  assert.ok(Number(limited.header) > 500 && Number(limited.header) <= 601, limited.header);
});

test('the status of a refused resubmission shows the earlier tx that may still be mined', { timeout: 30_000 }, async (t) => {
  const node = await startNode();
  const id = '00000000-0000-4000-8000-000000000001';
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zkmist-refused-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dataDir, 'submissions.json'), JSON.stringify({
    totalGasSpentWei: '0',
    submissions: [{
      id, state: 'failed', refused: true, error: 'fees — this attempt was NOT submitted', nullifier: word(1n),
      recipient: AIRDROP_ADDRESS, txHash: null, txHashes: [word(2n), word(3n)], openNonce: '0', nonce: null,
    }],
  }));
  const relay = await boot(t, node, { DATA_DIR: dataDir });
  const rec = await (await fetch(relay.url('/api/claim/' + id))).json();
  assert.deepEqual([rec.state, rec.txHash], ['failed', word(3n)]);
  assert.match(rec.note, /may still be mined/);
});

test('the landing page leaves no unexplained placeholder', { timeout: 30_000 }, async (t) => {
  const relay = await boot(t, await startNode(), { DRY_RUN: '1' });
  const html = await (await fetch(relay.url('/'), { headers: { accept: 'text/html' } })).text();
  assert.doesNotMatch(html, /\$\{/);
  assert.match(html, /in place of <code>YOUR_RELAY_HOST<\/code>/);
});
