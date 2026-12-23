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
source ../s3-versions.sh
BASE="CdkdCcDatasyncObjectStorageSubdirectoryExample"
REGION="${AWS_REGION:-us-east-1}"
LOCAL_DIST="$(cd ../../../dist && pwd)/cli.js"
: "${STATE_BUCKET:?Set STATE_BUCKET to the integration state bucket}"
RUN="$(node -p "require('node:crypto').randomBytes(8).toString('hex')")"
export CDKD_INTEG_RUN_ID="${RUN}"
STACK="${BASE}-${RUN}"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
STATE_KEY="${STATE_PREFIX}state.json"
LOCK_KEY="${STATE_PREFIX}lock.json"

echo "==> Testing ${STACK} with state prefix ${STATE_PREFIX}"
test -f "${LOCAL_DIST}"
unset CDKD_TEST_REMOVAL CDKD_TEST_FAIL CDKD_TEST_SECRET

assert_empty() {
  assert_gone "state still present" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
  assert_gone "lock still present" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${LOCK_KEY}"
  assert_gone "rollback journal still present" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_PREFIX}rollback-journal.json"
}

WORK=""
KEEP_WORK=""
# The state copies and logs can hold the secret when a check fails on it.
remove_work() {
  if [ -n "${WORK}" ] && [ -z "${KEEP_WORK}" ]; then rm -rf "${WORK}"; fi
}

# Never tear down another run or purge the evidence from a failed recovery.
cleanup() {
  local destroy_rc=0
  trap - EXIT INT TERM
  remove_work
  if [ "${STACK_PHASE}" = before ]; then
    assert_empty
    return
  fi
  if ! (gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${LOCK_KEY}"); then
    echo "WARN: lock present or unreadable, preserving ${STATE_PREFIX}" >&2
    return 1
  fi
  if [ "${STACK_PHASE}" = active ]; then
    if ! (gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"); then
      set +e
      node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --stack-region "${REGION}" --yes
      destroy_rc=$?
      set -e
    fi
  fi
  if [ "${destroy_rc}" -eq 0 ]; then
    assert_empty
    s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" noncurrent
  else
    return "${destroy_rc}"
  fi
}

deploy() {
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes "$@"
}

inspect() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - |
    jq -ce '.resources.Loc | {arn:.physicalId,route:.provisionedBy} |
      select(.arn | type == "string" and startswith("arn:"))'
}

location_uri() {
  aws datasync describe-location-object-storage --region "${REGION}" --location-arn "$1" \
    --query LocationUri --output text
}

STACK_PHASE=before
cleanup
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}"
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM
WORK="$(mktemp -d)"
STACK_PHASE=active

echo "==> Phase 1: deploy the location with Subdirectory"
deploy
BEFORE="$(inspect)"
jq -e '.route == "cc-api"' <<<"${BEFORE}"
ARN="$(jq -r .arn <<<"${BEFORE}")"
URI1="$(location_uri "${ARN}")"
case "${URI1}" in
  */cdkd-integ-bucket/cdkd-sub/) echo "    OK: ${URI1}" ;;
  *) echo "FAIL: phase 1 LocationUri is '${URI1}', expected the subdirectory" >&2; exit 1 ;;
esac

echo "==> Phase 1b: remove Subdirectory beside a failing queue: the rollback reverts it"
if CDKD_TEST_REMOVAL=true CDKD_TEST_FAIL=true deploy >"${WORK}/rollback.log" 2>&1; then
  cat "${WORK}/rollback.log" >&2
  echo "FAIL: phase 1b: the deploy succeeded, but the failing queue should have failed it" >&2
  exit 1
fi
RB_PLAIN="$(sed 's/\x1b\[[0-9;]*m//g' "${WORK}/rollback.log")"
# Proves the rollback ran on Loc; without it the negative grep below proves nothing.
if ! grep -qE 'Rollback: .*Loc' <<<"${RB_PLAIN}"; then
  printf '%s\n' "${RB_PLAIN}" >&2
  echo "FAIL: phase 1b: no rollback line naming Loc; the arm did not run (or the wording drifted)" >&2
  exit 1
fi
if grep -qF 'Rollback failed for Loc' <<<"${RB_PLAIN}"; then
  printf '%s\n' "${RB_PLAIN}" >&2
  echo "FAIL: phase 1b: the rollback of the omitted Subdirectory removal failed" >&2
  exit 1
