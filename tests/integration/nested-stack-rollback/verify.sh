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

REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"

STACK="CdkdNestedRollback3754"
CHILD_STACK="${STACK}~Child"
GRAND_STACK="${CHILD_STACK}~Grand"

REPO_ROOT="$(git rev-parse --show-toplevel)"
TEST_DIR="${REPO_ROOT}/tests/integration/nested-stack-rollback"
CLI="node ${REPO_ROOT}/dist/cli.js"

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "[verify] FAIL: STATE_BUCKET env var is required"
  exit 1
fi

PARENT_STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
CHILD_STATE_KEY="cdkd/${CHILD_STACK}/${REGION}/state.json"
PARENT_JOURNAL_KEY="cdkd/${STACK}/${REGION}/rollback-journal.json"
CHILD_JOURNAL_KEY="cdkd/${CHILD_STACK}/${REGION}/rollback-journal.json"
GRAND_STATE_KEY="cdkd/${GRAND_STACK}/${REGION}/state.json"
GRAND_JOURNAL_KEY="cdkd/${GRAND_STACK}/${REGION}/rollback-journal.json"
LOG_DIR="$(mktemp -d)"
echo "[verify] region=${REGION} stack=${STACK} state-bucket=${STATE_BUCKET} logs=${LOG_DIR}"

CHILD_QUEUE_URL=""
GRAND_PARAM=""
FED_PARAM=""
FEED_NAME="/cdkd-integ/nested-stack-rollback/feed"

read_state() { # usage: read_state <key>  -> body on stdout, or nothing when absent
  aws s3 cp "s3://${STATE_BUCKET}/$1" - 2>"${LOG_DIR}/s3-read.err" || true
}

live_vt() { # usage: live_vt <queue-url>
  aws sqs get-queue-attributes --queue-url "$1" --attribute-names VisibilityTimeout \
    --region "${REGION}" --query 'Attributes.VisibilityTimeout' --output text
}

assert_nested() { # usage: assert_nested <where> <expected VisibilityTimeout>: both nested depths
  local vt value
  vt="$(live_vt "${CHILD_QUEUE_URL}")" || return 1
  value="$(aws ssm get-parameter --name "${GRAND_PARAM}" --region "${REGION}" --query Parameter.Value --output text)" || return 1
  if [ "${vt}" != "$2" ] || [ "${value}" != "vt-$2" ]; then
    echo "[verify] FAIL: $1: child VisibilityTimeout=${vt} (expected $2), grandchild value=${value} (expected vt-$2)"
    exit 1
  fi
}

fail_in_grandchild() { # leaves both depths at 60 and a journal at all three levels
  local rc=0
  CHILD_VT=60 WITH_GRAND=true GRAND_FAIL=true ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
    --no-rollback > "${LOG_DIR}/grand-fail.log" 2>&1 || rc=$?
  if [ "${rc}" -eq 0 ]; then
    echo "[verify] FAIL: the GRAND_FAIL deploy unexpectedly SUCCEEDED"
    exit 1
  fi
  assert_nested "premise: after the failure in the grandchild" 60
  for key in "${PARENT_JOURNAL_KEY}" "${CHILD_JOURNAL_KEY}" "${GRAND_JOURNAL_KEY}"; do
    if ! aws s3api head-object --bucket "${STATE_BUCKET}" --key "${key}" >/dev/null 2>&1; then
      sed 's/^/  /' "${LOG_DIR}/grand-fail.log"
      echo "[verify] FAIL: premise: ${key} is missing after the failure in the grandchild"
      exit 1
    fi
  done
}

assert_refused_update_kept() { # usage: assert_refused_update_kept <segment reason> <log name>
  local kept
  kept="$(read_state "${GRAND_JOURNAL_KEY}" | jq -r --arg reason "$1" '.segments[-1] | select(.reason == $reason)
    | .failedOperations[] | select(.changeType == "UPDATE" and .attemptedProperties != null) | .logicalId')"
  if [ "${kept}" != "GrandParam" ]; then
    sed 's/^/  /' "${LOG_DIR}/$2.log"
    echo "[verify] FAIL: premise: the grandchild's journal does not keep the refused update (got '${kept}')"
    exit 1
  fi
}

