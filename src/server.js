// ZKMist free-claim relay — HTTP API.
//
// Claim flow:  POST /api/claim   (body = the proof file emitted by `zkmist prove`)
//              → validate (CLI-mirroring) → on-chain pre-flight → gas simulation
//              → queue → broadcast claim() paying gas from the donation-funded
//                relay wallet. Free for the claimant.
//
// Donations:   anyone sends native ETH on Base straight to the relay address
//              (see GET /api/donate). Permissionless, no custodian logic.

import http from 'node:http';
import { BaseError, createPublicClient, createWalletClient, http as httpTransport, formatEther, formatGwei } from 'viem';
import { base } from 'viem/chains';
import { loadEnvFile, loadConfig } from './config.js';
import { setLogLevel, log, oneLine, jsonSafe, httpError, errorResponse, clientIpFromXff, isProxyPeer, rateLimitKey } from './util.js';
import { JsonStore } from './store.js';
import { DonationTracker } from './donations.js';
import { Relayer } from './relayer.js';
import { validateProofFile } from './proof.js';
import {
  AIRDROP_ADDRESS,
  AIRDROP_VIEW_ABI,
  CHAIN_ID,
  CHAIN_NAME,
  MERKLE_ROOT,
  BASESCAN_TX_URL,
  BASESCAN_ADDR_URL,
  CLAIM_DEADLINE_TS,
  CLAIM_AMOUNT_WEI,
  ZKM_TOKEN_ADDRESS,
} from './constants.js';

const RELAY_VERSION = '1.0.0';
const MAX_BODY_BYTES = 64 * 1024;
const BODY_TIMEOUT_MS = 10_000;
const RPC_RETRY_AFTER_S = 30; // what a client is told to wait when the RPC doesn't answer

// ── bootstrap ──────────────────────────────────────────────────────────────
loadEnvFile();
const config = loadConfig();
setLogLevel(config.logLevel);

// Per-request RPC timeout. Base RPCs answer in well under a couple of
// seconds even when busy; 8s per attempt × 3 attempts (retryCount 2) bounds
// a HANGING provider's first-failure latency to ~25s instead of ~60s+, after
// which the airdrop-state negative cache serves instant 503s. Legit slow
// calls (full-block donation scans, broadcasts, receipt polls — each poll is
// its own request) still have ample headroom.
const transport = httpTransport(config.rpcUrl, { timeout: 8_000, retryCount: 2 });
const publicClient = createPublicClient({ chain: base, transport });
const walletClient = config.account
  ? createWalletClient({ account: config.account, chain: base, transport })
  : null;

const submissionsStore = new JsonStore(`${config.dataDir}/submissions.json`, { submissions: [] });
const donationsStore = new JsonStore(`${config.dataDir}/donations.json`, { donations: [] });
const relayer = new Relayer({
  publicClient,
  walletClient,
  account: config.account,
  config,
  store: submissionsStore,
});
const tracker = new DonationTracker({
  publicClient,
  relayAddress: config.relayAddress,
  store: donationsStore,
  confirmations: config.donationConfirmations,
  scanFrom: config.donationScanFrom,
  minValueWei: config.minDonationWei,
  dryRun: config.dryRun,
  log,
});

const BOOT_RETRY_MS = 1_000;
const BOOT_RETRY_MAX_MS = 30_000;

/**
 * Run the boot checks, waiting out an RPC that doesn't answer (outage, or a host
 * whose network comes up late): exiting would strand the claims on disk. A wrong
 * answer is final and thrown.
 */
async function bootChecksWhenReachable() {
  for (let pause = BOOT_RETRY_MS; ; pause = Math.min(pause * 2, BOOT_RETRY_MAX_MS)) {
    try {
      return await bootChecks();
    } catch (e) {
      // Not a viem error: a mismatch found by bootChecks. No data: there is no contract at the pinned address.
      if (!(e instanceof BaseError) || e.walk((c) => c?.name === 'ContractFunctionZeroDataError')) throw e;
      log('warn', 'the RPC does not answer — not listening yet, trying again', {
        retryInSeconds: pause / 1000,
        error: oneLine(e.message),
      });
      await new Promise((resolve) => setTimeout(resolve, pause));
    }
  }
}

// Boot sanity: the RPC must serve Base mainnet with OUR pinned contracts.
async function bootChecks() {
  const chainId = await publicClient.getChainId();
  if (chainId !== CHAIN_ID) {
    throw new Error(`RPC chain ID mismatch: got ${chainId}, expected Base ${CHAIN_ID} — refusing to start`);
  }
  const root = await publicClient.readContract({
    address: AIRDROP_ADDRESS,
    abi: AIRDROP_VIEW_ABI,
    functionName: 'merkleRoot',
  });
  if (root.toLowerCase() !== MERKLE_ROOT.toLowerCase()) {
    throw new Error(
      `ZKMAirdrop.merkleRoot mismatch on this RPC: got ${root}, expected ${MERKLE_ROOT} — refusing to start`
    );
  }
  noteWindow(await readViewContract('isClaimWindowOpen'));
  log('info', 'boot checks passed', { chainId, merkleRoot: root });
}

