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
# shellcheck source=../cr-log-groups.sh
. ../cr-log-groups.sh

STACK="CdkdRollbackAutodeleteBucketRenameExample"
REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
JOURNAL_KEY="cdkd/${STACK}/${REGION}/rollback-journal.json"
PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
PARAM="/${STACK}/bucket"
LAST_PARAM="/${STACK}/last-reader"
FAILING_QUEUE_NAME="${STACK}-failing-queue"
LOG_DIR=""
OLD_BUCKET=""
NEW_BUCKET=""

LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup: destroying any leftover stack + state"
  set +eu
  if [ -f "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  for b in "${OLD_BUCKET:-}" "${NEW_BUCKET:-}"; do
    [ -n "${b}" ] || continue
    aws s3 rm "s3://${b}" --recursive >/dev/null 2>&1
    aws s3api delete-bucket --bucket "${b}" >/dev/null 2>&1
  done
  aws ssm delete-parameter --name "${PARAM}" >/dev/null 2>&1
  aws ssm delete-parameter --name "${LAST_PARAM}" >/dev/null 2>&1
  if [ -n "${STATE_BUCKET:-}" ]; then
    out="$(aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" 2>&1)"
    if [ $? -eq 0 ] || ! grep -qF '(404) when calling the HeadObject operation' <<<"${out}"; then
      echo "WARN: ${STATE_KEY} kept: destroy did not finish; clean up with cdkd destroy, then the prefix" >&2
    else
      aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
      aws s3 rm "s3://${STATE_BUCKET}/${JOURNAL_KEY}" >/dev/null 2>&1
      s3_purge_prefix_versions "${STATE_BUCKET}" "${PREFIX}" noncurrent || true
    fi
  fi
  sweep_stack_lambda_log_groups "${STACK}" "${REGION}"
  rm -f "${LOG_DIR:-/nonexistent}"/*.log 2>/dev/null
  rmdir "${LOG_DIR:-/nonexistent}" 2>/dev/null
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

ACCOUNT="$(aws sts get-caller-identity --query Account --output text)"
OLD_BUCKET="cdkd-autodel-rename-${ACCOUNT}-${REGION}-one"
NEW_BUCKET="cdkd-autodel-rename-${ACCOUNT}-${REGION}-two"

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  CI=true pnpm install --ignore-workspace
fi

echo "==> Pre-run cleanup"
cleanup
LOG_DIR="$(mktemp -d)"

cdkd() { node "${LOCAL_DIST}" "$@"; }
param_value() { # usage: param_value [name]
  aws ssm get-parameter --name "${1:-${PARAM}}" --query Parameter.Value --output text
}
state_count() { # usage: state_count <jq path>; echoes the length of a state list
  local body
  body="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)" || return 1
  jq -r "$1 // [] | length" <<<"${body}"
}

echo "==> Phase 1: deploy bucket one, with an object in it"
cdkd deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}"
printf 'keep' | aws s3 cp - "s3://${OLD_BUCKET}/keep.txt" >/dev/null
if [ "$(param_value)" != "${OLD_BUCKET}" ]; then
  echo "FAIL: Phase 1: the parameter does not read bucket one's name" >&2
  exit 1
fi
echo "    ok: Phase 1"

failed_rename() { # usage: failed_rename <phase> <create|update: the operation that fails>
  local phase="$1" fail="$2" log="${LOG_DIR}/p$1-deploy.log" rc kept
  echo "==> Phase ${phase}: rename to two, the failing operation is: ${fail} (expect FAILURE and a clean automatic rollback)"
  set +e
  BUCKET_SUFFIX=two INJECT_FAIL="${fail}" \
    cdkd deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
    --force-stateful-recreation --require-approval never >"${log}" 2>&1
  rc=$?
  set -e
  sed 's/^/    | /' "${log}"
  if [ "${rc}" -eq 0 ]; then
    echo "FAIL: Phase ${phase}: the failing deploy unexpectedly SUCCEEDED" >&2
    exit 1
  fi
  # The log line proves that the rename had reached the custom resource before the failure.
  if ! grep -qE -- "Rollback: .*AutoDeleteObjectsCustomResource.*'s old physical id \(${NEW_BUCKET}\) deleted" "${log}"; then
    echo "FAIL: Phase ${phase}: premise: the rollback did not delete the custom resource's id ${NEW_BUCKET}" >&2
    exit 1
  fi
  if grep -qF -- "keeping its new resource" "${log}"; then
    echo "FAIL: Phase ${phase}: THE BUG (#9886): the rollback kept a new copy for the custom resource's moved-off id" >&2
    exit 1
  fi
  assert_gone "Phase ${phase}: THE BUG (#9886): the rollback left ${NEW_BUCKET} in AWS" \
    aws s3api head-bucket --bucket "${NEW_BUCKET}"
  kept="$(state_count '.supersededResources')"
  if [ "${kept}" != 0 ]; then
    echo "FAIL: Phase ${phase}: state still lists ${kept} superseded copies" >&2
    exit 1
  fi
  if [ "$(aws s3 cp "s3://${OLD_BUCKET}/keep.txt" -)" != "keep" ]; then
    echo "FAIL: Phase ${phase}: bucket one lost its object" >&2
    exit 1
  fi
  if [ "$(param_value)" != "${OLD_BUCKET}" ] || [ "$(param_value "${LAST_PARAM}")" != "${OLD_BUCKET}" ]; then
    echo "FAIL: Phase ${phase}: a parameter was not put back to bucket one's name" >&2
    exit 1
  fi
  echo "    ok: Phase ${phase}: ${NEW_BUCKET} is gone, bucket one keeps its object, the parameter is back"
}
failed_rename 2 create
failed_rename 3 update

echo "==> Phase 4: the corrected rename deploys"
BUCKET_SUFFIX=two cdkd deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --force-stateful-recreation --require-approval never
aws s3api head-bucket --bucket "${NEW_BUCKET}" >/dev/null
assert_gone "Phase 4: ${OLD_BUCKET} was not deleted" aws s3api head-bucket --bucket "${OLD_BUCKET}"
if [ "$(param_value)" != "${NEW_BUCKET}" ]; then
  echo "FAIL: Phase 4: the parameter does not read bucket two's name" >&2
  exit 1
fi
echo "    ok: Phase 4: ${NEW_BUCKET} live, ${OLD_BUCKET} deleted"

echo "==> Phase 5: destroy, with an object in the bucket"
printf 'gone' | aws s3 cp - "s3://${NEW_BUCKET}/gone.txt" >/dev/null
BUCKET_SUFFIX=two cdkd destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "bucket ${NEW_BUCKET} leaked" aws s3api head-bucket --bucket "${NEW_BUCKET}"
assert_gone "parameter ${PARAM} leaked" aws ssm get-parameter --name "${PARAM}"
assert_gone "parameter ${LAST_PARAM} leaked" aws ssm get-parameter --name "${LAST_PARAM}"
assert_gone "FailingQueue ${FAILING_QUEUE_NAME} exists (its CreateQueue should have been rejected)" \
  aws sqs get-queue-url --queue-name "${FAILING_QUEUE_NAME}"
assert_gone "state ${STATE_KEY} leaked" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

trap - EXIT INT TERM
sweep_stack_lambda_log_groups "${STACK}" "${REGION}"
rm -f "${LOG_DIR}"/*.log
rmdir "${LOG_DIR}"
s3_purge_prefix_versions "${STATE_BUCKET}" "${PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${PREFIX}" "stack state teardown"
echo "PASS: rollback-autodelete-bucket-rename"
