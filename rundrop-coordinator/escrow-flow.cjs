// Local integration test. All RPC methods used by the coordinator are replaced.
require("dotenv/config");
const assert = require("node:assert/strict");
const { randomBytes, createHash } = require("node:crypto");
const {
  Account,
  Keypair,
  Transaction,
  StrKey,
  xdr,
  scValToNative,
  Networks,
} = require("@stellar/stellar-sdk");
const contract = () => StrKey.encodeContract(randomBytes(32));
const creator = Keypair.random();
let creation;
const keys = [Keypair.random(), Keypair.random(), Keypair.random()];
const [owner, rider, admin] = keys.map((k) => k.publicKey());
Object.assign(process.env, {
  STELLAR_CREATOR_SECRET: creator.secret(),
  STELLAR_ESCROW: contract(),
  STELLAR_TOKEN: contract(),
  STELLAR_PLATFORM: Keypair.random().publicKey(),
  STELLAR_ADMIN: admin,
});
const { server, config, terms } = require("./dist/stellar");
const { db } = require("./dist/auth");
const { EscrowController } = require("./dist/escrow");
const { ManagementController } = require("./dist/management");
const { postgresStore } = require("./dist/postgres");
const controller = new EscrowController(),
  management = new ManagementController();
const id = randomBytes(32).toString("hex"),
  preimage = randomBytes(16);
let ledger = 500,
  phase = null,
  record,
  sequence = 1,
  receipt = "NOT_FOUND",
  mismatch = false;
const hash = (b) => createHash("sha256").update(b).digest("hex");
const actors = [],
  requests = [];
server.getAccount = async (address) => new Account(address, String(sequence++));
server.simulateTransaction = async () => ({
  _parsed: true,
  transactionData: new (require("@stellar/stellar-sdk").SorobanDataBuilder)(),
  minResourceFee: "100",
  latestLedger: ledger,
  result: { auth: [], retval: xdr.ScVal.scvVoid() },
});
server.sendTransaction = async (tx) => {
  creation = tx;
  return {
    status: "PENDING",
    hash: Buffer.from(tx.hash()).toString("hex"),
  };
};
server.getTransaction = async () => ({ status: receipt });
server.getLedgerEntries = async (key) => {
  assert.equal(scValToNative(key.contractData.key)[0], "Delivery");
  assert.equal(
    Buffer.from(scValToNative(key.contractData.key)[1]).toString("hex"),
    id,
  );
  const V = xdr.ScVal;
  record ??= await read();
  const data = {
    ...terms(record),
    status: V.scvVec([V.scvSymbol(phase || "Pending")]),
  };
  if (mismatch) data.timeout_ledger = V.scvU32(900);
  const val = V.scvMap(
    Object.keys(data)
      .sort()
      .map((k) => new xdr.ScMapEntry({ key: V.scvSymbol(k), val: data[k] })),
  );
  return {
    latestLedger: ledger,
    entries: phase
      ? [{ key, val: { type: "contractData", contractData: { val } } }]
      : [],
  };
};
const call = (i, step, body = {}) =>
  controller.execute(requests[i], id, step, body);
const advance = (stage) =>
  management.advance(requests[1], id, {
    stage,
    preimage: preimage.toString("hex"),
  });