// ── helpers ────────────────────────────────────────────────────────────────

/** `retryAfterSeconds` in the answer is also sent as the standard Retry-After header. */
function send(res, status, obj) {
  const body = JSON.stringify(jsonSafe(obj), null, 2);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'X-Content-Type-Options': 'nosniff',
    ...(obj.retryAfterSeconds
      ? { 'Retry-After': String(obj.retryAfterSeconds), 'Access-Control-Expose-Headers': 'Retry-After' }
      : {}),
  });
  res.end(body);
}

function sendHtml(res, status, html) {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(html),
    'Access-Control-Allow-Origin': '*',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(html);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    // Body-read failures (413/408) must NOT tear down the socket before the
    // error response reaches the client — destroying the socket first turns
    // a clean 413/408 into an opaque ECONNRESET. Data after the failure is
    // simply discarded (never buffered); the router destroys the socket once
    // the response has flushed (err.destroyAfterResponse), and
    // server.requestTimeout (30s) reaps a client that never stops sending.
    const fail = (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      err.destroyAfterResponse = true;
      reject(err);
    };
    const timer = setTimeout(() => {
      fail(httpError(408, 'request body timeout'));
    }, BODY_TIMEOUT_MS);
    req.on('data', (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        fail(httpError(413, `body too large (max ${MAX_BODY_BYTES} bytes)`));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(httpError(499, 'client disconnected before the body arrived')); // nobody left to answer
    });
  });
}

// Per-IP fixed-window rate limiting. IPs exist ONLY for this in-memory
// throttle — they are never logged, persisted, or attached to submissions.
const rateBuckets = new Map();
// Budget multiplier for the shared fallback bucket: when TRUST_PROXY is on
// but a request carries no usable X-Forwarded-For (proxy without XFF
// configured, health probes, internal monitors), all such clients key on ONE
// bucket — the proxy's socket address. A single abusive client must not be
// able to exhaust that shared budget for everyone, so it is proportionally
// larger (still bounded: rateMax * FALLBACK_RATE_MULTIPLIER per window).
const FALLBACK_RATE_MULTIPLIER = 20;
// Requests the relay itself failed to serve (outage, out of gas, full queue) are
// given back to the client, but only this many times over its budget: during an
// outage they must not become a free way to hammer the RPC.
const RELAY_FAULT_MULTIPLIER = 10;

/** Count a request. Returns its bucket, or null if the client is over budget. */
function takeRateSlot(key, budgetMultiplier = 1) {
  const now = Date.now();
  let b = rateBuckets.get(key);
  if (!b || now - b.start > config.rateWindowMs) {
    b = { start: now, count: 0, faults: 0 };
    rateBuckets.set(key, b);
  }
  const budget = config.rateMax * budgetMultiplier;
  if (b.count >= budget || b.faults >= budget * RELAY_FAULT_MULTIPLIER) return null;
  b.count += 1;
  return b;
}

/** Seconds until a client that is over budget may try again. */
function rateRetrySeconds(key) {
  const start = rateBuckets.get(key)?.start ?? Date.now();
  return Math.max(1, Math.floor((start + config.rateWindowMs - Date.now()) / 1000) + 1);
}

/** Give a slot back: the request failed because of the relay, not the client. */
function refundRateSlot(bucket) {
  bucket.count -= 1;
  bucket.faults += 1;
}
setInterval(() => {
  const now = Date.now();
  for (const [ip, b] of rateBuckets) {
    if (now - b.start > config.rateWindowMs) rateBuckets.delete(ip);
  }
}, 10 * 60_000).unref?.();

let warnedUntrustedProxy = false;
let warnedUnknownProxy = false;

