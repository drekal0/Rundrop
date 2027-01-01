// Both the Nest controllers and the mounted Express routes are public API.
const text = { type: "string" };
const email = { ...text, format: "email" };
const password = { ...text, minLength: 12, maxLength: 128, writeOnly: true };
const purpose = { ...text, enum: ["reset", "verify"] };
const reason = { ...text, minLength: 5, maxLength: 600 };
const preimage = {
  ...text,
  writeOnly: true,
  description: "Receiver hex, base64url or full QR text",
};
const split = {
  type: "object",
  properties: Object.fromEntries(
    ["rider", "merchant", "platform"].map((k) => [
      k,
      {
        type: "string",
        pattern: "^[0-9]+$",
        description: "Integer stroops. Rider amount must be positive.",
      },
    ]),
  ),
  required: ["rider", "merchant", "platform"],
};
const paths: Record<string, Record<string, unknown>> = {};
type Fields = Record<string, object>;
function route(
  method: string,
  path: string,
  summary: string,
  status: number,
  fields?: Fields,
  optional: string[] = [],
  anonymous = false,
  paged = false,
  result: Fields = {},
) {
  const parameters: unknown[] = [];
  if (path.includes("{id}"))
    parameters.push({ name: "id", in: "path", required: true, schema: text });
  if (path === "/deliveries" && method === "get")
    parameters.push(
      {
        name: "role",
        in: "query",
        schema: { type: "string", enum: ["funder", "rider", "platform"] },
      },
      {
        name: "address",
        in: "query",
        schema: text,
        description:
          "Stellar public key. Platform filters the payout address. Account visibility always applies.",
      },
    );
  if (paged)
    for (const [name, max, initial] of [
      ["page", 10000, 1],
      ["limit", 100, 25],
    ])
      parameters.push({
        name,
        in: "query",
        schema: { type: "integer", minimum: 1, maximum: max, default: initial },
      });
  if (path === "/dashboard")
    for (const [name, maximum, initial] of [
      ["riderPage", 10000, 1],
      ["riderLimit", 100, 25],
    ])
      parameters.push({
        name,
        in: "query",
        schema: { type: "integer", minimum: 1, maximum, default: initial },
      });
  const requestBody = fields
    ? {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: fields,
              required:
                optional.length === Object.keys(fields).length
                  ? undefined
                  : Object.keys(fields).filter((k) => !optional.includes(k)),
            },
          },
        },
      }
    : undefined;
  const responses: Record<string, unknown> = {
    [status]: {
      description: status === 202 ? "Request accepted" : "Success",
      ...(status === 204
        ? {}
        : {
            content: {
              "application/json": {
                schema: { type: "object", properties: result },
              },
            },
          }),
    },
  };
  for (const code of [400, 401, 403, 404, 409, 429, 500, 503])
    responses[code] = { $ref: "#/components/responses/Error" };
  (paths[path] ??= {})[method] = {
    tags: [path.split("/")[1]],
    summary,
    parameters,
    requestBody,
    responses,
    ...(anonymous ? { security: [] } : {}),
  };
}
const arr = { type: "array", items: { type: "object" } };
const actor = {
  id: text,
  email,
  role: { ...text, enum: ["USER", "RIDER", "ADMIN"] },
  wallet: { ...text, nullable: true },
  verifiedAt: { ...text, nullable: true, format: "date-time" },
};
const actions = (...values: string[]) => ({ ...text, enum: values });
const login = { email, password };
route(
  "get",
  "/healthz",
  "Process health, delivery mode and conservative indexer lag in ledgers (null when unavailable)",
  200,
  undefined,
  [],
  true,
  false,
  {
    ok: { type: "boolean" },
    receiverMode: text,
    indexer: {
      type: "object",
      properties: {
        status: text,
        latestLedger: { type: "integer", nullable: true },
        lastIndexedLedger: { type: "integer", nullable: true },
        lag: { type: "integer", nullable: true },
      },
    },
  },
);
route("get", "/readyz", "Database readiness", 200, undefined, [], true);
route(
  "post",
  "/auth/register",
  "Register a user. Check requiresVerification before login.",
  201,
  login,
  [],
  true,
  false,
  { ...actor, requiresVerification: { type: "boolean" } },
);
route(
  "post",
  "/auth/login",
  "Create an eight-hour bearer session",
  200,
  login,
  [],
  true,
  false,
  { token: text, expiresAt: { ...text, format: "date-time" } },
);
route(
  "post",
  "/auth/request-code",
  "Request an email code. Generic response for unknown addresses.",
  202,
  { email, purpose },
  [],
  true,
);
route(
  "post",
  "/auth/confirm-code",
  "Consume a 15-minute code. Use current password for verify or new password for reset. Revokes all sessions.",
  200,
  { ...login, purpose, code: { ...text, writeOnly: true } },
  [],
  true,
);
route("post", "/auth/logout", "Revoke this session", 204);
route(
  "get",
  "/auth/me",
  "View signed-in account",
  200,
  undefined,
  [],
  false,
  false,
  actor,
);
route(
  "patch",
  "/profile",
  "Change name or phone. Supply at least one field.",
  200,
  { name: text, phone: text },
  ["name", "phone"],
);
route(
  "post",
  "/profile/challenge",
  "User only. Generate five-minute SEP-53 challenge.",
  201,
  { wallet: text },
);
route("post", "/profile/wallet", "User only. Submit base64 signature.", 201, {
  signature: text,
});
route(
  "get",
  "/dashboard",
  "Role-scoped summary and paged deliveries. Funders also receive eligible riders, independently paginated. Online status is unknown.",
  200,
  undefined,
  [],
  false,
  true,
  {
    recent: arr,
    profile: { type: "object", properties: actor },
    counts: { type: "object" },
  },
);
route(
  "get",
  "/admin/monitoring",
  "Admin only. Worker health and queue counts.",
  200,
  undefined,
  [],
  false,
  false,
  { jobs: arr, notifications: arr, events: arr, transactions: arr },
);
route(
  "get",
  "/admin",
  "Admin only. Page through accounts, transactions and audit records.",
  200,
  undefined,
  [],
  false,
  true,
  { accounts: arr, history: arr, logs: arr, revenue: arr },
);
route(
  "post",
  "/rider-application",
  "User only. Requires profile and linked wallet.",
  201,
);
route(
  "post",
  "/admin/accounts/{id}",
  "Admin only. Review or change a non-admin account.",
  201,
  { action: actions("approve", "reject", "suspend", "reactivate"), reason },
);
route(
  "post",
  "/cases/{id}",
  "Participants report issues. Admins add private notes or respond.",
  201,
  { action: actions("report", "note", "respond"), reason },
);
route(
  "get",
  "/deliveries",
  "List visible deliveries",
  200,
  undefined,
  [],
  false,
  true,
  { deliveries: arr },
);
route("get", "/deliveries/{id}", "Get delivery by 64-digit hex ID", 200);
route(
  "post",
  "/deliveries",
  "User only. Create a delivery and queue automatic registration when configured. Manual sprint mode. Use myself with profile name or other with receiverName. Save code once on creation and share privately after funding. Server adds the fee. Never send split.platform. Supply both addresses or neither.",
  201,
  {
    rider: text,
    merchant: text,
    platform: text,
    token: text,
    funder: text,
    deadlineHours: {
      type: "integer",
      enum: [6, 12, 24],
      default: 24,
      description:
        "Estimated duration from creation. Never send a ledger number.",
    },
    split,
    pickup: text,
    dropoff: text,
    package: text,
    receiverContact: text,
    receiverType: actions("myself", "other"),
    receiverChannel: {
      ...actions("email", "sms"),
      description: "Omit in manual sprint mode. Provider mode only.",
    },
    receiverName: { ...text, maxLength: 80 },
  },
  [
    "pickup",
    "dropoff",
    "package",
    "receiverContact",
    "receiverName",
    "receiverChannel",
    "deadlineHours",
  ],
);
route(
  "post",
  "/deliveries/{id}/verify",
  "Assigned rider only. Check code without moving funds.",
  200,
  { preimage },
);
route(
  "patch",
  "/deliveries/{id}/progress",
  "Assigned rider only. Local delivery requires code for DELIVERED. Testnet uses confirm.",
  200,
  { stage: actions("PICKED_UP", "IN_TRANSIT", "DELIVERED"), preimage },
  ["preimage"],
);
route(
  "post",
  "/escrow/{id}/prepare",
  "Testnet. Rider confirm requires preimage. Admin release or refund requires reason.",
  201,
  {
    action: actions("fund", "confirm", "timeout", "release", "refund"),
    preimage,
    reason,
  },
  ["preimage", "reason"],
  false,
  false,
  { xdr: text, signer: text, hash: text, network: text, fee: text },
);
route(
  "post",
  "/escrow/{id}/track",
  "Report a prepared hash after direct wallet broadcast. Only Stellar can confirm.",
  201,
  { hash: text },
);
route(
  "post",
  "/escrow/{id}/sync",
  "Check ledger and reconcile transaction status",
  201,
);
route("get", "/notifications", "Latest 30 notifications and unread count", 200);
route(
  "patch",
  "/notifications/{id}/read",
  "Mark one notification or all as read. Use all for every item.",
  200,
);
export const spec = {
  openapi: "3.0.3",
  info: {
    title: "Rundrop coordinator",
    version: "0.6.1",
    description:
      "Testnet delivery and escrow API. Use the login token as a bearer token. Do not enter production credentials or private keys.",
  },
  security: [{ session: [] }],
  components: {
    securitySchemes: { session: { type: "http", scheme: "bearer" } },
    responses: {
      Error: {
        description: "Request failed. Use the request ID for support.",
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                message: text,
                requestId: text,
                statusCode: { type: "integer" },
              },
            },
          },
        },
      },
    },
  },
  paths,
};

