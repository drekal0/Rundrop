import { notify } from "./notifications";
import { sync } from "./escrow";
import {
  Controller,
  Get,
  Patch,
  Body,
  Req,
  Param,
  Post,
  ForbiddenException,
  BadRequestException,
  NotFoundException,
  ConflictException,
} from "@nestjs/common";
import type { Request } from "express";
import { randomBytes } from "node:crypto";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { Prisma } from "@prisma/client";
import { db, identity, publicFields } from "./auth";
import { decodePreimageInput, verifyPreimage } from "./crypto";

// Keep the dashboard picker and rider search on the same visibility policy.
export function listRiders(skip: number, take: number, q?: string) {
  return db.account.findMany({
    where: {
      role: "RIDER",
      suspendedAt: null,
      wallet: { not: null },
      ...(q
        ? {
            OR: [
              { wallet: q },
              { name: { startsWith: q, mode: "insensitive" as const } },
            ],
          }
        : {}),
    },
    select: { id: true, name: true, wallet: true },
    skip,
    take,
    orderBy: [{ name: "asc" }, { id: "asc" }],
  });
}

@Controller()
export class ManagementController {
  @Get("riders")
  async riders(@Req() req: Request) {
    const actor = await identity(req);
    if (actor.role !== "USER") throw new ForbiddenException();
    const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
    if (q.length < 2 || q.length > 80 || /[\\_%]/.test(q))
      throw new BadRequestException(
        "Enter 2-80 characters of a rider name or a complete wallet",
      );
    return {
      riders: await listRiders(0, 10, q),
    };
  }
  @Patch("profile")
  async update(@Req() req: Request, @Body() body: any) {
    const actor = await identity(req);
    if (
      !body ||
      !Object.keys(body).length ||
      Object.keys(body).some(
        (k) => !["name", "phone"].includes(k) || typeof body[k] !== "string",
      )
    )
      throw new BadRequestException("Only name and phone can be edited");
    const name = body.name?.trim(),
      phone = body.phone?.trim();
    if (name?.length > 80 || (phone && !/^\+[1-9]\d{7,14}$/.test(phone)))
      throw new BadRequestException(
        "Use a name up to 80 characters and an international phone number",
      );
    return db.account.update({
      where: { id: actor.id },
      data: {
        name: name === "" ? null : name,
        phone: phone === "" ? null : phone,
      },
      select: publicFields,
    });
  }

  @Post("profile/challenge")
  async challenge(@Req() req: Request, @Body() body: any) {
    const actor = await identity(req);
    if (actor.role !== "USER" || actor.wallet) throw new ForbiddenException();
    if (
      typeof body?.wallet !== "string" ||
      !StrKey.isValidEd25519PublicKey(body.wallet)
    )
      throw new BadRequestException();
    const challenge = [
      "Rundrop | Link Stellar wallet",
      actor.id,
      body.wallet,
      randomBytes(32).toString("hex"),
    ].join("\n");
    await db.account.update({
      where: { id: actor.id },
      data: { challenge, challengeExpiry: new Date(Date.now() + 300000) },
    });
    return { challenge };
  }
  @Post("profile/wallet")
  async link(@Req() req: Request, @Body() body: any) {
    const actor = await identity(req);
    if (actor.role !== "USER" || actor.wallet) throw new ForbiddenException();
    const { challenge } = await db.account.findUniqueOrThrow({
      where: { id: actor.id },
      select: { challenge: true },
    });
    if (
      !challenge ||
      typeof body?.signature !== "string" ||
      !/^[-A-Za-z0-9+/]{86}==$/.test(body.signature)
    )
      throw new BadRequestException();
    const wallet = challenge.split("\n")[2];
    if (
      !Keypair.fromPublicKey(wallet).verifyMessage(
        challenge,
        Buffer.from(body.signature, "base64"),
      )
    )
      throw new ForbiddenException();
    try {
      const result = await db.account.updateMany({
        where: {
          id: actor.id,
          role: "USER",
          wallet: null,
          challenge,
          challengeExpiry: { gt: new Date() },
        },
        data: { wallet, challenge: null, challengeExpiry: null },
      });
      if (!result.count) throw new ConflictException("Challenge expired");
    } catch (e) {
      if (
        e instanceof Prisma.PrismaClientKnownRequestError &&
        e.code === "P2002"
      )
        throw new ConflictException("Wallet unavailable");
      throw e;
    }
    return { wallet };
  }
  @Patch("deliveries/:id/progress")
  async advance(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: any,
  ) {
    const actor = await identity(req);
    if (actor.role !== "RIDER") throw new ForbiddenException();
    const where = { id, riderId: actor.id };
    const row = await db.delivery.findFirst({ where });
    if (!row) throw new NotFoundException();
    const next = {
      ASSIGNED: "PICKED_UP",
      PICKED_UP: "IN_TRANSIT",
      IN_TRANSIT: "DELIVERED",
      DELIVERED: null,
    } as const;
    const stage = next[row.stage];
    if (!stage || body?.stage !== stage)
      throw new ConflictException("Refresh to see the current stage");
    if (row.escrowContract) {
      if (stage === "DELIVERED")
        throw new ConflictException(
          "Use wallet confirmation for testnet deliveries",
        );
      const current = await sync(row);
      if (
        current.status !== "funded" ||
        BigInt(current.checkedLedger) > row.timeoutLedger
      )
        throw new ConflictException("Active funding required before dispatch");
    }
    if (stage === "DELIVERED") {
      const input = body.preimage;
      if (
        typeof input !== "string" ||
        !verifyPreimage(decodePreimageInput(input), row.codeHash)
      )
        throw new BadRequestException("Incorrect receiver code");
    }
    const now = new Date();
    await db.$transaction(async (tx) => {
      const result = await tx.delivery.updateMany({
        where: {
          ...where,
          stage: row.stage,
          status: row.escrowContract ? "funded" : undefined,
        },
        data: {
          stage,
          pickedUpAt: stage === "PICKED_UP" ? now : undefined,
          departedAt: stage === "IN_TRANSIT" ? now : undefined,
          deliveredAt: stage === "DELIVERED" ? now : undefined,
        },
      });
      if (!result.count) throw new ConflictException();
      await notify(tx, row, stage);
    });
    return { id, stage };
  }
}
