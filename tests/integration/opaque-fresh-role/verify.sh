#!/usr/bin/env bash
# verify.sh — issue #8106: Cloud Control creates that fail, with text naming
# nothing, against a role created seconds earlier in the SAME deploy
# (MediaPackage PackagingConfiguration, SageMaker Image). Before the fix the
# first deploy failed and rolled back; cdkd now retries such a failure when the
# create references a principal this deploy wrote. Asserts the deploy succeeds
# on a FRESH stack, both resources exist in AWS, and the destroy leaves nothing.

set -euo pipefail

# --- issue #1097 pattern 2: strict gone-probe helpers -----------------------
# A destroy/leak assertion must distinguish "not found" from any other probe
# failure (throttle, auth, network); a blind `if aws ...; then` reads ANY
# failure as "gone" and silently passes the leak check.
# gone_probe returns 0 when the probe fails with a not-found error (resource
# confirmed gone), 1 when the probe succeeds (resource still exists), and
# hard-FAILs the run on any other probe failure (undetermined result).
# The first-arg guard catches a forgotten assert_gone description: without it,
# `assert_gone aws ...` would exec `lambda get-function ...` and the shell's
# "command not found" error would match the signature -- a silent pass.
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
# ---------------------------------------------------------------------------
cd "$(dirname "$0")"

STACK="CdkdOpaqueFreshRole"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
LOWER="$(tr '[:upper:]' '[:lower:]' <<<"${STACK}")"
GROUP_ID="${LOWER}-pg"
CONFIG_ID="${LOWER}-pc"
IMAGE_NAME="${LOWER}-img"

cleanup() {
  echo "==> Cleanup"
  set +eu
  if [ -x "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force >/dev/null 2>&1
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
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

# The race needs roles this deploy CREATES: a leftover role would already be
# propagated, carry no provenance, and the run would pass without the fix.
echo "==> Deploy (fresh stack: each role and its consumer in one deploy)"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

aws mediapackage-vod describe-packaging-configuration --id "${CONFIG_ID}" --region "${REGION}" >/dev/null \
  || { echo "FAIL: packaging configuration ${CONFIG_ID} missing after deploy" >&2; exit 1; }
echo "    OK: packaging configuration ${CONFIG_ID} exists"
IMAGE_STATUS="$(aws sagemaker describe-image --image-name "${IMAGE_NAME}" --region "${REGION}" --query ImageStatus --output text)"
[ "${IMAGE_STATUS}" = "CREATED" ] || { echo "FAIL: image ${IMAGE_NAME} is ${IMAGE_STATUS}, expected CREATED" >&2; exit 1; }
echo "    OK: image ${IMAGE_NAME} CREATED"

ROLE_NAMES="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" \
  | jq -r '.resources[] | select(.resourceType == "AWS::IAM::Role") | .physicalId')"
[ "$(wc -l <<<"${ROLE_NAMES}" | tr -d ' ')" = "2" ] || { echo "FAIL: expected two role records, got: ${ROLE_NAMES}" >&2; exit 1; }

echo "==> Destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

assert_gone "packaging configuration ${CONFIG_ID} remains" \
  aws mediapackage-vod describe-packaging-configuration --id "${CONFIG_ID}" --region "${REGION}"
assert_gone "packaging group ${GROUP_ID} remains" \
  aws mediapackage-vod describe-packaging-group --id "${GROUP_ID}" --region "${REGION}"
# SageMaker deletes an image asynchronously (DELETING, then not found).
GONE=""
for _ in $(seq 1 24); do
  if gone_probe aws sagemaker describe-image --image-name "${IMAGE_NAME}" --region "${REGION}"; then GONE=1; break; fi
  sleep 5
done
[ -n "${GONE}" ] || { echo "FAIL: image ${IMAGE_NAME} remains" >&2; exit 1; }
while IFS= read -r role || [ -n "${role}" ]; do
  assert_gone "role ${role} remains" aws iam get-role --role-name "${role}"
done <<<"${ROLE_NAMES}"
echo "    OK: every resource gone"
assert_gone "state remains" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state gone"
echo ""
echo "==> opaque-fresh-role test passed"