fi
if ! grep -F 'Rollback: Loc restored successfully' >/dev/null <<<"${RB_PLAIN}"; then
  printf '%s\n' "${RB_PLAIN}" >&2
  echo "FAIL: phase 1b: the rollback did not report Loc restored" >&2
  exit 1
fi
RB="$(inspect)"
test "$(jq -r .arn <<<"${RB}")" = "${ARN}" || { echo "FAIL: phase 1b replaced the location" >&2; exit 1; }
test "$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '.resources.Loc.properties.Subdirectory')" = /cdkd-sub ||
  { echo "FAIL: phase 1b: the record does not hold Subdirectory /cdkd-sub after the rollback" >&2; exit 1; }
URI_RB="$(location_uri "${ARN}")"
test "${URI_RB}" = "${URI1}" || { echo "FAIL: phase 1b LocationUri is '${URI_RB}', expected '${URI1}'" >&2; exit 1; }
echo "    OK: rolled back; AWS and the record hold the subdirectory"

echo "==> Phase 2: remove Subdirectory (the write-only removal completes; AWS keeps it)"
if ! CDKD_TEST_REMOVAL=true deploy --verbose >"${WORK}/removal.log" 2>&1; then
  cat "${WORK}/removal.log" >&2
  echo "FAIL: phase 2: the Subdirectory removal did not complete (#8040 batch 11)" >&2
  exit 1
fi
if grep -F 'patch operations for Loc:' "${WORK}/removal.log" | grep -F '/Subdirectory' >/dev/null; then
  grep -F 'patch operations for Loc:' "${WORK}/removal.log" >&2
  echo "FAIL: phase 2: the Cloud Control patch names Subdirectory; it must omit the key" >&2
  exit 1
fi
AFTER="$(inspect)"
test "$(jq -r .arn <<<"${AFTER}")" = "${ARN}" || { echo "FAIL: phase 2 replaced the location" >&2; exit 1; }
jq -e '.route == "cc-api"' <<<"${AFTER}"
URI2="$(location_uri "${ARN}")"
test "${URI2}" = "${URI1}" || { echo "FAIL: phase 2 LocationUri is '${URI2}', expected '${URI1}' (AWS keeps it under CloudFormation)" >&2; exit 1; }
echo "    OK: AWS keeps ${URI2}"

