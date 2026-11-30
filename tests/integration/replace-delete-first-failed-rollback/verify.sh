#!/usr/bin/env bash
# verify.sh — every rollback re-creates the old resource a failed
# `cdkd deploy --replace` delete-first replacement deleted, for a CREATE-FIRST
# type with a fixed name (issue #7340).
#
# A create-only change of a custom-named resource collides on its name in the
# create-first replacement; `--replace` then deletes the old resource and
# creates the new one under the same name. When that create fails, the failed
# UPDATE is journaled with `oldDeletedBeforeCreate`. Before the fix only the
# delete-first types (`delete-first-replacement-types.ts`) were re-created; an
# IAM role was skipped by every rollback, and state kept naming the deleted
# role, which the next deploy read as current (NO_CHANGE, role missing).
#
# Phases (one IAM role `cdkd-integ-rdffr-role`, logical id `Role`):
#   1. Baseline deploy: Path `/`, a description, MaxSessionDuration 7200.
#   2. ARM A, automatic rollback. `CDKD_TEST_UPDATE=fail deploy --replace`:
#      Path moves to `/cdkd-7340/` (a replacement) and PermissionsBoundary names
#      a policy that does not exist. CreateRole checks the name first
#      (measured), so the create-first attempt collides, `--replace` deletes the
#      old role, and the re-create fails NoSuchEntity on the boundary. The
#      deploy must fail, and its rollback re-create the role: same name, the
#      baseline properties, a NEW RoleId, and state naming it.
#   3. ARM B, `cdkd rollback`. The same failing deploy under `--no-rollback`
#      leaves the role deleted; `cdkd rollback --force` must plan a `recreate`
#      (not `(left as-is)`) and end in the same state.
#   4. `cdkd diff --fail` on the baseline template: no changes.
#   5. Destroy; the role and the state file are gone.
#
# Runs `cdkd rollback`, which reads every stack's record under the state
# prefix: give it its own state bucket.
#
# Required env vars:
#   STATE_BUCKET — cdkd state bucket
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

STACK="CdkdReplaceDeleteFirstFailedRollbackExample"
REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCK_KEY="cdkd/${STACK}/${REGION}/lock.json"
ROLE="cdkd-integ-rdffr-role"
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
  aws iam delete-role --role-name "${ROLE}" >/dev/null 2>&1 || true
  aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
  aws s3 rm "s3://${STATE_BUCKET}/${LOCK_KEY}" >/dev/null 2>&1 || true
  aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/" --recursive >/dev/null 2>&1 || true
  )
  exit "${rc}"
}

# A leftover role (an interrupted run, or a CONCURRENT one) would make phase 1
# collide. Checked BEFORE the trap is armed, so a refusal never deletes it.
if ! gone_probe aws iam get-role --role-name "${ROLE}"; then
  echo "[verify] FAIL: role ${ROLE} already exists before the run — nothing was touched; remove it if it is a leftover (or wait for a concurrent run to finish)" >&2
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

# The role is back under its name with the baseline properties, is not the
# role <prev_id> names, and state records it. Echoes the live RoleId.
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
  # No new copy under the failing path (IAM names are unique across paths,
  # so this also proves the live role is the only one).
  expect_eq "${what}: roles under ${FAIL_PATH}" \
    "$(aws iam list-roles --path-prefix "${FAIL_PATH}" --query 'Roles[].RoleName' --output text | wc -w | tr -d ' ')" "0"
  printf '%s' "${role_id}"
}

# The forward premise, both arms: the create-first attempt collided and
# `--replace` deleted the old role first, then the re-create failed. Without
# these lines the end-state assertions could pass on a deploy that never
# deleted anything.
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

# ---------------------------------------------------------------------------
# PHASE 1: baseline
# ---------------------------------------------------------------------------
echo "[verify] phase 1: baseline deploy"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --yes </dev/null
expect_eq "baseline: Path" "$(role_field Path)" "/"
expect_eq "baseline: Description" "$(role_field Description)" "${BASE_DESCRIPTION}"
expect_eq "baseline: MaxSessionDuration" "$(role_field MaxSessionDuration)" "7200"
expect_eq "baseline: state physicalId" "$(state_field .physicalId)" "${ROLE}"
ROLE_ID_1="$(role_field RoleId)"
echo "[verify] phase 1 ok: ${ROLE} (${ROLE_ID_1})"

# ---------------------------------------------------------------------------
# PHASE 2: ARM A — the automatic rollback re-creates the role
# ---------------------------------------------------------------------------
echo "[verify] phase 2: CDKD_TEST_UPDATE=fail deploy --replace (expected to fail and roll back)"
set +e
a_out=$(CDKD_TEST_UPDATE=fail node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --yes --replace </dev/null 2>&1)
a_rc=$?
set -e
a_out="$(printf '%s' "${a_out}" | sed 's/\x1b\[[0-9;]*m//g')"
echo "${a_out}" | sed 's/^/  /'
assert_forward_premise "${a_out}" "${a_rc}" "the failing --replace deploy"
# The re-create line is the parsed marker. Independent sentinels: before the
# fix the automatic rollback kept the op as a failed-only segment and said
# so (measured by the revert proof), and `--revert-failed` printed the skip
# line. Neither marker nor sentinel = the wording drifted.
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

# ---------------------------------------------------------------------------
# PHASE 3: ARM B — `cdkd rollback` re-creates the role
# ---------------------------------------------------------------------------
echo "[verify] phase 3: CDKD_TEST_UPDATE=fail deploy --replace --no-rollback, then cdkd rollback --force"
set +e
b_out=$(CDKD_TEST_UPDATE=fail node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --yes --replace --no-rollback </dev/null 2>&1)
b_rc=$?
set -e
b_out="$(printf '%s' "${b_out}" | sed 's/\x1b\[[0-9;]*m//g')"
echo "${b_out}" | sed 's/^/  /'
assert_forward_premise "${b_out}" "${b_rc}" "the failing --replace --no-rollback deploy"
# The premise: with no rollback, the old role is gone and state still names it.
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
# Parsed marker: the plan's recreate line. Sentinel: the pre-fix `(left as-is)`
# line. Neither = the plan's wording drifted.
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

# ---------------------------------------------------------------------------
# PHASE 4: state matches the baseline template
# ---------------------------------------------------------------------------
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

# ---------------------------------------------------------------------------
# PHASE 5: destroy
# ---------------------------------------------------------------------------
echo "[verify] phase 5: destroy ${STACK}"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force </dev/null
assert_gone "role ${ROLE} still exists after destroy" aws iam get-role --role-name "${ROLE}"
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/" --recursive >/dev/null 2>&1 || true

trap - EXIT INT TERM
echo "[verify] PASS — a failed --replace delete-first replacement of a custom-named IAM role was re-created by the automatic rollback and by cdkd rollback"
