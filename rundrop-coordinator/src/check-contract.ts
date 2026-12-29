import "dotenv/config";
import {
  contract,
  Contract,
  scValToNative,
  Networks,
} from "@stellar/stellar-sdk";
import { server } from "./stellar";

export const publishedContract =
  "CBEPKUUEOSRWYGB3J3UMEJ3C45JUSV3VZBOFUTGETFLGRI5WPRG2AOP7";

// Read-only deployment check. No account credentials or transaction submission.
export function check() {
  if (
    !process.env.STELLAR_ESCROW ||
    process.env.STELLAR_ESCROW === publishedContract
  )
    throw Error("New event-enabled escrow required");
  return inspect(process.env.STELLAR_ESCROW, process.env.STELLAR_ADMIN);
}
async function inspect(address: string, expectedAdmin?: string) {
  const network = await server.getNetwork();
  if (network.passphrase !== Networks.TESTNET)
    throw Error("Unexpected network");
  const { entries, latestLedger } = await server.getLedgerEntries(
    new Contract(address).getFootprint(),
  );
  const entry = entries[0]?.val;
  if (
    entry?.type !== "contractData" ||
    entry.contractData.val.type !== "scvContractInstance"
  )
    throw Error("Escrow not available");
  const storage = entry.contractData.val.instance.storage;
  const adminEntry = storage?.find(
    (p) => JSON.stringify(scValToNative(p.key)) === '["Admin"]',
  );
  if (!adminEntry) throw Error("Escrow is uninitialized");
  const admin = scValToNative(adminEntry.val);
  if (expectedAdmin && expectedAdmin !== admin)
    throw Error("Configured administrator differs from contract");
  const wasm = await server.getContractWasmByContractId(address);
  const spec = contract.Spec.fromWasm(wasm);
  const expected = {
    create_delivery:
      "delivery_id,funder,rider,merchant,platform,token,split,code_hash,timeout_ledger",
    fund: "delivery_id",
    cancel: "delivery_id",
    get_admin: "",
    confirm_delivery: "delivery_id,preimage",
    timeout: "delivery_id",
    resolve: "delivery_id,outcome",
    get_delivery: "delivery_id",
  };
  for (const [name, args] of Object.entries(expected)) {
    const fn = spec.funcs().find((f) => String(f.name) === name);
    if (!fn || fn.inputs.map((i) => String(i.name)).join(",") !== args)
      throw Error("Unexpected contract interface: " + name);
  }
  return {
    address,
    admin,
    latestLedger,
    methods: Object.keys(expected),
    batchFunding: spec.funcs().some((f) => String(f.name) === "fund_batch"),
    declaredEvents: spec.events().map((e) => String(e.name)),
  };
}

if (require.main === module) {
  const probe = check();
  probe
    .then((result) => console.log(JSON.stringify(result, null, 2)))
    .catch((e) => {
      console.error(e.message);
      process.exitCode = 1;
    });
}
