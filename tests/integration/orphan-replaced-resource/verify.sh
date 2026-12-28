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
# shellcheck source=../s3-versions.sh
. ../s3-versions.sh

STACK="CdkdOrphanReplacedResourceExample"
REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
LOG="${TMPDIR:-/tmp}/cdkd-9266-orphan.$$.log"
TOPIC_A="cdkd-integ-9266-topic-a"
TOPIC_B="cdkd-integ-9266-topic-b"

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET must be set" >&2
  exit 1
fi
if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: ${LOCAL_DIST} not found; run 'vp run build' first" >&2
  exit 1
fi
ACCOUNT="$(aws sts get-caller-identity --query Account --output text)"
topic_arn() { echo "arn:aws:sns:${REGION}:${ACCOUNT}:$1"; }

our_tables() {
  aws dynamodb list-tables --query "TableNames[?starts_with(@, '${STACK}-')]" --output text
}

cleanup() {
  if [ "${CLEANED_UP:-0}" = "1" ]; then
    return 0
  fi
  CLEANED_UP=1
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  rm -f "${LOG}" "${LOG}.state"
  node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  destroy_rc=$?
  # The orphaned resources: this test alone knows them.
  for t in $(our_tables 2>/dev/null); do
    aws dynamodb delete-table --table-name "${t}" >/dev/null || echo "WARN: table ${t} may be left" >&2
    aws dynamodb wait table-not-exists --table-name "${t}" >/dev/null 2>&1
  done
  for t in "${TOPIC_A}" "${TOPIC_B}"; do
    aws sns delete-topic --topic-arn "$(topic_arn "${t}")" >/dev/null || echo "WARN: topic ${t} may be left" >&2
  done
  # A failed destroy keeps its record: nothing else lists what is left.
  if [ "${destroy_rc}" -eq 0 ]; then
    s3_purge_prefix_versions "${STATE_BUCKET:-}" "${PREFIX}" all || true
  else
    s3_purge_prefix_versions "${STATE_BUCKET:-}" "${PREFIX}" noncurrent || true
  fi
  set -eu
}

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

cleanup
CLEANED_UP=0

run_cdkd() { # usage: CDKD_TEST_UPDATE=<modes> run_cdkd <cdkd args...>
  RC=0
  node "${LOCAL_DIST}" "$@" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
    </dev/null >"${LOG}" 2>&1 || RC=$?
}

expect_rc() { # usage: expect_rc <code> <what>
  if [ "${RC}" != "$1" ]; then
    echo "FAIL: $2: expected exit $1, got ${RC}" >&2
    cat "${LOG}" >&2
    exit 1
  fi
}

expect_log() { # usage: expect_log <fixed string>
  if ! grep -qF -- "$1" "${LOG}"; then
    echo "FAIL: output lacks: $1" >&2
    cat "${LOG}" >&2
    exit 1
  fi
}

expect_no_log() { # usage: expect_no_log <fixed string>
  if grep -qF -- "$1" "${LOG}"; then
    echo "FAIL: output unexpectedly contains: $1" >&2
    cat "${LOG}" >&2
    exit 1
  fi
}

old_copies() { # the logical ids supersededResources lists, sorted
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | node -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      const rows = JSON.parse(s).supersededResources ?? [];
      console.log(rows.map((r) => r.logicalId).sort().join(","));
    });'
}

logical_id() { # usage: logical_id <prefix>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | node -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      console.log(Object.keys(JSON.parse(s).resources).find((k) => k.startsWith(process.argv[1]) && !k.includes("ServiceRole")));
    });' "$1"
}

physical_id() { # usage: physical_id <logical id>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | node -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      console.log(JSON.parse(s).resources[process.argv[1]]?.physicalId ?? "");
    });' "$1"
}

fn_env() { # usage: fn_env <variable>
  aws lambda get-function-configuration --function-name "${FN}" \
    --query "Environment.Variables.$1" --output text
}

