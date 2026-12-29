export function feeBps() {
  const raw = process.env.PLATFORM_FEE_BPS;
  if (raw === undefined && !process.env.STELLAR_ESCROW) return 0;
  if (
    !raw ||
    !/^\d{1,5}$/.test(raw) ||
    Number(raw) > 10000 ||
    (process.env.STELLAR_ESCROW && Number(raw) === 0)
  )
    throw Error("Set PLATFORM_FEE_BPS before enabling escrow");
  return Number(raw);
}
