# Rundrop operations

Rundrop targets Stellar testnet. This stack is for development and staging.
Mainnet and real money remain out of scope.

## Local Compose check

Use Docker with BuildKit and Compose v2. Run from the repository root.
Keep the generated password in a secure local store while reusing the database
volume. A new password does not rotate the password on an existing database.

```sh
export POSTGRES_PASSWORD="$(openssl rand -hex 32)"
export API_ENV=development NOTIFICATION_MODE=manual API_PORT=8787
docker compose up --build -d
docker compose ps -a
docker compose exec api node -e "fetch('http://127.0.0.1:8787/readyz').then(r=>r.json()).then(console.log)"
```

Open http://127.0.0.1:8787/docs/ for Swagger. Only the API binds to the host, on loopback. The migrate service should exit successfully before the API
starts. PostgreSQL data uses a named volume. Use `docker compose down` to
stop the stack and keep that volume. Do not use the volume removal flag for
a database you need. The optional BuildKit secret ca supplies a trusted
certificate to npm on networks requiring a proxy.

## Before exposure

- The default API environment is production. Supply POSTGRES_PASSWORD (URL-safe),
  NOTIFICATION_MODE=provider, RESEND_API_KEY and RESEND_FROM securely. See the
  [coordinator guide](rundrop-coordinator/README.md) for Twilio, verified
  sender details, the four public Stellar addresses and STELLAR_CREATOR_SECRET. Do not bake credentials
  into images. Mail may incur charges. Use only approved test recipients.
- Production mode enforces verified email and hides documentation. Without
  the Stellar variables, records are still off-chain demos. Never mix demo
  records and operational data. No automatic testnet-to-mainnet transition exists.
- Terminate HTTPS at a trusted reverse proxy, preserve the correct origin,
  cap request sizes and apply distributed per-visitor throttling. Never expose
  PostgreSQL or the coordinator directly. Add MFA for privileged accounts and
  review the shared proxy IP rate budget before inviting users.
- For a managed database separate the migration owner from a least-privilege
  runtime role. Compose shares its database role for local use. Rotate secrets,
  encrypt backups, test restoration, set retention rules, and restrict audit
  table access. Keep logs free of credentials, contacts, receiver codes and XDR.
- Check the escrow contract before funding. The existing contract allows direct
  cancellation by a funder after pickup. An explicit timeout invocation is
  required for disputes. Do not use real funds before changing and auditing it.
- Test provider delivery, bounced mail, Freighter and payout splits end to
  end. Validate callback and incident procedures. Review dependencies and
  pin approved image digests in the deployment pipeline.

## Health and rollback

GET /healthz is process liveness. GET /readyz checks PostgreSQL and the
verification column, returning 503 on failure. Neither proves an external
provider is available. Monitor request IDs, 429/5xx rates, failed receiver
updates, unverified transactions, queue age and ledger freshness. The
background workers run inside the coordinator. Use one coordinator instance
until multi-instance provider and reconciliation behavior is load tested.

Before a release snapshot the database and record the current image IDs and
migration status. Deploy migrations once, start the API, check readiness,
then start web traffic. On failure stop new writes, preserve logs, compare
schema compatibility and roll back to the prior images if compatible. For
incompatible schema changes test a forward repair or restore the snapshot
into a separate database first. Reconcile ledger state before resuming.

## Local regression suite

Use Node 24 with a dedicated test database and manual mode. Start the
coordinator on port 8787 following the root README. Run from a second terminal.

```sh
(cd rundrop-coordinator && npm test && npm run test:security && npm run test:notifications && npm run test:escrow)
node smoke.mjs
```

These checks use simulated providers and ledger responses. The live testnet
runner has separate opt-in settings documented in the coordinator README.

## Suggested Render staging setup

Use one always-on web service for the API and its workers. Provision managed
PostgreSQL in the same region. Store the internal connection string as
DATABASE_URL in Render. Use the repository root Dockerfile, run
`node_modules/.bin/prisma migrate deploy` once before each release, and
start with `node dist/index.js`. The service listens on HOST=0.0.0.0 and
the injected PORT. Use /readyz for the health check. Supply the production
provider variables above before startup. Keep the database private. Route
browser calls through a server-side proxy until frontend origins are agreed.
This guide provisions no cloud resources.

## Background workers and Stellar events

Apply the workers migration before starting the API. Jobs run inside the API
with PostgreSQL leases lasting three minutes. An interrupted job can resume
after its lease expires. Use synchronized host clocks. The cleanup job runs
hourly. Provider mode enables receiver status retries every five seconds.
Only status messages enter this queue. After four attempts, check provider
receipts before resending anything. An interrupted SMS send can be ambiguous.

With the Stellar settings configured, deploy the event-emitting contract
on testnet and verify a funding event end to end before relying on indexing.
Existing deployments without events still support state polling. The proposed event topics are the symbols rundrop and created, funded, released, refunded or disputed followed by the 32-byte ID. The indexer also accepts a legacy event format. Its
topics are the symbol `escrow` and a 32-byte delivery ID. The data symbol
is create, fund, confirm, cancel, timeout or resolve. No receiver code is emitted.

Every five seconds the indexer requests up to 100 events for the configured
contract, starting at the oldest retained ledger. It persists event IDs
before advancing the RPC cursor. The application job checks up to 12 events
against ledger state per cycle with eight attempts and exponential backoff.
Separate reconciliation scans up to 12 deliveries every 30 seconds, including
unregistered deliveries. Only registration may sign a new create_delivery attempt. Workers never sign funding, confirmation or administration actions.
Historical events describe actions. The current delivery reflects the latest
verified state, so intermediate statuses can be skipped.

Use an admin bearer token with `GET /admin/monitoring`. Check for missing
expected jobs (cleanup, notifications, index, apply and reconcile depending
on configuration), stale successes, repeated failures, growing pending counts,
unverified transactions, failed notifications and unmatched events. Counts
include historical contracts. The index worker's latestLedger is the RPC
head at the last successful read, not a guarantee of processing through it.
Collect JSON job and request logs from stdout. Configure external alerting
separately. HTTP logs omit URLs, credentials and payloads.

An expired RPC cursor stops indexing while state reconciliation continues.
Confirm retention loss with the RPC provider, pause API replicas, back up
the database and record the missing interval. Clear only the cursor of the
affected Worker named `index:<contract ID>` to the empty string, then restart.
Duplicate event IDs are safe. Recover older history from an archive if available.
After correcting a failed ledger read, reset only the reviewed ChainEvent
rows to pending with attempts zero and due now. Check unmatched delivery IDs
against local records before any replay. Never infer a payout from an event alone.
