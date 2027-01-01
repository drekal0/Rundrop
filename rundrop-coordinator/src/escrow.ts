import { Contract, xdr } from "@stellar/stellar-sdk";
import { contractMessage } from "./errors";
import { register } from "./registration";
import { schedule } from "./jobs";
import { explanation } from "./admin";
import { notify } from "./notifications";
import {
  Body,
  BadRequestException,
  ForbiddenException,
  Controller,
  Post,
  Req,
  Param,
  NotFoundException,
  ConflictException,
  ServiceUnavailableException,
  HttpException,
} from "@nestjs/common";
import type { Request } from "express";
import type { Delivery } from "@prisma/client";
import { db, identity } from "./auth";
import { scope } from "./postgres";
import {
  enabled,
  server,
  readLedger,
  prepare,
  network,
  invocation,
} from "./stellar";

async function remote<T>(call: () => Promise<T>, action?: string) {
  try {
    return await call();
  } catch (e) {
    if (e instanceof HttpException) throw e;
    const friendly = contractMessage(e, action);
    if (friendly) throw new ConflictException(friendly);
    // SDK errors may carry the confirmation preimage inside a serialized envelope.
    throw new ServiceUnavailableException(
      "Stellar request failed. Check the account, contract and ledger before retrying.",
    );
  }
}
export async function sync(d: Delivery, eventConfirmation = false) {
  const c = enabled();
  const attempts = await db.escrowTransaction.findMany({
    where: { deliveryId: d.id, state: "submitted" },
    take: 10,
    orderBy: { createdAt: "desc" },
  });
  for (const attempt of attempts) {
    const receipt = await remote(() => server.getTransaction(attempt.hash));
    if (
      receipt.status === "NOT_FOUND" &&
      Date.now() > attempt.expiresAt.getTime() + 120000
    ) {
      await db.escrowTransaction.updateMany({
        where: { hash: attempt.hash, deliveryId: d.id, state: "submitted" },
        data: { state: "unverified" },
      });
    } else if (receipt.status !== "NOT_FOUND") {
      await db.escrowTransaction.update({
        where: { hash_deliveryId: { hash: attempt.hash, deliveryId: d.id } },
        data: { state: receipt.status === "SUCCESS" ? "confirmed" : "failed" },
      });
    }
  }
  const snapshot = await remote(() => readLedger(d, c));
  const confirmed =
    snapshot.status === "released" &&
    d.stage === "IN_TRANSIT" &&
    (eventConfirmation ||
      (await db.escrowTransaction.findFirst({
        where: { deliveryId: d.id, state: "confirmed", action: "confirm" },
      })));
  const now = new Date();
  await db.$transaction(async (tx) => {
    const result = await tx.delivery.updateMany({
      where: {
        id: d.id,
        checkedLedger: d.checkedLedger,
        status: d.status,
        stage: d.stage,
      },
      data: {
        ...snapshot,
        fundedAt: snapshot.status === "funded" && !d.fundedAt ? now : undefined,
        settledAt:
          ["released", "refunded"].includes(snapshot.status) && !d.settledAt
            ? now
            : undefined,
        ...(confirmed ? { stage: "DELIVERED", deliveredAt: now } : {}),
      },
    });
    if (
      result.count &&
      (["released", "refunded", "disputed"].includes(snapshot.status) ||
        BigInt(snapshot.checkedLedger) > d.timeoutLedger)
    ) {
      const removed = await tx.pendingCode.deleteMany({
        where: { deliveryId: d.id },
      });
      if (removed.count)
        await tx.delivery.update({
          where: { id: d.id },
          data: { codeState: "cancelled" },
        });
    }
    if (!result.count)
      throw new ConflictException("Escrow changed. Refresh and retry.");
    if (snapshot.status !== d.status && snapshot.status !== "created")
      await notify(tx, d, snapshot.status);
    if (confirmed) await notify(tx, d, "DELIVERED");
  });
  const waiting = await db.escrowTransaction.count({
    where: { deliveryId: d.id, state: "submitted" },
  });
  return { ...d, ...snapshot, waiting: waiting > 0 };
}
const batchAction = "fund_batch";
const maxBatch = 10;
async function batch(actor: import("./auth").Actor, step: string, body: any) {
  if (actor.role !== "USER" || !actor.wallet)
    throw new ForbiddenException("Linked funder wallet required");
  const signer = actor.wallet;
  if (step === "track") {
    const hash = body?.hash;
    if (typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash))
      throw new BadRequestException("Invalid transaction hash");
    const where = { hash, actorId: actor.id, signer, action: batchAction };
    return db.$transaction(async (store) => {
      const rows = await store.escrowTransaction.findMany({
        where,
        select: { deliveryId: true, state: true },
      });
      if (rows.length < 2) throw new NotFoundException();
      // Events can reach the indexer before the browser reports the hash.
      const pending = rows.filter((r) => r.state === "prepared").length;
      if (pending) {
        const claimed = await store.escrowTransaction.updateMany({
          where: { ...where, state: "prepared", expiresAt: { gt: new Date() } },
          data: { state: "submitted" },
        });
        if (claimed.count !== pending)
          throw new ConflictException(
            "Expired or changed batch. Refresh delivery statuses.",
          );
      }
      if (
        rows.some(
          (r) => !["prepared", "submitted", "confirmed"].includes(r.state),
        )
      )
        throw new ConflictException(
          "Check the transaction on Stellar before retrying",
        );
      return {
        hash,
        deliveryIds: rows.map((r) => r.deliveryId),
        state: rows.every((r) => r.state === "confirmed")
          ? "confirmed"
          : "submitted",
      };
    });
  }
  if (step !== "prepare") throw new NotFoundException();
  const ids: string[] = body?.deliveryIds;
  if (
    !Array.isArray(ids) ||
    ids.length < 2 ||
    ids.length > maxBatch ||
    ids.some((id) => typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id)) ||
    new Set(ids).size !== ids.length
  )
    throw new BadRequestException(
      "Supply 2 to 10 distinct lowercase delivery IDs",
    );
  const c = enabled();
  const rows = await db.delivery.findMany({
    where: { id: { in: ids }, ownerId: actor.id, funder: signer },
  });
  if (rows.length !== ids.length) throw new NotFoundException();
  if (
    rows.some(
      (d) =>
        d.escrowContract !== c.contract ||
        d.token !== c.token ||
        d.platform !== c.platform ||
        d.status !== "created",
    )
  )
    throw new ConflictException("Batch contains an ineligible delivery");
  const snapshots = await Promise.all(rows.map((d) => sync(d)));
  const latest = BigInt(Math.max(...snapshots.map((d) => d.checkedLedger)));
  let total = 0n;
  for (const d of snapshots) {
    if (
      d.waiting ||
      !d.registered ||
      d.status !== "created" ||
      latest >= d.timeoutLedger
    )
      throw new ConflictException(
        "Each delivery must be registered, unexpired and awaiting funding",
      );
    const { rider, merchant, platform } =
      d.split as unknown as import("./types").Split;
    total += BigInt(rider) + BigInt(merchant) + BigInt(platform);
  }
  const operation = new Contract(c.contract).call(
    batchAction,
    xdr.ScVal.scvVec(
      ids.map((id) => xdr.ScVal.scvBytes(Buffer.from(id, "hex"))),
    ),
  );
  const tx = await remote(() => prepare({ signer, operation }), batchAction);
  const hash = Buffer.from(tx.hash()).toString("hex"),
    expiresAt = new Date(Number(tx.timeBounds!.maxTime) * 1000);
  await db.$transaction(async (store) => {
    await store.escrowTransaction.createMany({
      data: ids.map((deliveryId) => ({
        hash,
        deliveryId,
        signer,
        actorId: actor.id,
        action: batchAction,
        expiresAt,
      })),
      skipDuplicates: true,
    });
    const count = await store.escrowTransaction.count({
      where: {
        hash,
        actorId: actor.id,
        action: batchAction,
        state: "prepared",
      },
    });
    if (count !== ids.length)
      throw new ConflictException("Prepare a fresh batch");
  });
  return {
    deliveryIds: ids,
    totalAmount: total.toString(),
    token: c.token,
    xdr: tx.toXDR(),
    hash,
    fee: tx.fee,
    network,
    signer,
    expiresAt,
  };
}

