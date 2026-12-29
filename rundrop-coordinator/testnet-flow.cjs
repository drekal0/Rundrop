// Explicit opt-in. Dedicated testnet accounts and an isolated migrated DB only.
// Wallet keys are read by the test driver, never passed to the API process.
const { fork } = require("node:child_process");
const { setTimeout: wait } = require("node:timers/promises");
const {
  Keypair,
  Contract,
  Networks,
  Address,
  TransactionBuilder,
  xdr,
  scValToNative,
  BASE_FEE,
  rpc,
  StrKey,
} = require("@stellar/stellar-sdk");
const { PrismaClient } = require("@prisma/client");
const env = process.env;
let step = "configuration",
  child,
  db,
  code,
  exited = false;
function check(ok) {
  if (!ok) throw Error("check failed");
}
async function until(get) {
  const deadline = Date.now() + 180000;
  while (Date.now() < deadline && !exited) {
    const value = await get();
    if (value) return value;
    await wait(2000);
  }
  throw Error("timeout");
}
async function main() {
  if (env.E2E_TESTNET !== "yes") {
    console.log("SKIP: set E2E_TESTNET=yes with dedicated testnet settings");
    return;
  }
  const required = [
    "PLATFORM_FEE_BPS",
    "E2E_DATABASE_URL",
    "E2E_FUNDER_SECRET",
    "E2E_RIDER_SECRET",
    "E2E_MERCHANT",
    "E2E_FUNDER_EMAIL",
    "E2E_RIDER_EMAIL",
    "E2E_FUNDER_PASSWORD",
    "E2E_RIDER_PASSWORD",
    "STELLAR_ESCROW",
    "STELLAR_TOKEN",
    "STELLAR_ADMIN",
    "STELLAR_PLATFORM",
    "STELLAR_CREATOR_SECRET",
  ];
  check(required.every((k) => env[k]));
  const funder = Keypair.fromSecret(env.E2E_FUNDER_SECRET),
    rider = Keypair.fromSecret(env.E2E_RIDER_SECRET);
  const recipients = [
    rider.publicKey(),
    env.E2E_MERCHANT,
    env.STELLAR_PLATFORM,
  ];
  check(recipients.every((a) => StrKey.isValidEd25519PublicKey(a)));
  check(
    new Set([
      ...recipients,
      funder.publicKey(),
      env.STELLAR_ADMIN,
      Keypair.fromSecret(env.STELLAR_CREATOR_SECRET).publicKey(),
    ]).size === 6,
  );
  const server = new rpc.Server("https://soroban-testnet.stellar.org", {
    timeout: 15000,
  });
  const networkPassphrase = Networks.TESTNET;
  check((await server.getNetwork()).passphrase === networkPassphrase);
  check(
    env.STELLAR_ESCROW !== require("./dist/check-contract").publishedContract,
  );
  const contract = new Contract(env.STELLAR_ESCROW),
    token = new Contract(env.STELLAR_TOKEN);
  const amounts = [
    240000000n,
    32000000n,
    (272000000n * BigInt(env.PLATFORM_FEE_BPS)) / 10000n,
  ];
  const build = async (op) =>
    new TransactionBuilder(await server.getAccount(funder.publicKey()), {
      networkPassphrase,
      fee: BASE_FEE,
    })
      .addOperation(op)
      .setTimeout(120)
      .build();
  async function balance(addr) {
    const op = token.call("balance", new Address(addr).toScVal());
    const simulation = await server.simulateTransaction(await build(op));
    check(rpc.Api.isSimulationSuccess(simulation) && simulation.result);
    return BigInt(scValToNative(simulation.result.retval));
  }
  step = "funding and balance preflight";
  check((await balance(funder.publicKey())) >= amounts.reduce((a, b) => a + b));
  await Promise.all(recipients.map(balance));
  db = new PrismaClient({ datasourceUrl: env.E2E_DATABASE_URL });
  const port = 8898,
    base = "http://127.0.0.1:" + port;
  step = "isolated coordinator startup";
  child = fork(require.resolve("./testnet-api.cjs"), [], {
    env: {
      ...Object.fromEntries(
        required
          .filter((k) => k.startsWith("STELLAR_"))
          .map((k) => [k, env[k]]),
      ),
      E2E_TESTNET: "yes",
      PORT: String(port),
      HOST: "127.0.0.1",
      NODE_ENV: "test",
      DATABASE_URL: env.E2E_DATABASE_URL,
      NOTIFICATION_MODE: "manual",
      PLATFORM_FEE_BPS: env.PLATFORM_FEE_BPS,

      DOTENV_CONFIG_PATH: "/dev/null",
      PATH: env.PATH,
    },
    silent: true,
  });
  child.stdout.resume();
  child.stderr.resume();
  let ready = false;
  child.on("message", (m) => {
    if (m.ready) ready = true;
  });
  child.on("exit", () => {
    exited = true;
  });
  await until(() => ready);
  await until(() =>
    fetch(base + "/readyz")
      .then((r) => r.ok)
      .catch(() => false),
  );
  async function api(path, bearer, body, method = body ? "POST" : "GET") {
    const r = await fetch(base + path, {
      method,
      headers: {
        "Content-Type": "application/json",
        ...(bearer ? { Authorization: "Bearer " + bearer } : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(45000),
      redirect: "error",
    });
    check(r.ok);
    return r.json();
  }
  async function login(role, key) {
    const { token } = await api("/auth/login", null, {
      email: env["E2E_" + role + "_EMAIL"],
      password: env["E2E_" + role + "_PASSWORD"],
    });
    const account = await api("/auth/me", token);
    check(
      account.wallet === key.publicKey() &&
        account.role === (role === "FUNDER" ? "USER" : "RIDER"),
    );
    return token;
  }
  step = "linked test accounts";
  const user = await login("FUNDER", funder),
    driver = await login("RIDER", rider);
  step = "automatic registration";
  const { delivery, code: shown } = await api("/deliveries", user, {
    funder: funder.publicKey(),
    rider: rider.publicKey(),
    merchant: recipients[1],
    platform: recipients[2],
    token: env.STELLAR_TOKEN,
    timeoutLedger: (await server.getLatestLedger()).sequence + 720,
    split: {
      rider: String(amounts[0]),
      merchant: String(amounts[1]),
    },
    receiverType: "other",
    receiverName: "Test",
  });
  const id = delivery.id,
    path = "/deliveries/" + id,
    bytes = xdr.ScVal.scvBytes(Buffer.from(id, "hex"));
  const status = async () => (await api(path, user)).delivery;
  const indexed = async (actions, hash) =>
    until(() =>
      db.chainEvent.findFirst({
        where: {
          contract: env.STELLAR_ESCROW,
          deliveryId: id,
          action: { in: actions },
          state: "applied",
          hash,
        },
      }),
    );
  const creation = await indexed(["created", "create"]);
  code = shown.preimageHex;
  check((await status()).registered && code);
  console.log(JSON.stringify({ id, create: creation.hash }));
  async function send(key, method, args, events) {
    const source = await server.getAccount(key.publicKey());
    const tx = await server.prepareTransaction(
      new TransactionBuilder(source, { networkPassphrase, fee: BASE_FEE })
        .addOperation(contract.call(method, ...args))
        .setTimeout(120)
        .build(),
    );
    check(BigInt(tx.fee) <= 10000000n);
    tx.sign(key);
    const sent = await server.sendTransaction(tx);
    check(["PENDING", "DUPLICATE"].includes(sent.status));
    console.log(JSON.stringify({ method, hash: sent.hash }));
    await until(async () => {
      const r = await server.getTransaction(sent.hash);
      check(r.status !== "FAILED");
      return r.status === "SUCCESS";
    });
    await indexed(events, sent.hash);
  }
  step = "fund and index";
  await send(funder, "fund", [bytes], ["fund", "funded"]);
  check((await status()).status === "funded");

  step = "pickup and code verification";
  for (const stage of ["PICKED_UP", "IN_TRANSIT"])
    await api(path + "/progress", driver, { stage }, "PATCH");
  check((await api(path + "/verify", driver, { preimage: code })).valid);
  const before = await Promise.all(recipients.map(balance));
  step = "direct confirmation and indexing";
  await send(
    rider,
    "confirm_delivery",
    [bytes, xdr.ScVal.scvBytes(Buffer.from(code, "hex"))],
    ["confirm", "released"],
  );
  const final = await status();
  check(final.status === "released" && final.stage === "DELIVERED");
  step = "exact token balance deltas";
  const after = await Promise.all(recipients.map(balance));
  const deltas = after.map((v, i) => v - before[i]);
  check(deltas.every((v, i) => v === amounts[i]));
  console.log(
    JSON.stringify({
      result: "PASS",
      rider: String(deltas[0]),
      merchant: String(deltas[1]),
      platform: String(deltas[2]),
    }),
  );
}
main()
  .catch(() => {
    console.error(
      "Testnet run failed during " + step + ". Check ledger before rerunning.",
    );
    process.exitCode = 1;
  })
  .finally(async () => {
    if (child && !exited) child.kill();
    await db?.$disconnect();
  });
