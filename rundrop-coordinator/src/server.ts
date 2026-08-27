import express, { Express, Request, Response } from "express";
import { randomBytes } from "node:crypto";
import { DeliveryStore } from "./store";
import { Delivery, DeliveryStatus, Split } from "./types";
import {
  generatePreimage,
  hashPreimage,
  verifyPreimage,
  toHex,
  toB64url,
  decodePreimageInput,
} from "./crypto";
import { qrDataUrl, qrPayload } from "./qr";

const STATUSES: DeliveryStatus[] = ["created", "funded", "released", "refunded", "disputed"];

/** Deliver the code to the receiver. Console for MVP; slot SMS/email in here. */
export interface CodeChannel {
  send(deliveryId: string, receiverContact: string | undefined, qrPayloadStr: string): Promise<void>;
}
export class ConsoleChannel implements CodeChannel {
  async send(deliveryId: string, receiverContact: string | undefined, qrPayloadStr: string) {
    // In production this goes ONLY to the receiver (never the rider). Logged for the demo.
    console.log(`[code] delivery=${deliveryId} -> ${receiverContact ?? "(unset)"}: ${qrPayloadStr}`);
  }
}

function isNonNegInt(s: unknown): s is string {
  if (typeof s !== "string" || !/^\d+$/.test(s)) return false;
  try {
    return BigInt(s) >= 0n;
  } catch {
    return false;
  }
}

function validateSplit(split: unknown): split is Split {
  if (typeof split !== "object" || split === null) return false;
  const s = split as Record<string, unknown>;
  if (!isNonNegInt(s.rider) || !isNonNegInt(s.merchant) || !isNonNegInt(s.platform)) return false;
  return BigInt(s.rider as string) > 0n; // rider must be paid something
}

export interface AppOptions {
  channel?: CodeChannel;
}

export function createApp(store: DeliveryStore, opts: AppOptions = {}): Express {
  const app = express();
  app.use(express.json());
  const channel = opts.channel ?? new ConsoleChannel();

  app.get("/healthz", (_req: Request, res: Response) => res.json({ ok: true }));

  // Create a delivery: mint the code, register metadata, return the code ONCE.
  app.post("/deliveries", async (req: Request, res: Response) => {
    const b = req.body ?? {};
    const required = ["funder", "rider", "merchant", "platform", "token"] as const;
    for (const k of required) {
      if (typeof b[k] !== "string" || b[k].length === 0) {
        return res.status(400).json({ error: `missing or invalid field: ${k}` });
      }
    }
    if (!validateSplit(b.split)) {
      return res.status(400).json({ error: "invalid split (rider must be > 0; all non-negative integer strings)" });
    }
    if (!Number.isInteger(b.timeoutLedger) || b.timeoutLedger <= 0) {
      return res.status(400).json({ error: "timeoutLedger must be a positive integer (absolute ledger sequence)" });
    }

    const id = toHex(randomBytes(32));
    const preimage = generatePreimage();
    const codeHash = toHex(hashPreimage(preimage));

    const delivery: Delivery = {
      id,
      funder: b.funder,
      rider: b.rider,
      merchant: b.merchant,
      platform: b.platform,
      token: b.token,
      split: { rider: b.split.rider, merchant: b.split.merchant, platform: b.split.platform },
      codeHash,
      timeoutLedger: b.timeoutLedger,
      status: "created",
      package: typeof b.package === "string" ? b.package : undefined,
      receiverContact: typeof b.receiverContact === "string" ? b.receiverContact : undefined,
      createdAt: new Date().toISOString(),
    };
    await store.create(delivery);

    // Build the code payload — returned once, never persisted.
    const preimageB64url = toB64url(preimage);
    const payload = qrPayload(id, preimageB64url);
    const qr = await qrDataUrl(payload);
    await channel.send(id, delivery.receiverContact, payload);

    return res.status(201).json({
      delivery,
      onchain: {
        delivery_id: id,
        funder: delivery.funder,
        rider: delivery.rider,
        merchant: delivery.merchant,
        platform: delivery.platform,
        token: delivery.token,
        split: delivery.split,
        code_hash: codeHash,
        timeout_ledger: delivery.timeoutLedger,
      },
      code: {
        preimageHex: toHex(preimage),
        preimageB64url,
        qrPayload: payload,
        qrDataUrl: qr,
      },
      notice: "The `code` block is returned once and is NOT stored. Deliver it to the receiver.",
    });
  });

  app.get("/deliveries", async (_req: Request, res: Response) => {
    res.json({ deliveries: await store.list() });
  });

  app.get("/deliveries/:id", async (req: Request, res: Response) => {
    const d = await store.get(req.params.id);
    if (!d) return res.status(404).json({ error: "not found" });
    res.json({ delivery: d });
  });

  // Pre-check a scanned code against the stored hash before spending a tx on-chain.
  // This reveals nothing: the caller already holds the preimage.
  app.post("/deliveries/:id/verify", async (req: Request, res: Response) => {
    const d = await store.get(req.params.id);
    if (!d) return res.status(404).json({ error: "not found" });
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

  // Mirror on-chain status for UX. In production a chain watcher drives this;
  // for MVP the frontend reports it after each signed action.
  app.patch("/deliveries/:id/status", async (req: Request, res: Response) => {
    const status = (req.body ?? {}).status;
    if (!STATUSES.includes(status)) {
      return res.status(400).json({ error: `status must be one of ${STATUSES.join(", ")}` });
    }
    const d = await store.setStatus(req.params.id, status);
    if (!d) return res.status(404).json({ error: "not found" });
    res.json({ delivery: d });
  });

  return app;
}
