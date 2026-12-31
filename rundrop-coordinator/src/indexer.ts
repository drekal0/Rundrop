import { Address, TransactionBuilder } from "@stellar/stellar-sdk";
import { network } from "./stellar";
import { db } from "./auth";
import { server } from "./stellar";
import { sync } from "./escrow";
import { schedule, log } from "./jobs";
import type { Worker } from "@prisma/client";

// Store only public event metadata. Checkpoint after insertion so a crash
// replays the page via the unique (contract, eventId) key.
export async function indexPage(
  contract: string,
  worker: Worker,
  client = server,
) {
  const initial = process.env.STELLAR_START_LEDGER;
  const start = worker.cursor
    ? { cursor: worker.cursor }
    : {
        startLedger:
          initial === undefined
            ? (await client.getHealth()).oldestLedger
            : Number(initial),
      };
  if (
    "startLedger" in start &&
    (!Number.isSafeInteger(start.startLedger) || (start.startLedger ?? 0) <= 0)
  )
    throw Error("Invalid starting ledger");

  const page = await client.getEvents({
    ...start,
    limit: 100,
    filters: [{ type: "contract", contractIds: [contract] }],
  });
  if (!page.cursor || page.latestLedger < (worker.latestLedger ?? 0))
    throw Error("Invalid checkpoint");
  const data = page.events.flatMap((e) => {
    if (
      e.type !== "contract" ||
      e.contractId?.contractId() !== contract ||
      e.inSuccessfulContractCall === false
    )
      return [];
    const [topic, second, third] = e.topic;
    if (topic?.type !== "scvSymbol") return [];
    const prefix = topic.sym.toString();
    if (prefix !== "rundrop" && prefix !== "escrow") return [];
    const legacy = prefix === "escrow";
    const id = legacy ? second : third,
      name = legacy ? e.value : second;
    if (
      id?.type !== "scvBytes" ||
      id.bytes.value.length !== 32 ||
      name?.type !== "scvSymbol"
    )
      throw Error("Invalid escrow event");
    const action = name.sym.toString();
    const allowed = legacy
      ? ["create", "fund", "confirm", "cancel", "timeout", "resolve"]
      : ["created", "funded", "released", "refunded", "disputed"];
    if (!allowed.includes(action)) throw Error("Unknown action");
    return [
      {
        contract,
        eventId: e.id,
        ledger: e.ledger,
        hash: e.txHash,
        action,
        deliveryId: Buffer.from(id.bytes.value).toString("hex"),
      },
    ];
  });
  if (data.length) {
    const known = new Set(
      (
        await db.delivery.findMany({
          where: {
            escrowContract: contract,
            id: { in: data.map((e) => e.deliveryId) },
          },
          select: { id: true },
        })
      ).map((row) => row.id),
    );
    const local = data.filter((e) => known.has(e.deliveryId));
    if (local.length)
      await db.chainEvent.createMany({ data: local, skipDuplicates: true });
  }
  return { cursor: page.cursor, latestLedger: page.latestLedger };
}
export async function applyEvents(contract: string, refresh = sync) {
  const rows = await db.chainEvent.findMany({
    where: { contract, state: "pending", due: { lte: new Date() } },
    orderBy: [{ due: "asc" }, { ledger: "asc" }, { eventId: "asc" }],
    take: 12,
  });
  let errors = 0;
  for (const e of rows) {
    const where = {
      contract,
      eventId: e.eventId,
      state: "pending",
      attempts: e.attempts,
    };
    try {
      const d = await db.delivery.findFirst({
        where: { id: e.deliveryId, escrowContract: contract },
      });
      if (d) {
        // Recover a wallet broadcast even if the browser never called track.
        await db.escrowTransaction.updateMany({
          where: {
            hash: e.hash,
            deliveryId: d.id,
            state: { in: ["prepared", "unverified"] },
          },
          data: { state: "confirmed" },
        });
        let confirmed = e.action === "confirm";
        if (e.action === "released" && d.stage === "IN_TRANSIT") {
          // A dispute resolution can also emit released. Inspect the actual
          // invocation before recording proof of delivery.
          const receipt = await server.getTransaction(e.hash);
          if (receipt.status !== "SUCCESS") throw Error("Receipt unavailable");
          const tx = TransactionBuilder.fromXDR(
            receipt.envelopeXdr.toXDR("base64"),
            network,
          );
          const op = tx.operations[0];
          if (
            op?.type === "invokeHostFunction" &&
            op.func.type === "hostFunctionTypeInvokeContract"
          ) {
            const f = op.func.invokeContract;
            confirmed =
              Address.fromScAddress(f.contractAddress).toString() ===
                contract &&
              f.functionName.toString() === "confirm_delivery" &&
              f.args[0]?.type === "scvBytes" &&
              Buffer.from(f.args[0].bytes.value).toString("hex") === d.id;
          }
        }
        const current = await refresh(d, confirmed);
        if ((current.checkedLedger ?? 0) < e.ledger)
          throw Error("Ledger behind");
      }
      await db.chainEvent.updateMany({
        where,
        data: { state: d ? "applied" : "unmatched" },
      });
    } catch {
      errors++;
      const attempts = e.attempts + 1;
      await db.chainEvent.updateMany({
        where,
        data: {
          attempts,
          state: attempts >= 8 ? "failed" : "pending",
          due: new Date(Date.now() + 5000 * 2 ** e.attempts),
        },
      });
      log("event_deferred", { attempts, ledger: e.ledger });
    }
  }
  return { errors };
}
function indexName(contract: string) {
  const first = process.env.STELLAR_START_LEDGER;
  return "index:" + contract + (first ? ":" + first : "");
}
export function startIndexer(contract: string) {
  schedule(indexName(contract), 5, (w) => indexPage(contract, w));
  schedule("apply:" + contract, 5, () => applyEvents(contract));
}

// Stellar event cursors start with a decimal transaction paging token (TOID).
// Conservatively count only fully scanned ledgers. Unknown formats stay unknown.
export function scanned(cursor: string) {
  const token = /^(\d{1,20})-\d+$/.exec(cursor)?.[1];
  if (!token) return null;
  const ledger = Number(BigInt(token) >> 32n);
  return ledger > 0 ? ledger - 1 : null;
}
export async function indexHealth(contract?: string) {
  const unavailable = {
    latestLedger: null,
    lastIndexedLedger: null,
    lag: null,
  };
  if (!contract) return { status: "disabled", ...unavailable };
  try {
    const [w, oldest, failed] = await Promise.all([
      db.worker.findUnique({ where: { name: indexName(contract) } }),
      db.chainEvent.aggregate({
        where: { contract, state: { in: ["pending", "failed"] } },
        _min: { ledger: true },
      }),
      db.chainEvent.count({ where: { contract, state: "failed" } }),
    ]);
    if (!w || !w.latestLedger) return { status: "starting", ...unavailable };
    const checkpoint = scanned(w.cursor);
    const indexed =
      checkpoint === null
        ? null
        : Math.min(
            w.latestLedger,
            checkpoint,
            (oldest._min.ledger ?? Infinity) - 1,
          );
    const stale =
      !w.lastSuccess || Date.now() - w.lastSuccess.getTime() > 60000;
    const lag = indexed === null || stale ? null : w.latestLedger - indexed;
    return {
      status:
        stale || failed || w.failures || lag === null
          ? "degraded"
          : lag > 2
            ? "catching_up"
            : "healthy",
      latestLedger: w.latestLedger,
      lastIndexedLedger: indexed,
      lag,
    };
  } catch {
    return { status: "unavailable", ...unavailable };
  }
}
