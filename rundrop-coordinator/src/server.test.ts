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
  split: { rider: "24_0000000".replace("_", ""), merchant: "3_2000000".replace("_", ""), platform: "8000000" },
  timeoutLedger: 1000,
  package: "1x parcel",
  receiverContact: "+2348000000000",
};

function makeApp() {
  return createApp(new InMemoryStore(), { channel: { send: async () => {} } });
}

describe("coordinator API", () => {
  let app: ReturnType<typeof makeApp>;
  beforeEach(() => {
    app = makeApp();
  });

  it("creates a delivery and returns the code exactly once", async () => {
    const res = await request(app).post("/deliveries").send(valid);
    expect(res.status).toBe(201);
    expect(res.body.delivery.id).toMatch(/^[0-9a-f]{64}$/);
    expect(res.body.delivery.codeHash).toMatch(/^[0-9a-f]{64}$/);
    expect(res.body.delivery.status).toBe("created");
    expect(res.body.code.qrDataUrl).toMatch(/^data:image\/png;base64,/);
    // onchain args mirror the delivery
    expect(res.body.onchain.code_hash).toBe(res.body.delivery.codeHash);
    expect(res.body.onchain.split).toEqual(valid.split);
  });

  it("never exposes the preimage through read endpoints", async () => {
    const created = (await request(app).post("/deliveries").send(valid)).body;
    const id = created.delivery.id;

    const one = await request(app).get(`/deliveries/${id}`);
    const list = await request(app).get("/deliveries");
    const blob = JSON.stringify(one.body) + JSON.stringify(list.body);

    // The preimage from creation must not resurface anywhere in stored/read data.
    expect(blob).not.toContain(created.code.preimageHex);
    expect(blob).not.toContain(created.code.preimageB64url);
    expect(one.body.delivery).not.toHaveProperty("preimage");
  });

  it("verifies a correct code and rejects a wrong one", async () => {
    const created = (await request(app).post("/deliveries").send(valid)).body;
    const id = created.delivery.id;

    const okHex = await request(app).post(`/deliveries/${id}/verify`).send({ preimage: created.code.preimageHex });
    expect(okHex.body.valid).toBe(true);

    const okQr = await request(app).post(`/deliveries/${id}/verify`).send({ preimage: created.code.qrPayload });
    expect(okQr.body.valid).toBe(true);

    const bad = await request(app).post(`/deliveries/${id}/verify`).send({ preimage: "00".repeat(16) });
    expect(bad.body.valid).toBe(false);
  });

  it("rejects invalid create bodies", async () => {
    const noRider = await request(app).post("/deliveries").send({ ...valid, rider: "" });
    expect(noRider.status).toBe(400);

    const zeroRider = await request(app)
      .post("/deliveries")
      .send({ ...valid, split: { rider: "0", merchant: "1", platform: "0" } });
    expect(zeroRider.status).toBe(400);

    const badTimeout = await request(app).post("/deliveries").send({ ...valid, timeoutLedger: 0 });
    expect(badTimeout.status).toBe(400);
  });

  it("mirrors status transitions", async () => {
    const created = (await request(app).post("/deliveries").send(valid)).body;
    const id = created.delivery.id;

    const funded = await request(app).patch(`/deliveries/${id}/status`).send({ status: "funded" });
    expect(funded.body.delivery.status).toBe("funded");
    expect(funded.body.delivery.fundedAt).toBeTruthy();

    const bad = await request(app).patch(`/deliveries/${id}/status`).send({ status: "bogus" });
    expect(bad.status).toBe(400);

    const got = await request(app).get(`/deliveries/${id}`);
    expect(got.body.delivery.status).toBe("funded");
  });
});
