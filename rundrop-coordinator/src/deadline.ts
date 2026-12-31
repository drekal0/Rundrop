import {
  BadRequestException,
  ServiceUnavailableException,
} from "@nestjs/common";
import { server } from "./stellar";

export const HOURS = [6, 12, 24] as const;
export const DEFAULT_HOURS = 24;
const LEDGERS_PER_HOUR = 720;
export function parseHours(input: unknown = DEFAULT_HOURS) {
  if (typeof input !== "number" || !HOURS.some((h) => h === input))
    throw new BadRequestException("deadlineHours must be 6, 12 or 24");
  return input;
}
export async function deadline(
  input: unknown,
  latest = async () => (await server.getLatestLedger()).sequence,
) {
  const deadlineHours = parseHours(input);
  try {
    const sequence = await latest();
    const timeoutLedger = sequence + deadlineHours * LEDGERS_PER_HOUR;
    if (
      !Number.isSafeInteger(sequence) ||
      sequence <= 0 ||
      timeoutLedger > 4294967295
    )
      throw Error();
    const now = Date.now();
    return {
      deadlineHours,
      timeoutLedger,
      createdAt: new Date(now).toISOString(),
      estimatedDeadlineAt: new Date(
        now + deadlineHours * 3600000,
      ).toISOString(),
    };
  } catch {
    throw new ServiceUnavailableException(
      "Latest Stellar ledger unavailable. Retry creation later.",
    );
  }
}
