#!/usr/bin/env bash
# verify.sh — go-to-k/cdkd#7316: `cdkd diff` and the deploy's plan show the
# replacements a dropped stack-name prefix makes.
#
# A stack deployed with `--prefix-user-supplied-names` holds `<stack>-<name>`
# for each declared IAM name. A deploy without the flag renames (replaces) an
# IAM role or managed policy it updates; before the fix `cdkd diff` showed an
# in-place update, `--fail-on destructive` passed, and the deploy renamed the
# managed policy with no migration warning (its physical id is an ARN).
#
# Phases:
#   1. Deploy v1 with --prefix-user-supplied-names: every declared name carries
#      the stack-name prefix.
#   2. v2 (CDKD_TEST_V2=true) changes the role's description, the policy's
#      statement and the user's tag; IdleRole is unchanged.
#      a. `cdkd diff --fail-on destructive` (default naming) exits 1 and lists
#         exactly the role and the managed policy as replaced.
#      b. `--json` lists the same two in `destructiveChanges` (WILL_REPLACE,
#         earlyDelete during-deploy), each change carrying `providerReplacement`.
#      c. the text diff prints each one's `[requires replacement: ...]` line.
#      d. `cdkd diff --prefix-user-supplied-names --fail-on destructive` and the
#         same with CDKD_PREFIX_USER_SUPPLIED_NAMES=true exit 0.
#      e. `cdkd deploy` without --yes refuses (no terminal), after warning
#         about the role and the managed policy (by ARN) and not IdleRole;
#         nothing changed.
#      f. `cdkd deploy --yes` renames the role and the policy (the policy still
#         attached to the new role), keeps IdleRole and the user prefixed.
#      g. `cdkd diff --fail` exits 0: nothing left to change.
#   3. Destroy + assert every role, policy, user and the state are gone.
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

STACK="CdkdDiffPrefixMigrationExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
ROLE="cdkd-integ-dpm-role"
IDLE="cdkd-integ-dpm-idle"
POLICY="cdkd-integ-dpm-mp"
USER_NAME="cdkd-integ-dpm-user"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
LOG_DIR="$(mktemp -d)"

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET env var is required" >&2
  exit 1
fi
if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: local binary not built at ${LOCAL_DIST} — run 'vp run build' from repo root first" >&2
  exit 1
fi
command -v jq >/dev/null || { echo "FAIL: jq required" >&2; exit 1; }
ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
policy_arn() { printf 'arn:aws:iam::%s:policy/%s' "${ACCOUNT_ID}" "$1"; }

delete_role() { # usage: delete_role <name>
  local a p
  for a in $(aws iam list-attached-role-policies --role-name "$1" \
    --query 'AttachedPolicies[].PolicyArn' --output text 2>/dev/null); do
    aws iam detach-role-policy --role-name "$1" --policy-arn "${a}" >/dev/null 2>&1
  done
  for p in $(aws iam list-role-policies --role-name "$1" --query 'PolicyNames[]' --output text 2>/dev/null); do
    aws iam delete-role-policy --role-name "$1" --policy-name "${p}" >/dev/null 2>&1
  done
  aws iam delete-role --role-name "$1" >/dev/null 2>&1
}
delete_policy() { # usage: delete_policy <name>
  local arn r v
  arn="$(policy_arn "$1")"
  for r in $(aws iam list-entities-for-policy --policy-arn "${arn}" \
    --query 'PolicyRoles[].RoleName' --output text 2>/dev/null); do
    aws iam detach-role-policy --role-name "${r}" --policy-arn "${arn}" >/dev/null 2>&1
  done
  for v in $(aws iam list-policy-versions --policy-arn "${arn}" \
    --query 'Versions[?!IsDefaultVersion].VersionId' --output text 2>/dev/null); do
    aws iam delete-policy-version --policy-arn "${arn}" --version-id "${v}" >/dev/null 2>&1
  done
  aws iam delete-policy --policy-arn "${arn}" >/dev/null 2>&1
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  # Every name this fixture can create, prefixed and bare: deterministic names, no sweep.
  for n in "${POLICY}" "${STACK}-${POLICY}"; do delete_policy "${n}"; done
  for n in "${ROLE}" "${STACK}-${ROLE}" "${IDLE}" "${STACK}-${IDLE}"; do delete_role "${n}"; done
  for n in "${USER_NAME}" "${STACK}-${USER_NAME}"; do aws iam delete-user --user-name "${n}" >/dev/null 2>&1; done
  aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1
  aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
  rm -rf "${LOG_DIR}"
  set -eu
}

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  npm install
fi