const read = () => db.delivery.findUniqueOrThrow({ where: { id } });
async function run(i, action, method, after) {
  const prepared = await call(i, "prepare", {
    action,
    reason: "Reviewed the delivery evidence",
    preimage: preimage.toString("hex"),
  });
  assert.equal(prepared.network, Networks.TESTNET);
  const tx = new Transaction(prepared.xdr, Networks.TESTNET);
  const op = tx.operations[0].func.invokeContract;
  assert.equal(op.functionName.toString(), method);
  assert.equal(Buffer.from(scValToNative(op.args[0])).toString("hex"), id);
  if (action === "confirm")
    assert.deepEqual(Buffer.from(scValToNative(op.args[1])), preimage);

  if (method === "resolve")
    assert.equal(
      scValToNative(op.args[1])[0],
      action === "refund" ? "Refund" : "Release",
    );
  tx.sign(keys[i]);
  await assert.rejects(call(i, "submit", { xdr: tx.toXDR() }), /Not Found/);
  const body = { hash: prepared.hash };
  await assert.rejects(call(i === 2 ? 0 : 2, "track", body), /Unknown/);
  receipt = "NOT_FOUND";
  if (action === "confirm") {
    // Emulate an independent wallet transaction with no coordinator attempt.
    await db.escrowTransaction.delete({
      where: { hash_deliveryId: { hash: prepared.hash, deliveryId: id } },
    });
    phase = after;
    ledger++;
    server.getTransaction = async () => ({
      status: "SUCCESS",
      envelopeXdr: tx.toEnvelope(),
    });
    await db.chainEvent.create({
      data: {
        contract: config.contract,
        eventId: "release",
        deliveryId: id,
        ledger,
        action: "released",
        hash: prepared.hash,
      },
    });
    assert.equal(
      (await require("./dist/indexer").applyEvents(config.contract)).errors,
      0,
    );
    return;
  }
  await call(i, "track", body);
  await assert.rejects(call(i, "track", body), /Unknown/);
  const previous = (await read()).status;
  assert((await call(i, "sync")).waiting);
  assert.equal((await read()).status, previous);
  phase = after;
  ledger++;
  receipt = "SUCCESS";
  assert.equal((await call(i, "sync")).waiting, false);
}
async function main() {
  try {
    for (const [i, role] of ["USER", "RIDER", "ADMIN"].entries()) {
      const token = randomBytes(32).toString("base64url");
      actors.push(
        await db.account.create({
          data: {
            email: id + i + "@example.invalid",
            role,
            passwordHash: "disabled",
            wallet: keys[i].publicKey(),
            sessions: {
              create: {
                digest: hash(token),
                expiresAt: new Date(Date.now() + 60000),
              },
            },
          },
        }),
      );
      requests.push({ headers: { authorization: "Bearer " + token } });
    }
    await postgresStore(actors[0]).create({
      id,
      funder: owner,
      rider,
      merchant: admin,
      platform: config.platform,
      token: config.token,
      split: { rider: "9007199254740993", merchant: "2", platform: "1" },
      timeoutLedger: 600,
      codeHash: hash(preimage),
    });
    record = await read();
    await assert.rejects(advance("PICKED_UP"), /funding/);
    const { creatorAddress } = require("./dist/registration");
    process.env.STELLAR_CREATOR_SECRET = keys[2].secret();
    assert.throws(creatorAddress, /dedicated/);
    process.env.STELLAR_CREATOR_SECRET = creator.secret();
    assert.ok(creation, "registration was not submitted");
    assert.equal(creation.source, creator.publicKey());
    assert.equal(
      creation.operations[0].func.invokeContract.functionName.toString(),
      "create_delivery",
    );
    assert.equal(
      scValToNative(creation.operations[0].func.invokeContract.args[6]).rider,
      9007199254740993n,
    );
    assert(creator.verify(creation.hash(), creation.signatures[0].signature));
    phase = "Pending";
    ledger++;
    receipt = "SUCCESS";
    await call(0, "sync");
    assert.equal((await read()).registered, true);
    await assert.rejects(call(0, "prepare", { action: "create" }), /wallet/);
    await testIndex();
    await testBatch();
    mismatch = true;
    await assert.rejects(call(0, "prepare", { action: "fund" }), /terms/);
    mismatch = false;
    await assert.rejects(call(1, "prepare", { action: "fund" }), /wallet/);
    await run(0, "fund", "fund", "Funded");
    await advance("PICKED_UP");
    await advance("IN_TRANSIT");
    await assert.rejects(advance("DELIVERED"), /wallet/);
    await assert.rejects(
      call(1, "prepare", { action: "confirm", preimage: "wrong" }),
      /code/,
    );
    await assert.rejects(call(0, "prepare", { action: "timeout" }), /wallet/);
    if (process.argv[2]) {
      ledger = 601;
      await run(1, "timeout", "timeout", "Disputed");
      await assert.rejects(call(0, "prepare", { action: "refund" }), /wallet/);
      await assert.rejects(
        call(2, "prepare", { action: "refund" }),
        /characters/,
      );
      const refund = process.argv[2] === "refund";
      await run(
        2,
        refund ? "refund" : "release",
        "resolve",
        refund ? "Refunded" : "Released",
      );
      assert.equal(await db.adminLog.count({ where: { target: id } }), 2);
      assert.equal((await read()).stage, "IN_TRANSIT");
      assert.equal((await read()).status, refund ? "refunded" : "released");
    } else {
      await run(1, "confirm", "confirm_delivery", "Released");
      assert.equal((await read()).status, "released");
      assert.equal((await read()).stage, "DELIVERED");
    }
    await call(0, "sync");
    const snapshot = await require("./dist/admin").overview(actors[2]);
    const totals = snapshot.revenue.filter(
      (row) => row.contract === config.contract,
    );
    if (process.argv[2] === "refund") assert.equal(totals.length, 0);
    else {
      assert.equal(totals.length, 1);
      assert.equal(totals[0].fees, "1");
      assert.equal(totals[0].volume, "9007199254740996");
    }
    assert(
      snapshot.history.some(
        (t) => t.deliveryId === id && t.state === "confirmed",
      ),
    );
    const alerts = await db.notification.findMany({
      where: { deliveryId: id },
    });
    for (const event of [
      "funded",
      (await read()).status,
      ...(process.argv[2] ? ["disputed"] : ["DELIVERED"]),
    ]) {
      for (const actor of actors.slice(0, 2))
        assert.equal(
          alerts.filter((a) => a.accountId === actor.id && a.event === event)
            .length,
          1,
        );
    }
    assert.equal(
      alerts.filter(
        (a) => a.accountId === actors[2].id && a.event === "disputed",
      ).length,
      process.argv[2] ? 1 : 0,
    );
    console.log(
      "Escrow flow passed",
      process.argv[2] || "receiver confirmation",
    );
  } finally {
    await db.chainEvent.deleteMany({ where: { contract: config.contract } });
    await db.worker.deleteMany({ where: { name: "index:" + config.contract } });
    await db.adminLog.deleteMany({ where: { target: id } });
    await db.delivery.deleteMany({ where: { id } });
    await db.account.deleteMany({
      where: { id: { in: actors.map((a) => a.id) } },
    });
    await db.$disconnect();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});

