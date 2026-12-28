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
        schema: { type: "string", enum: ["funder", "rider", "operator"] },
      },
      {
        name: "address",
        in: "query",
        schema: text,
        description:
          "Stellar public key. Operator means platform. Account visibility always applies.",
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
const login = { email, password };
route(
  "get",
  "/testnet/demo",
  "Read the published testnet demo delivery and asset. Cached for 60 seconds. Independent of application deliveries.",
  200,
  undefined,
  [],
  true,
  false,
  {
    network: text,
    readOnly: { type: "boolean" },
    contract: text,
    latestLedger: { type: "integer" },
    declaredEvents: { type: "array", items: text },
    batchFunding: { type: "boolean" },
    delivery: {
      type: "object",
      properties: { id: text, status: text, asset: text, token: text, split },
    },
  },
);
const actions = (...values: string[]) => ({ ...text, enum: values });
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
  "Role-scoped summary and paged deliveries",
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
  "User only. Create a delivery and queue automatic registration when configured. Provider mode requires receiverContact. Supply both addresses or neither.",
  201,
  {
    rider: text,
    merchant: text,
    platform: text,
    token: text,
    funder: text,
    timeoutLedger: { type: "integer", minimum: 1, maximum: 4294967295 },
    split,
    pickup: text,
    dropoff: text,
    package: text,
    receiverContact: text,
  },
  ["pickup", "dropoff", "package", "receiverContact"],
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
    version: "0.1.0",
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
