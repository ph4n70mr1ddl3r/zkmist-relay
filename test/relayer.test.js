// Regression tests for the relayer queue engine, with fully mocked RPC
// clients (no network, no real keys). Locks in:
//   1. broadcast state (txHash) is persisted synchronously — crash-safety
//   2. rejected fee-bump replacements never leave a claim stuck in 'pending'
//   3. escalation stops as soon as the nullifier turns up claimed on-chain
//   4. happy path reaches 'mined' with gas accounting
// Run: npm test

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { keccak256, RpcRequestError, TransactionReceiptNotFoundError } from 'viem';
import { Relayer } from '../src/relayer.js';
import { JsonStore } from '../src/store.js';

const CLAIM = {
  proofHex: '0xab',
  nullifier: '0x' + '11'.repeat(32),
  recipient: '0x' + '22'.repeat(20),
  proofBytes: 1376,
  claimAmountWei: '10000000000000000000000',
};

/** Signer double: a distinct, deterministic "signed tx" per nonce + fee. */
const ACCOUNT = {
  address: '0x' + '33'.repeat(20),
  async signTransaction({ nonce, maxFeePerGas }) {
    return '0x' + (BigInt(nonce) * 1_000_000n + maxFeePerGas).toString(16).padStart(64, '0');
  },
};
/** Hash of the first tx the mocks produce: nonce 5, max fee 20 wei. */
const FIRST_HASH = keccak256(await ACCOUNT.signTransaction({ nonce: 5, maxFeePerGas: 20n }));

/** Store double that records HOW it was asked to save (debounced vs flush). */
function fakeStore() {
  const s = { data: { submissions: [] }, modes: [] };
  s.scheduleSave = () => s.modes.push('debounced');
  s.flush = () => s.modes.push('flush');
  return s;
}

/**
 * @param {object} opts
 * @param {boolean} opts.sendFailsAfterFirst  sendTransaction rejects on attempts ≥ 2
 * @param {'timeout'|'hang'|'receipt'} opts.receiptMode  getTransactionReceipt behavior
 * @param {number} opts.claimedAfter  isClaimed returns true from the Nth call on
 * @param {'success'|'reverted'} opts.receiptStatus  receipt status returned by 'receipt' mode
 */
function makeClients({ sendFailsAfterFirst = false, receiptMode = 'timeout', claimedAfter = Infinity, receiptStatus = 'success' }) {
  const counts = { send: 0, claimed: 0 };
  const walletClient = {
    async sendRawTransaction() {
      counts.send += 1;
      if (sendFailsAfterFirst && counts.send > 1) {
        throw new RpcRequestError({ body: {}, url: 'http://rpc', error: { code: -32000, message: 'nonce too low' } });
      }
      return '0xhash' + counts.send;
    },
  };
  const publicClient = {
    async readContract({ functionName }) {
      if (functionName === 'isClaimWindowOpen') return true;
      if (functionName === 'isClaimed') {
        counts.claimed += 1;
        return counts.claimed >= claimedAfter;
      }
      throw new Error('unexpected readContract: ' + functionName);
    },
    async estimateFeesPerGas() {
      return { maxFeePerGas: 20n, maxPriorityFeePerGas: 1n };
    },
    async estimateGas() {
      return 400_000n;
    },
    async getBalance() {
      return 10n ** 18n; // 1 ETH — passes the balance guard
    },
    async getTransactionCount() {
      return 5n;
    },
    async getTransactionReceipt({ hash }) {
      if (receiptMode === 'timeout') throw new TransactionReceiptNotFoundError({ hash });
      if (receiptMode === 'hang') return new Promise(() => {}); // never settles
      return {
        status: receiptStatus,
        transactionHash: '0xmined',
        blockNumber: 123n,
        gasUsed: 404_000n,
        effectiveGasPrice: 10n,
      };
    },
  };
  return { publicClient, walletClient, counts };
}

function makeRelayer(clients, store) {
  return new Relayer({
    publicClient: clients.publicClient,
    walletClient: clients.walletClient,
    account: ACCOUNT,
    config: { dryRun: false, minRelayBalanceWei: 0n },
    store,
    receiptTimeoutMs: 0, // look once, don't wait
  });
}

