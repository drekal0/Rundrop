/**
 * Types shared with the Soroban contract and (eventually) the frontend.
 *
 * Amounts are decimal STRINGS of stroops (i128-safe). USDC has 7 decimals, so
 * "24_0000000" stroops = 24 USDC. Never use JS `number` for on-chain amounts —
 * it silently loses precision past 2^53.
 */

export interface Split {
  rider: string;
  merchant: string;
  platform: string;
}

export type DeliveryStatus =
  | "created" // registered off-chain; create_delivery may or may not be on-chain yet
  | "funded" // USDC locked in the contract
  | "released" // code confirmed, split paid
  | "refunded" // unwound to the funder
  | "disputed"; // timed out, locked for admin resolution

/** Public view of a delivery. NOTE: there is deliberately no preimage field. */
export interface Delivery {
  id: string; // 32-byte hex — the contract delivery_id
  funder: string;
  rider: string;
  merchant: string;
  platform: string;
  token: string; // USDC Stellar Asset Contract address
  split: Split;
  codeHash: string; // 32-byte hex = sha256(preimage). Public — safe to store/expose.
  timeoutLedger: number;
  status: DeliveryStatus;
  pickup?: string;
  dropoff?: string;
  stage?: import("@prisma/client").Stage;
  package?: string; // free-form off-chain metadata (contents, address label…)
  receiverContact?: string; // WHERE the code was sent, never the code itself
  createdAt: string;
  fundedAt?: string;
  settledAt?: string;
}

/** Exact argument shape for the contract's `create_delivery`. */
export interface CreateDeliveryArgs {
  delivery_id: string; // hex
  funder: string;
  rider: string;
  merchant: string;
  platform: string;
  token: string;
  split: Split;
  code_hash: string; // hex
  timeout_ledger: number;
}

/**
 * The delivery code, returned exactly ONCE at creation time so the caller can
 * hand it to the receiver. The coordinator does not persist any of this.
 *
 * Wire rule: the preimage is 16 raw bytes. `preimageHex` / `preimageB64url`
 * encode those exact bytes; both the contract and this service hash the RAW
 * BYTES, never the encoded string. The rider app decodes back to bytes before
 * submitting `confirm_delivery`.
 */
export interface DeliveryCode {
  preimageHex: string;
  preimageB64url: string;
  qrPayload: string; // "rundrop:<id>:<preimageB64url>"
  qrDataUrl: string; // PNG data URL of qrPayload
}
