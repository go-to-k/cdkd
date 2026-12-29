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
BUCKET=""

PROD="CdkdExportInUseProd"
CONS="CdkdExportInUseCons"
EPROD="CdkdExportInUseEmbraceProd"
ECONS="CdkdExportInUseEmbraceCons"
CRPROD="CdkdExportInUseCrProd"
CRCONS="CdkdExportInUseCrCons"
LATEPROD="CdkdExportInUseLateProd"
LATECONS="CdkdExportInUseLateCons"
QL1="cdkd-integ-export-in-use-late1"
QL2="cdkd-integ-export-in-use-late2"
P_LATE="/cdkd-integ/export-in-use/late-arn"
P_LATE_NAME="/cdkd-integ/export-in-use/late-name"
P_CR="/cdkd-integ/export-in-use/cr-value"
CR_LOG_GROUPS="/aws/lambda/cdkd-integ-eiu-cr-on-event /aws/lambda/cdkd-integ-eiu-cr-provider"
Q1="cdkd-integ-export-in-use-q1"
Q2="cdkd-integ-export-in-use-q2"
P_ARN="/cdkd-integ/export-in-use/queue-arn"
P_URL="/cdkd-integ/export-in-use/queue-url"
P_NESTED="/cdkd-integ/export-in-use/nested-arn"
P_EMBRACE="/cdkd-integ/export-in-use/embrace-bucket"
P_KEEP="/cdkd-integ/export-in-use/embrace-keep"
R_NAMED1="cdkd-integ-eiu-${Q1}"
R_NAMED2="cdkd-integ-eiu-${Q2}"
R_BYVAL1="cdkd-integ-eiu-byval-v1"
R_BYVAL2="cdkd-integ-eiu-byval-v2"
SPROD="CdkdExportInUseSubProd"
SCONS="CdkdExportInUseSubCons"
UPROD="CdkdExportInUseUnordProd"
UCONS="CdkdExportInUseUnordCons"
NPROD="CdkdExportInUseNestProd"
NCONS="CdkdExportInUseNestCons"
P_NEST_URL="/cdkd-integ/export-in-use/nested-producer-url"
QS1="cdkd-integ-export-in-use-sub1"
QS2="cdkd-integ-export-in-use-sub2"
QU1="cdkd-integ-export-in-use-unord1"
QU2="cdkd-integ-export-in-use-unord2"
P_SUB="/cdkd-integ/export-in-use/sub-arn"
P_UNORD="/cdkd-integ/export-in-use/unord-arn"

cleanup() {
  local rc=$?
  set +eu
  echo ""
  echo "==> Cleanup (errors during this block are tolerated)"
  for s in "${CONS}" "${ECONS}" "${CRCONS}" "${LATECONS}" "${SCONS}" "${UCONS}" "${NCONS}" "${NPROD}" "${PROD}" "${EPROD}" "${CRPROD}" "${LATEPROD}" "${SPROD}" "${UPROD}"; do
    ${CDKD} destroy "${s}" --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" --force >/dev/null 2>&1
  done
  for q in "${Q1}" "${Q2}" "${QL1}" "${QL2}" "${QS1}" "${QS2}" "${QU1}" "${QU2}"; do
    url=$(aws sqs get-queue-url --queue-name "${q}" --region "${AWS_REGION}" --query QueueUrl --output text 2>/dev/null)
    [ -n "${url}" ] && aws sqs delete-queue --queue-url "${url}" --region "${AWS_REGION}" >/dev/null 2>&1
  done
  for url in $(aws sqs list-queues --queue-name-prefix "${NPROD}" --region "${AWS_REGION}" --query 'QueueUrls[]' --output text 2>/dev/null | grep -v '^None$'); do
    aws sqs delete-queue --queue-url "${url}" --region "${AWS_REGION}" >/dev/null 2>&1
  done
  for p in "${P_ARN}" "${P_URL}" "${P_NESTED}" "${P_EMBRACE}" "${P_KEEP}" "${P_CR}" "${P_LATE}" "${P_LATE_NAME}" "${P_SUB}" "${P_UNORD}" "${P_NEST_URL}"; do
    aws ssm delete-parameter --name "${p}" --region "${AWS_REGION}" >/dev/null 2>&1
  done
  for lg in ${CR_LOG_GROUPS}; do
    aws logs delete-log-group --log-group-name "${lg}" --region "${AWS_REGION}" >/dev/null 2>&1
  done
  for r in "${R_NAMED1}" "${R_NAMED2}" "${R_BYVAL1}" "${R_BYVAL2}"; do
    aws iam delete-role --role-name "${r}" >/dev/null 2>&1
  done
  case "${BUCKET:-}" in
    cdkdexportinuseembrace?*) aws s3 rb "s3://${BUCKET}" --force --region "${AWS_REGION}" >/dev/null 2>&1 ;;
    "") ;;
    *) echo "teardown sweep refused: unexpected bucket name '${BUCKET}'" >&2 ;;
  esac
  exit ${rc}
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

