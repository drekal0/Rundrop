import { schedule, log } from "./jobs";
import {
  Controller,
  Get,
  Patch,
  Req,
  Param,
  NotFoundException,
} from "@nestjs/common";
import type { Delivery, Prisma } from "@prisma/client";
import type { Request } from "express";
import { db, identity } from "./auth";
import { sendMessage } from "./channels";

const messages = {
  reported: "A delivery issue was reported. Review the delivery details.",
  reviewed: "An administrator responded to the delivery report.",
  ASSIGNED: "Delivery assigned to a rider.",
  PICKED_UP: "The rider picked up the parcel.",
  IN_TRANSIT: "The parcel is on its way.",
  DELIVERED: "Delivery confirmed with the receiver code.",
  funded: "Testnet escrow funding confirmed.",
  released: "Testnet escrow released to the payout recipients.",
  refunded: "Testnet escrow refunded to the funder.",
  disputed: "Escrow disputed. Administrator review required.",
};
type Event = keyof typeof messages;
export async function notify(
  tx: Prisma.TransactionClient,
  row: Pick<Delivery, "id" | "ownerId" | "riderId" | "codeChannel">,
  event: Event,
) {
  const accounts = [row.ownerId, row.riderId];
  if (["disputed", "refunded", "released", "reported"].includes(event)) {
    const admins = await tx.account.findMany({
      where: { role: "ADMIN" },
      select: { id: true },
    });
    accounts.push(...admins.map((a) => a.id));
  }
  await tx.notification.createMany({
    data: accounts.map((accountId) => ({
      accountId,
      deliveryId: row.id,
      event,
    })),
    skipDuplicates: true,
  });
  if (
    row.codeChannel !== "manual" &&
    ["PICKED_UP", "IN_TRANSIT", "DELIVERED"].includes(event)
  ) {
    await tx.receiverUpdate.createMany({
      data: [{ deliveryId: row.id, event }],
      skipDuplicates: true,
    });
  }
}
export async function inbox(accountId: string) {
  const [rows, unread] = await db.$transaction([
    db.notification.findMany({
      where: { accountId },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: 30,
      select: {
        id: true,
        deliveryId: true,
        event: true,
        readAt: true,
        createdAt: true,
      },
    }),
    db.notification.count({ where: { accountId, readAt: null } }),
  ]);
  return {
    unread,
    items: rows.map((row) => ({
      ...row,
      message: messages[row.event as Event],
    })),
  };
}
@Controller("notifications")
export class NotificationController {
  @Get() async list(@Req() req: Request) {
    return inbox((await identity(req)).id);
  }
  @Patch(":id/read") async read(@Req() req: Request, @Param("id") id: string) {
    const { id: accountId } = await identity(req);
    const where = { accountId, ...(id === "all" ? {} : { id }) };
    const result = await db.notification.updateMany({
      where: { ...where, readAt: null },
      data: { readAt: new Date() },
    });
    if (
      id !== "all" &&
      !result.count &&
      !(await db.notification.findFirst({ where }))
    )
      throw new NotFoundException();
    return inbox(accountId);
  }
}
// Status messages only. Claim with a lease so an interrupted worker can recover.
export async function flushUpdates(deliveryId?: string) {
  let errors = 0;
  const jobs = await db.receiverUpdate.findMany({
    where: { deliveryId, state: "queued", due: { lte: new Date() } },
    orderBy: { due: "asc" },
    take: 10,
  });
  for (const job of jobs) {
    // A crash during the last provider call leaves delivery ambiguous.
    if (job.attempts >= 4) {
      await db.receiverUpdate.updateMany({
        where: {
          id: job.id,
          state: "queued",
          attempts: job.attempts,
          due: { lte: new Date() },
        },
        data: { state: "failed" },
      });
      errors++;
      log("notification_unconfirmed", { attempts: job.attempts });
      continue;
    }
    const attempts = job.attempts + 1;
    const claim = await db.receiverUpdate.updateMany({
      where: {
        id: job.id,
        state: "queued",
        attempts: job.attempts,
        due: { lte: new Date() },
      },
      data: { attempts, due: new Date(Date.now() + 60000) },
    });
    if (!claim.count) continue;
    const where = { id: job.id, attempts };
    try {
      const current = await db.delivery.findUnique({
        where: { id: job.deliveryId },
        select: { receiverContact: true, stage: true },
      });
      if (!current || current.stage !== job.event) {
        await db.receiverUpdate.updateMany({
          where,
          data: { state: "superseded" },
        });
        continue;
      }
      await sendMessage(
        current.receiverContact!,
        "Rundrop " +
          job.deliveryId.slice(0, 10) +
          ". " +
          messages[job.event as Event],
        job.id,
      );
      await db.receiverUpdate.updateMany({
        where,
        data: { state: "accepted" },
      });
    } catch {
      errors++;
      log(attempts >= 4 ? "notification_failed" : "notification_retry", {
        attempts,
      });
      await db.receiverUpdate.updateMany({
        where,
        data: {
          state: attempts >= 4 ? "failed" : "queued",
          due: new Date(Date.now() + 30000 * 2 ** job.attempts),
        },
      });
    }
  }
  return { errors };
}
export function startUpdates() {
  schedule("notifications", 5, () => flushUpdates());
}
