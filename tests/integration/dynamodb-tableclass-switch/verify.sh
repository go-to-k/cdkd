#!/usr/bin/env bash

set -euo pipefail

gone_probe() { # usage: gone_probe aws <service> <read-verb> [args...]
  [ "${1:-}" = "aws" ] || { echo "FAIL: gone_probe: probe must start with aws (got: ${1:-<empty>})" >&2; exit 1; }
  local out
  if out="$("$@" 2>&1)"; then
    return 1
  fi
  if ! grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${out}"; then
    echo "FAIL: gone-probe undetermined ($*): ${out}" >&2
    exit 1
  fi
  return 0
}
assert_gone() { # usage: assert_gone "<leak description>" aws <service> <read-verb> [args...]
  local desc="$1"
  shift
  if ! gone_probe "$@"; then
    echo "FAIL: ${desc}" >&2
    exit 1
  fi
}

cd "$(dirname "$0")"

STACK="CdkdDynamodbTableclassSwitchExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  # Remove state only after a successful state destroy, or live resources are stranded.
  local destroy_rc=1
  if [ -n "${STATE_BUCKET:-}" ] && [ -f "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" \
      --yes \
      --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" >/dev/null 2>&1
    destroy_rc=$?
  fi
  if [ -n "${STATE_BUCKET:-}" ] && [ "${destroy_rc}" -eq 0 ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  set -eu
}

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET env var is required" >&2
  exit 1
fi

if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: local binary not built at ${LOCAL_DIST} — run 'vp run build' from repo root first" >&2
  exit 1
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  npm install
fi

echo "==> Pre-run cleanup"
cleanup

table_name() { # usage: table_name <output key>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null |
    python3 -c 'import json,sys; s=json.load(sys.stdin); print(s["outputs"][sys.argv[1]])' "$1"
}

table_class() {
  # TableClassSummary is omitted for STANDARD tables. `|| return 1`: errexit is cleared inside $(
  # ).
  local cls
  cls="$(aws dynamodb describe-table --table-name "$1" --region "${REGION}" \
    --query 'Table.TableClassSummary.TableClass' --output text)" || return 1
  if [ "${cls}" = "None" ]; then
    echo "STANDARD"
  else
    echo "${cls}"
  fi
}

echo "==> Phase 1: deploy STANDARD table"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

TABLE="$(table_name TableName)"
echo "    table: ${TABLE}"
COMBINED="$(table_name CombinedTableName)"
echo "    combined table: ${COMBINED}"

INDEXED=()
for n in 1 2 3 4; do
  INDEXED+=("$(table_name "Indexed${n}Name")")
done
echo "    indexed tables: ${INDEXED[*]}"
indexed_shape() { # usage: indexed_shape <table>: billing mode (None = provisioned) and index count
  aws dynamodb describe-table --table-name "$1" --region "${REGION}" \
    --query '[Table.BillingModeSummary.BillingMode, length(Table.GlobalSecondaryIndexes)]' --output text | tr '\t' ' '
}
for name in "${INDEXED[@]}"; do
  PREMISE="$(table_class "${name}") $(indexed_shape "${name}")"
  case "${PREMISE}" in
    "STANDARD None 3" | "STANDARD PROVISIONED 3") ;;
    *) echo "FAIL: ${name} starts as '${PREMISE}', expected a provisioned STANDARD table with 3 indexes" >&2; exit 1 ;;
  esac
done

CLASS_P1="$(table_class "${TABLE}")"
echo "    AWS table class (Phase 1): ${CLASS_P1}"
if [ "${CLASS_P1}" != "STANDARD" ]; then
  echo "FAIL: expected STANDARD after Phase 1, got '${CLASS_P1}'" >&2
  exit 1
fi

echo "==> Phase 2: re-deploy as STANDARD_INFREQUENT_ACCESS (TableClass via UpdateTable)"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

CLASS_P2="$(table_class "${TABLE}")"
echo "    AWS table class (Phase 2): ${CLASS_P2}"
if [ "${CLASS_P2}" != "STANDARD_INFREQUENT_ACCESS" ]; then
  echo "FAIL: expected STANDARD_INFREQUENT_ACCESS after Phase 2 (TableClass switch silently dropped?), got '${CLASS_P2}'" >&2
  exit 1
fi
echo "    table class switched (reached AWS, not just cdkd state)"

CLASS_C2="$(table_class "${COMBINED}")"
BILLING_C2="$(aws dynamodb describe-table --table-name "${COMBINED}" --region "${REGION}" \
  --query '[Table.BillingModeSummary.BillingMode, Table.ProvisionedThroughput.ReadCapacityUnits, Table.ProvisionedThroughput.WriteCapacityUnits]' \
  --output text)"
echo "    combined table (Phase 2): class ${CLASS_C2}, billing ${BILLING_C2}"
if [ "${CLASS_C2}" != "STANDARD_INFREQUENT_ACCESS" ]; then
  echo "FAIL: expected the combined table at STANDARD_INFREQUENT_ACCESS after Phase 2, got '${CLASS_C2}'" >&2
  exit 1
fi
if [ "$(tr -s '[:space:]' ' ' <<<"${BILLING_C2}" | sed 's/ $//')" != "PROVISIONED 2 2" ]; then
  echo "FAIL: expected the combined table at PROVISIONED 2/2 after Phase 2, got '${BILLING_C2}'" >&2
  exit 1
fi
echo "    class switch and billing flip in one deploy both reached AWS"

for name in "${INDEXED[@]}"; do
  CLASS_I="$(table_class "${name}")"
  BILLING_I="$(aws dynamodb describe-table --table-name "${name}" --region "${REGION}" \
    --query 'Table.BillingModeSummary.BillingMode' --output text)"
  if [ "${CLASS_I} ${BILLING_I}" != "STANDARD_INFREQUENT_ACCESS PAY_PER_REQUEST" ]; then
    echo "FAIL: expected ${name} at STANDARD_INFREQUENT_ACCESS / PAY_PER_REQUEST after Phase 2, got '${CLASS_I} ${BILLING_I}'" >&2
    exit 1
  fi
done
echo "    global tables with indexes took the class switch and the billing flip in one deploy (#9051)"

echo "==> Phase 3: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

# Always enter the poll loop: a transient error on the first describe must not count as deleted.
for TABLE in "${TABLE}" "${COMBINED}" "${INDEXED[@]}"; do
table_gone=""
for attempt in $(seq 1 15); do
  STATUS="$(aws dynamodb describe-table --table-name "${TABLE}" --region "${REGION}" \
    --query 'Table.TableStatus' --output text 2>&1 || true)"
  if grep -q "ResourceNotFoundException" <<<"${STATUS}"; then
    table_gone="yes"
    break
  fi
  if [ "${STATUS}" != "DELETING" ]; then
    echo "    describe returned unexpected output (attempt ${attempt}/15): ${STATUS}"
  else
    echo "    table still DELETING (attempt ${attempt}/15), waiting..."
  fi
  sleep 4
done
if [ -z "${table_gone}" ]; then
  echo "FAIL: table ${TABLE} did not finish deleting within ~60s" >&2
  exit 1
fi
echo "    table ${TABLE} deleted"
done

assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    cdkd state removed"

echo "[verify] PASS — DynamoDB TableClass switch (STANDARD -> STANDARD_INFREQUENT_ACCESS) reaches AWS, and with a BillingMode flip in the same deploy, all 3 phases passed"
