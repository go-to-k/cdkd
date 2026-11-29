#!/usr/bin/env bash
# verify.sh — go-to-k/cdkd#7316: `cdkd diff` and the deploy's plan show the
# replacements a dropped stack-name prefix makes; go-to-k/cdkd#7324: the deploy
# makes each one create-first, deleting the old copy only once every other
# change succeeded, and keeping it under `UpdateReplacePolicy: Retain`.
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
#   2. v2 (CDKD_TEST_V2=true) changes the two roles' descriptions, the
#      policy's statement and the user's tag; IdleRole is unchanged.
#      a. `cdkd diff --fail-on destructive` (default naming) exits 1 and lists
#         exactly the two roles and the managed policy as replaced.
#      b. `--json` lists the same three in `destructiveChanges` (WILL_REPLACE,
#         no earlyDelete: the old copy waits for the cleanup phase), each change
#         carrying `prefixRename: drops-prefix`.
#      c. the text diff prints each one's `[requires replacement: ...]` line,
#         with no early-delete note.
#      d. `cdkd diff --prefix-user-supplied-names --fail-on destructive` and the
#         same with CDKD_PREFIX_USER_SUPPLIED_NAMES=true exit 0.
#      e. `cdkd deploy` without --yes refuses (no terminal), after warning
#         about the roles and the managed policy (by ARN) and not IdleRole;
#         nothing changed.
#      e2. (go-to-k/cdkd#7324) `cdkd deploy --yes` with CDKD_TEST_FAIL=true
#         fails on a queue ordered after the renamed role: the old prefixed
#         role (same RoleId) and policy are still there, the policy still
#         attached, NamedRole's new copy gone, and state still names the old
#         ones. KeptRole's new copy, if made, is kept by the rollback
#         (UpdateReplacePolicy: Retain, as CloudFormation does) and deleted.
#      f. `cdkd deploy --yes` renames the roles and the policy (the policy still
#         attached to the new role), keeps IdleRole and the user prefixed, and
#         keeps the old KeptRole copy (`UpdateReplacePolicy: Retain`, #7324).
#      g. `cdkd diff --fail` exits 0: nothing left to change.
#   3. Destroy + assert every role, policy, user and the state are gone, but
#      the kept KeptRole copy, which the state no longer tracks.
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
KEPT="cdkd-integ-dpm-kept"
FAILING_QUEUE="cdkd-integ-dpm-failing"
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
  local rc=$?
  # A failing run keeps its cdkd logs in the transcript: LOG_DIR is removed below.
  if [ "${rc}" != "0" ] && [ -d "${LOG_DIR:-}" ]; then
    for f in "${LOG_DIR}"/*.log; do
      [ -f "${f}" ] || continue
      echo "--- ${f##*/} (last 120 lines)" >&2
      tail -120 "${f}" | sed 's/^/  /' >&2
    done
  fi
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  # Every name this fixture can create, prefixed and bare: deterministic names, no sweep.
  for n in "${POLICY}" "${STACK}-${POLICY}"; do delete_policy "${n}"; done
  for n in "${ROLE}" "${STACK}-${ROLE}" "${IDLE}" "${STACK}-${IDLE}" "${KEPT}" "${STACK}-${KEPT}"; do
    delete_role "${n}"
  done
  q="$(aws sqs get-queue-url --queue-name "${FAILING_QUEUE}" --query QueueUrl --output text 2>/dev/null)"
  [ -n "${q}" ] && aws sqs delete-queue --queue-url "${q}" >/dev/null 2>&1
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
KEPT_ID_1="$(role_id "${STACK}-${KEPT}")"
aws iam get-user --user-name "${STACK}-${USER_NAME}" >/dev/null
ATTACHED_1="$(aws iam list-attached-role-policies --role-name "${STACK}-${ROLE}" \
  --query "length(AttachedPolicies[?PolicyName=='${STACK}-${POLICY}'])" --output text)"
if [ "${ATTACHED_1}" != "1" ]; then
  echo "FAIL: ${STACK}-${POLICY} is not attached to ${STACK}-${ROLE} after Phase 1 (premise)" >&2
  exit 1
fi
for n in "${ROLE}" "${IDLE}" "${KEPT}"; do
  if ! gone_probe aws iam get-role --role-name "${n}"; then
    echo "FAIL: the bare ${n} exists after the prefixed deploy (premise)" >&2
    exit 1
  fi
done
echo "    prefixed role, idle role, managed policy and user created"

