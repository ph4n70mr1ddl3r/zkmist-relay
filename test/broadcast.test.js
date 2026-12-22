// Regression tests for broadcast safety: one claim must never have live txs at
// two nonces, and nothing is broadcast on unverified grounds. Mocked RPC, but
// real signing, so nonces are read back from the actual signed txs.
// Run: npm test

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  keccak256, parseTransaction, RpcRequestError, HttpRequestError, TimeoutError, TransactionReceiptNotFoundError,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { Relayer } from '../src/relayer.js';

const ACCOUNT = privateKeyToAccount('0x' + '01'.repeat(32));
const CLAIM = { nullifier: '0x' + '11'.repeat(32), recipient: '0x' + '22'.repeat(20), proofBytes: 1376 };
const OTHER = { ...CLAIM, nullifier: '0x' + '12'.repeat(32) };
const SIM = { gasEstimate: 404_000n };

const rpcError = (message, code = -32000) =>
  new RpcRequestError({ body: {}, url: 'http://rpc', error: { code, message } });

/** Chain double. `sent` collects every raw tx; override any method per test. */
function setup({ submissions = [], ...overrides } = {}) {
  // overrides: publicClient, send, config, receiptTimeoutMs
  const chain = { latest: 5, claimed: false, sent: [], calls: [] };
  const store = { data: { submissions, totalGasSpentWei: '0' }, scheduleSave() {}, flush() {} };
  const publicClient = {
    readContract: async ({ functionName }) => {
      chain.calls.push(functionName);
      return functionName === 'isClaimWindowOpen' ? true : chain.claimed;
    },
    estimateFeesPerGas: async () => ({ maxFeePerGas: 1_000n, maxPriorityFeePerGas: 10n }),
    estimateGas: async () => 404_000n,
    getBalance: async () => 10n ** 18n,
    // viem takes ONE object; a bare address reaches the node as "Invalid params".
    getTransactionCount: async (args) => {
      assert.equal(args?.address, ACCOUNT.address, 'getTransactionCount must be called with { address }');
      return args.blockTag === 'pending' ? chain.latest + chain.sent.length : chain.latest;
    },
    getTransactionReceipt: async ({ hash }) => {
      throw new TransactionReceiptNotFoundError({ hash });
    },
    ...overrides.publicClient,
  };
  const send = overrides.send ?? (async () => {});
  const walletClient = {
    sendRawTransaction: async ({ serializedTransaction }) => {
      chain.sent.push(serializedTransaction);
      await send(serializedTransaction, chain, store);
    },
  };
  const relayer = new Relayer({
    publicClient,
    walletClient,
    account: ACCOUNT,
    config: { dryRun: false, minRelayBalanceWei: 0n, ...overrides.config },
    store,
    receiptTimeoutMs: overrides.receiptTimeoutMs ?? 0, // default: look once, don't wait
    spentConfirmMs: 30,
  });
  return { relayer, chain, store };
}

const nonces = (chain) => [...new Set(chain.sent.map((raw) => parseTransaction(raw).nonce))];
const receipt = (hash) => ({
  status: 'success',
  transactionHash: hash,
  blockNumber: 1n,
  gasUsed: 404_000n,
  effectiveGasPrice: 10n,
});

async function settled(rec, ms = 8_000) {
  const deadline = Date.now() + ms;
  while (rec.state === 'queued' || rec.state === 'pending') {
    if (Date.now() > deadline) throw new Error('claim did not settle: ' + rec.state);
    await new Promise((r) => setTimeout(r, 5));
  }
  return rec;
}

test('the signed tx and its hash are persisted BEFORE it is sent', async () => {
  let persisted;
  const { relayer, chain } = setup({
    send: async (raw, _chain, store) => {
      persisted ??= structuredClone(store.data.submissions[0]);
    },
    publicClient: { getTransactionReceipt: async ({ hash }) => receipt(hash) },
  });
  const rec = await settled(relayer.enqueue(CLAIM, '0xdead', SIM));
  assert.equal(persisted.state, 'pending');
  assert.equal(persisted.rawTx, chain.sent[0]);
  assert.equal(persisted.txHash, keccak256(chain.sent[0]));
  assert.equal(rec.state, 'mined');
  assert.equal(rec.rawTx, null, 'raw tx is dropped once settled');
});

