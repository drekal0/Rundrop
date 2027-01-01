const messages = [
  "Contract already initialized",
  "Contract is not initialized",
  "Delivery already exists",
  "Delivery was not found",
  "Delivery has already changed state",
  "Invalid payout amount",
  "That code did not match",
  "The timeout ledger has not passed",
  "Empty funding batch",
  "Batch funder or token mismatch",
];
export function contractMessage(error: unknown) {
  const match = /Error\(Contract,\s*#(10|[1-9])\)/.exec(String(error));
  return match ? messages[Number(match[1]) - 1] : undefined;
}
