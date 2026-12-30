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

CDKD="node ../../../dist/cli.js"
AWS_REGION="${AWS_REGION:-us-east-1}"
ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
STATE_BUCKET="${STATE_BUCKET:-cdkd-state-${ACCOUNT_ID}}"
PRODUCER="CdkdImportValueProducer"
CONSUMER="CdkdImportValueConsumer"
FAILED_CONSUMER="CdkdImportValueFailedConsumer"
UNSENT_CONSUMER="CdkdImportValueUnsentConsumer"
STATE_KEY_PREFIX="cdkd"
PRODUCER_STATE_KEY="${STATE_KEY_PREFIX}/${PRODUCER}/${AWS_REGION}/state.json"
CONSUMER_STATE_KEY="${STATE_KEY_PREFIX}/${CONSUMER}/${AWS_REGION}/state.json"
FAILED_CONSUMER_STATE_KEY="${STATE_KEY_PREFIX}/${FAILED_CONSUMER}/${AWS_REGION}/state.json"
UNSENT_CONSUMER_STATE_KEY="${STATE_KEY_PREFIX}/${UNSENT_CONSUMER}/${AWS_REGION}/state.json"
INDEX_KEY="${STATE_KEY_PREFIX}/_index/${AWS_REGION}/exports.json"
PRODUCER_LOCK_KEY="${STATE_KEY_PREFIX}/${PRODUCER}/${AWS_REGION}/lock.json"

. ../cr-log-groups.sh

cleanup() {
  local rc=$?
  echo ""
  echo "==> Cleanup (errors during this block are tolerated)"
  if [[ -n "${PLANTED_LOCK:-}" ]]; then
    aws s3 rm "s3://${STATE_BUCKET}/${PRODUCER_LOCK_KEY}" >/dev/null 2>&1 || true
  fi
  local failed
  for failed in "${FAILED_CONSUMER}" "${UNSENT_CONSUMER}"; do
    CDKD_INTEG_FAILED_CONSUMER=1 ${CDKD} destroy "${failed}" --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" --force >/dev/null 2>&1 || true
  done
  ${CDKD} destroy ${CONSUMER} --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" --force >/dev/null 2>&1 || true
  ${CDKD} destroy ${PRODUCER} --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" --force >/dev/null 2>&1 || true
  sweep_stack_lambda_log_groups "${PRODUCER}" "${AWS_REGION}"
  [[ -n "${OUTPUTS_DIR:-}" ]] && rm -rf "${OUTPUTS_DIR}"
  exit ${rc}
}
echo "==> Installing fixture deps"
if [[ ! -d node_modules ]]; then
  vp install --prefer-offline
fi

echo "==> Pre-flight orphan scan"
assert_gone "producer state already exists: clean up first" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${PRODUCER_STATE_KEY}"
assert_gone "consumer state already exists: clean up first" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${CONSUMER_STATE_KEY}"
assert_gone "failed-consumer state already exists: clean up first" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${FAILED_CONSUMER_STATE_KEY}"
assert_gone "unsent-consumer state already exists: clean up first" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${UNSENT_CONSUMER_STATE_KEY}"
# Only now: the cleanup destroys these stacks, which must be this run's own.
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

echo ""
echo "==> Step 1: Deploy Producer + Consumer"
OUTPUTS_DIR=$(mktemp -d)
OUTPUTS_FILE="${OUTPUTS_DIR}/nested/outputs.json"
${CDKD} deploy --all --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" --outputs-file "${OUTPUTS_FILE}"

echo ""
echo "==> Step 1-outputs: Verify --outputs-file"
python3 - "${OUTPUTS_FILE}" "${PRODUCER}" "${CONSUMER}" <<'PY'
import json, sys
path, producer, consumer = sys.argv[1:4]
with open(path) as f:
    data = json.load(f)
# The consumer declares no outputs, so it gets no key (AWS CDK CLI parity).
if sorted(data) != [producer]:
    sys.exit(f"FAIL: outputs file keys {sorted(data)}, expected only {producer} ({consumer} has no outputs)")
