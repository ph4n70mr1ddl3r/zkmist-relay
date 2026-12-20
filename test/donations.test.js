// Unit tests for the donation ledger: dedup across restarts, persisted scan
// watermark, confirmations, and the transfer filter — fully mocked RPC
// (no network). Run: npm test

import test from 'node:test';
import assert from 'node:assert/strict';
import { DonationTracker } from '../src/donations.js';

const RELAY = '0x' + '44'.repeat(20);
const DONOR = '0x' + 'aa'.repeat(20);

/** Mock chain: donations are defined as { blockNumber, tx } entries. */
function makeChain(donations, head) {
  return {
    async getBlockNumber() {
      return BigInt(head);
    },
    async getBlock({ blockNumber }) {
      const txs = donations.filter((d) => d.blockNumber === Number(blockNumber)).map((d) => d.tx);
      return { transactions: txs };
    },
  };
}

function fakeStore() {
  return { data: { donations: [] }, scheduleSave() {}, flush() {} };
}

const noopLog = () => {};

function makeTracker(chain, store, { confirmations = 8, scanFrom = null } = {}) {
  return new DonationTracker({
    publicClient: chain,
    relayAddress: RELAY,
    store,
    confirmations,
    scanFrom,
    log: noopLog,
  });
}

test('donations are deduped across restarts — rescanning an old block never double-counts', async () => {
  const store = fakeStore();
  const donation = { hash: '0xtx1', from: DONOR, to: RELAY, value: 1_000_000_000_000n };
  const chain = makeChain([{ blockNumber: 102, tx: donation }], 105);

  const tracker = makeTracker(chain, store, { scanFrom: 100n });
  await tracker.pollOnce();
  assert.equal(store.data.donations.length, 1);
  assert.equal(store.data.lastScanned, 105, 'scan watermark must be persisted');

  // "Restart": a fresh tracker over the same store, same backfill window.
  const tracker2 = makeTracker(chain, store, { scanFrom: 100n });
  await tracker2.pollOnce();
  assert.equal(store.data.donations.length, 1, 'rescan must not duplicate the ledger entry');
  assert.deepEqual(tracker2.totals(), { totalWei: 1_000_000_000_000n, count: 1 });
});

test('legacy ledger without a persisted watermark: txHash dedup still prevents double-count', async () => {
  const store = fakeStore();
  store.data.donations = [
    // Pre-existing entry from an older run (no store.data.lastScanned present).
    { txHash: '0xtx1', from: DONOR, valueWei: '1000', blockNumber: 102, confirmed: true, seenAt: 'x' },
  ];
  const chain = makeChain([{ blockNumber: 102, tx: { hash: '0xtx1', from: DONOR, to: RELAY, value: 1000n } }], 105);
  const tracker = makeTracker(chain, store, { scanFrom: 100n });
  await tracker.pollOnce();
  assert.equal(store.data.donations.length, 1, 'already-recorded txHash must be skipped');
  assert.equal(store.data.lastScanned, 105);
});

test('donations confirm after N blocks', async () => {
  const store = fakeStore();
  const chain = makeChain([{ blockNumber: 100, tx: { hash: '0xtxc', from: DONOR, to: RELAY, value: 5n } }], 105);
  const tracker = makeTracker(chain, store, { confirmations: 8, scanFrom: 99n });
  await tracker.pollOnce();
  assert.equal(store.data.donations[0].confirmed, false, 'head 105 < 100 + 8');

  // Same store, later head: the watermark resumes at 105 and confirmations flip.
  const tracker2 = makeTracker(makeChain([], 108), store, { confirmations: 8 });
  await tracker2.pollOnce();
  assert.equal(store.data.donations[0].confirmed, true);
});

test('DONATION_SCAN_FROM is inclusive — a donation in the configured block itself is counted', async () => {
  const store = fakeStore();
  const chain = makeChain([{ blockNumber: 100, tx: { hash: '0xtxb', from: DONOR, to: RELAY, value: 3n } }], 100);
  const tracker = makeTracker(chain, store, { scanFrom: 100n });
  await tracker.pollOnce();
  assert.equal(store.data.donations.length, 1, 'the scanFrom block itself must be scanned (no off-by-one)');
  assert.equal(store.data.donations[0].txHash, '0xtxb');
  assert.equal(store.data.lastScanned, 100);
});

test('fresh live scan (no scanFrom): a donation mined in the boot head block is not missed', async () => {
  const store = fakeStore();
  const chain = makeChain([{ blockNumber: 100, tx: { hash: '0xtxh', from: DONOR, to: RELAY, value: 3n } }], 100);
  const tracker = makeTracker(chain, store);
  await tracker.pollOnce();
  assert.equal(store.data.donations.length, 1, 'the boot head block must be re-checked');
  assert.equal(store.data.lastScanned, 100);
});

test('stop() during an in-flight tick does not re-arm the poll timer', async () => {
  const store = fakeStore();
  const chain = {
    // Slow getBlockNumber: the first tick is IN FLIGHT when stop() lands.
    getBlockNumber: () => new Promise((res) => setTimeout(() => res(100n), 250)),
    getBlock: async () => ({ transactions: [] }),
  };
  const tracker = makeTracker(chain, store);
  tracker.start(50);
  await new Promise((r) => setTimeout(r, 50)); // tick is now pending on getBlockNumber
  tracker.stop();
  await new Promise((r) => setTimeout(r, 400)); // let the in-flight tick settle
  assert.equal(tracker.timer, null, 'an in-flight tick must NOT re-arm the timer after stop()');
});

test('tracker does not start in DRY_RUN even when a relay address exists (throwaway wallet)', () => {
  const store = fakeStore();
  const chain = {
    getBlockNumber: () => {
      throw new Error('tracker must not poll in dry-run');
    },
    getBlock: async () => ({ transactions: [] }),
  };
  const tracker = new DonationTracker({
    publicClient: chain,
    relayAddress: '0x' + '44'.repeat(20), // a key IS configured
    store,
    confirmations: 8,
    scanFrom: null,
    dryRun: true,
    log: noopLog,
  });
  tracker.start(50);
  assert.equal(tracker.timer, null, 'dry-run must not arm the donation poll timer');
});

test('only inbound positive-value transfers to the relay are recorded', async () => {
  const store = fakeStore();
  const txs = [
    { hash: '0xout', from: RELAY, to: DONOR, value: 5n }, // outgoing (relay paying gas)
    { hash: '0xself', from: DONOR, to: RELAY, value: 0n }, // zero value
    { hash: '0xother', from: DONOR, to: '0x' + 'bb'.repeat(20), value: 9n }, // other recipient
    { hash: '0xkeep', from: DONOR, to: RELAY, value: 7n }, // ✔ a real donation
  ];
  const chain = makeChain(txs.map((tx) => ({ blockNumber: 50, tx })), 51);
  const tracker = makeTracker(chain, store, { scanFrom: 49n });
  await tracker.pollOnce();
  assert.equal(store.data.donations.length, 1);
  assert.equal(store.data.donations[0].txHash, '0xkeep');
  assert.equal(store.data.donations[0].valueWei, '7');
});
