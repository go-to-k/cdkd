#!/usr/bin/env bash
# `cdkd rollback` reads every stack's record under the state prefix: give this test its own state
# bucket.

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

STACK="CdkdReplaceDeleteFirstFailedRollbackExample"
REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCK_KEY="cdkd/${STACK}/${REGION}/lock.json"
ROLE="cdkd-integ-rdffr-role"
STOP_ROLE="cdkd-integ-rdffr-stop-role"
STOP_PROFILE="cdkd-integ-rdffr-stop-profile"
BREAKER_ROLE="cdkd-integ-rdffr-breaker-role"
PROBE_POLICY="cdkd-integ-rdffr-probe"
MARKER_KEY="cdkd:rollback-recreate"
REV_PATH="/cdkd-9452/"
JOURNAL_KEY="cdkd/${STACK}/${REGION}/rollback-journal.json"
FAIL_PATH="/cdkd-7340/"
BASE_DESCRIPTION="cdkd #7340 baseline role"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "[verify] FAIL: STATE_BUCKET env var is required" >&2
  exit 1
fi
if [ ! -f "${LOCAL_DIST}" ]; then
  echo "[verify] FAIL: ${LOCAL_DIST} not found — run 'vp run build' at the repo root first" >&2
  exit 1
fi

cleanup() {
  rc=$?
  echo "[verify] cleanup (rc=${rc})"
  (
  set +eu
  node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
    --region "${REGION}" --yes >/dev/null 2>&1 || true
  aws iam delete-role-policy --role-name "${ROLE}" --policy-name "${PROBE_POLICY}" >/dev/null 2>&1 || true
  aws iam delete-role --role-name "${ROLE}" >/dev/null 2>&1 || true
  aws iam remove-role-from-instance-profile --instance-profile-name "${STOP_PROFILE}" \
    --role-name "${STOP_ROLE}" >/dev/null 2>&1 || true
  aws iam delete-instance-profile --instance-profile-name "${STOP_PROFILE}" >/dev/null 2>&1 || true
  aws iam delete-role --role-name "${STOP_ROLE}" >/dev/null 2>&1 || true
  aws iam delete-role --role-name "${BREAKER_ROLE}" >/dev/null 2>&1 || true
  aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
  aws s3 rm "s3://${STATE_BUCKET}/${LOCK_KEY}" >/dev/null 2>&1 || true
  aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/" --recursive >/dev/null 2>&1 || true
  )
  exit "${rc}"
}

# Check for a leftover or concurrent run's role BEFORE arming the trap, so a refusal never deletes
# it.
if ! gone_probe aws iam get-role --role-name "${ROLE}"; then
  echo "[verify] FAIL: role ${ROLE} already exists before the run — nothing was touched; remove it if it is a leftover (or wait for a concurrent run to finish)" >&2
  exit 1
fi
if ! gone_probe aws iam get-role --role-name "${STOP_ROLE}"; then
  echo "[verify] FAIL: role ${STOP_ROLE} already exists before the run — nothing was touched; remove it if it is a leftover (or wait for a concurrent run to finish)" >&2
  exit 1
fi
if ! gone_probe aws iam get-role --role-name "${BREAKER_ROLE}"; then
  echo "[verify] FAIL: role ${BREAKER_ROLE} already exists before the run — nothing was touched; remove it if it is a leftover (or wait for a concurrent run to finish)" >&2
  exit 1
fi
if ! gone_probe aws iam get-instance-profile --instance-profile-name "${STOP_PROFILE}"; then
  echo "[verify] FAIL: instance profile ${STOP_PROFILE} already exists before the run — nothing was touched; remove it if it is a leftover (or wait for a concurrent run to finish)" >&2
  exit 1
fi
if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"; then
  echo "[verify] FAIL: s3://${STATE_BUCKET}/${STATE_KEY} already exists before the run — nothing was touched" >&2
  exit 1
fi

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ ! -d node_modules ]; then
  CI=true pnpm install --ignore-workspace
fi

expect_eq() { # usage: expect_eq <what> <actual> <expected>
  if [ "$2" != "$3" ]; then
    echo "[verify] FAIL: $1: got '$2', expected '$3'" >&2
    exit 1
  fi
}

role_field() { # usage: role_field <JMESPath under Role>
  aws iam get-role --role-name "${ROLE}" --query "Role.$1" --output text
}

state_field() { # usage: state_field <jq path under .resources.Role>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r ".resources.Role$1"
}

