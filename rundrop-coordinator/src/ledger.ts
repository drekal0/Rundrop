/**
 * Stellar closes a ledger roughly every 5 seconds. The contract's timeout is an
 * absolute ledger sequence, so we convert a human duration into a target ledger.
 * Pure and offline; pass in the current ledger (read from Horizon/RPC upstream).
 */
export const SECONDS_PER_LEDGER = 5;

export function ledgerFromSeconds(currentLedger: number, seconds: number): number {
  return currentLedger + Math.ceil(seconds / SECONDS_PER_LEDGER);
}