async function testIndex() {
  const { indexPage, applyEvents } = require("./dist/indexer");
  const { runJob } = require("./dist/jobs");
  const { Contract } = require("@stellar/stellar-sdk");
  const contract = config.contract,
    name = "index:" + contract;
  const event = {
    id: "one",
    type: "contract",
    contractId: new Contract(contract),
    ledger,
    txHash: hash(preimage),
    topic: [
      xdr.ScVal.scvSymbol("escrow"),
      xdr.ScVal.scvBytes(Buffer.from(id, "hex")),
    ],
    value: xdr.ScVal.scvSymbol("create"),
  };
  const requests = [];
  const client = {
    getHealth: async () => ({ oldestLedger: 1 }),
    getEvents: async (req) => {
      requests.push(req);
      return {
        cursor: String(BigInt(ledger) << 32n) + "-1",
        latestLedger: ledger,
        events: [
          {
            ...event,
            topic: [
              xdr.ScVal.scvSymbol("rundrop"),
              xdr.ScVal.scvSymbol("created"),
              event.topic[1],
            ],
            value: xdr.ScVal.scvVoid(),
          },
          {
            ...event,
            id: "foreign",
            topic: [event.topic[0], xdr.ScVal.scvBytes(Buffer.alloc(32, 6))],
          },
          { ...event, id: "two", inSuccessfulContractCall: false },
        ],
      };
    },
  };
  const task = (w) => indexPage(contract, w, client);
  await runJob(name, task);
  await runJob(name, async () => {
    throw Error("RPC down");
  });
  assert.equal(
    (await db.worker.findUniqueOrThrow({ where: { name } })).failures,
    1,
  );
  await runJob(name, task);
  assert.equal(
    await db.chainEvent.count({ where: { contract, eventId: "foreign" } }),
    0,
  );
  assert.equal(
    requests[0].startLedger,
    Number(process.env.STELLAR_START_LEDGER ?? 1),
  );
  assert.equal(requests[1].cursor, String(BigInt(ledger) << 32n) + "-1");
  assert.equal((await require("./dist/indexer").indexHealth(contract)).lag, 1);
  assert.equal(await db.chainEvent.count({ where: { contract } }), 1);
  assert.equal(
    (
      await applyEvents(contract, async () => {
        throw Error("offline");
      })
    ).errors,
    1,
  );
  await db.chainEvent.updateMany({
    where: { contract },
    data: { due: new Date(0) },
  });
  assert.equal((await applyEvents(contract)).errors, 0);
  assert.equal(
    await db.chainEvent.count({ where: { contract, state: "applied" } }),
    1,
  );

  // Replay D1's proposed topic variants plus the local contract's legacy event.
  const actions = ["created", "funded", "released", "refunded", "disputed"];
  const events = actions.map((action) => ({
    ...event,
    id: "topic-" + action,
    topic: [
      xdr.ScVal.scvSymbol("rundrop"),
      xdr.ScVal.scvSymbol(action),
      event.topic[1],
    ],
    value: xdr.ScVal.scvVoid(),
  }));
  events.push({ ...event, id: "topic-create" });
  const page = {
    ...client,
    getEvents: async () => ({ cursor: "end", latestLedger: ledger, events }),
  };
  await indexPage(contract, { cursor: "previous" }, page);
  const saved = await db.chainEvent.findMany({
    where: { contract, eventId: { startsWith: "topic-" } },
  });
  assert.deepEqual(
    saved.map((x) => x.action).sort(),
    [...actions, "create"].sort(),
  );
  await db.chainEvent.deleteMany({
    where: { contract, eventId: { startsWith: "topic-" } },
  });
}

