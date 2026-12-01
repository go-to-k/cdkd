#!/usr/bin/env bash
# verify.sh — cdkd IAM::Policy create onto a principal that already holds an
# inline policy of the same name (go-to-k/cdkd#7432).
#
# Put{Role,Group,User}Policy replaces a same-named inline policy. Before the
# fix, cdkd's IAM::Policy create sent it blindly, so another owner's policy on
# an imported role was overwritten, recorded as the stack's, and deleted by
# `cdkd destroy`, where CloudFormation refuses the create with "The policy
# <name> already exists on the role <role>.".
#
# Phase 1: create the "other owner's" role and its inline policy `Shared` out
#          of band; deploy the stack without the policy.
# Phase 2: deploy the template's `iam.Policy` named `Shared` on that role. The
#          deploy must FAIL with the refusal, and the other owner's policy
#          must survive the failed deploy (and its rollback) untouched.
# Phase 3: remove that policy and re-deploy: the create now succeeds (negative
#          control: the guard does not refuse an ordinary create).
# Phase 4: move the policy to another construct id: the new logical id is
#          created while the old record still writes the name, which is the
#          stack's own holder, so it succeeds, and the old id's delete keeps
#          the name (#4156).
# Phase 5: destroy; assert the stack's policy and state are gone.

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

STACK="CdkdIamPolicyForeignHolderExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
# We are in the fixture dir, three levels below repo root.
LOCAL_DIST="${PWD}/../../../dist/cli.js"

EXT_ROLE="cdkd-integ-iampol-foreign-${REGION}"
export CDKD_INTEG_EXT_ROLE="${EXT_ROLE}"
FOREIGN_SID="CdkdIntegForeignOwner"
TEMPLATE_SID="CdkdIntegTemplateStatement"
FOREIGN_DOC="{\"Version\":\"2012-10-17\",\"Statement\":[{\"Sid\":\"${FOREIGN_SID}\",\"Effect\":\"Allow\",\"Action\":\"s3:ListAllMyBuckets\",\"Resource\":\"*\"}]}"
TRUST_DOC='{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"lambda.amazonaws.com"},"Action":"sts:AssumeRole"}]}'

