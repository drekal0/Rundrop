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
    "mismatch",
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
