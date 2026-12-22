// Regression tests for broadcast safety: one claim must never have live txs at
// two nonces, and nothing is broadcast on unverified grounds. Mocked RPC, but
// real signing, so nonces are read back from the actual signed txs.
// Run: npm test

import test from 'node:test';
import assert from 'node:assert/strict';
import { keccak256, parseTransaction, RpcRequestError, HttpRequestError, TimeoutError } from 'viem';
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
    waitForTransactionReceipt: async () => {
      throw new Error('timed out');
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
    config: { dryRun: false, minRelayBalanceWei: 0n },
    store,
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
    publicClient: { waitForTransactionReceipt: async ({ hash }) => receipt(hash) },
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
      publicClient: { waitForTransactionReceipt: async ({ hash }) => receipt(hash) },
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
      waitForTransactionReceipt: async ({ hash }) => {
        if (hash === txHash) {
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