assert_baseline_role() { # usage: assert_baseline_role <what> <prev RoleId>
  local what="$1" prev="$2" role_id arn
  role_id="$(role_field RoleId)" || return 1
  if [ "${role_id}" = "${prev}" ]; then
    echo "[verify] FAIL: ${what}: ${ROLE} keeps RoleId ${prev} — it was never deleted, so the arm proves nothing" >&2
    exit 1
  fi
  expect_eq "${what}: Path" "$(role_field Path)" "/"
  expect_eq "${what}: Description" "$(role_field Description)" "${BASE_DESCRIPTION}"
  expect_eq "${what}: MaxSessionDuration" "$(role_field MaxSessionDuration)" "7200"
  expect_eq "${what}: PermissionsBoundary" "$(role_field 'PermissionsBoundary.PermissionsBoundaryArn')" "None"
  arn="$(role_field Arn)" || return 1
  expect_eq "${what}: state physicalId" "$(state_field .physicalId)" "${ROLE}"
  expect_eq "${what}: state Arn attribute" "$(state_field .attributes.Arn)" "${arn}"
  expect_eq "${what}: state Path property" "$(state_field '.properties.Path // "/"')" "/"
  expect_eq "${what}: state PermissionsBoundary property" "$(state_field '.properties.PermissionsBoundary // "none"')" "none"
  expect_eq "${what}: roles under ${FAIL_PATH}" \
    "$(aws iam list-roles --path-prefix "${FAIL_PATH}" --query 'Roles[].RoleName' --output text | wc -w | tr -d ' ')" "0"
  printf '%s' "${role_id}"
}

DELETE_FIRST_LINE="--replace is set — deleting old Role (${ROLE}) first..."
RECREATE_FAILED_LINE="Failed to re-create Role after"
assert_forward_premise() { # usage: assert_forward_premise <out> <rc> <what>
  local out="$1" rc="$2" what="$3"
  if [ "${rc}" -eq 0 ]; then
    echo "${out}" >&2
    echo "[verify] FAIL: ${what} SUCCEEDED; the boundary ${FAIL_PATH} create should fail" >&2
    exit 1
  fi
  if ! grep -qF -- "${DELETE_FIRST_LINE}" <<<"${out}"; then
    echo "${out}" >&2
    echo "[verify] FAIL: ${what} did not take the --replace delete-first fallback (wording drifted, or the create-first attempt did not collide)" >&2
    exit 1
  fi
  if ! grep -qF -- "${RECREATE_FAILED_LINE}" <<<"${out}"; then
    echo "${out}" >&2
    echo "[verify] FAIL: ${what} deleted the old role first, but no 're-create failed' line followed (wording drifted, or it failed elsewhere)" >&2
    exit 1
  fi
}

echo "[verify] phase 1: baseline deploy"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --yes </dev/null
expect_eq "baseline: Path" "$(role_field Path)" "/"
expect_eq "baseline: Description" "$(role_field Description)" "${BASE_DESCRIPTION}"
expect_eq "baseline: MaxSessionDuration" "$(role_field MaxSessionDuration)" "7200"
expect_eq "baseline: state physicalId" "$(state_field .physicalId)" "${ROLE}"
ROLE_ID_1="$(role_field RoleId)"
echo "[verify] phase 1 ok: ${ROLE} (${ROLE_ID_1})"

echo "[verify] phase 2: CDKD_TEST_UPDATE=fail deploy --replace (expected to fail and roll back)"
set +e
a_out=$(CDKD_TEST_UPDATE=fail node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --yes --replace </dev/null 2>&1)
a_rc=$?
set -e
a_out="$(printf '%s' "${a_out}" | sed 's/\x1b\[[0-9;]*m//g')"
echo "${a_out}" | sed 's/^/  /'
assert_forward_premise "${a_out}" "${a_rc}" "the failing --replace deploy"
if grep -qF -- "The failed resource's pre-failure record was kept" <<<"${a_out}" \
  || grep -qF -- "Rollback: Skipping failed UPDATE of Role" <<<"${a_out}"; then
  echo "[verify] FAIL: the automatic rollback kept or skipped the failed UPDATE of Role instead of re-creating it (the pre-#7340 behavior)" >&2
  exit 1
fi
if ! grep -qF -- "Rollback: re-creating Role (AWS::IAM::Role): its replacement deleted the old resource" <<<"${a_out}"; then
  echo "[verify] FAIL: the automatic rollback printed neither the re-create nor the skip line for Role (wording drifted)" >&2
  exit 1
fi
ROLE_ID_2="$(assert_baseline_role "after the automatic rollback" "${ROLE_ID_1}")"
echo "[verify] phase 2 ok: the automatic rollback re-created ${ROLE} (${ROLE_ID_2})"

echo "[verify] phase 3: CDKD_TEST_UPDATE=fail deploy --replace --no-rollback, then cdkd rollback --force"
set +e
b_out=$(CDKD_TEST_UPDATE=fail node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --yes --replace --no-rollback </dev/null 2>&1)
b_rc=$?
set -e
b_out="$(printf '%s' "${b_out}" | sed 's/\x1b\[[0-9;]*m//g')"
echo "${b_out}" | sed 's/^/  /'
assert_forward_premise "${b_out}" "${b_rc}" "the failing --replace --no-rollback deploy"
assert_gone "${ROLE} survived the --no-rollback delete-first deploy" \
  aws iam get-role --role-name "${ROLE}"