route(
  "get",
  "/riders",
  "User only. Find up to ten active riders by name prefix or exact wallet.",
  200,
);
const lookup = paths["/riders"].get as any;
lookup.parameters.push({
  name: "q",
  in: "query",
  required: true,
  schema: { ...text, minLength: 2, maxLength: 80 },
  example: "Ada",
});
const obj = (properties: Fields, required?: string[]) => ({
  type: "object",
  properties,
  required,
});
const list = (items: object) => ({ type: "array", items });
const ref = (name: string) => ({ $ref: "#/components/schemas/" + name });
const int = { type: "integer" },
  bool = { type: "boolean" },
  nullable = { ...text, nullable: true };
const date = { ...nullable, format: "date-time" };
const account = {
  ...actor,
  name: nullable,
  phone: nullable,
  application: text,
  appliedAt: date,
  reviewFeedback: nullable,
  suspendedAt: date,
};
const input = (paths["/deliveries"].post as any).requestBody.content[
  "application/json"
];
const props = input.schema.properties;
input.schema.additionalProperties = false;
input.schema.oneOf = [
  obj({ receiverType: actions("myself") }),
  obj({ receiverType: actions("other") }, ["receiverName"]),
];
Object.assign(input.schema.oneOf[0], {
  not: {
    anyOf: [{ required: ["receiverContact"] }, { required: ["receiverName"] }],
  },
});
const { receiverName, receiverContact, receiverChannel, ...terms } = props;
const states = actions("created", "funded", "released", "refunded", "disputed");
const tx = { hash: text, state: text, action: text };
const delivery = {
  ...terms,
  deadlineHours: { ...terms.deadlineHours, nullable: true },
  estimatedDeadlineAt: {
    ...date,
    description: "Approximate UTC deadline, determined by ledger close times.",
  },
  timeoutLedger: int,
  split,
  receiverType: nullable,
  id: text,
  status: states,
  stage: actions("ASSIGNED", "PICKED_UP", "IN_TRANSIT", "DELIVERED"),
  codeHash: text,
  codeState: actions(
    "legacy",
    "shown_once",
    "disabled",
    "pending",
    "accepted",
    "failed",
    "cancelled",
  ),
  codeChannel: text,
  registered: bool,
  escrowContract: nullable,
  checkedLedger: { ...int, nullable: true },
  createdAt: date,
  fundedAt: date,
  settledAt: date,
  pickedUpAt: date,
  departedAt: date,
  deliveredAt: date,
  report: nullable,
  reportedAt: date,
  reportedBy: nullable,
  response: nullable,
  reviewedAt: date,
};
const net = { contract: text, platform: text, token: text, admin: text };
const schemas: Fields = {
  Account: obj(account),
  Split: split,
  Delivery: obj(delivery, [
    "id",
    "status",
    "split",
    "timeoutLedger",
    "codeHash",
  ]),
  CreateDelivery: input.schema,
  Rider: obj({ id: text, name: nullable, wallet: text }),
  Inbox: obj({
    unread: int,
    items: list(
      obj({
        id: text,
        deliveryId: text,
        event: text,
        message: text,
        readAt: date,
        createdAt: date,
      }),
    ),
  }),
  Testnet: { ...obj(net), nullable: true },
  Error: obj({ message: text, statusCode: int, requestId: text }, [
    "message",
    "statusCode",
    "requestId",
  ]),
};
Object.assign(spec.components, { schemas });
input.schema = ref("CreateDelivery");
const id = "ab".repeat(32),
  hash = "cd".repeat(32),
  now = "2026-12-01T09:00:00Z";