param() { # usage: param <name> — prints the parameter's value
  aws ssm get-parameter --name "$1" --region "${AWS_REGION}" --query Parameter.Value --output text
}
queue_arn() { # usage: queue_arn <name>
  echo "arn:aws:sqs:${AWS_REGION}:${ACCOUNT_ID}:$1"
}
queue_url() { # usage: queue_url <name>
  aws sqs get-queue-url --queue-name "$1" --region "${AWS_REGION}" --query QueueUrl --output text
}
expect_eq() { # usage: expect_eq <what> <actual> <expected>
  if [ "$2" != "$3" ]; then
    echo "FAIL: $1: got '$2', expected '$3'" >&2
    exit 1
  fi
}

expect_refusal() { # usage: expect_refusal <stack> <consumer> <change|remove>
  local out rc=0
  out=$(CDKD_TEST_UPDATE=true ${CDKD} deploy "$1" --exclusively --region "${AWS_REGION}" \
    --state-bucket "${STATE_BUCKET}" 2>&1) || rc=$?
  echo "${out}" | tail -20
  expect_eq "exit code of the refused deploy of $1" "${rc}" "1"
  if ! grep -q "Cannot deploy stack" <<<"${out}"; then
    echo "FAIL: the refusal sentinel 'Cannot deploy stack' is missing" >&2
    exit 1
  fi
  if ! grep -q "  - $2 (${AWS_REGION}): imports export '.*', which this deploy would $3" <<<"${out}"; then
    echo "FAIL: the refusal does not name $2 with 'would $3'" >&2
    exit 1
  fi
}

echo "==> Step 1: deploy --all (phase 1)"
# go-to-k/cdkd#9250: the two computed-name producers go first, so a consumer that nothing orders
# after its producer still finds the export on its first deploy.
${CDKD} deploy "${SPROD}" "${UPROD}" --exclusively --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}"
${CDKD} deploy --all --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}"
expect_eq "consumer's queue ARN" "$(param "${P_ARN}")" "$(queue_arn "${Q1}")"
expect_eq "consumer's queue URL" "$(param "${P_URL}")" "$(queue_url "${Q1}")"
expect_eq "nested consumer's queue ARN" "$(param "${P_NESTED}")" "$(queue_arn "${Q1}")"
aws iam get-role --role-name "${R_BYVAL1}" --query Role.RoleName --output text >/dev/null
BUCKET=$(param "${P_EMBRACE}")
aws s3api head-bucket --bucket "${BUCKET}" --region "${AWS_REGION}"

cr_record() { # prints "<Timestamp> <Value> <exported value>"
  aws s3 cp "s3://${STATE_BUCKET}/cdkd/${CRPROD}/${AWS_REGION}/state.json" - \
    | jq -r '"\(.resources.Cr.properties.Timestamp // "") \(.resources.Cr.attributes.Value // "") \(.outputs.CdkdExportInUseCrValue // "")"'
}
read -r CR_TS0 CR_VAL0 CR_EXP0 <<<"$(cr_record)" || true
expect_eq "custom resource value after step 1" "${CR_VAL0:-}" "v1"
expect_eq "custom resource export after step 1" "${CR_EXP0:-}" "v1"
expect_eq "consumer's custom resource value" "$(param "${P_CR}")" "v1"
expect_eq "consumer's late-named queue ARN" "$(param "${P_LATE}")" "$(queue_arn "${QL1}")"
expect_eq "consumer's computed-export queue ARN" "$(param "${P_SUB}")" "$(queue_arn "${QS1}")"
expect_eq "unordered consumer's queue ARN" "$(param "${P_UNORD}")" "$(queue_arn "${QU1}")"