echo "==> Pre-run cleanup"
cleanup
LOG_DIR="$(mktemp -d)"

role_id() { aws iam get-role --role-name "$1" --query 'Role.RoleId' --output text; }
# `cdkd diff` with the v2 template; stdout+stderr to <log>, rc echoed.
diff_v2() { # usage: diff_v2 <log> [args...]
  local log="$1" rc
  shift
  set +e
  env -u CDKD_PREFIX_USER_SUPPLIED_NAMES CDKD_TEST_V2=true node "${LOCAL_DIST}" diff "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" "$@" > "${log}" 2>&1
  rc=$?
  set -e
  echo "${rc}"
}
fail_with_log() { # usage: fail_with_log <log> <message>
  echo "FAIL: $2" >&2
  sed 's/^/  /' "$1" >&2 || true
  exit 1
}

# --- Phase 1: deploy with the legacy prefix ---------------------------------
echo "==> Phase 1: deploy v1 with --prefix-user-supplied-names"
env -u CDKD_TEST_V2 -u CDKD_PREFIX_USER_SUPPLIED_NAMES node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --prefix-user-supplied-names

ROLE_ID_1="$(role_id "${STACK}-${ROLE}")"
IDLE_ID_1="$(role_id "${STACK}-${IDLE}")"
aws iam get-user --user-name "${STACK}-${USER_NAME}" >/dev/null
ATTACHED_1="$(aws iam list-attached-role-policies --role-name "${STACK}-${ROLE}" \
  --query "length(AttachedPolicies[?PolicyName=='${STACK}-${POLICY}'])" --output text)"
if [ "${ATTACHED_1}" != "1" ]; then
  echo "FAIL: ${STACK}-${POLICY} is not attached to ${STACK}-${ROLE} after Phase 1 (premise)" >&2
  exit 1
fi
for n in "${ROLE}" "${IDLE}"; do
  if ! gone_probe aws iam get-role --role-name "${n}"; then
    echo "FAIL: the bare ${n} exists after the prefixed deploy (premise)" >&2
    exit 1
  fi
done
echo "    prefixed role, idle role, managed policy and user created"

# --- Phase 2a: --fail-on destructive under the default naming ---------------
echo "==> Phase 2a: cdkd diff --fail-on destructive (default naming) lists the two renames"
RC="$(diff_v2 "${LOG_DIR}/fail-on.log" --fail-on destructive)"
[ "${RC}" = "1" ] || fail_with_log "${LOG_DIR}/fail-on.log" "--fail-on destructive exited ${RC}, expected 1 (go-to-k/cdkd#7316)"
grep -qE 'AWS::IAM::Role .*NamedRole[0-9A-F]* will be replaced' "${LOG_DIR}/fail-on.log" \
  || fail_with_log "${LOG_DIR}/fail-on.log" "the role's rename is not listed as a replacement"
grep -qE 'AWS::IAM::ManagedPolicy .*NamedMp[0-9A-F]* will be replaced' "${LOG_DIR}/fail-on.log" \
  || fail_with_log "${LOG_DIR}/fail-on.log" "the managed policy's rename is not listed as a replacement"
LISTED="$(grep -E ' will be (replaced|destroyed|orphaned)' "${LOG_DIR}/fail-on.log" || true)"
if grep -qE 'IdleRole|AWS::IAM::User ' <<<"${LISTED}"; then
  fail_with_log "${LOG_DIR}/fail-on.log" "the unchanged IdleRole or the user (whose update keeps its name) is listed"
fi
grep -qF 'Found 2 destructive change(s)' "${LOG_DIR}/fail-on.log" \
  || fail_with_log "${LOG_DIR}/fail-on.log" "expected exactly 2 destructive changes"

