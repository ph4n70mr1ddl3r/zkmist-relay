// Unit tests for the donation ledger: dedup across restarts, persisted scan
// watermark, confirmations, and the transfer filter — fully mocked RPC
// (no network). Run: npm test

import test from 'node:test';
import assert from 'node:assert/strict';
import { TransactionReceiptNotFoundError } from 'viem';
import { DonationTracker } from '../src/donations.js';

const RELAY = '0x' + '44'.repeat(20);
const DONOR = '0x' + 'aa'.repeat(20);

/** Mock chain: donations are defined as { blockNumber, tx } entries. */
function makeChain(donations, head, failed = []) {
  return {
    async getBlockNumber() {
      return BigInt(head);
    },
    async getBlock({ blockNumber }) {
      const txs = donations.filter((d) => d.blockNumber === Number(blockNumber)).map((d) => d.tx);
      return { transactions: txs };
    },
    async getTransactionReceipt({ hash }) {
      return { status: failed.includes(hash) ? 'reverted' : 'success' };
    },
  };
}

function fakeStore() {
  return { data: { donations: [] }, scheduleSave() {}, flush() {} };
}

const noopLog = () => {};

function makeTracker(chain, store, { confirmations = 8, scanFrom = null, ...options } = {}) {
  return new DonationTracker({
    publicClient: chain,
    relayAddress: RELAY,
    store,
    confirmations,
    scanFrom,
    scanLagBlocks: 0n, // reads up to the head, unless a test is about the lag
    confirmMs: 0,
    log: noopLog,
    ...options,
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

test('a FAILED deposit that merely claims to send ETH is not a donation', async () => {
  const store = fakeStore();
  const tx = (hash, value) => ({ blockNumber: 100, tx: { hash, from: DONOR, to: RELAY, value } });
  const chain = makeChain([tx('0xforged', 10n ** 24n), tx('0xreal', 5n)], 100, ['0xforged']);
  const tracker = makeTracker(chain, store);
  await tracker.pollOnce();
  assert.deepEqual(tracker.totals(), { totalWei: 5n, count: 1 });
});

test('DONATION_SCAN_FROM works on a ledger that already has a watermark, without delaying live blocks', async () => {
  const store = fakeStore();
  const at = (blockNumber) => ({ blockNumber, tx: { hash: '0x' + blockNumber, from: DONOR, to: RELAY, value: 1n } });
  store.data.lastScanned = 200;
  const chain = makeChain([at(100), at(190), at(201)], 201);
  const tracker = makeTracker(chain, store, { scanFrom: 100n });
  await tracker.pollOnce();
  assert.ok(store.data.donations.some((d) => d.blockNumber === 201), 'live block scanned in the first tick');
  assert.equal(store.data.backfill.next, 148, 'backfill is capped per tick');

  const resumed = makeTracker(chain, store, { scanFrom: 100n }); // restart mid-backfill
  await resumed.pollOnce();
  await resumed.pollOnce();
  assert.deepEqual(store.data.donations.map((d) => d.blockNumber), [100, 190, 201], 'kept in block order');
  assert.deepEqual(resumed.list(1).map((d) => d.blockNumber), [201], 'newest first');
  assert.equal(store.data.backfill.next, 201);

  const again = makeTracker({ ...chain, getBlock: () => assert.fail('finished backfill must not rerun') }, store, { scanFrom: 100n });
  await again.pollOnce();
});

test('an RPC error mid-scan keeps the progress made so far', async () => {
  const store = fakeStore();
  store.data.lastScanned = 100;
  const chain = makeChain([], 120);
  const tracker = makeTracker(
    { ...chain, getBlock: async (a) => (a.blockNumber === 110n ? Promise.reject(new Error('blip')) : chain.getBlock(a)) },
    store
  );
  await assert.rejects(tracker.pollOnce(), /blip/);
  assert.equal(store.data.lastScanned, 108);
});

/** One donation mined in block 100, polled once; the test then changes `receipt` and the head. */
async function pendingDonation(options) {
  const store = fakeStore();
  const ctx = { store, head: 100, receipt: async () => ({ status: 'success', blockNumber: 100n }) };
  const chain = makeChain([{ blockNumber: 100, tx: { hash: '0xr', from: DONOR, to: RELAY, value: 5n } }], 100);
  ctx.tracker = new DonationTracker({
    publicClient: { ...chain, getBlockNumber: async () => BigInt(ctx.head), getTransactionReceipt: (a) => ctx.receipt(a) },
    relayAddress: RELAY, store, confirmations: 8, scanFrom: null, scanLagBlocks: 0n, confirmMs: 0, log: noopLog, ...options,
  });
  await ctx.tracker.pollOnce();
  assert.equal(store.data.donations.length, 1);
  return ctx;
}
const gone = async ({ hash }) => {
  throw new TransactionReceiptNotFoundError({ hash });
};

test('a donation removed by a reorg is never confirmed, and is dropped once it stays missing', async () => {
  const ctx = await pendingDonation({ dropMissingMs: 30 });
  ctx.head = 110;
  ctx.receipt = gone;
  await ctx.tracker.pollOnce();
  assert.equal(ctx.store.data.donations[0].confirmed, false, 'one miss may be a lagging node');
  await new Promise((r) => setTimeout(r, 40));
  await ctx.tracker.pollOnce();
  assert.deepEqual(ctx.tracker.totals(), { totalWei: 0n, count: 0 });
});

test('a missing receipt that comes back, or an RPC error, does not cost a donation', async () => {
  const ctx = await pendingDonation({ dropMissingMs: 0 });
  ctx.head = 110;
  ctx.receipt = async () => {
    throw new Error('rpc down');
  };
  await ctx.tracker.pollOnce();
  assert.equal(ctx.store.data.donations[0].confirmed, false);
  assert.equal(ctx.store.data.lastScanned, 110, 'the live scan goes on');
  ctx.receipt = async () => ({ status: 'success', blockNumber: 100n });
  await ctx.tracker.pollOnce();
  assert.equal(ctx.store.data.donations[0].confirmed, true);
});

test('a donation a reorg moved to a later block is confirmed from that block', async () => {
  const ctx = await pendingDonation();
  ctx.receipt = async () => ({ status: 'success', blockNumber: 105n });
  ctx.head = 110;
  await ctx.tracker.pollOnce();
  const [d] = ctx.store.data.donations;
  assert.deepEqual([d.blockNumber, d.confirmed], [105, false]);
  ctx.head = 113;
  await ctx.tracker.pollOnce();
  assert.equal(d.confirmed, true);
});

test('transfers below the minimum are not listed; one of exactly the minimum is', async () => {
  const tx = (hash, value) => ({ blockNumber: 10, tx: { hash, from: DONOR, to: RELAY, value } });
  const tracker = new DonationTracker({
    publicClient: makeChain([tx('0xdust', 99n), tx('0xok', 100n)], 10),
    relayAddress: RELAY, store: fakeStore(), confirmations: 8, scanFrom: null, scanLagBlocks: 0n, minValueWei: 100n, log: noopLog,
  });
  await tracker.pollOnce();
  assert.deepEqual(tracker.list().map((d) => d.txHash), ['0xok']);
});

test('fast blocks alone do not confirm a donation — it must also be old enough', async () => {
  const ctx = await pendingDonation({ confirmMs: 20_000 });
  const [d] = ctx.store.data.donations;
  ctx.head = 1_000;
  await ctx.tracker.pollOnce();
  assert.equal(d.confirmed, false);
  d.seenAt = new Date(Date.now() - 20_001).toISOString();
  await ctx.tracker.pollOnce();
  assert.equal(d.confirmed, true);
});

/** A chain that also serves the wallet's old balances and nonces; counts blocks read. */
function archiveChain(donations, head, spends = []) {
  const chain = makeChain(donations, head);
  const sum = (list, upTo) => list.filter((x) => x.blockNumber <= Number(upTo)).reduce((n, x) => n + x.tx.value, 0n);
  const c = {
    ...chain,
    read: 0,
    getBlock: (a) => (c.read++, chain.getBlock(a)),
    getBalance: async ({ blockNumber }) => 10n ** 18n + sum(donations, blockNumber) - sum(spends, blockNumber),
    getTransactionCount: async ({ blockNumber }) => spends.filter((s) => s.blockNumber <= Number(blockNumber)).length,
  };
  return c;
}
const at = (blockNumber, value = 5n) => ({ blockNumber, tx: { hash: '0x' + blockNumber, from: DONOR, to: RELAY, value } });

test('a gap of millions of blocks is caught up in one poll, and no donation in it is missed', async () => {
  const store = fakeStore();
  store.data.lastScanned = 1_000;
  const chain = archiveChain([at(1_001), at(6_000_000)], 6_000_500);
  const tracker = makeTracker(chain, store);
  while (await tracker.pollOnce());
  assert.deepEqual(store.data.donations.map((d) => d.blockNumber), [1_001, 6_000_000]);
  assert.equal(store.data.lastScanned, 6_000_500);
  assert.ok(chain.read <= 48, `read ${chain.read} blocks`);
});

test('a donation that was spent again within the range is not skipped', async () => {
  const store = fakeStore();
  store.data.lastScanned = 0;
  const tracker = makeTracker(archiveChain([at(500)], 1_000, [at(700)]), store); // same balance, other nonce
  while (await tracker.pollOnce());
  assert.deepEqual(store.data.donations.map((d) => d.blockNumber), [500]);
});

test('without old balances every block is read, and the scan does not pause until it has caught up', async () => {
  const store = fakeStore();
  store.data.lastScanned = 0;
  const tracker = makeTracker(makeChain([at(239)], 240), store, { scanFrom: 0n });
  tracker.start(300); // 10 polls' worth of blocks: 3s with pauses
  await new Promise((r) => setTimeout(r, 800));
  tracker.stop();
  assert.equal(store.data.lastScanned, 240);
  assert.equal(store.data.donations.length, 1);
});

test('a donation in a block that a reorg put in place of the newest one is not missed', async () => {
  for (const scanFrom of [null, 995n]) { // a backfill reaches up to the newest blocks too
    const store = fakeStore();
    const mined = [];
    const ctx = { head: 1_000 };
    const chain = { ...makeChain(mined, 0), getBlockNumber: async () => BigInt(ctx.head) };
    const tracker = makeTracker(chain, store, { scanFrom, scanLagBlocks: undefined }); // the default
    await tracker.pollOnce();
    mined.push(at(scanFrom ? 998 : 1_000)); // that block is replaced by one with a donation
    ctx.head = 1_010;
    assert.equal(await tracker.pollOnce(), false, 'does not poll without a pause for blocks it leaves alone');
    assert.equal(store.data.donations.length, 0, 'still too new');
    ctx.head = 1_030;
    await tracker.pollOnce();
    assert.deepEqual(store.data.donations.map((d) => d.txHash), [mined[0].tx.hash]);
  }
});

test('a restart before the first block is read does not skip any', async () => {
  const store = fakeStore();
  const chain = makeChain([at(1_003)], 1_000);
  await makeTracker(chain, store, { scanLagBlocks: undefined }).pollOnce();
  const later = { ...chain, getBlockNumber: async () => 1_030n };
  await makeTracker(later, store, { scanLagBlocks: undefined }).pollOnce();
  assert.deepEqual(store.data.donations.map((d) => d.blockNumber), [1_003]);
});