for (const [name, error] of [
  ['timeout', new TimeoutError({ body: {}, url: 'http://rpc' })],
  ['HTTP 502', new HttpRequestError({ body: {}, url: 'http://rpc', status: 502 })],
  ['internal RPC error', rpcError('upstream error', -32603)],
  ['already known', rpcError('already known')],
]) {
  test(`send error "${name}" may mean the tx was accepted — it is tracked, not failed`, async () => {
    const { relayer, chain } = setup({
      send: async () => {
        throw error;
      },
      publicClient: { getTransactionReceipt: async ({ hash }) => receipt(hash) },
    });
    const rec = await settled(relayer.enqueue(CLAIM, '0xdead', SIM));
    assert.equal(rec.state, 'mined');
    assert.equal(rec.txHash, keccak256(chain.sent[0]));
  });
}

test('a tx the node definitely refused fails the claim without a phantom hash', async () => {
  const { relayer, chain } = setup({
    send: async () => {
      throw rpcError('insufficient funds for gas * price + value');
    },
  });
  const rec = await settled(relayer.enqueue(CLAIM, '0xdead', SIM));
  assert.equal(rec.state, 'failed');
  assert.equal(rec.txHash, null);
  assert.equal(rec.openNonce, null);
  assert.equal(chain.sent.length, 1);
});

test('resubmitting an unknown claim reuses its nonce, so only one tx can be mined', async () => {
  const { relayer, chain } = setup();
  const first = await settled(relayer.enqueue(CLAIM, '0xdead', SIM));
  assert.equal(first.state, 'unknown');
  const second = await settled(relayer.enqueue(CLAIM, '0xdead', SIM));
  assert.notEqual(second.id, first.id);
  assert.equal(chain.sent.length, 8, 'both attempts broadcast');
  assert.deepEqual(nonces(chain), [5]);
});

test('the open nonce survives an attempt that failed before broadcasting', async () => {
  let balance = 10n ** 18n;
  const { relayer, chain } = setup({ publicClient: { getBalance: async () => balance } });
  await settled(relayer.enqueue(CLAIM, '0xdead', SIM));
  balance = 0n;
  const broke = await settled(relayer.enqueue(CLAIM, '0xdead', SIM));
  assert.equal(broke.needsDonations, true);
  balance = 10n ** 18n;
  await settled(relayer.enqueue(CLAIM, '0xdead', SIM));
  assert.deepEqual(nonces(chain), [5]);
});

test('once the old nonce is spent by something else, a resubmission gets a fresh one', async () => {
  const { relayer, chain } = setup();
  await settled(relayer.enqueue(CLAIM, '0xdead', SIM));
  chain.sent.length = 0;
  chain.latest = 6; // nonce 5 was mined, and the claim is still unclaimed
  await settled(relayer.enqueue(CLAIM, '0xdead', SIM));
  assert.deepEqual(nonces(chain), [6]);
});

test('spent-nonce check happens before the isClaimed check (no gap for the old tx to land in)', async () => {
  const { relayer, chain } = setup({
    publicClient: {
      getTransactionCount: async () => {
        chain.calls.push('nonce');
        return chain.latest;
      },
    },
  });
  await settled(relayer.enqueue(CLAIM, '0xdead', SIM));
  chain.calls.length = 0;
  await settled(relayer.enqueue(CLAIM, '0xdead', SIM));
  assert.ok(chain.calls.indexOf('nonce') < chain.calls.indexOf('isClaimed'), chain.calls.join());
});

for (const method of ['isClaimWindowOpen', 'isClaimed', 'estimateGas']) {
  test(`nothing is broadcast when ${method} cannot be verified`, async () => {
    const down = async () => {
      throw new HttpRequestError({ body: {}, url: 'http://rpc', status: 500 });
    };
    const { relayer, chain } = setup({
      publicClient:
        method === 'estimateGas'
          ? { estimateGas: down }
          : { readContract: async ({ functionName }) => (functionName === method ? down() : functionName === 'isClaimWindowOpen') },
    });
    const rec = await settled(relayer.enqueue(CLAIM, '0xdead', SIM));
    assert.equal(rec.state, 'failed');
    assert.ok(rec.error.includes('NOT submitted'), rec.error);
    assert.equal(chain.sent.length, 0);
  });
}

test('simulate(): a revert is a verdict on the claim, an RPC failure throws', async () => {
  const claim = { ...CLAIM, proofHex: '0xab' };
  const fail = (e) =>
    setup({ publicClient: { estimateGas: async () => { throw e; } } }).relayer.simulate(claim);
  const verdict = await fail(rpcError('execution reverted: Invalid proof', 3));
  assert.equal(verdict.ok, false);
  assert.ok(verdict.reason.includes('invalid proof'));
  await assert.rejects(fail(new HttpRequestError({ body: {}, url: 'http://rpc', status: 500 })));
});

