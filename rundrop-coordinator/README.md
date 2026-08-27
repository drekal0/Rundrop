# rundrop-coordinator

The off-chain glue for Rundrop. It mints the delivery code, hands it to the
receiver, and then forgets it — so the rider can only obtain the code by actually
showing up. The on-chain escrow (`rundrop-escrow`) does the trustless part; this
service does the parts a contract can't: entropy, code delivery, and off-chain
metadata.

## The one design rule

**The coordinator never retains the preimage.** It generates a 128-bit code,
returns it exactly once (for the caller to deliver to the receiver), stores only
`sha256(preimage)`, and exposes no endpoint that hands the code back to a rider.

Why this matters: the code is proof-of-delivery. If the rider could pull it from a
server, "delivery" would mean nothing. On-chain, releasing funds already needs the
rider's signature *and* a valid preimage — so a leaked hash is useless — but the
preimage must still reach only the receiver, or the proof is theatre. The store has
no preimage field; the read endpoints are tested to never leak it.

## Wire format (read this before touching the code path)

The preimage is **16 raw bytes**. `preimageHex` and `preimageB64url` encode those
exact bytes. The contract, this service, and the rider app all hash the **raw
bytes**, never the encoded string. A fixed vector — `sha256(0x00..0x0f)` =
`be45cb…8991` — is asserted in both this repo's `crypto.test.ts` and the contract's
`test.rs`, so the two stacks provably agree.

The QR encodes `rundrop:<deliveryId>:<preimageB64url>`. The rider app splits on `:`,
base64url-decodes the last part to 16 bytes, and submits those to `confirm_delivery`.

## API

| Method & path | Purpose |
|---|---|
| `POST /deliveries` | Mint a code, register metadata, return the code **once** (with QR) plus the exact `create_delivery` args. |
| `GET /deliveries` / `GET /deliveries/:id` | Read metadata + status. Never includes the code. |
| `POST /deliveries/:id/verify` | Pre-check a scanned code against the stored hash before spending a tx. Reveals nothing. |
| `PATCH /deliveries/:id/status` | Mirror on-chain status for UX (`created`/`funded`/`released`/`refunded`/`disputed`). |
| `GET /healthz` | Liveness. |

`POST /deliveries` body: `funder`, `rider`, `merchant`, `platform`, `token` (all
Stellar addresses), `split` (`{ rider, merchant, platform }` as stroop strings,
rider > 0), `timeoutLedger` (absolute ledger sequence), optional `package` and
`receiverContact`. Amounts are strings, not numbers, to stay i128-safe.

## Run

```bash
npm install
npm test          # crypto vectors + endpoint behaviour (incl. "never leaks preimage")
npm run dev       # hot-reload on :8787
npm run build && npm start
```

## Where on-chain plugs in

`create_delivery` takes no auth, so the coordinator (or the frontend) can submit it;
the returned `onchain` block is exactly its argument list. `fund` and
`confirm_delivery` are wallet-signed by the funder and rider respectively — the
coordinator never holds their keys. `timeoutLedger` can be computed from a duration
with `ledgerFromSeconds(currentLedger, seconds)` once you wire a Horizon/RPC read.

## Deliberately out of scope (MVP)

API auth (merchant API keys), a durable store (swap `InMemoryStore` behind the same
interface), a chain watcher to drive status automatically (the frontend reports it
for now), and a real code channel (SMS/email slots into `CodeChannel`; MVP logs to
console). None of these change the trust model.