expect_eq "state physicalId after the --no-rollback deploy" "$(state_field .physicalId)" "${ROLE}"
set +e
rb_out=$(node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --force </dev/null 2>&1)
rb_rc=$?
set -e
rb_plain="$(printf '%s' "${rb_out}" | sed 's/\x1b\[[0-9;]*m//g')"
echo "${rb_plain}" | sed 's/^/  /'
if [ "${rb_rc}" -ne 0 ]; then
  echo "[verify] FAIL: cdkd rollback exited ${rb_rc}" >&2
  exit 1
fi
if grep -qF -- "- (left as-is) Role (AWS::IAM::Role)" <<<"${rb_plain}"; then
  echo "[verify] FAIL: cdkd rollback planned Role as (left as-is) (the pre-#7340 behavior)" >&2
  exit 1
fi
if ! grep -qF -- "- recreate Role (AWS::IAM::Role)" <<<"${rb_plain}"; then
  echo "[verify] FAIL: cdkd rollback's plan has neither a recreate nor a (left as-is) line for Role (wording drifted)" >&2
  exit 1
fi
ROLE_ID_3="$(assert_baseline_role "after cdkd rollback" "${ROLE_ID_2}")"
echo "[verify] phase 3 ok: cdkd rollback re-created ${ROLE} (${ROLE_ID_3})"

echo "[verify] phase 3b: a cdkd rollback that stops after re-creating ${ROLE} under its old name, then again (#9514)"
set +e
c_out=$(CDKD_TEST_UPDATE=fail,stop node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --yes --replace --no-rollback </dev/null 2>&1)
c_rc=$?
set -e
c_out="$(printf '%s' "${c_out}" | sed 's/\x1b\[[0-9;]*m//g')"
echo "${c_out}" | sed 's/^/  /'
assert_forward_premise "${c_out}" "${c_rc}" "the failing --replace --no-rollback deploy with StopRole"
assert_gone "${ROLE} survived the --no-rollback delete-first deploy with StopRole" \
  aws iam get-role --role-name "${ROLE}"
expect_eq "StopRole created before the failure" "$(aws iam get-role --role-name "${STOP_ROLE}" --query Role.RoleName --output text)" "${STOP_ROLE}"
# A profile no record names holds StopRole, so the rollback's delete of it is refused.
aws iam create-instance-profile --instance-profile-name "${STOP_PROFILE}" >/dev/null
aws iam add-role-to-instance-profile --instance-profile-name "${STOP_PROFILE}" --role-name "${STOP_ROLE}"
set +e
rc1_out=$(node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --force </dev/null 2>&1)
rc1_rc=$?
set -e
rc1_plain="$(printf '%s' "${rc1_out}" | sed 's/\x1b\[[0-9;]*m//g')"
echo "${rc1_plain}" | sed 's/^/  /'
if [ "${rc1_rc}" -eq 0 ]; then
  echo "[verify] FAIL: phase 3b premise: the first cdkd rollback exited 0, though StopRole's delete should be refused" >&2
  exit 1
fi
if ! grep -qF -- "Rollback: re-creating Role (AWS::IAM::Role): its replacement deleted the old resource" <<<"${rc1_plain}"; then
  echo "[verify] FAIL: phase 3b premise: the first cdkd rollback did not re-create Role before stopping (wording drifted, or the order changed)" >&2
  exit 1
fi
ROLE_ID_4="$(role_field RoleId)"
if [ "${ROLE_ID_4}" = "${ROLE_ID_3}" ]; then
  echo "[verify] FAIL: phase 3b premise: ${ROLE} keeps RoleId ${ROLE_ID_3}; it was never deleted and re-created" >&2
  exit 1
fi
expect_eq "phase 3b: state physicalId after the stopped rollback" "$(state_field .physicalId)" "${ROLE}"
journal_stamp() { # prints the Role op's recreatedPhysicalId, or "absent"; fails on an unreadable journal
  local body
  body=$(aws s3 cp "s3://${STATE_BUCKET}/${JOURNAL_KEY}" -) || return 1
  jq -r '[.segments[-1].failedOperations[]? | select(.logicalId == "Role") | (.recreatedPhysicalId // "absent")] | first // "no-op"' <<<"${body}" || return 1
}
STAMP_3B=$(journal_stamp) || { echo "[verify] FAIL: phase 3b: rollback-journal.json unreadable" >&2; exit 1; }
expect_eq "phase 3b: the journaled Role op names the copy re-created under its old name" "${STAMP_3B}" "${ROLE}"
expect_eq "phase 3b: state RoleId attribute after the stopped rollback" "$(state_field .attributes.RoleId)" "${ROLE_ID_4}"
aws iam remove-role-from-instance-profile --instance-profile-name "${STOP_PROFILE}" --role-name "${STOP_ROLE}"
aws iam delete-instance-profile --instance-profile-name "${STOP_PROFILE}"
set +e
rc2_out=$(node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --force </dev/null 2>&1)
rc2_rc=$?
set -e
rc2_plain="$(printf '%s' "${rc2_out}" | sed 's/\x1b\[[0-9;]*m//g')"
echo "${rc2_plain}" | sed 's/^/  /'
if [ "${rc2_rc}" -ne 0 ]; then
  echo "[verify] FAIL: phase 3b: the second cdkd rollback exited ${rc2_rc}; a copy restored under its old name must not be created again (#9514)" >&2
  exit 1
