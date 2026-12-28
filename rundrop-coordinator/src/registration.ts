import { Contract, Keypair, xdr } from "@stellar/stellar-sdk";
import { db } from "./auth";
import { enabled, prepare, terms, server, readLedger } from "./stellar";
import { log } from "./jobs";

function creator() {
  const c = enabled();
  const key = Keypair.fromSecret(process.env.STELLAR_CREATOR_SECRET || "");
  if ([c.admin, c.platform].includes(key.publicKey()))
    throw Error("Dedicated registration account required");
  return key;
}
export function creatorAddress() {
  try {
    return creator().publicKey();
  } catch {
    throw Error("Configure a dedicated STELLAR_CREATOR_SECRET for testnet");
  }
}

// Only accept a database ID. No caller-supplied operation or envelope is signed.
export async function register(id: string) {
  const c = enabled();
  const d = await db.delivery.findUniqueOrThrow({ where: { id } });
  if (
    d.escrowContract !== c.contract ||
    d.token !== c.token ||
    d.platform !== c.platform ||
    d.registered ||
    d.status !== "created"
  )
    return;
  const key = creator(),
    signer = key.publicKey();
  if ([d.funder, d.rider, d.merchant].includes(signer))
    throw Error("Invalid participant");
  const attempts = await db.escrowTransaction.findMany({
    where: { deliveryId: id, action: "create", signer },
  });
  if (
    attempts.length >= 4 ||
    attempts.some((a) => ["submitted", "confirmed"].includes(a.state))
  )
    return;
  const before = await readLedger(d, c);
  if (before.registered || BigInt(before.checkedLedger) >= d.timeoutLedger)
    return;
  const t = terms(d);
  const operation = new Contract(c.contract).call(
    "create_delivery",
    xdr.ScVal.scvBytes(Buffer.from(id, "hex")),
    t.funder,
    t.rider,
    t.merchant,
    t.platform,
    t.token,
    t.split,
    t.code_hash,
    t.timeout_ledger,
  );
  const tx = await prepare({ signer, operation });
  if (
    tx.source !== signer ||
    tx.operations.length !== 1 ||
    tx.operations[0].type !== "invokeHostFunction" ||
    tx.operations[0].auth?.length
  )
    throw Error("Unexpected registration authorization");
  const host = tx.operations[0].func;
  const expected = operation.body;
  if (
    expected.type !== "invokeHostFunction" ||
    host.toXDR("base64") !==
      expected.invokeHostFunctionOp.hostFunction.toXDR("base64")
  )
    throw Error("Unexpected registration invocation");
  const hash = Buffer.from(tx.hash()).toString("hex");
  // Persist the hash first. A lost RPC response is recovered by reconciliation.
  const claimed = await db.$transaction(async (store) => {
    await store.$queryRaw`SELECT id FROM "Delivery" WHERE id=${id} FOR UPDATE`;
    if (
      (await store.escrowTransaction.count({
        where: { deliveryId: id, action: "create", signer },
      })) !== attempts.length
    )
      return false;
    await store.escrowTransaction.create({
      data: {
        hash,
        signer,
        deliveryId: id,
        action: "create",
        actorId: d.ownerId,
        state: "submitted",
        expiresAt: new Date(1000 * Number(tx.timeBounds!.maxTime)),
      },
    });
    return true;
  });
  if (!claimed) return;
  tx.sign(key);
  const result = await server.sendTransaction(tx);
  if (["ERROR", "TRY_AGAIN_LATER"].includes(result.status)) {
    await db.escrowTransaction.updateMany({
      where: { hash, state: "submitted" },
      data: { state: "rejected" },
    });
    throw Error("Registration rejected");
  }
}
export async function requestRegistration(id: string) {
  try {
    await register(id);
  } catch {
    log("registration_deferred", { id });
  }
}
