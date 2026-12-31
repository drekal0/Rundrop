import { deadline } from "./deadline";
import { StrKey } from "@stellar/stellar-sdk";
import { pagination } from "./http";
import { dispatch } from "./channels";
import express, { Express, Request, Response } from "express";
import { randomBytes } from "node:crypto";
import { DeliveryStore } from "./store";
import { Delivery, Split } from "./types";
import {
  generatePreimage,
  hashPreimage,
  verifyPreimage,
  toHex,
  decodePreimageInput,
} from "./crypto";
import { qrPayload, qrDataUrl } from "./qr";
import { feeBps } from "./fee";
import { derive } from "./codes";
import { channelFor, mode } from "./channels";
function isNonNegInt(s: unknown): s is string {
  if (typeof s !== "string" || s.length > 39 || !/^\d+$/.test(s)) return false;
  try {
    return BigInt(s) >= 0n;
  } catch {
    return false;
  }
}

function validateSplit(split: unknown): split is Split {
  if (typeof split !== "object" || split === null) return false;
  const s = split as Record<string, unknown>;
  if (
    !isNonNegInt(s.rider) ||
    !isNonNegInt(s.merchant) ||
    !isNonNegInt(s.platform)
  )
    return false;
  return (
    BigInt(s.rider as string) > 0n &&
    BigInt(s.rider as string) +
      BigInt(s.merchant as string) +
      BigInt(s.platform as string) <
      1n << 127n
  ); // rider must be paid something
}