arn = data[producer].get("IntegBucketArnOutput", "")
if not arn.startswith("arn:aws:s3:::"):
    sys.exit(f"FAIL: {producer}.IntegBucketArnOutput is {arn!r}, expected a bucket ARN")
print(f"    outputs file: {producer}.IntegBucketArnOutput = {arn}, no {consumer} key (✓)")
PY
rm -rf "${OUTPUTS_DIR}"

echo ""
echo "==> Step 1a: Verify consumer state.imports[] populated"
CONSUMER_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${CONSUMER_STATE_KEY}" - 2>/dev/null)
IMPORTS_COUNT=$(echo "${CONSUMER_STATE}" | python3 -c 'import sys, json; s = json.load(sys.stdin); print(len(s.get("imports", [])))')
if [[ "${IMPORTS_COUNT}" -lt 1 ]]; then
  echo "FAIL: consumer state has no imports[] entries (got ${IMPORTS_COUNT})"
  echo "${CONSUMER_STATE}" | python3 -m json.tool
  exit 1
fi
echo "    consumer state.imports[]: ${IMPORTS_COUNT} entries (✓)"
SCHEMA_V=$(echo "${CONSUMER_STATE}" | python3 -c 'import sys, json; print(json.load(sys.stdin)["version"])')
if [[ "${SCHEMA_V}" -lt 4 ]]; then
  echo "FAIL: consumer state schema version is ${SCHEMA_V}, expected >= 4 (imports[] supported since v4)"
  exit 1
fi
echo "    consumer state schema version: ${SCHEMA_V} (✓)"

echo ""
echo "==> Step 1b: Verify exports index file exists"
INDEX_BODY=$(aws s3 cp "s3://${STATE_BUCKET}/${INDEX_KEY}" - 2>/dev/null || true)
if [[ -z "${INDEX_BODY}" ]]; then
  echo "FAIL: exports index file ${INDEX_KEY} not found"
  exit 1
fi
INDEX_EXPORTS=$(echo "${INDEX_BODY}" | python3 -c 'import sys, json; e = json.load(sys.stdin).get("exports", {}); print(len(e))')
echo "    exports index has ${INDEX_EXPORTS} entries (✓)"
if [[ "${INDEX_EXPORTS}" -lt 1 ]]; then
  echo "FAIL: exports index has no entries — should contain at least IntegBucketArn"
  echo "${INDEX_BODY}" | python3 -m json.tool
  exit 1
fi