test('lifetime gas total survives record pruning (persisted running total)', async () => {
  const store = fakeStore();
  const clients = makeClients({ receiptMode: 'receipt' });
  clients.publicClient.getBlockNumber = async () => 200n;
  const relayer = makeRelayer(clients, store);
  relayer.confirmMs = 0; // deep enough is enough here

  // Just above MAX_PERSISTED_RECORDS (1000): the oldest mined records get
  // pruned once they are confirmed, but every tx's gas must stay in the lifetime total.
  const N = 1005;
  for (let i = 1; i <= N; i++) {
    relayer.enqueue(
      { ...CLAIM, nullifier: '0x' + BigInt(i).toString(16).padStart(64, '0') },
      '0xdead',
      { gasEstimate: 404_000n }
    );
  }
  await until(() => relayer.stats().queued === 0 && relayer.stats().pending === 0, 10_000);
  assert.equal(relayer.stats().mined, N, 'a reorg could still undo these, so none is dropped yet');
  await relayer.reconcileAll();

  assert.equal(relayer.stats().mined, 1000, 'records pruned down to the cap');
  assert.equal(
    relayer.stats().gasSpentWei,
    (404_000n * 10n * BigInt(N)).toString(),
    'gas total must count ALL txs ever mined, not just surviving records'
  );
  assert.equal(
    store.data.totalGasSpentWei,
    (404_000n * 10n * BigInt(N)).toString(),
    'lifetime total must be persisted, not recomputed from records'
  );
});

/**
 * Client double for the transient-failure tests: fee estimation always
 * falls back to getBlock (which fails `failBlockTimes` times), balance
 * lookups fail `failBalanceTimes` times, nonce lookups fail
 * `failNonceTimes` times — each once per call, then recover.
 */
function makeFlakyClients({ failBlockTimes = 0, failBalanceTimes = 0, failNonceTimes = 0 }) {
  const counts = { send: 0, block: 0, balance: 0, nonce: 0 };
  const flaky = (budget, label) => async () => {
    if (budget.value > 0) {
      budget.value -= 1;
      throw new Error('flaky ' + label + ' blip');
    }
  };
  const blockBudget = { value: failBlockTimes };
  const balanceBudget = { value: failBalanceTimes };
  const nonceBudget = { value: failNonceTimes };
  const publicClient = {
    async readContract({ functionName }) {
      if (functionName === 'isClaimWindowOpen') return true;
      if (functionName === 'isClaimed') return false;
      throw new Error('unexpected readContract: ' + functionName);
    },
    async estimateFeesPerGas() {
      throw new Error('fees endpoint down'); // forces the getBlock fallback
    },
    async getBlock() {
      counts.block += 1;
      await flaky(blockBudget, 'getBlock')();
      return { baseFeePerGas: 1_000n };
    },
    async estimateGas() {
      return 400_000n;
    },
    async getBalance() {
      counts.balance += 1;
      await flaky(balanceBudget, 'getBalance')();
      return 10n ** 18n;
    },
    async getTransactionCount() {
      counts.nonce += 1;
      await flaky(nonceBudget, 'getTransactionCount')();
      return 5n;
    },
    async getTransactionReceipt() {
      return {
        status: 'success',
        transactionHash: '0xmined',
        blockNumber: 123n,
        gasUsed: 404_000n,
        effectiveGasPrice: 10n,
      };
    },
  };
  const walletClient = {
    async sendRawTransaction() {
      counts.send += 1;
      return '0xhash' + counts.send;
    },
  };
  return { publicClient, walletClient, counts };
}

async function until(fn, ms = 3000) {
  const deadline = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > deadline) throw new Error('condition not met within timeout');
    await new Promise((r) => setTimeout(r, 5));
  }
}

test('transient RPC blips are retried — one flaky fee/balance/nonce read does not fail the claim', async () => {
  const store = fakeStore();
  const clients = makeFlakyClients({ failBlockTimes: 1, failBalanceTimes: 1, failNonceTimes: 1 });
  const relayer = makeRelayer(clients, store);

  const rec = relayer.enqueue(CLAIM, '0xdead', { gasEstimate: 404_000n });
  await until(() => rec.state === 'mined', 15_000);

  assert.equal(rec.state, 'mined', 'a single blip per read must be retried away');
  assert.equal(clients.counts.send, 1);
  assert.equal(clients.counts.block, 2, 'getBlock was retried once after the blip');
  assert.equal(clients.counts.balance, 2);
  assert.equal(clients.counts.nonce, 2);
});