echo "==> Step 1a: an edit inside a nested stack leaves the exported URL alone, so it deploys (go-to-k/cdkd#9690)"
NEST_URL=$(param "${P_NEST_URL}")
visibility() {
  aws sqs get-queue-attributes --queue-url "${NEST_URL}" --region "${AWS_REGION}" \
    --attribute-names VisibilityTimeout --query Attributes.VisibilityTimeout --output text
}
expect_eq "nested queue's visibility timeout after step 1" "$(visibility)" "30"
CDKD_TEST_NESTED_VISIBILITY=60 ${CDKD} deploy "${NPROD}" --exclusively --dry-run --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}"
expect_eq "nested queue's visibility timeout after the dry run" "$(visibility)" "30"
CDKD_TEST_NESTED_VISIBILITY=60 ${CDKD} deploy "${NPROD}" --exclusively --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}"
expect_eq "nested queue's visibility timeout after the edit" "$(visibility)" "60"
expect_eq "consumer's nested queue URL after the edit" "$(param "${P_NEST_URL}")" "${NEST_URL}"
# Another queue behind the same export name: the value moves, so nothing may be touched.
CDKD_TEST_NESTED_VISIBILITY=60 expect_refusal "${NPROD}" "${NCONS}" change
expect_eq "nested queue's visibility timeout after the refusal" "$(visibility)" "60"

echo "==> Step 1b: the custom-resource producer alone, same value, deploys (go-to-k/cdkd#6865)"
${CDKD} deploy "${CRPROD}" --exclusively --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}"
read -r CR_TS1 CR_VAL1 CR_EXP1 <<<"$(cr_record)" || true
if [ -z "${CR_TS1:-}" ] || [ "${CR_TS1}" = "${CR_TS0}" ]; then
  echo "FAIL: the custom resource was not updated (Timestamp '${CR_TS1:-}', was '${CR_TS0}')" >&2
  exit 1
fi
expect_eq "custom resource value after step 1b" "${CR_VAL1:-}" "v1"
expect_eq "custom resource export after step 1b" "${CR_EXP1:-}" "v1"

echo "==> Step 1c: the custom-resource producer alone, value v2, fails after the update and rolls back"
# Count only log lines from here on: step 1b already logged a matching "REQUEST Update".
CR_LOG_SINCE_MS=$(( $(date +%s) * 1000 ))
CR_OUT=""
CR_RC=0
CR_OUT=$(CDKD_TEST_CR_VALUE=v2 ${CDKD} deploy "${CRPROD}" --exclusively --region "${AWS_REGION}" \
  --state-bucket "${STATE_BUCKET}" 2>&1) || CR_RC=$?
echo "${CR_OUT}" | tail -25
expect_eq "exit code of the rolled-back deploy of ${CRPROD}" "${CR_RC}" "1"
if ! grep -q "Cannot deploy stack" <<<"${CR_OUT}"; then
  echo "FAIL: the refusal sentinel 'Cannot deploy stack' is missing" >&2
  exit 1
fi
if ! grep -q "  - ${CRCONS} (${AWS_REGION}): imports export '.*', which this deploy would change" <<<"${CR_OUT}"; then
  echo "FAIL: the refusal does not name ${CRCONS} with 'would change'" >&2
  exit 1
fi
if ! grep -q "so this deploy fails and is rolled back" <<<"${CR_OUT}"; then
  echo "FAIL: the refusal is not worded as after the custom resource update" >&2
  exit 1
fi
read -r CR_TS2 CR_VAL2 CR_EXP2 <<<"$(cr_record)" || true
expect_eq "custom resource Timestamp after the rollback" "${CR_TS2:-}" "${CR_TS1}"
expect_eq "custom resource value after the rollback" "${CR_VAL2:-}" "v1"
expect_eq "custom resource export after the rollback" "${CR_EXP2:-}" "v1"
expect_eq "consumer's custom resource value after the rollback" "$(param "${P_CR}")" "v1"
saw_request() { # usage: saw_request <filter-pattern>; polls the handler's log (delivery lags)
  local n=0 hits
  while [ "${n}" -lt 12 ]; do
    hits=$(aws logs filter-log-events --log-group-name /aws/lambda/cdkd-integ-eiu-cr-on-event \
      --region "${AWS_REGION}" --start-time "${CR_LOG_SINCE_MS}" --filter-pattern "$1" --query 'events[].eventId' --output text) || return 1
    # Query event ids, not `length(...)`: --query applies per page, and an empty page prints
    # `None` or nothing.
    [ -n "$(tr '\t ' '\n\n' <<<"${hits}" | grep -v -e '^None$' -e '^$' || true)" ] && return 0
    n=$((n + 1))
    sleep 10
  done
  return 1
}
saw_request "\"REQUEST Update ${CR_TS1} v1\"" \
  || { echo "FAIL: the handler never saw the rollback's Update with Timestamp ${CR_TS1}" >&2; exit 1; }