expect_originals_alive() { # usage: expect_originals_alive <when>
  local count
  count="$(aws dynamodb scan --table-name "${TABLE_1}" --consistent-read --query Count --output text)"
  [ "${count}" = "1" ] || { echo "FAIL: $1: the original table lost its item (count ${count})" >&2; exit 1; }
  aws sns get-topic-attributes --topic-arn "$(topic_arn "${TOPIC_A}")" >/dev/null ||
    { echo "FAIL: $1: the original topic is gone" >&2; exit 1; }
  aws dynamodb describe-table --table-name "${TABLE_2}" >/dev/null ||
    { echo "FAIL: $1: the new table is gone" >&2; exit 1; }
  aws sns get-topic-attributes --topic-arn "$(topic_arn "${TOPIC_B}")" >/dev/null ||
    { echo "FAIL: $1: the new topic is gone" >&2; exit 1; }
}

echo "==> Phase 1: baseline deploy, one item in the table"
CDKD_TEST_UPDATE="" run_cdkd deploy "${STACK}" --yes
expect_rc 0 "baseline deploy"
TABLE_1="$(our_tables)"
FN="$(physical_id "$(logical_id Fn)")"
[ -n "${TABLE_1}" ] || { echo "FAIL: no table after the baseline deploy" >&2; exit 1; }
aws dynamodb put-item --table-name "${TABLE_1}" --item '{"id":{"S":"order-1"}}'

echo "==> Phase 2: an environment update beside a secret is applied, and nothing says otherwise (#9267)"
CDKD_TEST_UPDATE="env" run_cdkd deploy "${STACK}" --yes
expect_rc 0 "environment update"
expect_no_log "create-only Environment"
expect_no_log "--recreate-via"
QUEUE_ARN="$(fn_env QUEUE_ARN)"
case "${QUEUE_ARN}" in
  arn:aws:sqs:*) ;;
  *) echo "FAIL: the new environment value did not reach AWS (got: ${QUEUE_ARN})" >&2; exit 1 ;;
esac

TOKEN="$(fn_env TOKEN)"
[ "${#TOKEN}" -ge 16 ] || { echo "FAIL: the secret did not reach the function" >&2; exit 1; }

echo "==> Phase 3: a deploy replaces the table and the topic, then fails"
CDKD_TEST_UPDATE="env,replace,fail" run_cdkd deploy "${STACK}" --no-rollback --force-stateful-recreation --yes
expect_rc 1 "failing deploy"
TABLE_ID="$(logical_id Orders)"
TOPIC_ID="$(logical_id Topic)"
TABLE_2="$(physical_id "${TABLE_ID}")"
TOPIC_ROW="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | node -e '
  let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
    console.log(JSON.stringify(JSON.parse(s).supersededResources.find((r) => r.logicalId === process.argv[1])));
  });' "${TOPIC_ID}")"
[ "$(old_copies)" = "${TABLE_ID},${TOPIC_ID}" ] ||
  { echo "FAIL: state does not list both old copies (got: $(old_copies))" >&2; cat "${LOG}" >&2; exit 1; }
expect_originals_alive "after the failed deploy"

echo "==> Phase 4: --dry-run names the old copy and writes nothing (#9266)"
CDKD_TEST_UPDATE="env,replace" run_cdkd orphan "${STACK}/Orders" --dry-run
expect_rc 0 "orphan --dry-run"
expect_log "its old copy ${TABLE_1} (AWS::DynamoDB::Table) stays in AWS"
[ "$(old_copies)" = "${TABLE_ID},${TOPIC_ID}" ] || { echo "FAIL: --dry-run changed the state" >&2; exit 1; }

echo "==> Phase 5: both orphan commands let go of the old copy with the resource"
CDKD_TEST_UPDATE="env,replace" run_cdkd orphan "${STACK}/Orders" --yes
expect_rc 0 "cdkd orphan"
expect_log "its old copy ${TABLE_1} (AWS::DynamoDB::Table) stays in AWS"
[ "$(old_copies)" = "${TOPIC_ID}" ] || { echo "FAIL: cdkd orphan kept the table's old copy, or dropped the topic's" >&2; exit 1; }
CDKD_TEST_UPDATE="env,replace" run_cdkd state orphan "${STACK}" --resource "${TOPIC_ID}" --yes
expect_rc 0 "cdkd state orphan --resource"
expect_log "${TOPIC_A} (AWS::SNS::Topic) stays in AWS"
LEFT="$(old_copies)" # on its own line, so a failed read stops the test
[ "${LEFT}" = "" ] || { echo "FAIL: cdkd state orphan kept the topic's old copy" >&2; exit 1; }