fi
if grep -qF -- "Rollback: re-creating Role (AWS::IAM::Role)" <<<"${rc2_plain}"; then
  echo "[verify] FAIL: phase 3b: the second cdkd rollback re-created Role again (#9514)" >&2
  exit 1
fi
expect_eq "phase 3b: Role kept the copy the first rollback made" "$(role_field RoleId)" "${ROLE_ID_4}"
expect_eq "phase 3b: state RoleId attribute after the second rollback" "$(state_field .attributes.RoleId)" "${ROLE_ID_4}"
assert_gone "StopRole ${STOP_ROLE} survived the second cdkd rollback" aws iam get-role --role-name "${STOP_ROLE}"
assert_gone "rollback-journal.json survived the second cdkd rollback" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"
MARK_3B="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '(.destroyUnsettled.inFlight // []) | index("Role") != null')"
expect_eq "phase 3b: destroyUnsettled names Role after the second rollback" "${MARK_3B}" "false"
echo "[verify] phase 3b ok: the second cdkd rollback kept ${ROLE} (${ROLE_ID_4}) and created nothing again"

echo "[verify] phase 3d: a stopped cdkd rollback whose stamp of ${ROLE}'s re-create is lost, then again (#9548)"
set +e
e_out=$(CDKD_TEST_UPDATE=fail,stop node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --yes --replace --no-rollback </dev/null 2>&1)
e_rc=$?
set -e
e_out="$(printf '%s' "${e_out}" | sed 's/\x1b\[[0-9;]*m//g')"
echo "${e_out}" | sed 's/^/  /'
assert_forward_premise "${e_out}" "${e_rc}" "phase 3d's failing --replace --no-rollback deploy with StopRole"
assert_gone "${ROLE} survived phase 3d's --no-rollback delete-first deploy" aws iam get-role --role-name "${ROLE}"
aws iam create-instance-profile --instance-profile-name "${STOP_PROFILE}" >/dev/null
aws iam add-role-to-instance-profile --instance-profile-name "${STOP_PROFILE}" --role-name "${STOP_ROLE}"
set +e
re1_out=$(node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --force </dev/null 2>&1)
re1_rc=$?
set -e
re1_plain="$(printf '%s' "${re1_out}" | sed 's/\x1b\[[0-9;]*m//g')"
echo "${re1_plain}" | sed 's/^/  /'
if [ "${re1_rc}" -eq 0 ] || ! grep -qF -- "Rollback: re-creating Role (AWS::IAM::Role): its replacement deleted the old resource" <<<"${re1_plain}"; then
  echo "[verify] FAIL: phase 3d premise: the first cdkd rollback did not re-create Role and stop on StopRole (rc=${re1_rc})" >&2
  exit 1
fi
ROLE_ID_5="$(role_field RoleId)"
if [ "${ROLE_ID_5}" = "${ROLE_ID_4}" ]; then
  echo "[verify] FAIL: phase 3d premise: ${ROLE} keeps RoleId ${ROLE_ID_4}; it was never deleted and re-created" >&2
  exit 1
fi
expect_eq "phase 3d premise: the journal stamps the re-create" "$(journal_stamp)" "${ROLE}"
FWD_3D=$(aws s3 cp "s3://${STATE_BUCKET}/${JOURNAL_KEY}" - | jq -r '[.segments[-1].failedOperations[]? | select(.logicalId == "Role") | (.forwardCopyLeft | tostring)] | first // "no-op"')
expect_eq "phase 3d premise: the journal says the failed create left no copy of its own" "${FWD_3D}" "false"
expect_eq "phase 3d premise: state RoleId names the re-created copy" "$(state_field .attributes.RoleId)" "${ROLE_ID_5}"
# Out of band: drop the stamp, as a kill after the step's save or a failed stamp write leaves it.
J_BODY=$(aws s3 cp "s3://${STATE_BUCKET}/${JOURNAL_KEY}" -)
jq '(.segments[-1].failedOperations[]? | select(.logicalId == "Role")) |= del(.recreatedPhysicalId)' <<<"${J_BODY}" \
  | aws s3 cp - "s3://${STATE_BUCKET}/${JOURNAL_KEY}" --content-type application/json >/dev/null
