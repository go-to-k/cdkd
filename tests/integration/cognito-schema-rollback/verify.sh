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

STACK="CdkdCognitoSchemaRollbackExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
POOL_NAME="cdkd-cognito-schema-rollback-test"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

pool_id() {
  aws cognito-idp list-user-pools --max-results 60 --region "${REGION}" \
    --query "UserPools[?Name=='${POOL_NAME}'].Id | [0]" --output text 2>/dev/null
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  local pid
  pid="$(pool_id)"
  if [ -n "${pid}" ] && [ "${pid}" != "None" ]; then
    aws cognito-idp delete-user-pool --user-pool-id "${pid}" --region "${REGION}" >/dev/null 2>&1 || true
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/rollback-journal.json" >/dev/null 2>&1 || true
  fi
  [ -n "${P2_LOG:-}" ] && rm -f "${P2_LOG}"
  [ -n "${P4_LOG:-}" ] && rm -f "${P4_LOG}"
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

min_length() {
  aws cognito-idp describe-user-pool --user-pool-id "$1" --region "${REGION}" \
    --query 'UserPool.Policies.PasswordPolicy.MinimumLength' --output text
}
custom_attrs() {
  aws cognito-idp describe-user-pool --user-pool-id "$1" --region "${REGION}" \
    --query "join(' ', sort(UserPool.SchemaAttributes[?starts_with(Name, 'custom:')].Name || \`[]\`))" \
    --output text
}
state_pool() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" | node -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      const [, rec] = Object.entries(JSON.parse(s).resources).find(([id]) => /^Pool[0-9A-F]{8}$/.test(id));
      const p = rec.properties;
      const names = (p.Schema || []).map((a) => a.Name).sort().join(" ");
      console.log(`${p.Policies.PasswordPolicy.MinimumLength}|${names}`);
    });'
}

echo "==> Phase 1: deploy the pool (custom:team, minimum 8)"
env -u CDKD_TEST_UPDATE -u CDKD_TEST_FAIL node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

PID="$(pool_id)"
if [ -z "${PID}" ] || [ "${PID}" = "None" ]; then
  echo "FAIL: pool ${POOL_NAME} not found after Phase 1" >&2
  exit 1
fi
MIN_P1="$(min_length "${PID}")"
ATTRS_P1="$(custom_attrs "${PID}")"
echo "    minimum / custom attributes (Phase 1): ${MIN_P1} / ${ATTRS_P1}"
if [ "${MIN_P1}" != "8" ] || [ "${ATTRS_P1}" != "custom:team" ]; then
  echo "FAIL: Phase 1 baseline not in place" >&2
  exit 1
fi

echo "==> Phase 2: deploy the update with a failing queue (must roll back)"
P2_LOG="$(mktemp -t cdkd-cognito-schema-rollback-p2.XXXXXX)"
set +e
CDKD_TEST_UPDATE=true CDKD_TEST_FAIL=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${P2_LOG}" 2>&1
P2_RC=$?
set -e
cat "${P2_LOG}"
if [ "${P2_RC}" -eq 0 ]; then
  echo "FAIL: Phase 2 deploy succeeded, but the failing queue should have failed it" >&2
  exit 1
fi
if ! grep -qE 'Pool[0-9A-F]+ \(AWS::Cognito::UserPool\).*updated' <<<"$(sed 's/\x1b\[[0-9;]*m//g' "${P2_LOG}")"; then
  echo "FAIL: Phase 2 never updated the pool before failing; the rollback arm was not exercised" >&2
  exit 1
fi

MIN_P2="$(min_length "${PID}")"
ATTRS_P2="$(custom_attrs "${PID}")"
STATE_P2="$(state_pool)"
echo "    AWS minimum / custom attributes (Phase 2): ${MIN_P2} / ${ATTRS_P2}"
echo "    state minimum|custom attributes (Phase 2): ${STATE_P2}"
if [ "${MIN_P2}" != "8" ]; then
  echo "FAIL: the rollback did not revert the password minimum to 8, got '${MIN_P2}'" >&2
  exit 1
