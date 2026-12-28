# rundrop-coordinator

Rundrop's coordinator creates delivery records, dispatches receiver codes,
tracks escrow, and maintains the notification inbox.

## Receiver code delivery and notifications

POST /deliveries requires receiverType (myself or other) and receiverChannel
(email or sms). For myself complete your profile name and selected contact.
For other include receiverName and receiverContact. GET /riders?q=Ada
returns active riders with wallets. Submit the selected wallet as rider.
GET /deliveries/{id} exposes codeState, never the contact, name or code.
Manual mode disables code delivery and cannot complete a real handoff.
Run npm run build then node export-docs.cjs for the offline Swagger export.

### Configuration

The default local API uses manual mode. GET /healthz reports receiverMode.
The coordinator requires provider mode for configured Stellar testnet or
NODE_ENV=production. Set NOTIFICATION_MODE=provider in the coordinator's
ignored .env and configure one or both providers. Restart the API to apply.

| Channel | Environment variables | Receiver contact |
|---|---|---|
| Resend | RESEND_API_KEY, RESEND_FROM (verified sender) | One email address |
| Twilio | TWILIO_SID (account SID), TWILIO_TOKEN (auth token), TWILIO_FROM (SMS sender) | International number such as +12025550123 |

Enabling providers permits outbound messages and may incur charges. Use
provider test credentials and authorized recipients for rollout. Never commit
credentials. Creation limits are 20 records per submitting account and five
per receiver contact per rolling hour in provider mode. Add gateway abuse
protection and recipient consent management before public access.

Set RECEIVER_CODE_KEY to 32 random bytes in hex (openssl rand -hex 32)
in your secret manager. Share the same secret across backend workers.
Do not rotate until all pending codes drain. Losing the key prevents delivery.
HMAC-SHA256 over a domain, ID, receiver contact and unique random salt
produces 16 bytes. Only their SHA-256 digest goes on chain. A PendingCode
row holds the salt until provider acceptance, expiry observed on sync,
terminal status or retry exhaustion. Database plus key can regenerate pending
codes. Protect backups accordingly. Unregistered rows without ledger updates
need operator review. Never log messages or XDR. Review key custody with Dre.

Only a registered, ledger-confirmed funded escrow qualifies. Recheck the
contract before each send. The worker tries up to four times. Provider
acceptance does not prove arrival. Ambiguous SMS retries may duplicate the
same code. On failed delivery contact support. Never recreate a funded order.
Without a configured contract no code is sent.

### Inbox and updates

GET /notifications returns the signed-in account's latest 30 items and total
unread count. PATCH /notifications/:id/read and PATCH /notifications/all/read
mark items read for that account. The visible dashboard polls every 30 seconds.

- Owners and assigned riders receive assignment, pickup, transit, delivery,
  verified escrow funding, dispute, release and refund events in-app.
- Administrators receive dispute, release and refund alerts in-app.
- Receivers get the code directly and non-secret pickup, transit and delivery
  updates on the original channel. Payment details stay in-app.

Database transactions bind each inbox item to the corresponding change.
Non-secret updates use a PostgreSQL queue with a 60-second claim lease,
five-second polling and up to four attempts. Retries wait 30, 60 and 120
seconds. Outdated stages are skipped. SMS may repeat after an ambiguous
network failure. Owners and admins can see provider acceptance or failure in
delivery details. Delivery receipts and bounce webhooks are not configured.

Run npm run test:notifications with a dedicated local development database
and Stellar settings unset. The test intercepts HTTP requests in process.
Run the root smoke and mobile tests with local manual mode only.

## Wire format (read this before touching the code path)

The preimage is **16 raw bytes**. `preimageHex` and `preimageB64url` encode those
exact bytes. The contract, this service, and the rider app all hash the **raw
bytes**, never the encoded string. A fixed vector — `sha256(0x00..0x0f)` =
`be45cb…8991` — is asserted in both this repo's `crypto.test.ts` and the contract's
`test.rs`, so the two stacks provably agree.

The QR encodes `rundrop:<deliveryId>:<preimageB64url>`. The rider app splits on `:`,
base64url-decodes the last part to 16 bytes, and submits those to `confirm_delivery`.

## Interactive API documentation

With the development API running, open http://127.0.0.1:8787/docs/ for
Swagger UI or fetch http://127.0.0.1:8787/openapi.json for the OpenAPI 3.0.3
document. Login and paste the returned opaque token into Authorize. Do not
enter secrets into a shared browser. API_DOCS=off disables both routes and
production always hides them. Source is src/openapi.ts. The schema describes
28 operations including the Express delivery routes.

