// Dedicated disposable local PostgreSQL database only.
require("dotenv/config");
const assert = require("node:assert/strict");
const { Keypair } = require("@stellar/stellar-sdk");
const { db } = require("./dist/auth");
const key = Keypair.random(),
  wallet = key.publicKey(),
  email = wallet.toLowerCase() + "@example.invalid";
const url = "http://127.0.0.1:" + Number(process.env.SMOKE_PORT || 8787);
async function post(path, body, status = 201) {
  const r = await fetch(url + "/auth/wallet/" + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (status) assert.equal(r.status, status, path);
  return { status: r.status, ...(await r.json()) };
}
async function sign() {
  const { challenge } = await post("challenge", { wallet });
  return {
    challenge,
    signature: Buffer.from(key.signMessage(challenge)).toString("base64"),
  };
}
const account = async (token) => {
  const response = await fetch(url + "/auth/me", {
    headers: { Authorization: "Bearer " + token },
  });
  assert.equal(response.status, 200);
  return response.json();
};
async function run() {
  await post("challenge", { wallet: "bad" }, 400);
  const first = await sign();
  await post(
    "verify",
    {
      ...first,
      signature: Buffer.from(
        Keypair.random().signMessage(first.challenge),
      ).toString("base64"),
    },
    401,
  );
  const attempts = await Promise.all(
    [1, 2].map(() => post("verify", first, 0)),
  );
  assert.deepEqual(attempts.map((x) => x.status).sort(), [200, 401]);
  const proof = attempts.find((x) => x.status === 200);
  assert(proof.requiresRegistration && !proof.token);
  const body = {
    registrationToken: proof.registrationToken,
    name: "Test",
    email,
  };
  await post("complete-registration", { ...body, role: "ADMIN" }, 400);
  await db.account.create({ data: { email, passwordHash: "disabled" } });
  try {
    await post("complete-registration", body, 409);
    assert.equal(
      (await db.account.findUniqueOrThrow({ where: { email } })).wallet,
      null,
    );
  } finally {
    await db.account.deleteMany({ where: { email, wallet: null } });
  }
  const created = await post("complete-registration", body);
  assert.equal((await account(created.token)).role, "USER");
  await post("complete-registration", body, 401);
  const login = await post("verify", await sign(), 200);
  assert.equal((await account(login.token)).wallet, wallet);
  const stale = await sign();
  await db.walletProof.updateMany({
    where: { wallet },
    data: { expiresAt: new Date(0) },
  });
  await post("verify", stale, 401);
  for (const data of [
    { role: "RIDER" },
    { suspendedAt: new Date() },
    { role: "ADMIN", suspendedAt: null },
  ]) {
    await db.account.update({ where: { wallet }, data });
    const r = await post(
      "verify",
      await sign(),
      data.role === "RIDER" ? 200 : 403,
    );
    if (r.token) assert.equal((await account(r.token)).role, "RIDER");
  }
  console.log(
    "Wallet registration, sessions, replay race, expiry, admin and suspension checks passed",
  );
}
run()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(async () => {
    await db.walletProof.deleteMany({ where: { wallet } });
    await db.account.deleteMany({ where: { email, wallet } });
    await db.$disconnect();
  });