const saved = (id, state, extra = {}) => ({ ...CLAIM, id, state, calldata: '0xdead', nonce: null, txHash: null, ...extra });

test('restart: an old failed attempt never hides a newer live or mined one', () => {
  for (const [states, winner] of [
    [['failed', 'pending'], 1],
    [['unknown', 'mined'], 1],
    [['mined', 'failed'], 0],
    [['failed', 'unknown'], 1],
  ]) {
    const { relayer } = setup({ submissions: states.map((s, i) => saved(String(i), s)) });
    assert.equal(relayer.findByNullifier(CLAIM.nullifier).id, String(winner), states.join(' → '));
  }
});

test('restart: an unknown claim from an older ledger still keeps its nonce', async () => {
  const { relayer, chain } = setup({ submissions: [saved('old', 'unknown', { nonce: '5', txHash: '0xaa' })] });
  await settled(relayer.enqueue(CLAIM, '0xdead', SIM));
  assert.deepEqual(nonces(chain), [5]);
});

test('restart: an interrupted tx is re-sent unchanged and settled before the queue moves', async () => {
  const rawTx = await ACCOUNT.signTransaction({
    type: 'eip1559', chainId: 8453, to: CLAIM.recipient, data: '0xdead', gas: 500_000n,
    maxFeePerGas: 1_000n, maxPriorityFeePerGas: 10n, nonce: 5,
  });
  const txHash = keccak256(rawTx);
  let sentDuringRecovery;
  const { relayer, chain } = setup({
    submissions: [
      saved('a', 'pending', { rawTx, txHash, nonce: '5', openNonce: '5' }),
      saved('b', 'queued', { ...OTHER, openNonce: null }),
    ],
    publicClient: {
      getTransactionReceipt: async ({ hash }) => {
        if (hash === txHash && sentDuringRecovery === undefined) {
          await new Promise((r) => setTimeout(r, 100)); // ample time for 'b' to jump ahead
          sentDuringRecovery = chain.sent.length;
        }
        return receipt(hash);
      },
    },
  });
  relayer.start();
  assert.equal((await settled(relayer.getRecord('b'))).state, 'mined');
  assert.equal(relayer.getRecord('a').state, 'mined');
  assert.equal(chain.sent[0], rawTx, 'identical bytes, sent first');
  assert.equal(sentDuringRecovery, 1, 'the queue must wait for recovery');
  assert.deepEqual(chain.sent.map((r) => parseTransaction(r).nonce), [5, 6]);
});

test('restart: an interrupted tx is NOT re-sent if the claim landed another way', async () => {
  const { relayer, chain } = setup({
    submissions: [saved('a', 'pending', { rawTx: '0x02', txHash: '0xaa', nonce: '5', openNonce: '5' })],
  });
  chain.claimed = true;
  relayer.start();
  assert.equal((await settled(relayer.getRecord('a'))).state, 'unknown');
  assert.equal(chain.sent.length, 0);
});

/** A setup whose receipts come from `mined`: hash → receipt. */
function withReceipts(options = {}) {
  const mined = new Map();
  const ctx = setup({
    ...options,
    publicClient: {
      getTransactionReceipt: async ({ hash }) => {
        if (mined.has(hash)) return mined.get(hash);
        throw new TransactionReceiptNotFoundError({ hash });
      },
      ...options.publicClient,
    },
  });
  return { ...ctx, mined };
}
const GAS = 404_000n * 10n;
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

test('an RPC error while waiting for a receipt does not trigger a fee bump', async () => {
  let polls = 0;
  const { relayer, chain } = setup({
    receiptTimeoutMs: 5_000,
    publicClient: {
      getTransactionReceipt: async ({ hash }) => {
        if (++polls === 1) throw new HttpRequestError({ body: {}, url: 'http://rpc', status: 502 });
        return receipt(hash);
      },
    },
  });
  const rec = await settled(relayer.enqueue(CLAIM, '0xdead', SIM));
  assert.equal(rec.state, 'mined');
  assert.equal(chain.sent.length, 1);
});

test('an earlier same-nonce tx that lands during escalation is recognized as mined', async () => {
  const { relayer, chain, mined } = withReceipts({
    send: async (raw, c) => {
      if (c.sent.length === 2) mined.set(keccak256(c.sent[0]), receipt(keccak256(c.sent[0])));
    },
  });
  const rec = await settled(relayer.enqueue(CLAIM, '0xdead', SIM));
  assert.equal(rec.state, 'mined');
  assert.equal(rec.txHash, keccak256(chain.sent[0]));
});