GET /deliveries, /dashboard and /admin accept page (1–10000) and limit
(1–100, default 25). The dashboard applies the same page to each list.
Counts span all permitted deliveries. Reports, account lookups and search
on that screen use the loaded page, so related names and notes may be on
another page. GET /deliveries returns deliveries, page, limit and hasMore.
Times are UTC. Error responses include statusCode, message and requestId.
Use X-Request-Id for correlation. A 429 indicates a request budget was
exhausted. Do not blindly retry writes on timeout or an unknown outcome.

## Verification and recovery

Use NOTIFICATION_MODE=provider with RESEND_API_KEY and RESEND_FROM for
account mail. Production requires them and always enforces verification.
Set REQUIRE_VERIFICATION=true to enforce it in development. Registration
returns requiresVerification. Unverified users with the right password
receive 403 when enforcement is enabled. Existing and provisioned accounts
can request a verification code from the login screen. Default local
manual mode does not send email or expose codes.

POST /auth/request-code accepts email and purpose (verify or reset). The
accepted response is the same for unknown or ineligible accounts. POST
/auth/confirm-code takes email, purpose, code and password. Provide the
current password to verify or a new password to reset. Email codes are random,
single-use, replaced on resend and expire after 15 minutes. Only digests are
stored. Successful confirmation revokes all sessions and invalidates remaining
codes. Recovery confirms control of the mailbox and never changes a wallet.
No code or password belongs in URLs or logs.

PostgreSQL fixed windows are keyed by a digest of purpose and normalized
email. Per address, registration allows five attempts per 15 minutes, login
allows ten per five minutes, code requests allow three per purpose per 15
minutes, and confirmation allows ten per 15 minutes. Attempts include
successes. Expired windows, sessions and email tokens are swept hourly.
The in-process IP backstop allows 90 auth attempts and 300 protected writes
or reads across the configured route groups per minute. The API sees the
Next.js server as a single peer. Apply separate visitor limits at ingress.

## Accounts and access

Follow the root README for PostgreSQL setup. POST /auth/register with JSON
email and password (12–128 characters) creates a USER. POST /auth/login with
the same fields returns a random eight-hour token. Send Authorization with
the Bearer scheme for GET /auth/me, POST /auth/logout and all delivery and
dashboard routes. Passwords use salted scrypt. Only session token digests
are persisted. Logout revokes the current session. GET /healthz is public.

| Role | GET /dashboard and GET /deliveries or /deliveries/:id | Allowed writes |
|---|---|---|
| USER | Own creations | POST /deliveries |
| RIDER | Assigned deliveries | POST /deliveries/:id/verify and PATCH /deliveries/:id/progress |
| ADMIN | All deliveries | Account decisions, case reviews and signed escrow actions |

The rider field must match a provisioned wallet. Access follows the authenticated
account, independent of the supplied funder. Verification only checks the hash.
Clients cannot write settlement status.

Operators can create fresh privileged accounts locally. Verify the rider's
wallet ownership independently first. Existing accounts cannot be promoted by
this command. Run one command per account in Bash from rundrop-coordinator.

```bash
read -rs -p "New account password: " ACCOUNT_PASSWORD
ACCOUNT_PASSWORD="$ACCOUNT_PASSWORD" npm run provision -- RIDER rider@example.org "$VERIFIED_WALLET"
unset ACCOUNT_PASSWORD
```

For an admin use ADMIN and the email with no wallet. Choose a unique password.
Run npm test for unit tests. Run npm run db:deploy after pulling migrations.

`POST /deliveries` body: `funder`, `rider`, `merchant`, `platform`, `token` (all
Stellar addresses), `split` (`{ rider, merchant, platform }` as stroop strings,
rider > 0), `timeoutLedger` (absolute ledger sequence), receiver fields above and optional `package`. Amounts are strings, not numbers, to stay i128-safe.

## Administration

Sign in as a provisioned administrator at the normal dashboard URL. GET /admin
and the admin section of GET /dashboard include accounts, submitted transaction
history, monthly revenue and audit entries. Ordinary accounts cannot access
these data sets. Search and filters apply to the currently loaded page. Use the page controls to reach older records.

- POST /rider-application requires an active user with name, phone and linked
  wallet. Check identity and phone independently. Applicants can retry after
  rejection. Review feedback is shown on the user profile after rejection.
- POST /admin/accounts/:id accepts action (approve, reject, suspend or
  reactivate) and reason. Approval switches roles and revokes sessions.
  Settle open owner deliveries first. The rider view shows assigned work only.
  Suspension revokes sessions and blocks new sign-ins and assignments.
  It does not cancel an existing assignment or revoke a Stellar wallet.
  Check ongoing jobs before suspending. Admin accounts are protected.
- POST /cases/:id accepts action and reason. An owner or assigned rider can
  submit one report per delivery. Both parties see the report and the admin's
  response. Admins can add private notes with note, then use respond to close
  the support report. Do not enter secrets or receiver details in these fields.
  A support report does not place escrow in dispute or move funds.
