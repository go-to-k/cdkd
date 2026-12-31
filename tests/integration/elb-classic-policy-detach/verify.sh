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

STACK="CdkdElbClassicPolicyDetachExample"
BAD_LOG=""
RUN_ID="$(date +%s)-$$"
CERT_PREFIX="cdkd-integ-elbpd-${RUN_ID}-"
CERT_DIR=""
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
export AWS_CLI_AUTO_PROMPT=off AWS_PAGER=

LOCAL_DIST="${PWD}/../../../dist/cli.js"

delete_run_certs() { # usage: delete_run_certs <name prefix> -- every IAM server certificate under it
  local prefix="$1" name
  case "${prefix}" in cdkd-integ-elbpd-?*) ;; *) echo "WARN: teardown sweep refused for prefix '${prefix}'" >&2; return 0 ;; esac
  aws iam list-server-certificates \
    --query "ServerCertificateMetadataList[?starts_with(ServerCertificateName, '${prefix}')].ServerCertificateName" \
    --output text 2>/dev/null | tr '\t' '\n' | awk 'NF' | while read -r name; do
      # A just-deleted load balancer keeps the certificate "in use" for a while.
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

# Sweep only certificates started over 2 hours ago (names carry the time), never a live peer
# run's.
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

# Uploaded early so IAM has propagated it by Phase 8.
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

expect_settled() { # usage: expect_settled <logical id> <phase label>
  local body marks
  body="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)" || return 1
  marks="$(jq -r --arg id "$1" '.resources[$id].unsettledProperties // [] | join(",")' <<<"${body}")" || return 1
  if [ -n "${marks}" ]; then
    echo "FAIL: $2: state keeps $1 unsettled (${marks}) although AWS holds the template's policies (go-to-k/cdkd#8897)" >&2
    exit 1
  fi
  echo "    ok: $2: $1 has no unsettled property"
}
no_revert_failure() { # usage: no_revert_failure <log> <phase label>
  local needle
  for needle in "did not hold the sent" "Rollback failed" "--revert-failed" "does not yet show the requested"; do
    if grep -qF -- "${needle}" "$1"; then
      echo "FAIL: $2: the automatic rollback did not confirm the revert ('${needle}', go-to-k/cdkd#8897)" >&2
      exit 1
    fi
  done
}

drift_clean() {
  if ! node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}"; then
    echo "FAIL: $1: cdkd drift reports drift nobody made (go-to-k/cdkd#8144: Listeners differing by order only; #9867: a policy cdkd moved itself)" >&2
    exit 1
  fi
}
drift_reports_listeners() { # usage: drift_reports_listeners <phase label>
  local log rc=0
  log="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1)" || rc=$?
  sed 's/^/    | /' <<<"${log}"
  if [ "${rc}" -ne 1 ] || ! grep -qF "Listeners" <<<"${log}"; then
    echo "FAIL: $1: cdkd drift exited ${rc} and must exit 1 naming Listeners: a policy was detached outside cdkd (go-to-k/cdkd#9867)" >&2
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

echo "==> Phase 1b: a failing update after the detach, reverted by the automatic rollback"
BAD_LOG="$(mktemp)"
if CDKD_TEST_PHASE=bad node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --yes >"${BAD_LOG}" 2>&1; then
  sed 's/^/    | /' "${BAD_LOG}"
  echo "FAIL: Phase 1b: deploy of CDKD_TEST_PHASE=bad succeeded; it must fail on NoSuchPolicyType" >&2
  exit 1
fi
sed 's/^/    | /' "${BAD_LOG}"
for needle in "detaching Classic ELB policy pp from backend port 80" "NoSuchPolicyType" \
  "reverting what the failed UPDATE of Lb"; do
  if ! grep -qF "${needle}" "${BAD_LOG}"; then
    echo "FAIL: Phase 1b: the failed deploy's output lacks '${needle}'" >&2
    exit 1
  fi
done
no_revert_failure "${BAD_LOG}" "Phase 1b"
rm -f "${BAD_LOG}"
expect_attachments "pp|st|pp|st=60" "Phase 1b (after the automatic rollback)"
expect_settled Lb "Phase 1b"

echo "==> Phase 1c: a failing update that adds a stickiness policy, reverted by the automatic rollback (go-to-k/cdkd#8906)"
BAD_LOG="$(mktemp)"
if CDKD_TEST_PHASE=badadd node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --yes >"${BAD_LOG}" 2>&1; then
  sed 's/^/    | /' "${BAD_LOG}"
  echo "FAIL: Phase 1c: deploy of CDKD_TEST_PHASE=badadd succeeded; it must fail attaching nopolicy" >&2
  exit 1
fi
sed 's/^/    | /' "${BAD_LOG}"
for needle in "reverting what the failed UPDATE of Lb"; do
  if ! grep -qF "${needle}" "${BAD_LOG}"; then
    echo "FAIL: Phase 1c: the failed deploy's output lacks '${needle}'" >&2
    exit 1
  fi
done
no_revert_failure "${BAD_LOG}" "Phase 1c"
rm -f "${BAD_LOG}"
expect_attachments "pp|st|pp|st=60" "Phase 1c (after the automatic rollback; st9 must be gone)"
expect_settled Lb "Phase 1c"

# A failed update leaves Policies unsettled (--no-rollback), and the fix-forward deploy takes the
# previous Policies from AWS's read. oobpp, created out of band (unattached: a backend port takes
# one ProxyProtocol policy), must stay: only extra, which the failed update added, may go.
echo "==> Phase 1d: an out-of-band policy through a failed update and the converging deploy (go-to-k/cdkd#8921)"
aws elb create-load-balancer-policy --region "${REGION}" --load-balancer-name "${LB}" \
  --policy-name oobpp --policy-type-name ProxyProtocolPolicyType \
  --policy-attributes AttributeName=ProxyProtocol,AttributeValue=true
expect_attachments "pp|st|oobpp,pp|st=60" "Phase 1d (premise: oobpp created out of band)"
BAD_LOG="$(mktemp)"
if CDKD_TEST_PHASE=badref node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --yes --no-rollback >"${BAD_LOG}" 2>&1; then
  sed 's/^/    | /' "${BAD_LOG}"
  echo "FAIL: Phase 1d: deploy of CDKD_TEST_PHASE=badref succeeded; it must fail attaching nopolicy" >&2
  exit 1
fi
sed 's/^/    | /' "${BAD_LOG}"
rm -f "${BAD_LOG}"
case "$(attachments)" in
  *"|extra,oobpp,pp|"*) echo "    ok: Phase 1d: the failed update created extra" ;;
  *) echo "FAIL: Phase 1d: premise: the failed update did not create extra ($(attachments))" >&2; exit 1 ;;
