#!/usr/bin/env bash

set -euo pipefail

# Only not-found means gone; the `aws` first-arg guard stops a shell "command not found" matching
# as not-found.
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

# The Connection API key lands in state and the bucket is versioned: `s3 rm` leaves it in old
# versions.
. ../s3-versions.sh

STACK="CdkdEventbridgeApiDestinationExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
CONN="cdkdeventbridgeapidestinationexample-conn"
DEST="cdkdeventbridgeapidestinationexample-dest"
RULE="cdkdeventbridgeapidestinationexample-rule"
LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  # A rule must lose its targets before it can be deleted.
  aws events remove-targets --rule "${RULE}" --ids Target0 --region "${REGION}" >/dev/null 2>&1 || true
  aws events delete-rule --name "${RULE}" --region "${REGION}" >/dev/null 2>&1 || true
  aws events delete-api-destination --name "${DEST}" --region "${REGION}" >/dev/null 2>&1 || true
  aws events delete-connection --name "${CONN}" --region "${REGION}" >/dev/null 2>&1 || true
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
    # Noncurrent only: on pre-run and failure paths the live state.json may be the only record of
    # live resources.
    s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX:-}" noncurrent || true
  fi
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then echo "FAIL: STATE_BUCKET required" >&2; exit 1; fi
if [ ! -f "${LOCAL_DIST}" ]; then echo "FAIL: build dist first" >&2; exit 1; fi

echo "==> Installing fixture deps"
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"
cleanup

echo "==> Phase 1: deploy Connection + ApiDestination + Rule"
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

DEST_CONN_ARN="$(aws events describe-api-destination --name "${DEST}" --region "${REGION}" \
  --query 'ConnectionArn' --output text)"
echo "    ApiDestination ConnectionArn: ${DEST_CONN_ARN}"
case "${DEST_CONN_ARN}" in
  arn:aws:events:*:connection/${CONN}/*) ;;
  *) echo "FAIL: ConnectionArn is not a real connection ARN (enrichment gap): '${DEST_CONN_ARN}'" >&2; exit 1 ;;
esac
echo "    ConnectionArn resolved to a real ARN (Connection Arn enrichment works)"

RULE_TARGET_ARN="$(aws events list-targets-by-rule --rule "${RULE}" --region "${REGION}" \
  --query 'Targets[0].Arn' --output text)"
echo "    Rule target Arn: ${RULE_TARGET_ARN}"
case "${RULE_TARGET_ARN}" in
  arn:aws:events:*:api-destination/${DEST}/*) ;;
  *) echo "FAIL: Rule target Arn is not a real ApiDestination ARN (enrichment gap): '${RULE_TARGET_ARN}'" >&2; exit 1 ;;
esac
echo "    Rule target Arn resolved to a real ARN (ApiDestination Arn enrichment works)"

echo "==> Phase 2: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

assert_gone "ApiDestination ${DEST} still exists after destroy" aws events describe-api-destination --name "${DEST}" --region "${REGION}"
assert_gone "Connection ${CONN} still exists after destroy" aws events describe-connection --name "${CONN}" --region "${REGION}"
assert_gone "Rule ${RULE} still exists after destroy" aws events describe-rule --name "${RULE}" --region "${REGION}"
echo "    Connection / ApiDestination / Rule deleted"
assert_gone "state file still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    cdkd state removed"

echo "==> Final teardown + state-version sweep"
cleanup
trap - EXIT INT TERM
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "eventbridge-api-destination state teardown"

echo "[verify] PASS — Connection Arn / ApiDestination Arn GetAtt enrichment works end-to-end, 2 phases passed"