const base = {
  funder: "G…FUNDER",
  rider: "G…RIDER",
  merchant: "G…MERCHANT",
  platform: "G…PLATFORM",
  token: "C…TOKEN",
  split: { rider: "20000000", merchant: "75000000", platform: "2850000" },
  deadlineHours: 24,
  timeoutLedger: 12362280,
  estimatedDeadlineAt: "2026-12-02T09:00:00Z",
  pickup: "Market Road",
  dropoff: "Palm Avenue",
};
props.split = {
  type: "object",
  required: ["rider", "merchant"],
  additionalProperties: false,
  properties: {
    rider: split.properties.rider,
    merchant: split.properties.merchant,
  },
};
const { timeoutLedger, estimatedDeadlineAt, ...requestBase } = base;
const request = {
  ...requestBase,
  split: { rider: base.split.rider, merchant: base.split.merchant },
};
const self = { ...request, receiverType: "myself" };
input.examples = {
  myself: { summary: "Use profile name", value: self },
  other: {
    summary: "Share privately with someone else",
    value: {
      ...request,
      receiverType: "other",
      receiverName: "Sam",
    },
  },
};
const profile = {
  email: "ada@example.invalid",
  id: "account-1",
  wallet: null,
  name: null,
  phone: null,
  role: "USER",
  verifiedAt: null,
  application: "NONE",
  appliedAt: null,
  reviewFeedback: null,
  suspendedAt: null,
};
const created = {
  ...base,
  receiverType: "myself",
  id,
  codeHash: hash,
  createdAt: now,
  status: "created",
  stage: "ASSIGNED",
  codeState: "shown_once",
};
const funded = {
  ...created,
  status: "funded",
  registered: true,
  checkedLedger: 12345010,
  codeChannel: "manual",
  codeState: "shown_once",
  fundedAt: now,
  escrowContract: "C…ESCROW",
};
const inbox = { items: [], unread: 0 };
const page = { page: int, limit: int };
const groups = list(obj({ state: text, _count: int }));
const errors: Record<string, string> = {
  400: "Supply rider and merchant amounts only",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  409: "Wait for the pending transaction",
  413: "Invalid or oversized request body",
  415: "Invalid or oversized request body",
  429: "Too many requests. Retry shortly.",
  500: "Internal error",
  503: "Service Unavailable",
};
const loginSession = {
  token: text,
  expiresAt: { ...text, format: "date-time" },
};
const registrationToken = {
  ...text,
  description: "Single-use, expires after five minutes",
};
route(
  "post",
  "/auth/wallet/challenge",
  "Request a five-minute Testnet SEP-53 sign-in message. Sign the exact string.",
  201,
  { wallet: text },
  [],
  true,
  false,
  { challenge: text, expiresAt: loginSession.expiresAt },
);
route(
  "post",
  "/auth/wallet/verify",
  "Verify a signed challenge once. Existing users and riders get a session. New wallets get a registration token.",
  200,
  {
    challenge: text,
    signature: { ...text, description: "64 signature bytes in padded base64" },
  },
  [],
  true,
  false,
  { requiresRegistration: bool, registrationToken, ...loginSession },
);
route(
  "post",
  "/auth/wallet/complete-registration",
  "Create a USER only. Password optional in manual staging. When email verification is required, provide a password and confirm email before login.",
  201,
  { name: { ...text, maxLength: 80 }, email, password, registrationToken },
  ["password"],
  true,
  false,
  { requiresVerification: bool, ...loginSession },
);
const batchIds = {
  type: "array",
  minItems: 2,
  maxItems: 10,
  uniqueItems: true,
  items: { type: "string", pattern: "^[a-f0-9]{64}$" },
  example: [id, "ef".repeat(32)],
};
const batchHash = { ...text, pattern: "^[a-f0-9]{64}$", example: hash };
route(
  "post",
  "/escrow/batch/prepare",
  "Prepare one unsigned fund_batch transaction for 2–10 registered deliveries owned by the signed-in funder. All must share a token and wallet. Sign once and broadcast on Stellar Testnet before expiry.",
  201,
  { deliveryIds: batchIds },
  [],
  false,
  false,
  {
    deliveryIds: batchIds,
    hash: batchHash,
    network: text,
    signer: text,
    xdr: text,
    token: text,
    totalAmount: {
      ...text,
      description:
        "Combined amount including platform fees in 10^-7 USDC units",
    },
    fee: { ...text, description: "Maximum network fee in stroops" },
    expiresAt: date,
  },
);
route(
  "post",
  "/escrow/batch/track",
  "Report the prepared hash after wallet broadcast. Retry safely with the same hash. Read each delivery for confirmed funding.",
  201,
  { hash: batchHash },
  [],
  false,
  false,
  {
    hash: batchHash,
    deliveryIds: batchIds,
    state: actions("submitted", "confirmed"),
  },
);
for (const [path, methods] of Object.entries(paths))
  for (const [method, op] of Object.entries(methods) as [string, any][]) {
    for (const [code, description] of Object.entries(errors)) {
      const message =
        path.startsWith("/escrow/batch/") && code === "400"
          ? path.endsWith("prepare")
            ? "Supply 2 to 10 distinct lowercase delivery IDs"
            : "Invalid transaction hash"
          : path.startsWith("/escrow/batch/") && code === "409"
            ? path.endsWith("prepare")
              ? "Batch contains an ineligible delivery"
              : "Expired or changed batch. Refresh delivery statuses."
            : code === "400" && path !== "/deliveries"
              ? "Bad Request"
              : code === "409" && !path.startsWith("/escrow")
                ? "Conflict"
                : description;
      op.responses[code] = {
        description: message,
        content: {
          "application/json": {
            schema: ref("Error"),
            example: {
              statusCode: Number(code),
              message,
              requestId: "52c98a05-0739-4611-a19e-39603b31c220",
            },
          },
        },
      };
    }
  }
