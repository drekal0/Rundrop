require("dotenv/config");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { AuthController, identity, db } = require("./dist/auth");
const { digest } = require("./dist/security");
const { pagination } = require("./dist/http");
const { spec } = require("./dist/openapi");
const test = new AuthController();
const email = randomUUID() + "@example.invalid",
  password = randomUUID();
let code;
Object.assign(process.env, {
  NOTIFICATION_MODE: "provider",
  REQUIRE_VERIFICATION: "true",
  RESEND_API_KEY: "fake",
  RESEND_FROM: "security@example.invalid",
});
global.fetch = async (url, o) => {
  assert.equal(url, "https://api.resend.com/emails");
  const m = JSON.parse(o.body);
  assert.deepEqual(m.to, [email]);
  code = m.text.split("\n\n")[1];
  return Response.json({ id: "mock" });
};
async function run() {
  assert.ok(spec.paths["/admin/monitoring"].get);
  assert.ok(spec.paths["/escrow/{id}/track"].post);
  assert.throws(() => pagination({ page: "-1" }));
  assert.throws(() => pagination({ limit: "101" }));
  assert.deepEqual(pagination({ page: "3", limit: "5" }), {
    skip: 10,
    take: 5,
  });
  const result = await test.register({ email, password });
  assert(result.requiresVerification);
  assert(!JSON.stringify(result).includes(code));
  const verify = { email, password, purpose: "verify", code };
  const stored = await db.emailToken.findUniqueOrThrow({
    where: { digest: digest(code) },
  });
  assert(!JSON.stringify(stored).includes(code));
  await assert.rejects(test.login({ email, password }), /verification/);
  await assert.rejects(test.confirm({ ...verify, purpose: "reset" }));
  await assert.rejects(test.confirm({ ...verify, password: randomUUID() }));
  await test.confirm(verify);
  await assert.rejects(test.confirm(verify));
  const { token } = await test.login({ email, password });
  const req = { headers: { authorization: "Bearer " + token } };
  assert((await identity(req)).verifiedAt);
  const request = { email, purpose: "reset" };
  assert.deepEqual(
    await test.requestCode({
      ...request,
      email: randomUUID() + "@example.invalid",
    }),
    { accepted: true },
  );
  await test.requestCode(request);
  const expired = code;
  await db.emailToken.update({
    where: { digest: digest(code) },
    data: { expiresAt: new Date(0) },
  });
  await assert.rejects(test.confirm({ ...request, code: expired, password }));
  await test.requestCode(request);
  const stale = code;
  await test.requestCode(request);
  await assert.rejects(test.requestCode(request), (e) => e.getStatus() === 429);
  await assert.rejects(test.confirm({ ...request, code: stale, password }));
  const change = { ...request, code, password: randomUUID() };
  const results = await Promise.allSettled([
    test.confirm(change),
    test.confirm(change),
  ]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  await assert.rejects(identity(req));
  await assert.rejects(test.login({ email, password }));
  assert((await test.login(change)).token);
  console.log(
    "Verification, password reset, expiry, replacement, concurrency, revocation, throttling and pagination passed",
  );
}
run()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(async () => {
    await db.account.deleteMany({ where: { email } });
    await db.$disconnect();
  });