# --- Phase 2a: --fail-on destructive under the default naming ---------------
echo "==> Phase 2a: cdkd diff --fail-on destructive (default naming) lists the three renames"
RC="$(diff_v2 "${LOG_DIR}/fail-on.log" --fail-on destructive)"
[ "${RC}" = "1" ] || fail_with_log "${LOG_DIR}/fail-on.log" "--fail-on destructive exited ${RC}, expected 1 (go-to-k/cdkd#7316)"
grep -qE 'AWS::IAM::Role .*NamedRole[0-9A-F]* will be replaced' "${LOG_DIR}/fail-on.log" \
  || fail_with_log "${LOG_DIR}/fail-on.log" "the role's rename is not listed as a replacement"
grep -qE 'AWS::IAM::ManagedPolicy .*NamedMp[0-9A-F]* will be replaced' "${LOG_DIR}/fail-on.log" \
  || fail_with_log "${LOG_DIR}/fail-on.log" "the managed policy's rename is not listed as a replacement"
grep -qE 'AWS::IAM::Role .*KeptRole[0-9A-F]* will be replaced' "${LOG_DIR}/fail-on.log" \
  || fail_with_log "${LOG_DIR}/fail-on.log" "the kept role's rename is not listed as a replacement"
if grep -qF "a failed deploy's rollback does not restore" "${LOG_DIR}/fail-on.log"; then
  fail_with_log "${LOG_DIR}/fail-on.log" "a rename carries the early-delete note; the old copy waits for the cleanup phase (go-to-k/cdkd#7324)"
fi
LISTED="$(grep -E ' will be (replaced|destroyed|orphaned)' "${LOG_DIR}/fail-on.log" || true)"
if grep -qE 'IdleRole|AWS::IAM::User ' <<<"${LISTED}"; then
  fail_with_log "${LOG_DIR}/fail-on.log" "the unchanged IdleRole or the user (whose update keeps its name) is listed"
fi
grep -qF 'Found 3 destructive change(s)' "${LOG_DIR}/fail-on.log" \
  || fail_with_log "${LOG_DIR}/fail-on.log" "expected exactly 3 destructive changes"

# --- Phase 2b: --json --------------------------------------------------------
echo "==> Phase 2b: cdkd diff --json lists the same three"
set +e
env -u CDKD_PREFIX_USER_SUPPLIED_NAMES CDKD_TEST_V2=true node "${LOCAL_DIST}" diff "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json > "${LOG_DIR}/diff.json" 2> "${LOG_DIR}/diff-json.err"
json_rc=$?
set -e
[ "${json_rc}" = "0" ] || fail_with_log "${LOG_DIR}/diff-json.err" "cdkd diff --json exited ${json_rc}"
DESTRUCTIVE="$(jq -c '[.[0].destructiveChanges[] | [.resourceType, .impact, .earlyDelete]] | sort' "${LOG_DIR}/diff.json")"
# go-to-k/cdkd#7324: no earlyDelete (null): create-first, the old copy deleted in the cleanup phase.
EXPECTED='[["AWS::IAM::ManagedPolicy","WILL_REPLACE",null],["AWS::IAM::Role","WILL_REPLACE",null],["AWS::IAM::Role","WILL_REPLACE",null]]'
[ "${DESTRUCTIVE}" = "${EXPECTED}" ] || fail_with_log "${LOG_DIR}/diff.json" "destructiveChanges is ${DESTRUCTIVE}, expected ${EXPECTED}"
MARKED="$(jq -c '[.[0].changes[] | select(.prefixRename == "drops-prefix") | .resourceType] | sort' "${LOG_DIR}/diff.json")"
[ "${MARKED}" = '["AWS::IAM::ManagedPolicy","AWS::IAM::Role","AWS::IAM::Role"]' ] \
  || fail_with_log "${LOG_DIR}/diff.json" "changes carrying prefixRename drops-prefix: ${MARKED}"

# --- Phase 2c: the text diff ------------------------------------------------
echo "==> Phase 2c: the text diff prints each rename's replacement line"
RC="$(diff_v2 "${LOG_DIR}/text.log")"
[ "${RC}" = "0" ] || fail_with_log "${LOG_DIR}/text.log" "plain cdkd diff exited ${RC}"
LINES="$(grep -cF '[requires replacement: its name drops the stack-name prefix' "${LOG_DIR}/text.log" || true)"
[ "${LINES}" = "3" ] || fail_with_log "${LOG_DIR}/text.log" "expected 3 prefix-rename replacement lines, found ${LINES}"
FIRST="$(grep -cF 'created under the new name first, the old one deleted once the deploy succeeds' "${LOG_DIR}/text.log" || true)"
[ "${FIRST}" = "3" ] || fail_with_log "${LOG_DIR}/text.log" "expected 3 create-first notes (go-to-k/cdkd#7324), found ${FIRST}"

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
echo "==> Phase 2e: cdkd deploy without --yes refuses after naming the three renames"
set +e
env -u CDKD_PREFIX_USER_SUPPLIED_NAMES CDKD_TEST_V2=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" < /dev/null > "${LOG_DIR}/deploy-no-yes.log" 2>&1
RC=$?
set -e
[ "${RC}" != "0" ] || fail_with_log "${LOG_DIR}/deploy-no-yes.log" "the deploy without --yes succeeded; the migration prompt must refuse without a terminal"
grep -qF 'WARNING: --no-prefix-user-supplied-names will REPLACE 3 resource(s)' "${LOG_DIR}/deploy-no-yes.log" \
  || fail_with_log "${LOG_DIR}/deploy-no-yes.log" "the migration warning does not list exactly 3 resources"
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

