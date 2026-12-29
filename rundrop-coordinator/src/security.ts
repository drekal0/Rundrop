import {
  BadRequestException,
  HttpException,
  ServiceUnavailableException,
} from "@nestjs/common";
import { createHash, randomBytes } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { sendMessage, mode } from "./channels";

export const digest = (s: string) =>
  createHash("sha256").update(s).digest("hex");
export function verificationRequired() {
  return (
    (process.env.NODE_ENV === "production" &&
      process.env.RUNDROP_STAGE !== "testnet") ||
    process.env.REQUIRE_VERIFICATION === "true"
  );
}
export function emailAddress(value: unknown) {
  const email = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (
    email.length > 254 ||
    !/^([a-z0-9._%+-]+)@[a-z0-9.-]+\.[a-z]{2,}$/.test(email)
  )
    throw new BadRequestException("Invalid email address");
  return email;
}
export async function budget(
  db: PrismaClient,
  bucket: string,
  limit: number,
  seconds: number,
) {
  const period = seconds * 1000;
  const slot = Math.floor(Date.now() / period);
  const key = digest(bucket + ":" + slot);
  const counter = await db.requestWindow.upsert({
    where: { key },
    create: { key, hits: 1, expiresAt: new Date((slot + 1) * period) },
    update: { hits: { increment: 1 } },
  });
  if (counter.hits > limit)
    throw new HttpException("Too many requests. Try again later.", 429);
}
export type Purpose = "verify" | "reset";
export function mailReady() {
  return !!mode()?.email;
}
export async function issue(db: PrismaClient, email: string, purpose: Purpose) {
  if (!mailReady())
    throw new ServiceUnavailableException(
      "Account email is unavailable in manual mode.",
    );
  await budget(db, purpose + ":" + email, 3, 900);
  const account = await db.account.findUnique({ where: { email } });
  if (
    !account ||
    account.suspendedAt ||
    (purpose === "verify" && account.verifiedAt)
  )
    return;
  const token = randomBytes(32).toString("base64url");
  const data = {
    digest: digest(token),
    expiresAt: new Date(Date.now() + 15 * 60000),
  };
  await db.emailToken.upsert({
    where: { accountId_purpose: { accountId: account.id, purpose } },
    create: { ...data, purpose, accountId: account.id },
    update: data,
  });
  const action =
    purpose === "verify" ? "verify your email" : "reset your password";
  try {
    await sendMessage(
      email,
      "Use this code to " +
        action +
        " in Rundrop. It expires in 15 minutes. Never share it.\n\n" +
        token +
        "\n\nIgnore this message if you did not request it.",
      data.digest,
      "Rundrop account security",
    );
  } catch {
    await db.emailToken.deleteMany({ where: { digest: data.digest } });
    console.warn("Account email dispatch failed");
  }
}
export async function cleanup(db: PrismaClient) {
  const expired = { lt: new Date() };
  await db.$transaction([
    db.session.deleteMany({ where: { expiresAt: expired } }),
    db.walletProof.deleteMany({ where: { expiresAt: expired } }),
    db.emailToken.deleteMany({ where: { expiresAt: expired } }),
    db.requestWindow.deleteMany({ where: { expiresAt: expired } }),
  ]);
}
