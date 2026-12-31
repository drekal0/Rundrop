import { describe, it, expect, beforeEach } from "vitest";
import request from "supertest";
import { createApp } from "./server";
import { InMemoryStore } from "./store";

const valid = {
  funder: "GFUNDER",
  rider: "GRIDER",
  merchant: "GMERCHANT",
  platform: "GPLATFORM",
  token: "CUSDC",
  split: {
    rider: "24_0000000".replace("_", ""),
    merchant: "3_2000000".replace("_", ""),
  },

  package: "1x parcel",
  receiverType: "other",
  receiverName: "Sam",
  receiverChannel: "sms",
  receiverContact: "+2348000000000",
};

let store: InMemoryStore;
function makeApp() {
  store = new InMemoryStore();
  return createApp(
    async () => ({ store, role: "USER" }),
    async () => 6500000,
  );
}

describe("coordinator API", () => {
  let app: ReturnType<typeof makeApp>;
  beforeEach(() => {
    app = makeApp();
  });

  it("creates a delivery and shows the code once", async () => {
    const res = await request(app).post("/deliveries").send(valid);
    expect(res.status).toBe(201);
    expect(res.body.delivery.id).toMatch(/^[0-9a-f]{64}$/);
    expect(res.body.delivery.codeHash).toMatch(/^[0-9a-f]{64}$/);
    expect(res.body.delivery.status).toBe("created");
    expect(res.body.code.preimageHex).toMatch(/^[a-f0-9]{32}$/);
    expect(res.body.delivery.receiverContact).toBeUndefined();
    // onchain args mirror the delivery
    expect(res.body.onchain.code_hash).toBe(res.body.delivery.codeHash);
    expect(res.body.onchain.split).toMatchObject(valid.split);
  });

  it("never exposes the preimage through read endpoints", async () => {
    const created = (await request(app).post("/deliveries").send(valid)).body;
    const id = created.delivery.id;

    const one = await request(app).get(`/deliveries/${id}`);
    const list = await request(app).get("/deliveries");
    const blob = JSON.stringify(one.body) + JSON.stringify(list.body);

    expect(blob).not.toContain("preimage");
    expect(blob).not.toContain(created.code.preimageHex);
  });
  it("uses only profile details for myself", async () => {
    const { receiverContact, receiverName, ...body } = valid;
    const self = { ...body, receiverType: "myself" };
    const app = createApp(
      async () => ({
        store,
        role: "USER",
        profile: {
          name: "Sam",
          phone: receiverContact,
          email: "me@example.org",
        },
      }),
      async () => 6500000,
    );
    await request(app)
      .post("/deliveries")
      .send({ ...self, receiverContact })
      .expect(400);
    await request(app).post("/deliveries").send(self).expect(201);
    await request(app)
      .post("/deliveries")
      .send({ ...valid, split: { ...valid.split, platform: "0" } })
      .expect(400);
  });
  it("rejects a wrong code", async () => {
    const id = (await request(app).post("/deliveries").send(valid)).body
      .delivery.id;
    app = createApp(async () => ({ store, role: "RIDER" }));
    const bad = await request(app)
      .post(`/deliveries/${id}/verify`)
      .send({ preimage: "00".repeat(16) });
    expect(bad.body.valid).toBe(false);
  });

  it("adds basis points to the subtotal using exact integer arithmetic", async () => {
    const old = process.env.PLATFORM_FEE_BPS;
    try {
      process.env.PLATFORM_FEE_BPS = "250";
      const res = await request(app)
        .post("/deliveries")
        .send({
          ...valid,
          split: { rider: "9007199254740993", merchant: "10" },
        });
      expect(res.body.onchain.split.platform).toBe("225179981368525");
    } finally {
      if (old === undefined) delete process.env.PLATFORM_FEE_BPS;
      else process.env.PLATFORM_FEE_BPS = old;
    }
  });
  it.each([
    [6, 4320],
    [12, 8640],
    [24, 17280],
    [undefined, 17280],
  ])("calculates deadline %s", async (deadlineHours, delta) => {
    const res = await request(app)
      .post("/deliveries")
      .send({ ...valid, deadlineHours })
      .expect(201);
    const d = res.body.delivery;
    expect(d.timeoutLedger).toBe(6500000 + delta);
    expect(res.body.onchain.timeout_ledger).toBe(d.timeoutLedger);
    expect(Date.parse(d.estimatedDeadlineAt) - Date.parse(d.createdAt)).toBe(
      (deadlineHours ?? 24) * 3600000,
    );
  });
  it.each([1, 0, 7, 48, "6", null, false, []])(
    "rejects invalid hours %s",
    async (deadlineHours) => {
      await request(app)
        .post("/deliveries")
        .send({ ...valid, deadlineHours })
        .expect(400);
    },
  );
  it("fails closed on RPC failure", async () => {
    const broken = createApp(
      async () => ({ store, role: "USER" }),
      async () => {
        throw Error();
      },
    );
    broken.use((e: any, _req: any, res: any, _next: any) =>
      res.sendStatus(e.getStatus()),
    );
    await request(broken).post("/deliveries").send(valid).expect(503);
    expect(await store.list()).toHaveLength(0);
  });
  it("rejects invalid create bodies", async () => {
    const noRider = await request(app)
      .post("/deliveries")
      .send({ ...valid, rider: "" });
    expect(noRider.status).toBe(400);

    const zeroRider = await request(app)
      .post("/deliveries")
      .send({ ...valid, split: { rider: "0", merchant: "1", platform: "0" } });
    expect(zeroRider.status).toBe(400);

    const badTimeout = await request(app)
      .post("/deliveries")
      .send({ ...valid, timeoutLedger: 0 });
    expect(badTimeout.status).toBe(400);
  });

  it("blocks client status writes", async () => {
    await request(app)
      .patch("/deliveries/id/status")
      .send({ status: "released" })
      .expect(404);
  });
});