function requestIp(req) {
  const peer = req.socket.remoteAddress ?? 'unknown';
  // Only a local peer hints at a proxy: anyone else can send the header at will.
  if (!config.trustProxy && !warnedUntrustedProxy && req.headers['x-forwarded-for'] && isProxyPeer(peer)) {
    warnedUntrustedProxy = true;
    log('warn', 'requests seem to come through a reverse proxy, but TRUST_PROXY is off — all its clients share ONE rate limit; set TRUST_PROXY=1');
  }
  if (config.trustProxy && isProxyPeer(peer, config.trustedProxies)) {
    // XFF is honored ONLY when the request arrives from a loopback/private or
    // TRUSTED_PROXIES peer (i.e. the actual reverse proxy) — a client with direct access
    // cannot forge its own XFF header to rotate rate-limit keys. LAST hop
    // only, and it must parse as a literal IP (see clientIpFromXff) — a
    // proxy that forwards the client's header untouched cannot be abused to
    // mint fresh keys or inject garbage keys.
    const xffIp = clientIpFromXff(req.headers['x-forwarded-for']);
    if (xffIp) return { key: rateLimitKey(xffIp), shared: false };
    // Arrived from the proxy but WITHOUT a usable XFF hop (misconfigured
    // proxy, health probe): the key is the PROXY's socket address standing
    // in for many distinct clients — the one case that warrants the shared
    // bucket's proportionally larger budget.
    return { key: peer, shared: true };
  }
  if (config.trustProxy && !warnedUnknownProxy && req.headers['x-forwarded-for']) {
    warnedUnknownProxy = true;
    log('warn', 'ignored X-Forwarded-For from a public address (normal if a client connected directly) — if that was YOUR proxy, all its clients share ONE rate limit; add its address to TRUSTED_PROXIES');
  }
  // Direct connection (TRUST_PROXY=0, or a client bypassing the proxy): the
  // socket address uniquely identifies THIS client, so it gets the normal
  // per-IP budget — never the shared-bucket multiplier.
  return { key: rateLimitKey(peer), shared: false };
}

function readViewContract(functionName, args = undefined) {
  return publicClient.readContract({
    address: AIRDROP_ADDRESS,
    abi: AIRDROP_VIEW_ABI,
    functionName,
    ...(args ? { args } : {}),
  });
}

// Both ways the claim window closes (deadline, claim cap) are permanent, so one
// sighting is enough. From then on the relay must not ask for donations: they
// are irreversible and could no longer fund a claim.
let windowClosed = false;
function noteWindow(open) {
  if (open === false) windowClosed = true;
  return open;
}
const claimsEnded = () => windowClosed || BigInt(Math.floor(Date.now() / 1000)) >= CLAIM_DEADLINE_TS;
const needsDonations = () => !claimsEnded() && relayer.needsDonations();
/** Where donations are welcome; null once claims ended, and in DRY_RUN, whose wallet may be a throwaway. */
const donationAddress = () => (config.dryRun || claimsEnded() ? null : config.relayAddress);

/** Relay balance for the API; null while it has never been read — not the same as empty. */
function balanceFields() {
  const wei = relayer.balanceKnown ? relayer.getBalanceWei() : null;
  return { balanceWei: wei?.toString() ?? null, balanceEth: wei === null ? null : Number(formatEther(wei)) };
}

// Cached airdrop chain-state (TTL ~6s) so polling /api/status stays cheap.
// FAILURES are negative-cached for the same window, and concurrent misses
// share a single in-flight fetch: during an RPC outage a poller burst
// collapses into ONE upstream attempt batch per window (a hanging eth_call
// would otherwise be re-issued per request — up to 9 hanging attempts per
// status request) and callers get an immediate 503 instead of hanging for
// the full transport retry cycle.
let airdropCache = { at: 0, data: null, failedAt: 0 };
let airdropFetch = null; // single-flight handle
const AIRDROP_STATE_TTL_MS = 6000;

function airdropUnavailable() {
  return httpError(503, 'RPC temporarily unavailable — airdrop state unavailable; try again shortly');
}

async function fetchAirdropState() {
  // Timestamps are taken at COMPLETION, not start: a hanging fetch can take
  // the full transport retry cycle (~60s), and a start-stamped TTL would be
  // expired before the result/failure ever lands, defeating the collapse.
  try {
    const [windowOpen, totalClaims, remaining] = await Promise.all([
      readViewContract('isClaimWindowOpen'),
      readViewContract('totalClaims'),
      readViewContract('claimsRemaining'),
    ]);
    noteWindow(windowOpen);
    const data = {
      address: AIRDROP_ADDRESS,
      token: ZKM_TOKEN_ADDRESS,
      merkleRoot: MERKLE_ROOT,
      claimWindowOpen: windowOpen,
      totalClaims: totalClaims.toString(),
      claimsRemaining: remaining.toString(),
      claimAmountWei: CLAIM_AMOUNT_WEI.toString(),
      claimDeadlineTs: CLAIM_DEADLINE_TS.toString(),
      claimDeadlineIso: new Date(Number(CLAIM_DEADLINE_TS) * 1000).toISOString(),
    };
    airdropCache = { at: Date.now(), data, failedAt: 0 };
    return data;
  } catch (e) {
    airdropCache = { at: 0, data: null, failedAt: Date.now() };
    log('warn', 'airdrop state fetch failed — negative-cached as 503 for one TTL window', {
      error: oneLine(e.message),
    });
    throw airdropUnavailable();
  }
}