# --- Phase 2b: --json --------------------------------------------------------
echo "==> Phase 2b: cdkd diff --json lists the same two"
set +e
env -u CDKD_PREFIX_USER_SUPPLIED_NAMES CDKD_TEST_V2=true node "${LOCAL_DIST}" diff "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json > "${LOG_DIR}/diff.json" 2> "${LOG_DIR}/diff-json.err"
json_rc=$?
set -e
[ "${json_rc}" = "0" ] || fail_with_log "${LOG_DIR}/diff-json.err" "cdkd diff --json exited ${json_rc}"
DESTRUCTIVE="$(jq -c '[.[0].destructiveChanges[] | [.resourceType, .impact, .earlyDelete]] | sort' "${LOG_DIR}/diff.json")"
EXPECTED='[["AWS::IAM::ManagedPolicy","WILL_REPLACE","during-deploy"],["AWS::IAM::Role","WILL_REPLACE","during-deploy"]]'
[ "${DESTRUCTIVE}" = "${EXPECTED}" ] || fail_with_log "${LOG_DIR}/diff.json" "destructiveChanges is ${DESTRUCTIVE}, expected ${EXPECTED}"
MARKED="$(jq -c '[.[0].changes[] | select(.providerReplacement != null) | .resourceType] | sort' "${LOG_DIR}/diff.json")"
[ "${MARKED}" = '["AWS::IAM::ManagedPolicy","AWS::IAM::Role"]' ] \
  || fail_with_log "${LOG_DIR}/diff.json" "changes carrying providerReplacement: ${MARKED}"

# --- Phase 2c: the text diff ------------------------------------------------
echo "==> Phase 2c: the text diff prints each rename's replacement line"
RC="$(diff_v2 "${LOG_DIR}/text.log")"
[ "${RC}" = "0" ] || fail_with_log "${LOG_DIR}/text.log" "plain cdkd diff exited ${RC}"
LINES="$(grep -cF '[requires replacement: its name drops the stack-name prefix' "${LOG_DIR}/text.log" || true)"
[ "${LINES}" = "2" ] || fail_with_log "${LOG_DIR}/text.log" "expected 2 prefix-rename replacement lines, found ${LINES}"

# --- Phase 2d: the legacy naming previews no replacement ---------------------
echo "==> Phase 2d: --prefix-user-supplied-names / CDKD_PREFIX_USER_SUPPLIED_NAMES preview no replacement"
RC="$(diff_v2 "${LOG_DIR}/keep-flag.log" --prefix-user-supplied-names --fail-on destructive)"
[ "${RC}" = "0" ] || fail_with_log "${LOG_DIR}/keep-flag.log" "diff --prefix-user-supplied-names --fail-on destructive exited ${RC}, expected 0"
set +e
CDKD_TEST_V2=true CDKD_PREFIX_USER_SUPPLIED_NAMES=true node "${LOCAL_DIST}" diff "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --fail-on destructive > "${LOG_DIR}/keep-env.log" 2>&1
RC=$?
set -e
[ "${RC}" = "0" ] || fail_with_log "${LOG_DIR}/keep-env.log" "CDKD_PREFIX_USER_SUPPLIED_NAMES=true diff --fail-on destructive exited ${RC}, expected 0"

# --- Phase 2e: the deploy warns at its plan, and refuses without a terminal --
echo "==> Phase 2e: cdkd deploy without --yes refuses after naming the two renames"
set +e
env -u CDKD_PREFIX_USER_SUPPLIED_NAMES CDKD_TEST_V2=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" < /dev/null > "${LOG_DIR}/deploy-no-yes.log" 2>&1
RC=$?
set -e
[ "${RC}" != "0" ] || fail_with_log "${LOG_DIR}/deploy-no-yes.log" "the deploy without --yes succeeded; the migration prompt must refuse without a terminal"
grep -qF 'WARNING: --no-prefix-user-supplied-names will REPLACE 2 resource(s)' "${LOG_DIR}/deploy-no-yes.log" \
  || fail_with_log "${LOG_DIR}/deploy-no-yes.log" "the migration warning does not list exactly 2 resources"
grep -qF "from $(policy_arn "${STACK}-${POLICY}") to $(policy_arn "${POLICY}")" "${LOG_DIR}/deploy-no-yes.log" \
  || fail_with_log "${LOG_DIR}/deploy-no-yes.log" "the migration warning does not name the managed policy's rename (go-to-k/cdkd#7316)"
grep -qF "from ${STACK}-${ROLE} to ${ROLE}" "${LOG_DIR}/deploy-no-yes.log" \
  || fail_with_log "${LOG_DIR}/deploy-no-yes.log" "the migration warning does not name the role's rename"
grep -qF 'migration confirm prompt cannot run in a non-interactive environment' "${LOG_DIR}/deploy-no-yes.log" \
  || fail_with_log "${LOG_DIR}/deploy-no-yes.log" "the deploy did not refuse at the migration prompt"