expect_eq "phase 3d: the stamp is gone from the journal" "$(journal_stamp)" "absent"
# And the record back on the deleted copy's RoleId, as a step save that did not land leaves it.
S_BODY=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)
jq --arg id "${ROLE_ID_4}" '.resources.Role.attributes.RoleId = $id' <<<"${S_BODY}" \
  | aws s3 cp - "s3://${STATE_BUCKET}/${STATE_KEY}" --content-type application/json >/dev/null
aws iam remove-role-from-instance-profile --instance-profile-name "${STOP_PROFILE}" --role-name "${STOP_ROLE}"
aws iam delete-instance-profile --instance-profile-name "${STOP_PROFILE}"
set +e
re2_out=$(node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --force </dev/null 2>&1)
re2_rc=$?
set -e
re2_plain="$(printf '%s' "${re2_out}" | sed 's/\x1b\[[0-9;]*m//g')"
echo "${re2_plain}" | sed 's/^/  /'
if [ "${re2_rc}" -eq 0 ]; then
  echo "[verify] FAIL: phase 3d: the rollback over an unsaved re-create exited 0; the copy is not proven this stack's (#9548)" >&2
  exit 1
fi
if ! grep -qF -- "Cannot re-create Role (AWS::IAM::Role) under its old id" <<<"${re2_plain}"; then
  echo "[verify] FAIL: phase 3d: the rollback over an unsaved re-create did not refuse it by its RoleId (#9548)" >&2
  exit 1
fi
if grep -qF -- "Rollback: re-creating Role (AWS::IAM::Role)" <<<"${re2_plain}"; then
  echo "[verify] FAIL: phase 3d: the rollback over an unsaved re-create sent a second create (#9548)" >&2
  exit 1
fi
expect_eq "phase 3d: Role kept the copy the first rollback made, after the refusal" "$(role_field RoleId)" "${ROLE_ID_5}"
# The step's save landed after all: the record names the copy, the journal still no stamp.
S_BODY=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)
jq --arg id "${ROLE_ID_5}" '.resources.Role.attributes.RoleId = $id' <<<"${S_BODY}" \
  | aws s3 cp - "s3://${STATE_BUCKET}/${STATE_KEY}" --content-type application/json >/dev/null
expect_eq "phase 3d: still no stamp before the last rollback" "$(journal_stamp)" "absent"
set +e
re3_out=$(node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --force </dev/null 2>&1)
re3_rc=$?
set -e
re3_plain="$(printf '%s' "${re3_out}" | sed 's/\x1b\[[0-9;]*m//g')"
echo "${re3_plain}" | sed 's/^/  /'
if [ "${re3_rc}" -ne 0 ]; then
  echo "[verify] FAIL: phase 3d: the rollback over a saved, unstamped re-create exited ${re3_rc} (#9548)" >&2
  exit 1
fi
if ! grep -qF -- "Rollback: Role (AWS::IAM::Role) was already re-created by an earlier rollback" <<<"${re3_plain}"; then
  echo "[verify] FAIL: phase 3d: the rollback did not recognise the saved, unstamped copy by its RoleId (#9548)" >&2
  exit 1
fi
if grep -qF -- "Rollback: re-creating Role (AWS::IAM::Role)" <<<"${re3_plain}"; then
  echo "[verify] FAIL: phase 3d: the rollback over a saved, unstamped re-create sent a second create (#9548)" >&2
  exit 1
fi
expect_eq "phase 3d: Role kept the copy the first rollback made" "$(role_field RoleId)" "${ROLE_ID_5}"
expect_eq "phase 3d: state RoleId after the last rollback" "$(state_field .attributes.RoleId)" "${ROLE_ID_5}"
assert_gone "StopRole ${STOP_ROLE} survived phase 3d's rollbacks" aws iam get-role --role-name "${STOP_ROLE}"
assert_gone "rollback-journal.json survived phase 3d's last rollback" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"
MARK_3D="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '(.destroyUnsettled.inFlight // []) | index("Role") != null')"
expect_eq "phase 3d: destroyUnsettled names Role after the last rollback" "${MARK_3D}" "false"
echo "[verify] phase 3d ok: ${ROLE} (${ROLE_ID_5}) was refused unsaved, recognised saved, and created once"
ROLE_ID_4="${ROLE_ID_5}"