async function airdropState() {
  const now = Date.now();
  if (airdropCache.data && now - airdropCache.at < AIRDROP_STATE_TTL_MS) return airdropCache.data;
  if (now - airdropCache.failedAt < AIRDROP_STATE_TTL_MS) {
    const err = airdropUnavailable();
    err.quiet = true; // collapsed repeat — router skips the per-request error+stack log
    throw err;
  }
  if (!airdropFetch) {
    airdropFetch = fetchAirdropState().finally(() => {
      airdropFetch = null;
    });
  }
  return airdropFetch;
}

/**
 * Cache a never-rejecting fetch for ttlMs, counted from its COMPLETION (see
 * fetchAirdropState). Concurrent misses share one upstream call.
 */
function cached(ttlMs, fetchValue) {
  let at = 0;
  let value;
  let inFlight = null;
  return async () => {
    if (at !== 0 && Date.now() - at < ttlMs) return value;
    inFlight ??= fetchValue().then((v) => {
      value = v;
      at = Date.now();
      inFlight = null;
      return v;
    });
    return inFlight;
  };
}

const currentFeesPublic = cached(6000, () => publicClient.estimateFeesPerGas({ type: 'eip1559' }).catch(() => null));

// RPC liveness probe, TTL-cached (~4s): /api/status is publicly pollable, so
// an uncached getBlockNumber per request would let anyone amplify RPC load on
// the very transport the relayer needs for simulations and broadcasts.
const checkRpcHealth = cached(4000, () => publicClient.getBlockNumber().then(() => true, () => false));

// ── routes ─────────────────────────────────────────────────────────────────

async function handleStatus() {
  const airdrop = await airdropState();
  const fees = await currentFeesPublic();
  const donations = tracker.totals();
  const rpcHealthy = await checkRpcHealth();
  const estGas = 404_000n; // documented full-claim tx gas
  return {
    name: 'zkmist-relay',
    version: RELAY_VERSION,
    chain: { id: CHAIN_ID, name: CHAIN_NAME },
    dryRun: config.dryRun,
    rpcHealthy,
    airdrop,
    relay: {
      address: config.dryRun ? null : config.relayAddress,
      ...balanceFields(),
      minBalanceWei: config.minRelayBalanceWei.toString(),
      minBalanceEth: Number(formatEther(config.minRelayBalanceWei)),
      needsDonations: needsDonations(),
      donateAt: donationAddress(),
      stats: relayer.stats(),
    },
    donations: {
      trackedCount: donations.count,
      trackedTotalWei: donations.totalWei.toString(),
      trackedTotalEth: Number(formatEther(donations.totalWei)),
    },
    fees: fees
      ? {
          maxFeePerGasGwei: Number(formatGwei(fees.maxFeePerGas ?? 0n)),
          maxPriorityFeePerGasGwei: Number(formatGwei(fees.maxPriorityFeePerGas ?? 0n)),
          estClaimCostEth: Number(formatEther(estGas * (fees.maxFeePerGas ?? 0n))),
        }
      : null,
  };
}

async function handleClaimPost(req, res) {
  const { key: ip, shared: sharedBucket } = requestIp(req);
  const slot = takeRateSlot(ip, sharedBucket ? FALLBACK_RATE_MULTIPLIER : 1);
  if (!slot) {
    throw httpError(429, 'rate limit exceeded — try again later (also consider running the zkmist CLI yourself and paying your own gas, or use another relay)', {
      retryAfterSeconds: rateRetrySeconds(ip),
    });
  }
  try {
    await acceptClaim(req, res);
  } catch (e) {
    if (e?.relayFault || e?.status === 503) refundRateSlot(slot);
    throw e;
  }
}

function queueFull() {
  const err = httpError(429, `relay queue is full (${config.maxQueue}) — try again shortly`, { retryAfterSeconds: 60 });
  err.relayFault = true;
  return err;
}