test('unknown → mined once the tx lands late, with its gas counted exactly once', async () => {
  const { relayer, chain, mined } = withReceipts();
  const rec = await settled(relayer.enqueue(CLAIM, '0xdead', SIM));
  assert.equal(rec.state, 'unknown');
  await relayer.reconcileAll();
  assert.equal(rec.state, 'unknown', 'nothing landed yet');
  const hash = keccak256(chain.sent[1]);
  mined.set(hash, receipt(hash));
  await Promise.all([relayer.reconcileAll(), relayer.reconcile(rec), relayer.reconcile(rec)]);
  assert.equal(rec.state, 'mined');
  assert.equal(rec.txHash, hash);
  assert.equal(rec.error, null);
  assert.equal(relayer.stats().gasSpentWei, GAS.toString());
});

for (const [claimed, message] of [[false, 'please resubmit'], [true, 'another route']]) {
  test(`unknown → failed once its nonce went to another tx (claimed elsewhere: ${claimed})`, async () => {
    const { relayer, chain } = withReceipts();
    const rec = await settled(relayer.enqueue(CLAIM, '0xdead', SIM));
    chain.latest = 6;
    chain.claimed = claimed;
    await relayer.reconcileAll();
    await relayer.reconcile(rec);
    assert.equal(rec.state, 'unknown', 'a single look may be a lagging node');
    await pause(40);
    await relayer.reconcileAll();
    assert.equal(rec.state, 'failed');
    assert.ok(rec.error.includes(message), rec.error);
    assert.equal(rec.openNonce, null);
  });
}

test('an unreachable RPC never settles an unknown claim', async () => {
  let down = false;
  const { relayer, chain } = setup({
    publicClient: {
      getTransactionReceipt: async ({ hash }) => {
        if (down) throw new HttpRequestError({ body: {}, url: 'http://rpc', status: 500 });
        throw new TransactionReceiptNotFoundError({ hash });
      },
    },
  });
  const rec = await settled(relayer.enqueue(CLAIM, '0xdead', SIM));
  down = true;
  chain.latest = 6;
  await relayer.reconcileAll();
  await pause(40);
  await relayer.reconcileAll();
  assert.equal(rec.state, 'unknown');
});

test('resubmission finds that the original tx landed: mined, nothing re-sent, gas counted once', async () => {
  const { relayer, chain, mined } = withReceipts();
  const first = await settled(relayer.enqueue(CLAIM, '0xdead', SIM));
  const sent = chain.sent.length;
  const hash = keccak256(chain.sent[0]);
  mined.set(hash, receipt(hash));
  chain.latest = 6;
  chain.claimed = true;
  const second = await settled(relayer.enqueue(CLAIM, '0xdead', SIM));
  await relayer.reconcileAll();
  assert.equal(second.state, 'mined');
  assert.equal(second.txHash, hash);
  assert.equal(first.state, 'unknown', 'superseded record is left to its replacement');
  assert.equal(chain.sent.length, sent);
  assert.equal(relayer.stats().gasSpentWei, GAS.toString());
  assert.throws(() => relayer.enqueue(CLAIM, '0xdead', SIM), { code: 'DUPLICATE_IN_FLIGHT' });
});

test('gas total includes the L1 data fee Base charges on top', async () => {
  const { relayer } = setup({
    publicClient: { getTransactionReceipt: async ({ hash }) => ({ ...receipt(hash), l1Fee: 77n }) },
  });
  await settled(relayer.enqueue(CLAIM, '0xdead', SIM));
  assert.equal(relayer.stats().gasSpentWei, (GAS + 77n).toString());
});

test('fee cap: bumps never exceed it, and a claim is refused when the network costs more', async () => {
  const capped = setup({ config: { maxFeePerGasWei: 1_200n } });
  await settled(capped.relayer.enqueue(CLAIM, '0xdead', SIM));
  assert.deepEqual(capped.chain.sent.map((r) => parseTransaction(r).maxFeePerGas), [1_000n, 1_200n, 1_200n, 1_200n]);

  const refused = setup({ config: { maxFeePerGasWei: 999n } });
  const rec = await settled(refused.relayer.enqueue(CLAIM, '0xdead', SIM));
  assert.equal(rec.state, 'failed');
  assert.ok(rec.error.includes('NOT submitted'), rec.error);
  assert.equal(refused.chain.sent.length, 0);
});

