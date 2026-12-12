#!/usr/bin/env bash
# verify.sh — cdkd integ for go-to-k/cdkd#8080.
#
# A Classic ELB (`AWS::ElasticLoadBalancing::LoadBalancer`) is Cloud
# Control-routed. Its handler deletes a policy the template drops (or renames,
# or changes, which it re-creates) while the policy is still attached to a
# backend port, and Elastic Load Balancing refuses that with a 409 ("You
# cannot delete policy [pp] since it is enabled or referred by other enabled
# policy"); a dropped listener policy stayed attached. CloudFormation detaches
# first. cdkd now detaches through the ELB API before the update.
#
# Phases:
#   1. Deploy v1: `pp` (proxy protocol) on backend port 80, `st` (cookie
#      stickiness) on listener 80. Premise: the record is Cloud Control
#      provisioned and both are attached.
#   1b. Deploy `bad` (v1 plus a policy of a nonexistent type) fails after
#      cdkd detached pp; `cdkd rollback --revert-failed` restores v1: pp and
#      st attached again (the detach is undone by the replay).
#   2. Deploy `add` (an unattached `extra` added) exits 0; pp stays attached.
#      Cloud Control's handler re-creates every `Policies` entry, so before
#      the fix this unrelated change failed on pp with the same 409.
#   3. Deploy `attr` (pp's attribute true -> false, extra dropped) exits 0;
#      pp is re-created with the new value and still attached to port 80.
#   4. Deploy `attrst` (st's cookie expiration 60 -> 90) exits 0; st is
#      re-created with 90 and attached to listener 80 (before the fix the
#      handler's create refused it: "Policy Name [st] already exists").
#   5. Deploy `rename` (pp2, st2) exits 0; pp2 / st2 are attached, pp and st
#      are gone (a stickiness policy was left behind before the fix).
#   6. Deploy `none` (Policies removed) exits 0; nothing is attached to the
#      backend port or the listener, and no policy is left.
#   7. Destroy + gone-probe.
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

STACK="CdkdElbClassicPolicyDetachExample"
BAD_LOG=""
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
export AWS_CLI_AUTO_PROMPT=off AWS_PAGER=

# We are in the fixture dir, three levels below repo root.
LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup: destroying any leftover stack + state"
  set +eu
  rm -f "${BAD_LOG:-}"
  if [ -x "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" \
      --region "${REGION}" --force >/dev/null 2>&1
  fi
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/rollback-journal.json" >/dev/null 2>&1
  fi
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

LB=""
# The live attachments as
# "<backend port 80 names>|<listener 80 names>|<OtherPolicies>|<LB cookie stickiness policies>".
attachments() {
  aws elb describe-load-balancers --region "${REGION}" --load-balancer-names "${LB}" --output json |
    jq -r '.LoadBalancerDescriptions[0] |
      ([.BackendServerDescriptions[] | select(.InstancePort == 80) | .PolicyNames[]] | sort | join(",")) + "|" +
      ([.ListenerDescriptions[] | select(.Listener.LoadBalancerPort == 80) | .PolicyNames[]] | sort | join(",")) + "|" +
      (.Policies.OtherPolicies | sort | join(",")) + "|" +
      ([.Policies.LBCookieStickinessPolicies[] | "\(.PolicyName)=\(.CookieExpirationPeriod)"] | sort | join(","))'
}
expect_attachments() { # usage: expect_attachments "<backend>|<listener>|<other>|<stickiness>" <phase label>
  local got
  got="$(attachments)"
  if [ "${got}" != "$1" ]; then
    echo "FAIL: $2: live attachments (backend 80|listener 80|other policies|stickiness) are '${got}', want '$1'" >&2
    exit 1
  fi
  echo "    ok: $2: ${got}"
}
deploy_phase() { # usage: deploy_phase <phase>; a refused update fails the run here
  echo "==> Deploy CDKD_TEST_PHASE=$1"
  if ! CDKD_TEST_PHASE="$1" node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" --yes; then
    echo "FAIL: CDKD_TEST_PHASE=$1: cdkd deploy failed (go-to-k/cdkd#8080: a policy deleted while attached)" >&2
    exit 1
  fi
}

echo "==> Phase 1: deploy v1"
deploy_phase v1
STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
if [ "$(jq -r '.resources.Lb.provisionedBy // empty' <<<"${STATE_JSON}")" != "cc-api" ]; then
  echo "FAIL: premise: Lb is not Cloud Control provisioned" >&2
  exit 1
fi
LB="$(jq -r '.resources.Lb.physicalId' <<<"${STATE_JSON}")"
expect_attachments "pp|st|pp|st=60" "Phase 1"

echo "==> Phase 1b: a failing update after the detach, then rollback --revert-failed"
BAD_LOG="$(mktemp)"
if CDKD_TEST_PHASE=bad node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --yes >"${BAD_LOG}" 2>&1; then
  sed 's/^/    | /' "${BAD_LOG}"
  echo "FAIL: Phase 1b: deploy of CDKD_TEST_PHASE=bad succeeded; it must fail on NoSuchPolicyType" >&2
  exit 1
fi
sed 's/^/    | /' "${BAD_LOG}"
for needle in "detaching Classic ELB policy pp from backend port 80" "NoSuchPolicyType"; do
  if ! grep -qF "${needle}" "${BAD_LOG}"; then
    echo "FAIL: Phase 1b: the failed deploy's output lacks '${needle}'" >&2
    exit 1
  fi
done
rm -f "${BAD_LOG}"
# Measured: the handler deleted the detached pp and detached st before it
# refused the nonexistent type.
expect_attachments "|||st=60" "Phase 1b (after the failed update)"
node "${LOCAL_DIST}" rollback "${STACK}" --revert-failed --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
expect_attachments "pp|st|pp|st=60" "Phase 1b"

echo "==> Phase 2: an unattached policy added"
deploy_phase add
expect_attachments "pp|st|extra,pp|st=60" "Phase 2"

echo "==> Phase 3: pp's attribute changed (re-created by the handler)"
deploy_phase attr
expect_attachments "pp|st|pp|st=60" "Phase 3"
GOT="$(aws elb describe-load-balancer-policies --region "${REGION}" --load-balancer-name "${LB}" --policy-names pp \
  --query 'PolicyDescriptions[0].PolicyAttributeDescriptions[?AttributeName==`ProxyProtocol`].AttributeValue | [0]' --output text)"
if [ "${GOT}" != "false" ]; then
  echo "FAIL: Phase 3: pp's ProxyProtocol is '${GOT}', want 'false'" >&2
  exit 1
fi

echo "==> Phase 4: st's cookie expiration changed"
deploy_phase attrst
expect_attachments "pp|st|pp|st=90" "Phase 4"

echo "==> Phase 5: both policies renamed"
deploy_phase rename
expect_attachments "pp2|st2|pp2|st2=90" "Phase 5"

echo "==> Phase 6: Policies removed"
deploy_phase none
expect_attachments "|||" "Phase 6"

echo "==> Phase 7: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "load balancer ${LB} leaked" aws elb describe-load-balancers --region "${REGION}" --load-balancer-names "${LB}"
assert_gone "state ${STATE_KEY} leaked" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

trap - EXIT INT TERM
echo "PASS: elb-classic-policy-detach"