# go-to-k/cdkd#8907: the location moves between a secret DataSync manages under a KMS key and a
# customer-managed one, both ways, and a failed deploy moves it back.
secret_kind() {
  aws datasync describe-location-object-storage --region "${REGION}" --location-arn "${ARN}" --output json |
    jq -r '[(if .CmkSecretConfig.KmsKeyArn then "cmk" else empty end),
            (if .CustomSecretConfig.SecretArn then "custom" else empty end),
            (if .ManagedSecretConfig.SecretArn then "managed" else empty end)] | join("+")'
}
assert_kind() { # usage: assert_kind <kind> <phase> [recorded kind, default <kind>]
  local kind recorded want="${3-$1}"
  kind="$(secret_kind)"
  test "${kind}" = "$1" || { echo "FAIL: $2: AWS holds a '${kind}' secret, expected '$1'" >&2; exit 1; }
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${WORK}/state.json" >/dev/null
  recorded="$(jq -r '.resources.Loc.properties | [(if .CmkSecretConfig then "cmk" else empty end), (if .CustomSecretConfig then "custom" else empty end)] | join("+")' "${WORK}/state.json")"
  test "${recorded}" = "${want}" || { echo "FAIL: $2: the record holds '${recorded}', expected '${want}'" >&2; exit 1; }
  test "$(jq -r .resources.Loc.physicalId "${WORK}/state.json")" = "${ARN}" ||
    { echo "FAIL: $2 replaced the location" >&2; exit 1; }
}
SECRET_VALUE=""
# Compares over stdin, so the value reaches neither the output nor a process argument.
assert_no_secret() { # usage: assert_no_secret <phase>; scans the logs, the state and the journal
  local found rc=0
  test "${#SECRET_VALUE}" -ge 32 || { echo "FAIL: $1: the secret value was not read" >&2; exit 1; }
  rm -rf "${WORK}/bucket"
  aws s3 cp --recursive --quiet "s3://${STATE_BUCKET}/${STATE_PREFIX}" "${WORK}/bucket"
  found="$(printf '%s\n' "${SECRET_VALUE}" | grep -rlF -f - "${WORK}")" || rc=$?
  test "${rc}" -le 1 || { echo "FAIL: $1: the scan for the secret value failed" >&2; exit 1; }
  test -z "${found}" || { echo "FAIL: $1: $(basename -a ${found} | tr '\n' ' ')holds the secret value" >&2; exit 1; }
}
location_key() {
  aws datasync describe-location-object-storage --region "${REGION}" --location-arn "${ARN}" \
    --query CmkSecretConfig.KmsKeyArn --output text
}
assert_key() { # usage: assert_key <phase>
  local key
  key="$(location_key)"
  test "${key##*/}" = "${KEY_ID}" || { echo "FAIL: $1: the location's KMS key is '${key##*/}', expected '${KEY_ID}'" >&2; exit 1; }
}
move_to() { # usage: move_to <kind> <phase>
  if ! CDKD_TEST_SECRET="$1" CDKD_TEST_REMOVAL=true deploy --verbose >"${WORK}/move-$1.log" 2>&1; then
    assert_no_secret "$2"
    tail -40 "${WORK}/move-$1.log" >&2
    echo "FAIL: $2: the move to a $1 secret did not complete (#8907)" >&2
    exit 1
  fi
  assert_no_secret "$2"
  assert_kind "$1" "$2"
}
NO_CAPTURE=""
fail_move_to() { # usage: fail_move_to <kind> <kind it goes back to> <phase> [recorded kind]
  local log="${WORK}/fail-$1.log"
  if CDKD_TEST_SECRET="$1" CDKD_TEST_REMOVAL=true CDKD_TEST_FAIL=true deploy --verbose ${NO_CAPTURE} >"${log}" 2>&1; then
    echo "FAIL: $3: the deploy succeeded, but the failing queue should have failed it" >&2
    exit 1
  fi
  assert_no_secret "$3"
  assert_restored "${log}" "$2" "$3" "${4-$2}"
}
assert_restored() { # usage: assert_restored <log> <kind> <phase> <recorded kind>
  local log="$1"
  if ! sed 's/\x1b\[[0-9;]*m//g' "${log}" | grep -F 'Rollback: Loc restored successfully' >/dev/null; then
    grep -F 'Rollback' "${log}" >&2 || true
    echo "FAIL: $3: the rollback did not report Loc restored" >&2
    exit 1
  fi
  assert_kind "$2" "$3" "$4"
}

echo "==> Phase 3: DataSync manages the secret under a KMS key"
# The value is not known yet, so nothing can scan this log: a failure names it without printing it.
CDKD_TEST_SECRET=cmk CDKD_TEST_REMOVAL=true deploy >"${WORK}/cmk.log" 2>&1 ||
  { KEEP_WORK=1; echo "FAIL: phase 3: the deploy failed; its unscanned log is ${WORK}/cmk.log" >&2; exit 1; }
SECRET_ARN="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r .resources.Secret.physicalId)"
SECRET_VALUE="$(aws secretsmanager get-secret-value --region "${REGION}" --secret-id "${SECRET_ARN}" --query SecretString --output text)"
KEY_ID="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r .resources.Key.physicalId)"
assert_kind cmk "phase 3"
assert_key "phase 3"
assert_no_secret "phase 3"

echo "==> Phase 3b: move to the customer-managed secret beside a failing queue: rolled back"
fail_move_to custom cmk "phase 3b"
assert_key "phase 3b"

drop_key() { # usage: drop_key <phase>; AWS keeps the key of a block the template drops
  CDKD_TEST_SECRET=dropped CDKD_TEST_REMOVAL=true deploy ${NO_CAPTURE} >"${WORK}/dropped.log" 2>&1 ||
    { assert_no_secret "$1"; tail -40 "${WORK}/dropped.log" >&2; echo "FAIL: $1: the deploy failed" >&2; exit 1; }
  assert_kind cmk "$1" ""
}
echo "==> Phase 3c: drop CmkSecretConfig, then fail a move: only the move itself saw the key"
NO_CAPTURE="--no-capture-observed-state"
drop_key "phase 3c"
jq -e '.resources.Loc.observedProperties == null' "${WORK}/state.json" >/dev/null ||
  { echo "FAIL: phase 3c: the record holds observed values, so the arm did not run" >&2; exit 1; }
fail_move_to custom cmk "phase 3c" ""
assert_key "phase 3c"
NO_CAPTURE=""
move_to cmk "phase 3c"