test('persistent RPC failure before broadcast fails the claim with a resubmit-friendly error, nothing sent', { timeout: 20_000 }, async () => {
  const store = fakeStore();
  // Every fee-fallback getBlock call fails → retries exhaust → #failTransient.
  const clients = makeFlakyClients({ failBlockTimes: Number.POSITIVE_INFINITY });
  const relayer = makeRelayer(clients, store);

  const rec = relayer.enqueue(CLAIM, '0xdead', { gasEstimate: 404_000n });
  await until(() => rec.state === 'failed', 15_000);

  assert.equal(rec.state, 'failed');
  assert.ok(rec.error.includes('NOT submitted'), 'claimant must be told nothing was broadcast: ' + rec.error);
  assert.ok(rec.error.includes('resubmit'), 'claimant must be told how to proceed: ' + rec.error);
  assert.ok(!rec.error.includes('internal relay error'), 'must not surface as an opaque internal error');
  assert.equal(clients.counts.send, 0, 'no tx may be broadcast when the RPC is down');
});

test('broadcast state (txHash) is flushed to disk synchronously, before the receipt wait', async () => {
  const store = fakeStore();
  const clients = makeClients({ receiptMode: 'hang' }); // never finalizes
  const relayer = makeRelayer(clients, store);

  const rec = relayer.enqueue(CLAIM, '0xdead', { gasEstimate: 404_000n });
  await until(() => rec.state === 'pending');

  assert.equal(rec.txHash, FIRST_HASH);
  assert.ok(store.modes.includes('flush'), 'expected a synchronous flush right after broadcast');
  const persisted = store.data.submissions.find((r) => r.id === rec.id);
  assert.equal(persisted.state, 'pending');
  assert.equal(persisted.txHash, FIRST_HASH);
});

test('rejected fee-bump replacements never leave a claim stuck in pending', async () => {
  const store = fakeStore();
  const clients = makeClients({ sendFailsAfterFirst: true, receiptMode: 'timeout' });
  const relayer = makeRelayer(clients, store);

  const rec = relayer.enqueue(CLAIM, '0xdead', { gasEstimate: 404_000n });
  await until(() => ['unknown', 'failed'].includes(rec.state));

  assert.equal(rec.state, 'unknown');
  assert.ok(rec.error.includes('keeps checking'), 'error must tell the claimant what happens next');
  assert.equal(clients.counts.send, 4, 'initial send + 3 rejected bumps, then stop');
});

test('escalation stops immediately once the nullifier is claimed on-chain', async () => {
  const store = fakeStore();
  // claimedAfter=2: pre-flight isClaimed (call 1) → false; the post-timeout
  // check (call 2) → true, simulating the original same-nonce tx having mined.
  const clients = makeClients({ receiptMode: 'timeout', claimedAfter: 2 });
  const relayer = makeRelayer(clients, store);

  const rec = relayer.enqueue(CLAIM, '0xdead', { gasEstimate: 404_000n });
  await until(() => ['unknown', 'failed'].includes(rec.state));

  assert.equal(rec.state, 'unknown');
  assert.ok(rec.error.includes('claimed on-chain'));
  assert.equal(clients.counts.send, 1, 'no gas wasted on doomed same-nonce replacements');
});

test('happy path: claim reaches mined with gas accounting and synchronous persistence', async () => {
  const store = fakeStore();
  const clients = makeClients({ receiptMode: 'receipt' });
  const relayer = makeRelayer(clients, store);

  const rec = relayer.enqueue(CLAIM, '0xdead', { gasEstimate: 404_000n });
  await until(() => rec.state === 'mined');

  assert.equal(rec.txHash, '0xmined');
  assert.equal(rec.gasUsed, '404000');
  assert.equal(relayer.stats().mined, 1);
  assert.equal(relayer.stats().gasSpentWei, (404_000n * 10n).toString());
  assert.ok(store.modes.filter((m) => m === 'flush').length >= 2, 'flush at broadcast + finalize');
});

