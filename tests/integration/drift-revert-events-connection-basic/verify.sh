#!/usr/bin/env bash
# verify.sh — cdkd integ for go-to-k/cdkd#7240.
#
# A BASIC AWS::Events::Connection (Cloud Control routed) whose password is a
# Secrets Manager secret the stack generates. The password sits at the
# write-only AuthParameters/BasicAuthParameters/Password, and Cloud Control
# validates the read model it patches, which holds none: an update that does
# not re-send AuthParameters is refused, a Description-only one included:
#   #/AuthParameters/BasicAuthParameters: required key [Password] not found
# A `cdkd drift --revert` whose DescribeType lookup failed (a throttle storm)
# sent no password and hit that refusal (#7240), and a deploy update read the
# same failure as "no write-only properties" (#7253). Both now take the
# write-only names from cdkd's committed registry schema snapshot.
#
# Phases:
#   1. Deploy. Premise: Cloud Control provisioned, the recorded password is a
#      {{resolve:secretsmanager:...}} reference (never the plaintext), the
#      baseline holds no Password, and the connection stores the secret's value.
#   2. `cdkd drift` exits 0.
#   3. Change the description OUT OF BAND.
#   4. `cdkd drift` exits 1 and names the connection.
#   5. With the CloudFormation endpoint unreachable (every lookup fails),
#      `cdkd drift --revert -y` exits 0: it names the snapshot, the plan names
#      AuthParameters, Cloud Control's refusal never shows, the output never
#      prints the password, the description is back, the connection stores the
#      secret's value, and the fixture's secret was not written (same versions).
#   6. `cdkd drift` exits 0 again.
#   7. With the CloudFormation endpoint unreachable, a deploy changing only the
#      description (`-c description=updated`) succeeds: the warning names the
#      snapshot, the description is 'updated', and the connection still stores
#      the secret's value (same versions).
#   8. `cdkd drift` exits 0.
#   9. Destroy + gone-probes.
#
# Required env vars:
#   STATE_BUCKET — cdkd state bucket (e.g. cdkd-state-{accountId})
#   AWS_REGION   — defaults to us-east-1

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
# shellcheck source=../s3-versions.sh
. ../s3-versions.sh
# shellcheck source=../revert-identity.sh
. ../revert-identity.sh

STACK="CdkdDriftRevertEventsConnectionBasicExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
CONN_ID="BasicConnConnection9124F23D"
SECRET_ID="Password67973E0B"
DRIFT_LOG=""
DEPLOY_LOG=""
REVERT_DIR=""
# Nothing listens here: every DescribeType call fails at once (Phase 5).
UNREACHABLE_CFN="http://127.0.0.1:9"

# We are in the fixture dir, three levels below repo root.
LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup: destroying any leftover stack + state"
  set +eu
  rm -f "${DRIFT_LOG:-}" "${DEPLOY_LOG:-}"
  rm -f "${REVERT_DIR:-/nonexistent}"/revert-ids-* 2>/dev/null
  rmdir "${REVERT_DIR:-/nonexistent}" 2>/dev/null
  if [ -x "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" \
      --region "${REGION}" --force >/dev/null 2>&1
  fi
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/rollback-journal.json" >/dev/null 2>&1
    s3_purge_prefix_versions "${STATE_BUCKET}" "${PREFIX}" noncurrent || true
  fi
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

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  npm install
fi

echo "==> Pre-run cleanup"
cleanup
# Created AFTER the pre-run cleanup above, which removes it (go-to-k/cdkd#6639).
REVERT_DIR="$(mktemp -d)"

run_drift() { # usage: run_drift [extra drift flags...] -> sets DRIFT_RC; output in DRIFT_LOG
  rm -f "${DRIFT_LOG:-}"
  DRIFT_LOG="$(mktemp)"
  set +e
  node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" "$@" \
    >"${DRIFT_LOG}" 2>&1
  DRIFT_RC=$?
  set -e
  sed 's/^/    | /' "${DRIFT_LOG}"
}
expect_drift_rc() { # usage: expect_drift_rc <want> <phase label>
  if [ "${DRIFT_RC}" != "$1" ]; then
    echo "FAIL: $2: cdkd drift exited ${DRIFT_RC}, want $1" >&2
    exit 1
  fi
}
expect_description() { # usage: expect_description <want> <phase label>
  local got
  if ! got="$(aws events describe-connection --name "${CONN_NAME}" --query Description --output text)"; then
    echo "FAIL: $2: describe-connection failed" >&2
    return 1
  fi
  if [ "${got}" != "$1" ]; then
    echo "FAIL: $2: description '${got}', want '$1'" >&2
    exit 1
  fi
  echo "    ok: $2: description '$1'"
}
# The secret's value and the connection's stored password are compared inside
# jq, never printed or held in a shell variable; any failure reads as a mismatch.
expect_stored_password() { # usage: expect_stored_password <phase label>
  local arn same
  if ! arn="$(aws events describe-connection --name "${CONN_NAME}" --query SecretArn --output text)"; then
    echo "FAIL: $1: describe-connection failed" >&2
    return 1
  fi
  # Read from stdin, never argv (visible to `ps`); jq's stderr, which can quote
  # its input, is dropped.
  same="$({
    aws secretsmanager get-secret-value --secret-id "${arn}" --query SecretString --output json
    aws secretsmanager get-secret-value --secret-id "${PW_SECRET_ARN}" --query SecretString --output json
  } 2>/dev/null | jq -s -r '(.[0] | fromjson | .password) == .[1] and (.[1] | length) > 0' 2>/dev/null)" || true
  if [ "${same}" != "true" ]; then
    echo "FAIL: $1: the connection does not store the template's password" >&2
    exit 1
  fi
  echo "    ok: $1: the connection stores the template's password"
}
secret_versions() {
  aws secretsmanager list-secret-version-ids --secret-id "${PW_SECRET_ARN}" \
    --query 'sort_by(Versions, &VersionId)[].[VersionId, join(`,`, VersionStages)]' --output text
}