# --- Phase 2e2: a deploy failing after the rename keeps the old copies -------
# go-to-k/cdkd#7324. Before, the role's update() deleted the old prefixed role
# right after creating the new one, so the rollback re-created it under a new
# RoleId from its recorded properties.
echo "==> Phase 2e2: a deploy failing after the rename keeps the old role and policy"
set +e
env -u CDKD_PREFIX_USER_SUPPLIED_NAMES CDKD_TEST_V2=true CDKD_TEST_FAIL=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes > "${LOG_DIR}/deploy-fail.log" 2>&1
RC=$?
set -e
[ "${RC}" != "0" ] || fail_with_log "${LOG_DIR}/deploy-fail.log" "the deploy with the refused queue succeeded (premise)"
grep -qF 'Failed to create SQS queue FailingQueue' "${LOG_DIR}/deploy-fail.log" \
  || fail_with_log "${LOG_DIR}/deploy-fail.log" "the deploy did not fail on FailingQueue's create (premise)"
# The premise that the deploy renames the role (planned and warned about, before
# and after the fix) and that the refused queue, ordered after the role, failed.
grep -qF "from ${STACK}-${ROLE} to ${ROLE}" "${LOG_DIR}/deploy-fail.log" \
  || fail_with_log "${LOG_DIR}/deploy-fail.log" "the failing deploy did not plan the role's rename (premise)"
ROLE_ID_F="$(role_id "${STACK}-${ROLE}")" \
  || fail_with_log "${LOG_DIR}/deploy-fail.log" "the old ${STACK}-${ROLE} is gone after a deploy that failed (go-to-k/cdkd#7324: its delete must wait for the cleanup phase)"
[ "${ROLE_ID_F}" = "${ROLE_ID_1}" ] \
  || fail_with_log "${LOG_DIR}/deploy-fail.log" "${STACK}-${ROLE} carries RoleId ${ROLE_ID_F}, not ${ROLE_ID_1}: it was deleted and re-created (go-to-k/cdkd#7324)"
aws iam get-policy --policy-arn "$(policy_arn "${STACK}-${POLICY}")" >/dev/null \
  || fail_with_log "${LOG_DIR}/deploy-fail.log" "the old policy ${STACK}-${POLICY} is gone after a deploy that failed"
ATTACHED_F="$(aws iam list-attached-role-policies --role-name "${STACK}-${ROLE}" \
  --query "length(AttachedPolicies[?PolicyName=='${STACK}-${POLICY}'])" --output text)"
[ "${ATTACHED_F}" = "1" ] \
  || fail_with_log "${LOG_DIR}/deploy-fail.log" "${STACK}-${POLICY} is no longer attached to ${STACK}-${ROLE} after the failed deploy"
[ "$(role_id "${STACK}-${KEPT}")" = "${KEPT_ID_1}" ] \
  || fail_with_log "${LOG_DIR}/deploy-fail.log" "the old ${STACK}-${KEPT} was replaced or deleted by the failed deploy"
assert_gone "the failed deploy's new copy ${ROLE} survived its rollback" aws iam get-role --role-name "${ROLE}"
# KeptRole's new copy, if the deploy created it before the queue failed, is
# kept by the rollback and no longer tracked: CloudFormation keeps a
# replacement's NEW copy on a rollback under UpdateReplacePolicy: Retain
# (measured; `rollbackRetainsNewResource` in
# src/deployment/rollback-executor/messages.ts). Phase 2f would collide with
# it, so it is deleted here, as its remedy says.
if ! gone_probe aws iam get-role --role-name "${KEPT}"; then
  # Kept on purpose, not a failed delete: the rollback's Retain warning names it.
  sed $'s/\x1b\\[[0-9;]*m//g' "${LOG_DIR}/deploy-fail.log" > "${LOG_DIR}/deploy-fail.plain"
  grep -E "KeptRole[A-Za-z0-9]* \(AWS::IAM::Role\) has UpdateReplacePolicy: Retain — the replacement's new physical resource \(${KEPT}\) is RETAINED by this rollback" \
    "${LOG_DIR}/deploy-fail.plain" >/dev/null \
    || fail_with_log "${LOG_DIR}/deploy-fail.log" "${KEPT} survived the rollback without its UpdateReplacePolicy: Retain warning (a failed delete?)"
  echo "    ${KEPT}: kept by the rollback (UpdateReplacePolicy: Retain, as CloudFormation does); deleting it before phase 2f"
  delete_role "${KEPT}"
  # IAM reads lag its writes: give the delete a few tries to show.
  for _ in 1 2 3 4 5 6 7 8 9 10; do gone_probe aws iam get-role --role-name "${KEPT}" && break; sleep 2; done
  assert_gone "the kept ${KEPT} survivor was not deleted" aws iam get-role --role-name "${KEPT}"