test('on-chain reverted txs burn real gas — failed records count it in gasSpentWei', async () => {
  const store = fakeStore();
  const clients = makeClients({ receiptMode: 'receipt', receiptStatus: 'reverted' });
  const relayer = makeRelayer(clients, store);

  const rec = relayer.enqueue(CLAIM, '0xdead', { gasEstimate: 404_000n });
  await until(() => rec.state === 'failed');

  assert.equal(rec.gasUsed, '404000');
  assert.equal(relayer.stats().gasSpentWei, (404_000n * 10n).toString(), 'burned gas must be accounted');
  assert.ok(rec.error.includes('claim race'), 'error explains the plausible cause');
});

test('records survive a REAL JsonStore round-trip (JSON-safe) across a restart', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zkmist-relay-test-'));
  const file = path.join(dir, 'submissions.json');
  try {
    const store = new JsonStore(file, { submissions: [] });
    const clients = makeClients({ receiptMode: 'receipt' });
    const relayer = makeRelayer(clients, store);

    const rec = relayer.enqueue(CLAIM, '0xdead', { gasEstimate: 404_000n });
    await until(() => rec.state === 'mined'); // finalize flushes synchronously

    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const persisted = raw.submissions.find((r) => r.id === rec.id);
    assert.equal(persisted.state, 'mined');
    assert.equal(persisted.txHash, '0xmined');
    assert.equal(typeof persisted.nonce, 'string', 'nonce must be JSON-safe (bigint would break persistence)');

    // "Restart": reload from disk; ledger + dedup map + gas accounting must survive.
    const store2 = new JsonStore(file, { submissions: [] });
    const relayer2 = makeRelayer(clients, store2);
    assert.equal(relayer2.findByNullifier(CLAIM.nullifier).id, rec.id);
    assert.equal(relayer2.stats().gasSpentWei, (404_000n * 10n).toString());
    assert.equal(relayer2.stats().mined, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('race guard: a live (queued/pending) record blocks a second enqueue of the same nullifier', async () => {
  const store = fakeStore();
  const clients = makeClients({ receiptMode: 'hang' }); // keeps the record in-flight
  const relayer = makeRelayer(clients, store);

  const rec = relayer.enqueue(CLAIM, '0xdead', { gasEstimate: 404_000n });
  assert.throws(
    () => relayer.enqueue(CLAIM, '0xdead', { gasEstimate: 404_000n }),
    (e) => e.code === 'DUPLICATE_IN_FLIGHT' && e.existingId === rec.id,
    'concurrent duplicate enqueue must be rejected while the first is queued/pending'
  );

  // Terminal state → resubmission is allowed again.
  const relayer2 = makeRelayer(makeClients({ receiptMode: 'receipt', receiptStatus: 'reverted' }), fakeStore());
  const r1 = relayer2.enqueue(CLAIM, '0xdead', { gasEstimate: 404_000n });
  await until(() => r1.state === 'failed');
  const r2 = relayer2.enqueue(CLAIM, '0xdead', { gasEstimate: 404_000n }); // must not throw
  assert.notEqual(r1.id, r2.id, 'resubmission after a terminal state creates a fresh record');
});

test('markSuperseded points the old record at its replacement and persists the link', async () => {
  const store = fakeStore();
  const relayer = makeRelayer(makeClients({ receiptMode: 'receipt', receiptStatus: 'reverted' }), store);

  const r1 = relayer.enqueue(CLAIM, '0xdead', { gasEstimate: 404_000n });
  await until(() => r1.state === 'failed');
  const r2 = relayer.enqueue(CLAIM, '0xdead', { gasEstimate: 404_000n });
  await until(() => r2.state === 'failed');

  relayer.markSuperseded(r1.id, r2.id);
  assert.equal(relayer.getRecord(r1.id).supersededBy, r2.id);
  assert.equal(
    store.data.submissions.find((r) => r.id === r1.id).supersededBy,
    r2.id,
    'link must be persisted so it survives a restart'
  );
  relayer.markSuperseded(r2.id, r2.id); // no-op self-link
  assert.equal(relayer.getRecord(r2.id).supersededBy, undefined);
});