echo "==> Phase 1: deploy"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
CONN_NAME="$(jq -r --arg id "${CONN_ID}" '.resources[$id].physicalId // empty' <<<"${STATE_JSON}")"
PW_SECRET_ARN="$(jq -r --arg id "${SECRET_ID}" '.resources[$id].physicalId // empty' <<<"${STATE_JSON}")"
if [ -z "${CONN_NAME}" ] || [ -z "${PW_SECRET_ARN}" ]; then
  echo "FAIL: Phase 1: the state lacks the connection or password secret record" >&2
  exit 1
fi
# Premise: without all three this run proves nothing.
if [ "$(jq -r --arg id "${CONN_ID}" '.resources[$id].provisionedBy // empty' <<<"${STATE_JSON}")" != "cc-api" ]; then
  echo "FAIL: premise: ${CONN_ID} is not Cloud Control provisioned" >&2
  exit 1
fi
if [ "$(jq -r --arg id "${CONN_ID}" '.resources[$id].properties.AuthParameters.BasicAuthParameters.Password // "" | startswith("{{resolve:secretsmanager:")' <<<"${STATE_JSON}")" != "true" ]; then
  echo "FAIL: premise: the recorded password is not a {{resolve:secretsmanager:...}} reference" >&2
  exit 1
fi
if [ "$(jq -r --arg id "${CONN_ID}" '.resources[$id].observedProperties.AuthParameters.BasicAuthParameters // {} | has("Password")' <<<"${STATE_JSON}")" != "false" ]; then
  echo "FAIL: premise: the observed baseline holds a Password" >&2
  exit 1
fi
expect_stored_password "Phase 1"
VERSIONS_BEFORE="$(secret_versions)"

echo "==> Phase 2: cdkd drift on the fresh stack reports no drift"
run_drift
expect_drift_rc 0 "Phase 2"

echo "==> Phase 3: change the description out of band"
aws events update-connection --name "${CONN_NAME}" --description oob >/dev/null
expect_description oob "Phase 3"

echo "==> Phase 4: cdkd drift reports the connection"
run_drift
expect_drift_rc 1 "Phase 4"
if ! grep -qF "${CONN_ID} (AWS::Events::Connection)" "${DRIFT_LOG}"; then
  echo "FAIL: Phase 4: no drift block for ${CONN_ID} — the report wording drifted" >&2
  exit 1
fi

echo "==> Phase 5: a revert whose write-only lookup fails reverts from the snapshot"
revert_identity_snapshot "${REVERT_DIR}/revert-ids-1-before" "${STACK}" "${CONN_ID}" || exit 1
AWS_ENDPOINT_URL_CLOUDFORMATION="${UNREACHABLE_CFN}" run_drift --revert -y
# A create-only lookup that runs fails too, and its warning names the
# replacement classification it falls back to: that wording, not a
# replacement. Since go-to-k/cdkd#8007 the type is in the bundled snapshot, so
# that is the snapshot fallback's warning.
revert_identity_verify "${REVERT_DIR}/revert-ids-1-before" "${REVERT_DIR}/revert-ids-1-after" 1 "${DRIFT_LOG}" \
  "ignore=may be classified as a replacement" || exit 1
expect_drift_rc 0 "Phase 5"
# Only after the fix: before it, this run was refused (exit 2) or sent no password.
if ! grep -qF "AWS::Events::Connection schema (cloudformation:DescribeType failed twice): its write-only properties come from cdkd's committed registry schema snapshot" "${DRIFT_LOG}"; then
  echo "FAIL: Phase 5: the revert does not name the snapshot — the lookup did not fail, or the wording drifted" >&2
  exit 1
fi
if grep -qF "NOT reverted" "${DRIFT_LOG}"; then
  echo "FAIL: Phase 5: the revert was refused although the snapshot carries the type" >&2
  exit 1
fi
if grep -qF "Model validation failed" "${DRIFT_LOG}"; then
  echo "FAIL: Phase 5: the revert reached Cloud Control without the password" >&2
  exit 1
fi
if ! grep -qF "also sends the template's write-only fields of AuthParameters" "${DRIFT_LOG}"; then
  echo "FAIL: Phase 5: the plan does not name AuthParameters — the plan wording drifted" >&2
  exit 1
fi
if [ "$(aws secretsmanager get-secret-value --secret-id "${PW_SECRET_ARN}" --query SecretString --output json 2>/dev/null |
  jq -r --rawfile log "${DRIFT_LOG}" '. as $pw | $log | contains($pw)' 2>/dev/null)" != "false" ]; then
  echo "FAIL: Phase 5: the revert output prints the password" >&2
  exit 1
fi
expect_description integ "Phase 5"
expect_stored_password "Phase 5"
if [ "$(secret_versions)" != "${VERSIONS_BEFORE}" ]; then
  echo "FAIL: Phase 5: the revert wrote the fixture's password secret" >&2
  exit 1
fi
echo "    ok: Phase 5: the password secret's versions are unchanged"

echo "==> Phase 6: cdkd drift is clean again"
run_drift
expect_drift_rc 0 "Phase 6"

echo "==> Phase 7: a deploy update whose write-only lookup fails keeps the password"
DEPLOY_LOG="$(mktemp)"
set +e
AWS_ENDPOINT_URL_CLOUDFORMATION="${UNREACHABLE_CFN}" node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes -c description=updated \
  >"${DEPLOY_LOG}" 2>&1
DEPLOY_RC=$?
set -e
sed 's/^/    | /' "${DEPLOY_LOG}"
if [ "${DEPLOY_RC}" != "0" ]; then
  echo "FAIL: Phase 7: the deploy update exited ${DEPLOY_RC}, want 0" >&2
  rm -f "${DEPLOY_LOG}"
  exit 1
fi
# Only after the fix: before it, the failed lookup sent no AuthParameters and
# Cloud Control refused the patch for the missing Password.
if ! grep -qF "Failed to resolve write-only properties for AWS::Events::Connection via cloudformation:DescribeType" "${DEPLOY_LOG}" ||
  ! grep -qF "Using cdkd's committed registry schema snapshot instead (AuthParameters)" "${DEPLOY_LOG}"; then
  echo "FAIL: Phase 7: the deploy does not name the snapshot — the lookup did not fail, or the wording drifted" >&2
  rm -f "${DEPLOY_LOG}"
  exit 1
fi
if [ "$(aws secretsmanager get-secret-value --secret-id "${PW_SECRET_ARN}" --query SecretString --output json 2>/dev/null |
  jq -r --rawfile log "${DEPLOY_LOG}" '. as $pw | $log | contains($pw)' 2>/dev/null)" != "false" ]; then
  echo "FAIL: Phase 7: the deploy output prints the password" >&2
  rm -f "${DEPLOY_LOG}"
  exit 1
fi
rm -f "${DEPLOY_LOG}"
expect_description updated "Phase 7"
expect_stored_password "Phase 7"
if [ "$(secret_versions)" != "${VERSIONS_BEFORE}" ]; then
  echo "FAIL: Phase 7: the deploy wrote the fixture's password secret" >&2
  exit 1
fi
echo "    ok: Phase 7: the password secret's versions are unchanged"

echo "==> Phase 8: cdkd drift is clean after the update"
run_drift
expect_drift_rc 0 "Phase 8"

echo "==> Phase 9: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "connection ${CONN_NAME} leaked" aws events describe-connection --name "${CONN_NAME}"
# ForceDeleteWithoutRecovery is asynchronous: poll the strict gone-probe.
SECRET_GONE=0
for _ in 1 2 3 4 5 6 7 8 9 10 11 12; do
  if gone_probe aws secretsmanager describe-secret --secret-id "${PW_SECRET_ARN}"; then
    SECRET_GONE=1
    break
  fi
  sleep 5
done
if [ "${SECRET_GONE}" != "1" ]; then
  echo "FAIL: password secret ${PW_SECRET_ARN} leaked" >&2
  exit 1
fi
assert_gone "state ${STATE_KEY} leaked" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

trap - EXIT INT TERM
rm -f "${DRIFT_LOG:-}"
s3_purge_prefix_versions "${STATE_BUCKET}" "${PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${PREFIX}" "stack state teardown"
echo "PASS: drift-revert-events-connection-basic"
