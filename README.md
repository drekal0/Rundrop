# Rundrop

Instant, code-gated USDC settlement for dispatch delivery, on Stellar.

A funder locks stablecoin in escrow; a rider releases it by submitting the
receiver's one-time code at the door; the contract verifies the code and splits the
payout atomically to rider, merchant, and platform. The delivery code is a hashlock
preimage, so the code doubles as cryptographic proof-of-delivery — and the contract
holds the money, not us.

Built for the Stellar Instaward program.

## Repository layout

| Path | What it is | Status |
|---|---|---|
| [`rundrop-escrow/`](./rundrop-escrow) | The Soroban escrow contract (Rust). The settlement core. | ✅ 12 tests green |
| [`rundrop-coordinator/`](./rundrop-coordinator) | Off-chain service (TypeScript): derives codes, sends after funding, mirrors status. Never retains the preimage. | ✅ 10 tests green |

The frontend (funder / rider / payout surfaces) lands next and points at the
coordinator's API and the deployed contract.

## Backend setup

Use Node 24 and a dedicated PostgreSQL database. Set DATABASE_URL in
`rundrop-coordinator/.env` to your local connection string. Leave Stellar
settings unset for the local demo. From the repository root run

```sh
cd rundrop-coordinator
npm ci
npm run db:deploy
npm run build
npm start
```

Check [readiness](http://127.0.0.1:8787/readyz) and [Swagger](http://127.0.0.1:8787/docs/).
See the [API guide](rundrop-coordinator/README.md) and [operations guide](OPERATIONS.md)
for testnet, Docker and staging settings.

## How the pieces fit

1. The coordinator mints a 128-bit code, computes `sha256(preimage)`, and returns
   the contract arguments. Only the receiver gets the code after confirmed funding.
2. The funder signs `fund` in their wallet — USDC is pulled into the contract.
3. At delivery, the rider scans the receiver's code and signs `confirm_delivery`;
   the contract checks the preimage and splits the USDC in one transaction.
4. If a delivery times out, the escrow locks to `Disputed` for admin resolution —
   it never auto-refunds, because on-chain "never delivered" and "withholding the
   code" are indistinguishable.

The contract and the coordinator hash the **same raw bytes** — a shared
`sha256(0x00..0x0f)` vector is asserted in both test suites, so the hashlock can't
silently break on an encoding mismatch.

## Design decisions worth knowing

- **Hashlock + auth, together.** Releasing funds needs the rider's signature *and* a
  valid preimage. A leaked hash alone is useless.
- **Pending codes.** The worker needs a server key and a temporary database salt. No endpoint returns
  the code to a rider. That's what keeps the code an honest proof-of-delivery.
- **One machine, two modes.** Prepaid escrow and settlement rail are the same
  contract — only the funder differs.

See each package's README for its interface, tests, and run/deploy commands.

## License

MIT

## Live on Stellar testnet

The escrow contract is deployed and initialized on Stellar testnet, with a full
fund → confirm-with-code → split settlement executed end to end against it — the
locked payment released only on a valid delivery code and split atomically to
rider, merchant, and platform.

- **Contract ID:** `CBEPKUUEOSRWYGB3J3UMEJ3C45JUSV3VZBOFUTGETFLGRI5WPRG2AOP7`
- **Explorer:** https://stellar.expert/explorer/testnet/contract/CBEPKUUEOSRWYGB3J3UMEJ3C45JUSV3VZBOFUTGETFLGRI5WPRG2AOP7

**Live demo:** [rundrop on Stellar testnet](https://drekal0.github.io/Rundrop/)