@Controller("escrow/:id")
export class EscrowController {
  @Post(":step")
  async execute(
    @Req() req: Request,
    @Param("id") id: string,
    @Param("step") step: string,
    @Body() body: any,
  ) {
    const actor = await identity(req);
    if (id === "batch") return batch(actor, step, body);
    const d = await db.delivery.findFirst({ where: { ...scope(actor), id } });
    if (!d) throw new NotFoundException();
    const c = enabled();
    if (d.escrowContract !== c.contract)
      throw new ConflictException(
        "Delivery is outside the configured testnet contract",
      );
    if (step === "sync") {
      const row = await sync(d);
      return {
        status: row.status,
        ledger: row.checkedLedger,
        waiting: row.waiting,
      };
    }
    if (step === "prepare") {
      const row = await sync(d);
      if (row.waiting)
        throw new ConflictException("Wait for the pending transaction");
      const call = invocation(row, c, actor, body?.action, body?.preimage);
      const reason =
        actor.role === "ADMIN" && ["release", "refund"].includes(body.action)
          ? explanation(body.reason)
          : null;
      const tx = await remote(() => prepare(call), body.action);
      const hash = Buffer.from(tx.hash()).toString("hex");
      await db.$transaction(async (store) => {
        const attempt = await store.escrowTransaction.upsert({
          where: { hash_deliveryId: { hash, deliveryId: id } },
          create: {
            hash,
            actorId: actor.id,
            deliveryId: id,
            signer: call.signer,
            action: body.action,
            expiresAt: new Date(Number(tx.timeBounds!.maxTime) * 1000),
          },
          update: {},
        });
        if (attempt.actorId !== actor.id || attempt.state !== "prepared")
          throw new ConflictException("Prepare a fresh transaction");
        if (actor.role === "ADMIN")
          await store.adminLog.create({
            data: {
              actorId: actor.id,
              target: id,
              action: "prepare " + body.action,
              hash,
              reason: reason || "Open expired delivery dispute",
            },
          });
      });
      return {
        xdr: tx.toXDR(),
        network,
        signer: call.signer,
        hash,
        fee: tx.fee,
      };
    }
    if (step === "track") {
      const hash = body?.hash;
      if (typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash))
        throw new ConflictException("Invalid transaction hash");
      await db.$transaction(async (store) => {
        const claimed = await store.escrowTransaction.updateMany({
          where: {
            hash,
            deliveryId: id,
            actorId: actor.id,
            action: { not: batchAction },
            state: "prepared",
            expiresAt: { gt: new Date() },
          },
          data: { state: "submitted" },
        });
        if (!claimed.count)
          throw new ConflictException(
            "Unknown, expired or already submitted transaction",
          );
        if (actor.role === "ADMIN")
          await store.adminLog.create({
            data: {
              actorId: actor.id,
              target: id,
              action: "track",
              hash,
              reason: "Wallet reported direct testnet submission",
            },
          });
      });
      return { hash, state: "submitted" };
    }
    throw new NotFoundException();
  }
}

// Poll a bounded page each cycle. No signing or resubmission happens here.
export function startReconciliation(contract: string) {
  schedule("reconcile:" + contract, 30, async ({ cursor }) => {
    let errors = 0;
    const rows = await db.delivery.findMany({
      where: {
        escrowContract: contract,
        id: { gt: cursor },
        OR: [
          { transactions: { some: { state: "submitted" } } },
          {
            status: { in: ["created", "funded", "disputed"] },
          },
          {
            status: "released",
            stage: "IN_TRANSIT",
            transactions: { some: { action: "confirm", state: "confirmed" } },
          },
        ],
      },
      orderBy: { id: "asc" },
      take: 12,
    });
    for (const row of rows) {
      try {
        const current = await sync(row);
        if (!current.waiting && !current.registered) await register(row.id);
      } catch {
        errors++;
      }
    }
    return { errors, cursor: rows.length === 12 ? rows[11].id : "" };
  });
}