echo "==> Phase 6: a rollback, a later deploy and a destroy all leave the originals alone"
CDKD_TEST_UPDATE="" run_cdkd rollback "${STACK}" --force
expect_rc 2 "rollback past the orphaned resources"
# The rollback cannot restore the orphaned topic, so it leaves its reader as the deploy made it (#9429).
expect_log "leaving $(logical_id Fn) as the deploy left it"
[ "$(fn_env TOPIC_ARN)" = "$(topic_arn "${TOPIC_B}")" ] ||
  { echo "FAIL: the rollback moved the function off the topic the deploy gave it" >&2; exit 1; }
expect_originals_alive "after the rollback"

CDKD_TEST_UPDATE="env,without" run_cdkd diff "${STACK}"
expect_rc 0 "diff"
expect_no_log "an earlier deploy replaced, to delete"
CDKD_TEST_UPDATE="env,without" run_cdkd deploy "${STACK}" --yes
expect_rc 0 "deploy without the orphaned resources"
expect_no_log "superseded by an earlier deploy"
expect_originals_alive "after the next deploy"

CDKD_TEST_UPDATE="env,without,readd" run_cdkd deploy "${STACK}" --yes
expect_rc 0 "putting the original table definition back"
expect_originals_alive "after the table was put back"
TABLE_NEW="$(physical_id "${TABLE_ID}")"
case "${TABLE_NEW}" in
  "" | "${TABLE_1}" | "${TABLE_2}") echo "FAIL: the re-added table took an orphaned table's name (${TABLE_NEW})" >&2; exit 1 ;;
esac

echo "==> Phase 6b: the state cdkd 0.388.0 left, an old copy whose own record is gone"
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - >"${LOG}.state"
node -e '
  const fs = require("fs");
  const [file, row] = process.argv.slice(1);
  const state = JSON.parse(fs.readFileSync(file, "utf8"));
  state.supersededResources = [JSON.parse(row)];
  fs.writeFileSync(file, JSON.stringify(state));' "${LOG}.state" "${TOPIC_ROW}"
aws s3 cp "${LOG}.state" "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null
rm -f "${LOG}.state"
CDKD_TEST_UPDATE="env,without,readd,retopic" run_cdkd deploy "${STACK}" --yes
expect_rc 1 "a deploy that wants the old copy's name"
expect_log "cdkd state orphan ${STACK} --resource ${TOPIC_ID}"
CDKD_TEST_UPDATE="" run_cdkd state orphan "${STACK}" --resource "${TOPIC_ID}" --yes
expect_rc 0 "releasing an old copy that has no record of its own"
expect_log "${TOPIC_A} (AWS::SNS::Topic) stays in AWS"
LEFT="$(old_copies)"
[ "${LEFT}" = "" ] || { echo "FAIL: the old copy is still listed (${LEFT})" >&2; exit 1; }

RC=0
CDKD_TEST_UPDATE="env,without,readd" node "${LOCAL_DIST}" destroy "${STACK}" --force \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" </dev/null >"${LOG}" 2>&1 || RC=$?
expect_rc 0 "destroy"
expect_originals_alive "after the destroy"
assert_gone "state.json is still there after the destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

echo "==> No version of any state object holds the secret"
KEYS="$(aws s3api list-object-versions --bucket "${STATE_BUCKET}" --prefix "${PREFIX}" \
  --query 'Versions[].[Key,VersionId]' --output text)"
[ -n "${KEYS}" ] || { echo "FAIL: no state version to search" >&2; exit 1; }
while IFS=$'\t' read -r key vid; do
  BODY="$(aws s3api get-object --bucket "${STATE_BUCKET}" --key "${key}" --version-id "${vid}" /dev/stdout </dev/null)"
  if grep -qF -- "${TOKEN}" <<<"${BODY}"; then
    echo "FAIL: ${key} version ${vid} holds the secret" >&2
    exit 1
  fi
done <<<"${KEYS}"

echo "==> Phase 7: the test deletes what it orphaned"
cleanup
LEFT="$(our_tables)"
[ -z "${LEFT}" ] || { echo "FAIL: a table is left: ${LEFT}" >&2; exit 1; }
for t in "${TOPIC_A}" "${TOPIC_B}"; do
  assert_gone "topic ${t} is left" aws sns get-topic-attributes --topic-arn "$(topic_arn "${t}")"
done

s3_purge_prefix_versions "${STATE_BUCKET}" "${PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${PREFIX}" "stack state teardown"

echo "PASS: orphan-replaced-resource"
