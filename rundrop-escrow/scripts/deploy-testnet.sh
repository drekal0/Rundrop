#!/usr/bin/env bash
# Deploys the escrow contract and a test USDC token to Stellar testnet, then runs a
# sample settlement so there is a transaction showing the events.
#
# Needs the Stellar CLI and Rust with the wasm32v1-none target.
# Keys are created on first run and reused after that. They stay in the Stellar CLI's
# own config folder. Only public addresses are written to deployments/testnet.json.
set -euo pipefail
cd "$(dirname "$0")/.."

export STELLAR_NETWORK=testnet
# The most to bid per transaction, in stroops (0.1 test XLM). The CLI default of 100 is
# refused when testnet is busy.
export STELLAR_INCLUSION_FEE="${STELLAR_INCLUSION_FEE:-1000000}"
OUT=deployments/testnet.json
LOG=$(mktemp)
trap 'rm -f "$LOG"' EXIT

step() { printf '\n==> %s\n' "$*" >&2; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }
address() { stellar keys address "$1"; }

# Runs a Stellar CLI command, prints its result, and stores the transaction hash in TX.
TX=
send() {
  local result
  if ! result=$("$@" 2>"$LOG"); then
    cat "$LOG" >&2
    die "failed: $*"
  fi
  TX=$(sed -nE 's/.*Signing transaction: ([0-9a-f]{64}).*/\1/p' "$LOG" | tail -1)
  RESULT=$result
}

invoke() { # invoke <signer> <function and args...>
  local signer=$1
  shift
  send stellar contract invoke --id "$CONTRACT" --source "$signer" --send yes -- "$@"
}

# Writes everything known so far. Called after each step from the token setup onwards, so
# a dropped connection doesn't lose the details of a contract that is already live.
SAMPLES=
save() { # save [<name> <transaction hash>]
  if [[ $# -eq 2 ]]; then
    SAMPLES+="${SAMPLES:+,}"$'\n'"    \"$1\": \"$2\""
  fi
  mkdir -p deployments
  cat >"$OUT" <<JSON
{
  "network": "testnet",
  "contract": "$CONTRACT",
  "wasmSha256": "$(sha256sum "$WASM" | cut -d' ' -f1)",
  "admin": "$(address rundrop-admin)",
  "platform": "$(address rundrop-platform)",
  "testUsdc": {
    "asset": "$ASSET",
    "contract": "$TOKEN"
  },
  "sampleTransactions": {${SAMPLES}
  }
}
JSON
}

command -v stellar >/dev/null || die "install the Stellar CLI first: https://developers.stellar.org/docs/tools/cli"
if [[ -e $OUT && ${1:-} != --force ]]; then
  die "$OUT already exists. Use --force to deploy a new contract."
fi

step "Preparing accounts"
for name in admin issuer funder rider merchant platform; do
  key=rundrop-$name
  if ! stellar keys address "$key" >/dev/null 2>&1; then
    stellar keys generate "$key" >&2
  fi
  # Friendbot refuses an account that is already funded, so a failure here is fine.
  # An account that really has no funds makes the next step that uses it fail.
  stellar keys fund "$key" >/dev/null 2>&1 || true
done
ASSET="USDC:$(address rundrop-issuer)"

step "Building and deploying the contract"
stellar contract build --locked >&2
WASM=target/wasm32v1-none/release/rundrop_escrow.wasm
send stellar contract deploy --wasm "$WASM" --source rundrop-admin
CONTRACT=$RESULT
invoke rundrop-admin init --admin "$(address rundrop-admin)"

# init needs no signature, so make sure nobody else got there first.
send stellar contract invoke --id "$CONTRACT" --source rundrop-admin --send no -- get_admin
[[ $RESULT == "\"$(address rundrop-admin)\"" ]] || die "unexpected admin: $RESULT"

step "Setting up test USDC"
TOKEN=$(stellar contract id asset --asset "$ASSET")
if ! stellar contract invoke --id "$TOKEN" --source rundrop-admin --send no -- symbol >/dev/null 2>&1; then
  send stellar contract asset deploy --asset "$ASSET" --source rundrop-issuer
fi
for name in funder rider merchant platform; do
  send stellar tx new change-trust --source "rundrop-$name" --line "$ASSET"
done
send stellar contract invoke --id "$TOKEN" --source rundrop-issuer --send yes -- \
  mint --to "$(address rundrop-funder)" --amount 1000000000

save

step "Running a sample settlement"
LEDGER=$(stellar ledger latest --output json | grep -oE '"sequence": *[0-9]+' | grep -oE '[0-9]+')
IDS=()
CODES=()
for _ in 1 2; do
  id=$(openssl rand -hex 32)
  code=$(openssl rand -hex 16)
  # Hash the 16 raw bytes, not the hex text.
  hash=$(printf '%b' "$(sed 's/../\\x&/g' <<<"$code")" | sha256sum | cut -d' ' -f1)
  invoke rundrop-admin create_delivery --delivery_id "$id" \
    --funder "$(address rundrop-funder)" --rider "$(address rundrop-rider)" \
    --merchant "$(address rundrop-merchant)" --platform "$(address rundrop-platform)" \
    --token "$TOKEN" --code_hash "$hash" --timeout_ledger "$((LEDGER + 17280))" \
    --split '{"rider":"240000000","merchant":"32000000","platform":"8000000"}'
  IDS+=("$id")
  CODES+=("$code")
done
save createDelivery "$TX"
invoke rundrop-funder fund_batch --delivery_ids "[\"${IDS[0]}\",\"${IDS[1]}\"]"
save fundBatch "$TX"
invoke rundrop-rider confirm_delivery --delivery_id "${IDS[0]}" --preimage "${CODES[0]}"
save confirmDelivery "$TX"
invoke rundrop-funder cancel --delivery_id "${IDS[1]}"
save cancel "$TX"

step "Done. Public details are in rundrop-escrow/$OUT"
cat "$OUT"