saw_request '"REQUEST Update" v2' \
  || { echo "FAIL: the handler never saw the deploy's Update returning v2" >&2; exit 1; }

echo "==> Step 1d: a replacement only the deploy can see is refused before the queue is touched (go-to-k/cdkd#8949)"
late_name_version() {
  aws ssm get-parameter --name "${P_LATE_NAME}" --region "${AWS_REGION}" --query Parameter.Version --output text
}
LATE_V0=$(late_name_version)
LATE_RC=0
LATE_OUT=$(CDKD_TEST_LATE_NAME="${QL2}" ${CDKD} deploy "${LATEPROD}" --exclusively --region "${AWS_REGION}" \
  --state-bucket "${STATE_BUCKET}" 2>&1) || LATE_RC=$?
echo "${LATE_OUT}" | tail -25
expect_eq "exit code of the refused deploy of ${LATEPROD}" "${LATE_RC}" "1"
if ! grep -q "  - ${LATECONS} (${AWS_REGION}): imports export '.*', which this deploy would change" <<<"${LATE_OUT}"; then
  echo "FAIL: the refusal does not name ${LATECONS} with 'would change'" >&2
  exit 1
fi
if ! grep -q "The change was known only while this deploy was updating its resources" <<<"${LATE_OUT}"; then
  echo "FAIL: the refusal did not come from the deploy-time check" >&2
  exit 1
fi
queue_url "${QL1}" >/dev/null
assert_gone "the refused deploy created ${QL2}" aws sqs get-queue-url --queue-name "${QL2}" --region "${AWS_REGION}"
# The refused deploy updated the parameter, and the rollback wrote it back: two versions.
expect_eq "versions of the queue name parameter" "$(late_name_version)" "$((LATE_V0 + 2))"
expect_eq "the queue name parameter after the rollback" "$(param "${P_LATE_NAME}")" "${QL1}"
expect_eq "consumer's late-named queue ARN after the refusal" "$(param "${P_LATE}")" "$(queue_arn "${QL1}")"

echo "==> Step 2: the producer alone, replacing the exported queue, is refused"
expect_refusal "${PROD}" "${CONS}" "change"
expect_refusal "${PROD}" "${CONS}~Kid[A-Za-z0-9]*" "change"
queue_url "${Q1}" >/dev/null
assert_gone "the refused deploy created ${Q2}" aws sqs get-queue-url --queue-name "${Q2}" --region "${AWS_REGION}"

echo "==> Step 3: the embrace producer alone, removing the exported bucket, is refused"
expect_refusal "${EPROD}" "${ECONS}" "remove"
aws s3api head-bucket --bucket "${BUCKET}" --region "${AWS_REGION}"

