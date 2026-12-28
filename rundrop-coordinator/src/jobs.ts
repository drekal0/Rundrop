import { db } from "./auth";
import type { Worker } from "@prisma/client";

type Task = (
  worker: Worker,
) => Promise<void | {
  cursor?: string;
  latestLedger?: number;
  errors?: number;
}>;
export function log(event: string, fields: Record<string, string | number>) {
  console.log(
    JSON.stringify({ time: new Date().toISOString(), event, ...fields }),
  );
}
export async function runJob(name: string, task: Task) {
  const start = Date.now();
  await db.worker.upsert({ where: { name }, create: { name }, update: {} });
  const lease = new Date(Date.now() + 180000);
  const claim = await db.worker.updateMany({
    where: { name, lease: { lte: new Date() } },
    data: { lease, runs: { increment: 1 } },
  });
  if (!claim.count) return;
  const worker = await db.worker.findUniqueOrThrow({ where: { name } });
  let result: Awaited<ReturnType<Task>>;
  try {
    result = await task(worker);
  } catch {
    result = { errors: 1 };
  }
  const errors = result?.errors ?? 0;
  const saved = await db.worker.updateMany({
    where: { name, lease },
    data: {
      cursor: result?.cursor,
      latestLedger: result?.latestLedger,
      lease: new Date(0),
      failures: errors ? { increment: 1 } : 0,
      lastSuccess: errors ? undefined : new Date(),
    },
  });
  log(saved.count ? (errors ? "job_failed" : "job_completed") : "lease_lost", {
    name,
    errors,
    ms: Date.now() - start,
  });
}
export function schedule(name: string, seconds: number, task: Task) {
  async function tick() {
    try {
      await runJob(name, task);
    } catch {
      log("worker_storage_error", { name });
    } finally {
      setTimeout(tick, seconds * 1000).unref();
    }
  }
  void tick();
}
export async function metrics() {
  const [jobs, notifications, events, transactions] = await Promise.all([
    db.worker.findMany({
      select: {
        name: true,
        lastSuccess: true,
        failures: true,
        runs: true,
        latestLedger: true,
        lease: true,
      },
    }),
    db.receiverUpdate.groupBy({ by: ["state"], _count: true }),
    db.chainEvent.groupBy({ by: ["state"], _count: true }),
    db.escrowTransaction.groupBy({ by: ["state"], _count: true }),
  ]);
  return {
    jobs: jobs.map((j) => ({
      ...j,
      stale:
        !j.lastSuccess ||
        Date.now() - j.lastSuccess.getTime() >
          (j.name === "cleanup" ? 7500000 : 240000),
    })),
    notifications,
    events,
    transactions,
  };
}
