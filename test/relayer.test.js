// Regression tests for the relayer queue engine, with fully mocked RPC
// clients (no network, no real keys). Locks in:
//   1. broadcast state (txHash) is persisted synchronously — crash-safety
//   2. rejected fee-bump replacements never leave a claim stuck in 'pending'
//   3. escalation stops as soon as the nullifier turns up claimed on-chain
//   4. happy path reaches 'mined' with gas accounting
// Run: npm test

import test from 'node:test';
import assert from 'node:assert/strict';
import { Relayer } from '../src/relayer.js';

const CLAIM = {
  proofHex: '0xab',
  nullifier: '0x' + '11'.repeat(32),
  recipient: '0x' + '22'.repeat(20),
  proofBytes: 1376,
  claimAmountWei: '10000000000000000000000',
};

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
 * @param {'timeout'|'hang'|'receipt'} opts.receiptMode  waitForTransactionReceipt behavior
 * @param {number} opts.claimedAfter  isClaimed returns true from the Nth call on
 */
function makeClients({ sendFailsAfterFirst = false, receiptMode = 'timeout', claimedAfter = Infinity }) {
  const counts = { send: 0, claimed: 0 };
  const walletClient = {
    async sendTransaction() {
      counts.send += 1;
      if (sendFailsAfterFirst && counts.send > 1) throw new Error('nonce too low: already mined');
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
    async waitForTransactionReceipt() {
      if (receiptMode === 'timeout') throw new Error('wait for transaction timed out');
      if (receiptMode === 'hang') return new Promise(() => {}); // never settles
      return {
        status: 'success',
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
    account: { address: '0x' + '33'.repeat(20) },
    config: { dryRun: false, minRelayBalanceWei: 0n },
    store,
  });
}

async function until(fn, ms = 3000) {
  const deadline = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > deadline) throw new Error('condition not met within timeout');
    await new Promise((r) => setTimeout(r, 5));
  }
}

test('broadcast state (txHash) is flushed to disk synchronously, before the receipt wait', async () => {
  const store = fakeStore();
  const clients = makeClients({ receiptMode: 'hang' }); // never finalizes
  const relayer = makeRelayer(clients, store);

  const rec = relayer.enqueue(CLAIM, '0xdead', { gasEstimate: 404_000n });
  await until(() => rec.state === 'pending');

  assert.equal(rec.txHash, '0xhash1');
  assert.ok(store.modes.includes('flush'), 'expected a synchronous flush right after broadcast');
  const persisted = store.data.submissions.find((r) => r.id === rec.id);
  assert.equal(persisted.state, 'pending');
  assert.equal(persisted.txHash, '0xhash1');
});

test('rejected fee-bump replacements never leave a claim stuck in pending', async () => {
  const store = fakeStore();
  const clients = makeClients({ sendFailsAfterFirst: true, receiptMode: 'timeout' });
  const relayer = makeRelayer(clients, store);

  const rec = relayer.enqueue(CLAIM, '0xdead', { gasEstimate: 404_000n });
  await until(() => ['unknown', 'failed'].includes(rec.state));

  assert.equal(rec.state, 'unknown');
  assert.ok(rec.error.includes('isClaimed'), 'error must tell the claimant how to resolve it');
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
