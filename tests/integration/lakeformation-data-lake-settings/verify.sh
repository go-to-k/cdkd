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

export AWS_CLI_AUTO_PROMPT=off AWS_PAGER=
STACK="CdkdDataLakeSettingsExample"
# A Region has one settings object, shared with everything that uses Lake Formation there, so this
# fixture does not follow AWS_REGION: it needs a Region nothing else uses.
REGION="${CDKD_TEST_DATA_LAKE_REGION:-ap-northeast-2}"
export AWS_REGION="${REGION}" AWS_DEFAULT_REGION="${REGION}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
TYPE="AWS::LakeFormation::DataLakeSettings"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
SAVED=""

settings() {
  aws lakeformation get-data-lake-settings --region "${REGION}" --query DataLakeSettings --output json | jq -S .
}
put_settings() { # usage: put_settings <settings JSON>
  aws lakeformation put-data-lake-settings --region "${REGION}" --data-lake-settings "$1"
}
own_roles() {
  local suffix
  for suffix in pre extra failed; do echo "${STACK}-${suffix}"; done
}
# Takes this fixture's roles out of the settings before IAM forgets them: Lake Formation refuses
# every write while a deleted role is listed. Fails when a role may still be listed.
restore_settings() { (
  set +eu
  if [ -n "${SAVED}" ]; then
    wanted="${SAVED}"
  else
    # Left by an earlier run: only this fixture's own roles go.
    current="$(settings)"
    if [ -z "${current}" ]; then
      echo "WARN: could not read the data lake settings of ${REGION}" >&2
      return 1
    fi
    wanted="$(jq --arg own ":role/${STACK}-(pre|extra|failed|AdminRole-[A-Za-z0-9]+)$" '
      def own: .DataLakePrincipalIdentifier | test($own);
      if .DataLakeAdmins then .DataLakeAdmins |= map(select(own | not)) else . end' <<<"${current}")"
    if [ "$(jq -r '.AllowFullTableExternalDataAccess // false' <<<"${current}")" = true ]; then
      echo "WARN: AllowFullTableExternalDataAccess is on in ${REGION}. A killed run of this fixture may have left it on, or it was on before that run, so only a destroy of that run's own state turns it off: do it yourself if nothing needs it" >&2
    fi
    [ "$(jq -S . <<<"${wanted}")" = "${current}" ] && return 0
  fi
  for _ in 1 2 3 4 5; do
    put_settings "${wanted}" && return 0
    sleep 3
  done
  echo "WARN: the data lake settings of ${REGION} were not restored; expected: ${wanted}" >&2
  return 1
) }

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  restore_settings
  if [ -f "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --force >/dev/null 2>&1
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  if restore_settings; then
    for role in $(own_roles); do
      aws iam delete-role --role-name "${role}" >/dev/null 2>&1
    done
  else
    echo "WARN: the roles $(own_roles | tr '\n' ' ')stay, because the settings may still list them" >&2
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  set -eu
}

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

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

echo "==> Pre-run cleanup"
cleanup

SAVED="$(settings)"
[ -n "${SAVED}" ] || { echo "FAIL: could not read the data lake settings of ${REGION}" >&2; exit 1; }

state_json() { aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -; }
record() { # usage: record <jq path under the Settings record>
  state_json | jq -r ".resources.Settings.$1 // \"\""
}
expect() { # usage: expect <what> <actual> <expected>
  [ "$2" = "$3" ] || { echo "FAIL: $1 is '$2', expected '$3'" >&2; exit 1; }
}
# Puts the record on Cloud Control, where a cdkd without the SDK provider imported it. An import
# records no ownership; this keeps it, because the later phases check what the stack takes out.
set_cc_layer() {
  local state
  state="$(state_json | jq '.resources.Settings.provisionedBy = "cc-api"')"
  aws s3 cp - "s3://${STATE_BUCKET}/${STATE_KEY}" --content-type application/json <<<"${state}" >/dev/null
  expect "the rewritten layer" "$(record provisionedBy)" cc-api
}
deploy_phase() { # usage: deploy_phase <initial|update|failing|removal>
  CDKD_TEST_PHASE="$1" node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
}
# The administrators this run did not find at its start, sorted: `role` is the stack's own role.
admins() {
  settings | jq -r --arg stack "${STACK}" --arg own "${OWN_ROLE:-none}" --argjson saved "${SAVED}" '
    [.DataLakeAdmins[].DataLakePrincipalIdentifier] as $now
    | [$saved.DataLakeAdmins[]?.DataLakePrincipalIdentifier] as $before
    | if ($before - $now) != [] then error("an administrator from before the run is gone") else . end
    | $now - $before
    | map(if . == $own then "role" else (split("/") | last | ltrimstr($stack + "-")) end)
    | sort | join(",")'
}
full_access() { settings | jq -r '.AllowFullTableExternalDataAccess // false'; }
# Everything but the administrators and the boolean this stack declares.
others() { jq -S 'del(.DataLakeAdmins, .AllowFullTableExternalDataAccess)'; }
expect_drift_rc() { # usage: expect_drift_rc <rc> <when>
  local rc=0
  node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" || rc=$?
  [ "${rc}" = "$1" ] || { echo "FAIL: cdkd drift exited ${rc} $2, expected $1" >&2; exit 1; }
}

