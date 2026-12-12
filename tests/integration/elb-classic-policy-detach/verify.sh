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
#   5b. Deploy `listen` (a listener on port 81 added, a `Listeners`-only
#      change) exits 0; pp2 / st2 stay attached (go-to-k/cdkd#8138: the
#      handler deleted the attached pp2 on a `Listeners`-only patch, 409).
#   5c. Deploy `ckadd` (an `LBCookieStickinessPolicy` `ck` added) exits 0;
#      st2 stays attached and ck exists (go-to-k/cdkd#8138: the read model
#      lists st2 under that key, and the handler deleted it, 409).
#   5d. Deploy `tcpcheck` (a `HealthCheck` set, no policy key changed) exits
#      0; pp2 / st2 stay attached (go-to-k/cdkd#8138: a patch without
#      `Policies` had the handler delete the attached pp2, 409).
#   6. Deploy `none` (Policies removed) exits 0; nothing is attached to the
#      backend port or the listener, and no policy is left.
#   8-15 (go-to-k/cdkd#8138): `LbHttps`, an HTTPS listener 443 listing the SSL
#      negotiation policy `ssl` and an HTTP listener 80 listing the
#      stickiness policy `stl`, both only through `Listeners[].PolicyNames`,
#      behind a self-signed IAM server certificate this run uploads. Elastic
#      Load Balancing creates a default SSL policy (`ELBSecurityPolicy-*`,
#      written DEFAULT below) with the listener; Cloud Control's handler used
#      to delete it while attached (409), so every phase from 8b on failed.
#   8. h1: ssl (TLS 1.2), stl 60.
#   8b. hbad (ssl TLS 1.1, stl 90, a nonexistent policy type) fails;
#      `rollback --revert-failed` restores ssl (TLS 1.2) and stl 60 attached.
#   8c. (go-to-k/cdkd#8144) listener 80's stl detached out of band; `cdkd
#      drift --revert` exits 0 (the handler re-creates the listeners, which
#      the read model then lists in another order: "not applied by AWS" at
#      Listeners, exit 2, before the fix) and a later `cdkd drift` is clean.
#   8d. (go-to-k/cdkd#8146) ssl detached and deleted out of band; `cdkd drift
#      --revert` re-creates it by its reference alone (the read model's
#      spelling was refused, 400, before the fix): 443 holds ssl on TLS 1.2,
#      and a later `cdkd drift` is clean.
#   9. hssl: ssl's reference policy TLS 1.2 -> 1.1, still attached to 443.
#   10. hst: stl 60 -> 90, re-attached to 80 after the update.
#   11. hrename: ssl2 / stl2 listed and attached; ssl / stl gone.
#   12. hunlist: the listeners list nothing; 443 holds DEFAULT (as under
#      CloudFormation); ssl2 / stl2 stay declared.
#   13. hnolistener: listener 443 removed, ssl2 back to TLS 1.2, 80 lists stl2.
#   14. hnone: Policies removed; nothing attached, DEFAULT kept.
#   15. Destroy + gone-probe (both load balancers, this run's certificate).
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
# Per run: the cleanup removes only this run's certificate, never a peer run's.
RUN_ID="$(date +%s)-$$"
CERT_PREFIX="cdkd-integ-elbpd-${RUN_ID}-"
CERT_DIR=""
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
export AWS_CLI_AUTO_PROMPT=off AWS_PAGER=

# We are in the fixture dir, three levels below repo root.
LOCAL_DIST="${PWD}/../../../dist/cli.js"

delete_run_certs() { # usage: delete_run_certs <name prefix> -- every IAM server certificate under it
  local prefix="$1" name
  case "${prefix}" in cdkd-integ-elbpd-?*) ;; *) echo "WARN: teardown sweep refused for prefix '${prefix}'" >&2; return 0 ;; esac
  aws iam list-server-certificates \
    --query "ServerCertificateMetadataList[?starts_with(ServerCertificateName, '${prefix}')].ServerCertificateName" \
    --output text 2>/dev/null | tr '\t' '\n' | awk 'NF' | while read -r name; do
      # A just-deleted load balancer keeps the certificate "in use" for a little while.
      for _ in 1 2 3 4 5 6 7 8 9 10 11 12; do
        aws iam delete-server-certificate --server-certificate-name "${name}" >/dev/null 2>&1 && break
        sleep 10
      done
    done
}

