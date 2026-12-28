import "dotenv/config";
import {
  Asset,
  contract,
  Contract,
  scValToNative,
  Networks,
} from "@stellar/stellar-sdk";
import { deliveryKey, server } from "./stellar";

export const publishedContract =
  "CBEPKUUEOSRWYGB3J3UMEJ3C45JUSV3VZBOFUTGETFLGRI5WPRG2AOP7";

// Read-only deployment check. No account credentials or transaction submission.
export function check() {
  return inspect(
    process.env.STELLAR_ESCROW || publishedContract,
    process.env.STELLAR_ADMIN,
  );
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

// The public transaction linked from docs/index.html confirms delivery 3.
// Keep this fixture independent of all application accounts and write settings.
export async function demo() {
  const deployment = await inspect(publishedContract);
  const id = "3".padStart(64, "0");
  const key = deliveryKey(publishedContract, id);
  const { entries, latestLedger } = await server.getLedgerEntries(key);
  const entry = entries[0];
  if (
    !entry ||
    entry.key.toXDR("base64") !== key.toXDR("base64") ||
    entry.val.type !== "contractData"
  )
    throw Error("Demo delivery unavailable");
  const { status, split, token } = scValToNative(entry.val.contractData.val);
  if (
    status?.[0] !== "Released" ||
    split?.rider !== 240000000n ||
    split.merchant !== 32000000n ||
    split.platform !== 8000000n
  )
    throw Error("Unexpected demo record");
  return {
    network: "testnet",
    readOnly: true,
    contract: deployment.address,
    latestLedger,
    declaredEvents: deployment.declaredEvents,
    batchFunding: deployment.batchFunding,
    delivery: {
      id,
      status: "released",
      token,
      asset:
        token === Asset.native().contractId(Networks.TESTNET)
          ? "XLM"
          : "unverified",
      split: {
        rider: String(split.rider),
        merchant: String(split.merchant),
        platform: String(split.platform),
      },
    },
  };
}

if (require.main === module) {
  const probe = process.argv.includes("--demo") ? demo() : check();
  probe
    .then((result) => console.log(JSON.stringify(result, null, 2)))
    .catch((e) => {
      console.error(e.message);
      process.exitCode = 1;
    });
}
