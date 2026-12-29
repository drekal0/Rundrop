# Rundrop integration environment

Use a Render Blueprint from feature/backend and select render.yaml at the repository root.
Review the free web service and free PostgreSQL plan before applying. If free database
capacity is unavailable, stop for budget approval. Free instances can sleep and free
databases expire. Use synthetic data only. No production customers or real funds.

Render injects the internal PostgreSQL connection string and PORT. External DB ingress
is disabled. Startup applies migrations before binding HTTP. Check /readyz for ready=true
and /healthz for manual mode and disabled indexing. Use the actual Render service URL as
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

Wait for the new event-enabled contract, token SAC, classic asset code and issuer,
platform and admin public keys, confirmed fee and sample transaction. Configure
trustlines for the funder, rider, merchant and platform before test USDC funding.
The dedicated registration key only needs XLM. Inject only STELLAR_CREATOR_SECRET
into the backend. Keep payer, merchant and rider secrets outside the service.
Set STELLAR_ESCROW, STELLAR_TOKEN, STELLAR_PLATFORM, STELLAR_ADMIN and positive
PLATFORM_FEE_BPS together. Keep NOTIFICATION_MODE=manual and RUNDROP_STAGE=testnet.
Review the new ABI, event topics and sample transaction before enabling the worker.
Existing off-chain demos stay off chain. Deploy manually after reviewing changes.