async function testBatch() {
  const ids = [
    randomBytes(32).toString("hex"),
    randomBytes(32).toString("hex"),
  ];
  const batch = (deliveryIds) =>
    controller.execute(requests[0], "batch", "prepare", { deliveryIds });
  const track = (hash) =>
    controller.execute(requests[0], "batch", "track", { hash });
  const original = server.getLedgerEntries;
  try {
    await db.delivery.createMany({
      data: ids.map((id) => ({ ...record, id, registered: true })),
    });
    server.getLedgerEntries = async (key) => {
      const rowId = Buffer.from(
        scValToNative(key.contractData.key)[1],
      ).toString("hex");
      assert(ids.includes(rowId));
      const result = await original(
        require("./dist/stellar").deliveryKey(config.contract, id),
      );
      result.entries[0].key = key;
      return result;
    };
    for (const invalid of [
      [],
      [id],
      [id, id],
      ["bad", id],
      Array.from({ length: 11 }, () => randomBytes(32).toString("hex")),
    ])
      await assert.rejects(batch(invalid), /distinct/);
    await assert.rejects(batch([ids[0], "a".repeat(64)]), /Not Found/);
    await assert.rejects(
      controller.execute(requests[1], "batch", "prepare", { deliveryIds: ids }),
      /funder/,
    );
    ledger = 601;
    await assert.rejects(batch(ids), /unexpired/);
    ledger = 502;
    await db.delivery.updateMany({
      where: { id: { in: ids } },
      data: { checkedLedger: ledger },
    });
    const p = await batch(ids);
    assert.equal(p.totalAmount, "18014398509481992");
    const op = new Transaction(p.xdr, Networks.TESTNET).operations[0].func
      .invokeContract;
    assert.equal(op.functionName.toString(), "fund_batch");
    assert.deepEqual(
      scValToNative(op.args[0]).map((x) => Buffer.from(x).toString("hex")),
      ids,
    );
    await assert.rejects(
      controller.execute(requests[0], ids[0], "track", { hash: p.hash }),
      /Unknown/,
    );
    await assert.rejects(track("0".repeat(64)), /Not Found/);
    assert.equal((await track(p.hash)).state, "submitted");
    assert.equal((await track(p.hash)).state, "submitted");
    receipt = "NOT_FOUND";
    await assert.rejects(batch(ids), /awaiting funding/);
    phase = "Funded";
    receipt = "SUCCESS";
    ledger++;
    for (const d of ids)
      assert.equal(
        (await controller.execute(requests[0], d, "sync", {})).status,
        "funded",
      );
    assert.equal((await track(p.hash)).state, "confirmed");
    await assert.rejects(batch(ids), /ineligible/);
    console.log("Batch funding passed");
  } finally {
    server.getLedgerEntries = original;
    phase = "Pending";
    receipt = "SUCCESS";
    await db.notification.deleteMany({ where: { deliveryId: { in: ids } } });
    await db.delivery.deleteMany({ where: { id: { in: ids } } });
  }
}
