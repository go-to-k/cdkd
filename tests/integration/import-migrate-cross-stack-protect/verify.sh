#!/usr/bin/env bash
#
# End-to-end real-AWS validation that after `cdkd import --migrate-from-cloudformation`
# of a producer/consumer pair, destroying the producer alone is refused while the
# consumer imports its export, in either import order (issue #9138).
#
# Flow:
#   1. Build cdkd; install the fixture's pinned aws-cdk.
#   2. Pre-flight: no CloudFormation stack, cdkd state, queue or parameter.
#   3. `cdk deploy` both pairs (A and B): a queue in each producer, an SSM
#      parameter in each consumer holding the queue URL through Fn::ImportValue.
#   4. Order A, consumer first: import ACons (its read resolves through the
#      CloudFormation fallback and must be recorded under AProd's name), then
#      AProd (its record must carry the export).
#   5. Order B, producer first: import BProd (CloudFormation refuses the
#      DeleteStack while the export is in use; cdkd state is written), import
#      BCons, then delete BProd's CloudFormation stack as cdkd advises.
#   5b. Pair C, consumer first: the producer declares a parameter with no
#      Default, so the import cannot resolve its Outputs; its record must leave
#      the export set unknown (no exportNames) over an empty outputs bag.
#   5c. Pair D, consumer first (#9170): the export lives in the producer's
#      nested stack; the consumer's read must be recorded under the migrated
#      child record's name, CdkdMigXsDProd~<logicalId>.
#   6. For each pair, before any producer deploy: `cdkd deploy -e <consumer>`
#      succeeds (pairs A and B: C's producer publishes nothing until it deploys);
#      `cdkd state destroy <producer>` and `cdkd destroy -e <producer>` are
#      refused with StackHasActiveImportsError (exit 2) and the queue lives.
#   7. Destroy every stack, consumers first, and gone-probe every resource, the
#      state files and the CloudFormation stacks.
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

REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"
export AWS_CLI_AUTO_PROMPT=off
export AWS_PAGER=

REPO_ROOT="$(git rev-parse --show-toplevel)"
TEST_DIR="${REPO_ROOT}/tests/integration/import-migrate-cross-stack-protect"
CLI="node ${REPO_ROOT}/dist/cli.js"

ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
STATE_BUCKET="${STATE_BUCKET:-cdkd-state-${ACCOUNT_ID}}"

# Consumers first: the order every teardown takes.
STACKS="CdkdMigXsACons CdkdMigXsBCons CdkdMigXsCCons CdkdMigXsDCons CdkdMigXsAProd CdkdMigXsBProd CdkdMigXsCProd CdkdMigXsDProd"
ORDERS="A B C D"
queue_name() { echo "cdkd-integ-migxs-$(echo "$1" | tr 'ABCD' 'abcd')-${REGION}"; }
param_name() { echo "/cdkd-integ/migxs/$(echo "$1" | tr 'ABCD' 'abcd')/queue-url"; }
# Pair D's nested stack logical id, read from CloudFormation before its migration.
D_CHILD=""
# Set once the pre-flight proved no name is taken: cleanup touches only what this run made.
OWNS_NAMES=0
state_key() { echo "cdkd/$1/${REGION}/state.json"; }

WORK="$(mktemp -d "${TMPDIR:-/tmp}/cdkd-import-migrate-cross-stack-protect.XXXXXX")"

echo "[verify] region=${REGION} state-bucket=${STATE_BUCKET}"