cleanup() {
  echo "==> Cleanup"
  set +eu
  [ -x "${LOCAL_DIST}" ] && CDKD_TEST_UPDATE=policy node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  aws iam delete-role-policy --role-name "${EXT_ROLE}" --policy-name Shared >/dev/null 2>&1 || true
  aws iam delete-role --role-name "${EXT_ROLE}" >/dev/null 2>&1 || true
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/rollback-journal.json" >/dev/null 2>&1 || true
  fi
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first" >&2; exit 1; }
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"; cleanup

# The role's inline `Shared` document, key-sorted, or the empty string when it
# holds none. Any other read failure fails the run.
ext_policy() {
  local out
  if out="$(aws iam get-role-policy --role-name "${EXT_ROLE}" --policy-name Shared --query PolicyDocument --output json 2>&1)"; then
    jq -S -c . <<<"${out}" || { echo "FAIL: unparsable get-role-policy answer: ${out}" >&2; return 1; }
    return 0
  fi
  if grep -q 'NoSuchEntity' <<<"${out}"; then
    return 0
  fi
  echo "FAIL: get-role-policy on ${EXT_ROLE} failed: ${out}" >&2
  return 1
}

echo "==> Phase 1: the other owner's role and policy, then the stack without the policy"
aws iam create-role --role-name "${EXT_ROLE}" --assume-role-policy-document "${TRUST_DOC}" >/dev/null
aws iam put-role-policy --role-name "${EXT_ROLE}" --policy-name Shared --policy-document "${FOREIGN_DOC}"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
P1="$(ext_policy)" || exit 1
grep -q "${FOREIGN_SID}" <<<"${P1}" || { echo "FAIL: the out-of-band policy is not on ${EXT_ROLE}: ${P1:-<none>}" >&2; exit 1; }
echo "    OK: ${EXT_ROLE} holds the other owner's Shared policy"

echo "==> Phase 2: deploy the template's iam.Policy named Shared on that role"
if OUT="$(CDKD_TEST_UPDATE=policy node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)"; then
  RC=0
else
  RC=$?
fi
printf '%s\n' "${OUT}" | tail -40
if [ "${RC}" -eq 0 ]; then
  echo "FAIL: the deploy succeeded over the existing inline policy (go-to-k/cdkd#7432: the create overwrote it)" >&2
  exit 1
fi
MARKER="The policy Shared already exists on the role ${EXT_ROLE}."
# Sentinel: a second phrase of the same refusal, so a reworded refusal fails
# loudly instead of reading as "some other failure".
SENTINEL="which this stack does not own"
if ! grep -qF "${MARKER}" <<<"${OUT}"; then
  if grep -qF "${SENTINEL}" <<<"${OUT}"; then
    echo "FAIL: the refusal's wording drifted (sentinel present, marker '${MARKER}' absent)" >&2
  else
    echo "FAIL: the deploy failed (rc=${RC}) but not with the existing-policy refusal" >&2
  fi
  exit 1
fi
echo "    OK: the deploy refused with '${MARKER}' (rc=${RC})"
P2="$(ext_policy)" || exit 1
if [ "${P1}" != "${P2}" ]; then
  echo "FAIL: the other owner's policy changed across the refused deploy" >&2
  echo "  before: ${P1}" >&2
  echo "  after:  ${P2:-<none>}" >&2
  exit 1
fi
echo "    OK: the other owner's policy survived the refused deploy untouched"

echo "==> Phase 3: remove the other owner's policy and re-deploy"
aws iam delete-role-policy --role-name "${EXT_ROLE}" --policy-name Shared
CDKD_TEST_UPDATE=policy node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
P3="$(ext_policy)" || exit 1
grep -q "${TEMPLATE_SID}" <<<"${P3}" || { echo "FAIL: the template's policy is not on ${EXT_ROLE} after phase 3: ${P3:-<none>}" >&2; exit 1; }
echo "    OK: the IAM::Policy create succeeded on a role holding no Shared policy"

echo "==> Phase 4: move the policy to another construct id (the stack's own holder)"
CDKD_TEST_UPDATE=policy,renamed node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
P4="$(ext_policy)" || exit 1
grep -q "${TEMPLATE_SID}" <<<"${P4}" || { echo "FAIL: the moved policy is not on ${EXT_ROLE} after phase 4 (#4156: the old id's delete removed it): ${P4:-<none>}" >&2; exit 1; }
POLICY_IDS="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::IAM::Policy") | .key] | join(" ")')"
case "${POLICY_IDS}" in
  SharedRenamed*) ;;
  *) echo "FAIL: state's IAM::Policy records after the move are '${POLICY_IDS}', want the SharedRenamed one only" >&2; exit 1 ;;
esac
[ "$(wc -w <<<"${POLICY_IDS}" | tr -d ' ')" = 1 ] || { echo "FAIL: more than one IAM::Policy record after the move: ${POLICY_IDS}" >&2; exit 1; }
echo "    OK: the moved policy's create wrote over its own holder, and the old id's delete kept the name"

echo "==> Phase 5: destroy"
CDKD_TEST_UPDATE=policy,renamed node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "the stack's Shared policy is still on ${EXT_ROLE} after destroy" aws iam get-role-policy --role-name "${EXT_ROLE}" --policy-name Shared
echo "    OK: the stack's policy is gone"
assert_gone "state ${STATE_KEY} remains after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state gone"
aws iam delete-role --role-name "${EXT_ROLE}"
assert_gone "role ${EXT_ROLE} still exists" aws iam get-role --role-name "${EXT_ROLE}"

trap - EXIT INT TERM
echo ""
echo "[verify] PASS — iam-policy-foreign-holder: an IAM::Policy create refuses a same-named inline policy another owner holds and leaves it intact"
