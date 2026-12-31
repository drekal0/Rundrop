import { db } from "./auth";

// Dedicated test login. Never promote, reset or reactivate an existing account.
export async function provisionStagingAdmin() {
  const email = process.env.STAGING_ADMIN_EMAIL,
    passwordHash = process.env.STAGING_ADMIN_PASSWORD_HASH;
  if (!email && !passwordHash) return;
  if (
    process.env.RUNDROP_STAGE !== "testnet" ||
    process.env.NODE_ENV !== "staging" ||
    !email ||
    !/^sam-[a-f0-9]{24}@example\.invalid$/.test(email) ||
    !passwordHash ||
    !/^[a-f0-9]{32}\.[a-f0-9]{128}$/.test(passwordHash)
  )
    throw Error("Invalid staging admin configuration");
  await db.account.createMany({
    data: [{ email, passwordHash, name: "Sam (staging)", role: "ADMIN" }],
    skipDuplicates: true,
  });
  const account = await db.account.findUnique({
    where: { email },
    select: { role: true },
  });
  if (account?.role !== "ADMIN") throw Error("Staging identity unavailable");
}
