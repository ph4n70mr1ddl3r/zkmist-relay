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
  // overrides: publicClient, send, config, receiptTimeoutMs, outageGiveUpMs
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
    outagePauseMs: 5,
    rpcRetryDelayMs: 20,
    ...(overrides.stuckRetryMs !== undefined ? { stuckRetryMs: overrides.stuckRetryMs } : {}),
    ...(overrides.outageGiveUpMs !== undefined ? { outageGiveUpMs: overrides.outageGiveUpMs } : {}),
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

/** Wait until an RPC outage has put the claim back in the queue. */
async function held(rec, ms = 8_000) {
  const deadline = Date.now() + ms;
  while (!rec.heldSince) {
    if (Date.now() > deadline) throw new Error('claim was not held: ' + rec.state);
    await new Promise((r) => setTimeout(r, 5));
  }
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
  test(`nothing is broadcast while ${method} cannot be verified; the claim waits and is sent afterwards`, async () => {
    let up = false;
    const answer = async (value) => {
      if (up) return value;
      throw new HttpRequestError({ body: {}, url: 'http://rpc', status: 500 });
    };
    const { relayer, chain } = setup({
      publicClient: {
        getTransactionReceipt: async ({ hash }) => receipt(hash),
        ...(method === 'estimateGas'
          ? { estimateGas: () => answer(404_000n) }
          : {
              readContract: async ({ functionName }) => {
                const value = functionName === 'isClaimWindowOpen';
                return functionName === method ? answer(value) : value;
              },
            }),
      },
    });
    const rec = relayer.enqueue(CLAIM, '0xdead', SIM);
    await held(rec);
    assert.equal(rec.state, 'queued');
    assert.match(rec.note, /stays queued/);
    assert.equal(chain.sent.length, 0);
    up = true;
    await settled(rec);
    assert.equal(rec.state, 'mined', rec.error);
    assert.equal(rec.note, null);
    assert.equal(rec.heldSince, null);
    assert.equal(chain.sent.length, 1);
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
  const count = (state) => store.data.submissions.filter((r) => r.state === state).length;
  assert.deepEqual([count('unknown'), count('queued'), count('failed')], [50, 1001, 0]);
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

// ── a moving fee market: a node with a base fee, a mempool and the +10% replacement rule ──

function market({ config, onSend } = {}) {
  const m = { base: 5_000_000n, nonce: 5, pool: new Map(), mined: new Map(), claimed: new Set(), open: true, paused: false };
  const mine = () => {
    for (let tx; !m.paused && (tx = m.pool.get(m.nonce)) && tx.maxFeePerGas >= m.base; m.nonce++) m.mined.set(tx.hash, tx);
  };
  Object.assign(m, setup({
    config,
    publicClient: {
      estimateFeesPerGas: async () => ({ maxFeePerGas: (m.base * 12n) / 10n + 1_000_000n, maxPriorityFeePerGas: 1_000_000n }),
      readContract: async ({ functionName, args }) =>
        functionName === 'isClaimWindowOpen' ? m.open : m.claimed.has(args[0]),
      getTransactionCount: async ({ blockTag }) => {
        mine();
        let n = m.nonce;
        if (blockTag === 'pending') while (m.pool.has(n)) n++;
        return n;
      },
      getTransactionReceipt: async ({ hash }) => {
        mine();
        if (!m.mined.has(hash)) throw new TransactionReceiptNotFoundError({ hash });
        return receipt(hash);
      },
    },
    send: async (raw) => {
      const tx = { ...parseTransaction(raw), hash: keccak256(raw) };
      const old = m.pool.get(tx.nonce);
      if (tx.nonce < m.nonce) throw rpcError('nonce too low');
      if (old && (tx.maxFeePerGas * 10n < old.maxFeePerGas * 11n || tx.maxPriorityFeePerGas * 10n < old.maxPriorityFeePerGas * 11n)) {
        throw rpcError('replacement transaction underpriced');
      }
      m.pool.set(tx.nonce, tx);
      onSend?.(m);
    },
  }));
  m.add = (claim, data = '0xaa') => m.relayer.enqueue(claim, data, SIM);
  return m;
}

test('fee bumps follow the network price, up to the cap', async () => {
  const spike = (to) => (m) => m.chain.sent.length === 1 && (m.base = to);
  const m = market({ config: { maxFeePerGasWei: 500_000_000n }, onSend: spike(25_000_000n) }); // 5× jump
  const rec = await settled(m.add(CLAIM));
  assert.equal(rec.state, 'mined', rec.error);
  assert.equal(m.chain.sent.length, 2, 'the first bump already pays the new price');

  const capped = market({ config: { maxFeePerGasWei: 20_000_000n }, onSend: spike(25_000_000n) });
  assert.equal((await settled(capped.add(CLAIM))).state, 'unknown');
  for (const raw of capped.chain.sent) assert.ok(parseTransaction(raw).maxFeePerGas <= 20_000_000n);
});

test('a stuck tx is re-priced before a later claim is sent behind it', async () => {
  const m = market();
  m.paused = true;
  const a = m.add(CLAIM);
  assert.equal((await settled(a)).state, 'unknown');
  m.base = 100_000_000n;
  m.paused = false;
  const b = await settled(m.add(OTHER));
  assert.equal(b.state, 'mined', b.error);
  assert.equal(a.state, 'mined', a.error);
  assert.deepEqual(nonces(m.chain), [5, 6]);
});

test('no claim is sent behind a tx that stays stuck; the stuck one keeps its unknown status', async () => {
  const m = market();
  m.paused = true;
  const a = await settled(m.add(CLAIM));
  const b = await settled(m.add(OTHER));
  assert.equal(b.state, 'failed');
  assert.match(b.error, /NOT submitted/);
  assert.equal(b.openNonce, null);
  assert.deepEqual(nonces(m.chain), [5]);
  assert.equal(a.state, 'unknown');
  assert.equal(a.openNonce, '5');
});

test('a stuck claim resubmitted behind other claims is still re-priced before them', async () => {
  const m = market();
  m.paused = true;
  const a = await settled(m.add(CLAIM));
  // All three arrive while b is still looking up nonces.
  const b = m.add(OTHER, '0xbb');
  const c = m.add({ ...CLAIM, nullifier: '0x' + '13'.repeat(32) }, '0xcc');
  const again = m.add(CLAIM);
  assert.equal(a.supersededBy, again.id);
  for (const r of [b, c, again]) await settled(r);
  assert.deepEqual(nonces(m.chain), [5], 'nothing is sent behind the stuck tx');
  for (const r of [b, c]) assert.match(r.error, /NOT submitted/);
  assert.equal(again.state, 'unknown');
  assert.equal(a.txHashes.length, 4, 'the replaced record is left alone');
});

test('a stuck claim resubmitted while the next one looks up nonces: the new record is the one mined', async () => {
  const m = market();
  m.paused = true;
  const a = await settled(m.add(CLAIM));
  m.base = 100_000_000n;
  m.paused = false;
  const b = m.add(OTHER, '0xbb');
  const again = m.add(CLAIM);
  assert.equal(a.supersededBy, again.id);
  await settled(b);
  await settled(again);
  assert.equal(again.state, 'mined', again.error);
  assert.equal(b.state, 'mined', b.error);
  assert.equal(a.state, 'unknown');
  assert.deepEqual(nonces(m.chain), [5, 6]);
});

test('a stuck claim that landed another way gives its nonce to the next claim', async () => {
  const m = market();
  m.paused = true;
  await settled(m.add(CLAIM));
  m.claimed.add(CLAIM.nullifier);
  m.paused = false;
  m.base = 20_000_000n; // the stuck tx still can't be mined
  const b = await settled(m.add(OTHER, '0xbb'));
  assert.equal(b.state, 'mined', b.error);
  assert.deepEqual(nonces(m.chain), [5]);
  assert.equal([...m.mined.values()][0].data, '0xbb');
});

test('two stuck claims at one nonce: the tx sent last counts, not the newer claim', async () => {
  for (const restart of [false, true]) {
    const NEXT = { ...CLAIM, nullifier: '0x' + '13'.repeat(32) };
    const landed = new Set();
    let down = true;
    const publicClient = {
      getTransactionCount: async () => 5, // nothing is ever mined
      readContract: async ({ functionName, args }) => {
        if (functionName === 'isClaimWindowOpen') return true;
        if (down && args[0] === CLAIM.nullifier) throw new TimeoutError({ body: {}, url: 'http://rpc' });
        return landed.has(args[0]);
      },
    };
    let { relayer, chain, store } = setup({
      publicClient,
      send: async () => {
        if (chain.sent.length < 4) return;
        landed.add(OTHER.nullifier); // the newer claim lands another way: its nonce is free to take over
        down = false;
      },
    });
    const older = relayer.enqueue(CLAIM, '0xaa', SIM); // the outage puts it behind the newer one
    const newer = relayer.enqueue(OTHER, '0xbb', SIM);
    await settled(newer);
    await settled(older);
    assert.deepEqual([older.openNonce, newer.openNonce], ['5', '5']);
    if (restart) ({ relayer, chain, store } = setup({ publicClient, submissions: structuredClone(store.data.submissions) }));
    chain.sent.length = 0;
    const next = await settled(relayer.enqueue(NEXT, '0xcc', SIM));
    assert.equal(next.state, 'failed');
    assert.deepEqual([...new Set(chain.sent.map((raw) => parseTransaction(raw).data))], ['0xaa'], 'the live tx is not replaced');
  }
});

test('taking over a nonce: if every tx is refused, the claim fails cleanly', async () => {
  const m = market();
  m.paused = true;
  await settled(m.add(CLAIM));
  m.claimed.add(CLAIM.nullifier);
  m.pool.get(5).maxFeePerGas = 10n ** 12n; // impossible to outbid
  const b = await settled(m.add(OTHER));
  assert.equal(b.state, 'failed');
  assert.match(b.error, /no gas was spent/);
  assert.equal(b.openNonce, null);
});

test('no fee bump once the claim window has closed', async () => {
  const m = market({ onSend: (x) => (x.open = false) });
  m.paused = true;
  const rec = await settled(m.add(CLAIM));
  assert.equal(m.chain.sent.length, 1);
  assert.equal(rec.state, 'unknown');
  assert.match(rec.error, /window closed/);
});

test('resubmitted with another recipient, but the original tx lands: the real recipient is reported', async () => {
  const m = market();
  m.paused = true;
  await settled(m.add(CLAIM));
  const original = m.pool.get(5);
  original.maxFeePerGas = 10n ** 12n; // replacements are refused
  const again = m.add({ ...CLAIM, recipient: '0x' + '33'.repeat(20) });
  m.paused = false;
  await settled(again);
  assert.equal(again.txHash, original.hash);
  assert.equal(again.state, 'mined');
  assert.equal(again.recipient, CLAIM.recipient);
  assert.match(again.note, /0x3333/);
});

// ── refusals vs. unclear answers, invisible stuck txs, key rotation, reorgs ──

for (const message of ['context deadline exceeded', '502 Bad Gateway', 'over rate limit']) {
  test(`"${message}" passed on by the node is not a refusal — the tx is tracked and found`, async () => {
    const { relayer, chain } = setup({
      send: async () => {
        throw rpcError(message);
      },
      publicClient: { getTransactionReceipt: async ({ hash }) => receipt(hash) },
    });
    const rec = await settled(relayer.enqueue(CLAIM, '0xdead', SIM));
    assert.equal(rec.state, 'mined', rec.error);
    assert.equal(rec.txHash, keccak256(chain.sent[0]));
    assert.equal(relayer.stats().gasSpentWei, '4040000');
  });
}

test('known refusals still fail the claim at once', async () => {
  for (const message of [
    'nonce too low: next nonce 6, tx nonce 5',
    'transaction underpriced',
    'max fee per gas less than block base fee',
    'intrinsic gas too low',
    'exceeds block gas limit',
    'txpool is full',
  ]) {
    const { relayer, chain } = setup({
      send: async () => {
        throw rpcError(message);
      },
    });
    const rec = await settled(relayer.enqueue(CLAIM, '0xdead', SIM));
    assert.equal(rec.state, 'failed', message);
    assert.equal(rec.openNonce, null, message);
    assert.equal(chain.sent.length, 1, message);
  }
});

test('after an unclear answer, a resubmission replaces the tx instead of joining it', async () => {
  let first = true;
  const { relayer, chain } = setup({
    send: async () => {
      if (first) {
        first = false;
        throw rpcError('context deadline exceeded');
      }
    },
  });
  await settled(relayer.enqueue(CLAIM, '0xdead', SIM));
  await settled(relayer.enqueue(CLAIM, '0xdead', SIM));
  assert.deepEqual(nonces(chain), [5]);
});

test('a stuck tx the node does not count as pending is still re-priced first', async () => {
  const m = market();
  // This node never sees the mempool: its pending count is the mined count.
  const count = m.relayer.publicClient.getTransactionCount;
  m.relayer.publicClient.getTransactionCount = (args) => count({ ...args, blockTag: 'latest' });
  m.paused = true;
  const a = await settled(m.add(CLAIM));
  assert.equal(a.state, 'unknown');
  m.base = 100_000_000n;
  m.paused = false;
  const b = await settled(m.add(OTHER));
  assert.equal(b.state, 'mined', b.error);
  assert.equal(a.state, 'mined', a.error);
  assert.deepEqual(nonces(m.chain), [5, 6]);
});

const OLD_WALLET = '0x' + '99'.repeat(20);
const fromOldWallet = (extra = {}) => ({
  id: 'old', state: 'unknown', ...CLAIM, calldata: '0xdead', sender: OLD_WALLET,
  nonce: '500', openNonce: '500', txHash: '0x' + 'aa'.repeat(32), txHashes: ['0x' + 'aa'.repeat(32)], ...extra,
});
/** Tx counts for both wallets, whichever is asked for. */
const twoWallets = (oldCount) => ({
  getTransactionCount: async ({ address }) => (address === OLD_WALLET ? oldCount : 5),
});

test('key rotation: a claim sent from the old wallet is resubmitted at a nonce of the new one', async () => {
  const { relayer, chain } = setup({ submissions: [fromOldWallet()], publicClient: twoWallets(500) });
  const rec = await settled(relayer.enqueue(CLAIM, '0xdead', SIM));
  assert.deepEqual(nonces(chain), [5]);
  assert.equal(rec.sender, ACCOUNT.address);
  assert.equal(rec.openNonce, '5');
});

test("key rotation: the old wallet's tx is recognized if it landed, and never blocks new claims", async () => {
  const landed = setup({
    submissions: [fromOldWallet()],
    publicClient: { ...twoWallets(501), getTransactionReceipt: async ({ hash }) => receipt(hash) },
  });
  const rec = await settled(landed.relayer.enqueue(CLAIM, '0xdead', SIM));
  assert.equal(rec.state, 'mined');
  assert.equal(landed.chain.sent.length, 0);
  assert.equal(landed.relayer.nonceFloor.nonce, 0, "the old wallet's nonce says nothing about the new one's");

  const open = setup({ submissions: [fromOldWallet({ openNonce: '5' })], publicClient: twoWallets(5) });
  await settled(open.relayer.enqueue(OTHER, '0xbb', SIM));
  assert.ok(open.chain.sent.length > 0);
  for (const raw of open.chain.sent) assert.equal(parseTransaction(raw).data, '0xbb');
});

test("key rotation: an unknown claim is settled by the old wallet's nonce, not the new one's", async () => {
  let oldCount = 500;
  const { relayer } = setup({
    submissions: [fromOldWallet({ openNonce: '3' })],
    publicClient: { getTransactionCount: async ({ address }) => (address === OLD_WALLET ? oldCount : 5) },
  });
  oldCount = 3;
  const rec = relayer.getRecord('old');
  const twice = async () => {
    await relayer.reconcile(rec);
    await new Promise((r) => setTimeout(r, 40));
    await relayer.reconcile(rec);
  };
  await twice();
  assert.equal(rec.state, 'unknown');
  oldCount = 4;
  await twice();
  assert.equal(rec.state, 'failed');
});

/** One claim mined in block 1, on a chain whose head and receipts can change. */
async function minedOnce() {
  const c = { head: 1n, receipt };
  const s = setup({
    publicClient: {
      getBlockNumber: async () => c.head,
      getTransactionReceipt: async ({ hash }) => {
        const r = c.receipt(hash);
        if (!r) throw new TransactionReceiptNotFoundError({ hash });
        return r;
      },
    },
  });
  s.relayer.confirmMs = 0;
  s.relayer.reorgConfirmMs = 30;
  const rec = await settled(s.relayer.enqueue(CLAIM, '0xdead', SIM));
  assert.equal(rec.state, 'mined');
  assert.equal(rec.confirmed, false);
  return { ...s, c, rec };
}

test('a mined claim is confirmed once its block is deep enough', async () => {
  const { relayer, c, rec } = await minedOnce();
  c.head = 10n;
  await relayer.reconcileAll();
  assert.equal(rec.confirmed, false);
  c.head = 11n;
  await relayer.reconcileAll();
  assert.equal(rec.confirmed, true);
});

test('fast blocks alone do not make a mined claim final — it must also be old enough', async () => {
  const { relayer, c, rec } = await minedOnce();
  relayer.confirmMs = 20_000;
  c.head = 1_000n;
  await relayer.reconcileAll();
  assert.equal(rec.confirmed, false);
  rec.minedAt = new Date(Date.now() - 20_001).toISOString();
  await relayer.reconcileAll();
  assert.equal(rec.confirmed, true);
});

test('a reorg that removes a mined claim reopens it: gas is un-counted and it can be resubmitted', async () => {
  const { relayer, chain, c, rec } = await minedOnce();
  c.head = 50n;
  c.receipt = () => null;
  await relayer.reconcileAll();
  assert.equal(rec.state, 'mined', 'one missing receipt may just be a lagging node');
  await new Promise((r) => setTimeout(r, 40));
  await relayer.reconcileAll();
  assert.equal(rec.state, 'unknown');
  assert.equal(rec.openNonce, '5');
  assert.equal(relayer.stats().gasSpentWei, '0');

  c.receipt = receipt;
  const again = await settled(relayer.enqueue(CLAIM, '0xdead', SIM));
  assert.equal(again.state, 'mined', again.error);
  assert.deepEqual(nonces(chain), [5]);
  assert.equal(relayer.stats().gasSpentWei, '4040000');
});

test('a reorg that moves a mined claim is followed, and a claim that stands is left alone', async () => {
  const moved = await minedOnce();
  moved.c.head = 50n;
  moved.c.receipt = (hash) => ({ ...receipt(hash), blockNumber: 45n });
  await moved.relayer.reconcileAll();
  assert.equal(moved.rec.state, 'mined');
  assert.equal(moved.rec.blockNumber, '45');
  assert.equal(moved.rec.confirmed, false, 'counts from the new block');
  assert.equal(moved.relayer.stats().gasSpentWei, '4040000');

  const stands = await minedOnce();
  stands.c.head = 50n;
  stands.c.receipt = () => null;
  stands.chain.claimed = true;
  await stands.relayer.reconcileAll();
  await new Promise((r) => setTimeout(r, 40));
  await stands.relayer.reconcileAll();
  assert.equal(stands.rec.state, 'mined');
});

test('new claims stop at the minimum balance; a claim with a tx already out may finish', async () => {
  let balance = 10n ** 18n;
  const { relayer, chain } = setup({
    config: { minRelayBalanceWei: 10n ** 17n },
    publicClient: { getBalance: async () => balance },
  });
  await settled(relayer.enqueue(CLAIM, '0xdead', SIM));
  balance = 10n ** 17n - 1n;
  const sent = chain.sent.length;
  await settled(relayer.enqueue(CLAIM, '0xdead', SIM));
  assert.ok(chain.sent.length > sent, 'the open tx is still replaced');

  const fresh = setup({ config: { minRelayBalanceWei: 10n ** 17n }, publicClient: { getBalance: async () => balance } });
  const rec = await settled(fresh.relayer.enqueue(OTHER, '0xdead', SIM));
  assert.equal(rec.needsDonations, true);
  assert.equal(fresh.chain.sent.length, 0);
});

// ── RPC outages: accepted claims wait ──

const outage = () => {
  throw new HttpRequestError({ body: {}, url: 'http://rpc', status: 500 });
};

test('a claim only it cannot be read for does not hold up the others, and is given up in the end', async () => {
  const { relayer, chain } = setup({
    outageGiveUpMs: 20, // its second turn, some 45ms after the first, is the last
    publicClient: {
      estimateGas: async ({ data }) => (data === '0xbad0' ? outage() : 404_000n),
      getTransactionReceipt: async ({ hash }) => receipt(hash),
    },
  });
  const bad = relayer.enqueue(CLAIM, '0xbad0', SIM);
  const good = relayer.enqueue(OTHER, '0xdead', SIM);
  await settled(good);
  assert.equal(good.state, 'mined', good.error);
  assert.equal(bad.state, 'queued');
  await settled(bad);
  assert.equal(bad.state, 'failed');
  assert.match(bad.error, /NOT submitted/);
  assert.equal(chain.sent.length, 1);
});

test('an outage while a stuck tx is re-priced: the new claim waits, the stuck one stays unknown', async () => {
  const m = market();
  m.paused = true;
  const a = await settled(m.add(CLAIM));
  const { estimateGas } = m.relayer.publicClient;
  m.relayer.publicClient.estimateGas = async () => outage();
  const b = m.add(OTHER, '0xbb');
  await held(b);
  assert.equal(b.state, 'queued');
  assert.equal(a.state, 'unknown');
  assert.equal(a.openNonce, '5');
  m.relayer.publicClient.estimateGas = estimateGas;
  m.paused = false;
  await settled(b);
  await m.relayer.reconcileAll(); // the stuck tx was mined by itself meanwhile
  assert.deepEqual([a.state, b.state], ['mined', 'mined'], b.error);
  assert.deepEqual(nonces(m.chain), [5, 6]);
});

test('a stuck tx found dropped just as the RPC fails is settled, not left unknown for good', async () => {
  const { relayer, chain } = setup();
  const a = await settled(relayer.enqueue(CLAIM, '0xaa', SIM));
  assert.equal(a.state, 'unknown');
  const { getTransactionCount } = relayer.publicClient;
  relayer.publicClient.getTransactionCount = async () => 5; // still unspent when the next claim looks
  let reads = 0;
  relayer.publicClient.readContract = async ({ functionName, args }) => {
    if (functionName !== 'isClaimed' || args[0] !== CLAIM.nullifier) return outage();
    if (++reads === 1) relayer.publicClient.getTransactionCount = async () => 6; // now it went elsewhere
    return false;
  };
  const b = relayer.enqueue(OTHER, '0xbb', SIM);
  await held(b);
  assert.equal(a.state, 'failed');
  assert.match(a.error, /resubmit/);
  assert.equal(b.state, 'queued');
  relayer.publicClient.getTransactionCount = getTransactionCount;
  relayer.publicClient.readContract = async ({ functionName }) => functionName === 'isClaimWindowOpen';
  chain.latest = 6;
  relayer.publicClient.getTransactionReceipt = async ({ hash }) => receipt(hash);
  await settled(b);
  assert.equal(b.state, 'mined', b.error);
});

test('a claim held by an outage survives a restart', async () => {
  const first = setup({ publicClient: { getBalance: async () => outage() } });
  await held(first.relayer.enqueue(CLAIM, '0xdead', SIM));
  const submissions = structuredClone(first.store.data.submissions);
  first.relayer.publicClient.getBalance = async () => 10n ** 18n;
  const second = setup({ submissions, publicClient: { getTransactionReceipt: async ({ hash }) => receipt(hash) } });
  second.relayer.start();
  const rec = await settled(second.relayer.findByNullifier(CLAIM.nullifier));
  assert.equal(rec.state, 'mined', rec.error);
});

test('the queue limit holds at the moment a claim is added', () => {
  const { relayer } = setup({ config: { maxQueue: 2 } });
  const add = (n) => relayer.enqueue({ ...CLAIM, nullifier: '0x' + String(n).repeat(64) }, '0xdead', SIM);
  [1, 2, 3].forEach(add); // one is being processed, two wait
  assert.throws(() => add(4), { code: 'QUEUE_FULL' });
  assert.equal(relayer.findByNullifier('0x' + '4'.repeat(64)), null, 'nothing is left behind');
  assert.throws(() => add(1), { code: 'DUPLICATE_IN_FLIGHT' }, 'a repeat is still recognized');
});

// ── "nonce too low" about our own tx, and stuck claims on an idle relay ──

const TOO_LOW = 'nonce too low: next nonce 6, tx nonce 5';

test('"nonce too low" because this very tx was just mined: the claim is mined, not failed', async () => {
  let lookups = 0;
  const { relayer, chain } = setup({
    send: async () => {
      throw rpcError(TOO_LOW);
    },
    publicClient: {
      getTransactionReceipt: async ({ hash }) => {
        if (++lookups > 1) return receipt(hash); // the receipt lags a little
        throw new TransactionReceiptNotFoundError({ hash });
      },
    },
  });
  relayer.spentConfirmMs = 5_000;
  const rec = await settled(relayer.enqueue(CLAIM, '0xdead', SIM));
  assert.equal(rec.state, 'mined', rec.error);
  assert.equal(rec.txHash, keccak256(chain.sent[0]));
  assert.equal(chain.sent.length, 1);
  assert.equal(relayer.stats().gasSpentWei, String(404_000n * 10n));
});

test('"nonce too low" while receipts cannot be read: unknown, then settled once they can', async () => {
  const { relayer, chain } = setup({
    send: async () => {
      throw rpcError(TOO_LOW);
    },
    publicClient: { getTransactionReceipt: async () => outage() },
  });
  const rec = await settled(relayer.enqueue(CLAIM, '0xdead', SIM));
  assert.equal(rec.state, 'unknown');
  assert.equal(rec.openNonce, '5');
  relayer.publicClient.getTransactionReceipt = async ({ hash }) => receipt(hash);
  await relayer.reconcileAll();
  assert.equal(rec.state, 'mined', rec.error);
  assert.equal(rec.txHash, keccak256(chain.sent[0]));
});

test('"nonce too low" for a fee bump never fails a claim whose earlier tx was accepted', async () => {
  const { relayer, chain } = setup({
    send: async (_raw, c) => {
      if (c.sent.length > 1) throw rpcError(TOO_LOW);
    },
  });
  const rec = await settled(relayer.enqueue(CLAIM, '0xdead', SIM));
  assert.equal(rec.state, 'unknown');
  assert.equal(rec.openNonce, '5');
  relayer.publicClient.getTransactionReceipt = async ({ hash }) => {
    if (hash === keccak256(chain.sent[0])) return receipt(hash);
    throw new TransactionReceiptNotFoundError({ hash });
  };
  await relayer.reconcileAll();
  assert.equal(rec.state, 'mined', rec.error);
});

test('idle relay: a claim whose tx never reached the network is sent again, without a new claim', async () => {
  let down = true;
  const { relayer, chain } = setup({
    send: async () => {
      if (down) throw new HttpRequestError({ body: {}, url: 'http://rpc', status: 502 });
    },
    publicClient: {
      getTransactionReceipt: async ({ hash }) => {
        if (!down && hash === keccak256(chain.sent.at(-1))) return receipt(hash);
        throw new TransactionReceiptNotFoundError({ hash });
      },
    },
  });
  const rec = await settled(relayer.enqueue(CLAIM, '0xdead', SIM));
  assert.equal(rec.state, 'unknown');
  down = false;
  await relayer.retryStuck();
  assert.equal(rec.state, 'mined', rec.error);
  assert.deepEqual(nonces(chain), [5], 'still at its own nonce');
});

test('idle retries pause after a fruitless try, but not after an outage, and never run beside a claim', async () => {
  const m = market();
  m.paused = true;
  const a = await settled(m.add(CLAIM));
  const { estimateGas } = m.relayer.publicClient;
  const before = m.chain.sent.length;

  m.relayer.publicClient.estimateGas = async () => outage();
  await m.relayer.retryStuck();
  assert.equal(m.chain.sent.length, before, 'nothing is sent during an outage');
  assert.equal(a.state, 'unknown');

  m.relayer.publicClient.estimateGas = estimateGas;
  await m.relayer.retryStuck();
  const after = m.chain.sent.length;
  assert.ok(after > before, 'the outage did not start a pause');
  assert.equal(a.state, 'unknown');
  await m.relayer.retryStuck();
  assert.equal(m.chain.sent.length, after, 'pausing');

  m.relayer.stuckRetry.at = 0;
  m.paused = false;
  const retry = m.relayer.retryStuck();
  const b = m.add(OTHER, '0xbb'); // arrives during the retry: waits for its turn
  assert.equal(b.state, 'queued');
  await retry;
  await settled(b);
  await m.relayer.reconcileAll();
  assert.deepEqual([a.state, b.state], ['mined', 'mined'], b.error);
  assert.deepEqual(nonces(m.chain), [5, 6]);
});

test('idle retry sends nothing for a claim that landed another way or whose window closed', async () => {
  for (const change of [(m) => m.claimed.add(CLAIM.nullifier), (m) => (m.open = false)]) {
    const m = market();
    m.paused = true;
    const a = await settled(m.add(CLAIM));
    const sent = m.chain.sent.length;
    change(m);
    await m.relayer.retryStuck();
    assert.equal(m.chain.sent.length, sent);
    assert.equal(a.state, 'unknown');
    assert.equal(m.relayer.busy, false);
  }
});

// ── after the claim window has closed ──

for (const [claimed, message] of [[false, /window closed/], [true, /another route/]]) {
  test(`a stuck claim is settled once the claim window has closed (claimed elsewhere: ${claimed})`, async () => {
    const m = market();
    m.paused = true;
    const a = await settled(m.add(CLAIM));
    await m.relayer.reconcileAll();
    assert.equal(a.state, 'unknown', 'still open: it may land');
    m.open = false;
    if (claimed) m.claimed.add(CLAIM.nullifier);
    await m.relayer.reconcileAll();
    assert.equal(a.state, 'unknown', 'a single look may be a lagging node');
    await pause(40);
    await m.relayer.reconcileAll();
    assert.equal(a.state, 'failed');
    assert.match(a.error, message);
    const sent = m.chain.sent.length;
    await m.relayer.retryStuck();
    assert.deepEqual([a.state, m.chain.sent.length], ['failed', sent]);
    assert.match(a.error, message);

    m.paused = false; // its receipt turns up after all
    await m.relayer.reconcileAll();
    assert.equal(a.state, 'mined');
    assert.equal(a.error, null);
  });
}

test('a stuck claim that landed another way is settled, though its own nonce stays unspent', async () => {
  const m = market();
  m.paused = true;
  const a = await settled(m.add(CLAIM));
  m.claimed.add(CLAIM.nullifier);
  await m.relayer.reconcileAll();
  assert.equal(a.state, 'unknown', 'a single look may be a lagging node');
  await pause(40);
  await m.relayer.reconcileAll();
  assert.equal(a.state, 'failed');
  assert.match(a.error, /another route/);
  assert.equal(a.openNonce, '5', 'its tx may still use up the nonce');

  m.base = 20_000_000n; // the stuck tx still can't be mined
  m.paused = false;
  const b = m.add(OTHER, '0xbb'); // the next claim takes that nonce over
  await settled(b);
  assert.equal(b.state, 'mined', b.error);
  assert.deepEqual(nonces(m.chain), [5]);
});

test('a landed claim must stay landed for a while before it is settled', async () => {
  const m = market();
  m.paused = true;
  const a = await settled(m.add(CLAIM));
  m.claimed.add(CLAIM.nullifier);
  await m.relayer.reconcileAll();
  m.claimed.delete(CLAIM.nullifier); // a reorg undid it
  await pause(40);
  await m.relayer.reconcileAll();
  m.claimed.add(CLAIM.nullifier);
  await m.relayer.reconcileAll();
  assert.equal(a.state, 'unknown', 'the wait starts over');
  m.paused = false; // it was the relay's own tx: the receipt turns up
  m.claimed.delete(CLAIM.nullifier);
  await m.relayer.reconcileAll();
  assert.equal(a.state, 'mined', a.error);
});

test('an RPC failure never settles a claim as closed', async () => {
  const m = market();
  m.paused = true;
  const a = await settled(m.add(CLAIM));
  const { readContract } = m.relayer.publicClient;
  m.relayer.publicClient.readContract = async (q) => (q.functionName === 'isClaimed' ? outage() : readContract(q));
  m.open = false;
  await m.relayer.reconcileAll();
  await pause(40);
  await m.relayer.reconcileAll();
  assert.equal(a.state, 'unknown');
});

// ── proof data on disk ──

test('the proof is kept only while it may still have to be sent', async () => {
  const m = market();
  m.paused = true;
  const a = await settled(m.add(CLAIM));
  assert.deepEqual([a.state, a.calldata], ['unknown', '0xaa'], 'may be re-sent');
  const again = m.add(CLAIM, '0xbb');
  assert.equal(a.calldata, null, 'its replacement has its own copy');
  m.paused = false;
  await settled(again);
  assert.deepEqual([again.state, again.calldata], ['mined', '0xbb'], 'a reorg could still undo it');
  m.relayer.publicClient.getBlockNumber = async () => 100n;
  m.relayer.confirmMs = 0;
  await m.relayer.reconcileAll();
  assert.deepEqual([again.confirmed, again.calldata], [true, null]);

  m.open = false;
  const refused = await settled(m.add(OTHER));
  assert.deepEqual([refused.state, refused.openNonce, refused.calldata], ['failed', null, null]);
  assert.ok(m.store.data.submissions.every((r) => r.calldata === null));
});

test('starting the relay removes proof data an older version kept', (t) => {
  t.mock.method(globalThis, 'setInterval', () => ({}));
  const { relayer, store } = setup({ submissions: [saved('a', 'failed'), saved('b', 'mined', { confirmed: true })] });
  assert.equal(store.data.submissions[0].calldata, '0xdead', 'not before start(): another copy may own the ledger');
  relayer.start();
  assert.deepEqual(store.data.submissions.map((r) => r.calldata), [null, null]);
});

// ── stuck txs: fees follow the price, not the number of retries ──

const feesOf = (raw) => parseTransaction(raw).maxFeePerGas;
const idleRetry = async (relayer) => {
  relayer.stuckRetry.at = 0; // skip the pause
  await relayer.retryStuck();
};

test('retries of a stuck claim at a steady price re-send its last tx instead of raising the fee', async () => {
  let gas = 404_000n;
  const { relayer, chain } = setup({ publicClient: { estimateGas: async () => (gas += 10n) } }); // estimates vary a little
  const rec = await settled(relayer.enqueue(CLAIM, '0xdead', SIM));
  assert.equal(chain.sent.length, 4);
  const last = chain.sent.at(-1);
  assert.equal(feesOf(last), 1_900n);
  for (let i = 0; i < 10; i++) await idleRetry(relayer);
  assert.equal(chain.sent.length, 44, 'it is still sent again every time');
  assert.deepEqual([...new Set(chain.sent.slice(4))], [last]);
  assert.equal(rec.txHashes.length, 4, 'and not listed again');
  assert.deepEqual([rec.state, rec.openNonce], ['unknown', '5']);
});

test('new claims behind a stuck tx do not drive its fee up either', async () => {
  const { relayer, chain } = setup();
  await settled(relayer.enqueue(CLAIM, '0xdead', SIM));
  for (const b of ['12', '13', '14', '15']) {
    await settled(relayer.enqueue({ ...CLAIM, nullifier: '0x' + b.repeat(32) }, '0xbeef', SIM));
  }
  assert.ok(chain.sent.length > 4);
  assert.ok(chain.sent.every((raw) => feesOf(raw) <= 1_900n));
});

test('a stuck tx is still raised when the network price has risen above it', async () => {
  let price = 1_000n;
  const { relayer, chain } = setup({
    publicClient: { estimateFeesPerGas: async () => ({ maxFeePerGas: price, maxPriorityFeePerGas: 10n }) },
  });
  const rec = await settled(relayer.enqueue(CLAIM, '0xdead', SIM));
  price = 10_000n;
  await idleRetry(relayer);
  assert.deepEqual(chain.sent.slice(4).map(feesOf), [10_000n, 13_000n, 16_000n, 19_000n]);
  assert.equal(rec.txHashes.length, 8);
});

test('a resubmission with another proof replaces the stuck tx with enough on top to be accepted', async () => {
  const { relayer, chain } = setup();
  await settled(relayer.enqueue(CLAIM, '0xdead', SIM));
  await settled(relayer.enqueue(CLAIM, '0xbeef', SIM));
  const [first, ...rest] = chain.sent.slice(4);
  assert.equal(parseTransaction(first).data, '0xbeef');
  assert.ok(feesOf(first) * 10n >= 1_900n * 11n, String(feesOf(first)));
  assert.deepEqual([...new Set(rest)], [first], 'after that, it is re-sent unchanged');
  assert.deepEqual(nonces(chain), [5]);
});

test('a ledger that lists a re-sent tx several times is cleaned up', () => {
  const [h1, h2] = ['0x' + 'aa'.repeat(32), '0x' + 'bb'.repeat(32)];
  const { relayer } = setup({
    submissions: [{ ...CLAIM, id: 'x', state: 'unknown', openNonce: '5', txHash: h2, txHashes: [h1, h2, h2, h2] }],
  });
  assert.deepEqual(relayer.getRecord('x').txHashes, [h1, h2]);
});

// ── refused resubmissions, downtime ──

test('a refused resubmission names the earlier tx for as long as that one may still land', async () => {
  let price = 1_000n;
  const { relayer, chain } = setup({
    config: { maxFeePerGasWei: 5_000n },
    publicClient: { estimateFeesPerGas: async () => ({ maxFeePerGas: price, maxPriorityFeePerGas: 10n }) },
  });
  await settled(relayer.enqueue(CLAIM, '0xdead', SIM));
  const last = keccak256(chain.sent.at(-1));
  price = 6_000n;
  const again = await settled(relayer.enqueue(CLAIM, '0xdead', SIM));
  assert.equal(again.state, 'failed');
  assert.match(again.error, /this attempt was NOT submitted/);
  assert.equal(relayer.earlierTxHash(again), last);

  const fresh = await settled(relayer.enqueue(OTHER, '0xbeef', SIM));
  assert.equal(relayer.earlierTxHash(fresh), null, 'nothing was ever sent for this one');

  chain.latest = 6; // the nonce went to another tx
  await relayer.reconcile(again);
  await new Promise((r) => setTimeout(r, 40));
  await relayer.reconcile(again);
  assert.equal(again.openNonce, null);
  assert.equal(relayer.earlierTxHash(again), null);
});

test('time the relay was not running does not count as an outage', async () => {
  const longAgo = new Date(Date.now() - 7 * 3_600_000).toISOString();
  const { relayer } = setup({
    outageGiveUpMs: 6 * 3_600_000,
    submissions: [{ ...CLAIM, id: 'x', state: 'queued', calldata: '0xdead', openNonce: null, txHashes: [], heldSince: longAgo }],
    publicClient: { getTransactionReceipt: async ({ hash }) => receipt(hash) },
  });
  const { readContract } = relayer.publicClient;
  relayer.publicClient.readContract = async () => outage();
  relayer.start();
  const rec = relayer.getRecord('x');
  while (!rec.note && rec.state !== 'failed') await new Promise((r) => setTimeout(r, 5)); // the first try hits the outage
  assert.equal(rec.state, 'queued', rec.error);
  relayer.publicClient.readContract = readContract;
  assert.equal((await settled(rec)).state, 'mined', rec.error);
});
