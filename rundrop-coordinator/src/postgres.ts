import { creatorAddress, requestRegistration } from "./registration";
import { notify } from "./notifications";
import type { Dispatch } from "./channels";
import { HttpException } from "@nestjs/common";
import { config } from "./stellar";
import { BadRequestException } from "@nestjs/common";
import { StrKey } from "@stellar/stellar-sdk";
import { Delivery as Row } from "@prisma/client";
import { Actor, db } from "./auth";
import { Delivery, Split } from "./types";

export function scope(actor: Actor) {
  switch (actor.role) {
    case "USER":
      return { ownerId: actor.id };
    case "RIDER":
      return { riderId: actor.id };
    case "ADMIN":
      return {};
  }
}
function view(row: Row): Delivery {
  const { ownerId, riderId, receiverContact, receiverName, ...fields } = row;
  return {
    ...fields,
    split: row.split as unknown as Split,
    estimatedDeadlineAt: row.estimatedDeadlineAt?.toISOString() ?? null,
    timeoutLedger: Number(row.timeoutLedger),
    pickup: row.pickup ?? undefined,
    dropoff: row.dropoff ?? undefined,
    package: row.package ?? undefined,
    createdAt: row.createdAt.toISOString(),
    fundedAt: row.fundedAt?.toISOString(),
    settledAt: row.settledAt?.toISOString(),
  };
}
export function postgresStore(actor: Actor) {
  const where = scope(actor);
  return {
    async create(d: Delivery, dispatch: Dispatch = { channel: "manual" }) {
      if (
        config &&
        (!actor.wallet ||
          actor.wallet !== d.funder ||
          config.token !== d.token ||
          config.platform !== d.platform ||
          [d.merchant, d.rider, d.funder].includes(creatorAddress()) ||
          ![d.merchant, d.rider, d.funder].every((k) =>
            StrKey.isValidEd25519PublicKey(k),
          ))
      )
        throw new BadRequestException(
          "Check linked funder, recipient keys, token and platform",
        );
      const rider = await db.account.findFirst({
        where: { wallet: d.rider, role: "RIDER", suspendedAt: null },
      });
      if (!rider) return false;
      await db.$transaction(
        async (tx) => {
          const active = await tx.$queryRaw<
            { id: string }[]
          >`SELECT id FROM "Account" WHERE "suspendedAt" IS NULL AND ((id=${actor.id} AND role='USER') OR (id=${rider.id} AND wallet=${d.rider} AND role='RIDER')) ORDER BY id FOR UPDATE`;
          if (active.length !== 2)
            throw new BadRequestException("Account unavailable");
          if (dispatch.send) {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(lower(${d.receiverContact!}::text))::bigint)`;
            const sent = await tx.delivery.count({
              where: {
                receiverContact: {
                  equals: d.receiverContact,
                  mode: "insensitive",
                },
                createdAt: { gt: new Date(Date.now() - 3600000) },
              },
            });
            if (sent >= 5)
              throw new HttpException(
                "Receiver message limit reached. Try again later.",
                429,
              );
          }
          if (
            dispatch.send ||
            config ||
            process.env.RUNDROP_STAGE === "testnet"
          ) {
            const recent = await tx.delivery.count({
              where: {
                ownerId: actor.id,
                createdAt: { gt: new Date(Date.now() - 3600000) },
              },
            });
            if (recent >= 20)
              throw new HttpException("Hourly delivery limit reached", 429);
          }
          const row = await tx.delivery.create({
            data: {
              ...d,
              codeChannel: dispatch.channel,
              escrowContract: config?.contract,
              split: { ...d.split },
              ownerId: actor.id,
              riderId: rider.id,
            },
          });
          await notify(tx, row, "ASSIGNED");
          if (dispatch.salt)
            await tx.pendingCode.create({
              data: { deliveryId: d.id, salt: dispatch.salt },
            });
        },
        { timeout: 10000 },
      );
      if (config) await requestRegistration(d.id);
      return true;
    },
    async get(id: string) {
      const row = await db.delivery.findFirst({ where: { ...where, id } });
      return row ? view(row) : undefined;
    },
    async list(skip = 0, take = 25, filter: import("./store").Filter = {}) {
      return (
        await db.delivery.findMany({
          where: { AND: [where, filter] },
          skip,
          take,
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        })
      ).map(view);
    },
  };
}