fi
if [ "${ATTRS_P2}" != "custom:level custom:team" ]; then
  echo "FAIL: expected custom:level to stay (AWS cannot remove it), got '${ATTRS_P2}'" >&2
  exit 1
fi
if [ "${STATE_P2}" != "8|level team" ]; then
  echo "FAIL: state does not record what the pool holds (issue #6375): expected '8|level team', got '${STATE_P2}'" >&2
  exit 1
fi
P2_PLAIN="$(sed 's/\x1b\[[0-9;]*m//g' "${P2_LOG}")"
if ! grep -qE 'Rollback: .*Pool[0-9A-F]+' <<<"${P2_PLAIN}"; then
  echo "FAIL: no rollback line naming the pool; cdkd's rollback wording may have drifted" >&2
  exit 1
fi
if grep -qF "Rollback failed for Pool" <<<"${P2_PLAIN}"; then
  echo "FAIL: the pool's rollback failed (issue #6375)" >&2
  exit 1
fi
if ! grep -qF "removed attribute 'level') cannot be made in place" <<<"${P2_PLAIN}"; then
  echo "FAIL: no warning that the rollback kept custom:level" >&2
  exit 1
fi
echo "    rollback reverted the minimum, kept custom:level with a warning, and state matches AWS"
rm -f "${P2_LOG}"

echo "==> Phase 3: deploy the update again (must reach AWS)"
env -u CDKD_TEST_FAIL CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
MIN_P3="$(min_length "${PID}")"
echo "    AWS minimum (Phase 3): ${MIN_P3}"
if [ "${MIN_P3}" != "12" ]; then
  echo "FAIL: the update's 12-character minimum did not reach AWS (issue #6375: NO_CHANGE over a stale record), got '${MIN_P3}'" >&2
  exit 1
fi

echo "==> Phase 4: AWS refuses an update that also adds custom:region"
P4_LOG="$(mktemp -t cdkd-cognito-schema-rollback-p4.XXXXXX)"
set +e
CDKD_TEST_UPDATE=true CDKD_TEST_REGION=true CDKD_TEST_REFUSED=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --no-rollback >"${P4_LOG}" 2>&1
P4_RC=$?
set -e
cat "${P4_LOG}"
if [ "${P4_RC}" -eq 0 ]; then
  echo "FAIL: Phase 4 deploy succeeded, but Cognito should have refused the SMS configuration" >&2
  exit 1
fi
ATTRS_P4="$(custom_attrs "${PID}")"
if [ "${ATTRS_P4}" != "custom:level custom:team" ]; then
  echo "FAIL: Phase 4 premise broken: the refused update should have added nothing, got '${ATTRS_P4}'" >&2
  exit 1
fi

echo "==> Phase 5: revert the failed update (state must not claim custom:region)"
node "${LOCAL_DIST}" rollback "${STACK}" --revert-failed \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
STATE_P5="$(state_pool)"
echo "    state minimum|custom attributes (Phase 5): ${STATE_P5}"
if [ "${STATE_P5}" != "12|level team" ]; then
  echo "FAIL: state records an attribute the pool never got (issue #9797): expected '12|level team', got '${STATE_P5}'" >&2
  exit 1
fi

echo "==> Phase 6: deploy the corrected template (must add custom:region)"
env -u CDKD_TEST_FAIL -u CDKD_TEST_REFUSED CDKD_TEST_UPDATE=true CDKD_TEST_REGION=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
ATTRS_P6="$(custom_attrs "${PID}")"
echo "    AWS custom attributes (Phase 6): ${ATTRS_P6}"
if [ "${ATTRS_P6}" != "custom:level custom:region custom:team" ]; then
  echo "FAIL: the corrected deploy did not add custom:region (issue #9797), got '${ATTRS_P6}'" >&2
  exit 1
fi
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}"

echo "==> Phase 7: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

assert_gone "pool ${PID} still exists after destroy" aws cognito-idp describe-user-pool --user-pool-id "${PID}" --region "${REGION}"
echo "    pool deleted"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    cdkd state removed"

echo "[verify] PASS — a rollback over an added custom attribute reverts the rest, keeps the attribute, records what AWS holds, the next deploy applies the update, and a reverted refused update records only the attributes the pool has"