export function createApp(
  context: (req: Request) => Promise<{
    store: DeliveryStore;
    profile?: { name: string | null; email: string; phone: string | null };
    wallet?: string | null;
    role: import("@prisma/client").Role;
  }>,
  latest?: () => Promise<number>,
): Express {
  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "100kb" }));
  app.use(
    (
      err: unknown,
      _req: Request,
      res: Response,
      next: express.NextFunction,
    ) => {
      const status = (err as { status?: number })?.status;
      if (status === 400 || status === 413 || status === 415)
        return res
          .status(status)
          .json({ message: "Invalid or oversized request body" });
      next(err);
    },
  );
  // Create a delivery: mint the code, register metadata, return the manual secret once or defer provider notification.
  app.post("/deliveries", async (req: Request, res: Response) => {
    const { store, role, profile } = await context(req);
    if (role !== "USER") return res.status(403).json({ error: "Forbidden" });
    const b = req.body ?? {};
    for (const key of ["pickup", "dropoff", "package", "receiverContact"]) {
      if (
        b[key] !== undefined &&
        (typeof b[key] !== "string" || !b[key].trim() || b[key].length > 240)
      )
        return res.status(400).json({ error: "Invalid " + key });
    }
    if ((b.pickup === undefined) !== (b.dropoff === undefined))
      return res.status(400).json({ error: "Provide both addresses" });
    const required = [
      "funder",
      "rider",
      "merchant",
      "platform",
      "token",
    ] as const;
    for (const k of required) {
      if (typeof b[k] !== "string" || !b[k].trim() || b[k].length > 128) {
        return res
          .status(400)
          .json({ error: `missing or invalid field: ${k}` });
      }
    }
    if (
      !isNonNegInt(b.split?.rider) ||
      !isNonNegInt(b.split?.merchant) ||
      Object.keys(b.split).some((k) => !["rider", "merchant"].includes(k))
    )
      return res
        .status(400)
        .json({ error: "Supply rider and merchant amounts only" });
    const split = {
      rider: b.split.rider,
      merchant: b.split.merchant,
      platform: (
        ((BigInt(b.split.rider) + BigInt(b.split.merchant)) *
          BigInt(feeBps())) /
        10000n
      ).toString(),
    };
    if (!validateSplit(split)) {
      return res.status(400).json({
        error:
          "invalid split (rider must be > 0; all non-negative integer strings)",
      });
    }
    if (
      [
        "timeoutLedger",
        "timeout_ledger",
        "estimatedDeadlineAt",
        "hours",
        "deadline",
      ].some((k) => k in b)
    )
      return res
        .status(400)
        .json({ error: "Use deadlineHours only (6, 12 or 24)" });
    const id = toHex(randomBytes(32));
    const self = b.receiverType === "myself";
    if (!self && b.receiverType !== "other")
      return res.status(400).json({ error: "Choose myself or other" });
    const provider = mode();
    if (provider && !["email", "sms"].includes(b.receiverChannel))
      return res.status(400).json({ error: "Choose email or sms" });
    if (
      self &&
      (b.receiverContact !== undefined || b.receiverName !== undefined)
    )
      return res.status(400).json({ error: "Use profile details for myself" });
    const name = self ? profile?.name : b.receiverName;
    const contact = !provider
      ? undefined
      : self
        ? b.receiverChannel === "email"
          ? profile?.email
          : profile?.phone
        : b.receiverContact?.trim();
    if (
      typeof name !== "string" ||
      !name.trim() ||
      name.length > 80 ||
      (provider && !contact)
    )
      return res
        .status(400)
        .json({ error: "Receiver name and contact required" });
    if (provider && channelFor(contact) !== b.receiverChannel)
      return res.status(400).json({ error: "Receiver channel mismatch" });
    const timing = await deadline(b.deadlineHours, latest);
    const salt = provider ? randomBytes(32).toString("hex") : undefined;
    const preimage = salt ? derive(id, contact, salt) : generatePreimage();
    const codeHash = toHex(hashPreimage(preimage));

    const delivery: Delivery = {
      id,
      funder: b.funder,
      rider: b.rider,
      merchant: b.merchant,
      platform: b.platform,
      token: b.token,
      split,
      codeHash,
      pickup: b.pickup?.trim(),
      dropoff: b.dropoff?.trim(),
      stage: "ASSIGNED",
      ...timing,
      status: "created",
      package: typeof b.package === "string" ? b.package : undefined,
      receiverName: name.trim(),
      receiverType: b.receiverType,
      receiverContact: provider ? contact : undefined,
      codeState: salt ? "pending" : "shown_once",
    };
    const route = { ...dispatch(id, contact, toHex(preimage)), salt };
    const encoded = preimage.toString("base64url");
    const payload = qrPayload(id, encoded);
    const code = salt
      ? undefined
      : {
          preimageHex: toHex(preimage),
          preimageB64url: encoded,
          qrPayload: payload,
          qrDataUrl: await qrDataUrl(payload),
        };
    if ((await store.create(delivery, route)) === false)
      return res.status(400).json({ error: "Unknown rider wallet" });

    const onchain = {
      delivery_id: id,
      funder: delivery.funder,
      rider: delivery.rider,
      merchant: delivery.merchant,
      platform: delivery.platform,
      token: delivery.token,
      split: delivery.split,
      code_hash: codeHash,
      timeout_ledger: delivery.timeoutLedger,
    };
    const { receiverContact, receiverName, ...safe } = delivery;
    return res.status(201).json({
      delivery: safe,
      code,
      onchain,
      channel: route.channel,
      notice: salt
        ? "Code pending confirmed escrow funding."
        : "Save this code now. Share privately with the receiver after confirmed funding. It cannot be retrieved.",
    });
  });

  app.get("/deliveries", async (req: Request, res: Response) => {
    const { store, role: actorRole, wallet: own } = await context(req);
    const { skip, take } = pagination(req.query);
    const raw = req.query.role,
      address = req.query.address;
    const role = typeof raw === "string" ? raw.toLowerCase() : undefined;
    if (
      (raw !== undefined &&
        (!role || !["rider", "funder", "platform"].includes(role))) ||
      (address !== undefined &&
        (typeof address !== "string" ||
          !StrKey.isValidEd25519PublicKey(address)))
    )
      return res.status(400).json({ error: "Invalid role or address" });
    const wallet = address as string | undefined;
    if (role && !wallet) {
      if (!own && actorRole !== "ADMIN")
        return res.json({
          deliveries: [],
          page: skip / take + 1,
          limit: take,
          hasMore: false,
        });
      if (own && actorRole !== "ADMIN") return list(own);
    }
    return list(wallet);
    async function list(account?: string) {
      const filter = !account
        ? {}
        : role
          ? { [role]: account }
          : {
              OR: [
                { funder: account },
                { rider: account },
                { platform: account },
              ],
            };
      const rows = await store.list(skip, take + 1, filter);
      res.json({
        deliveries: rows.slice(0, take),
        page: skip / take + 1,
        limit: take,
        hasMore: rows.length > take,
      });
    }
  });

  app.get("/deliveries/:id", async (req: Request, res: Response) => {
    const { store } = await context(req);
    const d = await store.get(req.params.id);
    if (!d) return res.status(404).json({ error: "not found" });
    res.json({ delivery: d });
  });

  // Pre-check a scanned code against the stored hash before spending a tx on-chain.
  // This reveals nothing: the caller already holds the preimage.
  app.post("/deliveries/:id/verify", async (req: Request, res: Response) => {
    const { store, role } = await context(req);
    const d = await store.get(req.params.id);
    if (!d) return res.status(404).json({ error: "not found" });
    if (role !== "RIDER") return res.status(403).json({ error: "Forbidden" });
    const input = (req.body ?? {}).preimage;
    if (typeof input !== "string" || input.length === 0) {
      return res.status(400).json({ error: "missing preimage" });
    }
    let bytes: Buffer;
    try {
      bytes = decodePreimageInput(input);
    } catch {
      return res.status(400).json({ error: "undecodable preimage" });
    }
    res.json({ valid: verifyPreimage(bytes, d.codeHash) });
  });

  return app;
}