esac
STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
MARKS="$(jq -r '(.resources.Lb.unsettledProperties // [] | join(",")) + "|" +
  (.resources.Lb.unsettledItems["Policies.heldBefore"] // [] | join(","))' <<<"${STATE_JSON}")"
case "${MARKS}" in
  *Policies*"|oobpp") echo "    ok: Phase 1d: the failed update left ${MARKS}" ;;
  *) echo "FAIL: Phase 1d: state marks are '${MARKS}', want Policies unsettled and oobpp held before" >&2; exit 1 ;;
esac
deploy_phase v1
expect_attachments "pp|st|oobpp,pp|st=60" "Phase 1d (after the converging deploy; oobpp kept, extra gone)"
expect_settled Lb "Phase 1d"
aws elb delete-load-balancer-policy --region "${REGION}" --load-balancer-name "${LB}" --policy-name oobpp
expect_attachments "pp|st|pp|st=60" "Phase 1d (oobpp removed by the fixture)"

# Cloud Control reads a stickiness policy only under its own key, never under Policies; the
# converging deploy must still remove the one the failed update created.
echo "==> Phase 1e: a failed update's stickiness policy removed by the converging deploy (go-to-k/cdkd#8972)"
BAD_LOG="$(mktemp)"
if CDKD_TEST_PHASE=badadd node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --yes --no-rollback >"${BAD_LOG}" 2>&1; then
  sed 's/^/    | /' "${BAD_LOG}"
  echo "FAIL: Phase 1e: deploy of CDKD_TEST_PHASE=badadd succeeded; it must fail attaching nopolicy" >&2
  exit 1
fi
sed 's/^/    | /' "${BAD_LOG}"
rm -f "${BAD_LOG}"
case "$(attachments)" in
  *"|st9=120,st=60"|*"|st=60,st9=120") echo "    ok: Phase 1e: the failed update created st9" ;;
  *) echo "FAIL: Phase 1e: premise: the failed update did not create st9 ($(attachments))" >&2; exit 1 ;;
esac
STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
MARKS="$(jq -r '.resources.Lb.unsettledProperties // [] | join(",")' <<<"${STATE_JSON}")"
case ",${MARKS}," in
  *,Policies,*) echo "    ok: Phase 1e: the failed update left ${MARKS} unsettled" ;;
  *) echo "FAIL: Phase 1e: state marks are '${MARKS}', want Policies unsettled" >&2; exit 1 ;;
esac
deploy_phase v1
expect_attachments "pp|st|pp|st=60" "Phase 1e (after the converging deploy; st9 must be gone)"
expect_settled Lb "Phase 1e"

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
drift_clean "Phase 5"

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

echo "==> Phase 5e: a policy detached outside cdkd is still drift after an unrelated deploy (go-to-k/cdkd#9867)"
aws elb set-load-balancer-policies-of-listener --region "${REGION}" --load-balancer-name "${LB}" \
  --load-balancer-port 80 --policy-names '[]'