echo "[verify] phase 3e: a cdkd rollback killed between AWS's answer to ${ROLE}'s re-create and its save, then again (#9625)"
role_marker() { # prints the re-create tag's value on Role, or "absent"
  local tags
  tags=$(aws iam list-role-tags --role-name "${ROLE}" --output json) || return 1
  jq -r --arg key "${MARKER_KEY}" '[.Tags[]? | select(.Key == $key) | .Value] | first // "absent"' <<<"${tags}" || return 1
}
role_policies() { # prints Role's inline policy names, or an empty line
  local names
  names=$(aws iam list-role-policies --role-name "${ROLE}" --output json) || return 1
  jq -r '.PolicyNames | sort | join(" ")' <<<"${names}" || return 1
}
expect_eq "phase 3e premise: no earlier re-create left its tag on Role" "$(role_marker)" "absent"
set +e
g_out=$(CDKD_TEST_UPDATE=fail node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --yes --replace --no-rollback </dev/null 2>&1)
g_rc=$?
set -e
g_out="$(printf '%s' "${g_out}" | sed 's/\x1b\[[0-9;]*m//g')"
echo "${g_out}" | sed 's/^/  /'
assert_forward_premise "${g_out}" "${g_rc}" "phase 3e's failing --replace --no-rollback deploy"
assert_gone "${ROLE} survived phase 3e's --no-rollback delete-first deploy" aws iam get-role --role-name "${ROLE}"
J_BODY=$(aws s3 cp "s3://${STATE_BUCKET}/${JOURNAL_KEY}" -)
TOKEN_3E=$(jq -r '[.segments[-1].failedOperations[]? | select(.logicalId == "Role") | .recreateToken] | first // "absent"' <<<"${J_BODY}")
if [ "${TOKEN_3E}" = "absent" ] || [ -z "${TOKEN_3E}" ]; then
  echo "[verify] FAIL: phase 3e: the failed deploy journaled no recreateToken for Role (#9625)" >&2
  exit 1
fi
set +e
rg1_out=$(CDKD_INTEG_KILL_ROLE="${ROLE}" NODE_OPTIONS="--import ${PWD}/kill-after-create-role.mjs" \
  node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --force </dev/null 2>&1)
rg1_rc=$?
set -e
printf '%s\n' "${rg1_out}" | sed 's/\x1b\[[0-9;]*m//g' | sed 's/^/  /'
expect_eq "phase 3e premise: the first cdkd rollback was killed (128+9)" "${rg1_rc}" "137"
ROLE_ID_6="$(role_field RoleId)"
if [ "${ROLE_ID_6}" = "${ROLE_ID_5}" ]; then
  echo "[verify] FAIL: phase 3e premise: ${ROLE} keeps RoleId ${ROLE_ID_5}; the killed rollback never re-created it" >&2
  exit 1
fi
expect_eq "phase 3e premise: the journal has no stamp" "$(journal_stamp)" "absent"
expect_eq "phase 3e premise: state records no copy of Role" "$(state_field .attributes.RoleId)" "null"
expect_eq "phase 3e premise: state records no physical id of Role" "$(state_field .physicalId)" "null"
expect_eq "phase 3e premise: the kill came before the role's inline policy" "$(role_policies)" ""
expect_eq "phase 3e: the re-created copy carries the journaled token" "$(role_marker)" "${TOKEN_3E}"
# The killed run cannot release its lock.
node "${LOCAL_DIST}" force-unlock "${STACK}" --state-bucket "${STATE_BUCKET}" --stack-region "${REGION}" --yes </dev/null
# Under another token the same copy is not this op's: refused, untouched.
aws iam tag-role --role-name "${ROLE}" --tags "Key=${MARKER_KEY},Value=another-token"
set +e
rg2_out=$(node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --force </dev/null 2>&1)
rg2_rc=$?
set -e
rg2_plain="$(printf '%s' "${rg2_out}" | sed 's/\x1b\[[0-9;]*m//g')"
echo "${rg2_plain}" | sed 's/^/  /'
if [ "${rg2_rc}" -eq 0 ] || ! grep -qF -- "Cannot re-create Role (AWS::IAM::Role) under its old id" <<<"${rg2_plain}"; then
  echo "[verify] FAIL: phase 3e: a copy tagged with another token was not refused (rc=${rg2_rc}) (#9625)" >&2
  exit 1
fi
expect_eq "phase 3e: the refusal left the foreign tag" "$(role_marker)" "another-token"
expect_eq "phase 3e: the refusal wrote no inline policy" "$(role_policies)" ""
aws iam tag-role --role-name "${ROLE}" --tags "Key=${MARKER_KEY},Value=${TOKEN_3E}"
set +e
rg3_out=$(node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --force </dev/null 2>&1)
rg3_rc=$?
set -e
rg3_plain="$(printf '%s' "${rg3_out}" | sed 's/\x1b\[[0-9;]*m//g')"
echo "${rg3_plain}" | sed 's/^/  /'
if [ "${rg3_rc}" -ne 0 ]; then
  echo "[verify] FAIL: phase 3e: the re-run over the killed rollback's own copy exited ${rg3_rc} (#9625)" >&2
  exit 1