refuse_in_grandchild() { # the automatic rollback leaves both depths at 45 and keeps the refused update journaled
  local rc=0
  CHILD_VT=60 WITH_GRAND=true GRAND_REFUSED=true ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
    > "${LOG_DIR}/grand-refused.log" 2>&1 || rc=$?
  if [ "${rc}" -eq 0 ]; then
    echo "[verify] FAIL: the GRAND_REFUSED deploy unexpectedly SUCCEEDED"
    exit 1
  fi
  assert_nested "after the automatic rollback of a refused grandchild update" 45
  assert_refused_update_kept auto-rollback-clean grand-refused
}

rollback_ok() { # usage: rollback_ok <log name> <stack> [flags]
  local log="${LOG_DIR}/$1.log" rc=0
  shift
  ${CLI} rollback "$@" --state-bucket "${STATE_BUCKET}" --force > "${log}" 2>&1 || rc=$?
  if [ "${rc}" -ne 0 ]; then
    sed 's/^/  /' "${log}"
    echo "[verify] FAIL: cdkd rollback $* exited ${rc}"
    exit 1
  fi
}

assert_nothing_to_deploy() { # usage: assert_nothing_to_deploy <log name>
  deploy_grand "$1"
  if ! grep -q "No changes detected" "${LOG_DIR}/$1.log" || grep -q "${UNFINISHED}" "${LOG_DIR}/$1.log"; then
    sed 's/^/  /' "${LOG_DIR}/$1.log"
    echo "[verify] FAIL: the $1 deploy found something to do"
    exit 1
  fi
}

deploy_grand() { # usage: deploy_grand <log name>: the previous template
  local rc=0
  CHILD_VT=45 WITH_GRAND=true ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
    > "${LOG_DIR}/$1.log" 2>&1 || rc=$?
  if [ "${rc}" -ne 0 ]; then
    sed 's/^/  /' "${LOG_DIR}/$1.log"
    echo "[verify] FAIL: the $1 deploy exited ${rc}"
    exit 1
  fi
}

put_feed() { # usage: put_feed <value>
  aws ssm put-parameter --name "${FEED_NAME}" --type String --value "$1" --overwrite --region "${REGION}" >/dev/null
}

assert_fed() { # usage: assert_fed <where> <expected value>
  local value
  value="$(aws ssm get-parameter --name "${FED_PARAM}" --region "${REGION}" --query Parameter.Value --output text)" || return 1
  if [ "${value}" != "$2" ]; then
    echo "[verify] FAIL: $1: the nested stack's Fed value is '${value}' (expected '$2')"
    exit 1
  fi
}

fail_after_fed_moves() { # usage: fail_after_fed_moves <log name> [flags]: only the SSM value moved
  local log="${LOG_DIR}/$1.log" rc=0
  shift
  put_feed two
  CHILD_VT=45 WITH_GRAND=true INJECT_FAIL=true ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
    "$@" > "${log}" 2>&1 || rc=$?
  if [ "${rc}" -eq 0 ] || ! grep -q "Updating nested stack ${CHILD_STACK}" "${log}"; then
    sed 's/^/  /' "${log}"
    echo "[verify] FAIL: premise: the deploy exited ${rc}, or did not run the nested stack"
    exit 1
  fi
}

assert_no_journals() {
  for key in "${PARENT_JOURNAL_KEY}" "${CHILD_JOURNAL_KEY}" "${GRAND_JOURNAL_KEY}"; do
    assert_gone "$1: ${key} survived" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${key}"
  done
}