async function acceptClaim(req, res) {
  // Cheap load-shedding BEFORE parsing the body or touching the RPC — a full
  // queue or an unfunded relay can't serve anyone, so say so immediately.
  if (relayer.queue.length >= config.maxQueue) throw queueFull();
  // Donation circuit-breaker: don't queue work we can't pay for.
  if (!config.dryRun && needsDonations()) {
    throw httpError(
      503,
      'relay is out of gas — submission refused to avoid wasting your time; please donate ETH to keep free claims running',
      {
        donateAddress: config.relayAddress,
        donateUrl: BASESCAN_ADDR_URL + config.relayAddress,
        retryAfterSeconds: 600,
      }
    );
  }

  const raw = await readBody(req);
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    throw httpError(400, 'body is not valid JSON — POST the proof file emitted by `zkmist prove`');
  }

  const v = validateProofFile(body);
  if (!v.ok) throw httpError(400, 'proof validation failed', { errors: v.errors });

  const claim = v.claim;

  // Dedup by nullifier (idempotent replays).
  const existing = relayer.findByNullifier(claim.nullifier);
  if (existing) {
    await relayer.reconcile(existing); // its tx may have landed since we last looked
    if (existing.state === 'mined') {
      send(res, 200, {
        duplicate: true,
        id: existing.id,
        state: existing.state,
        txHash: existing.txHash,
        txUrl: BASESCAN_TX_URL + existing.txHash,
        message: 'this nullifier was already relayed and mined',
      });
      return;
    }
    if (existing.state === 'queued' || existing.state === 'pending') {
      send(res, 200, {
        duplicate: true,
        id: existing.id,
        state: existing.state,
        queueDepth: relayer.stats().queueDepth,
        txHash: existing.txHash,
        message: 'this nullifier is already in the relay queue',
      });
      return;
    }
    // failed/unknown → only allow a fresh attempt if the nullifier is unspent.
    // The old record stays bound until enqueue() replaces it: it may carry the
    // nonce of a tx that can still land, which the new attempt must reuse.
    let claimedOnChain;
    try {
      claimedOnChain = await readViewContract('isClaimed', [claim.nullifier]);
    } catch {
      // Conservative: no resubmission without a definitive on-chain answer.
      throw httpError(
        503,
        'RPC temporarily unavailable — cannot verify nullifier state for resubmission; try again shortly'
      );
    }
    if (claimedOnChain) {
      send(res, 200, {
        duplicate: true,
        id: existing.id,
        state: existing.state,
        claimedOnChain: true,
        message: 'this nullifier is spent on-chain; the claim happened (possibly via another route)',
      });
      return;
    }
  }

  // On-chain pre-flight: window + nullifier. A transient RPC error here is
  // a server-side outage, not a bad request — answer 503 (like the
  // resubmission path below) instead of an unhandled 500.
  let windowOpen, claimed;
  try {
    [windowOpen, claimed] = await Promise.all([
      readViewContract('isClaimWindowOpen'),
      readViewContract('isClaimed', [claim.nullifier]),
    ]);
    noteWindow(windowOpen);
  } catch {
    throw httpError(503, 'RPC temporarily unavailable — cannot verify claim state; try again shortly');
  }
  if (!windowOpen) {
    throw httpError(409, 'claim window is closed (deadline passed or claim cap reached)');
  }
  if (claimed) {
    throw httpError(409, 'nullifier has already been claimed on-chain');
  }

  // Gas simulation — invalid proofs are rejected here, free of charge.
  // simulate() returns ok:false only when the claim itself would fail; it
  // throws on a relay-side RPC outage — answer 503 like the pre-flight reads
  // above, never a 422 that blames a valid proof.
  let sim;
  try {
    sim = await relayer.simulate(claim);
  } catch {
    throw httpError(503, 'RPC temporarily unavailable — cannot simulate claim; try again shortly');
  }
  if (!sim.ok) {
    throw httpError(422, sim.reason, { hint: 'run `zkmist verify <proof.json>` locally to debug' });
  }

  if (!config.dryRun && relayer.feesTooHigh(sim.fees)) {
    throw httpError(503, "network fees are above this relay's limit right now — please resubmit later", {
      retryAfterSeconds: 600,
    });
  }

  const maxFeeGwei = Number(formatGwei(sim.fees.maxFeePerGas));
  const estCostEth = Number(formatEther(sim.gasEstimate * sim.fees.maxFeePerGas));

  if (config.dryRun) {
    log('info', 'dry-run claim simulation passed', { nullifier: claim.nullifier, recipient: claim.recipient });
    send(res, 200, {
      dryRun: true,
      simulation: 'pass',
      nullifier: claim.nullifier,
      recipient: claim.recipient,
      gasEstimate: sim.gasEstimate.toString(),
      maxFeePerGasGwei: maxFeeGwei,
      estCostEth,
      ...(v.warnings.length > 0 ? { warnings: v.warnings } : {}),
      message:
        'relay is in DRY_RUN — the claim would be submitted for free on the live relay; nothing was broadcast',
    });
    return;
  }

  let rec;
  try {
    rec = relayer.enqueue(claim, sim.calldata, sim);
  } catch (e) {
    if (e?.code === 'DUPLICATE_IN_FLIGHT') {
      // Lost the concurrent-submission race: an identical proof is already
      // queued/pending (or just mined) — treat like an idempotent replay.
      const existing = relayer.getRecord(e.existingId);
      send(res, 200, {
        duplicate: true,
        id: e.existingId,
        state: existing?.state ?? e.existingState,
        queueDepth: relayer.stats().queueDepth,
        txHash: existing?.txHash ?? null,
        message: 'this nullifier is already being handled by the relay (concurrent submission detected)',
      });
      return;
    }
    if (e?.code === 'QUEUE_FULL') throw queueFull(); // filled up while this claim was being checked
    throw e;
  }

  send(res, 202, {
    id: rec.id,
    state: rec.state,
    nullifier: claim.nullifier,
    recipient: claim.recipient,
    queueDepth: relayer.stats().queueDepth,
    gasEstimate: sim.gasEstimate.toString(),
    maxFeePerGasGwei: maxFeeGwei,
    estCostEth,
    ...(v.warnings.length > 0 ? { warnings: v.warnings } : {}),
    message: 'queued — the relay will pay all gas; poll GET /api/claim/' + rec.id + ' for status',
    statusUrl: '/api/claim/' + rec.id,
  });
}