fi
if ! grep -qF -- "Rollback: Role (AWS::IAM::Role) was already re-created by an earlier rollback that stopped before recording it" <<<"${rg3_plain}"; then
  echo "[verify] FAIL: phase 3e: the re-run did not recognise the killed rollback's own copy by its tag (#9625)" >&2
  exit 1
fi
if grep -qF -- "Rollback: re-creating Role (AWS::IAM::Role)" <<<"${rg3_plain}"; then
  echo "[verify] FAIL: phase 3e: the re-run sent a second create (#9625)" >&2
  exit 1
fi
expect_eq "phase 3e: Role kept the copy the killed rollback made" \
  "$(assert_baseline_role "phase 3e: after the re-run" "${ROLE_ID_5}")" "${ROLE_ID_6}"
expect_eq "phase 3e: the re-run wrote the inline policy the kill cut off" "$(role_policies)" "${PROBE_POLICY}"
expect_eq "phase 3e: the re-run removed its tag" "$(role_marker)" "absent"
expect_eq "phase 3e: state RoleId after the re-run" "$(state_field .attributes.RoleId)" "${ROLE_ID_6}"
expect_eq "phase 3e: state never names the tag" \
  "$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r --arg key "${MARKER_KEY}" 'tostring | contains($key)')" "false"
assert_gone "rollback-journal.json survived phase 3e's re-run" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"
MARK_3E="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '(.destroyUnsettled.inFlight // []) | index("Role") != null')"
expect_eq "phase 3e: destroyUnsettled names Role after the re-run" "${MARK_3E}" "false"
echo "[verify] phase 3e ok: ${ROLE} (${ROLE_ID_6}) was recognised by its tag, completed, and created once"
# Phase 3c starts from the copy phase 3e left.
ROLE_ID_4="${ROLE_ID_6}"

echo "[verify] phase 3c: a cdkd rollback that stops after reversing a COMPLETED delete-first replacement of ${ROLE}, then again (#9452)"
set +e
d_out=$(CDKD_TEST_UPDATE=rev,stop node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --yes --replace --no-rollback </dev/null 2>&1)
d_rc=$?
set -e
d_out="$(printf '%s' "${d_out}" | sed 's/\x1b\[[0-9;]*m//g')"
echo "${d_out}" | sed 's/^/  /'
if [ "${d_rc}" -eq 0 ]; then
  echo "[verify] FAIL: phase 3c premise: the rev,stop deploy SUCCEEDED; BreakerRole's missing boundary should fail it" >&2
  exit 1
fi
if ! grep -qF -- "BreakerRole" <<<"${d_out}"; then
  echo "[verify] FAIL: phase 3c premise: the rev,stop deploy failed for another reason than BreakerRole's missing boundary" >&2
  exit 1
fi
if ! grep -qF -- "${DELETE_FIRST_LINE}" <<<"${d_out}"; then
  echo "[verify] FAIL: phase 3c premise: the rev,stop deploy did not replace Role delete-first (wording drifted, or the create-first attempt did not collide)" >&2
  exit 1
fi
expect_eq "phase 3c premise: the completed replacement's Path" "$(role_field Path)" "${REV_PATH}"
REV_NEW_ID="$(role_field RoleId)"
if [ "${REV_NEW_ID}" = "${ROLE_ID_4}" ]; then
  echo "[verify] FAIL: phase 3c premise: ${ROLE} keeps RoleId ${ROLE_ID_4}; the replacement did not complete" >&2
  exit 1
fi
assert_gone "phase 3c premise: ${BREAKER_ROLE} exists although its create should be refused" \
  aws iam get-role --role-name "${BREAKER_ROLE}"
expect_eq "phase 3c premise: StopRole created before the failure" "$(aws iam get-role --role-name "${STOP_ROLE}" --query Role.RoleName --output text)" "${STOP_ROLE}"
aws iam create-instance-profile --instance-profile-name "${STOP_PROFILE}" >/dev/null
aws iam add-role-to-instance-profile --instance-profile-name "${STOP_PROFILE}" --role-name "${STOP_ROLE}"
set +e
rd1_out=$(node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --force </dev/null 2>&1)
rd1_rc=$?
set -e
rd1_plain="$(printf '%s' "${rd1_out}" | sed 's/\x1b\[[0-9;]*m//g')"
echo "${rd1_plain}" | sed 's/^/  /'
if [ "${rd1_rc}" -eq 0 ]; then
  echo "[verify] FAIL: phase 3c premise: the first cdkd rollback exited 0, though StopRole's delete should be refused" >&2
  exit 1
fi
if ! grep -qF -- "Rollback failed for StopRole (CREATE)" <<<"${rd1_plain}"; then
  echo "[verify] FAIL: phase 3c premise: the first cdkd rollback failed for another reason than StopRole's refused delete" >&2
  exit 1
