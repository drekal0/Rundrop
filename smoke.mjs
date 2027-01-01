import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
const require = createRequire(
  new URL("./rundrop-coordinator/package.json", import.meta.url),
);
require("dotenv").config({
  path: fileURLToPath(new URL("./rundrop-coordinator/.env", import.meta.url)),
  quiet: true,
});
const db = new (require("@prisma/client").PrismaClient)();
const base = "http://127.0.0.1:" + (process.env.SMOKE_PORT || 8787);
const suffix = randomBytes(10).toString("hex");
const password = randomBytes(24).toString("hex");
const addresses = ["owner", "other", "rider", "second", "admin"].map(
  (name) => name + suffix + "@example.invalid",
);
async function call(path, status, token, body, method = body ? "POST" : "GET") {
  const res = await fetch(base + path, {
    method,
    headers: {
      "content-type": "application/json",
      ...(token ? { Authorization: "Bearer " + token } : {}),
    },
    body: JSON.stringify(body),
  });
  assert.equal(res.status, status, path);
  return res.status === 204 || status >= 400 ? null : res.json();
}
try {
  assert.equal((await call("/healthz", 200)).receiverMode, "manual");
  await call("/dashboard", 401);
  assert((await call("/readyz", 200)).ready);
  const malformed = await fetch(base + "/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "never-echo-this",
  });
  assert.equal(malformed.status, 400);
  assert(!(await malformed.text()).includes("never-echo-this"));
  assert(malformed.headers.get("x-request-id"));
  assert.equal(malformed.headers.get("x-content-type-options"), "nosniff");
  await call("/deliveries", 401);
  await call("/auth/register", 400, null, {
    email: addresses[0],
    password,
    role: "ADMIN",
  });
  const tokens = [];
  const wallets = ["G" + "A".repeat(55), "G" + "B".repeat(55)];
  for (const [i, email] of addresses.entries()) {
    const actor = await call("/auth/register", 201, null, { email, password });
    assert.equal(actor.role, "USER");
    assert(!actor.passwordHash);
    if (i >= 2)
      await db.account.update({
        where: { id: actor.id },
        data:
          i === 4
            ? { role: "ADMIN" }
            : { role: "RIDER", wallet: wallets[i - 2] },
      });
    tokens.push(
      (await call("/auth/login", 200, null, { email, password })).token,
    );
  }
  let [owner, other, rider, second, admin] = tokens;
  await call("/auth/login", 401, null, {
    email: addresses[0],
    password: password + "x",
  });
  const { Keypair } = require("@stellar/stellar-sdk");
  const key = Keypair.random();
  const candidate = await call("/auth/me", 200, other);
  await call(
    "/profile",
    200,
    other,
    { name: "Rider Applicant", phone: "+12025550123" },
    "PATCH",
  );
  const applicant = Keypair.random();
  const proofRequest = await call("/profile/challenge", 201, other, {
    wallet: applicant.publicKey(),
  });
  await call("/profile/wallet", 201, other, {
    signature: Buffer.from(
      applicant.signMessage(proofRequest.challenge),
    ).toString("base64"),
  });
  await call("/rider-application", 201, other, {});
  const picker = async () => (await call("/dashboard", 200, owner)).riders;
  assert(!(await picker()).some((x) => x.id === candidate.id));
  const review = "/admin/accounts/" + candidate.id;
  const decision = { action: "approve", reason: "Test onboarding" };
  await call(review, 403, owner, decision);
  await call(review, 201, admin, decision);
  await call("/auth/me", 401, other);
  const newSession = await call("/auth/login", 200, null, {
    email: addresses[1],
    password,
  });
  assert.equal((await call("/auth/me", 200, newSession.token)).role, "RIDER");
  const listed = (await picker()).find((x) => x.id === candidate.id);
  assert.deepEqual(listed, {
    id: candidate.id,
    name: "Rider Applicant",
    wallet: applicant.publicKey(),
  });
  for (const who of [rider, admin])
    assert.deepEqual((await call("/dashboard", 200, who)).riders, []);
  const first = await call("/dashboard?riderLimit=1", 200, owner);
  const next = await call("/dashboard?riderPage=2&riderLimit=1", 200, owner);
  assert(
    first.hasMoreRiders &&
      first.riders.length === 1 &&
      first.riders[0].id !== next.riders[0].id,
  );
  await call("/dashboard?riderPage=0", 400, owner);
  await db.account.update({
    where: { id: candidate.id },
    data: { suspendedAt: new Date() },
  });
  assert(!(await picker()).some((x) => x.id === candidate.id));
  await db.account.update({
    where: { id: candidate.id },
    data: { suspendedAt: null },
  });
  await db.adminLog.deleteMany({ where: { target: candidate.id } });
  await db.account.update({
    where: { id: candidate.id },
    data: { role: "USER", wallet: null, name: null, phone: null },
  });
  other = newSession.token;
  const profile = { name: "Test Owner", phone: "+2348000000011" };
  await call("/profile", 400, owner, { role: "ADMIN" }, "PATCH");
  await call("/profile", 400, owner, { phone: "abc" }, "PATCH");
  await call("/profile", 200, owner, profile, "PATCH");
  assert.equal((await call("/auth/me", 200, owner)).name, profile.name);
  assert.equal((await call("/auth/me", 200, other)).phone, null);
  const { challenge } = await call("/profile/challenge", 201, owner, {
    wallet: key.publicKey(),
  });
  const proof = (kp) => ({
    signature: Buffer.from(kp.signMessage(challenge)).toString("base64"),
  });
  await call("/profile/wallet", 403, owner, proof(Keypair.random()));
  await call("/profile/wallet", 201, owner, proof(key));
  await call("/profile/wallet", 403, owner, proof(key));
  assert.equal((await call("/auth/me", 200, owner)).wallet, key.publicKey());
  const matches = await call("/riders?q=" + wallets[0], 200, owner);
  assert.equal(matches.riders.length, 1);
  assert(!("email" in matches.riders[0]));
  await call("/riders?q=sa", 403, rider);
  const payload = {
    pickup: "Pickup fixture",
    dropoff: "Destination fixture",
    package: "Parcel",
    funder: key.publicKey(),
    rider: wallets[0],
    merchant: "m",
    platform: "p",
    token: "test",
    receiverType: "other",
    receiverName: "Sam",
    receiverChannel: "email",
    receiverContact: "private@example.invalid",
    deadlineHours: 12,
    split: { rider: "10", merchant: "80" },
  };
  await call("/deliveries", 403, rider, payload);
  await call("/deliveries", 403, admin, payload);
  const { delivery, code } = await call("/deliveries", 201, owner, payload);
  assert.match(code.preimageHex, /^[a-f0-9]{32}$/);
  assert.equal(
    await db.pendingCode.count({ where: { deliveryId: delivery.id } }),
    0,
  );
  await call("/deliveries?role=operator", 400, owner);
  await call("/deliveries?role=platform", 200, owner);
  const path = "/deliveries/" + delivery.id;
  const filtered = "/deliveries?role=funder&address=" + key.publicKey();
  assert.equal((await call(filtered, 200, owner)).deliveries.length, 1);
  assert.equal((await call(filtered, 200, other)).deliveries.length, 0);
  assert.equal(
    (
      await call(
        "/deliveries?role=rider&address=" + key.publicKey(),
        200,
        owner,
      )
    ).deliveries.length,
    0,
  );
  await call("/deliveries?address=invalid", 400, owner);
  await call("/deliveries?role=random", 400, owner);
  await call("/dashboard?page=0", 400, owner);
  await call("/deliveries?limit=101", 400, owner);
  assert.equal(
    (await call("/deliveries?page=2&limit=1", 200, owner)).deliveries.length,
    0,
  );
  assert.equal((await call("/dashboard?page=2&limit=1", 200, owner)).total, 1);
  await call("/admin/monitoring", 403, owner);
  assert.ok(Array.isArray((await call("/admin/monitoring", 200, admin)).jobs));
  assert.equal((await call("/admin?limit=1", 200, admin)).accounts.length, 1);
  await call("/escrow/" + delivery.id + "/sync", 503, owner, {});
  await call("/escrow/" + delivery.id + "/prepare", 404, other, {
    action: "fund",
  });
  for (const token of [other, second]) {
    await call(path, 404, token);
    assert.equal((await call("/deliveries", 200, token)).deliveries.length, 0);
    assert.equal((await call("/dashboard", 200, token)).recent.length, 0);
  }
  await call(path + "/verify", 404, second, { preimage: code.preimageHex });
  await call(path + "/verify", 403, owner, { preimage: code.preimageHex });
  assert(
    (await call(path + "/verify", 200, rider, { preimage: code.preimageHex }))
      .valid,
  );
  await call(path + "/status", 404, admin, { status: "released" }, "PATCH");
  const progress = (stage, status, who = rider, preimage = "") =>
    call(path + "/progress", status, who, { stage, preimage }, "PATCH");
  await progress("PICKED_UP", 403, owner);
  await progress("PICKED_UP", 403, admin);
  await progress("PICKED_UP", 404, second);
  await progress("IN_TRANSIT", 409);
  await progress("PICKED_UP", 200);
  await progress("PICKED_UP", 409);
  await progress("IN_TRANSIT", 200);
  await progress("DELIVERED", 400, rider, "incorrect");
  await progress("DELIVERED", 200, rider, code.qrPayload);
  await progress("DELIVERED", 409, rider, code.preimageHex);
  const feed = await call("/notifications", 200, owner);
  assert.equal(feed.unread, 4);
  assert.equal((await call("/notifications", 200, other)).unread, 0);
  assert.equal((await call("/notifications", 200, rider)).unread, 4);
  assert(!JSON.stringify(feed).includes(code.preimageHex));
  const mark = "/notifications/" + feed.items[0].id + "/read";
  await call(mark, 404, rider, {}, "PATCH");
  assert.equal((await call(mark, 200, owner, {}, "PATCH")).unread, 3);
  assert.equal((await call(mark, 200, owner, {}, "PATCH")).unread, 3);
  assert.equal(
    (await call("/notifications/all/read", 200, owner, {}, "PATCH")).unread,
    0,
  );
  assert.equal((await call("/notifications", 200, rider)).unread, 4);
  const tracked = (await call(path, 200, owner)).delivery;
  assert.equal(tracked.stage, "DELIVERED");
  assert.equal(tracked.status, "created");
  assert.equal(tracked.dropoff, payload.dropoff);
  assert(tracked.pickedUpAt && tracked.departedAt && tracked.deliveredAt);
  for (const [token, title] of [
    [owner, "Delivery tracking"],
    [rider, "Rider overview"],
    [admin, "Settlement overview"],
  ]) {
    const record = await call(path, 200, token);
    assert.equal(record.delivery.id, delivery.id);
    assert(!record.delivery.receiverContact);
    if (process.env.WEB_SMOKE !== "1") continue;
    const page = await (
      await fetch("http://127.0.0.1:3000/?view=Admin", {
        headers: { cookie: "rd_session=" + token },
      })
    ).text();
    assert(
      page.includes(title) && page.includes(delivery.id.slice(0, 10)),
      title,
    );
    for (const secret of [
      token,
      code.preimageHex,
      code.preimageB64url,
      payload.receiverContact,
    ])
      assert(!page.includes(secret));
  }
  await call("/auth/logout", 204, owner, {});
  await call("/dashboard", 401, owner);
  await db.session.updateMany({
    where: { account: { email: addresses[1] } },
    data: { expiresAt: new Date(0) },
  });
  await call("/auth/me", 401, other);
  if (process.env.WEB_SMOKE === "1") {
    const url = "http://localhost:3000/";
    const webEmail = "web" + suffix + "@example.invalid";
    addresses.push(webEmail);
    async function action(cookie = "", mode = "") {
      const headers = { cookie, origin: "http://localhost:3000" };
      const html = await (await fetch(url, { headers })).text();
      const form = new FormData();
      form.set(html.match(/name="(\$ACTION_ID_[^"]+)"/)[1], "");
      if (!cookie) {
        form.set("email", webEmail);
        form.set("password", password);
        form.set("mode", mode);
      } else assert(html.includes("Delivery tracking"));
      const res = await fetch(url, {
        method: "POST",
        headers,
        body: form,
        redirect: "manual",
      });
      assert.equal(res.status, 303);
      assert.equal(res.headers.get("location"), "/");
      const set = res.headers.get("set-cookie");
      if (!cookie) assert.match(set, /HttpOnly/i);
      return set.split(";")[0];
    }
    const first = await action("", "register");
    await action(first);
    await call("/auth/me", 401, first.split("=")[1]);
    await action(await action());
  }
  console.log(
    "Profiles, wallet proof, delivery lifecycle, role isolation and session tests passed",
  );
} finally {
  await db.delivery.deleteMany({
    where: { owner: { email: { in: addresses } } },
  });
  await db.account.deleteMany({ where: { email: { in: addresses } } });
  await db.$disconnect();
}
