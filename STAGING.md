# Rundrop integration environment

Use a Render Blueprint from feature/backend and select render.yaml at the repository root.
Review the free web service and free PostgreSQL plan before applying. If free database
capacity is unavailable, stop for budget approval. Free instances can sleep and free
databases expire. Use synthetic data only. No production customers or real funds.

Render injects the internal PostgreSQL connection string and PORT. External DB ingress
is disabled. Startup applies migrations before binding HTTP. Check /readyz for ready=true
and /healthz for manual mode and indexer status. Use the actual Render service URL as
API_BASE_URL for Sam's Next.js server. A direct browser client also requires setting
FRONTEND_ORIGIN to its exact origin. Do not enable wildcard CORS.

Email ownership verification and password recovery are unavailable in manual testnet
staging. Configure an admin with npm run provision -- ADMIN <email> from a trusted
environment with private DB access and ACCOUNT_PASSWORD injected securely.
Do not grant ADMIN by public registration. If the plan has no shell, use a private
operator provisioning workflow. The server does not create a default administrator.

## Client changes since v0.2

- Complete profile name and phone, sign a wallet challenge, POST /rider-application.
  Admin reviews GET /admin and POST /admin/accounts/{id} with
  {"action":"approve","reason":"Identity checked"}. Approval revokes sessions.
  Log in again and verify RIDER. There is no direct rider creation endpoint.
- Use GET /riders?q=Ada and submit the selected wallet. Send receiverType
  "myself" or "other" with receiverName for another person. Hide channel selection.
- Include the top-level platform address. Send only rider and merchant as integer
  strings inside split. Server fee = floor((rider + merchant) * platformFeeBps / 10000).
  GET /dashboard exposes platformFeeBps. Zero is a preview placeholder only.
- Show code.preimageHex or code.qrDataUrl to the funder once on POST /deliveries
  success. Keep out of logs, analytics, persistent storage and URLs. Save before
  leaving checkout. Share privately after funding. No SMS or email goes out.
- GET /deliveries?role=platform filters the payout address. Operator uses funder.
- While dashboard.testnet is null, use placeholder addresses only for local delivery
  demonstrations. Never present local stage changes as payment. No old demo probe.

## Testnet activation

Use the public testnet values in render.yaml and configure
trustlines for the funder, rider, merchant and platform before test USDC funding.
The dedicated registration key only needs XLM. Inject only STELLAR_CREATOR_SECRET
into the backend. Keep payer, merchant and rider secrets outside the service.
Set STELLAR_ESCROW, STELLAR_TOKEN, STELLAR_PLATFORM, STELLAR_ADMIN and positive
PLATFORM_FEE_BPS together. Keep NOTIFICATION_MODE=manual and RUNDROP_STAGE=testnet.
Review the new ABI, event topics and sample transaction before enabling the worker.
Existing off-chain demos stay off chain. Deploy manually after reviewing changes.

## Wallet authentication (API 0.4.0)

Use Freighter requestAccess on Testnet, then POST /auth/wallet/challenge with
{"wallet":"G…"}. Sign the exact challenge using SEP-53 signMessage. No XDR,
fees or secret keys are involved. POST /auth/wallet/verify with challenge
and signature (padded standard base64). A successful response contains
requiresRegistration and either an eight-hour bearer token or a one-time
registrationToken. Both challenge and registration grant expire after five
minutes. Never log these payloads or persist them in browser storage.

For a new wallet POST /auth/wallet/complete-registration with registrationToken,
name and email. Password is optional for manual staging. Without one, login
requires the wallet. If email verification is enabled supply a 12–128 character
password and verify before login. Existing email addresses never auto-link.
Sign in with the existing password and use the authenticated profile challenge
instead. ADMIN and suspended accounts cannot sign in by wallet.

Run SMOKE_PORT=8787 node wallet-flow.cjs against a disposable local staging
instance and database only. On self-hosted environments set WALLET_AUDIENCE
to the canonical service URL. Render supplies RENDER_EXTERNAL_URL automatically.

## Interactive API reference

Staging uses NODE_ENV=staging and API_DOCS=on. Open /docs/ on the API origin
to try requests against the staging database. Import /openapi.json into Postman.
Use test credentials only. POST and PATCH operations can change staging data.
Keep NODE_ENV=production for production deployments. Set API_DOCS=off to hide
the reference on any non-production deployment.

## Delivery deadlines and staging access

POST /deliveries accepts numeric deadlineHours of 6, 12 or 24 (default 24).
Omit timeoutLedger. Show estimatedDeadlineAt as an estimate from creation.
The backend queries the latest ledger and adds 720 ledgers per hour. Retry
after a 503 if RPC is unavailable. Funding does not restart the clock.
Use 300 bps (3%) on staging. Index from 6538890 and resume from the saved
cursor. Changing STELLAR_START_LEDGER starts a fresh scan for the contract.

Set STAGING_ADMIN_EMAIL and STAGING_ADMIN_PASSWORD_HASH privately together
on testnet staging only. Use sam-<24 lowercase hex digits>@example.invalid
and the output of auth.hash. Existing identities are never elevated or reset.
After creation remove both variables. To revoke access also suspend the
account and revoke its sessions. No Stellar signing key is granted.

## Batch funding (API 0.6.0)

1. Create each delivery individually. Save each receiver code privately when
   shown. Wait until every delivery is registered and still awaiting funding.
2. With the funder's bearer token POST /escrow/batch/prepare with
   `{"deliveryIds":["<64 lowercase hex characters>","<second delivery ID>"]}`.
   Select 2–10 distinct IDs from the same linked wallet. Use the single
   delivery endpoint for one. Batches are atomic.
3. Display totalAmount using seven decimals (2060000 means 0.206 USDC,
   including platform fees). The network fee is in XLM stroops. Check the
   signer, Testnet passphrase, contract and ordered IDs before signing xdr
   once with Freighter. Broadcast the signed envelope via Stellar RPC before
   expiresAt. Never send private keys to Rundrop.
4. After broadcast POST /escrow/batch/track with `{"hash":"<prepared hash>"}`.
   Retry this same request if the connection drops. Check GET /deliveries/{id}
   for each item before displaying funded or sharing codes. Each delivery
   keeps its own deadline, confirmation and settlement.
5. On 400 check IDs, on 403 check wallet and role, on 404 check ownership.
   On 409 refresh delivery and transaction states before preparing again.
   If a broadcast result is unclear, look up the hash before retrying.

## Funder rider picker (0.6.1)

GET /dashboard includes riders, riderPage, riderLimit and hasMoreRiders.
Show each rider's name with a shortened wallet as a fallback. Submit the
selected full wallet as rider on POST /deliveries. Only USER sessions get
options. RIDER and ADMIN sessions receive an empty array. Eligibility means
a non-suspended RIDER with a linked wallet. No online or workload status
is tracked. Refresh before assignment and handle a rider becoming ineligible.
Use ?riderPage=2&riderLimit=25 to load more (default 25, maximum 100).
Delivery page and limit remain independent. GET /riders?q= still supports
search by name prefix (at least two characters) or full wallet address.
