import { it, expect } from "vitest";
import { contractMessage } from "./errors";
it("maps all ten contract errors without echoing the RPC envelope", () => {
  const expected = [
    "already initialized",
    "not initialized",
    "already exists",
    "not found",
    "changed state",
    "amount",
    "code",
    "timeout",
    "Empty",
    "validation",
  ];
  expected.forEach((word, i) => {
    const msg = contractMessage(
      new Error(
        "simulation: Error(Contract, #" + (i + 1) + ") sensitive payload",
      ),
    );
    expect(msg).toContain(word);
    expect(msg).not.toContain("sensitive");
  });
  expect(contractMessage("Error(Contract, #11)")).toBeUndefined();
});

it("does not confuse a token balance failure with a batch mismatch", () => {
  const e = new Error("Error(Contract, #10) sensitive payload");
  expect(contractMessage(e, "fund")).toContain("USDC balance");
  expect(contractMessage(e, "fund")).not.toMatch(/batch|sensitive/i);
  expect(contractMessage(e, "fund_batch")).toContain(
    "USDC balance, funder and token",
  );
  expect(contractMessage(e, "confirm")).not.toMatch(/batch|sensitive/i);
});