cleanup() {
  echo "==> Cleanup: destroying any leftover stack + state"
  set +eu
  rm -f "${BAD_LOG:-}"
  rm -f "${REVERT_LOG:-}"
  [ -n "${CERT_DIR}" ] && rm -rf "${CERT_DIR}"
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
  delete_run_certs "${CERT_PREFIX}"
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

command -v openssl >/dev/null || { echo "FAIL: openssl is required (the self-signed certificate)" >&2; exit 1; }

# A crashed run left its certificate behind; sweep those started over 2 hours
# ago (their names carry the start time), never a live peer run's.
sweep_stale_certs() {
  set +eu
  local cutoff=$(( $(date +%s) - 7200 )) name started
  aws iam list-server-certificates \
    --query "ServerCertificateMetadataList[?starts_with(ServerCertificateName, 'cdkd-integ-elbpd-')].ServerCertificateName" \
    --output text 2>/dev/null | tr '\t' '\n' | awk 'NF' | while read -r name; do
      started="${name#cdkd-integ-elbpd-}"; started="${started%%-*}"
      case "${started}" in ''|*[!0-9]*) continue ;; esac
      [ "${started}" -lt "${cutoff}" ] && aws iam delete-server-certificate --server-certificate-name "${name}" >/dev/null 2>&1
    done
  set -eu
}

echo "==> Pre-run cleanup"
sweep_stale_certs
cleanup

# Uploaded first, so IAM has propagated it by Phase 8.
echo "==> Uploading this run's self-signed IAM server certificate"
CERT_DIR="$(mktemp -d)"
CERT_NAME="${CERT_PREFIX}https"
DOMAIN="elbpd-${RUN_ID}.cdkd-integ.example.com"
openssl req -x509 -newkey rsa:2048 -nodes -keyout "${CERT_DIR}/key.pem" -out "${CERT_DIR}/cert.pem" -days 2 \
  -subj "/CN=${DOMAIN}" -addext "subjectAltName=DNS:${DOMAIN}" >/dev/null 2>&1
CERT_ARN="$(aws iam upload-server-certificate --server-certificate-name "${CERT_NAME}" \
  --certificate-body "file://${CERT_DIR}/cert.pem" --private-key "file://${CERT_DIR}/key.pem" \
  --query ServerCertificateMetadata.Arn --output text)"