test('an unread balance is not reported as empty', async () => {
  let fail = true;
  const { relayer } = setup({
    config: { minRelayBalanceWei: 1n },
    publicClient: {
      getBalance: async () => {
        if (fail) throw new Error('rpc down');
        return 0n;
      },
    },
  });
  await relayer.refreshBalance();
  assert.equal(relayer.balanceKnown, false);
  assert.equal(relayer.needsDonations(), false);
  fail = false;
  await relayer.refreshBalance();
  assert.equal(relayer.needsDonations(), true);
});

test('over 1000 records: live and unresolved ones all reach disk, old settled ones are dropped', async () => {
  const id = (i) => '0x' + (i + 1).toString(16).padStart(64, '0');
  const submissions = Array.from({ length: 1100 }, (_, i) =>
    saved('r' + i, i < 50 ? 'unknown' : i < 1050 ? 'queued' : 'failed', {
      nullifier: id(i), openNonce: i < 50 ? '5' : null, txHash: i < 50 ? '0xaa' : null,
    })
  );
  const { relayer, store } = setup({ submissions, publicClient: { readContract: () => new Promise(() => {}) } });
  relayer.enqueue({ ...CLAIM, nullifier: id(5_000) }, '0xdead', SIM);
  const states = Object.groupBy(store.data.submissions, (r) => r.state);
  assert.equal(states.unknown.length, 50);
  assert.equal(states.queued.length, 1001);
  assert.equal(states.failed, undefined);
});

test('a ledger that cannot be written stops the broadcast', async () => {
  const { relayer, chain, store } = setup();
  store.flush = () => false;
  const rec = await settled(relayer.enqueue(CLAIM, '0xdead', SIM));
  assert.equal(rec.state, 'failed');
  assert.ok(rec.error.includes('NOT submitted'), rec.error);
  assert.equal(chain.sent.length, 0);
  assert.deepEqual([rec.txHash, rec.txHashes, rec.nonce, rec.openNonce, rec.rawTx], [null, [], null, null, null]);
});

test('a ledger that breaks later stops fee bumps, but never forgets the tx already sent', async () => {
  const { relayer, chain, store } = setup({
    send: async () => {
      store.flush = () => false;
    },
  });
  const rec = await settled(relayer.enqueue(CLAIM, '0xdead', SIM));
  const hash = keccak256(chain.sent[0]);
  assert.equal(chain.sent.length, 1);
  assert.equal(rec.state, 'unknown');
  assert.deepEqual([rec.txHash, rec.txHashes, rec.openNonce], [hash, [hash], '5']);

  const again = await settled(relayer.enqueue(CLAIM, '0xdead', SIM)); // still broken
  assert.equal(again.state, 'failed');
  assert.deepEqual([again.txHashes, again.openNonce], [[hash], '5'], 'the open tx carries over');
  assert.equal(chain.sent.length, 1);
});

test('a node lagging behind our own mined tx cannot hand out a spent nonce', async () => {
  const { relayer, chain } = setup({
    publicClient: {
      getTransactionCount: async () => 5, // never catches up
      getTransactionReceipt: async ({ hash }) => receipt(hash),
    },
  });
  const recs = [relayer.enqueue(CLAIM, '0xdead', SIM), relayer.enqueue(OTHER, '0xdead', SIM)];
  for (const rec of recs) assert.equal((await settled(rec)).state, 'mined');
  assert.deepEqual(nonces(chain), [5, 6]);
});

test('a refused broadcast tells the claimant why', async () => {
  const { relayer } = setup({
    send: async () => {
      throw rpcError('nonce too low');
    },
  });
  const rec = await settled(relayer.enqueue(CLAIM, '0xdead', SIM));
  assert.ok(rec.error.includes('nonce too low'), rec.error);
});

test('resubmission: a receipt that lags behind the spent nonce is waited for, not given up on', async () => {
  let hash;
  let lookups = 0;
  const { relayer, chain } = setup({
    publicClient: {
      getTransactionReceipt: async (a) => {
        if (chain.latest === 6 && a.hash === hash && ++lookups > 1) return receipt(hash);
        throw new TransactionReceiptNotFoundError(a);
      },
    },
  });
  await settled(relayer.enqueue(CLAIM, '0xdead', SIM));
  const sent = chain.sent.length;
  hash = keccak256(chain.sent[0]);
  chain.latest = 6;
  chain.claimed = true;
  const rec = await settled(relayer.enqueue(CLAIM, '0xdead', SIM));
  assert.equal(rec.state, 'mined', rec.error);
  assert.equal(rec.txHash, hash);
  assert.equal(chain.sent.length, sent);
  assert.equal(relayer.stats().gasSpentWei, GAS.toString());
});