fi
if ! grep -qF -- "Rollback: Reversing replacement of Role (AWS::IAM::Role)" <<<"${rd1_plain}"; then
  echo "[verify] FAIL: phase 3c premise: the first cdkd rollback did not reverse Role's replacement before stopping (wording drifted, or the order changed)" >&2
  exit 1
fi
ROLE_ID_5="$(assert_baseline_role "phase 3c: after the stopped rollback" "${REV_NEW_ID}")"
expect_eq "phase 3c: roles under ${REV_PATH} after the stopped rollback" \
  "$(aws iam list-roles --path-prefix "${REV_PATH}" --query 'Roles[].RoleName' --output text | wc -w | tr -d ' ')" "0"
journal_reversal() { # prints the Role op's reversal stamp as newCopy/newCopyId/oldCopy, or "absent"
  local body
  body=$(aws s3 cp "s3://${STATE_BUCKET}/${JOURNAL_KEY}" -) || return 1
  jq -r '[.segments[-1].operations[]? | select(.logicalId == "Role") | (.reversal // null | if . == null then "absent" else "\(.newCopy)/\(.newCopyId)/\(.oldCopy)" end)] | first // "no-op"' <<<"${body}" || return 1
}
REV_3C=$(journal_reversal) || { echo "[verify] FAIL: phase 3c: rollback-journal.json unreadable" >&2; exit 1; }
expect_eq "phase 3c: the journaled Role op records its finished reversal (#9452)" "${REV_3C}" "deleted/${ROLE}/recreated"
# A completed replacement settles its own mark, so no mark is left for the re-run to settle: the
# later destroyUnsettled check is a regression net, and the stamp above is this arm's proof.
MARK_3C_FIRST="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '(.destroyUnsettled.inFlight // []) | index("Role") != null')"
expect_eq "phase 3c: destroyUnsettled names Role after the stopped rollback" "${MARK_3C_FIRST}" "false"
aws iam remove-role-from-instance-profile --instance-profile-name "${STOP_PROFILE}" --role-name "${STOP_ROLE}"
aws iam delete-instance-profile --instance-profile-name "${STOP_PROFILE}"
set +e
rd2_out=$(node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --force </dev/null 2>&1)
rd2_rc=$?
set -e
rd2_plain="$(printf '%s' "${rd2_out}" | sed 's/\x1b\[[0-9;]*m//g')"
echo "${rd2_plain}" | sed 's/^/  /'
if [ "${rd2_rc}" -ne 0 ]; then
  echo "[verify] FAIL: phase 3c: the second cdkd rollback exited ${rd2_rc} (#9452)" >&2
  exit 1
fi
if ! grep -qF -- "- skip     Role (AWS::IAM::Role) — already reverted" <<<"${rd2_plain}"; then
  echo "[verify] FAIL: phase 3c: the second cdkd rollback did not plan Role as already reverted (wording drifted, or it reversed it again)" >&2
  exit 1
fi
expect_eq "phase 3c: Role kept the copy the first rollback made" "$(role_field RoleId)" "${ROLE_ID_5}"
assert_gone "StopRole ${STOP_ROLE} survived the second cdkd rollback of phase 3c" aws iam get-role --role-name "${STOP_ROLE}"
assert_gone "rollback-journal.json survived the second cdkd rollback of phase 3c" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"
MARK_3C="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '(.destroyUnsettled.inFlight // []) | index("Role") != null')"
expect_eq "phase 3c: destroyUnsettled names Role after the second rollback" "${MARK_3C}" "false"
echo "[verify] phase 3c ok: the stopped rollback stamped Role's reversal and the re-run took it as done"

echo "[verify] phase 4: cdkd diff --fail on the baseline template"
set +e
diff_out=$(env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" diff "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --fail </dev/null 2>&1)
diff_rc=$?
set -e
if [ "${diff_rc}" -ne 0 ] || ! grep -qF "No changes detected for stack ${STACK}" <<<"${diff_out}"; then
  echo "${diff_out}" >&2
  echo "[verify] FAIL: cdkd diff --fail after the rollbacks exited ${diff_rc}; expected 0 and no changes" >&2
  exit 1
fi
echo "[verify] phase 4 ok"

echo "[verify] phase 5: destroy ${STACK}"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force </dev/null
assert_gone "role ${ROLE} still exists after destroy" aws iam get-role --role-name "${ROLE}"
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/" --recursive >/dev/null 2>&1 || true

trap - EXIT INT TERM
echo "[verify] PASS — a failed --replace delete-first replacement of a custom-named IAM role was re-created by the automatic rollback and by cdkd rollback, once across a stopped rollback and its re-run and once across a killed one, and a completed delete-first replacement's reversal stamped across one"
