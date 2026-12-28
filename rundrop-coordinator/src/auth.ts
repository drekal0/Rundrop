import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  HttpCode,
  HttpException,
  Post,
  Req,
  UnauthorizedException,
} from "@nestjs/common";
import {
  digest,
  budget,
  emailAddress,
  issue,
  verificationRequired,
} from "./security";
import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { PrismaClient, Prisma } from "@prisma/client";
import type { Request } from "express";

export const db = new PrismaClient();
export const publicFields = {
  verifiedAt: true,
  application: true,
  appliedAt: true,
  reviewFeedback: true,
  suspendedAt: true,
  name: true,
  phone: true,
  id: true,
  email: true,
  role: true,
  wallet: true,
};
export function credentials(body: any) {
  const email = emailAddress(body?.email);
  const password = body?.password;
  if (
    typeof password !== "string" ||
    password.length < 12 ||
    password.length > 128
  )
    throw new BadRequestException(
      "Provide an email and a 12–128 character password.",
    );
  return { email, password };
}
export async function hash(
  password: string,
  salt = randomBytes(16).toString("hex"),
) {
  const key = await new Promise<Buffer>((resolve, reject) =>
    scrypt(
      password,
      salt,
      64,
      { N: 32768, r: 8, p: 3, maxmem: 67108864 },
      (err, key) => (err ? reject(err) : resolve(key)),
    ),
  );
  return salt + "." + key.toString("hex");
}
function sessionKey(req: Request) {
  const token = req.headers.authorization?.match(/^Bearer ([\w-]{43})$/)?.[1];
  if (!token) throw new UnauthorizedException();
  return digest(token);
}
export async function identity(req: Request) {
  const session = await db.session.findUnique({
    where: { digest: sessionKey(req) },
    include: { account: { select: publicFields } },
  });
  if (
    !session ||
    session.account.suspendedAt ||
    (verificationRequired() && !session.account.verifiedAt) ||
    session.expiresAt <= new Date()
  )
    throw new UnauthorizedException();
  return session.account;
}
export type Actor = Awaited<ReturnType<typeof identity>>;
@Controller("auth")
export class AuthController {
  @Post("register")
  async register(@Body() body: any) {
    const { email, password } = credentials(body);
    await budget(db, "register:" + email, 5, 900);
    if (body.role !== undefined || body.wallet !== undefined)
      throw new BadRequestException(
        "Role and wallet are managed by an operator.",
      );
    try {
      const created = await db.account.create({
        data: { email, passwordHash: await hash(password) },
        select: publicFields,
      });
      if (verificationRequired()) await issue(db, email, "verify");
      return { ...created, requiresVerification: verificationRequired() };
    } catch (e) {
      if (
        e instanceof Prisma.PrismaClientKnownRequestError &&
        e.code === "P2002"
      )
        throw new ConflictException("Account unavailable");
      throw e;
    }
  }
  @Post("login")
  @HttpCode(200)
  async login(@Body() body: any) {
    const { email, password } = credentials(body);
    await budget(db, "login:" + email, 10, 300);
    const account = await db.account.findUnique({ where: { email } });
    const candidate = await hash(password, account?.passwordHash.split(".")[0]);
    if (
      !account ||
      account.suspendedAt ||
      candidate.length !== account.passwordHash.length ||
      !timingSafeEqual(
        Buffer.from(candidate),
        Buffer.from(account.passwordHash),
      )
    )
      throw new UnauthorizedException("Invalid credentials");
    if (verificationRequired() && !account.verifiedAt)
      throw new HttpException("Email verification required", 403);
    const token = randomBytes(32).toString("base64url");
    const expiresAt = new Date(Date.now() + 8 * 3600000);
    await db.$transaction(async (tx) => {
      const active = await tx.$queryRaw<
        { id: string }[]
      >`SELECT id FROM "Account" WHERE id=${account.id} AND "passwordHash"=${account.passwordHash} AND "suspendedAt" IS NULL FOR UPDATE`;
      if (!active.length) throw new UnauthorizedException();
      await tx.session.create({
        data: { digest: digest(token), accountId: account.id, expiresAt },
      });
    });
    return { token, expiresAt };
  }
  @Post("request-code")
  @HttpCode(202)
  async requestCode(@Body() body: any) {
    const email = emailAddress(body?.email);
    if (!["verify", "reset"].includes(body.purpose))
      throw new BadRequestException("Unknown purpose");
    await issue(db, email, body.purpose);
    return { accepted: true };
  }
  @Post("confirm-code")
  @HttpCode(200)
  async confirm(@Body() body: any) {
    const { email, password } = credentials(body);
    const purpose = body.purpose;
    if (
      !["verify", "reset"].includes(purpose) ||
      typeof body.code !== "string" ||
      !/^[-_a-zA-Z0-9]{43}$/.test(body.code)
    )
      throw new BadRequestException("Invalid code");
    await budget(db, "confirm:" + email, 10, 900);
    const digestValue = digest(body.code);
    const entry = await db.emailToken.findUnique({
      where: { digest: digestValue },
      include: { account: true },
    });
    const invalid = new BadRequestException("Code invalid or expired");
    if (
      !entry ||
      entry.account.email !== email ||
      entry.account.suspendedAt ||
      entry.purpose !== purpose ||
      entry.expiresAt <= new Date()
    )
      throw invalid;
    const candidate = await hash(
      password,
      purpose === "verify"
        ? entry.account.passwordHash.split(".")[0]
        : undefined,
    );
    if (purpose === "verify" && candidate !== entry.account.passwordHash)
      throw invalid;
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Account" WHERE id=${entry.accountId} FOR UPDATE`;
      const used = await tx.emailToken.deleteMany({
        where: { digest: digestValue, expiresAt: { gt: new Date() } },
      });
      if (!used.count) throw invalid;
      const updated = await tx.account.updateMany({
        where: {
          id: entry.accountId,
          suspendedAt: null,
          passwordHash: entry.account.passwordHash,
        },
        data: {
          verifiedAt: new Date(),
          ...(purpose === "reset"
            ? {
                passwordHash: candidate,
                challenge: null,
                challengeExpiry: null,
              }
            : {}),
        },
      });
      if (!updated.count) throw invalid;
      await tx.emailToken.deleteMany({ where: { accountId: entry.accountId } });
      await tx.session.deleteMany({ where: { accountId: entry.accountId } });
    });
    return { ok: true };
  }
  @Get("me") me(@Req() req: Request) {
    return identity(req);
  }
  @Post("logout")
  @HttpCode(204)
  async logout(@Req() req: Request) {
    await db.session.deleteMany({ where: { digest: sessionKey(req) } });
  }
}
