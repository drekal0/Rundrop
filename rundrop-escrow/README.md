# rundrop-escrow

A code-gated USDC escrow contract for dispatch delivery, on Soroban.

Payment for a delivery is locked in the contract and released only when the rider
submits the receiver's code. The code is a hashlock preimage: the contract stores
`sha256(preimage)` when the delivery is created and pays out only when someone presents a
`preimage` that hashes to it. On release, the locked USDC splits atomically to the
rider, the merchant, and the platform in a single transaction. Nothing is held by
an app server — the contract holds the money.

The current version, with events and batch funding, is live on testnet. Its contract ID,
the test USDC token and sample transactions are in
[`deployments/testnet.json`](./deployments/testnet.json). The backend and the app plug
into the interface below.

## Why a hashlock

The delivery code doubles as cryptographic proof-of-delivery. The receiver holds a
code they only reveal once the package is in hand; the rider submits it to unlock
payment. Because the on-chain commitment is a hash, the code itself never has to
touch the chain until redemption, and a leaked commitment can't be used to release
funds without the actual preimage. Use a high-entropy preimage (a 128-bit value
delivered as a QR payload) — a short 6-digit code with a public hash is
brute-forceable and must not be the on-chain secret.

## State machine

```
create_delivery ──▶ Pending
                      │ fund / fund_batch (funder authorizes, USDC pulled in)
                      ▼
                    Funded ──── confirm_delivery(preimage ✓) ──▶ Released (split paid)
                      │  │
                      │  └───── cancel (funder) ─────────────────▶ Refunded
                      │
                      │ timeout (past cutoff, permissionless)
                      ▼
                   Disputed ──── resolve(Release) ──────────────▶ Released (split paid)
                      └───────── resolve(Refund) ───────────────▶ Refunded
```

A timeout never auto-refunds and never auto-releases. On-chain, "the rider never
delivered" and "the receiver is withholding the code to force a refund" are
indistinguishable, so an expired escrow moves to a **locked Disputed state** that
only the platform admin can resolve. This removes the incentive to game the clock.

## Interface

| Function | Auth | Effect |
|---|---|---|
| `init(admin)` | — (once) | Sets the platform admin that can resolve disputes. |
| `create_delivery(id, funder, rider, merchant, platform, token, split, code_hash, timeout_ledger)` | — | Registers the hashlock and payout split. Moves no money. |
| `fund(id)` | funder | Pulls `split.total()` of `token` into the contract. `Pending → Funded`. |
| `fund_batch(ids)` | funder | Funds many deliveries with one signature and one combined transfer. All or nothing. |
| `confirm_delivery(id, preimage)` | rider | If `sha256(preimage) == code_hash`, splits the USDC atomically. `Funded → Released`. |
| `cancel(id)` | funder | Refunds the funder while still `Funded`. `Funded → Refunded`. |
| `timeout(id)` | anyone | After `timeout_ledger`, locks the escrow. `Funded → Disputed`. No money moves. |
| `resolve(id, outcome)` | admin | Resolves a dispute: `Release` pays the split, `Refund` returns the funder. |
| `get_delivery(id)` / `get_admin()` | — | Views. |

`split` is `Split { rider, merchant, platform }` in stroops (USDC has 7 decimals,
so `1_0000000` = 1 USDC). `confirm_delivery` requires **both** the rider's
signature and a valid preimage, so a leaked hash alone can't release funds and no
third party can front-run the rider.

### Batch funding

`fund_batch` either funds every delivery in the list or none of them. All deliveries
must share the same funder and token, and an id can't appear twice. A batch of 40 is
covered by a test that runs under the SDK's snapshot of mainnet limits.

### Events

Every state change emits one event, so an off-chain service can follow a delivery
without polling. The topics are `("rundrop", <name>, delivery_id)`, and the data is a
map keyed by field name.

| Event | Emitted by | Data |
|---|---|---|
| `created` | `create_delivery` | `funder`, `rider`, `merchant`, `platform`, `token`, `split`, `timeout_ledger` |
| `funded` | `fund`, `fund_batch` (one per delivery) | `total` |
| `released` | `confirm_delivery`, `resolve(Release)` | `rider_amt`, `merchant_amt`, `platform_amt` |
| `refunded` | `cancel`, `resolve(Refund)` | `funder`, `total` |
| `disputed` | `timeout` | `timeout_ledger` |

A rejected call emits nothing. `create_delivery` needs no signature, so anyone can
cause a `created` event: an indexer should ignore ids it didn't create.

### One machine, two modes

Prepaid escrow and the settlement rail are the same contract. The only difference
is who calls `fund` — the buyer (prepaid) or the merchant/platform (settlement) —
and, on unwind, the refund always returns to that funder. No second contract.

### Errors

`AlreadyInitialized`, `NotInitialized`, `DeliveryExists`, `DeliveryNotFound`,
`InvalidStatus`, `InvalidAmount`, `InvalidCode`, `NotTimedOut`, `EmptyBatch`,
`BatchMismatch` (a batch mixes funders or tokens).

## Build, test, deploy

Tested against `soroban-sdk` 25.3.2, as pinned in the committed `Cargo.lock`.

```bash
# Unit tests (native — no wasm target needed)
cargo test

# Deploy a new contract to testnet
# (needs the Stellar CLI and `rustup target add wasm32v1-none`)
scripts/deploy-testnet.sh --force
```

**Don't redeploy unless you mean to.** Every run creates a new contract with a new ID, and
the backend and app then have to switch to it. The script stops if
`deployments/testnet.json` exists, unless you pass `--force`.

The script deploys and initializes the contract, creates a test USDC token, and runs a
sample settlement: create, `fund_batch`, `confirm_delivery` and `cancel`. It writes the
contract IDs, public addresses and transaction hashes to `deployments/testnet.json`.

The first run creates the admin, token issuer and sample keys in the Stellar CLI's config
folder. Back up `rundrop-admin`, `rundrop-issuer` and `rundrop-platform` with
`stellar keys secret <name>`, and never commit them. Without the admin key, nobody can
resolve disputes. Without the issuer key, nobody can create more test USDC.

On mainnet, `token` is the real USDC contract.

## What's next (plugs into this interface)

1. **Backend coordinator** — generates the 128-bit preimage, computes `code_hash`
   for `create_delivery`, and delivers the code to the receiver as a QR. Do not
   persist the plaintext preimage; if the server can reproduce it, it can
   self-release and the escrow is no longer trustless.
2. **Three frontend surfaces** (repointed from the existing wallet app) — funder
   (create + fund + sign), rider (assigned deliveries + confirm-with-code + sign),
   payout/cash-out.
3. **QR / code delivery** — receiver shows, rider scans; short code as verbal fallback.
4. **SEP-24 off-ramp** — from the payout screen (testnet anchor or a labeled stub).

## Note on the first-cut trade-offs

`cancel` is available to the funder while `Funded`; since pickup isn't tracked
on-chain, a production build should gate cancel to pre-pickup via coordinator state.
After a `timeout` locks an escrow to `Disputed`, the rider can no longer self-release
even with a valid code — resolution goes through the admin. Both are deliberate
MVP simplifications, called out here rather than hidden.
