// Exercise real storage and both provider adapters without any outbound HTTP.
require("dotenv/config");
const assert = require("node:assert/strict");
const request = require("supertest");
const { randomUUID } = require("node:crypto");
const { db } = require("./dist/auth");
const { postgresStore } = require("./dist/postgres");
const { createApp } = require("./dist/server");
const { notify, flushUpdates } = require("./dist/notifications");
const { verifyPreimage } = require("./dist/crypto");
Object.assign(process.env, {
  RECEIVER_CODE_KEY: require("crypto").randomBytes(32).toString("hex"),
  NOTIFICATION_MODE: "provider",
  RESEND_FROM: "demo@example.invalid",
  RESEND_API_KEY: "fake",
  TWILIO_SID: "test",
  TWILIO_TOKEN: "fake",
  TWILIO_FROM: "+12025550199",
});
let fail = false;
const messages = [];
global.fetch = async (url, options) => {
  const email = url.includes("resend.com");
  const data = email
    ? JSON.parse(options.body)
    : Object.fromEntries(options.body);
  messages.push({
    to: email ? data.to[0] : data.To,
    text: email ? data.text : data.Body,
  });
  return Response.json(email ? { id: "test" } : { sid: "test" }, {
    status: fail ? 503 : 201,
  });
};
const ownerId = randomUUID(),
  riderId = randomUUID();
async function run() {
  const wallet = randomUUID();
  const actor = await db.account.create({
    data: {
      id: ownerId,
      email: ownerId + "@example.invalid",
      passwordHash: "disabled",
    },
  });
  await db.account.create({
    data: {
      id: riderId,
      email: riderId + "@example.invalid",
      role: "RIDER",
      wallet,
      passwordHash: "disabled",
    },
  });
  const app = createApp(async () => ({
    role: actor.role,
    store: postgresStore(actor),
  }));
  const create = (receiverContact) =>
    request(app)
      .post("/deliveries")
      .send({
        receiverType: "other",
        receiverName: "Sam",
        receiverChannel: receiverContact.startsWith("+") ? "sms" : "email",
        receiverContact,
        rider: wallet,
        merchant: "m",
        funder: "f",
        token: "t",
        platform: "p",
        split: { rider: "1", merchant: "2", platform: "3" },
        timeoutLedger: 100,
      });
  app.use((err, req, res, next) =>
    res.status(err.getStatus?.() || 500).json({ message: err.message }),
  );
  await create("bad").expect(400);
  const flush = () =>
    require("./dist/codes").flushCodes({ contract: ownerId }, async () => ({
      status: "funded",
      registered: true,
      checkedLedger: 90,
    }));
  for (const contact of ["receiver@example.invalid", "+12025550123"]) {
    const before = messages.length;
    const { body } = await create(contact).expect(201);
    assert.equal(messages.length, before);
    assert.equal(body.delivery.codeState, "pending");
    const { id } = body.delivery;
    await db.delivery.update({
      where: { id },
      data: { escrowContract: ownerId, registered: true, checkedLedger: 80 },
    });
    await flush();
    assert.equal(messages.length, before);
    await db.delivery.update({
      where: { id },
      data: { status: "funded", fundedAt: new Date() },
    });
    fail = true;
    await flush();
    fail = false;
    await db.pendingCode.update({
      where: { deliveryId: id },
      data: { due: new Date(0) },
    });
    await Promise.all([flush(), flush()]);
    assert.equal(messages.length, before + 2);
    const message = messages.at(-1);
    assert.equal(message.text, messages.at(-2).text);
    assert.equal(await db.pendingCode.count({ where: { deliveryId: id } }), 0);
    assert.equal(message.to, contact);
    const hex = message.text.match(/[0-9a-f]{32}/)[0];
    assert(verifyPreimage(Buffer.from(hex, "hex"), body.delivery.codeHash));
    assert(!body.code && !JSON.stringify(body).includes(hex));
    const row = await db.delivery.findUniqueOrThrow({ where: { id } });
    assert(
      !JSON.stringify(row, (_, v) =>
        typeof v === "bigint" ? String(v) : v,
      ).includes(hex),
    );
    await db.$transaction(async (tx) => {
      await tx.delivery.update({ where: { id }, data: { stage: "PICKED_UP" } });
      await notify(tx, row, "PICKED_UP");
      await notify(tx, row, "PICKED_UP");
    });
    const where = { deliveryId: id };
    assert.equal(await db.receiverUpdate.count({ where }), 1);
    fail = true;
    await flushUpdates(id);
    assert.equal(
      (await db.receiverUpdate.findFirst({ where })).state,
      "queued",
    );
    await db.receiverUpdate.updateMany({ where, data: { due: new Date(0) } });
    fail = false;
    const count = messages.length;
    await Promise.all([flushUpdates(id), flushUpdates(id)]);
    assert.equal(messages.length, count + 1);
    assert(!messages.at(-1).text.includes(hex));
    assert.equal(
      (await db.receiverUpdate.findFirst({ where })).state,
      "accepted",
    );
  }
  const before = messages.length;
  const expired = (await create("late@example.invalid").expect(201)).body
    .delivery.id;
  await db.delivery.update({
    where: { id: expired },
    data: {
      escrowContract: ownerId,
      registered: true,
      checkedLedger: 80,
      status: "funded",
      fundedAt: new Date(),
    },
  });
  await require("./dist/codes").flushCodes({ contract: ownerId }, async () => ({
    registered: true,
    status: "funded",
    checkedLedger: 101,
  }));
  assert.equal(messages.length, before);
  assert.equal(
    (await db.delivery.findUniqueOrThrow({ where: { id: expired } })).codeState,
    "cancelled",
  );
  console.log(
    "Mock email/SMS, funding gate, expiry, confidentiality, retries and duplicate claims passed",
  );
}
run()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(async () => {
    await db.delivery.deleteMany({ where: { ownerId } });
    await db.account.deleteMany({ where: { id: { in: [ownerId, riderId] } } });
    await db.$disconnect();
  });
