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

STACK=CdkdS3AclCcMoveDiff
REGION="${AWS_REGION:-us-east-1}"
BUCKET_PREFIX="cdkds3aclccmovediff-bucket"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"

sweep() { (
  set +eu
  case "${BUCKET_PREFIX}" in
    cdkds3aclccmovediff-?*) ;;
    *) echo "teardown sweep refused: bucket prefix '${BUCKET_PREFIX}'" >&2; exit 0 ;;
  esac
  for b in $(aws s3api list-buckets --query "Buckets[?starts_with(Name, '${BUCKET_PREFIX}')].Name" --output text 2>/dev/null); do
    aws s3 rb "s3://${b}" --force >/dev/null 2>&1
  done
) }

cleanup() {
  echo "==> Cleanup"
  set +eu
  [ -f "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
  fi
  sweep
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first" >&2; exit 1; }
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"; cleanup

record() { aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" | jq -c '.resources.Bucket'; }

no_op_diff() { # usage: no_op_diff <phase label>
  local rc=0 out
  out="$(node "${LOCAL_DIST}" diff "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --fail 2>&1)" || rc=$?
  if [ "${rc}" != "0" ]; then
    printf '%s\n' "${out}" >&2
    echo "FAIL: cdkd diff --fail exited ${rc} ${1} (expected 0, no changes)" >&2
    exit 1
  fi
  # Sentinel: a clean exit that still prints the bucket as changed is the same bug.
  if grep -q '\[~\] Bucket ' <<<"${out}"; then
    printf '%s\n' "${out}" >&2
    echo "FAIL: cdkd diff exited 0 but lists the bucket as changed ${1}" >&2
    exit 1
  fi
}

echo "==> 1. Deploy (SDK provider)"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
REC="$(record)"
BUCKET="$(jq -r '.physicalId' <<<"${REC}")"
ROUTE="$(jq -r '.provisionedBy // "sdk"' <<<"${REC}")"
[ "${ROUTE}" = "sdk" ] || { echo "FAIL: bucket recorded '${ROUTE}' after the first deploy, expected sdk" >&2; exit 1; }
case "${BUCKET}" in "${BUCKET_PREFIX}"?*) ;; *) echo "FAIL: unexpected bucket name '${BUCKET}'" >&2; exit 1 ;; esac
no_op_diff "after the first deploy"
echo "    OK: ${BUCKET} on the SDK provider, diff clean"

echo "==> 2. UPDATE (adds AccessControl: moves to Cloud Control)"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
REC="$(record)"
[ "$(jq -r '.physicalId' <<<"${REC}")" = "${BUCKET}" ] || { echo "FAIL: bucket physical id changed (replacement): ${REC}" >&2; exit 1; }
ROUTE="$(jq -r '.provisionedBy' <<<"${REC}")"
[ "${ROUTE}" = "cc-api" ] || { echo "FAIL: bucket recorded '${ROUTE}' after the update, expected cc-api" >&2; exit 1; }
GRANTS="$(aws s3api get-bucket-acl --bucket "${BUCKET}" --region "${REGION}" \
  --query "join(' ', sort(Grants[?Grantee.URI=='http://acs.amazonaws.com/groups/s3/LogDelivery'].Permission || \`[]\`))" --output text)"
[ "${GRANTS}" = "READ_ACP WRITE" ] || { echo "FAIL: LogDelivery grants are '${GRANTS}', expected 'READ_ACP WRITE'" >&2; exit 1; }
RULES="$(aws s3api get-bucket-lifecycle-configuration --bucket "${BUCKET}" --region "${REGION}" \
  --query "join(' ', sort(Rules[].ID || \`[]\`))" --output text)"
[ "${RULES}" = "expire" ] || { echo "FAIL: lifecycle rules are '${RULES}', expected 'expire'" >&2; exit 1; }
echo "    OK: moved to cc-api in place, ACL applied, lifecycle rule kept"

echo "==> 3. No-op diff on the Cloud Control record"
CDKD_TEST_UPDATE=true no_op_diff "after the move to Cloud Control"
echo "    OK: diff clean"

echo "==> 4. UPDATE (removes AccessControl: the ACL goes back to Private, #9323)"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
[ "$(jq -r '.physicalId' <<<"$(record)")" = "${BUCKET}" ] || { echo "FAIL: removing AccessControl replaced the bucket" >&2; exit 1; }
OTHERS="$(aws s3api get-bucket-acl --bucket "${BUCKET}" --region "${REGION}" --output json \
  | jq -c '.Owner.ID as $owner | [.Grants[] | select(.Grantee.ID != $owner)]')"
[ "${OTHERS}" = "[]" ] || { echo "FAIL: the bucket still grants others after AccessControl was removed: ${OTHERS}" >&2; exit 1; }
no_op_diff "after the AccessControl removal"
echo "    OK: only the owner holds a grant, diff clean"

echo "==> 5. Destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "${STACK} state remains" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
assert_gone "bucket ${BUCKET} remains" aws s3api head-bucket --bucket "${BUCKET}"
echo "    OK: bucket and state gone"

trap - EXIT INT TERM
echo ""
echo "==> s3-acl-cc-move-diff test passed"