echo "==> Phase 3c2: the same with observed values, rolled back in a new process"
drop_key "phase 3c2"
if CDKD_TEST_SECRET=custom CDKD_TEST_REMOVAL=true CDKD_TEST_FAIL=true deploy --no-rollback >"${WORK}/stopped.log" 2>&1; then
  echo "FAIL: phase 3c2: the deploy succeeded, but the failing queue should have failed it" >&2
  exit 1
fi
# The journal must hold the location's own operation, or the scan below proves nothing about it.
aws s3 cp "s3://${STATE_BUCKET}/${STATE_PREFIX}rollback-journal.json" "${WORK}/journal.json" >/dev/null
jq -e '[.segments[].operations[] | select(.logicalId == "Loc" and .changeType == "UPDATE")] | length > 0' "${WORK}/journal.json" >/dev/null ||
  { echo "FAIL: phase 3c2: the journal holds no update of Loc" >&2; exit 1; }
assert_no_secret "phase 3c2, before the rollback"
assert_kind custom "phase 3c2, before the rollback"
node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force >"${WORK}/explicit.log" 2>&1 ||
  { assert_no_secret "phase 3c2"; tail -40 "${WORK}/explicit.log" >&2; echo "FAIL: phase 3c2: the rollback failed" >&2; exit 1; }
assert_no_secret "phase 3c2"
assert_restored "${WORK}/explicit.log" cmk "phase 3c2" ""
assert_key "phase 3c2"

echo "==> Phase 3d: the same with a key AWS can no longer use: the secret comes back without it"
aws kms disable-key --region "${REGION}" --key-id "${KEY_ID}"
fail_move_to custom managed "phase 3d" ""
if ! grep -qF 'so it is stored under the AWS managed key' "${WORK}/fail-custom.log"; then
  echo "FAIL: phase 3d: no warning names the KMS key cdkd gave up" >&2
  exit 1
fi
aws kms enable-key --region "${REGION}" --key-id "${KEY_ID}"
sleep 60 # KMS key states propagate; nothing re-sends the next move
move_to cmk "phase 3d"
assert_key "phase 3d"

echo "==> Phase 4: move to the customer-managed secret"
move_to custom "phase 4"
if ! grep -F 'patch operations for Loc:' "${WORK}/move-custom.log" | grep -F '/CmkSecretConfig/KmsKeyArn' >/dev/null; then
  echo "FAIL: phase 4: the patch does not remove the KMS key member; the arm did not run" >&2
  exit 1
fi

echo "==> Phase 4b: move back beside a failing queue: rolled back to the customer-managed secret"
fail_move_to cmk custom "phase 4b"

echo "==> Phase 5: move back to the secret DataSync manages"
move_to cmk "phase 5"
assert_key "phase 5"
echo "    OK: moved both ways, with no secret value in the logs or the state"

ROLE_NAME="$(jq -r .resources.SecretRole.physicalId "${WORK}/state.json")"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
STACK_PHASE=destroyed
assert_empty
assert_gone "location still present" aws datasync describe-location-object-storage --region "${REGION}" --location-arn "${ARN}"
assert_gone "the role ${ROLE_NAME} still present" aws iam get-role --role-name "${ROLE_NAME}"
# A secret waiting out its recovery window counts as deleted.
DELETED=""
if DELETED="$(aws secretsmanager describe-secret --region "${REGION}" --secret-id "${SECRET_ARN}" --query DeletedDate --output text 2>&1)"; then
  [[ "${DELETED}" =~ ^[0-9]{4}-[0-9T:.+-]+$|^[0-9]+\.[0-9]+$ ]] || { echo "FAIL: this run's secret is not deleted" >&2; exit 1; }
elif [[ "${DELETED}" != *"(ResourceNotFoundException)"* ]]; then
  echo "FAIL: this run's secret could not be read: ${DELETED}" >&2
  exit 1
fi
KEY_STATE="$(aws kms describe-key --region "${REGION}" --key-id "${KEY_ID}" --query KeyMetadata.KeyState --output text)"
test "${KEY_STATE}" = PendingDeletion || { echo "FAIL: the KMS key is ${KEY_STATE}, expected PendingDeletion" >&2; exit 1; }
trap - EXIT INT TERM
remove_work
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}"
echo "[verify] PASS — removed Subdirectory completed and AWS kept it; the secret moved both ways"