// ── HTML landing (for humans) ──────────────────────────────────────────────

function donateCardHtml() {
  if (claimsEnded()) {
    return `<div class="card"><h2>🏁 The airdrop has ended</h2>
<p><strong>Please do not send donations.</strong> The claim window is closed for good, so ETH sent to this relay can no longer
fund any claim — and it cannot be refunded.</p>
<p>Donation ledger: <a href="/api/donors">/api/donors</a></p></div>`;
  }
  if (config.dryRun) {
    return `<div class="card"><h2>🧪 DRY_RUN — test instance</h2>
<p><strong>Donations are not accepted here.</strong> Claims are validated + simulated only; nothing is broadcast.</p></div>`;
  }
  const bal = relayer.balanceKnown ? formatEther(relayer.getBalanceWei()) : '?';
  const needs = !relayer.balanceKnown
    ? '❔ balance temporarily unavailable'
    : relayer.needsDonations()
      ? '⚠️ LOW — please donate'
      : '✅ funded';
  return `<div class="card"><h2>💜 Donate gas (permissionless)</h2>
<p>Send native ETH on Base directly to the relay wallet — it pays for every claim:</p>
<p class="addr">${config.relayAddress}</p>
<p>Relay balance: <strong>${bal} ETH</strong> — ${needs} ·
<a href="${BASESCAN_ADDR_URL}${config.relayAddress}">basescan ↗</a> · JSON: <a href="/api/donate">/api/donate</a> · <a href="/api/donors">/api/donors</a></p>
<p class="muted">Native ETH only — ERC-20s sent here cannot pay gas. Donations are irreversible; send only what you can spare.</p></div>`;
}

function landingHtml() {
  return `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>ZKMist Free Claim Relay</title>
<style>
 body{background:#0b0e14;color:#e6e6e6;font:16px/1.6 system-ui,sans-serif;max-width:820px;margin:0 auto;padding:2rem}
 a{color:#5db2ff}code,pre{background:#161b26;border-radius:6px;padding:.1em .4em}
 pre{padding:1em;overflow-x:auto}h1{color:#fff}kbd{background:#1d2433;border-radius:4px;padding:0 .4em}
 .card{background:#11151f;border:1px solid #1f2735;border-radius:10px;padding:1.2rem 1.4rem;margin:1rem 0}
 .addr{font-family:ui-monospace,monospace;word-break:break-all;color:#7ee787;font-size:1.05em}
 .muted{color:#8b93a7}
</style></head><body>
<h1>ZKMist Free Claim Relay</h1>
<p>Permissionless gas relay for <a href="https://github.com/ph4n70mr1ddl3r/zkmist">ZKMist (ZKM)</a> —
the privacy-preserving airdrop on Base. Anyone with a valid proof can claim <strong>10,000 ZKM for free</strong>:
this relay pays all gas. Funded entirely by voluntary ETH donations from the community.</p>

${donateCardHtml()}

<div class="card"><h2>🪂 Claim for free${claimsEnded() ? ' — closed' : ''}</h2>
<ol>
<li>Generate a proof locally with the open-source CLI (never paste keys into websites):<br>
<code>zkmist fetch && zkmist check 0xYourL1Address && zkmist prove</code></li>
<li>Send the proof file to this relay (put its address, as shown in your browser, in place of <code>YOUR_RELAY_HOST</code>):<br>
<pre>PROOF=$(ls -t ~/.zkmist/proofs/zkmist_proof_*.json | head -n 1)
curl -sS -X POST https://YOUR_RELAY_HOST/api/claim \\
  -H 'Content-Type: application/json' \\
  --data-binary @"$PROOF"</pre></li>
<li>Poll the returned <code>statusUrl</code> until the claim is mined, then look up your
recipient address on <a href="https://basescan.org">basescan</a> for your 10,000 ZKM.</li>
</ol>
<p class="muted">Privacy: the relay can never alter your recipient or steal the claim (both are bound inside the ZK proof),
but it does learn your nullifier + recipient + timing. Use Tor/VPN if that matters to you — this relay does not log IPs.</p></div>

<div class="card"><h2>📊 Status</h2>
<p><a href="/api/status">/api/status</a> — live claims remaining, relay balance, queue depth, gas spent.</p></div>

<p class="muted">Unofficial community infrastructure. ZKMist contracts are immutable and unaudited — see the
<a href="https://github.com/ph4n70mr1ddl3r/zkmist/blob/master/SECURITY.md">security notes</a>. Relays are replaceable:
if this one is down, anyone can run their own from the same open code, or submit directly with <code>zkmist submit</code>.</p>
</body></html>`;
}

