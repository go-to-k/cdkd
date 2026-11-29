#!/usr/bin/env bash
# verify.sh — cdkd Batch job definition `Ref` integ (issue #7285).
#
# `Ref` of an AWS::Batch::JobDefinition is its revision ARN
# (`arn:...:job-definition/<name>:<revision>`). cdkd resolved it to the bare
# name, the job definition's Cloud Control identifier, so an IAM statement on
# `jobDefinitionArn` failed the deploy (MalformedPolicyDocumentException) and
# `jobDefinitionName`'s split of the ARN ran out of bounds.
#
# Phases:
#   1. Deploy; assert the policy Resource, the ARN parameter and the output are
#      the live ACTIVE revision's ARN, and the name parameter is the name.
#   1b. Deploy a consumer that imports the exported Ref, rewrite the producer's
#      recorded outputs to the name (what a cdkd before #7285 published), and
#      re-deploy the producer unchanged: the export guard must let the
#      name -> ARN respelling through and republish the ARN. Destroy the consumer.
#   1c. Deploy CDKD_TEST_UPDATE=true with CDKD_TEST_FAIL=true: the job
#      definition and its readers update, a queue AWS rejects fails the deploy,
#      and the automatic rollback reverts them (issue #7292). The revert
#      registers yet another revision; the policy, the ARN parameter, the
#      state record and the output must all name it, not the INACTIVE one.
#   2. Re-deploy with CDKD_TEST_UPDATE=true (a new container command): a new
#      revision registered in place (same name in state), and the policy, the
#      parameter and the output all moved to it.
#   3. Destroy; assert no ACTIVE revision, parameter, role or state remains.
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

STACK="CdkdBatchJobDefinitionRefExample"
CONSUMER="CdkdBatchJobDefinitionRefConsumerExample"
REGION="${AWS_REGION:-us-east-1}"
CONSUMER_STATE_KEY="cdkd/${CONSUMER}/${REGION}/state.json"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
JD_NAME="${STACK}-jd"
ARN_PARAM="/${STACK}/jd-arn"
NAME_PARAM="/${STACK}/jd-name"
IMPORTED_PARAM="/${CONSUMER}/imported-jd-arn"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

param() {
  aws ssm get-parameter --name "$1" --region "${REGION}" --query 'Parameter.Value' --output text
}

# The ARN of the newest ACTIVE revision; exits non-zero on a failed read.
active_arn() {
  aws batch describe-job-definitions --job-definition-name "${JD_NAME}" --status ACTIVE \
    --region "${REGION}" --query 'reverse(sort_by(jobDefinitions, &revision))[0].jobDefinitionArn' \
    --output text
}

# A value from the stack's state record: `outputs.<key>`, `resources.<id>.physicalId`
# or `resources.<id>.attributes.<name>` (`out:<key>`, `res:<id>`, `attr:<id>:<name>`).
state_value() {
  local json
  json="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")" || return 1
  node -e 'const s=JSON.parse(process.argv[1]); const [kind, key, name] = process.argv[2].split(":");
    const v = kind === "out" ? s.outputs?.[key]
      : kind === "attr" ? s.resources?.[key]?.attributes?.[name] : s.resources?.[key]?.physicalId;
    if (typeof v !== "string") { console.error("state_value: missing " + process.argv[2]); process.exit(1); }
    console.log(v);' "${json}" "$1"
}

policy_resource() {
  local role policy
  role="$(state_value out:SubmitterRoleName)" || return 1
  policy="$(aws iam list-role-policies --role-name "${role}" --query 'PolicyNames[0]' --output text)" || return 1
  aws iam get-role-policy --role-name "${role}" --policy-name "${policy}" \
    --query 'PolicyDocument.Statement[0].Resource' --output text
}

