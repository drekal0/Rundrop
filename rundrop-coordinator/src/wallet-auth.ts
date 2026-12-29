import {
  Body,
  Controller,
  Post,
  HttpCode,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  UnauthorizedException,
} from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { randomBytes } from "node:crypto";
import { db, hash, credentials } from "./auth";
import {
  budget,
  digest,
  issue,
  emailAddress,
  verificationRequired,
} from "./security";

const nonce = () => randomBytes(32).toString("base64url");
const expiry = () => new Date(Date.now() + 300000);
function invalid(): never {
  throw new UnauthorizedException("Invalid or expired wallet proof");
}
async function session(tx: Prisma.TransactionClient, accountId: string) {
  const token = nonce(),
    expiresAt = new Date(Date.now() + 8 * 3600000);
  await tx.session.create({
    data: { accountId, digest: digest(token), expiresAt },
  });
  return { token, expiresAt };
}
@Controller("auth/wallet")
export class WalletAuthController {
  @Post("challenge")
  async challenge(@Body() body: any) {
    const wallet = body?.wallet;
    if (typeof wallet !== "string" || !StrKey.isValidEd25519PublicKey(wallet))
      throw new BadRequestException("Enter a Stellar G address");
    await budget(db, "wallet:" + wallet, 12, 300);
    const expiresAt = expiry();
    const audience =
      process.env.RENDER_EXTERNAL_URL || process.env.WALLET_AUDIENCE || "local";
    const challenge = [
      "Rundrop | Sign in or register",
      "Stellar Testnet",
      audience,
      wallet,
      nonce(),
      expiresAt.toISOString(),
    ].join("\n");
    await db.walletProof.create({
      data: { digest: digest(challenge), wallet, expiresAt },
    });
    return { challenge, expiresAt };
  }
  @Post("verify")
  @HttpCode(200)
  async verify(@Body() body: any) {
    const { challenge, signature } = body ?? {};
    if (
      typeof challenge !== "string" ||
      challenge.length > 1024 ||
      typeof signature !== "string" ||
      !/^[A-Za-z0-9+/]{86}==$/.test(signature)
    )
      throw new BadRequestException(
        "Provide challenge and padded base64 signature",
      );
    const where = {
      digest: digest(challenge),
      registration: false,
      expiresAt: { gt: new Date() },
    };
    const proof = await db.walletProof.findFirst({ where });
    if (
      !proof ||
      !Keypair.fromPublicKey(proof.wallet).verifyMessage(
        challenge,
        Buffer.from(signature, "base64"),
      )
    )
      invalid();
    return db
      .$transaction(async (tx) => {
        if (
          !(
            await tx.walletProof.deleteMany({
              where: { ...where, expiresAt: { gt: new Date() } },
            })
          ).count
        )
          invalid();
        const [a] = await tx.$queryRaw<
          {
            id: string;
            role: string;
            suspendedAt: Date | null;
            verifiedAt: Date | null;
          }[]
        >`SELECT id,role,"suspendedAt","verifiedAt" FROM "Account" WHERE wallet=${proof.wallet} FOR UPDATE`;
        if (!a) {
          const registrationToken = nonce(),
            expiresAt = expiry();
          await tx.walletProof.create({
            data: {
              wallet: proof.wallet,
              digest: digest(registrationToken),
              registration: true,
              expiresAt,
            },
          });
          return { requiresRegistration: true, registrationToken, expiresAt };
        }
        if (
          a.role === "ADMIN" ||
          a.suspendedAt ||
          (verificationRequired() && !a.verifiedAt)
        )
          return null;
        return { requiresRegistration: false, ...(await session(tx, a.id)) };
      })
      .then((result) => {
        if (!result)
          throw new ForbiddenException(
            "Wallet sign-in unavailable for this account",
          );
        return result;
      });
  }
  @Post("complete-registration")
  async complete(@Body() body: any) {
    const { registrationToken, name, password } = body ?? {};
    if (
      typeof registrationToken !== "string" ||
      !/^[-\w]{43}$/.test(registrationToken) ||
      typeof name !== "string" ||
      !name.trim() ||
      name.length > 80 ||
      Object.keys(body).some(
        (k) => !["name", "email", "password", "registrationToken"].includes(k),
      )
    )
      throw new BadRequestException(
        "Provide registrationToken, name and email",
      );
    const email = emailAddress(body.email);
    const where = {
      digest: digest(registrationToken),
      registration: true,
      expiresAt: { gt: new Date() },
    };
    const proof = await db.walletProof.findFirst({ where });
    if (!proof) invalid();
    await budget(db, "register:" + email, 5, 900);
    const requiresVerification = verificationRequired();
    const passwordHash = await hash(
      password === undefined && !requiresVerification
        ? nonce()
        : credentials(body).password,
    );
    try {
      const result = await db.$transaction(async (tx) => {
        if (
          !(
            await tx.walletProof.deleteMany({
              where: { ...where, expiresAt: { gt: new Date() } },
            })
          ).count
        )
          invalid();
        const account = await tx.account.create({
          data: {
            wallet: proof.wallet,
            email,
            name: name.trim(),
            passwordHash,
            role: "USER",
          },
        });
        return requiresVerification
          ? { requiresVerification: true }
          : { requiresVerification: false, ...(await session(tx, account.id)) };
      });
      if (requiresVerification) await issue(db, email, "verify");
      return result;
    } catch (e) {
      if (
        e instanceof Prisma.PrismaClientKnownRequestError &&
        e.code === "P2002"
      )
        throw new ConflictException(
          "Account exists. Sign in and link the wallet from your profile.",
        );
      throw e;
    }
  }
}