cleanup() {
  rc=$?
  if [ "${rc}" -ne 0 ]; then
    echo "[verify] FAIL (exit ${rc}) - attempting cleanup"
    if aws s3api head-object --bucket "${STATE_BUCKET}" --key "${PARENT_STATE_KEY}" >/dev/null 2>&1; then
      echo "[verify] cleanup: cdkd destroy ${STACK}"
      ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force || true
    fi
    if [ -n "${CHILD_QUEUE_URL}" ]; then
      aws sqs delete-queue --queue-url "${CHILD_QUEUE_URL}" --region "${REGION}" >/dev/null 2>&1 || true
    fi
    if [ -n "${GRAND_PARAM}" ]; then
      aws ssm delete-parameter --name "${GRAND_PARAM}" --region "${REGION}" >/dev/null 2>&1 || true
    fi
  fi
  if [ -n "${FED_PARAM}" ]; then
    aws ssm delete-parameter --name "${FED_PARAM}" --region "${REGION}" >/dev/null 2>&1 || true
  fi
  aws ssm delete-parameter --name "${FEED_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  echo "[verify] cleanup: remove sidecars"
  aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/" --recursive >/dev/null 2>&1 || true
  aws s3 rm "s3://${STATE_BUCKET}/cdkd/${CHILD_STACK}/" --recursive >/dev/null 2>&1 || true
  aws s3 rm "s3://${STATE_BUCKET}/cdkd/${GRAND_STACK}/" --recursive >/dev/null 2>&1 || true
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

echo "[verify] step 1: install + build cdkd (root) + fixture deps"
(cd "${REPO_ROOT}" && CI=true pnpm install)
(cd "${REPO_ROOT}" && vp run build)
cd "${TEST_DIR}"
if [ ! -d node_modules ]; then
  CI=true pnpm install --ignore-workspace
fi

echo "[verify] step 2: deploy v1 (child VisibilityTimeout=30)"
set +e
CHILD_VT=30 ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" > "${LOG_DIR}/deploy1.log" 2>&1
RC1=$?
set -e
sed 's/^/  /' "${LOG_DIR}/deploy1.log"
if [ "${RC1}" -ne 0 ]; then
  echo "[verify] FAIL: v1 deploy exited ${RC1}"
  exit 1
fi

CHILD_BODY_1="$(read_state "${CHILD_STATE_KEY}")"
CHILD_QUEUE_URL="$(printf '%s' "${CHILD_BODY_1}" | jq -r '.resources.ChildQueue.physicalId // empty')"
if [ -z "${CHILD_QUEUE_URL}" ]; then
  echo "[verify] FAIL: no ChildQueue physicalId in ${CHILD_STATE_KEY}"
  cat "${LOG_DIR}/s3-read.err" || true
  exit 1
fi
PARENT_BODY_1="$(read_state "${PARENT_STATE_KEY}")"
URL_1="$(printf '%s' "${PARENT_BODY_1}" | jq -r '.resources.Child.properties.TemplateURL | tostring')"
VT_1="$(live_vt "${CHILD_QUEUE_URL}")"
if [ "${VT_1}" != "30" ]; then
  echo "[verify] FAIL: premise: live child VisibilityTimeout after v1 is '${VT_1}' (expected 30)"
  exit 1
fi
echo "[verify] step 2 ok: child queue ${CHILD_QUEUE_URL} VisibilityTimeout=30; Child TemplateURL=${URL_1}"

echo "[verify] step 3: deploy CHILD_VT=45 + INJECT_FAIL (automatic rollback expected)"
set +e
CHILD_VT=45 INJECT_FAIL=true ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --verbose \
  > "${LOG_DIR}/deploy2.log" 2>&1
RC2=$?
set -e
grep -E 'nested stack|Rollback|FailingQueue|Child|rollback' "${LOG_DIR}/deploy2.log" | sed 's/^/  /' || true
if [ "${RC2}" -eq 0 ]; then
  echo "[verify] FAIL: the INJECT_FAIL deploy unexpectedly SUCCEEDED"
  exit 1
fi
if ! grep -q "Updating nested stack ${CHILD_STACK}" "${LOG_DIR}/deploy2.log"; then
  echo "[verify] FAIL: premise: the phase-2 deploy never updated the nested child"
  exit 1
fi
if ! grep -qE 'Rollback: Child restored' "${LOG_DIR}/deploy2.log"; then
  echo "[verify] FAIL: premise: the automatic rollback did not report restoring the Child row"
  exit 1
fi

PARENT_BODY_2="$(read_state "${PARENT_STATE_KEY}")"
URL_2="$(printf '%s' "${PARENT_BODY_2}" | jq -r '.resources.Child.properties.TemplateURL | tostring')"
CHILD_BODY_2="$(read_state "${CHILD_STATE_KEY}")"
STATE_VT_2="$(printf '%s' "${CHILD_BODY_2}" | jq -r '.resources.ChildQueue.properties.VisibilityTimeout | tostring')"
VT_2="$(live_vt "${CHILD_QUEUE_URL}")"
echo "[verify] after rollback: parent Child TemplateURL=${URL_2} (v1: ${URL_1})"
echo "[verify] after rollback: child state VisibilityTimeout=${STATE_VT_2}, LIVE VisibilityTimeout=${VT_2}"

if [ "${URL_2}" != "${URL_1}" ]; then
  echo "[verify] FAIL: the parent's Child row was not restored to its v1 TemplateURL"
  exit 1
fi
if [ "${VT_2}" != "30" ] || [ "${STATE_VT_2}" != "30" ]; then
  echo "[verify] FAIL: the rollback reported the Child row restored, but the nested child was NOT reverted (live=${VT_2}, state=${STATE_VT_2}, expected 30)"
  exit 1
fi
echo "[verify] step 3 ok: the automatic rollback reverted the nested child to VisibilityTimeout=30"
assert_gone "the child rollback journal survived a clean automatic rollback" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${CHILD_JOURNAL_KEY}"

echo "[verify] step 3b: deploy CHILD_VT=60 + INJECT_FAIL --no-rollback (child updated, nothing reverted)"
set +e
CHILD_VT=60 INJECT_FAIL=true ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --no-rollback \
  > "${LOG_DIR}/deploy2b.log" 2>&1
RC2B=$?
set -e
if [ "${RC2B}" -eq 0 ]; then
  echo "[verify] FAIL: the --no-rollback INJECT_FAIL deploy unexpectedly SUCCEEDED"
  exit 1
fi
VT_2B="$(live_vt "${CHILD_QUEUE_URL}")"
if [ "${VT_2B}" != "60" ]; then
  sed 's/^/  /' "${LOG_DIR}/deploy2b.log"
  echo "[verify] FAIL: premise: the --no-rollback deploy left the child at '${VT_2B}' (expected 60)"
  exit 1
fi
for key in "${PARENT_JOURNAL_KEY}" "${CHILD_JOURNAL_KEY}"; do
  if ! aws s3api head-object --bucket "${STATE_BUCKET}" --key "${key}" >/dev/null 2>&1; then
    echo "[verify] FAIL: premise: ${key} is missing after the --no-rollback failure"
    exit 1
  fi
done

echo "[verify] step 3c: cdkd rollback (no synth) reverts the nested child from its journal"
set +e
${CLI} rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --force > "${LOG_DIR}/rollback.log" 2>&1
RCRB=$?
set -e
sed 's/^/  /' "${LOG_DIR}/rollback.log"
if [ "${RCRB}" -ne 0 ]; then
  echo "[verify] FAIL: cdkd rollback exited ${RCRB}"
  exit 1
fi
CHILD_BODY_3="$(read_state "${CHILD_STATE_KEY}")"
STATE_VT_3="$(printf '%s' "${CHILD_BODY_3}" | jq -r '.resources.ChildQueue.properties.VisibilityTimeout | tostring')"
VT_3="$(live_vt "${CHILD_QUEUE_URL}")"
if [ "${VT_3}" != "30" ] || [ "${STATE_VT_3}" != "30" ]; then
  echo "[verify] FAIL: cdkd rollback did not revert the nested child (live=${VT_3}, state=${STATE_VT_3}, expected 30)"
  exit 1
fi
for key in "${PARENT_JOURNAL_KEY}" "${CHILD_JOURNAL_KEY}"; do
  assert_gone "${key} survived a clean cdkd rollback" \
    aws s3api head-object --bucket "${STATE_BUCKET}" --key "${key}"
done
echo "[verify] step 3c ok: cdkd rollback reverted the nested child to VisibilityTimeout=30 and cleared both journals"

echo "[verify] step 3d: successful deploy CHILD_VT=45 (the root sweeps the child journal)"
set +e
CHILD_VT=45 ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" > "${LOG_DIR}/deploy3.log" 2>&1
RC3D=$?
set -e
if [ "${RC3D}" -ne 0 ]; then
  sed 's/^/  /' "${LOG_DIR}/deploy3.log"
  echo "[verify] FAIL: the successful CHILD_VT=45 deploy exited ${RC3D}"
  exit 1
fi
if [ "$(live_vt "${CHILD_QUEUE_URL}")" != "45" ]; then
  echo "[verify] FAIL: premise: the successful deploy did not update the child"
  exit 1
fi
assert_gone "the child's pending journal survived the parent's successful deploy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${CHILD_JOURNAL_KEY}"
echo "[verify] step 3d ok: no child journal after a successful deploy"

UNFINISHED="an earlier deploy left its update unfinished"

echo "[verify] step 3e: a failure two levels down, then the previous template"
deploy_grand grand-baseline
GRAND_PARAM="$(read_state "${GRAND_STATE_KEY}" | jq -r '.resources.GrandParam.physicalId // empty')"
if [ -z "${GRAND_PARAM}" ]; then
  echo "[verify] FAIL: no GrandParam physicalId in ${GRAND_STATE_KEY}"
  exit 1
fi
assert_nested "premise: the baseline" 45
fail_in_grandchild
CHILD_VT=45 WITH_GRAND=true ${CLI} diff "${STACK}" --state-bucket "${STATE_BUCKET}" > "${LOG_DIR}/diff.log" 2>&1
if ! grep -q "${UNFINISHED}" "${LOG_DIR}/diff.log"; then
  sed 's/^/  /' "${LOG_DIR}/diff.log"
  echo "[verify] FAIL: cdkd diff of the previous template does not show the unfinished nested stack"
  exit 1
fi
deploy_grand grand-previous
if ! grep -q "${UNFINISHED}" "${LOG_DIR}/grand-previous.log"; then
  sed 's/^/  /' "${LOG_DIR}/grand-previous.log"
  echo "[verify] FAIL: the previous-template deploy did not say why it runs the nested stack again"
  exit 1
fi
assert_nested "after deploying the previous template" 45
assert_no_journals "after deploying the previous template"
deploy_grand grand-again
if ! grep -q "No changes detected" "${LOG_DIR}/grand-again.log"; then
  sed 's/^/  /' "${LOG_DIR}/grand-again.log"
  echo "[verify] FAIL: a second deploy of the previous template still finds something to do"
  exit 1
fi
echo "[verify] step 3e ok: the previous template put back both nested depths"

echo "[verify] step 3f: the same failure, then cdkd rollback"
fail_in_grandchild
set +e
${CLI} rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --force > "${LOG_DIR}/rollback-plain.log" 2>&1
RC3F=$?
set -e
if [ "${RC3F}" -eq 0 ] || ! grep -q -- "--revert-failed" "${LOG_DIR}/rollback-plain.log"; then
  sed 's/^/  /' "${LOG_DIR}/rollback-plain.log"
  echo "[verify] FAIL: a plain rollback over an unreverted grandchild exited ${RC3F} without naming --revert-failed"
  exit 1
fi
assert_nested "after the refused plain rollback" 60
set +e
${CLI} rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --revert-failed --force > "${LOG_DIR}/rollback-failed.log" 2>&1
RC3F=$?
set -e
if [ "${RC3F}" -ne 0 ]; then
  sed 's/^/  /' "${LOG_DIR}/rollback-failed.log"
  echo "[verify] FAIL: cdkd rollback --revert-failed exited ${RC3F}"
  exit 1
fi
assert_nested "after cdkd rollback --revert-failed" 45
assert_gone "after --revert-failed: ${PARENT_JOURNAL_KEY} survived" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${PARENT_JOURNAL_KEY}"
deploy_grand grand-after-rollback
assert_nested "after the deploy that follows the rollback" 45
assert_no_journals "after the deploy that follows the rollback"
echo "[verify] step 3f ok: --revert-failed reverted both nested depths"

echo "[verify] step 3g: AWS refuses an update two levels down, the automatic rollback, then each next command"
refuse_in_grandchild
CHILD_VT=45 WITH_GRAND=true ${CLI} diff "${STACK}" --state-bucket "${STATE_BUCKET}" > "${LOG_DIR}/diff-refused.log" 2>&1
if grep -q "${UNFINISHED}" "${LOG_DIR}/diff-refused.log"; then
  sed 's/^/  /' "${LOG_DIR}/diff-refused.log"
  echo "[verify] FAIL: cdkd diff calls a nested stack unfinished that the automatic rollback reverted"
  exit 1
fi
assert_nothing_to_deploy refused-previous
assert_no_journals "after the previous template"
refuse_in_grandchild
set +e
${CLI} rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --force > "${LOG_DIR}/rollback-refused.log" 2>&1
RC3G=$?
set -e
if [ "${RC3G}" -ne 0 ]; then
  sed 's/^/  /' "${LOG_DIR}/rollback-refused.log"
  echo "[verify] FAIL: a plain cdkd rollback after a clean automatic rollback exited ${RC3G}"
  exit 1
fi
assert_nested "after the plain rollback" 45
assert_gone "after the plain rollback: ${PARENT_JOURNAL_KEY} survived" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${PARENT_JOURNAL_KEY}"
assert_nothing_to_deploy refused-after-rollback
assert_no_journals "after the deploy that follows the plain rollback"

refuse_in_grandchild
rollback_ok refused-revert-failed "${STACK}" --revert-failed
assert_nested "after --revert-failed over a finished automatic rollback" 45
assert_nothing_to_deploy refused-after-revert-failed
assert_no_journals "after the deploy that follows that --revert-failed"
echo "[verify] step 3g ok: a reverted nested failure leaves nothing to do"

echo "[verify] step 3g2: only an SSM value the nested stack reads moves, then both rollbacks"
export FEED_KEY="${FEED_NAME}"
put_feed one
deploy_grand feed-baseline
FED_PARAM="$(read_state "${CHILD_STATE_KEY}" | jq -r '.resources.Fed.physicalId // empty')"
if [ -z "${FED_PARAM}" ]; then
  echo "[verify] FAIL: no Fed physicalId in ${CHILD_STATE_KEY}"
  exit 1
fi
assert_fed "premise: the baseline" one
fail_after_fed_moves feed-auto
assert_fed "after the automatic rollback" one
fail_after_fed_moves feed-kept --no-rollback
assert_fed "premise: after --no-rollback" two
rollback_ok feed-rollback "${STACK}"
assert_fed "after cdkd rollback" one
deploy_grand feed-again
assert_fed "after the deploy that follows cdkd rollback" two
assert_no_journals "after the deploy that follows cdkd rollback"
echo "[verify] step 3g2 ok: both rollbacks reverted a nested stack whose own row stayed the same"

echo "[verify] step 3g3: a resource orphaned from the nested stack's own record is created again"
aws ssm delete-parameter --name "${FED_PARAM}" --region "${REGION}"
${CLI} state orphan "${CHILD_STACK}" --resource Fed --yes --stack-region "${REGION}" \
  --state-bucket "${STATE_BUCKET}" > "${LOG_DIR}/orphan-fed.log" 2>&1 || {
  sed 's/^/  /' "${LOG_DIR}/orphan-fed.log"
  echo "[verify] FAIL: cdkd state orphan --resource Fed failed"
  exit 1
}
deploy_grand after-orphan
FED_AGAIN="$(read_state "${CHILD_STATE_KEY}" | jq -r '.resources.Fed.physicalId // empty')"
if [ -z "${FED_AGAIN}" ]; then
  sed 's/^/  /' "${LOG_DIR}/after-orphan.log"
  echo "[verify] FAIL: the deploy did not run the nested stack whose record lost Fed"
  exit 1
fi
FED_PARAM="${FED_AGAIN}"
assert_fed "after the deploy that follows the orphan" two
assert_nothing_to_deploy after-orphan-again
echo "[verify] step 3g3 ok: the deploy created it again, once"

echo "[verify] step 3h: a refused update under --no-rollback, --revert-failed, then the same once more"
set +e
CHILD_VT=60 WITH_GRAND=true GRAND_REFUSED=true ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --no-rollback > "${LOG_DIR}/grand-refused-kept.log" 2>&1
RC3H=$?
set -e
if [ "${RC3H}" -eq 0 ] || [ "$(live_vt "${CHILD_QUEUE_URL}")" != "60" ]; then
  sed 's/^/  /' "${LOG_DIR}/grand-refused-kept.log"
  echo "[verify] FAIL: premise: the refused --no-rollback deploy did not leave the child at 60 (exit ${RC3H})"
  exit 1
fi
assert_refused_update_kept no-rollback-failure grand-refused-kept
rollback_ok kept-revert-failed "${STACK}" --revert-failed
assert_nested "after --revert-failed of the refused update" 45
aws ssm put-parameter --name "${GRAND_PARAM}" --value by-hand --overwrite --region "${REGION}" >/dev/null
rollback_ok kept-revert-again "${GRAND_STACK}" --revert-failed
BY_HAND="$(aws ssm get-parameter --name "${GRAND_PARAM}" --region "${REGION}" --query Parameter.Value --output text)"
if [ "${BY_HAND}" != "by-hand" ]; then
  sed 's/^/  /' "${LOG_DIR}/kept-revert-again.log"
  echo "[verify] FAIL: a second --revert-failed wrote ${BY_HAND} over a later change"
  exit 1
fi
aws ssm put-parameter --name "${GRAND_PARAM}" --value vt-45 --overwrite --region "${REGION}" >/dev/null
assert_nothing_to_deploy after-second-revert
assert_no_journals "after the deploy that follows the second --revert-failed"
echo "[verify] step 3h ok: a second --revert-failed wrote nothing"

echo "[verify] step 3i: go-to-k/cdkd#9538 -- stack tags two levels down after a rolled-back deploy"
TAG_KEY="cdkd-9538"
grand_tag() {
  aws ssm list-tags-for-resource --resource-type Parameter --resource-id "${GRAND_PARAM}" \
    --region "${REGION}" --output json | jq -r --arg k "${TAG_KEY}" \
    '[.TagList[]? | select(.Key == $k) | .Value][0] // "<absent>"'
}
assert_grand_tag() { # usage: assert_grand_tag <where> <expected value>
  local got
  got="$(grand_tag)" || return 1
  if [ "${got}" != "$2" ]; then
    echo "[verify] FAIL: $1: the grandchild's ${TAG_KEY} tag is '${got}' (expected '$2') (go-to-k/cdkd#9538)"
    exit 1
  fi
}
deploy_tagged() { # usage: deploy_tagged <log name> <tag value> [flags]: the previous template
  local log="${LOG_DIR}/$1.log" value="$2" rc=0
  shift 2
  CHILD_VT=45 WITH_GRAND=true ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
    -t "${TAG_KEY}=${value}" "$@" > "${log}" 2>&1 || rc=$?
  if [ "${rc}" -ne 0 ]; then
    sed 's/^/  /' "${log}"
    echo "[verify] FAIL: the $1 deploy exited ${rc}"
    exit 1
  fi
}
fail_tagged() { # usage: fail_tagged <log name> <tag value> [flags]: fails after both depths ran
  local log="${LOG_DIR}/$1.log" value="$2" rc=0
  shift 2
  CHILD_VT=45 WITH_GRAND=true INJECT_FAIL=true ${CLI} deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" -t "${TAG_KEY}=${value}" "$@" > "${log}" 2>&1 || rc=$?
  if [ "${rc}" -eq 0 ] || ! grep -q "Updating nested stack ${GRAND_STACK}" "${log}" \
    || ! grep -q "Failed to create SQS queue FailingQueue" "${log}"; then
    sed 's/^/  /' "${log}"
    echo "[verify] FAIL: premise: the deploy exited ${rc}, did not run the grandchild, or did not fail at FailingQueue"
    exit 1
  fi
}
assert_grand_reverted() { # usage: assert_grand_reverted <log name>
  if ! grep -q "Reverting nested stack ${GRAND_STACK}" "${LOG_DIR}/$1.log"; then
    sed 's/^/  /' "${LOG_DIR}/$1.log"
    echo "[verify] FAIL: premise: the $1 rollback did not revert the grandchild"
    exit 1
  fi
}
deploy_tagged tags-baseline a
assert_grand_tag "premise: the baseline" a
fail_tagged tags-auto b
assert_grand_tag "after the automatic rollback" a
assert_grand_reverted tags-auto
deploy_tagged tags-after-auto b
assert_grand_tag "after the deploy that follows the automatic rollback" b
fail_tagged tags-kept a --no-rollback
assert_grand_tag "premise: after --no-rollback" a
rollback_ok tags-rollback "${STACK}"
assert_grand_tag "after cdkd rollback" b
assert_grand_reverted tags-rollback
deploy_tagged tags-after-rollback a
assert_grand_tag "after the deploy that follows cdkd rollback" a
assert_no_journals "after the deploy that follows the tag rollback"
echo "[verify] step 3i ok: the deploy after each rollback re-tagged the grandchild"

echo "[verify] step 4: destroy"
set +e
${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force > "${LOG_DIR}/destroy.log" 2>&1
RC3=$?
set -e
sed 's/^/  /' "${LOG_DIR}/destroy.log"
if [ "${RC3}" -ne 0 ]; then
  echo "[verify] FAIL: destroy exited ${RC3}"
  exit 1
fi
assert_gone "the grandchild parameter survived the destroy" \
  aws ssm get-parameter --name "${GRAND_PARAM}" --region "${REGION}"
for key in "${PARENT_STATE_KEY}" "${CHILD_STATE_KEY}" "${GRAND_STATE_KEY}"; do
  assert_gone "${key} survived the destroy" \
    aws s3api head-object --bucket "${STATE_BUCKET}" --key "${key}"
done
QUEUE_GONE=false
for _ in 1 2 3 4 5 6 7 8 9 10; do
  if gone_probe aws sqs get-queue-attributes --queue-url "${CHILD_QUEUE_URL}" --attribute-names QueueArn --region "${REGION}"; then
    QUEUE_GONE=true
    break
  fi
  sleep 3
done
if [ "${QUEUE_GONE}" != "true" ]; then
  echo "[verify] FAIL: child queue ${CHILD_QUEUE_URL} survived the destroy"
  exit 1
fi
echo "[verify] step 4 ok: destroy clean"

echo "[verify] PASS"