// ── router ─────────────────────────────────────────────────────────────────

const server = http.createServer(async (req, res) => {
  const started = Date.now();
  let url = null;
  let path = oneLine(req.url) || '/'; // raw fallback for logging when unparsable
  try {
    url = new URL(req.url ?? '/', 'http://localhost');
    // Trim trailing slashes by hand: /\/+$/ takes quadratic time on a long run
    // of slashes in mid-path, enough to stall the server with a few requests.
    let end = url.pathname.length;
    while (end > 1 && url.pathname[end - 1] === '/') end--;
    path = url.pathname.slice(0, end);
  } catch {
    /* malformed request target — handled below as 400, not a 500 */
  }
  let status = 500;

  try {
    if (!url) {
      // Malformed request target (e.g. `GET http:// HTTP/1.1`). Note:
      // asterisk-form (`OPTIONS *`) parses fine as a URL and 404s below.
      send(res, 400, { error: 'invalid request target' });
      status = 400;
      return;
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Access-Control-Max-Age': '600',
      });
      res.end();
      status = 204;
      return;
    }

    if (req.method === 'GET' || req.method === 'HEAD') {
      if (path === '/' || path === '/donate' || path === '/index.html') {
        if (req.method === 'GET' && (req.headers.accept ?? '').includes('text/html')) {
          const html = landingHtml();
          sendHtml(res, 200, html);
          status = 200;
          return;
        }
        const s = await handleStatus();
        send(res, 200, {
          name: 'zkmist-relay',
          version: RELAY_VERSION,
          description:
            'Permissionless gas relay for the ZKMist (ZKM) airdrop on Base: free claims for valid proofs, funded by voluntary ETH donations.',
          github: 'https://github.com/ph4n70mr1ddl3r/zkmist',
          endpoints: {
            'GET /api/status': 'relay + airdrop state',
            'POST /api/claim': 'submit a proof file (zkmist prove) — relay pays gas',
            'GET /api/claim/:id': 'submission status',
            'GET /api/donate': 'how to donate gas ETH (permissionless)',
            'GET /api/donors?limit=&offset=': 'donation ledger',
            'GET /health': 'liveness',
          },
          relay: s.relay,
          airdrop: s.airdrop,
        });
        status = 200;
        return;
      }

      if (path === '/health') {
        send(res, 200, { ok: true, version: RELAY_VERSION });
        status = 200;
        return;
      }

      if (path === '/api/status') {
        send(res, 200, await handleStatus());
        status = 200;
        return;
      }

      if (path === '/api/donate') {
        const donations = tracker.totals();
        const ended = claimsEnded();
        const address = donationAddress();
        send(res, 200, {
          chain: { id: CHAIN_ID, name: CHAIN_NAME },
          claimsEnded: ended,
          dryRun: config.dryRun,
          donationAddress: address,
          donationUrl: address ? BASESCAN_ADDR_URL + address : null,
          ...balanceFields(),
          needsDonations: needsDonations(),
          howTo: ended ? ['The airdrop has ended — please do not send donations; they can no longer fund any claim.'] : config.dryRun ? ['This is a DRY_RUN test instance — donations are not accepted here.'] : [
            'Send native ETH on Base to donationAddress — no permission needed.',
            'The relay wallet pays claim gas directly from its balance; your donation funds free claims.',
            `Direct transfers of at least ${formatEther(config.minDonationWei)} ETH are listed in GET /api/donors with their tx hash. ETH sent by a smart-contract wallet or another contract counts toward the balance, but is not listed there.`,
          ],
          notes: [
            'Native ETH only — ERC-20 tokens sent here cannot pay gas and will not be auto-tracked.',
            'Donations are irreversible (plain ETH transfers, no refund logic).',
            'Donating does not entitle you to ZKM or any reward — it is purely voluntary support.',
          ],
          trackedDonations: { count: donations.count, totalWei: donations.totalWei.toString() },
          recentDonations: tracker.list(5),
        });
        status = 200;
        return;
      }

      if (path === '/api/donors') {
        const limitRaw = Number(url.searchParams.get('limit') ?? 50);
        const offsetRaw = Number(url.searchParams.get('offset') ?? 0);
        const limit = Math.min(Math.max(Number.isFinite(limitRaw) ? Math.trunc(limitRaw) : 50, 1), 200);
        const offset = Math.max(Number.isFinite(offsetRaw) ? Math.trunc(offsetRaw) : 0, 0);
        const donations = tracker.totals();
        send(res, 200, {
          total: donations.count,
          totalWei: donations.totalWei.toString(),
          limit,
          offset,
          donations: tracker.list(limit, offset).map((d) => ({ ...d, txUrl: BASESCAN_TX_URL + d.txHash })),
        });
        status = 200;
        return;
      }

      const claimMatch = path.match(/^\/api\/claim\/([0-9a-fA-F-]{36})$/);
      if (claimMatch) {
        const rec = relayer.getRecord(claimMatch[1]);
        if (!rec) {
          send(res, 404, { error: 'unknown submission id' });
          status = 404;
          return;
        }
        const earlierTx = relayer.earlierTxHash(rec);
        const txHash = rec.txHash ?? earlierTx;
        send(res, 200, {
          id: rec.id,
          state: rec.state,
          // false while a chain reorganization could still undo a mined claim
          ...(rec.state === 'mined' ? { confirmed: rec.confirmed !== false } : {}),
          nullifier: rec.nullifier,
          recipient: rec.recipient,
          claimAmountWei: CLAIM_AMOUNT_WEI.toString(),
          txHash,
          txUrl: txHash ? BASESCAN_TX_URL + txHash : null,
          blockNumber: rec.blockNumber,
          gasUsed: rec.gasUsed,
          gasPaidBy: 'relay (free for claimant)',
          attempts: rec.attempts,
          needsDonations: rec.needsDonations === true,
          createdAt: rec.createdAt,
          minedAt: rec.minedAt,
          error: rec.error,
          ...(rec.note ? { note: rec.note } : {}),
          ...(earlierTx && !claimsEnded()
            ? { note: 'a transaction from an earlier submission of this claim (txHash) may still be mined — if it is, this status becomes "mined"' }
            : {}),
          ...(rec.supersededBy
            ? {
                supersededBy: rec.supersededBy,
                statusUrl: '/api/claim/' + rec.supersededBy,
                note: 'this attempt failed and was resubmitted — poll statusUrl for the live status',
              }
            : {}),
        });
        status = 200;
        return;
      }
    }

    if (req.method === 'POST' && path === '/api/claim') {
      await handleClaimPost(req, res);
      status = res.statusCode;
      return;
    }

    send(res, 404, { error: 'not found' });
    status = 404;
  } catch (e) {
    const failure = errorResponse(e); // hides internal errors; they are logged, redacted, instead
    status = failure.status;
    if (status === 503) failure.payload.retryAfterSeconds ??= RPC_RETRY_AFTER_S;
    if (status >= 500 && !e.quiet) {
      log('error', 'request failed', { path, error: oneLine(e.message), stack: oneLine(e.stack) });
    }
    send(res, status, failure.payload);
    if (e.destroyAfterResponse) {
      // The 413/408 response is out — now reclaim the socket from a client
      // that is still uploading (or stalling). 'close' fires after 'finish'
      // on normal completion too, where destroy() is a harmless no-op.
      res.on('close', () => req.destroy());
    }
  } finally {
    // PRIVACY: method + path + status only. No IPs, no bodies, no headers.
    log('info', `${req.method} ${path} -> ${status}`, { ms: Date.now() - started });
  }
});

