import "reflect-metadata";
import "dotenv/config";
import { codeKey, flushCodes } from "./codes";
import { creatorAddress } from "./registration";
import { startIndexer, indexHealth } from "./indexer";
import { schedule } from "./jobs";

import helmet from "helmet";
import swagger from "swagger-ui-express";
import { spec } from "./openapi";
import { SafeErrors, headers, pagination } from "./http";
import { cleanup, mailReady, verificationRequired } from "./security";
import {
  Controller,
  ServiceUnavailableException,
  Get,
  Module,
  Req,
} from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { rateLimit } from "express-rate-limit";
import type { Request, Response, NextFunction } from "express";
import { provisionStagingAdmin } from "./staging-admin";
import { WalletAuthController } from "./wallet-auth";
import { AuthController, db, identity } from "./auth";
import { postgresStore, scope } from "./postgres";
import { ManagementController, listRiders } from "./management";
import { EscrowController, startReconciliation } from "./escrow";
import { check } from "./check-contract";
import { config } from "./stellar";
import { NotificationController, inbox, startUpdates } from "./notifications";
import { mode } from "./channels";
import { AdminController, overview } from "./admin";
import { feeBps } from "./fee";
import { createApp } from "./server";

@Controller()
class DashboardController {
  @Get("healthz") async health() {
    return {
      ok: true,
      indexer: await indexHealth(config?.contract),
      receiverMode: mode() ? "provider" : "manual",
    };
  }
  @Get("readyz")
  async ready() {
    try {
      await db.$queryRaw`SELECT "verifiedAt" FROM "Account" LIMIT 0`;
      return { ready: true };
    } catch {
      throw new ServiceUnavailableException("Database unavailable");
    }
  }
  @Get("dashboard")
  async summary(@Req() req: Request) {
    const account = await identity(req);
    const where = scope(account);
    const counts = {
      created: 0,
      funded: 0,
      released: 0,
      disputed: 0,
      refunded: 0,
    };
    const groups = await db.delivery.groupBy({
      by: ["status"],
      where,
      _count: true,
    });
    const window = pagination(req.query);
    const riderWindow = pagination({
      page: req.query.riderPage,
      limit: req.query.riderLimit,
    });
    const options =
      account.role === "USER"
        ? await listRiders(riderWindow.skip, riderWindow.take + 1)
        : [];
    const recent = await db.delivery.findMany({
      where,
      ...window,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],

      select: {
        id: true,
        report: true,
        reportedAt: true,
        reportedBy: true,
        response: true,
        reviewedAt: true,
        ownerId: account.role === "ADMIN",
        riderId: account.role === "ADMIN",
        codeChannel: true,
        receiverType: true,
        codeState: true,
        updates:
          account.role !== "RIDER"
            ? { select: { event: true, state: true } }
            : false,
        status: true,
        escrowContract: true,
        registered: true,
        codeHash: true,
        checkedLedger: true,
        deadlineHours: true,
        estimatedDeadlineAt: true,
        timeoutLedger: true,
        split: true,
        merchant: true,
        funder: true,
        platform: true,
        token: true,
        transactions: {
          where: { state: { not: "prepared" } },
          orderBy: { createdAt: "desc" },
          take: 5,
          select: { action: true, hash: true, state: true },
        },
        createdAt: true,
        stage: true,
        package: true,
        pickup: true,
        dropoff: true,
        pickedUpAt: true,
        departedAt: true,
        deliveredAt: true,
        rider: true,
        assigned: { select: { name: true } },
      },
    });
    for (const group of groups) counts[group.status] = group._count;
    return {
      page: window.skip / window.take + 1,
      limit: window.take,
      total: Object.values(counts).reduce((a, b) => a + b, 0),
      admin:
        account.role === "ADMIN" ? await overview(account, window) : undefined,
      profile: account,
      inbox: await inbox(account.id),
      platformFeeBps: feeBps(),
      channels: mode(),
      role: account.role,
      counts,
      testnet: config,
      riders: options.slice(0, riderWindow.take),
      riderPage: riderWindow.skip / riderWindow.take + 1,
      riderLimit: riderWindow.take,
      hasMoreRiders: options.length > riderWindow.take,
      recent: recent.map((d) => ({
        ...d,
        timeoutLedger: Number(d.timeoutLedger),
      })),
    };
  }
}
@Module({
  controllers: [
    AdminController,
    NotificationController,
    EscrowController,
    AuthController,
    WalletAuthController,
    DashboardController,
    ManagementController,
  ],
})
class CoordinatorModule {}
async function bootstrap() {
  feeBps();
  const channels = mode();
  if (channels) codeKey();
  if (verificationRequired() && !mailReady())
    throw Error("Email verification requires configured Resend delivery");
  if (config) {
    creatorAddress();
    await check();
  }
  await db.$connect();
  await provisionStagingAdmin();
  const app = await NestFactory.create(CoordinatorModule);
  if (process.env.RENDER === "true")
    app.getHttpAdapter().getInstance().set("trust proxy", 1);
  if (process.env.FRONTEND_ORIGIN)
    app.enableCors({
      origin: process.env.FRONTEND_ORIGIN,
      allowedHeaders: ["Authorization", "Content-Type"],
      exposedHeaders: ["X-Request-Id"],
    });
  app.enableShutdownHooks();
  app.useGlobalFilters(new SafeErrors());
  app.use(headers);
  app.use(
    helmet({
      contentSecurityPolicy: { directives: { upgradeInsecureRequests: null } },
    }),
  );
  if (process.env.NODE_ENV !== "production" && process.env.API_DOCS !== "off") {
    app.use("/openapi.json", (_req: Request, res: Response) => res.json(spec));
    app.use(
      "/docs",
      swagger.serve,
      swagger.setup(spec, {
        swaggerOptions: { validatorUrl: null, persistAuthorization: false },
      }),
    );
  }
  const throttle = (limit: number) =>
    rateLimit({
      windowMs: 60000,
      limit,
      standardHeaders: "draft-7",
      legacyHeaders: false,
      message: { message: "Too many requests. Retry shortly." },
    });
  app.use(
    [
      "/auth/login",
      "/auth/wallet",
      "/auth/register",
      "/auth/request-code",
      "/auth/confirm-code",
    ],
    throttle(90),
  );
  app.use("/riders", throttle(30));
  app.use(
    ["/deliveries", "/escrow", "/cases", "/admin", "/profile"],
    throttle(300),
  );
  schedule("cleanup", 3600, async () => {
    await cleanup(db);
  });
  app.use(
    createApp(async (req) => {
      const actor = await identity(req);
      return {
        store: postgresStore(actor),
        role: actor.role,
        wallet: actor.wallet,
        profile: actor,
      };
    }),
  );
  await app.listen(
    Number(process.env.PORT ?? 8787),
    process.env.HOST || "127.0.0.1",
  );
  if (channels) startUpdates();
  if (channels && config) schedule("receiver_codes", 5, () => flushCodes());
  if (config) {
    startReconciliation(config.contract);
    startIndexer(config.contract);
  }
}
void bootstrap();
