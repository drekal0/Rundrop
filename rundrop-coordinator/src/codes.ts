import { createHmac } from "node:crypto";
import { db } from "./auth";
import { config, readLedger } from "./stellar";
import { dispatch } from "./channels";
import { verifyPreimage } from "./crypto";
import { log } from "./jobs";

export function codeKey() {
  const key = process.env.RECEIVER_CODE_KEY || "";
  if (!/^[0-9a-f]{64}$/i.test(key))
    throw Error("Set RECEIVER_CODE_KEY to 32 random bytes in hex");
  return Buffer.from(key, "hex");
}
export function derive(id: string, contact: string, salt: string) {
  return createHmac("sha256", codeKey())
    .update(JSON.stringify(["rundrop-code-v1", id, contact, salt]))
    .digest()
    .subarray(0, 16);
}
export async function flushCodes(c = config, read = readLedger) {
  let errors = 0;
  if (!c) return { errors };
  const funded = {
    escrowContract: c.contract,
    status: "funded" as const,
    registered: true,
    checkedLedger: { not: null },
    fundedAt: { not: null },
    codeState: "pending",
  };
  const jobs = await db.pendingCode.findMany({
    where: {
      due: { lte: new Date() },
      delivery: {
        OR: [funded, { status: { in: ["released", "refunded", "disputed"] } }],
      },
    },
    orderBy: { due: "asc" },
    take: 10,
    include: { delivery: true },
  });
  for (const job of jobs) {
    const { delivery: d, deliveryId, salt } = job;
    const attempts = job.attempts + 1;
    const claim = await db.pendingCode.updateMany({
      where: { deliveryId, attempts: job.attempts, due: { lte: new Date() } },
      data: { attempts, due: new Date(Date.now() + 60000) },
    });
    if (!claim.count) continue;
    const where = { deliveryId, attempts };
    async function finish(codeState: string) {
      await db.$transaction(async (tx) => {
        if ((await tx.pendingCode.deleteMany({ where })).count)
          await tx.delivery.update({
            where: { id: deliveryId },
            data: { codeState },
          });
      });
    }
    try {
      if (d.status !== "funded") {
        await finish("cancelled");
        continue;
      }
      if (attempts > 4) {
        await finish("failed");
        errors++;
        continue;
      }
      const snapshot = await read(d, c);
      if (
        !snapshot.registered ||
        snapshot.status !== "funded" ||
        BigInt(snapshot.checkedLedger) > d.timeoutLedger
      ) {
        await finish("cancelled");
        continue;
      }
      const code = derive(deliveryId, d.receiverContact!, salt);
      if (!verifyPreimage(code, d.codeHash)) throw Error();
      const route = dispatch(
        deliveryId,
        d.receiverContact!,
        code.toString("hex"),
      );
      if (!route.send || route.channel !== d.codeChannel) throw Error();
      if (
        !(await db.delivery.count({
          where: {
            ...funded,
            id: deliveryId,
            pendingCode: { attempts, due: { gt: new Date() } },
          },
        }))
      )
        continue;
      await route.send();
      await finish("accepted");
    } catch {
      errors++;
      log("receiver_code_error", { attempts });
      if (attempts >= 4) await finish("failed");
      else
        await db.pendingCode.updateMany({
          where,
          data: { due: new Date(Date.now() + 30000 * 2 ** job.attempts) },
        });
    }
  }
  return { errors };
}