[ "$(role_id "${STACK}-${ROLE}")" = "${ROLE_ID_1}" ] || { echo "FAIL: the refused deploy replaced ${STACK}-${ROLE}" >&2; exit 1; }
if ! gone_probe aws iam get-role --role-name "${ROLE}"; then
  echo "FAIL: the refused deploy created ${ROLE}" >&2
  exit 1
fi

# --- Phase 2f: the deploy renames the role and the policy -------------------
echo "==> Phase 2f: cdkd deploy --yes renames the role and the managed policy"
env -u CDKD_PREFIX_USER_SUPPLIED_NAMES CDKD_TEST_V2=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes > "${LOG_DIR}/deploy.log" 2>&1 \
  || fail_with_log "${LOG_DIR}/deploy.log" "the v2 deploy failed"
ROLE_ID_2="$(role_id "${ROLE}")" || fail_with_log "${LOG_DIR}/deploy.log" "${ROLE} does not exist after the rename"
[ "${ROLE_ID_2}" != "${ROLE_ID_1}" ] || { echo "FAIL: ${ROLE} carries the old RoleId" >&2; exit 1; }
assert_gone "the prefixed role ${STACK}-${ROLE} still exists after its rename" aws iam get-role --role-name "${STACK}-${ROLE}"
aws iam get-policy --policy-arn "$(policy_arn "${POLICY}")" >/dev/null \
  || fail_with_log "${LOG_DIR}/deploy.log" "${POLICY} does not exist after the rename"
assert_gone "the prefixed policy ${STACK}-${POLICY} still exists after its rename" \
  aws iam get-policy --policy-arn "$(policy_arn "${STACK}-${POLICY}")"
ATTACHED_2="$(aws iam list-attached-role-policies --role-name "${ROLE}" \
  --query "length(AttachedPolicies[?PolicyName=='${POLICY}'])" --output text)"
[ "${ATTACHED_2}" = "1" ] || fail_with_log "${LOG_DIR}/deploy.log" "${POLICY} is not attached to the renamed ${ROLE}"
DESC_2="$(aws iam get-role --role-name "${ROLE}" --query 'Role.Description' --output text)"
[ "${DESC_2}" = "cdkd 7316 v2" ] || { echo "FAIL: ${ROLE} has description '${DESC_2}', expected 'cdkd 7316 v2'" >&2; exit 1; }
[ "$(role_id "${STACK}-${IDLE}")" = "${IDLE_ID_1}" ] || { echo "FAIL: the unchanged ${STACK}-${IDLE} was replaced" >&2; exit 1; }
TAG_2="$(aws iam list-user-tags --user-name "${STACK}-${USER_NAME}" \
  --query "Tags[?Key=='cdkd-7316-phase'].Value | [0]" --output text)" \
  || fail_with_log "${LOG_DIR}/deploy.log" "the user lost its prefixed name ${STACK}-${USER_NAME}"
[ "${TAG_2}" = "2" ] || { echo "FAIL: ${STACK}-${USER_NAME}'s tag is '${TAG_2}', expected 2 (updated in place)" >&2; exit 1; }
echo "    ${ROLE} and ${POLICY} renamed, ${STACK}-${IDLE} and ${STACK}-${USER_NAME} kept"

# --- Phase 2g: nothing left to change ---------------------------------------
echo "==> Phase 2g: cdkd diff --fail reports nothing left"
RC="$(diff_v2 "${LOG_DIR}/after.log" --fail)"
[ "${RC}" = "0" ] || fail_with_log "${LOG_DIR}/after.log" "cdkd diff --fail exited ${RC} after the renames, expected 0"

# --- Phase 3: destroy --------------------------------------------------------
echo "==> Phase 3: destroy"
env CDKD_TEST_V2=true node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "role ${ROLE} still exists after destroy" aws iam get-role --role-name "${ROLE}"
assert_gone "role ${STACK}-${IDLE} still exists after destroy" aws iam get-role --role-name "${STACK}-${IDLE}"
assert_gone "policy ${POLICY} still exists after destroy" aws iam get-policy --policy-arn "$(policy_arn "${POLICY}")"
assert_gone "user ${STACK}-${USER_NAME} still exists after destroy" aws iam get-user --user-name "${STACK}-${USER_NAME}"
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

echo "[verify] PASS — cdkd diff, --fail-on destructive, --json and the deploy's plan show the role and managed policy renames a dropped stack-name prefix makes, and nothing else"
