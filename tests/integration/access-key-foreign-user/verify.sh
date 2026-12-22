#!/usr/bin/env bash
# CloudFormation's IAM user handler deletes the user's remaining access keys; cdkd does the same
# except for a key a cdkd state records. Removing a user another stack's key is on refuses: the
# deploy exits 2, names the key and that stack, and the user and key survive in IAM and in state.
# An out-of-band key no state records is deleted with the user, as on main.

set -euo pipefail
export AWS_CLI_AUTO_PROMPT=off AWS_PAGER=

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

OWNER="CdkdForeignKeyUserOwner"
HOLDER="CdkdForeignKeyHolder"
# Per run: a fixed name would collide with a concurrent run or a leftover of a failed one.
USER_NAME="cdkd-akfu-$(date +%s)-${RANDOM}"
export CDKD_FOREIGN_KEY_USER_NAME="${USER_NAME}"
REGION="${AWS_REGION:-us-east-1}"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
LOG="$(mktemp)"

fail() { echo "FAIL: $*" >&2; exit 1; }
pass() { echo "    ok: $*"; }

state_field() { # usage: state_field <stack> <jq filter>
  aws s3 cp "s3://${STATE_BUCKET}/cdkd/$1/${REGION}/state.json" - --region "${REGION}" | jq -r "$2"
}
user_keys() {
  aws iam list-access-keys --user-name "${USER_NAME}" --query 'AccessKeyMetadata[].AccessKeyId' --output text
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  local k
  for k in $(aws iam list-access-keys --user-name "${USER_NAME}" \
      --query 'AccessKeyMetadata[].AccessKeyId' --output text 2>/dev/null); do
    aws iam delete-access-key --user-name "${USER_NAME}" --access-key-id "${k}" >/dev/null 2>&1
  done
  aws iam delete-user --user-name "${USER_NAME}" >/dev/null 2>&1
  if [ -x "${LOCAL_DIST}" ]; then
    for s in "${HOLDER}" "${OWNER}"; do
      node "${LOCAL_DIST}" state destroy "${s}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" \
        --yes >/dev/null 2>&1
    done
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    for s in "${HOLDER}" "${OWNER}"; do
      aws s3 rm "s3://${STATE_BUCKET}/cdkd/${s}/${REGION}/state.json" >/dev/null 2>&1 || true
      aws s3 rm "s3://${STATE_BUCKET}/cdkd/${s}/${REGION}/lock.json" >/dev/null 2>&1 || true
      aws s3 rm "s3://${STATE_BUCKET}/cdkd/${s}/${REGION}/rollback-journal.json" >/dev/null 2>&1 || true
    done
  fi
  rm -f "${LOG}"
  set -eu
}

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET env var is required" >&2; exit 1
fi
if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: local binary not built at ${LOCAL_DIST} — run 'vp run build' from repo root first" >&2; exit 1
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then npm install; fi

echo "==> Pre-run cleanup"
cleanup

echo "==> Phase 1: ${OWNER} creates the user, ${HOLDER} an access key on it"
env -u CDKD_TEST_NO_USER node "${LOCAL_DIST}" deploy "${OWNER}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
env -u CDKD_TEST_NO_USER node "${LOCAL_DIST}" deploy "${HOLDER}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
KEY_ID="$(state_field "${HOLDER}" '.resources.Key.physicalId // ""')"
case "${KEY_ID}" in
  AKIA?*) ;;
  *) fail "${HOLDER} records no access key (got '${KEY_ID}')" ;;
esac
[ "$(user_keys)" = "${KEY_ID}" ] || fail "the user's keys are '$(user_keys)', expected ${KEY_ID}"
pass "the key ${KEY_ID} is on ${USER_NAME}"

echo "==> Phase 2: removing the user from ${OWNER} refuses: the key is ${HOLDER}'s"
set +e
CDKD_TEST_NO_USER=true node "${LOCAL_DIST}" deploy "${OWNER}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${LOG}" 2>&1
RC=$?
set -e
cat "${LOG}"
[ "${RC}" = "2" ] || fail "the deploy removing the user exited ${RC}, expected 2"
pass "the deploy removing the user exits 2"
grep -qF "Not deleting the IAM user ${USER_NAME}: a cdkd state records its access key" "${LOG}" \
  || fail "no refusal naming the user"
grep -qF -- "${KEY_ID} (it is Key of stack ${HOLDER} (${REGION}))" "${LOG}" \
  || fail "the refusal does not name ${KEY_ID} as ${HOLDER}'s"
grep -qF -- "--access-key-id ${KEY_ID}" "${LOG}" || fail "the refusal does not name ${KEY_ID}'s delete command"
pass "the refusal names the user and ${HOLDER}'s key"
aws iam get-user --user-name "${USER_NAME}" >/dev/null || fail "the user was deleted"
[ "$(user_keys)" = "${KEY_ID}" ] || fail "the user's keys are '$(user_keys)', expected ${KEY_ID}"
pass "the user and the key survive in IAM"
[ "$(state_field "${OWNER}" '.resources.User.physicalId // ""')" = "${USER_NAME}" ] \
  || fail "${OWNER}'s state dropped the user"
[ "$(state_field "${HOLDER}" '.resources.Key.physicalId // ""')" = "${KEY_ID}" ] \
  || fail "${HOLDER}'s state dropped the key"
pass "both states still record the user and the key"

echo "==> Phase 3: restore the user, destroy ${HOLDER}, add an out-of-band key, destroy ${OWNER}"
env -u CDKD_TEST_NO_USER node "${LOCAL_DIST}" deploy "${OWNER}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
node "${LOCAL_DIST}" destroy "${HOLDER}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
[ -z "$(user_keys)" ] || fail "the user's keys are '$(user_keys)' after ${HOLDER}'s destroy, expected none"
# Only the id is printed: the secret stays in the discarded response.
OOB_KEY="$(aws iam create-access-key --user-name "${USER_NAME}" --query 'AccessKey.AccessKeyId' --output text)"
case "${OOB_KEY}" in
  AKIA?*) ;;
  *) fail "create-access-key returned no key id (got '${OOB_KEY}')" ;;
esac
pass "an out-of-band key ${OOB_KEY} no cdkd state records is on the user"
node "${LOCAL_DIST}" destroy "${OWNER}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "user ${USER_NAME} still exists after both destroys" aws iam get-user --user-name "${USER_NAME}"
pass "the destroy deleted the user with its out-of-band key, as CloudFormation does"
for s in "${HOLDER}" "${OWNER}"; do
  assert_gone "state of ${s} still exists after its destroy" \
    aws s3api head-object --bucket "${STATE_BUCKET}" --key "cdkd/${s}/${REGION}/state.json"
done
pass "the user, the key and both states are gone"

trap - EXIT INT TERM
cleanup
echo "PASS: access-key-foreign-user"