server.requestTimeout = 30_000;
server.headersTimeout = 15_000;

// ── start ──────────────────────────────────────────────────────────────────

async function main() {
  await bootChecksWhenReachable();
  await relayer.refreshBalance(); // populate the cache BEFORE accepting traffic (avoids spurious boot-time 503s)
  await new Promise((resolve, reject) => {
    // Without an 'error' listener, a listen failure (EADDRINUSE, bad host…)
    // emits an unhandled 'error' event — a raw stack trace that bypasses
    // main().catch and the structured fatal-startup log. Rejecting routes it
    // through the normal fatal-error path instead.
    server.once('error', reject);
    server.listen(config.port, config.host, resolve);
  });
  // Only once the port is ours: a second copy started by mistake must exit
  // without touching the chain or the ledgers of the running one.
  relayer.start();
  tracker.start();
  log('info', `relay listening`, { url: `http://${config.host}:${config.port}` });
  if (config.dryRun) {
    log('warn', 'DRY_RUN mode: claims are validated + simulated but never broadcast');
  } else {
    log('info', 'donation address (relay gas wallet)', {
      address: config.relayAddress,
      url: BASESCAN_ADDR_URL + config.relayAddress,
    });
  }
}

main().catch((e) => {
  log('error', 'fatal startup error', { error: oneLine(e.message) });
  process.exit(1);
});

function shutdown(signal) {
  log('info', `${signal} received — shutting down gracefully`);
  const saveAll = () => {
    submissionsStore.flush();
    donationsStore.flush();
  };
  // Requests still in flight can change the ledgers until the very end.
  const exit = () => {
    saveAll();
    process.exit(0);
  };
  server.close(exit);
  tracker.stop();
  saveAll();
  // Deliberately NOT unref'd: this is the last-resort hard exit. If an
  // in-flight request keeps the event loop alive past server.close, the
  // process must still die instead of lingering until requestTimeout.
  setTimeout(exit, 3000);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