- For an on-chain dispute, check the ledger, review the delivery and notes,
  then enter a reason and use the appropriate Freighter resolution action.
  Decisions require an administrator session and the contract admin signature.
  Preparation and submission attempts are logged separately. Verify settlement
  through the transaction status and ledger. Never infer payment from a log.
- Revenue sums integer platform stroops for verified releases only, grouped by
  UTC month of observed settlement, contract, token and platform address.
  The UI displays test USDC at seven decimal places. This is testnet activity.

The audit log is application-managed. Restrict direct database access and set
a retention policy before deployment. No public endpoint edits audit entries.

## Profiles and delivery tracking

All roles can read GET /auth/me and PATCH /profile with name (up to 80
characters) and phone (international format, e.g. +2348000000000). Empty
strings clear the fields. A rider's display name is visible on assigned records.
Phone numbers are self-reported. The dashboard uses the authenticated role.

Users with no wallet can POST /profile/challenge with a public wallet address in
the wallet field. Sign the returned challenge using Stellar SEP-53 and send the
base64 signature in the signature field to POST /profile/wallet. Only the most
recent challenge works, once, for five minutes. Linking is optional and does
not authorize spending. The application flow requires a linked wallet.

Include pickup and dropoff together in POST /deliveries. Both are optional
for older clients. The dashboard requires both. Assignment is fixed at creation
because the rider wallet is also part of the escrow arguments. Manual mode never exposes a code.

Only the assigned rider can PATCH /deliveries/:id/progress. Send stage in order
from ASSIGNED to PICKED_UP, IN_TRANSIT and finally DELIVERED. Include preimage
(hex, base64url or QR text) on the last step. Stale or repeated transitions
return 409. Each transition records a timestamp and leaves payment status alone.
Local demo records allow pickup before funding. Testnet records require verified
funding before dispatch.

## Where on-chain plugs in

The coordinator automatically submits `create_delivery` after the database commit.
A 201 response acknowledges local creation. Wait for `registered: true` on
GET /deliveries/:id before funding. Reconciliation recovers delayed registration.
The operator must inspect rejected or expired records after four submissions. `fund` and
`confirm_delivery` are wallet-signed by the funder and rider respectively — the
coordinator never holds their keys. `timeoutLedger` can be computed from a duration
with `ledgerFromSeconds(currentLedger, seconds)` once you wire a Horizon/RPC read.

## Before deployment

Review the [operations checklist](../OPERATIONS.md), verify operator-provisioned wallets and set a retention policy for receiver contacts. Do not use real funds.

## Stellar testnet

With all four settings absent, new records are local demonstrations. A local
record can never be submitted to Stellar. A testnet record remains bound to
its contract even when configuration is removed. Partial configuration fails
startup. There is no mainnet mode.

Run `npm run check:contract` for a read-only check of the README deployment.
It checks the network, instance administrator and method argument names
against the deployed Wasm. It does not audit the code or verify token identity.
On Node 24 behind an HTTP proxy set NODE_USE_ENV_PROXY=1 when needed.

After the team confirms the deployment and payout policy, add all four public
addresses to the coordinator's ignored .env. Inject STELLAR_CREATOR_SECRET
separately from a secret store. Use a dedicated testnet account with limited XLM
for fees, no payout role, no administrator rights and no token holdings.
The coordinator restricts this key to a locally built create_delivery invocation.
This is an application restriction. The underlying account key can still sign
other operations if stolen. Never provide user or admin secrets to the API.

```dotenv
STELLAR_ESCROW=CBEPKUUEOSRWYGB3J3UMEJ3C45JUSV3VZBOFUTGETFLGRI5WPRG2AOP7
STELLAR_ADMIN=GBVD2GMABRJHINBKPUZCWUNDC5MTGZEY3V2HS6426WFN7OGRVRNOG2JW
STELLAR_TOKEN=<verified testnet USDC Stellar Asset Contract address>
STELLAR_PLATFORM=<platform public G address>
```

Restart the API. Configured startup repeats the deployment check. Use separate
Freighter testnet accounts with XLM for fees and USDC trustlines as needed.
The creator must link the funding account. Use an absolute future expiry ledger
from the current testnet sequence. The dashboard uses seven decimal places
and accepts integer stroops. The operator still needs to verify the split
manually. No platform percentage is enforced.

1. Create and assign a delivery, wait for
   registration, then approve funding in Freighter. Review the token,
   recipients, expiry, total and fee. The fee limit is 1 test XLM per operation.
2. The assigned rider can pick up and start transit only after a fresh funding
   check. At the door the rider supplies the code and signs confirm_delivery.
   The signed operation reveals the preimage to RPC and the ledger. No
   envelope or preimage is persisted in the coordinator database.
