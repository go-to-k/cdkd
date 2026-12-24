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

STACK="CdkdGlobalTableKeySchemaReplace"
TABLE="CdkdGlobalTableKeySchemaReplace"
WITNESS="/cdkd-integ/globaltable-keyschema-replace/witness"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
LOG_DIR="$(mktemp -d)"

cleanup() {
  echo "==> Cleanup"
  set +eu
  [ -x "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  aws dynamodb delete-table --table-name "${TABLE}" --region "${REGION}" >/dev/null 2>&1 || true
  aws ssm delete-parameter --name "${WITNESS}" --region "${REGION}" >/dev/null 2>&1 || true
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first" >&2; exit 1; }
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"; cleanup
aws dynamodb wait table-not-exists --table-name "${TABLE}" --region "${REGION}"

key_schema() {
  aws dynamodb describe-table --table-name "${TABLE}" --region "${REGION}" \
    --query "join(',', Table.KeySchema[].AttributeName)" --output text
}

witness() {
  aws ssm get-parameter --name "${WITNESS}" --region "${REGION}" --query Parameter.Value --output text
}
assert_witness() { # usage: assert_witness <expected> <phase>
  local value
  value="$(witness)"
  [ "${value}" = "$1" ] || { echo "FAIL: $2: the witness parameter is '${value}', expected '$1'" >&2; exit 1; }
  # A rolled-back change restores the value but not the version.
  local version
  version="$(aws ssm get-parameter --name "${WITNESS}" --region "${REGION}" --query Parameter.Version --output text)" || return 1
  [ "${version}" = "${1#v}" ] || { echo "FAIL: $2: the witness parameter was written (version ${version})" >&2; exit 1; }
}

# CDKD_TEST_UPDATE=sk must stay a literal so the mode-gate fence can read it.
deploy_refused() {
  local log="$1" expected="$2" phase="$3"
  shift 3
  if CDKD_TEST_UPDATE=sk node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes "$@" >"${log}" 2>&1; then
    cat "${log}" >&2
    echo "FAIL: ${phase}: the deploy succeeded, expected a refusal" >&2
    exit 1
  fi
  if ! grep -qF -- "${expected}" "${log}"; then
    cat "${log}" >&2
    echo "FAIL: ${phase}: the refusal does not say '${expected}'" >&2
    exit 1
  fi
  echo "    OK: ${phase} refused: ${expected}"
}

echo "==> Phase 1: deploy (pk only) and seed one item"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
[ "$(key_schema)" = "pk" ] || { echo "FAIL: Phase 1: KeySchema is '$(key_schema)', expected 'pk'" >&2; exit 1; }
aws dynamodb put-item --table-name "${TABLE}" --region "${REGION}" --item '{"pk":{"S":"seed"}}'

echo "==> Phase 2: validate reports the key change, and a deploy with no flags changes nothing"
if CDKD_TEST_UPDATE=sk node "${LOCAL_DIST}" validate "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" >"${LOG_DIR}/validate.log" 2>&1; then
  cat "${LOG_DIR}/validate.log" >&2
  echo "FAIL: Phase 2: cdkd validate passed a key change the deploy refuses" >&2
  exit 1
fi
grep -qF -- "KeySchema cannot be changed this way on an existing resource" "${LOG_DIR}/validate.log" \
  || { cat "${LOG_DIR}/validate.log" >&2; echo "FAIL: Phase 2: cdkd validate does not name KeySchema" >&2; exit 1; }
deploy_refused "${LOG_DIR}/phase2.log" \
  "KeySchema cannot be changed this way on an existing resource" "Phase 2"
assert_witness v1 "Phase 2"
grep -qF -- "--replace --force-stateful-recreation" "${LOG_DIR}/phase2.log" \
  || { cat "${LOG_DIR}/phase2.log" >&2; echo "FAIL: Phase 2: the refusal does not name the replace flags" >&2; exit 1; }
[ "$(key_schema)" = "pk" ] || { echo "FAIL: Phase 2: KeySchema changed to '$(key_schema)' on a refused deploy" >&2; exit 1; }
SEED="$(aws dynamodb get-item --table-name "${TABLE}" --region "${REGION}" \
  --key '{"pk":{"S":"seed"}}' --query 'Item.pk.S' --output text)"
[ "${SEED}" = "seed" ] || { echo "FAIL: Phase 2: the seeded item is gone after a refused deploy (got '${SEED}')" >&2; exit 1; }
echo "    OK: table and item untouched"

echo "==> Phase 3: --replace alone is refused by the stateful guard"
deploy_refused "${LOG_DIR}/phase3.log" \
  "Re-run with --force-stateful-recreation to confirm the data loss" "Phase 3" --replace
[ "$(key_schema)" = "pk" ] || { echo "FAIL: Phase 3: KeySchema changed to '$(key_schema)' without --force-stateful-recreation" >&2; exit 1; }
echo "    OK: table untouched"

assert_witness v1 "Phase 3"

echo "==> Phase 4: --replace --force-stateful-recreation replaces the table"
CDKD_TEST_UPDATE=sk node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --yes --replace --force-stateful-recreation 2>&1 | tee "${LOG_DIR}/phase4.log"
PHASE4_ROW="$(sed -E 's/\x1b\[[0-9;]*m//g' "${LOG_DIR}/phase4.log" | grep -F 'TableCD117FA1 (AWS::DynamoDB::GlobalTable)' | grep -F '✓' || true)"
case "${PHASE4_ROW}" in
  *replaced*) echo "    OK: Phase 4 row: ${PHASE4_ROW}" ;;
  '') echo "FAIL: Phase 4: no result row for TableCD117FA1 in the deploy output" >&2; exit 1 ;;
  *) echo "FAIL: Phase 4: the replacement's row does not say replaced: ${PHASE4_ROW}" >&2; exit 1 ;;
esac
[ "$(key_schema)" = "pk,sk" ] || { echo "FAIL: Phase 4: KeySchema is '$(key_schema)', expected 'pk,sk'" >&2; exit 1; }
RECORDED="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | node -e '
  let s = ""; process.stdin.on("data", (c) => (s += c)).on("end", () => {
    const r = JSON.parse(s).resources.TableCD117FA1;
    if (!r) { console.log("<no record>"); return; }
    console.log((r.properties.KeySchema ?? []).map((k) => k.AttributeName).join(","));
  });')"
[ "${RECORDED}" = "pk,sk" ] || { echo "FAIL: Phase 4: state records KeySchema '${RECORDED}', expected 'pk,sk'" >&2; exit 1; }
assert_witness v2 "Phase 4"
echo "    OK: replaced; AWS and state both hold pk,sk"

echo "==> Phase 5: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
aws dynamodb wait table-not-exists --table-name "${TABLE}" --region "${REGION}"
assert_gone "table ${TABLE} remains" aws dynamodb describe-table --table-name "${TABLE}" --region "${REGION}"
assert_gone "parameter ${WITNESS} remains" aws ssm get-parameter --name "${WITNESS}" --region "${REGION}"
assert_gone "state remains" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: table and state gone"
trap - EXIT INT TERM
rm -rf "${LOG_DIR}"
echo ""
echo "==> globaltable-keyschema-replace test passed"