expect_eq() { # usage: expect_eq <what> <expected> <actual>
  if [ "$2" != "$3" ]; then
    echo "FAIL: $1: expected '$2', got '$3'" >&2
    exit 1
  fi
  echo "    $1 = $3"
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${CONSUMER}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  aws ssm delete-parameter --name "${IMPORTED_PARAM}" --region "${REGION}" >/dev/null 2>&1
  for arn in $(aws batch describe-job-definitions --job-definition-name "${JD_NAME}" --status ACTIVE \
    --region "${REGION}" --query 'jobDefinitions[].jobDefinitionArn' --output text 2>/dev/null); do
    aws batch deregister-job-definition --job-definition "${arn}" --region "${REGION}" >/dev/null 2>&1
  done
  aws ssm delete-parameter --name "${ARN_PARAM}" --region "${REGION}" >/dev/null 2>&1
  aws ssm delete-parameter --name "${NAME_PARAM}" --region "${REGION}" >/dev/null 2>&1
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/${CONSUMER_STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${CONSUMER}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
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

# --- Phase 1: deploy ----------------------------------------------------
echo "==> Phase 1: deploy"
env -u CDKD_TEST_UPDATE -u CDKD_TEST_FAIL node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

ARN1="$(active_arn)"
case "${ARN1}" in
  arn:aws:batch:"${REGION}":*:job-definition/"${JD_NAME}":[0-9]*) ;;
  *) echo "FAIL: no ACTIVE revision ARN for ${JD_NAME} after Phase 1 (got '${ARN1}')" >&2; exit 1 ;;
esac
expect_eq "policy Resource" "${ARN1}" "$(policy_resource)"
expect_eq "ARN parameter" "${ARN1}" "$(param "${ARN_PARAM}")"
expect_eq "name parameter" "${JD_NAME}" "$(param "${NAME_PARAM}")"
expect_eq "JobDefinitionArn output" "${ARN1}" "$(state_value out:JobDefinitionArn)"
ID1="$(state_value res:Jd91EBA710)"

# --- Phase 1b: a pre-#7285 published name, imported by another stack ------
echo "==> Phase 1b: deploy a consumer importing the Ref, then republish over a pre-#7285 record"
node "${LOCAL_DIST}" deploy "${CONSUMER}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
expect_eq "imported parameter" "${ARN1}" "$(param "${IMPORTED_PARAM}")"
# Rewrite every recorded output holding the ARN to the name, as a cdkd whose
# Ref served the physical id published it (the output key and its export alias).
STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")"
PATCHED="$(node -e 'const s=JSON.parse(process.argv[1]); let n=0;
  for (const [k, v] of Object.entries(s.outputs ?? {})) if (v === process.argv[2]) { s.outputs[k] = process.argv[3]; n++; }
  if (n < 2) { console.error("expected the output and its export alias to hold the ARN, rewrote " + n); process.exit(1); }
  console.log(JSON.stringify(s));' "${STATE_JSON}" "${ARN1}" "${JD_NAME}")"
printf '%s' "${PATCHED}" | aws s3 cp - "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}" >/dev/null
echo "    recorded outputs rewritten to ${JD_NAME}"
# The export is in use by ${CONSUMER}, outside this run: without the
# respelling rule the guard refuses this unchanged deploy.
env -u CDKD_TEST_UPDATE -u CDKD_TEST_FAIL node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
expect_eq "republished JobDefinitionArn output" "${ARN1}" "$(state_value out:JobDefinitionArn)"
node "${LOCAL_DIST}" destroy "${CONSUMER}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "${IMPORTED_PARAM} still exists after the consumer's destroy" aws ssm get-parameter --name "${IMPORTED_PARAM}" --region "${REGION}"

# --- Phase 1c: the update rolled back; every reader follows the revert ---
echo "==> Phase 1c: the update with a failing queue (automatic rollback, issue #7292)"
P1C_LOG="$(mktemp -t cdkd-batch-jd-rollback.XXXXXX)"
set +e
CDKD_TEST_UPDATE=true CDKD_TEST_FAIL=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${P1C_LOG}" 2>&1
P1C_RC=$?
set -e
cat "${P1C_LOG}"
P1C_PLAIN="$(sed 's/\x1b\[[0-9;]*m//g' "${P1C_LOG}")"
rm -f "${P1C_LOG}"
if [ "${P1C_RC}" -eq 0 ]; then
  echo "FAIL: Phase 1c deploy succeeded, but the failing queue should have failed it" >&2; exit 1
fi
# Sentinels: the job definition and both ARN readers updated before the queue
# failed, and the rollback reverted them, or this phase tests nothing.
for id in 'Jd91EBA710 \(AWS::Batch::JobDefinition\)' 'ArnParam[0-9A-F]+ \(AWS::SSM::Parameter\)' \
  'SubmitterDefaultPolicy[0-9A-F]+ \(AWS::IAM::Policy\)'; do
  if ! grep -qE "${id}.*updated" <<<"${P1C_PLAIN}"; then
    echo "FAIL: Phase 1c never updated ${id} before failing; the rollback arm was not exercised" >&2; exit 1
  fi
  if ! grep -qE "Rollback: ${id%% *} .*restored successfully" <<<"${P1C_PLAIN}"; then
    echo "FAIL: the rollback did not restore ${id%% *}" >&2; exit 1
  fi