echo "==> Step 3b: phase 2 diff of producer + consumer previews the consumer's changes"
DIFF_RC=0
DIFF_OUT=$(CDKD_TEST_UPDATE=true ${CDKD} diff "${PROD}" "${CONS}" --fail-on destructive \
  --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" 2>&1) || DIFF_RC=$?
echo "${DIFF_OUT}" | tail -25
expect_eq "exit code of the destructive diff" "${DIFF_RC}" "1"
if ! grep -q "destructive change(s) (--fail-on=destructive)" <<<"${DIFF_OUT}"; then
  echo "FAIL: the --fail-on=destructive summary sentinel is missing" >&2
  exit 1
fi
if ! grep -qE "^  ${CONS}: AWS::IAM::Role .*NamedByQueue.* will be replaced" <<<"${DIFF_OUT}"; then
  echo "FAIL: the diff does not list ${CONS}'s NamedByQueue as replaced" >&2
  exit 1
fi
if ! grep -qE "^  ${CONS}: AWS::IAM::Role .*NamedByValue.* will be replaced" <<<"${DIFF_OUT}"; then
  echo "FAIL: the diff does not list ${CONS}'s NamedByValue as replaced (go-to-k/cdkd#8789)" >&2
  exit 1
fi
if ! grep -qF "a value it reads from outside the stack may have changed" <<<"${DIFF_OUT}"; then
  echo "FAIL: the diff does not list ${CONS}'s nested stack as deployed again (go-to-k/cdkd#9495)" >&2
  exit 1
fi
if grep -q "No changes detected for stack ${CONS}" <<<"${DIFF_OUT}"; then
  echo "FAIL: the diff previews ${CONS} as unchanged" >&2
  exit 1
fi

echo "==> Step 3c: a diff of the consumer alone takes the producer too, and -e leaves it out (go-to-k/cdkd#9172)"
DEP_RC=0
DEP_OUT=$(CDKD_TEST_UPDATE=true ${CDKD} diff "${CONS}" --fail-on destructive \
  --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" 2>&1) || DEP_RC=$?
expect_eq "exit code of the consumer's destructive diff" "${DEP_RC}" "1"
if ! grep -qF "Including dependency stack ${PROD} (required by ${CONS})" <<<"${DEP_OUT}" ||
  ! grep -qE "^  ${PROD}: AWS::SQS::Queue .* will be replaced" <<<"${DEP_OUT}"; then
  echo "${DEP_OUT}" | tail -25
  echo "FAIL: the diff of ${CONS} does not list ${PROD}'s queue as replaced" >&2
  exit 1
fi
ALONE_RC=0
ALONE_OUT=$(CDKD_TEST_UPDATE=true ${CDKD} diff "${CONS}" -e --fail-on destructive \
  --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" 2>&1) || ALONE_RC=$?
if [ "${ALONE_RC}" -ne 0 ] || ! grep -q "No changes detected for stack ${CONS}" <<<"${ALONE_OUT}"; then
  echo "${ALONE_OUT}" | tail -25
  echo "FAIL: diff -e of ${CONS} exited ${ALONE_RC}, or shows a change of ${PROD}" >&2
  exit 1
fi
assert_gone "the diff created ${Q2}" aws sqs get-queue-url --queue-name "${Q2}" --region "${AWS_REGION}"
aws iam get-role --role-name "${R_NAMED1}" --query Role.RoleName --output text >/dev/null

echo "==> Step 3d: a consumer of the run that nothing orders after the producer is refused (go-to-k/cdkd#9250)"
UNORD_RC=0
UNORD_OUT=$(CDKD_TEST_UNORDERED_RENAME=true ${CDKD} deploy "${UPROD}" "${UCONS}" --exclusively \
  --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" 2>&1) || UNORD_RC=$?
echo "${UNORD_OUT}" | tail -25
expect_eq "exit code of the run with the unordered consumer" "${UNORD_RC}" "1"
if ! grep -qF "  - ${UCONS} (${AWS_REGION}): imports export 'CdkdExportInUseUnordProd-QueueArn', which this deploy would change (it deploys in this run, but nothing orders it after this stack)" <<<"${UNORD_OUT}"; then
  echo "FAIL: the refusal does not name ${UCONS} as unordered" >&2
  exit 1
fi
queue_url "${QU1}" >/dev/null
assert_gone "the refused deploy created ${QU2}" aws sqs get-queue-url --queue-name "${QU2}" --region "${AWS_REGION}"
expect_eq "unordered consumer's queue ARN after the refusal" "$(param "${P_UNORD}")" "$(queue_arn "${QU1}")"

echo "==> Step 4: phase 2 deploy --all goes through"
CDKD_TEST_UPDATE=true ${CDKD} deploy --all --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}"
expect_eq "consumer's queue ARN" "$(param "${P_ARN}")" "$(queue_arn "${Q2}")"
expect_eq "consumer's queue URL" "$(param "${P_URL}")" "$(queue_url "${Q2}")"
# go-to-k/cdkd#9496: the import in a nested stack is neither refused nor left on the old queue.
expect_eq "nested consumer's queue ARN" "$(param "${P_NESTED}")" "$(queue_arn "${Q2}")"
assert_gone "${Q1} survived its replacement" aws sqs get-queue-url --queue-name "${Q1}" --region "${AWS_REGION}"
aws iam get-role --role-name "${R_NAMED2}" --query Role.RoleName --output text >/dev/null
assert_gone "role ${R_NAMED1} survived its replacement" aws iam get-role --role-name "${R_NAMED1}"
aws iam get-role --role-name "${R_BYVAL2}" --query Role.RoleName --output text >/dev/null
assert_gone "role ${R_BYVAL1} survived its replacement" aws iam get-role --role-name "${R_BYVAL1}"
expect_eq "consumer's late-named queue ARN" "$(param "${P_LATE}")" "$(queue_arn "${QL2}")"
queue_url "${QL2}" >/dev/null
assert_gone "${QL1} survived its replacement" aws sqs get-queue-url --queue-name "${QL1}" --region "${AWS_REGION}"
expect_eq "embrace consumer's value" "$(param "${P_EMBRACE}")" "inlined"
NEST_URL2=$(param "${P_NEST_URL}")
if [ "${NEST_URL2}" = "${NEST_URL}" ]; then
  echo "FAIL: the nested producer's consumer kept the replaced queue's URL" >&2
  exit 1
fi
aws sqs get-queue-attributes --queue-url "${NEST_URL2}" --region "${AWS_REGION}" --attribute-names QueueArn >/dev/null
assert_gone "${NEST_URL} survived its removal" aws sqs get-queue-attributes --queue-url "${NEST_URL}" --region "${AWS_REGION}" --attribute-names QueueArn
# go-to-k/cdkd#9250: ordered by the computed Export.Name alone, the consumer read the new ARN.
expect_eq "consumer's computed-export queue ARN" "$(param "${P_SUB}")" "$(queue_arn "${QS2}")"
assert_gone "${QS1} survived its replacement" aws sqs get-queue-url --queue-name "${QS1}" --region "${AWS_REGION}"
assert_gone "bucket ${BUCKET} survived its removal" aws s3api head-bucket --bucket "${BUCKET}" --region "${AWS_REGION}"

echo "==> Step 5: destroy --all"
# Nothing orders the unordered pair for destroy either: its consumer goes first.
${CDKD} destroy "${UCONS}" --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" --force
CDKD_TEST_UPDATE=true ${CDKD} destroy --all --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" --force
for s in "${PROD}" "${CONS}" "${EPROD}" "${ECONS}" "${CRPROD}" "${CRCONS}" "${LATEPROD}" "${LATECONS}" "${SPROD}" "${SCONS}" "${UPROD}" "${UCONS}" "${NPROD}" "${NPROD}~Inside" "${NCONS}"; do
  assert_gone "state of ${s} survived destroy" aws s3api head-object --bucket "${STATE_BUCKET}" \
    --key "cdkd/${s}/${AWS_REGION}/state.json"
done
assert_gone "${Q2} survived destroy" aws sqs get-queue-url --queue-name "${Q2}" --region "${AWS_REGION}"
assert_gone "${QL2} survived destroy" aws sqs get-queue-url --queue-name "${QL2}" --region "${AWS_REGION}"
assert_gone "${QS2} survived destroy" aws sqs get-queue-url --queue-name "${QS2}" --region "${AWS_REGION}"
assert_gone "${NEST_URL2} survived destroy" aws sqs get-queue-attributes --queue-url "${NEST_URL2}" --region "${AWS_REGION}" --attribute-names QueueArn
assert_gone "${QU1} survived destroy" aws sqs get-queue-url --queue-name "${QU1}" --region "${AWS_REGION}"
for p in "${P_ARN}" "${P_URL}" "${P_NESTED}" "${P_EMBRACE}" "${P_KEEP}" "${P_CR}" "${P_LATE}" "${P_LATE_NAME}" "${P_SUB}" "${P_UNORD}" "${P_NEST_URL}"; do
  assert_gone "parameter ${p} survived destroy" aws ssm get-parameter --name "${p}" --region "${AWS_REGION}"
done
assert_gone "role ${R_NAMED2} survived destroy" aws iam get-role --role-name "${R_NAMED2}"
assert_gone "role ${R_BYVAL2} survived destroy" aws iam get-role --role-name "${R_BYVAL2}"

for lg in ${CR_LOG_GROUPS}; do
  out=$(aws logs delete-log-group --log-group-name "${lg}" --region "${AWS_REGION}" 2>&1) \
    || grep -q ResourceNotFoundException <<<"${out}" \
    || { echo "FAIL: could not delete log group ${lg}: ${out}" >&2; exit 1; }
done

trap - EXIT INT TERM
echo ""
echo "PASS: cross-stack-export-in-use"