# Every name is fixed, so a run that lost a record still leaves names to sweep.
cleanup() {
  rc=$?
  set +eu
  if [ "${rc}" -ne 0 ]; then
    echo "[verify] FAIL (exit ${rc}) — attempting cleanup"
  fi
  if [ "${OWNS_NAMES}" -ne 1 ]; then
    echo "[verify] cleanup: the pre-flight did not pass, so nothing here is this run's; leaving it"
    rm -rf "${WORK}"
    exit "${rc}"
  fi
  for stack in ${STACKS}; do
    if [ -f "${REPO_ROOT}/dist/cli.js" ] && aws s3api head-object \
        --bucket "${STATE_BUCKET}" --key "$(state_key "${stack}")" --region "${REGION}" >/dev/null 2>&1; then
      echo "[verify] cleanup: cdkd destroy ${stack}"
      (cd "${TEST_DIR}" && ${CLI} destroy "${stack}" -e --state-bucket "${STATE_BUCKET}" --force 2>&1) || true
    fi
  done
  for stack in ${STACKS}; do
    if aws cloudformation describe-stacks --stack-name "${stack}" --region "${REGION}" >/dev/null 2>&1; then
      echo "[verify] cleanup: aws cloudformation delete-stack ${stack}"
      aws cloudformation delete-stack --stack-name "${stack}" --region "${REGION}" || true
      aws cloudformation wait stack-delete-complete --stack-name "${stack}" --region "${REGION}" || true
    fi
  done
  for order in ${ORDERS}; do
    if aws ssm get-parameter --name "$(param_name "${order}")" --region "${REGION}" >/dev/null 2>&1; then
      echo "[verify] cleanup: deleting leftover parameter $(param_name "${order}")"
      aws ssm delete-parameter --name "$(param_name "${order}")" --region "${REGION}" || true
    fi
    url="$(aws sqs get-queue-url --queue-name "$(queue_name "${order}")" --region "${REGION}" --query QueueUrl --output text 2>/dev/null)"
    if [ -n "${url}" ] && [ "${url}" != "None" ]; then
      echo "[verify] cleanup: deleting leftover queue $(queue_name "${order}")"
      aws sqs delete-queue --queue-url "${url}" --region "${REGION}" || true
    fi
  done
  # A producer destroy refused over a consumer record that could not be destroyed leaves records.
  for stack in ${STACKS} ${D_CHILD:+"CdkdMigXsDProd~${D_CHILD}"}; do
    if aws s3api head-object --bucket "${STATE_BUCKET}" --key "$(state_key "${stack}")" --region "${REGION}" >/dev/null 2>&1; then
      echo "[verify] cleanup: removing leftover state $(state_key "${stack}")"
      aws s3 rm "s3://${STATE_BUCKET}/$(state_key "${stack}")" --region "${REGION}" || true
    fi
  done
  rm -rf "${WORK}"
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

echo "[verify] step 1: install + build cdkd, install fixture deps"
(cd "${REPO_ROOT}" && pnpm install)
(cd "${REPO_ROOT}" && vp run build)
(cd "${TEST_DIR}" && { [ -x node_modules/.bin/cdk ] || npm install; })
export PATH="${TEST_DIR}/node_modules/.bin:${PATH}"
CDK_RESOLVED="$(command -v cdk)"
CDK_VERSION="$(cdk --version)"
echo "[verify] step 1 ok: using ${CDK_RESOLVED} (${CDK_VERSION})"

echo "[verify] step 2: pre-flight orphan scan"
for stack in ${STACKS}; do
  if ! gone_probe aws cloudformation describe-stacks --stack-name "${stack}" --region "${REGION}"; then
    echo "[verify] FAIL: CloudFormation stack ${stack} already exists — clean up first"
    exit 1
  fi
  if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "$(state_key "${stack}")" --region "${REGION}"; then
    echo "[verify] FAIL: cdkd state $(state_key "${stack}") already exists — clean up first"
    exit 1
  fi
done
for order in ${ORDERS}; do
  if ! gone_probe aws sqs get-queue-url --queue-name "$(queue_name "${order}")" --region "${REGION}"; then
    echo "[verify] FAIL: queue $(queue_name "${order}") already exists — clean up first"
    exit 1
  fi
  if ! gone_probe aws ssm get-parameter --name "$(param_name "${order}")" --region "${REGION}"; then
    echo "[verify] FAIL: parameter $(param_name "${order}") already exists — clean up first"
    exit 1
  fi
done
OWNS_NAMES=1

echo "[verify] step 3: cdk deploy the three pairs"
# shellcheck disable=SC2086
(cd "${TEST_DIR}" && cdk deploy ${STACKS} \
  --parameters CdkdMigXsCProd:Unbound=bound-by-cdk-deploy \
  --require-approval never \
  --no-version-reporting \
  --no-asset-metadata \
  --no-path-metadata \
  --region "${REGION}")
aws cloudformation list-exports --region "${REGION}" --output json > "${WORK}/exports.json"
for order in A B C; do
  EXPORTS="$(python3 -c '
import json, sys
rows = json.load(open(sys.argv[1])).get("Exports", [])
print(len([e for e in rows if (":stack/" + sys.argv[2] + "/") in e.get("ExportingStackId", "")]))
' "${WORK}/exports.json" "CdkdMigXs${order}Prod")"
  if [ "${EXPORTS}" = "0" ]; then
    echo "[verify] FAIL: CdkdMigXs${order}Prod publishes no CloudFormation export; the Fn::ImportValue premise does not hold"
    exit 1
  fi
done
# Pair D's export must come from the nested stack, not from CdkdMigXsDProd itself.
D_EXPORTER="$(python3 -c '
import json, sys
rows = [e for e in json.load(open(sys.argv[1])).get("Exports", []) if e.get("Name") == "CdkdMigXsDQueueUrl"]
print(rows[0].get("ExportingStackId", "") if rows else "")
' "${WORK}/exports.json")"
case "${D_EXPORTER}" in
  *":stack/CdkdMigXsDProd-"*) ;;
  *)
    echo "[verify] FAIL: export CdkdMigXsDQueueUrl is not published by a nested stack of CdkdMigXsDProd (exporter: ${D_EXPORTER:-none}); the #9170 premise does not hold"
    exit 1
    ;;