done
if grep -qF "Rollback failed for" <<<"${P1C_PLAIN}"; then
  echo "FAIL: a rollback operation failed" >&2; exit 1
fi
if grep -qF "still reference the revision it replaced" <<<"${P1C_PLAIN}"; then
  echo "FAIL: the rollback left a reader on the replaced revision" >&2; exit 1
fi
REV1="${ARN1##*:}"
ARN_RB="$(active_arn)"
# The update registered REV1+1 and the revert REV1+2 (Cloud Control
# deregisters the revision it updates).
expect_eq "rolled-back revision" "${ARN1%:*}:$((REV1 + 2))" "${ARN_RB}"
STATUS1="$(aws batch describe-job-definitions --job-definitions "${ARN1}" --region "${REGION}" \
  --query 'jobDefinitions[0].status' --output text)"
expect_eq "pre-deploy revision's status (the premise)" "INACTIVE" "${STATUS1}"
CMD_RB="$(aws batch describe-job-definitions --job-definitions "${ARN_RB}" --region "${REGION}" \
  --query 'jobDefinitions[0].containerProperties.command[1]' --output text)"
expect_eq "rolled-back revision's command" "v1" "${CMD_RB}"
expect_eq "policy Resource" "${ARN_RB}" "$(policy_resource)"
expect_eq "ARN parameter" "${ARN_RB}" "$(param "${ARN_PARAM}")"
expect_eq "name parameter" "${JD_NAME}" "$(param "${NAME_PARAM}")"
expect_eq "state JobDefinitionArn" "${ARN_RB}" "$(state_value attr:Jd91EBA710:JobDefinitionArn)"
expect_eq "JobDefinitionArn output" "${ARN_RB}" "$(state_value out:JobDefinitionArn)"
expect_eq "job definition physical id" "${ID1}" "$(state_value res:Jd91EBA710)"

# --- Phase 2: a new revision; every reader follows it --------------------
echo "==> Phase 2: re-deploy with a new container command (a new revision)"
env -u CDKD_TEST_FAIL CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

ARN2="$(active_arn)"
REV_RB="${ARN_RB##*:}"
expect_eq "new revision" "${ARN_RB%:*}:$((REV_RB + 1))" "${ARN2}"
expect_eq "job definition physical id (updated in place)" "${ID1}" "$(state_value res:Jd91EBA710)"
expect_eq "policy Resource" "${ARN2}" "$(policy_resource)"
expect_eq "ARN parameter" "${ARN2}" "$(param "${ARN_PARAM}")"
expect_eq "JobDefinitionArn output" "${ARN2}" "$(state_value out:JobDefinitionArn)"
CMD="$(aws batch describe-job-definitions --job-definitions "${ARN2}" --region "${REGION}" \
  --query 'jobDefinitions[0].containerProperties.command[1]' --output text)"
expect_eq "new revision's command" "v2" "${CMD}"
ROLE="$(state_value out:SubmitterRoleName)"

# --- Phase 3: destroy ---------------------------------------------------
echo "==> Phase 3: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

LEFT="$(aws batch describe-job-definitions --job-definition-name "${JD_NAME}" --status ACTIVE \
  --region "${REGION}" --query 'jobDefinitions[].jobDefinitionArn' --output text)"
if [ -n "${LEFT}" ] && [ "${LEFT}" != "None" ]; then
  echo "FAIL: ACTIVE job definition revisions remain after destroy: ${LEFT}" >&2; exit 1
fi
echo "    no ACTIVE revision of ${JD_NAME}"
assert_gone "${ARN_PARAM} still exists after destroy" aws ssm get-parameter --name "${ARN_PARAM}" --region "${REGION}"
assert_gone "${NAME_PARAM} still exists after destroy" aws ssm get-parameter --name "${NAME_PARAM}" --region "${REGION}"
assert_gone "role ${ROLE} still exists after destroy" aws iam get-role --role-name "${ROLE}"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    parameters, role and cdkd state removed"

echo "[verify] PASS — Batch job definition Ref is the revision ARN and its readers follow an update and its rollback, all phases passed"