case "${CERT_ARN}" in arn:aws*:iam::*:server-certificate/*) ;; *) echo "FAIL: premise: certificate upload returned '${CERT_ARN}'" >&2; exit 1 ;; esac
rm -rf "${CERT_DIR}"
CERT_DIR=""
export CDKD_TEST_CERT_ARN="${CERT_ARN}"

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
    echo "FAIL: CDKD_TEST_PHASE=$1: cdkd deploy failed (go-to-k/cdkd#8080 / #8138: a policy deleted while attached, or a stickiness policy re-created)" >&2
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

echo "==> Phase 5b: a listener added (a Listeners-only change)"
deploy_phase listen
expect_attachments "pp2|st2|pp2|st2=90" "Phase 5b"
LISTENERS="$(aws elb describe-load-balancers --region "${REGION}" --load-balancer-names "${LB}" --output json |
  jq -r '[.LoadBalancerDescriptions[0].ListenerDescriptions[].Listener.LoadBalancerPort] | sort | map(tostring) | join(",")')"
if [ "${LISTENERS}" != "80,81" ]; then
  echo "FAIL: Phase 5b premise: the listeners are '${LISTENERS}', want '80,81'" >&2
  exit 1
fi

echo "==> Phase 5c: a cookie-stickiness property added"
deploy_phase ckadd
expect_attachments "pp2|st2|pp2|ck=30,st2=90" "Phase 5c"

echo "==> Phase 5d: a HealthCheck change alone"
deploy_phase tcpcheck
expect_attachments "pp2|st2|pp2|ck=30,st2=90" "Phase 5d"

echo "==> Phase 6: Policies removed"
deploy_phase none
expect_attachments "|||" "Phase 6"

# --- go-to-k/cdkd#8138: LbHttps --------------------------------------------
HLB=""
# The default SSL policy's name, recorded at Phase 8: a later phase that
# deleted it and got another created shows the raw name, never DEFAULT.
DEFAULT_NAME=""
# LbHttps' live state as
# "<listener 80 names>|<listener 443 names>|<OtherPolicies>|<LB cookie stickiness policies>",
# the recorded default SSL policy written DEFAULT.
https_state() {
  aws elb describe-load-balancers --region "${REGION}" --load-balancer-names "${HLB}" --output json |
    jq -r --arg dn "${DEFAULT_NAME}" 'def d: if . == $dn then "DEFAULT" else . end;
      .LoadBalancerDescriptions[0] |
      ([.ListenerDescriptions[] | select(.Listener.LoadBalancerPort == 80) | .PolicyNames[] | d] | sort | join(",")) + "|" +
      ([.ListenerDescriptions[] | select(.Listener.LoadBalancerPort == 443) | .PolicyNames[] | d] | sort | join(",")) + "|" +
      ([.Policies.OtherPolicies[] | d] | sort | join(",")) + "|" +
      ([.Policies.LBCookieStickinessPolicies[] | "\(.PolicyName)=\(.CookieExpirationPeriod)"] | sort | join(","))'
}
expect_https() { # usage: expect_https "<80>|<443>|<other>|<stickiness>" <phase label>
  local got
  got="$(https_state)"
  if [ "${got}" != "$1" ]; then
    echo "FAIL: $2: LbHttps (listener 80|listener 443|other policies|stickiness) is '${got}', want '$1' (go-to-k/cdkd#8138)" >&2
    exit 1
  fi
  echo "    ok: $2: ${got}"
}
expect_reference() { # usage: expect_reference <policy> <Reference-Security-Policy> <phase label>
  local got query='PolicyDescriptions[0].PolicyAttributeDescriptions[?AttributeName==`Reference-Security-Policy`].AttributeValue | [0]'
  got="$(aws elb describe-load-balancer-policies --region "${REGION}" --load-balancer-name "${HLB}" --policy-names "$1" --query "${query}" --output text)" || return 1
  if [ "${got}" != "$2" ]; then
    echo "FAIL: $3: $1's Reference-Security-Policy is '${got}', want '$2'" >&2
    exit 1
  fi
}
TLS12="ELBSecurityPolicy-TLS-1-2-2017-01"
TLS11="ELBSecurityPolicy-TLS-1-1-2017-01"

echo "==> Phase 8: LbHttps with listener-listed ssl and stl"
deploy_phase h1
HLB="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '.resources.LbHttps.physicalId // empty')"
if [ -z "${HLB}" ] || [ "$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '.resources.LbHttps.provisionedBy // empty')" != "cc-api" ]; then
  echo "FAIL: premise: LbHttps is not a Cloud Control provisioned record" >&2
  exit 1
fi
# Premise: Elastic Load Balancing created the default SSL policy beside ssl.
DEFAULT_NAME="$(aws elb describe-load-balancers --region "${REGION}" --load-balancer-names "${HLB}" --output json |
  jq -r '[.LoadBalancerDescriptions[0].Policies.OtherPolicies[] | select(test("^ELBSecurityPolicy-"))] | if length == 1 then .[0] else "" end')"
if [ -z "${DEFAULT_NAME}" ]; then
  echo "FAIL: Phase 8 premise: LbHttps holds no single default SSL policy (ELBSecurityPolicy-*)" >&2
  exit 1
fi
expect_https "stl|ssl|DEFAULT,ssl|stl=60" "Phase 8"
expect_reference ssl "${TLS12}" "Phase 8"

echo "==> Phase 8b: a failing update, then rollback --revert-failed"
BAD_LOG="$(mktemp)"
if CDKD_TEST_PHASE=hbad node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --yes >"${BAD_LOG}" 2>&1; then
  sed 's/^/    | /' "${BAD_LOG}"
  echo "FAIL: Phase 8b: deploy of CDKD_TEST_PHASE=hbad succeeded; it must fail on NoSuchPolicyType" >&2
  exit 1
fi
sed 's/^/    | /' "${BAD_LOG}"
for needle in "NoSuchPolicyType" "keeping Classic ELB policy ELBSecurityPolicy-"; do
  if ! grep -qF "${needle}" "${BAD_LOG}"; then
    echo "FAIL: Phase 8b: the failed deploy's output lacks '${needle}'" >&2
    exit 1
  fi
done
rm -f "${BAD_LOG}"
if ! node "${LOCAL_DIST}" rollback "${STACK}" --revert-failed --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes; then
  echo "FAIL: Phase 8b: rollback --revert-failed failed (go-to-k/cdkd#8138: the default SSL policy deleted while attached)" >&2
  exit 1
fi
expect_https "stl|ssl|DEFAULT,ssl|stl=60" "Phase 8b"
expect_reference ssl "${TLS12}" "Phase 8b"

# drift_clean <phase label>: `cdkd drift` reports nothing on the stack.
drift_clean() {
  if ! node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}"; then
    echo "FAIL: $1: cdkd drift reports drift after the revert (go-to-k/cdkd#8144: Listeners differing by order only)" >&2
    exit 1
  fi
}
REVERT_LOG=""
# revert_phase <phase label> [needle]: `cdkd drift --revert` exits 0 (its log holds the needle).
revert_phase() {
  REVERT_LOG="$(mktemp)"
  if ! node "${LOCAL_DIST}" drift "${STACK}" --revert --yes --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" >"${REVERT_LOG}" 2>&1; then
    sed 's/^/    | /' "${REVERT_LOG}"
    echo "FAIL: $1: cdkd drift --revert failed (go-to-k/cdkd#8144: 'not applied by AWS' at Listeners; #8146: the SSL policy re-create refused, 400)" >&2
    exit 1
  fi
  sed 's/^/    | /' "${REVERT_LOG}"
  if [ -n "${2:-}" ] && ! grep -qF "$2" "${REVERT_LOG}"; then
    echo "FAIL: $1: the revert's output lacks '$2'" >&2
    exit 1
  fi
  rm -f "${REVERT_LOG}"
  REVERT_LOG=""
}

echo "==> Phase 8c: drift --revert of listener 80 emptied out of band (go-to-k/cdkd#8144)"
aws elb set-load-balancer-policies-of-listener --region "${REGION}" --load-balancer-name "${HLB}" \
  --load-balancer-port 80 --policy-names '[]'
expect_https "|ssl|DEFAULT,ssl|stl=60" "Phase 8c premise (listener 80 emptied)"
# The handler re-creates every listener on a Listeners change, and the read
# model then lists them in another order (measured): the revert's re-read and
# the next drift must compare them as a set.
revert_phase "Phase 8c"
expect_https "stl|ssl|DEFAULT,ssl|stl=60" "Phase 8c"
drift_clean "Phase 8c"

echo "==> Phase 8d: drift --revert of the SSL policy deleted out of band (go-to-k/cdkd#8146)"
aws elb set-load-balancer-policies-of-listener --region "${REGION}" --load-balancer-name "${HLB}" \
  --load-balancer-port 443 --policy-names '[]'
aws elb delete-load-balancer-policy --region "${REGION}" --load-balancer-name "${HLB}" --policy-name ssl
expect_https "stl|DEFAULT|DEFAULT|stl=60" "Phase 8d premise (ssl deleted, 443 on the default)"
revert_phase "Phase 8d" "sending Classic ELB SSL policy ssl as its Reference-Security-Policy alone"
expect_https "stl|ssl|DEFAULT,ssl|stl=60" "Phase 8d"
expect_reference ssl "${TLS12}" "Phase 8d"
drift_clean "Phase 8d"

echo "==> Phase 9: ssl's reference policy changed"
deploy_phase hssl
expect_https "stl|ssl|DEFAULT,ssl|stl=60" "Phase 9"
expect_reference ssl "${TLS11}" "Phase 9"

echo "==> Phase 10: stl's cookie expiration changed"
deploy_phase hst
expect_https "stl|ssl|DEFAULT,ssl|stl=90" "Phase 10"

echo "==> Phase 11: both renamed"
deploy_phase hrename
expect_https "stl2|ssl2|DEFAULT,ssl2|stl2=90" "Phase 11"
expect_reference ssl2 "${TLS11}" "Phase 11"

echo "==> Phase 12: the listeners list nothing"
deploy_phase hunlist
expect_https "|DEFAULT|DEFAULT,ssl2|stl2=90" "Phase 12"

echo "==> Phase 13: listener 443 removed"
deploy_phase hnolistener
expect_https "stl2||DEFAULT,ssl2|stl2=90" "Phase 13"
expect_reference ssl2 "${TLS12}" "Phase 13"

echo "==> Phase 14: Policies removed"
deploy_phase hnone
expect_https "||DEFAULT|" "Phase 14"

echo "==> Phase 15: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "load balancer ${LB} leaked" aws elb describe-load-balancers --region "${REGION}" --load-balancer-names "${LB}"
assert_gone "load balancer ${HLB} leaked" aws elb describe-load-balancers --region "${REGION}" --load-balancer-names "${HLB}"
delete_run_certs "${CERT_PREFIX}"
assert_gone "server certificate ${CERT_NAME} leaked" aws iam get-server-certificate --server-certificate-name "${CERT_NAME}"
assert_gone "state ${STATE_KEY} leaked" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

trap - EXIT INT TERM
echo "PASS: elb-classic-policy-detach"
