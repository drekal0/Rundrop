import { describe, it, expect } from "vitest";
import {
  generatePreimage,
  hashPreimage,
  verifyPreimage,
  decodePreimageInput,
  toHex,
  toB64url,
  PREIMAGE_BYTES,
} from "./crypto";

describe("crypto", () => {
  it("generates 128-bit preimages that differ", () => {
    const a = generatePreimage();
    const b = generatePreimage();
    expect(a.length).toBe(PREIMAGE_BYTES);
    expect(a.equals(b)).toBe(false);
  });

  it("hashes to 32 bytes and verifies round-trip", () => {
    const p = generatePreimage();
    const h = hashPreimage(p);
    expect(h.length).toBe(32);
    expect(verifyPreimage(p, toHex(h))).toBe(true);
    expect(verifyPreimage(generatePreimage(), toHex(h))).toBe(false);
  });

  // Cross-stack vector: the SAME 16 bytes hashed here must equal what the Soroban
  // contract's env.crypto().sha256 produces (asserted in the contract's test.rs).
  // This is the guard against the "hashed the hex string, not the bytes" bug.
  it("matches the contract's sha256 over the raw bytes", () => {
    const preimage = Buffer.from(Array.from({ length: 16 }, (_, i) => i)); // 00..0f
    expect(toHex(hashPreimage(preimage))).toBe(
      "be45cb2605bf36bebde684841a28f0fd43c69850a3dce5fedba69928ee3a8991",
    );
  });

  it("decodes hex, base64url, and full QR payloads to identical bytes", () => {
    const p = generatePreimage();
    const hex = toHex(p);
    const b64 = toB64url(p);
    const payload = `rundrop:deadbeef:${b64}`;
    expect(decodePreimageInput(hex).equals(p)).toBe(true);
    expect(decodePreimageInput(b64).equals(p)).toBe(true);
    expect(decodePreimageInput(payload).equals(p)).toBe(true);
  });
});