function example(
  path: string,
  value: unknown,
  fields?: Fields,
  method = "post",
) {
  const op = paths[path][method] as any;
  const media =
    op.responses[Object.keys(op.responses).find((k) => k.startsWith("2"))!]
      .content["application/json"];
  media.example = value;
  if (fields) media.schema = obj(fields);
}
const get = (path: string, value: unknown, fields?: Fields) =>
  example(path, value, fields, "get");
get("/readyz", { ready: true }, { ready: bool });
get("/healthz", {
  ok: true,
  receiverMode: "manual",
  indexer: {
    status: "disabled",
    latestLedger: null,
    lastIndexedLedger: null,
    lag: null,
  },
});
example(
  "/auth/register",
  { ...profile, requiresVerification: true },
  { ...account, requiresVerification: bool },
);
example("/auth/request-code", { accepted: true }, { accepted: bool });
example("/auth/confirm-code", { ok: true }, { ok: bool });
example("/auth/login", { token: "EXAMPLE_ONLY", expiresAt: now });
get("/auth/me", profile, account);
example("/profile", { ...profile, name: "Ada" }, account, "patch");
example(
  "/profile/challenge",
  { challenge: "Rundrop | Link Stellar wallet\naccount-1\nG…FUNDER\nnonce" },
  { challenge: text },
);
example("/profile/wallet", { wallet: base.funder }, { wallet: text });
example(
  "/rider-application",
  { application: "PENDING" },
  { application: text },
);
get(
  "/riders",
  { riders: [{ id: "rider-2", name: "Ada", wallet: base.rider }] },
  { riders: list(ref("Rider")) },
);
const onchain = {
  delivery_id: id,
  funder: base.funder,
  rider: base.rider,
  merchant: base.merchant,
  platform: base.platform,
  token: base.token,
  split: base.split,
  timeout_ledger: base.timeoutLedger,
  code_hash: hash,
};
example(
  "/deliveries",
  {
    delivery: created,
    channel: "manual",
    code: {
      preimageHex: "<one-time hex>",
      preimageB64url: "<one-time base64url>",
      qrPayload: "rundrop:<id>:<code>",
      qrDataUrl: "data:image/png;base64,…",
    },
    onchain,
    notice: "Save once. Share privately after funding.",
  },
  {
    delivery: ref("Delivery"),
    channel: text,
    code: obj({
      preimageHex: text,
      preimageB64url: text,
      qrPayload: text,
      qrDataUrl: text,
    }),
    notice: text,
    onchain: obj({
      delivery_id: text,
      funder: text,
      rider: text,
      merchant: text,
      platform: text,
      token: text,
      split,
      timeout_ledger: int,
      code_hash: text,
    }),
  },
);
get(
  "/deliveries",
  { page: 1, limit: 25, hasMore: false, deliveries: [funded] },
  { ...page, hasMore: bool, deliveries: list(ref("Delivery")) },
);
get("/deliveries/{id}", { delivery: funded }, { delivery: ref("Delivery") });
example("/deliveries/{id}/verify", { valid: true }, { valid: bool });
example(
  "/deliveries/{id}/progress",
  { id, stage: "PICKED_UP" },
  { id: text, stage: text },
  "patch",
);
example("/escrow/batch/prepare", {
  deliveryIds: batchIds.example,
  xdr: "EXAMPLE_ONLY",
  network: "Test SDF Network ; September 2015",
  signer: base.funder,
  token: base.token,
  totalAmount: "2060000",
  hash,
  fee: "22000",
  expiresAt: now,
});
example("/escrow/batch/track", {
  hash,
  state: "submitted",
  deliveryIds: batchIds.example,
});
example("/escrow/{id}/prepare", {
  xdr: "EXAMPLE_ONLY",
  network: "Test SDF Network ; September 2015",
  signer: base.funder,
  hash,
  fee: "120000",
});
example(
  "/escrow/{id}/track",
  { hash, state: "submitted" },
  { hash: text, state: text },
);
example(
  "/escrow/{id}/sync",
  { ledger: 12345010, status: "funded", waiting: false },
  { ledger: int, status: states, waiting: bool },
);
const counts = { created: 0, funded: 0, released: 0, refunded: 0, disputed: 0 };
get(
  "/dashboard",
  {
    profile,
    inbox,
    role: "USER",
    platformFeeBps: 300,
    channels: null,
    testnet: null,
    counts,
    page: 1,
    limit: 25,
    total: 0,
    recent: [],
    riders: [{ id: "rider-2", name: "Ada", wallet: base.rider }],
    riderPage: 1,
    riderLimit: 25,
    hasMoreRiders: false,
  },
  {
    ...page,
    total: int,
    profile: ref("Account"),
    role: actor.role,
    platformFeeBps: int,
    channels: { ...obj({ sms: bool, email: bool }), nullable: true },
    testnet: ref("Testnet"),
    counts: obj(Object.fromEntries(Object.keys(counts).map((k) => [k, int]))),
    riders: list(ref("Rider")),
    riderPage: int,
    riderLimit: int,
    hasMoreRiders: bool,
    recent: list(
      obj({
        ...delivery,
        pickup: nullable,
        dropoff: nullable,
        package: nullable,
        assigned: obj({ name: nullable }),
        transactions: list(obj(tx)),
        updates: list(obj({ event: text, state: text })),
      }),
    ),
    inbox: ref("Inbox"),
    admin: { type: "object" },
  },
);
get("/notifications", inbox, (schemas.Inbox as any).properties);
example(
  "/notifications/{id}/read",
  inbox,
  (schemas.Inbox as any).properties,
  "patch",
);
example("/cases/{id}", { action: "report" }, { action: text });
example("/admin/accounts/{id}", { action: "approve" }, { action: text });
get(
  "/admin",
  { accounts: [], logs: [], revenue: [], history: [], hasMore: false },
  {
    accounts: list(
      obj({
        ...account,
        createdAt: date,
        _count: obj({ owned: int, assigned: int }),
      }),
    ),
    history: list(
      obj({ ...tx, deliveryId: text, signer: text, createdAt: date }),
    ),
    logs: arr,
    revenue: list(
      obj({
        contract: text,
        token: text,
        platform: text,
        month: text,
        count: int,
        fees: text,
        volume: text,
      }),
    ),
    hasMore: bool,
  },
);
get(
  "/admin/monitoring",
  { jobs: [], events: [], notifications: [], transactions: [] },
  {
    jobs: list(
      obj({
        name: text,
        stale: bool,
        lastSuccess: date,
        lease: date,
        runs: int,
        failures: int,
        latestLedger: { ...int, nullable: true },
      }),
    ),
    events: groups,
    notifications: groups,
    transactions: groups,
  },
);
spec.info.description +=
  " Addresses, ledger numbers, tokens and XDR in examples are illustrative. Replace before testing.";
example("/auth/wallet/challenge", {
  challenge:
    "Rundrop | Sign in or register\nStellar Testnet\nlocal\nG…\nnonce\n" + now,
  expiresAt: now,
});
const verifyMedia = (paths["/auth/wallet/verify"].post as any).responses[200]
  .content["application/json"];
verifyMedia.examples = {
  returning: {
    value: { requiresRegistration: false, token: "SESSION", expiresAt: now },
  },
  newWallet: {
    value: {
      requiresRegistration: true,
      registrationToken: "ONE_TIME",
      expiresAt: now,
    },
  },
};
verifyMedia.schema = {
  oneOf: [
    obj(
      {
        requiresRegistration: { type: "boolean", enum: [false] },
        ...loginSession,
      },
      ["requiresRegistration", "token", "expiresAt"],
    ),
    obj(
      {
        requiresRegistration: { type: "boolean", enum: [true] },
        registrationToken,
        expiresAt: loginSession.expiresAt,
      },
      ["requiresRegistration", "registrationToken", "expiresAt"],
    ),
  ],
};
example("/auth/wallet/complete-registration", {
  requiresVerification: false,
  token: "SESSION",
  expiresAt: now,
});