fi
STATE_KEPT="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - \
  | jq -r '.resources | to_entries[] | select(.key | startswith("KeptRole")) | .value.physicalId')"
[ "${STATE_KEPT}" = "${STACK}-${KEPT}" ] \
  || fail_with_log "${LOG_DIR}/deploy-fail.log" "state names ${STATE_KEPT} for KeptRole after the rollback, expected ${STACK}-${KEPT}"
assert_gone "the failed deploy's new policy ${POLICY} survived its rollback" \
  aws iam get-policy --policy-arn "$(policy_arn "${POLICY}")"
STATE_ROLE="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - \
  | jq -r '.resources | to_entries[] | select(.key | startswith("NamedRole")) | .value.physicalId')"
[ "${STATE_ROLE}" = "${STACK}-${ROLE}" ] \
  || fail_with_log "${LOG_DIR}/deploy-fail.log" "state names ${STATE_ROLE} for NamedRole after the rollback, expected ${STACK}-${ROLE}"
# Not vacuous: the role's replacement was made before the queue failed (checked
# after the assertions above, which are the ones a pre-fix run fails).
FAIL_PLAIN="$(sed $'s/\x1b\\[[0-9;]*m//g' "${LOG_DIR}/deploy-fail.log")"
grep -qE "Replacing NamedRole[A-Za-z0-9]* \(AWS::IAM::Role\) - its name drops the stack-name prefix" <<<"${FAIL_PLAIN}" \
  || fail_with_log "${LOG_DIR}/deploy-fail.log" "the failing deploy never replaced NamedRole before the queue failed (the arm proved nothing)"
echo "    the failed deploy kept ${STACK}-${ROLE} (RoleId ${ROLE_ID_1}), ${STACK}-${POLICY} and ${STACK}-${KEPT}"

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
# go-to-k/cdkd#7324: UpdateReplacePolicy: Retain keeps the old copy.
KEPT_ID_2="$(role_id "${KEPT}")" || fail_with_log "${LOG_DIR}/deploy.log" "${KEPT} does not exist after the rename"
[ "${KEPT_ID_2}" != "${KEPT_ID_1}" ] || { echo "FAIL: ${KEPT} carries the old RoleId" >&2; exit 1; }
KEPT_OLD="$(role_id "${STACK}-${KEPT}")" \
  || fail_with_log "${LOG_DIR}/deploy.log" "the old ${STACK}-${KEPT} was deleted despite UpdateReplacePolicy: Retain (go-to-k/cdkd#7324)"
[ "${KEPT_OLD}" = "${KEPT_ID_1}" ] || { echo "FAIL: ${STACK}-${KEPT} carries RoleId ${KEPT_OLD}, not ${KEPT_ID_1}" >&2; exit 1; }
echo "    ${ROLE}, ${KEPT} and ${POLICY} renamed, ${STACK}-${KEPT} kept (Retain), ${STACK}-${IDLE} and ${STACK}-${USER_NAME} kept"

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
assert_gone "role ${KEPT} still exists after destroy" aws iam get-role --role-name "${KEPT}"
# The kept old copy is no longer this stack's: destroy leaves it (the cleanup trap deletes it).
[ "$(role_id "${STACK}-${KEPT}")" = "${KEPT_ID_1}" ] \
  || { echo "FAIL: destroy removed the untracked kept copy ${STACK}-${KEPT}" >&2; exit 1; }
assert_gone "policy ${POLICY} still exists after destroy" aws iam get-policy --policy-arn "$(policy_arn "${POLICY}")"
assert_gone "user ${STACK}-${USER_NAME} still exists after destroy" aws iam get-user --user-name "${STACK}-${USER_NAME}"
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

echo "[verify] PASS — cdkd diff, --fail-on destructive, --json and the deploy's plan show the role and managed policy renames a dropped stack-name prefix makes, and the deploy makes them create-first, keeping the old copies through a failed deploy and under UpdateReplacePolicy: Retain"