esac
D_CHILD_ID="$(aws cloudformation describe-stack-resources --stack-name CdkdMigXsDProd --region "${REGION}" \
  --query "StackResources[?ResourceType=='AWS::CloudFormation::Stack'].LogicalResourceId" --output text)"
if [ -z "${D_CHILD_ID}" ] || [ "$(wc -w <<<"${D_CHILD_ID}" | tr -d ' ')" != "1" ]; then
  echo "[verify] FAIL: CdkdMigXsDProd should hold exactly one nested stack, found '${D_CHILD_ID}'"
  exit 1
fi
# Checked before D_CHILD is set, so cleanup never deletes a record an earlier run left.
if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" \
    --key "$(state_key "CdkdMigXsDProd~${D_CHILD_ID}")" --region "${REGION}"; then
  echo "[verify] FAIL: cdkd state $(state_key "CdkdMigXsDProd~${D_CHILD_ID}") already exists — clean up first"
  exit 1
fi
D_CHILD="${D_CHILD_ID}"
echo "[verify] step 3 ok (pair D's nested stack: ${D_CHILD})"

# python3 verdict over a state record: prints "ok" or the problem.
record_verdict() { # usage: record_verdict <stack> <mode: producer|consumer> <producer-stack>
  local stack="$1" mode="$2" producer="$3"
  aws s3 cp "s3://${STATE_BUCKET}/$(state_key "${stack}")" "${WORK}/${stack}.json" --region "${REGION}" >/dev/null || return 1
  python3 -c '
import json, sys
state = json.load(open(sys.argv[1]))
mode, producer, region = sys.argv[2], sys.argv[3], sys.argv[4]
if mode == "unknown-producer":
    if "exportNames" in state or state.get("outputs"):
        print("producer record holds outputs %r / exportNames %r, expected an empty bag and no exportNames" % (state.get("outputs"), state.get("exportNames")))
    else:
        print("ok")
elif mode == "producer":
    names = state.get("exportNames")
    outputs = state.get("outputs") or {}
    if not isinstance(names, list) or not names:
        print("producer record exports %r, expected a non-empty exportNames list" % (names,))
    elif any(n not in outputs for n in names):
        print("producer record exportNames %r are not all in its outputs" % (names,))
    else:
        print("ok")
else:
    imports = state.get("imports") or []
    hits = [e for e in imports if e.get("sourceStack") == producer and e.get("sourceRegion") == region]
    print("ok" if hits else "consumer record imports %r, none names %s" % (imports, producer))
' "${WORK}/${stack}.json" "${mode}" "${producer}" "${REGION}"
}
assert_record() { # usage: assert_record <stack> <mode> <producer-stack>
  local verdict
  verdict="$(record_verdict "$@")" || { echo "[verify] FAIL: could not read the state of $1"; exit 1; }
  if [ "${verdict}" != "ok" ]; then
    echo "[verify] FAIL: $1: ${verdict} (issue #9138)"
    exit 1
  fi
}

echo "[verify] step 4: order A — import the consumer first, then the producer"
(cd "${TEST_DIR}" && ${CLI} import CdkdMigXsACons --state-bucket "${STATE_BUCKET}" \
  --migrate-from-cloudformation --yes) 2>&1 | tee "${WORK}/import-a-cons.log"
assert_gone "CloudFormation stack CdkdMigXsACons still exists after its migration" \
  aws cloudformation describe-stacks --stack-name CdkdMigXsACons --region "${REGION}"
