import { metrics } from "./jobs";
import { pagination } from "./http";
import {
  Controller,
  Post,
  Get,
  Req,
  Param,
  Body,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from "@nestjs/common";
import type { Request } from "express";
import { db, identity, publicFields, type Actor } from "./auth";
import { notify } from "./notifications";

export function explanation(value: unknown) {
  if (
    typeof value !== "string" ||
    value.trim().length < 5 ||
    value.length > 600
  )
    throw new BadRequestException("Enter 5–600 characters.");
  if (/\b(?:[a-f\d]{32}|S[A-Z2-7]{55})\b|rundrop:/i.test(value))
    throw new BadRequestException("Remove secret keys and delivery codes.");
  return value.trim();
}
function requireAdmin(actor: Actor) {
  if (actor.role !== "ADMIN") throw new ForbiddenException();
}
export async function overview(actor: Actor, window = pagination()) {
  requireAdmin(actor);
  const [accounts, history, logs, revenue, users, transactions, events] =
    await db.$transaction([
      db.account.findMany({
        ...window,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        select: {
          ...publicFields,
          createdAt: true,
          _count: { select: { owned: true, assigned: true } },
        },
      }),
      db.escrowTransaction.findMany({
        where: { state: { not: "prepared" } },
        ...window,
        orderBy: [{ createdAt: "desc" }, { hash: "desc" }],
        select: {
          hash: true,
          deliveryId: true,
          action: true,
          state: true,
          createdAt: true,
          signer: true,
        },
      }),
      db.adminLog.findMany({
        ...window,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      }),
      db.$queryRaw<
        {
          contract: string;
          token: string;
          platform: string;
          month: string;
          count: number;
          fees: string;
          volume: string;
        }[]
      >`
     SELECT "escrowContract" AS contract, token, platform, COALESCE(to_char("settledAt",'YYYY-MM'),'Unknown') AS month,
       count(*)::int AS count, sum((split->>'platform')::numeric)::text AS fees,
       sum((split->>'platform')::numeric+(split->>'rider')::numeric+(split->>'merchant')::numeric)::text AS volume
     FROM "Delivery" WHERE status='released' AND "escrowContract" IS NOT NULL AND "checkedLedger" IS NOT NULL
     GROUP BY 1,2,3,4 ORDER BY 4 DESC,1,2,3 LIMIT ${window.take + 1} OFFSET ${window.skip}`,
      db.account.count(),
      db.escrowTransaction.count({ where: { state: { not: "prepared" } } }),
      db.adminLog.count(),
    ]);
  return {
    accounts,
    history,
    logs,
    revenue: revenue.slice(0, window.take),
    hasMore:
      Math.max(users, transactions, events) > window.skip + window.take ||
      revenue.length > window.take,
  };
}

@Controller()
export class AdminController {
  @Get("admin/monitoring")
  async monitoring(@Req() req: Request) {
    requireAdmin(await identity(req));
    return metrics();
  }
  @Get("admin")
  async list(@Req() req: Request) {
    return overview(await identity(req), pagination(req.query));
  }
  @Post("rider-application")
  async apply(@Req() req: Request) {
    const actor = await identity(req);
    if (actor.role !== "USER") throw new ForbiddenException();
    if (!actor.name || !actor.phone || !actor.wallet)
      throw new BadRequestException(
        "Complete your name, phone and wallet first.",
      );
    const result = await db.account.updateMany({
      where: {
        id: actor.id,
        role: "USER",
        suspendedAt: null,
        application: { in: ["NONE", "REJECTED"] },
      },
      data: {
        application: "PENDING",
        appliedAt: new Date(),
        reviewFeedback: null,
      },
    });
    if (!result.count)
      throw new ConflictException("Application already pending");
    return { application: "PENDING" };
  }
  @Post("admin/accounts/:id")
  async account(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: any,
  ) {
    const actor = await identity(req);
    requireAdmin(actor);
    const reason = explanation(body?.reason);
    const action = body.action;
    if (!["approve", "reject", "suspend", "reactivate"].includes(action))
      throw new BadRequestException();
    return db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Account" WHERE id=${id} FOR UPDATE`;
      const target = await tx.account.findUnique({ where: { id } });
      if (!target) throw new NotFoundException();
      if (target.role === "ADMIN")
        throw new ForbiddenException("Administrator accounts are protected");
      if (Boolean(target.suspendedAt) !== (action === "reactivate"))
        throw new ConflictException("Account state changed");
      const review = action === "approve" || action === "reject";
      if (
        review &&
        (target.role !== "USER" || target.application !== "PENDING")
      )
        throw new ConflictException("No pending application");
      if (action === "approve") {
        if (!target.name || !target.phone || !target.wallet)
          throw new ConflictException("Incomplete rider profile");
        const open = await tx.delivery.count({
          where: {
            ownerId: id,
            OR: [
              { escrowContract: null, stage: { not: "DELIVERED" } },
              {
                escrowContract: { not: null },
                status: { notIn: ["released", "refunded"] },
              },
            ],
          },
        });
        if (open)
          throw new ConflictException(
            "Finish current deliveries before switching roles.",
          );
      }
      await tx.account.update({
        where: { id },
        data: review
          ? {
              role: action === "approve" ? "RIDER" : "USER",
              application: action === "approve" ? "APPROVED" : "REJECTED",
              reviewFeedback: reason,
            }
          : { suspendedAt: action === "suspend" ? new Date() : null },
      });
      if (action === "approve" || action === "suspend")
        await tx.session.deleteMany({ where: { accountId: id } });
      await tx.adminLog.create({
        data: { actorId: actor.id, target: id, action, reason },
      });
      return { action };
    });
  }
  @Post("cases/:id")
  async cases(@Req() req: Request, @Param("id") id: string, @Body() body: any) {
    const actor = await identity(req);
    const reason = explanation(body?.reason);
    const action = body.action;
    const admin = actor.role === "ADMIN";
    if (admin ? !["note", "respond"].includes(action) : action !== "report")
      throw new ForbiddenException();
    return db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Delivery" WHERE id=${id} FOR UPDATE`;
      const row = await tx.delivery.findUnique({ where: { id } });
      if (
        !row ||
        (!admin && actor.id !== row.ownerId && actor.id !== row.riderId)
      )
        throw new NotFoundException();
      if (action === "report") {
        if (row.report)
          throw new ConflictException("This delivery already has a report");
        await tx.delivery.update({
          where: { id },
          data: {
            report: reason,
            reportedAt: new Date(),
            reportedBy: actor.role,
          },
        });
        await notify(tx, row, "reported");
      } else {
        if (!row.report && row.status !== "disputed")
          throw new ConflictException("No case to review");
        if (action === "respond") {
          if (!row.report || row.response)
            throw new ConflictException("No unanswered report");
          await tx.delivery.update({
            where: { id },
            data: { response: reason, reviewedAt: new Date() },
          });
          await notify(tx, row, "reviewed");
        }
        await tx.adminLog.create({
          data: { actorId: actor.id, target: id, action, reason },
        });
      }
      return { action };
    });
  }
}
