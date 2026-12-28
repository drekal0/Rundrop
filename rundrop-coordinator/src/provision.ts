import "dotenv/config";
import { db, credentials, hash } from "./auth";
async function main() {
  const [role, input, wallet] = process.argv.slice(2);
  if (
    (role !== "ADMIN" && role !== "RIDER") ||
    (role === "RIDER" && !/^G[A-Z2-7]{55}$/.test(wallet ?? "")) ||
    (role === "ADMIN" && wallet)
  )
    throw Error(
      "Usage: provision ADMIN email | provision RIDER email G... (set ACCOUNT_PASSWORD)",
    );
  const { email, password } = credentials({
    email: input,
    password: process.env.ACCOUNT_PASSWORD,
  });
  await db.account.create({
    data: { role, email, wallet, passwordHash: await hash(password) },
  });
}
main()
  .catch(() => {
    console.error(
      "Provisioning failed. Check role, email, password, wallet and uniqueness.",
    );
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