assert_record CdkdMigXsACons consumer CdkdMigXsAProd
(cd "${TEST_DIR}" && ${CLI} import CdkdMigXsAProd --state-bucket "${STATE_BUCKET}" \
  --migrate-from-cloudformation --yes) 2>&1 | tee "${WORK}/import-a-prod.log"
assert_gone "CloudFormation stack CdkdMigXsAProd still exists after its migration" \
  aws cloudformation describe-stacks --stack-name CdkdMigXsAProd --region "${REGION}"
assert_record CdkdMigXsAProd producer -
echo "[verify] step 4 ok: the consumer records the read, the producer its export"

echo "[verify] step 5: order B — import the producer first, then the consumer"
set +e
(cd "${TEST_DIR}" && ${CLI} import CdkdMigXsBProd --state-bucket "${STATE_BUCKET}" \
  --migrate-from-cloudformation --yes) > "${WORK}/import-b-prod.log" 2>&1
B_PROD_RC=$?
set -e
cat "${WORK}/import-b-prod.log"
# CloudFormation refuses to delete a stack whose export another stack imports.
if [ "${B_PROD_RC}" -eq 0 ]; then
  echo "[verify] FAIL: importing CdkdMigXsBProd before its consumer exited 0; expected CloudFormation to keep the stack while BCons imports its export"
  exit 1
fi
if gone_probe aws cloudformation describe-stacks --stack-name CdkdMigXsBProd --region "${REGION}"; then
  echo "[verify] FAIL: CloudFormation deleted CdkdMigXsBProd although BCons still imported its export"
  exit 1
fi
assert_record CdkdMigXsBProd producer -
(cd "${TEST_DIR}" && ${CLI} import CdkdMigXsBCons --state-bucket "${STATE_BUCKET}" \
  --migrate-from-cloudformation --yes) 2>&1 | tee "${WORK}/import-b-cons.log"
assert_gone "CloudFormation stack CdkdMigXsBCons still exists after its migration" \
  aws cloudformation describe-stacks --stack-name CdkdMigXsBCons --region "${REGION}"
assert_record CdkdMigXsBCons consumer CdkdMigXsBProd
# Every resource carries DeletionPolicy Retain since the import, so the queue survives.
aws cloudformation delete-stack --stack-name CdkdMigXsBProd --region "${REGION}"
aws cloudformation wait stack-delete-complete --stack-name CdkdMigXsBProd --region "${REGION}"
if gone_probe aws sqs get-queue-url --queue-name "$(queue_name B)" --region "${REGION}"; then
  echo "[verify] FAIL: deleting CdkdMigXsBProd's CloudFormation stack deleted its retained queue"
  exit 1
fi
echo "[verify] step 5 ok: both records hold the export and the read; the CloudFormation stacks are gone"

echo "[verify] step 5b: pair C — a producer whose Outputs the import cannot resolve"
(cd "${TEST_DIR}" && ${CLI} import CdkdMigXsCCons --state-bucket "${STATE_BUCKET}" \
  --migrate-from-cloudformation --yes) 2>&1 | tee "${WORK}/import-c-cons.log"
assert_record CdkdMigXsCCons consumer CdkdMigXsCProd
(cd "${TEST_DIR}" && ${CLI} import CdkdMigXsCProd --state-bucket "${STATE_BUCKET}" \
  --migrate-from-cloudformation --yes) 2>&1 | tee "${WORK}/import-c-prod.log"
assert_gone "CloudFormation stack CdkdMigXsCProd still exists after its migration" \
  aws cloudformation describe-stacks --stack-name CdkdMigXsCProd --region "${REGION}"
assert_record CdkdMigXsCProd unknown-producer -
echo "[verify] step 5b ok: the producer's export set is recorded as unknown"

echo "[verify] step 5c: pair D — the export lives in the producer's nested stack (#9170)"
(cd "${TEST_DIR}" && ${CLI} import CdkdMigXsDCons --state-bucket "${STATE_BUCKET}" \
  --migrate-from-cloudformation --yes) 2>&1 | tee "${WORK}/import-d-cons.log"
assert_record CdkdMigXsDCons consumer "CdkdMigXsDProd~${D_CHILD}"
(cd "${TEST_DIR}" && ${CLI} import CdkdMigXsDProd --state-bucket "${STATE_BUCKET}" \
  --migrate-from-cloudformation --yes) 2>&1 | tee "${WORK}/import-d-prod.log"
assert_gone "CloudFormation stack CdkdMigXsDProd still exists after its migration" \
  aws cloudformation describe-stacks --stack-name CdkdMigXsDProd --region "${REGION}"
if gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" \
    --key "$(state_key "CdkdMigXsDProd~${D_CHILD}")" --region "${REGION}"; then
  echo "[verify] FAIL: the migration wrote no record named CdkdMigXsDProd~${D_CHILD}"
  exit 1
fi
echo "[verify] step 5c ok: the read names the migrated nested stack's record"

# StackHasActiveImportsError: exit 2, its message opening, and the consumer it names.
assert_refused() { # usage: assert_refused <label> <rc> <output> <consumer-stack>
  local label="$1" rc="$2" out="$3" consumer="$4"
  printf '%s\n' "${out}" | tail -20
  if [ "${rc}" -ne 2 ] || ! grep -q 'Cannot destroy stack' <<<"${out}" \
      || ! grep -q "still import its outputs via Fn::ImportValue" <<<"${out}" \
      || ! grep -q -- "- ${consumer} " <<<"${out}"; then
    echo "[verify] FAIL: ${label} was not refused with StackHasActiveImportsError (exit ${rc}, want 2) (issues #9138, #9170)"
    exit 1
  fi
  echo "[verify]   ${label} refused (exit ${rc})"
}

echo "[verify] step 6: the consumer deploys and the producer cannot be destroyed alone"
for order in ${ORDERS}; do
  PROD="CdkdMigXs${order}Prod"
  CONS="CdkdMigXs${order}Cons"
  # D: the migrated nested stack's record carries no outputs yet (#9198).
  if [ "${order}" != "C" ] && [ "${order}" != "D" ]; then
    (cd "${TEST_DIR}" && ${CLI} deploy "${CONS}" -e --state-bucket "${STATE_BUCKET}") 2>&1 | tee "${WORK}/deploy-${order}-cons.log"
  fi
  set +e
  (cd "${TEST_DIR}" && ${CLI} state destroy "${PROD}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes) > "${WORK}/state-destroy-${order}.log" 2>&1
  RC=$?
  set -e
  assert_refused "the state-destroy command on ${PROD}" "${RC}" "$(cat "${WORK}/state-destroy-${order}.log")" "${CONS}"
  set +e
  (cd "${TEST_DIR}" && ${CLI} destroy "${PROD}" -e --state-bucket "${STATE_BUCKET}" --force) > "${WORK}/destroy-${order}.log" 2>&1
  RC=$?
  set -e
  assert_refused "cdkd destroy -e ${PROD}" "${RC}" "$(cat "${WORK}/destroy-${order}.log")" "${CONS}"
  if gone_probe aws sqs get-queue-url --queue-name "$(queue_name "${order}")" --region "${REGION}"; then
    echo "[verify] FAIL: the refused destroys of ${PROD} deleted its queue (issue #9138)"
    exit 1
  fi
done
echo "[verify] step 6 ok"

echo "[verify] step 7: destroy every stack, consumers first"
for stack in ${STACKS}; do
  (cd "${TEST_DIR}" && ${CLI} destroy "${stack}" -e --state-bucket "${STATE_BUCKET}" --force)
done
for order in ${ORDERS}; do
  assert_gone "queue $(queue_name "${order}") still exists after destroy" \
    aws sqs get-queue-url --queue-name "$(queue_name "${order}")" --region "${REGION}"
  assert_gone "parameter $(param_name "${order}") still exists after destroy" \
    aws ssm get-parameter --name "$(param_name "${order}")" --region "${REGION}"
done
# CloudFormation refuses a `~` name outright, so the nested record gets the S3 probe only; its
# CloudFormation stack went with CdkdMigXsDProd's (a stack id would still describe as deleted).
assert_gone "cdkd state $(state_key "CdkdMigXsDProd~${D_CHILD}") still present" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "$(state_key "CdkdMigXsDProd~${D_CHILD}")" --region "${REGION}"
for stack in ${STACKS}; do
  assert_gone "cdkd state $(state_key "${stack}") still present" \
    aws s3api head-object --bucket "${STATE_BUCKET}" --key "$(state_key "${stack}")" --region "${REGION}"
  assert_gone "CloudFormation stack ${stack} still exists" \
    aws cloudformation describe-stacks --stack-name "${stack}" --region "${REGION}"
done
echo "[verify] step 7 ok: every queue, parameter, state file and CloudFormation stack gone"

trap - EXIT INT TERM
rm -rf "${WORK}"
echo "[verify] PASS — an imported producer is protected from a destroy while its consumer imports its export, in both import orders and from a nested stack"
