# zkmist-relay — Free Claims for Everyone, Funded by Donations

A **permissionless gas relay** for [ZKMist (ZKM)](https://github.com/ph4n70mr1ddl3r/zkmist) — the
fully community-owned, privacy-preserving airdrop on Base.

- 🪂 **Anyone can claim for free** — POST your proof file, the relay pays all gas and submits
  `ZKMAirdrop.claim(proof, nullifier, recipient)` on Base mainnet. You keep 10,000 ZKM.
- 💜 **Anyone can donate gas** — send native ETH on Base straight to the relay wallet.
  No permission, no custodian logic, no accounts. Every wei goes to funding free claims.
- 🔒 **The relay cannot steal anything** — `recipient`, `nullifier`, and the Merkle root are bound
  *inside* the Halo2-ZK proof. A relay can only choose *when/whether* to broadcast, never *who gets paid*.

> Unofficial community infrastructure. ZKMist contracts are **immutable and unaudited** — read the
> upstream [SECURITY.md](https://github.com/ph4n70mr1ddl3r/zkmist/blob/master/SECURITY.md) before claiming.

---

## Pinned on-chain facts (immutable)

| Component | Value |
|---|---|
| Chain | Base mainnet (chain ID `8453`) |
| ZKMAirdrop | [`0x4c750652C84Ce52215c093Bd693f63DefDbAe14a`](https://basescan.org/address/0x4c750652C84Ce52215c093Bd693f63DefDbAe14a) |
| ZKMToken | [`0xdd602129a871558d83c2517dc0e891db8f7efe0e`](https://basescan.org/address/0xdd602129a871558d83c2517dc0e891db8f7efe0e) |
| Claim | `claim(bytes proof, bytes32 nullifier, address recipient)` — selector `0x49ea6e7d` |
| Per claim | 10,000 ZKM, ~404k total tx gas |
| Window | until `2027-01-01T00:00:00Z` or 1,000,000 claims |

At boot the relay **verifies it is talking to the real deployment** (chain ID + on-chain
`merkleRoot` must match the pinned `0x00cf0f…c0ba`) and refuses to start otherwise. While the RPC doesn't
answer, it waits.

---

## How it works

```
Claimant (local)                    This relay                          Base mainnet
  │                                   │                                    │
  │ zkmist prove  →  proof.json       │                                    │
  │  (recipient bound in ZK proof)    │                                    │
  │  POST /api/claim ───────────────▶ │ validate (CLI-mirroring)           │
  │                                   │ gas simulation (free)              │
  │                                   │ queue → sign → broadcast ────────▶ │ claim() — relay pays gas
  │  ◀── {id, statusUrl} ──────────── │                                    │ mints 10,000 ZKM → recipient
  │  GET /api/claim/:id  … mined ✅    │                                    │
  │                                   │                                    │
  Donor ─── send ETH on Base ────────▶│ relay wallet balance ↑             │
```

### Safety design

| Layer | Mechanism |
|---|---|
| Proof tampering | Impossible to redirect funds — public inputs are constrained by the circuit |
| Invalid-proof griefing | Every submission is gas-simulated **before** signing: bad proofs are rejected at zero cost (`422`), and nothing is broadcast while the chain can't be read (`503`). A claim already queued by then waits for the RPC to come back (up to 6 hours, counted anew after a restart) |
| Wrong-network / wrong-contract | Proof file's `chainId` + `contractAddress` pinned; RPC's `chainId` + `merkleRoot` verified at boot |
| Already-claimed / deadline / cap | Re-checked on-chain before broadcast (`isClaimed`, `isClaimWindowOpen`) |
| Nonce chaos | Strictly sequential queue, explicit nonces, boot recovery for interrupted txs |
| Stuck txs | Same-nonce fee escalation (max 3 bumps: 1.3×/1.6×/1.9× of the original, or the current network price if that is higher, never above `MAX_FEE_GWEI`). A tx that already pays as much is re-sent unchanged instead, so repeated rounds don't drive the fee up while the network price stays the same. Escalation stops early if the nullifier turns up claimed on-chain or the claim window closes. A tx still stuck after that is re-priced before any later claim is sent, since it would block them all. With no later claim, it is submitted again while the queue is idle: within about 30 seconds, then after pauses growing from 5 minutes to 1 hour |
| Donation exhaustion | Circuit breaker: when balance < `MIN_RELAY_BALANCE_ETH`, new claims get `503` + the donation address; `/api/status` shows `needsDonations`. Once the claim window has closed for good, the relay stops asking for donations |
| Request spam | Per-IP fixed-window rate limit (in-memory only) + queue cap (`429`) |
| Duplicate submissions | Nullifier dedup by idempotent replay + synchronous in-queue race guard (`enqueue` refuses while the same nullifier is queued/pending). Resubmitting an `unknown` claim reuses its nonce, so only one of its txs can ever be mined |
| Status RPC abuse | `/api/status` chain reads are TTL-cached (≈4–6s), so polling cannot amplify RPC load on the relay's transport |
| Privacy | **No IP logging, no body logging.** Logs carry only method/path/status and public identifiers (nullifier, recipient, tx hash). IPs are used solely for the in-memory rate limiter and never persisted or emitted. The ledger on disk (`DATA_DIR`) keeps the nullifier, recipient, tx hashes and times of the last ~1,000 submissions, including ones that were never sent; the proof itself is deleted once the claim is final |

### What the relay learns about you (be aware)

Your proof contains your `nullifier` and `recipient`, so the operator of any relay learns those plus
your submission timing (and IP, unless you use Tor/VPN — **this relay does not log IPs**, but treat
all infrastructure as untrusted). If that bothers you, submit yourself with `zkmist submit` — the
contracts are permissionless; relays are a convenience, never a requirement.

---

## API

| Endpoint | Description |
|---|---|
| `GET /` | Human landing page (HTML) or JSON index |
| `GET /api/status` | Airdrop state (claims remaining, deadline), relay balance, queue depth, gas spent, fee estimate. While the RPC doesn't answer it is still a `200`, with `rpcHealthy: false` and `airdrop: null` |
| `POST /api/claim` | Submit a proof file (the exact JSON emitted by `zkmist prove`). If the relay already handles that claim, the answer has `duplicate: true` and the `recipient` it pays; a `note` warns if the proof you just sent names another one, since it is not used |
| `GET /api/claim/:id` | Submission status: `queued → pending → mined` (or `failed`/`unknown`) + tx hash; while the relay can't reach Base, a claim stays `queued` with a `note`; a resubmitted failed attempt links to its replacement via `supersededBy`; if a resubmission is refused while an earlier tx may still be mined, a `note` says so and `txHash` is that tx. A `mined` claim has `confirmed: true` once it is at least 10 blocks deep and 20 seconds old; if a reorg removes it before that, it becomes `unknown` and can be resubmitted |
| `GET /api/donate` | Donation address + how-to + live balance |
| `GET /api/donors?limit=50&offset=0` | Ledger of direct donations (tx hash, donor, amount, confirmations) |
| `GET /health` | Liveness |

### Claim (free) — curl

```shell
# generate a proof locally with the open-source CLI first:
#   zkmist fetch && zkmist check 0xYourL1Address && zkmist prove
PROOF=$(ls -t ~/.zkmist/proofs/zkmist_proof_*.json | head -n 1)   # newest proof
curl -sS -X POST https://YOUR_RELAY_HOST/api/claim \
  -H 'Content-Type: application/json' \
  --data-binary @"$PROOF"

# → {"id":"…","state":"queued","statusUrl":"/api/claim/…"}
curl -sS https://YOUR_RELAY_HOST/api/claim/<id>     # poll until state == mined
```

Responses: `202` queued · `200` duplicate/idempotent replay · `400` validation · `409` already
claimed / window closed · `422` proof rejected by on-chain simulation ·
`429` rate-limited or queue full · `503` relay out of gas (donate!) or RPC unavailable
(says nothing about your proof — try again shortly). `429` and `503` answers say how long
to wait, in the `Retry-After` header and as `retryAfterSeconds`.

### Donate (permissionless)

Send **native ETH on Base** to the relay wallet address (see `GET /api/donate`). That wallet *is*
the gas payer, so donations directly fund free claims. Plain ETH transfers only:

- ✅ direct transfers from a regular wallet, any amount — recorded in `/api/donors` from
  `MIN_DONATION_ETH` up (smaller ones still fund claims)
- ✅ ETH from smart-contract wallets (e.g. Coinbase Smart Wallet, Safe) or other contracts funds claims
  too, but arrives as an internal transfer: it shows in the balance, **not** in `/api/donors`
- ⚠️ **ERC-20s cannot pay gas** — tokens sent to the relay wallet are *not* usable and *not* auto-tracked
- ⚠️ donations are irreversible plain transfers; there is no refund logic and no reward

Donation tracking scans new Base blocks for successful transfers to the relay address, staying 25 blocks (about
5 seconds) behind the newest one so that a short reorg can't hide a donation, and confirms
them after `DONATION_CONFIRMATIONS` blocks (and at least 20 seconds) if the tx is still on the chain. Stretches in which
the wallet's balance and nonce did not change contain no donation and are skipped. A donation that a reorg removed
for good is dropped from the ledger.

---

## Running your own relay

```shell
npm install
npm test                      # unit tests (validation, queue engine, ledgers, store)

# keyless smoke test against live mainnet (validates + simulates, never broadcasts):
npm run start:dry-run

# production:
cast wallet new               # generate a FRESH wallet — this is your relay + donation address
cp .env.example .env          # set RELAY_PRIVATE_KEY, tune limits
npm start                     # binds 127.0.0.1:8080 by default — put a reverse proxy + TLS in front
```

### Configuration (env / `.env`)

| Var | Default | Meaning |
|---|---|---|
| `RELAY_PRIVATE_KEY` | — | Relay gas wallet key (= donation address): 64 hex digits, with or without `0x`. Required unless `DRY_RUN=1` |
| `BASE_RPC_URL` | `https://mainnet.base.org` | Base RPC. Prefer your own/private node |
| `HOST` / `PORT` | `127.0.0.1` / `8080` | HTTP bind |
| `MIN_RELAY_BALANCE_ETH` | `0.001` | Below this, new claims are refused with a donate hint, also those already queued. About this much of the donations stays unspent, so keep it small; each claim's worst-case cost is also checked before sending |
| `MAX_FEE_GWEI` | `0.5` | Most the relay will pay per gas. Above it, claims are refused (`503`) until fees drop; fee bumps never exceed it |
| `MAX_QUEUE` | `64` | Max queued submissions before `429` |
| `RATE_WINDOW_MIN` / `RATE_MAX` | `60` / `5` | Per-IP claim limit (fixed window). IPv6 clients are limited per `/64` network. Requests the relay itself can't serve (`503`, full queue) don't count, up to 10× the limit |
| `TRUST_PROXY` | `0` | Set `1` behind a reverse proxy. Rate limiting then keys on the **last** `X-Forwarded-For` hop (the one your proxy appended), which must parse as a literal IP — leftmost entries are client-controlled and never trusted. Requests without a usable IP in that header (misconfigured proxy, health probes) share one fallback bucket with a 20× budget, so a missing-XFF setup degrades to a bounded shared limit instead of locking everyone out. If left at `0` behind a proxy, all clients share one normal limit; the relay logs a warning when it notices. Configure the proxy to pass the real client IP (nginx: `proxy_set_header X-Forwarded-For $remote_addr;`) |
| `TRUSTED_PROXIES` | — | Only with `TRUST_PROXY=1`. `X-Forwarded-For` is honored only from loopback/private addresses; if your proxy or CDN connects from any other address (public, `100.64.0.0/10`, …), list its IPs / CIDR ranges here, comma-separated. Otherwise all its users share one normal limit; the relay logs a warning when it notices |
| `DONATION_CONFIRMATIONS` | `8` | Blocks before a donation is marked confirmed; it also takes at least 20 seconds, since Base makes several blocks per second |
| `DONATION_SCAN_FROM` | startup head | Optional block to backfill donation history from; can be set or changed at any time. Fast if your RPC serves old balances (the public default does). Otherwise every block is read, and a day of Base (~430,000 blocks) takes many hours, so start at your wallet's first donation, not earlier |
| `MIN_DONATION_ETH` | `0.00001` | Smallest transfer listed in `/api/donors`. Keeps dust spam from growing the ledger forever |
| `DATA_DIR` | `./data` | Ledger persistence (submissions + donations) |
| `DRY_RUN` | `0` | `1` = validate + simulate only, no key needed. No donation address is shown. `true/false`, `yes/no`, `on/off` also work here and for `TRUST_PROXY`; anything else refuses to start |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error`; anything else refuses to start |

### Operations runbook

- **Fund it**: send Base ETH to the relay address. A claim uses ~404k gas: ≈ 0.000003 ETH
  at 0.007 gwei, ≈ 0.00002 ETH at 0.05 gwei. No new claim is sent
  while the balance is below `MIN_RELAY_BALANCE_ETH`. `GET /api/status → relay.balanceEth` /
  `needsDonations` is your gauge. The balance is `null` until it has been read once.
- **Monitor**: poll `/api/status` (or `GET /health`); alert on `rpcHealthy: false`, not only on the HTTP status. Watch `relay.stats` — `unknown` claims are
  re-checked every 30s and become `mined` or `failed` once their tx can be settled, or `failed` once the claim has landed via another route or the claim window has closed (a receipt found later still corrects that); `failed` with "out of gas" means: ask for donations.
- **Keep it running**: use a process supervisor (e.g. systemd with `Restart=always`). If the RPC doesn't
  answer at startup, the relay keeps trying (pauses of 1 to 30 seconds) and starts listening once it does;
  a wrong chain, contract or setting makes it exit at once.
- **One copy per wallet**: never run two relays with the same key or `DATA_DIR`. A second copy on the same
  port exits before touching anything; on a different port nothing stops it.
- **Interrupted txs**: each signed tx is flushed to disk *before* it is sent; if that write fails (e.g. disk
  full), the claim fails and nothing is sent. On restart the relay
  re-sends the identical tx if the claim is still open, waits for its receipt (45s) before touching
  the rest of the queue, then marks it `unknown`. A resubmitted `unknown` claim reuses the old nonce
  until that nonce is spent, so a claim is never mined twice.
- **Sweep / rotate key**: the wallet is a plain EOA — `cast send` from it to move ETH (stop the
  relay first so nothing is mid-flight). ERC-20s mistakenly sent there must be swept manually
  (`cast send <token> "transfer(address,uint256)" …`). You can keep `DATA_DIR` when rotating: claims
  still `unknown` from the old wallet are resubmitted from the new one. The exception is a ledger last
  written by a version that did not record the sending wallet: let its `unknown` claims settle first.
- **Deploy hardening**: run behind nginx/Caddy with TLS; set `TRUST_PROXY=1`; point
  `BASE_RPC_URL` at a node you control; put the key in a secrets manager, not a plaintext `.env`,
  if your threat model requires it.

### Single-operator honesty note

This relay is *non-custodial by construction* (it cannot redirect proofs) but a malicious operator
could simply **refuse service** or delay submissions. Mitigations: the code is small and readable,
and the airdrop is permissionless — anyone can run their own relay from this repo, or submit
directly with `zkmist submit`. No trust required.

---

## Development

```
src/
  constants.js   pinned mainnet facts + ABIs (selector cross-checked vs `cast sig`)
  config.js      env loading/validation
  proof.js       proof-file validation — mirrors the zkmist CLI's checks exactly
  relayer.js     simulation + sequential nonce-safe queue + fee escalation + recovery
  donations.js   block-scanning donation ledger
  store.js       atomic JSON persistence
  server.js      HTTP API + HTML landing + rate limiting
test/            unit tests
```

```shell
npm test                # unit
npm run start:dry-run   # live-RPC smoke test (no key, no broadcasts)
```

Verified live against Base mainnet: boot pinning (chain ID + Merkle root), `/api/status` reading
real claim state, forged proofs rejected via free simulation (`422 invalid proof`), rate limiting,
donation endpoints.

## License

[MIT](LICENSE). Links to the upstream ZKMist project: [README](https://github.com/ph4n70mr1ddl3r/zkmist) ·
[Claiming guide](https://github.com/ph4n70mr1ddl3r/zkmist/blob/master/CLAIMING_GUIDE.md) ·
[BitcoinTalk [ANN]](https://bitcointalk.org/index.php?topic=5602128)