3. After expiry an authorized participant can open a dispute. Only an admin
   using the contract admin key can sign a resolution. Resolution alone never
   marks the handoff as delivered.

Authenticated POST routes under /escrow/:id include prepare (action fund,
confirm, timeout, release or refund, plus preimage for confirm), track
(the prepared transaction hash after direct browser submission) and sync
(empty object). The browser broadcasts signed XDR to the Stellar testnet RPC.
The API accepts no signed envelope. Sign the returned XDR on testnet within
180 seconds. Only a single source signature is supported. The prepared
transaction hash binds the account, delivery and exact transaction. After
a network interruption check the ledger before retrying. Failed or unknown
receipts do not establish payment. The dashboard shows the five most recent
submitted attempts. The server polls up to 12 records per 30-second cycle,
compares persistent contract data against the original delivery, and records
observation times. The check button reads on demand. Archived records need
operator restoration. A testnet reset requires a new deployment and database
review.

**Contract review required before real use.** The existing contract permits a
funder to cancel any Funded record directly, including after pickup. It also
requires an explicit timeout transaction to lock a dispute. The UI omits cancel
and blocks ordinary confirmation after expiry, but alternate clients can call
the contract independently. Treat this deployment as a test only. A contract
change and audit are needed to guarantee a pickup lock and expiry enforcement.

Run `npm run test:escrow` with a development DATABASE_URL. It uses local
PostgreSQL, temporary keys, real SDK transaction assembly and signatures, and
simulated RPC responses for confirmation and both dispute outcomes. No test
transaction leaves the process. Run the root smoke and mobile suites with
the API in local mode.

## D2 API checks

GET /deliveries accepts role=funder, rider or operator and address=<Stellar public key>.
Operator matches the platform payout address. Address alone checks all three roles.
A role alone uses the caller's linked wallet for non-admins. Admins can list all
deliveries. Filters always intersect the authenticated user's visibility scope.
GET /healthz includes indexer.status, latestLedger, lastIndexedLedger and lag.
The checkpoint conservatively excludes the cursor ledger and pending or failed
events. Lag is null for disabled, stale, unavailable or unrecognized cursors.
The latest ledger is the head reported by the last successful RPC event query.

## Live testnet evidence

Run only after Dre confirms the event-enabled deployment, token and accounts.
Use an isolated migrated PostgreSQL database containing a verified USER and
approved RIDER with linked testnet wallets. Stop other workers against that DB.
Use unused test accounts with XLM for fees, non-native test token trustlines,
and at least 28 test tokens on the funder assuming seven decimals. Keep all
participant, creator and administrator accounts distinct. Do not run concurrent
transfers. A failed run can leave test tokens locked. Inspect the transaction
hashes before any retry.

From the coordinator directory use a private test-runner environment, separate
from the API's environment. Supply the five STELLAR settings above plus

- E2E_DATABASE_URL for this disposable database
- E2E_FUNDER_EMAIL, E2E_FUNDER_PASSWORD and E2E_FUNDER_SECRET
- E2E_RIDER_EMAIL, E2E_RIDER_PASSWORD and E2E_RIDER_SECRET
- E2E_MERCHANT as a testnet public key

Run `E2E_TESTNET=yes npm run test:testnet`. Without the flag it skips.
The driver starts the API on loopback port 8898 with an in-memory receiver
mailbox. It supplies only the creator key to the API. It uses real testnet
RPC for registration, wallet funding and confirmation. It requires applied
events, API status and exact token balance increases of 240000000, 32000000
and 8000000 stroops for rider, merchant and platform respectively. Keep the
JSON lines with delivery ID, three transaction hashes and payout results for
review. Test records remain in the isolated database. No real email is sent.

Run `npm run test:escrow` for simulated settlement checks.

## Read the existing testnet deployment

Run `npm run check:demo` from rundrop-coordinator. This uses the TypeScript
Stellar SDK with no local Rust compiler, signer, provider or database required.
Set NODE_USE_ENV_PROXY=1 on Node 24 if your network requires its HTTP proxy.
A running coordinator also exposes `GET /testnet/demo` with a 60-second cache.
Both check the published contract from the sprint spec and read delivery 3,
identified by the [public demo transaction](https://stellar.expert/explorer/testnet/tx/5052b79ed46bb71ba2272fc50748e2ecfe82b16e37b08e0037b30b78b859fcbb).
They verify the released status and recorded payout amounts. The asset on
that delivery is native testnet XLM. This historical record does not verify
current balances, USDC settlement or event indexing. Testnet resets or
archival may make the fixture unavailable.

Keep STELLAR_ESCROW and the other write settings unset for this check.
The read-only probe stays pinned to the documented deployment, even when
a different contract is configured for application deliveries. Dre owns
the Rust source and deployment. For a new deployment use check:contract
with the full confirmed settings and rerun the D2 acceptance test.
