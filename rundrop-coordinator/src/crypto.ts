import { randomBytes, createHash } from "node:crypto";

/**
 * The delivery code is a 128-bit high-entropy preimage. A short human code with a
 * public on-chain hash would be brute-forceable, so the on-chain secret is always
 * these full 16 bytes. Everything hashes the RAW BYTES — the contract computes
 * sha256 over the same 16 bytes, so we must too (never over the hex/base64 text).
 */
export const PREIMAGE_BYTES = 16;

export function generatePreimage(): Buffer {
  return randomBytes(PREIMAGE_BYTES);
}

export function hashPreimage(preimage: Buffer): Buffer {
  return createHash("sha256").update(preimage).digest(); // 32 bytes
}

/** Constant-work check that a preimage matches a stored code hash (hex). */
export function verifyPreimage(preimage: Buffer, codeHashHex: string): boolean {
  return hashPreimage(preimage).toString("hex") === codeHashHex.toLowerCase();
}

// --- wire encodings (all decode back to the exact same bytes) ---

export const toHex = (b: Buffer): string => b.toString("hex");
export const fromHex = (h: string): Buffer => Buffer.from(h, "hex");
export const toB64url = (b: Buffer): string => b.toString("base64url");
export const fromB64url = (s: string): Buffer => Buffer.from(s, "base64url");

/**
 * Decode a preimage supplied by a rider app. Accepts a raw hex/base64url string
 * or a full QR payload ("rundrop:<id>:<preimageB64url>"), and returns the bytes.
 */
export function decodePreimageInput(input: string): Buffer {
  let s = input.trim();
  if (s.startsWith("rundrop:")) {
    const parts = s.split(":");
    s = parts[parts.length - 1];
  }
  // 32 hex chars = 16 bytes; otherwise treat as base64url.
  if (/^[0-9a-fA-F]{32}$/.test(s)) return fromHex(s);
  return fromB64url(s);
}