expect_attachments "pp2||pp2|ck=30,st2=90" "Phase 5e premise (listener 80 emptied)"
deploy_phase tcpcheck2
expect_attachments "pp2||pp2|ck=30,st2=90" "Phase 5e (after the unrelated deploy)"
drift_reports_listeners "Phase 5e"
aws elb set-load-balancer-policies-of-listener --region "${REGION}" --load-balancer-name "${LB}" \
  --load-balancer-port 80 --policy-names st2
expect_attachments "pp2|st2|pp2|ck=30,st2=90" "Phase 5e (attached again by the fixture)"
drift_clean "Phase 5e"

echo "==> Phase 6: Policies removed"
deploy_phase none
expect_attachments "|||" "Phase 6"
drift_clean "Phase 6"

HLB=""
# Recorded at Phase 8, so a deleted and re-created default SSL policy shows its raw name, never
# DEFAULT.
DEFAULT_NAME=""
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
DEFAULT_NAME="$(aws elb describe-load-balancers --region "${REGION}" --load-balancer-names "${HLB}" --output json |
  jq -r '[.LoadBalancerDescriptions[0].Policies.OtherPolicies[] | select(test("^ELBSecurityPolicy-"))] | if length == 1 then .[0] else "" end')"
if [ -z "${DEFAULT_NAME}" ]; then
  echo "FAIL: Phase 8 premise: LbHttps holds no single default SSL policy (ELBSecurityPolicy-*)" >&2
  exit 1
fi
expect_https "stl|ssl|DEFAULT,ssl|stl=60" "Phase 8"
expect_reference ssl "${TLS12}" "Phase 8"

echo "==> Phase 8b: a failing update, reverted by the automatic rollback"
BAD_LOG="$(mktemp)"
if CDKD_TEST_PHASE=hbad node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --yes >"${BAD_LOG}" 2>&1; then
  sed 's/^/    | /' "${BAD_LOG}"
  echo "FAIL: Phase 8b: deploy of CDKD_TEST_PHASE=hbad succeeded; it must fail on NoSuchPolicyType" >&2
  exit 1
fi
sed 's/^/    | /' "${BAD_LOG}"
for needle in "NoSuchPolicyType" "keeping Classic ELB policy ELBSecurityPolicy-" \
  "reverting what the failed UPDATE of LbHttps"; do
  if ! grep -qF "${needle}" "${BAD_LOG}"; then
    echo "FAIL: Phase 8b: the failed deploy's output lacks '${needle}'" >&2
    exit 1
  fi
done
no_revert_failure "${BAD_LOG}" "Phase 8b"
rm -f "${BAD_LOG}"
expect_https "stl|ssl|DEFAULT,ssl|stl=60" "Phase 8b"
expect_reference ssl "${TLS12}" "Phase 8b"
expect_settled LbHttps "Phase 8b"

REVERT_LOG=""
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
# The handler re-creates all listeners and the read model reorders them, so they must compare as a
# set.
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

echo "==> Phase 8e: out-of-band SSL and cookie policies the template only attaches survive a converging deploy (go-to-k/cdkd#8970)"
aws elb create-load-balancer-policy --region "${REGION}" --load-balancer-name "${HLB}" --policy-name oobssl \
  --policy-type-name SSLNegotiationPolicyType \
  --policy-attributes "AttributeName=Reference-Security-Policy,AttributeValue=${TLS12}"
aws elb create-lb-cookie-stickiness-policy --region "${REGION}" --load-balancer-name "${HLB}" \
  --policy-name oobck --cookie-expiration-period 30
deploy_phase hoob
expect_https "oobck|oobssl|DEFAULT,oobssl,ssl|oobck=30,stl=60" "Phase 8e (oobck and oobssl attached)"
BAD_LOG="$(mktemp)"
if CDKD_TEST_PHASE=hoobbad node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --yes --no-rollback >"${BAD_LOG}" 2>&1; then
  sed 's/^/    | /' "${BAD_LOG}"
  echo "FAIL: Phase 8e: deploy of CDKD_TEST_PHASE=hoobbad succeeded; it must fail on NoSuchPolicyType" >&2
  exit 1
fi
sed 's/^/    | /' "${BAD_LOG}"
rm -f "${BAD_LOG}"
MARKS="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '.resources.LbHttps.unsettledProperties // [] | join(",")')"
case ",${MARKS}," in
  *,Policies,*) echo "    ok: Phase 8e: the failed update left ${MARKS} unsettled" ;;
  *) echo "FAIL: Phase 8e: state marks are '${MARKS}', want Policies unsettled" >&2; exit 1 ;;
esac
deploy_phase h1
expect_https "stl|ssl|DEFAULT,oobssl,ssl|oobck=30,stl=60" "Phase 8e (after the converging deploy; oobck and oobssl must survive)"
expect_settled LbHttps "Phase 8e"
for oob in oobssl oobck; do
  aws elb delete-load-balancer-policy --region "${REGION}" --load-balancer-name "${HLB}" --policy-name "${oob}"
done
expect_https "stl|ssl|DEFAULT,ssl|stl=60" "Phase 8e (oobck and oobssl removed out of band)"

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