echo ""
echo "==> Step 2: Attempt producer destroy → expect refusal (strong-ref check)"
set +e
# `-e` keeps destroy from also taking dependent stacks first, which would bypass the
# strong-reference refusal.
DESTROY_OUTPUT=$(${CDKD} destroy ${PRODUCER} -e --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" --force 2>&1)
DESTROY_RC=$?
set -e
if [[ "${DESTROY_RC}" -eq 0 ]]; then
  echo "FAIL: producer destroy unexpectedly succeeded — strong-ref check did not fire"
  echo "${DESTROY_OUTPUT}"
  exit 1
fi
if ! grep -q "Cannot destroy stack" <<<"${DESTROY_OUTPUT}"; then
  echo "FAIL: destroy failed but error message does not match StackHasActiveImportsError shape"
  echo "${DESTROY_OUTPUT}"
  exit 1
fi
if ! grep -q "IntegBucketArn" <<<"${DESTROY_OUTPUT}"; then
  echo "FAIL: error message does not name the offending export"
  echo "${DESTROY_OUTPUT}"
  exit 1
fi
if ! grep -q "${CONSUMER}" <<<"${DESTROY_OUTPUT}"; then
  echo "FAIL: error message does not name the consumer stack"
  echo "${DESTROY_OUTPUT}"
  exit 1
fi
echo "    destroy refused with StackHasActiveImportsError (exit ${DESTROY_RC}) (✓)"
echo "    error message names export IntegBucketArn + consumer ${CONSUMER} (✓)"

echo ""
echo "==> Step 3: Simulate v3 → v4 migration (downgrade consumer state to v3)"
echo "    Rewriting consumer state as version: 3 (dropping imports[])..."
echo "${CONSUMER_STATE}" | python3 -c '
import json, sys
s = json.load(sys.stdin)
s["version"] = 3
if "imports" in s: del s["imports"]
sys.stdout.write(json.dumps(s, indent=2))
' > /tmp/cdkd-consumer-v3.json
aws s3 cp /tmp/cdkd-consumer-v3.json "s3://${STATE_BUCKET}/${CONSUMER_STATE_KEY}" --content-type application/json >/dev/null
echo "    consumer state downgraded to v3 (✓)"

echo ""
echo "==> Step 3a: Producer destroy now proceeds (no imports[] to refuse against)"
set +e
${CDKD} destroy ${PRODUCER} -e --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" --force
V3_DESTROY_RC=$?
set -e
if [[ "${V3_DESTROY_RC}" -ne 0 ]]; then
  echo "FAIL: producer destroy failed under v3 consumer state (expected to pass)"
  exit 1
fi
echo "    producer destroyed successfully under v3 consumer (✓)"

echo ""
echo "==> Step 3b: Verify exports index dropped the producer's entries"
INDEX_BODY=$(aws s3 cp "s3://${STATE_BUCKET}/${INDEX_KEY}" - 2>/dev/null || true)
if [[ -n "${INDEX_BODY}" ]]; then
  PRODUCER_ENTRIES=$(echo "${INDEX_BODY}" | python3 -c '
import sys, json
e = json.load(sys.stdin).get("exports", {})
count = sum(1 for v in e.values() if v.get("producerStack") == "'${PRODUCER}'")
print(count)
')
  if [[ "${PRODUCER_ENTRIES}" -ne 0 ]]; then
    echo "FAIL: exports index still has ${PRODUCER_ENTRIES} entries owned by ${PRODUCER}"
    echo "${INDEX_BODY}" | python3 -m json.tool
    exit 1
  fi
  echo "    exports index purged ${PRODUCER} entries (✓)"
fi

echo ""
echo "==> Step 3c: Destroy v3 consumer + re-deploy (v3 → v4 transition test)"
${CDKD} destroy ${CONSUMER} --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" --force
${CDKD} deploy --all --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}"
CONSUMER_STATE_V4=$(aws s3 cp "s3://${STATE_BUCKET}/${CONSUMER_STATE_KEY}" - 2>/dev/null)
V4_VERSION=$(echo "${CONSUMER_STATE_V4}" | python3 -c 'import sys, json; print(json.load(sys.stdin)["version"])')
if [[ "${V4_VERSION}" -lt 4 ]]; then
  echo "FAIL: consumer state version after redeploy is ${V4_VERSION}, expected >= 4"
  exit 1
fi
V4_IMPORTS=$(echo "${CONSUMER_STATE_V4}" | python3 -c 'import sys, json; print(len(json.load(sys.stdin).get("imports", [])))')
if [[ "${V4_IMPORTS}" -lt 1 ]]; then
  echo "FAIL: consumer state.imports[] is empty after redeploy (got ${V4_IMPORTS}), expected at least 1"
  exit 1
fi
echo "    consumer state promoted v3 → v4 with imports[]=${V4_IMPORTS} entries (✓)"

echo ""
echo "==> Step 3d: Strong-ref enforcement now applies again"
set +e
DESTROY_OUTPUT=$(${CDKD} destroy ${PRODUCER} -e --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" --force 2>&1)
DESTROY_RC=$?
set -e
if [[ "${DESTROY_RC}" -eq 0 ]]; then
  echo "FAIL: producer destroy unexpectedly succeeded after consumer redeploy — strong-ref check did not re-engage"
  echo "${DESTROY_OUTPUT}"
  exit 1
fi
echo "    producer destroy refused again after consumer redeploy (exit ${DESTROY_RC}) (✓)"

consumer_imports_count() {
  local body
  body=$(aws s3 cp "s3://${STATE_BUCKET}/${CONSUMER_STATE_KEY}" -) || return 1
  echo "${body}" | python3 -c 'import sys, json; print(len(json.load(sys.stdin).get("imports", [])))'
}
assert_producer_destroy_refused() {
  local out rc
  set +e
  out=$(${CDKD} destroy ${PRODUCER} -e --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" --force 2>&1)
  rc=$?
  set -e
  if [[ "${rc}" -eq 0 ]] || ! grep -q 'StackHasActiveImportsError' <<<"${out}"; then
    echo "FAIL: producer destroy was not refused with StackHasActiveImportsError $1 (exit ${rc})"
    echo "${out}"
    exit 1
  fi
  echo "    producer destroy refused $1 (exit ${rc}) (✓)"
}

echo ""
echo "==> Inline the imported ARN without updating the parameter, then restore the import"
consumer_parameter() {
  aws ssm get-parameter --region "${AWS_REGION}" --name /cdkd-integ/import-value-strong-ref/imported-bucket-arn \
    --output json | jq -ce '.Parameter | select((.Version | type) == "number") | [.Value, .Version]'
}
assert_export_and_parameter() {
  local exported param
  exported=$(aws s3 cp "s3://${STATE_BUCKET}/${INDEX_KEY}" - | jq -er '.exports.IntegBucketArn.value')
  param=$(consumer_parameter)
  if [[ "${exported}" != "$1" || "${param}" != "${PARAM_BEFORE}" ]]; then
    echo "FAIL: expected export $1 and parameter ${PARAM_BEFORE}, got ${exported} and ${param}"
    exit 1
  fi
}
PARAM_BEFORE=$(consumer_parameter)
BUCKET_ARN=$(jq -er '.[0] | select(startswith("arn:aws:s3:::"))' <<<"${PARAM_BEFORE}")
assert_export_and_parameter "${BUCKET_ARN}"
if CHANGE_OUT=$(CDKD_INTEG_CHANGE_EXPORT=1 ${CDKD} deploy "${PRODUCER}" -e --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" 2>&1) ||
   ! grep -qF "${CONSUMER} (${AWS_REGION}): imports export 'IntegBucketArn', which this deploy would change" <<<"${CHANGE_OUT}"; then
  echo "FAIL: expected the consumer to block changing IntegBucketArn"
  echo "${CHANGE_OUT}"
  exit 1
fi
if ! INLINE_OUT=$(CDKD_INTEG_INLINE_ARN="${BUCKET_ARN}" ${CDKD} deploy "${CONSUMER}" -e --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" 2>&1) ||
   ! grep -qF 'No changes detected' <<<"${INLINE_OUT}"; then
  echo "FAIL: expected inlining the same ARN to use the no-change path"
  echo "${INLINE_OUT}"
  exit 1
fi
INLINE_IMPORTS=$(consumer_imports_count)
if [[ "${INLINE_IMPORTS}" -ne 0 ]]; then
  echo "FAIL: inlining the same ARN left ${INLINE_IMPORTS} import(s) in consumer state"
  exit 1
fi
CDKD_INTEG_CHANGE_EXPORT=1 ${CDKD} deploy "${PRODUCER}" -e --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}"
assert_export_and_parameter "${BUCKET_ARN}-v2"
${CDKD} deploy "${PRODUCER}" -e --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}"
${CDKD} deploy "${CONSUMER}" -e --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}"
assert_export_and_parameter "${BUCKET_ARN}"
if ! aws s3 cp "s3://${STATE_BUCKET}/${CONSUMER_STATE_KEY}" - | jq -e --arg p "${PRODUCER}" --arg r "${AWS_REGION}" \
  'any(.imports[]?; .sourceStack == $p and .sourceRegion == $r and .exportName == "IntegBucketArn")' >/dev/null; then
  echo "FAIL: restoring the same-value import did not record IntegBucketArn"
  exit 1
fi
assert_producer_destroy_refused "after restoring the same-value import"

echo ""
echo "==> Step 3e: cdkd import of the consumer records its imports[] (#6400)"
PARAM_LOGICAL_ID=$(aws s3 cp "s3://${STATE_BUCKET}/${CONSUMER_STATE_KEY}" - | python3 -c '
import sys, json
r = json.load(sys.stdin)["resources"]
ids = [k for k, v in r.items() if v.get("resourceType") == "AWS::SSM::Parameter"]
assert len(ids) == 1, ids
print(ids[0])
')
${CDKD} state orphan ${CONSUMER} --stack-region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" --yes
AWS_REGION="${AWS_REGION}" ${CDKD} import ${CONSUMER} --state-bucket "${STATE_BUCKET}" --yes \
  --resource "${PARAM_LOGICAL_ID}=/cdkd-integ/import-value-strong-ref/imported-bucket-arn"
IMPORTED_IMPORTS=$(consumer_imports_count)
if [[ "${IMPORTED_IMPORTS}" -lt 1 ]]; then
  echo "FAIL: consumer state.imports[] is empty after cdkd import (got ${IMPORTED_IMPORTS})"
  exit 1
fi
echo "    imported consumer state.imports[]: ${IMPORTED_IMPORTS} entries (✓)"
assert_producer_destroy_refused "after the consumer was imported"

echo ""
echo "==> Step 3f: a no-change consumer deploy restores a missing imports[] (#6400)"
aws s3 cp "s3://${STATE_BUCKET}/${CONSUMER_STATE_KEY}" - | python3 -c '
import json, sys
s = json.load(sys.stdin)
s.pop("imports", None)
sys.stdout.write(json.dumps(s, indent=2))
' > /tmp/cdkd-consumer-no-imports.json
aws s3 cp /tmp/cdkd-consumer-no-imports.json "s3://${STATE_BUCKET}/${CONSUMER_STATE_KEY}" --content-type application/json >/dev/null
rm -f /tmp/cdkd-consumer-no-imports.json
STRIPPED_IMPORTS=$(consumer_imports_count)
if [[ "${STRIPPED_IMPORTS}" -ne 0 ]]; then
  echo "FAIL: the stripped consumer record still lists ${STRIPPED_IMPORTS} import(s)"
  exit 1
fi
NOOP_OUTPUT=$(${CDKD} deploy ${CONSUMER} -e --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" 2>&1)
echo "${NOOP_OUTPUT}"
if ! grep -q 'No changes detected' <<<"${NOOP_OUTPUT}"; then
  echo "FAIL: the consumer deploy was expected to be a no-change deploy"
  exit 1
fi
HEALED_IMPORTS=$(consumer_imports_count)
if [[ "${HEALED_IMPORTS}" -lt 1 ]]; then
  echo "FAIL: a no-change consumer deploy did not restore state.imports[] (got ${HEALED_IMPORTS})"
  exit 1
fi
echo "    no-change deploy restored state.imports[]: ${HEALED_IMPORTS} entries (✓)"
assert_producer_destroy_refused "after the no-change consumer deploy"

echo ""
echo "==> Step 4: Destroy Consumer, then leave only a consumer whose first deploy rolled back"
${CDKD} destroy ${CONSUMER} --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" --force

echo ""
echo "==> Step 4-9203: a consumer deploy while a destroy holds the producer's lock stops after its first save"
# Stands in for a producer destroy that took its lock and scanned consumers before this deploy saved.
LOCK_BODY="$(mktemp)"
python3 -c 'import json, time; now = int(time.time() * 1000); print(json.dumps({"owner": "integ-9203-simulated-destroy", "timestamp": now, "expiresAt": now + 15 * 60 * 1000, "operation": "destroy"}))' >"${LOCK_BODY}" || { rm -f "${LOCK_BODY}"; exit 1; }
PLANTED_LOCK=1
aws s3api put-object --bucket "${STATE_BUCKET}" --key "${PRODUCER_LOCK_KEY}" --body "${LOCK_BODY}" >/dev/null
rm -f "${LOCK_BODY}"
# The second attempt is a re-run whose record already lists the import from the refused first one.
for attempt in 1 2; do
  set +e
  # -e: without it the run deploys the Producer first, whose lock is the planted one.
  output=$(${CDKD} deploy ${CONSUMER} -e --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" 2>&1)
  rc=$?
  set -e
  if [[ "${rc}" -eq 0 ]]; then
    echo "FAIL: attempt ${attempt}: the consumer deployed while a destroy held the producer's lock (#9203)"
    echo "${output}"
    exit 1
  fi
  if ! grep -q "another cdkd process is destroying that stack" <<<"${output}"; then
    echo "FAIL: attempt ${attempt}: the consumer deploy failed for another reason than the producer's destroy lock (#9203)"
    echo "${output}"
    exit 1
  fi
  if ! grep -q "Rollback: ImportedArnParam.* deleted successfully" <<<"${output}"; then
    echo "FAIL: premise: attempt ${attempt}: the parameter that reads the import was not created and rolled back"
    echo "${output}"
    exit 1
  fi
  assert_gone "the rolled-back parameter of ${CONSUMER} still exists" aws ssm get-parameter --name "/cdkd-integ/import-value-strong-ref/imported-bucket-arn" --region "${AWS_REGION}"
done
aws s3 rm "s3://${STATE_BUCKET}/${PRODUCER_LOCK_KEY}" >/dev/null
PLANTED_LOCK=
${CDKD} destroy ${CONSUMER} --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" --force
echo "    the deploy stopped on the producer's destroy lock and rolled back (✓)"

echo "==> Step 4-9308: a consumer deploy while a producer deploy's lock names the imported export stops after its first save"
# plant_deploy_lock <export name the lock lists>: stands in for a producer deploy that removes that
# export, listed in its lock before its consumer scan.
plant_deploy_lock() {
  local body
  body="$(mktemp)"
  python3 -c 'import json, sys, time; now = int(time.time() * 1000); print(json.dumps({"owner": "integ-9308-simulated-deploy", "timestamp": now, "expiresAt": now + 15 * 60 * 1000, "operation": "deploy", "retiringExports": [sys.argv[1]]}))' "$1" >"${body}" || { rm -f "${body}"; exit 1; }
  PLANTED_LOCK=1
  aws s3api put-object --bucket "${STATE_BUCKET}" --key "${PRODUCER_LOCK_KEY}" --body "${body}" >/dev/null
  rm -f "${body}"
}
plant_deploy_lock "IntegBucketArn"
for attempt in 1 2; do
  set +e
  output=$(${CDKD} deploy ${CONSUMER} -e --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" 2>&1)
  rc=$?
  set -e
  if [[ "${rc}" -eq 0 ]]; then
    echo "FAIL: attempt ${attempt}: the consumer deployed while a producer deploy's lock named the export it imports (#9308)"
    echo "${output}"
    exit 1
  fi
  if ! grep -q "a cdkd deploy of that stack is removing or changing this export (its lock lists it)" <<<"${output}"; then
    echo "FAIL: attempt ${attempt}: the consumer deploy failed for another reason than the producer's deploy lock (#9308)"
    echo "${output}"
    exit 1
  fi
  if ! grep -q "Rollback: ImportedArnParam.* deleted successfully" <<<"${output}"; then
    echo "FAIL: premise: attempt ${attempt}: the parameter that reads the import was not created and rolled back"
    echo "${output}"
    exit 1
  fi
  assert_gone "the rolled-back parameter of ${CONSUMER} still exists" aws ssm get-parameter --name "/cdkd-integ/import-value-strong-ref/imported-bucket-arn" --region "${AWS_REGION}"
done
# Negative control: a deploy lock naming another export does not stop the import.
plant_deploy_lock "IntegSomeOtherExport"
${CDKD} deploy ${CONSUMER} -e --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}"
aws s3 rm "s3://${STATE_BUCKET}/${PRODUCER_LOCK_KEY}" >/dev/null
PLANTED_LOCK=
${CDKD} destroy ${CONSUMER} --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" --force
echo "    the deploy stopped on the lock naming its import, and went through one naming another export (✓)"

echo "==> Step 4-9308b: a producer deploy that removes an export lists it in its real lock and releases it"
CDKD_INTEG_RETIRING_PROBE=1 ${CDKD} deploy ${PRODUCER} -e --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}"
output=$(${CDKD} deploy ${PRODUCER} -e --verbose --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" 2>&1) || {
  echo "FAIL: the producer deploy that removes IntegRetiringProbe failed (#9308)"
  echo "${output}"
  exit 1
}
if ! grep -q "Listed 1 export(s) this deploy removes or changes in the lock of stack ${PRODUCER}" <<<"${output}"; then
  echo "FAIL: the producer deploy did not write IntegRetiringProbe into its lock (#9308)"
  echo "${output}"
  exit 1
fi
assert_gone "the producer's lock is still there after its deploy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${PRODUCER_LOCK_KEY}"
echo "    the producer deploy listed the removed export in its lock and released it (✓)"
# fail_first_deploy <stack> <parameter> <state key> <expected failed operations in the journal>
fail_first_deploy() {
  local stack="$1" param="$2" key="$3" want="$4" output rc
  set +e
  output=$(CDKD_INTEG_FAILED_CONSUMER=1 ${CDKD} deploy "${stack}" -e --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" 2>&1)
  rc=$?
  set -e
  if [[ "${rc}" -eq 0 ]]; then
    echo "FAIL: ${stack} deployed; its queue was expected to be refused"
    echo "${output}"
    exit 1
  fi
  if ! grep -q "Rollback: ImportedArnParam.* deleted successfully" <<<"${output}"; then
    echo "FAIL: premise: the parameter of ${stack} that reads the import was not created and rolled back"
    echo "${output}"
    exit 1
  fi
  assert_gone "the rolled-back parameter of ${stack} still exists" aws ssm get-parameter --name "${param}" --region "${AWS_REGION}"
  aws s3 cp "s3://${STATE_BUCKET}/${key}" - | python3 -c '
import sys, json
s = json.load(sys.stdin)
if s.get("resources") != {} or not s.get("imports"):
    sys.exit("FAIL: premise: expected an empty record that lists its imports, got %d resource(s), %d import(s)"
             % (len(s.get("resources", {})), len(s.get("imports", []))))
'
  aws s3 cp "s3://${STATE_BUCKET}/${key%state.json}rollback-journal.json" - | python3 -c '
import sys, json
segments = json.load(sys.stdin)["segments"]
failed = sum(len(s.get("failedOperations", [])) for s in segments)
if any(s["operations"] or s["reason"] != "auto-rollback-clean" for s in segments) or failed != int(sys.argv[1]):
    sys.exit("FAIL: expected a clean first-deploy journal with %s failed operation(s), got %s"
             % (sys.argv[1], [(s["reason"], len(s["operations"]), len(s.get("failedOperations", []))) for s in segments]))
' "${want}"
  echo "    ${stack} left an empty record that lists its import, and a clean journal (✓)"
}
PARAM_PREFIX="/cdkd-integ/import-value-strong-ref"
fail_first_deploy "${FAILED_CONSUMER}" "${PARAM_PREFIX}/sqs-consumer-bucket-arn" "${FAILED_CONSUMER_STATE_KEY}" 1
# Nothing of this queue was sent, so the rollback leaves only the proof segment.
fail_first_deploy "${UNSENT_CONSUMER}" "${PARAM_PREFIX}/cdkd-consumer-bucket-arn" "${UNSENT_CONSUMER_STATE_KEY}" 0

echo ""
echo "==> Step 4a: The empty consumers do not block the producer's destroy (#8951)"
${CDKD} destroy ${PRODUCER} -e --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" --force
for failed in "${FAILED_CONSUMER}" "${UNSENT_CONSUMER}"; do
  CDKD_INTEG_FAILED_CONSUMER=1 ${CDKD} destroy "${failed}" --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" --force
done
echo "    producer destroyed beside the empty consumers (✓)"

echo ""
echo "==> Step 5: Final cleanup verification"
assert_gone "producer state still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${PRODUCER_STATE_KEY}"
assert_gone "consumer state still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${CONSUMER_STATE_KEY}"
assert_gone "failed-consumer state still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${FAILED_CONSUMER_STATE_KEY}"
assert_gone "unsent-consumer state still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${UNSENT_CONSUMER_STATE_KEY}"
echo "    all state files removed (✓)"

echo ""
echo "==> All import-value-strong-ref smoke tests passed"
trap - EXIT INT TERM
sweep_stack_lambda_log_groups "${PRODUCER}" "${AWS_REGION}"
