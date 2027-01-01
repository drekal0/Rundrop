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
];
export function contractMessage(error: unknown, action?: string) {
  const match = /Error\(Contract,\s*#(10|[1-9])\)/.exec(String(error));
  // Error numbers are local to each contract. The nested asset transfer
  // can return #10 even when the escrow invocation is not a batch.
  if (match?.[1] === "10") {
    if (action === "fund")
      return "Funding failed. Check your available test USDC balance including the platform fee.";
    if (action === "fund_batch")
      return "Batch funding failed. Check your available test USDC balance, funder and token.";
    return "Token transfer or contract validation failed";
  }
  return match ? messages[Number(match[1]) - 1] : undefined;
}