echo "==> Seeding: an administrator that is there before the stack"
for ROLE in $(own_roles); do
  aws iam create-role --role-name "${ROLE}" --assume-role-policy-document \
    '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"lambda.amazonaws.com"},"Action":"sts:AssumeRole"}]}' >/dev/null
done
PRE_ARN="$(aws iam get-role --role-name "${STACK}-pre" --query Role.Arn --output text)"
SEEDED="$(jq --arg arn "${PRE_ARN}" '.DataLakeAdmins += [{DataLakePrincipalIdentifier: $arn}]' <<<"${SAVED}")"
for ATTEMPT in $(seq 1 12); do
  put_settings "${SEEDED}" && break
  [ "${ATTEMPT}" -lt 12 ] || { echo "FAIL: could not seed the administrator" >&2; exit 1; }
  sleep 5
done
expect "the seeded administrators" "$(admins)" pre
expect "the boolean before the stack" "$(full_access)" "$(jq -r '.AllowFullTableExternalDataAccess // false' <<<"${SAVED}")"

echo "==> Phase 1: deploy without MutationType"
deploy_phase initial
OWN_ROLE="$(state_json | jq -r '.outputs.AdminRoleArn')"
[ -n "${OWN_ROLE}" ] && [ "${OWN_ROLE}" != null ] || { echo "FAIL: no AdminRoleArn output" >&2; exit 1; }
expect "the record's type" "$(record resourceType)" "${TYPE}"
expect "the record's layer" "$(record provisionedBy)" sdk
ID="$(record physicalId)"
[[ "${ID}" == *'|main' ]] || { echo "FAIL: the recorded id does not end in |main" >&2; exit 1; }
expect "the administrators" "$(admins)" pre,role
expect "AllowFullTableExternalDataAccess" "$(full_access)" true
expect "the other settings" "$(settings | others)" "$(others <<<"${SAVED}")"
expect_drift_rc 0 "right after the deploy"

echo "==> Phase 2: another administrator"
deploy_phase update
expect "the id after the update" "$(record physicalId)" "${ID}"
expect "the administrators" "$(admins)" extra,pre,role

echo "==> Phase 2b: an administrator removed out of band is drift, and --revert puts it back"
WITHOUT="$(settings | jq --arg arn "${OWN_ROLE}" '.DataLakeAdmins |= map(select(.DataLakePrincipalIdentifier != $arn))')"
put_settings "${WITHOUT}"
expect "the administrators after the out-of-band removal" "$(admins)" extra,pre
expect_drift_rc 1 "after the out-of-band removal"
CDKD_TEST_PHASE=update node "${LOCAL_DIST}" drift "${STACK}" --revert --yes \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}"
expect "the reverted administrators" "$(admins)" extra,pre,role

echo "==> Phase 3: a failed deploy takes back only the administrator it added"
RUN_LOG="$(mktemp)"
if deploy_phase failing >"${RUN_LOG}" 2>&1; then
  cat "${RUN_LOG}"
  echo "FAIL: the failing phase deployed" >&2
  exit 1
fi
cat "${RUN_LOG}"
grep -q 'Rollback: Settings restored' "${RUN_LOG}" ||
  { echo "FAIL: the settings update was not rolled back, so this phase proved nothing" >&2; exit 1; }
expect "the administrators after the rollback" "$(admins)" extra,pre,role

echo "==> Phase 4: an administrator the template drops stays, and a Cloud Control record returns to the SDK provider"
set_cc_layer
deploy_phase removal 2>&1 | tee "${RUN_LOG}"
expect "the administrators after the removal" "$(admins)" extra,pre,role
expect "the layer after the removal" "$(record provisionedBy)" sdk
expect "the id after the removal" "$(record physicalId)" "${ID}"
grep -q 'no longer declared but still in the Region' "${RUN_LOG}" ||
  { echo "FAIL: the deploy did not warn about the administrator it kept" >&2; exit 1; }

# The template has to change, or there is no update to replace.
echo "==> Phase 4b: replacing the resource keeps every administrator the new copy declares"
CDKD_TEST_PHASE=update node "${LOCAL_DIST}" deploy "${STACK}" --replace-resource Settings \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1 | tee "${RUN_LOG}"
grep -q 'deleting old Settings .*before creating its replacement' "${RUN_LOG}" ||
  { echo "FAIL: the resource was not replaced, so this phase proved nothing" >&2; exit 1; }
expect "the administrators after the replacement" "$(admins)" extra,pre,role

echo "==> Phase 5: destroy keeps the administrator that was there before the stack, from a Cloud Control record too"
set_cc_layer
CDKD_TEST_PHASE=update node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force 2>&1 | tee "${RUN_LOG}"
grep -q "left in the Region's settings: Admins: .*-pre" "${RUN_LOG}" ||
  { echo "FAIL: the destroy did not warn about the administrator it kept" >&2; exit 1; }
expect "the administrators after the destroy" "$(admins)" extra,pre
expect "AllowFullTableExternalDataAccess after the destroy" "$(full_access)" "$(jq -r '.AllowFullTableExternalDataAccess // false' <<<"${SAVED}")"
expect "the other settings after the destroy" "$(settings | others)" "$(others <<<"${SAVED}")"
assert_gone "the stack's role still exists after destroy" aws iam get-role --role-name "${OWN_ROLE##*/}"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

restore_settings
expect "the restored settings" "$(settings)" "${SAVED}"

echo "[verify] PASS — data lake settings merged beside a pre-existing administrator, rolled back, and destroyed without dropping it"
