import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  ServiceUnavailableException,
} from "@nestjs/common";
import {
  Address,
  Contract,
  Networks,
  StrKey,
  TransactionBuilder,
  BASE_FEE,
  rpc,
  xdr,
  nativeToScVal,
  scValToNative,
  Transaction,
} from "@stellar/stellar-sdk";
import type { Delivery, Status } from "@prisma/client";
import type { Actor } from "./auth";
import type { Split } from "./types";
import { decodePreimageInput, verifyPreimage } from "./crypto";

export function configuration(env = process.env) {
  const {
    STELLAR_ESCROW: contract,
    STELLAR_TOKEN: token,
    STELLAR_PLATFORM: platform,
    STELLAR_ADMIN: admin,
  } = env;
  if (!contract && !token && !platform && !admin) return null;
  if (
    !contract ||
    !token ||
    !platform ||
    !admin ||
    !StrKey.isValidContract(contract) ||
    !StrKey.isValidContract(token) ||
    platform === admin ||
    contract === token ||
    !StrKey.isValidEd25519PublicKey(platform) ||
    !StrKey.isValidEd25519PublicKey(admin)
  )
    throw Error("Invalid or incomplete Stellar testnet configuration");
  return { contract, token, platform, admin };
}
export type Config = NonNullable<ReturnType<typeof configuration>>;
export const config = configuration();
export const network = Networks.TESTNET;
export const server = new rpc.Server("https://soroban-testnet.stellar.org", {
  timeout: 10000,
});
const V = xdr.ScVal;
const bytes = (hex: string) => V.scvBytes(Buffer.from(hex, "hex"));
const symbol = (s: string) => V.scvSymbol(s);
const variant = (name: string) => V.scvVec([symbol(name)]);
export function terms(d: Delivery) {
  const split = d.split as unknown as Split;
  return {
    funder: new Address(d.funder).toScVal(),
    rider: new Address(d.rider).toScVal(),
    merchant: new Address(d.merchant).toScVal(),
    platform: new Address(d.platform).toScVal(),
    token: new Address(d.token).toScVal(),
    split: V.scvMap(
      (["merchant", "platform", "rider"] as const).map(
        (k) =>
          new xdr.ScMapEntry({
            key: symbol(k),
            val: nativeToScVal(BigInt(split[k]), { type: "i128" }),
          }),
      ),
    ),
    code_hash: bytes(d.codeHash),
    timeout_ledger: V.scvU32(Number(d.timeoutLedger)),
  };
}
export function matchRecord(d: Delivery, value: xdr.ScVal): Status {
  if (value.type !== "scvMap") throw new ConflictException();
  const fields = new Map(
    value.map?.map((e) => [String(scValToNative(e.key)), e.val]),
  );
  for (const [key, expected] of Object.entries(terms(d))) {
    if (fields.get(key)?.toXDR("base64") !== expected.toXDR("base64"))
      throw new ConflictException("Contract terms differ from the delivery");
  }
  const states = {
    Pending: "created",
    Funded: "funded",
    Released: "released",
    Refunded: "refunded",
    Disputed: "disputed",
  } as const;
  for (const [key, state] of Object.entries(states))
    if (fields.get("status")?.toXDR("base64") === variant(key).toXDR("base64"))
      return state;
  throw new ConflictException("Unknown escrow state");
}
export function deliveryKey(address: string, id: string) {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Contract(address).address().toScAddress(),
      key: V.scvVec([symbol("Delivery"), bytes(id)]),
      durability: xdr.ContractDataDurability.persistent,
    }),
  );
}
export async function readLedger(d: Delivery, c: Config, client = server) {
  if (
    d.escrowContract !== c.contract ||
    d.platform !== c.platform ||
    d.token !== c.token
  )
    throw new ConflictException("Wrong escrow configuration");
  const key = deliveryKey(c.contract, d.id);
  const { entries, latestLedger } = await client.getLedgerEntries(key);
  const entry = entries[0];
  if (!entry && (d.registered || d.status !== "created"))
    throw new ConflictException("Previously registered escrow unavailable");
  if (entry && entry.key.toXDR("base64") !== key.toXDR("base64"))
    throw new ConflictException();
  let status: Status = "created";
  if (entry) {
    const data = entry.val;
    if (data.type !== "contractData") throw new ConflictException();
    status = matchRecord(d, data.contractData.val);
  }
  if (
    latestLedger < (d.checkedLedger ?? 0) ||
    (["released", "refunded"].includes(d.status) && status !== d.status) ||
    (d.status !== "created" && status === "created") ||
    (d.status === "disputed" && status === "funded")
  )
    throw new ConflictException("Stale escrow read");
  return { registered: !!entry, status, checkedLedger: latestLedger };
}
export function invocation(
  d: Delivery,
  c: Config,
  actor: Actor,
  action: string,
  code?: string,
) {
  const contract = new Contract(c.contract);
  const id = bytes(d.id);
  const owner =
    actor.id === d.ownerId &&
    actor.role === "USER" &&
    actor.wallet === d.funder;
  const rider =
    actor.id === d.riderId &&
    actor.role === "RIDER" &&
    actor.wallet === d.rider;
  const admin = actor.role === "ADMIN";
  const signer = admin ? c.admin : rider ? d.rider : d.funder;
  const expired = BigInt(d.checkedLedger ?? 0) > d.timeoutLedger;
  if (
    action === "fund" &&
    owner &&
    d.registered &&
    d.status === "created" &&
    !expired
  )
    return { signer, operation: contract.call("fund", id) };
  if (
    action === "confirm" &&
    rider &&
    d.status === "funded" &&
    d.stage === "IN_TRANSIT" &&
    !expired
  ) {
    const preimage =
      typeof code === "string" ? decodePreimageInput(code) : Buffer.alloc(0);
    if (preimage.length !== 16 || !verifyPreimage(preimage, d.codeHash))
      throw new BadRequestException("Incorrect receiver code");
    return {
      signer,
      operation: contract.call("confirm_delivery", id, V.scvBytes(preimage)),
    };
  }
  if (
    action === "timeout" &&
    (owner || admin || rider) &&
    d.status === "funded" &&
    expired
  )
    return { signer, operation: contract.call("timeout", id) };
  if (
    admin &&
    d.status === "disputed" &&
    (action === "release" || action === "refund")
  )
    return {
      signer,
      operation: contract.call(
        "resolve",
        id,
        variant(action === "release" ? "Release" : "Refund"),
      ),
    };
  throw new ForbiddenException("Check wallet, role, expiry and delivery state");
}
export async function prepare(
  call: ReturnType<typeof invocation>,
  client = server,
) {
  const source = await client.getAccount(call.signer);
  const tx = new TransactionBuilder(source, {
    networkPassphrase: network,
    fee: BASE_FEE,
  })
    .addOperation(call.operation)
    .setTimeout(180)
    .build();
  const prepared = await client.prepareTransaction(tx);
  if (BigInt(prepared.fee) > 10000000n)
    throw new ConflictException("Fee exceeds the 1 XLM test limit");
  return prepared;
}
export function enabled() {
  if (!config)
    throw new ServiceUnavailableException("Testnet is not configured");
  return config;
}
