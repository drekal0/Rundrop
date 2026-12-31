# Rundrop

Instant, code-gated USDC settlement for dispatch delivery, on Stellar.

A funder locks stablecoin in escrow; a rider releases it by submitting the
receiver's one-time code at the door; the contract verifies the code and splits the
payout atomically to rider, merchant, and platform. The delivery code is a hashlock
preimage, so the code doubles as cryptographic proof-of-delivery — and the contract
holds the money, not us.

Built for the Stellar Instaward program.

## Live on Stellar testnet

The contract was deployed on 31 December 2026 with delivery events and batch funding. It
runs on testnet only, with a test USDC token and no real money.

| | |
|---|---|
| Contract | [`CCBTQ6KFRP2XIUVKVLBBXN5JWJ73JK4SD6AJAUPPCGIKLCLKQH4Y25R7`](https://stellar.expert/explorer/testnet/contract/CCBTQ6KFRP2XIUVKVLBBXN5JWJ73JK4SD6AJAUPPCGIKLCLKQH4Y25R7) |
| Test USDC | [`CCOIB4QIWF5AMDJ64TH2N3F5PI3OGPPTPREKVHE5QRODHIHKLMUGROSF`](https://stellar.expert/explorer/testnet/contract/CCOIB4QIWF5AMDJ64TH2N3F5PI3OGPPTPREKVHE5QRODHIHKLMUGROSF) |

A sample settlement ran against it:

- [Batch funding](https://stellar.expert/explorer/testnet/tx/f27853e28f0457c6cb0116c2931632c822398260cd13ded0ed12cfe021e05161):
  two deliveries funded in one transaction, with a `funded` event for each.
- [Payout](https://stellar.expert/explorer/testnet/tx/889fd3ff597ca582f3e00c30e8d0742195858c86cf2c81f95bd931fd324273c6):
  the rider submitted the code, and the payment was split between the rider, the merchant
  and the platform.

All public addresses and transaction hashes are in
[`rundrop-escrow/deployments/testnet.json`](./rundrop-escrow/deployments/testnet.json).
An earlier deployment, `CBEPKUUE…2AOP7`, has no events or batch funding. Don't build
against it.

Project site: [drekal0.github.io/Rundrop](https://drekal0.github.io/Rundrop/)

## Repository layout

| Path | What it is | Status |
|---|---|---|
| [`rundrop-escrow/`](./rundrop-escrow) | The Soroban escrow contract (Rust). The settlement core. | ✅ 25 tests green |
| [`rundrop-coordinator/`](./rundrop-coordinator) | Off-chain service (TypeScript): mints codes, serves QR, mirrors status. Never retains the preimage. | ✅ 9 tests green |

The frontend (funder / rider / payout surfaces) lands next and points at the
coordinator's API and the deployed contract.

## How the pieces fit

1. The coordinator mints a 128-bit code, computes `sha256(preimage)`, and returns
   the exact `create_delivery` arguments plus the code (once) to hand to the receiver.
2. The funder signs `fund` in their wallet — USDC is pulled into the contract. An
   operator can fund many deliveries at once with `fund_batch`, which funds all of them
   or none.
3. At delivery, the rider scans the receiver's code and signs `confirm_delivery`;
   the contract checks the preimage and splits the USDC in one transaction.
4. If a delivery times out, the escrow locks to `Disputed` for admin resolution —
   it never auto-refunds, because on-chain "never delivered" and "withholding the
   code" are indistinguishable.

The contract emits an event at every state change (`created`, `funded`, `released`,
`refunded`, `disputed`), so a backend can track each delivery without polling.

The contract and the coordinator hash the **same raw bytes** — a shared
`sha256(0x00..0x0f)` vector is asserted in both test suites, so the hashlock can't
silently break on an encoding mismatch.

## Design decisions worth knowing

- **Hashlock + auth, together.** Releasing funds needs the rider's signature *and* a
  valid preimage. A leaked hash alone is useless.
- **The coordinator forgets the code.** It stores only the hash; no endpoint returns
  the code to a rider. That's what keeps the code an honest proof-of-delivery.
- **One machine, two modes.** Prepaid escrow and settlement rail are the same
  contract — only the funder differs.

See each package's README for its interface, tests, and run/deploy commands.

## License

MIT
