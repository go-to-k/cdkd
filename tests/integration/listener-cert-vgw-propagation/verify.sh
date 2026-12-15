#!/usr/bin/env bash
# verify.sh -- the two Cloud Control NON_PROVISIONABLE types common L2 calls
# synthesize deploy, update in place and delete through their SDK providers
# (issue #7236): AWS::ElasticLoadBalancingV2::ListenerCertificate
# (`listener.addCertificates`) and AWS::EC2::VPNGatewayRoutePropagation
# (`new ec2.Vpc({ vpnGateway: true })`). Before the providers, cdkd refused the
# stack pre-flight.
#
# Phases (CloudFormation measured as the oracle for each transition):
#   1. deploy v1: the listener holds certificate A beside its default one;
#      group A's route tables propagate the VPN gateway, group B's do not;
#   1b. drift is clean; certificate A is removed and one of group A's tables
#      stops propagating out of band; drift reports both resources, and
#      drift --revert puts both back;
#   2. deploy v2: A is swapped for B plus the listener's own default ARN, and
#      group B's tables are added -- both in place (the physical ids are
#      unchanged; a second ListenerCertificate holds the default ARN);
#   3. deploy v3: addCertificates is dropped, so both ListenerCertificates are
#      deleted while the listener stays: their deletes remove B AND the default
#      ARN, and the listener's DEFAULT certificate is still there; group A's
#      tables stop propagating; the listener turns on mutual TLS against a new
#      AWS::ElasticLoadBalancingV2::TrustStore (issue #7874);
#   4. destroy: no load balancer, trust store, gateway, VPC or state file
#      left, in ONE destroy: the trust store's delete follows the listener's,
#      and ELBv2 refuses it ("is currently associated") for about 6-8 s after
#      DeleteListener returns (issue #7874).
#
# The certificates are IAM server certificates this script uploads (an
# imported ACM certificate works the same way; an IAM one needs no ACM
# access on the caller). The trust store's CA bundle is a self-signed CA this
# script uploads to a per-run bucket.
#
# Required env vars:
#   STATE_BUCKET -- cdkd state bucket (e.g. cdkd-state-{accountId})
#   AWS_REGION   -- defaults to us-east-1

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

STACK="CdkdListenerCertVgwPropagationExample"
REGION="${AWS_REGION:-us-east-1}"
# Per run: the cleanup removes only this run's certificates, never a peer run's.
RUN_ID="$(date +%s)-$$"
export CDKD_INTEG_RUN_ID="${RUN_ID}"
CERT_PREFIX="cdkd-integ-lcvgw-${RUN_ID}-"
CA_BUCKET="cdkd-integ-lcvgw-ca-${RUN_ID}"
export CDKD_INTEG_CA_BUCKET="${CA_BUCKET}"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
PROBE_PREFIX="cdkd-integ-lcvgw-${RUN_ID}"
PROBE_KEY="${PROBE_PREFIX}/${STACK}/${REGION}/state.json"
WORK_DIR="$(mktemp -d)"
unset CDKD_TEST_UPDATE

# Logical ids of the template (stable: CDK derives them from the construct paths).
LC_ID="AlbHttpsExtra1AC60DD12"
# v2 only: addCertificates makes one ListenerCertificate per certificate.
LC2_ID="AlbHttpsExtra27F425DEE"
PROP_ID="VpcRoutePropagationD79CF65C"
# v3 only (issue #7874).
TS_ID="TrustStore982C25D3"
RT_A1="VpcASubnet1RouteTable1954D1BD"
RT_A2="VpcASubnet2RouteTableB36CAB64"
RT_B1="VpcBSubnet1RouteTableAB5FDB09"
RT_B2="VpcBSubnet2RouteTable3064C3A5"

delete_ca_bucket() { # usage: delete_ca_bucket <bucket> -- this run's CA bundle bucket
  case "$1" in cdkd-integ-lcvgw-ca-?*) ;; *) echo "WARN: CA bucket delete refused for '$1'" >&2; return 0 ;; esac
  aws s3 rm "s3://$1" --recursive >/dev/null 2>&1
  aws s3api delete-bucket --bucket "$1" >/dev/null 2>&1
}

delete_run_certs() { # usage: delete_run_certs <name prefix> -- every IAM server certificate under it
  local prefix="$1" name
  case "${prefix}" in cdkd-integ-lcvgw-?*) ;; *) echo "WARN: teardown sweep refused for prefix '${prefix}'" >&2; return 0 ;; esac
  aws iam list-server-certificates \
    --query "ServerCertificateMetadataList[?starts_with(ServerCertificateName, '${prefix}')].ServerCertificateName" \
    --output text 2>/dev/null | tr '\t' '\n' | awk 'NF' | while read -r name; do
      # A just-deleted listener keeps the certificate "in use" for a little while.
      for _ in 1 2 3 4 5 6 7 8 9 10 11 12; do
        aws iam delete-server-certificate --server-certificate-name "${name}" >/dev/null 2>&1 && break
        sleep 10
      done
    done
}

cleanup() {
  echo "==> Cleanup"
  set +eu
  if [ -f "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  delete_run_certs "${CERT_PREFIX}"
  delete_ca_bucket "${CA_BUCKET}"
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/${PROBE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/${PROBE_PREFIX}/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  rm -rf "${WORK_DIR}"
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first" >&2; exit 1; }
command -v openssl >/dev/null || { echo "FAIL: openssl is required (the self-signed certificates)" >&2; exit 1; }
command -v jq >/dev/null || { echo "FAIL: jq is required" >&2; exit 1; }
[ -d node_modules ] || npm install
# A crashed run left its certificates behind; sweep those started over 2 hours
# ago (their names carry the start time), never a live peer run's.
sweep_stale_runs() {
  set +eu
  local cutoff=$(( $(date +%s) - 7200 )) name started
  aws iam list-server-certificates \
    --query "ServerCertificateMetadataList[?starts_with(ServerCertificateName, 'cdkd-integ-lcvgw-')].ServerCertificateName" \
    --output text 2>/dev/null | tr '\t' '\n' | awk 'NF' | while read -r name; do
      started="${name#cdkd-integ-lcvgw-}"; started="${started%%-*}"
      case "${started}" in ''|*[!0-9]*) continue ;; esac
      [ "${started}" -lt "${cutoff}" ] && aws iam delete-server-certificate --server-certificate-name "${name}" >/dev/null 2>&1
    done
  aws s3api list-buckets --query "Buckets[?starts_with(Name, 'cdkd-integ-lcvgw-ca-')].Name" \
    --output text 2>/dev/null | tr '\t' '\n' | awk 'NF' | while read -r name; do
      started="${name#cdkd-integ-lcvgw-ca-}"; started="${started%%-*}"
      case "${started}" in ''|*[!0-9]*) continue ;; esac
      [ "${started}" -lt "${cutoff}" ] && delete_ca_bucket "${name}"
    done
  set -eu
}
echo "==> Pre-run cleanup"; sweep_stale_runs; cleanup
WORK_DIR="$(mktemp -d)"

state_field() { # usage: state_field <jq path>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r "$1"
}
deploy() { # usage: deploy <phase> <CDKD_TEST_UPDATE value>
  CDKD_TEST_UPDATE="$2" node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes \
    2>&1 | tee "${WORK_DIR}/deploy.log" || {
    echo "FAIL: $1: deploy failed" >&2
    return 1
  }
}
upload_cert() { # usage: upload_cert <suffix> -- prints the server certificate ARN
  local name="${CERT_PREFIX}$1" dom="lcvgw-${RUN_ID}-$1.cdkd-integ.example.com"
  openssl req -x509 -newkey rsa:2048 -nodes -keyout "${WORK_DIR}/$1.key" -out "${WORK_DIR}/$1.pem" -days 2 \
    -subj "/CN=${dom}" -addext "subjectAltName=DNS:${dom}" >/dev/null 2>&1
  aws iam upload-server-certificate --server-certificate-name "${name}" \
    --certificate-body "file://${WORK_DIR}/$1.pem" --private-key "file://${WORK_DIR}/$1.key" \
    --query ServerCertificateMetadata.Arn --output text
}
listener_certs() { # usage: listener_certs <listener arn> <true|false> -- the default / extra ARNs, sorted, comma-joined
  aws elbv2 describe-listener-certificates --region "${REGION}" --listener-arn "$1" --output json |
    jq -r --argjson d "$2" '[.Certificates[] | select(.IsDefault == $d) | .CertificateArn] | sort | join(",")'
}
propagating() { # usage: propagating <vpc id> <vgw id> -- the route tables propagating the gateway, sorted, comma-joined
  aws ec2 describe-route-tables --region "${REGION}" --filters "Name=vpc-id,Values=$1" --output json |
    jq -r --arg g "$2" '[.RouteTables[] | select([.PropagatingVgws[]?.GatewayId] | index($g)) | .RouteTableId] | sort | join(",")'
}
pids() { # usage: pids <logical id>... -- the recorded physical ids, sorted, comma-joined
  local doc; doc="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
  for l in "$@"; do jq -r --arg l "${l}" '.resources[$l].physicalId // ""' <<<"${doc}"; done | LC_ALL=C sort | paste -sd, -
}
drifted_ids() { # usage: drifted_ids -- the drifted logical ids, sorted, comma-joined, then |<notCompared count>
  local report
  report=$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json) || true
  jq -r --arg stack "${STACK}" '
    [.[] | select(.stack == $stack)] as $r |
    if ($r | length) != 1 then error("no single report for the stack") else
    ([$r[0].drifted[].logicalId] | sort | join(",")) + "|" + ($r[0].notCompared | length | tostring) end
  ' <<<"${report}" || { echo "FAIL: unreadable drift report: ${report}" >&2; exit 1; }
}
expect() { # usage: expect <what> <got> <want>
  [ "$2" = "$3" ] || { echo "FAIL: $1: got '$2', expected '$3'" >&2; exit 1; }
}

echo "==> Uploading this run's IAM server certificates"
CERT_DEFAULT="$(upload_cert default)"
CERT_A="$(upload_cert a)"
CERT_B="$(upload_cert b)"
for c in "${CERT_DEFAULT}" "${CERT_A}" "${CERT_B}"; do
  case "${c}" in arn:aws:iam::*:server-certificate/*) ;; *) echo "FAIL: premise: certificate upload returned '${c}'" >&2; exit 1 ;; esac
done
export CDKD_INTEG_CERT_DEFAULT="${CERT_DEFAULT}" CDKD_INTEG_CERT_A="${CERT_A}" CDKD_INTEG_CERT_B="${CERT_B}"

echo "==> Uploading this run's trust store CA bundle (phase 3)"
openssl req -x509 -newkey rsa:2048 -nodes -keyout "${WORK_DIR}/ca.key" -out "${WORK_DIR}/ca.pem" -days 2 \
  -subj "/CN=lcvgw-${RUN_ID}-ca" >/dev/null 2>&1
if [ "${REGION}" = "us-east-1" ]; then
  aws s3api create-bucket --bucket "${CA_BUCKET}" --region "${REGION}" >/dev/null
else
  aws s3api create-bucket --bucket "${CA_BUCKET}" --region "${REGION}" \
    --create-bucket-configuration "LocationConstraint=${REGION}" >/dev/null
fi
aws s3 cp "${WORK_DIR}/ca.pem" "s3://${CA_BUCKET}/ca.pem" --region "${REGION}" >/dev/null
# ELBv2 answers CertificateNotFound for a server certificate for a few seconds
# after its upload (measured: gone within 20 s).
sleep 30

echo "==> Phase 1: deploy v1 (certificate A; propagation into group A)"
deploy "phase 1" v1
# #8329: the synthetic cdkd id must never reach this output.
grep -F 'Failed to resolve output UnsupportedCertificateId' "${WORK_DIR}/deploy.log" |
  grep -F 'CloudFormation does not support this attribute' || {
    echo "FAIL: phase 1: no ListenerCertificate.Id refusal" >&2; exit 1; }
expect "phase 1: omitted ListenerCertificate.Id" "$(state_field '.outputs | has("UnsupportedCertificateId")')" false
expect "phase 1: skipped ListenerCertificate.Id" "$(state_field '.skippedOutputs | has("UnsupportedCertificateId")')" true
for l in "${LC_ID}" "${PROP_ID}"; do
  expect "phase 1: ${l} provisionedBy" "$(state_field ".resources.${l}.provisionedBy // \"<absent>\"")" "sdk"
done
LISTENER="$(state_field '.resources.AlbHttpsB7CA700A.physicalId // ""')"
VPC="$(state_field '.resources.Vpc8378EB38.physicalId // ""')"
VGW="$(state_field '.resources.VpcVpnGatewayB9B8A904.physicalId // ""')"
[ -n "${LISTENER}" ] && [ -n "${VPC}" ] && [ -n "${VGW}" ] || {
  echo "FAIL: phase 1: listener / VPC / gateway not recorded ('${LISTENER}', '${VPC}', '${VGW}')" >&2; exit 1; }
LC_PID="$(state_field ".resources.${LC_ID}.physicalId // \"\"")"
PROP_PID="$(state_field ".resources.${PROP_ID}.physicalId // \"\"")"
[ -n "${LC_PID}" ] && [ -n "${PROP_PID}" ] || { echo "FAIL: phase 1: the two resources are not recorded" >&2; exit 1; }
TABLES_A="$(pids "${RT_A1}" "${RT_A2}")"

# #8329: an import can leave an unresolved GetAtt in a sibling property.
# Seed a copy under a separate prefix. The real deployment stays untouched.
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - |
  jq -e --arg target "${LC_ID}" --arg sibling "${PROP_ID}" '
    .resources[$target].attributes.Id = "cached-id" |
    .resources[$sibling].properties.Probe = {"Fn::GetAtt": [$target, "Id"]}' > "${WORK_DIR}/probe.json"
aws s3 cp "${WORK_DIR}/probe.json" "s3://${STATE_BUCKET}/${PROBE_KEY}" >/dev/null
rc=0
CDKD_TEST_UPDATE=v1 node "${LOCAL_DIST}" orphan "${STACK}/Alb/Https/Extra1" --dry-run \
  --stack-region "${REGION}" --state-bucket "${STATE_BUCKET}" --state-prefix "${PROBE_PREFIX}" \
  > "${WORK_DIR}/orphan.log" 2>&1 || rc=$?
aws s3 rm "s3://${STATE_BUCKET}/${PROBE_KEY}" >/dev/null
assert_gone "orphan probe state remains" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${PROBE_KEY}"
assert_gone "orphan dry run took a lock" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${PROBE_PREFIX}/${STACK}/${REGION}/lock.json"
expect "phase 1: orphan refuses the GetAtt" "${rc}" 1
grep -F "${PROP_ID}.properties.Probe: ${LC_ID}.Id" "${WORK_DIR}/orphan.log" |
  grep -F 'CloudFormation does not support this attribute in Fn::GetAtt (AWS::ElasticLoadBalancingV2::ListenerCertificate.Id)' || {
  echo "FAIL: phase 1: orphan did not identify the rejected ListenerCertificate.Id" >&2; exit 1; }
TABLES_B="$(pids "${RT_B1}" "${RT_B2}")"
TABLES_AB="$(pids "${RT_A1}" "${RT_A2}" "${RT_B1}" "${RT_B2}")"
expect "phase 1: the listener's default certificate" "$(listener_certs "${LISTENER}" true)" "${CERT_DEFAULT}"
expect "phase 1: the listener's extra certificates" "$(listener_certs "${LISTENER}" false)" "${CERT_A}"
expect "phase 1: the route tables propagating ${VGW}" "$(propagating "${VPC}" "${VGW}")" "${TABLES_A}"
echo "    OK: certificate A on the listener; group A propagates the gateway"

echo "==> Phase 1b: drift reads both resources back; an out-of-band change is reported and reverted"
expect "phase 1b: drift after deploy" "$(drifted_ids)" "|0"
aws elbv2 remove-listener-certificates --region "${REGION}" --listener-arn "${LISTENER}" \
  --certificates "CertificateArn=${CERT_A}" >/dev/null
RT_A1_PID="$(pids "${RT_A1}")"
aws ec2 disable-vgw-route-propagation --region "${REGION}" --gateway-id "${VGW}" --route-table-id "${RT_A1_PID}"
expect "phase 1b: the extra certificates after the out-of-band removal" "$(listener_certs "${LISTENER}" false)" ""
expect "phase 1b: drift after the out-of-band changes" "$(drifted_ids)" "$(printf '%s\n' "${LC_ID}" "${PROP_ID}" | LC_ALL=C sort | paste -sd, -)|0"
node "${LOCAL_DIST}" drift "${STACK}" --revert --yes --state-bucket "${STATE_BUCKET}" --region "${REGION}"
expect "phase 1b: the extra certificates after drift --revert" "$(listener_certs "${LISTENER}" false)" "${CERT_A}"
expect "phase 1b: the route tables propagating ${VGW} after drift --revert" "$(propagating "${VPC}" "${VGW}")" "${TABLES_A}"
expect "phase 1b: drift after --revert" "$(drifted_ids)" "|0"
echo "    OK: drift reported both resources and --revert restored them"

echo "==> Phase 2: deploy v2 (A swapped for B plus the default ARN; propagation into groups A and B)"
deploy "phase 2" v2
expect "phase 2: the listener's default certificate" "$(listener_certs "${LISTENER}" true)" "${CERT_DEFAULT}"
expect "phase 2: the listener's extra certificates" "$(listener_certs "${LISTENER}" false)" "$(printf '%s\n' "${CERT_B}" "${CERT_DEFAULT}" | LC_ALL=C sort | paste -sd, -)"
expect "phase 2: the route tables propagating ${VGW}" "$(propagating "${VPC}" "${VGW}")" "${TABLES_AB}"
expect "phase 2: ${LC_ID} physical id (in place)" "$(state_field ".resources.${LC_ID}.physicalId // \"\"")" "${LC_PID}"
expect "phase 2: ${PROP_ID} physical id (in place)" "$(state_field ".resources.${PROP_ID}.physicalId // \"\"")" "${PROP_PID}"
expect "phase 2: recorded Certificates of ${LC_ID}" "$(state_field ".resources.${LC_ID}.properties.Certificates | map(.CertificateArn) | join(\",\")")" "${CERT_B}"
expect "phase 2: recorded Certificates of ${LC2_ID}" "$(state_field ".resources.${LC2_ID}.properties.Certificates | map(.CertificateArn) | join(\",\")")" "${CERT_DEFAULT}"
expect "phase 2: ${LC2_ID} provisionedBy" "$(state_field ".resources.${LC2_ID}.provisionedBy // \"<absent>\"")" "sdk"
echo "    OK: B and the default ARN replaced A in place; groups A and B propagate the gateway"

echo "==> Phase 3: deploy v3 (the ListenerCertificate removed; propagation into group B only)"
deploy "phase 3" v3
expect "phase 3: ${LC_ID} record" "$(state_field ".resources.${LC_ID} // \"<absent>\"")" "<absent>"
expect "phase 3: ${LC2_ID} record" "$(state_field ".resources.${LC2_ID} // \"<absent>\"")" "<absent>"
expect "phase 3: the listener's extra certificates" "$(listener_certs "${LISTENER}" false)" ""
# THE ARM for the delete: ${LC2_ID}'s record names the default ARN, so its
# delete sent a remove for it, and the listener's own default certificate survives.
expect "phase 3: the listener's default certificate" "$(listener_certs "${LISTENER}" true)" "${CERT_DEFAULT}"
expect "phase 3: the route tables propagating ${VGW}" "$(propagating "${VPC}" "${VGW}")" "${TABLES_B}"
expect "phase 3: ${PROP_ID} physical id (in place)" "$(state_field ".resources.${PROP_ID}.physicalId // \"\"")" "${PROP_PID}"
TRUST_STORE="$(state_field ".resources.${TS_ID}.physicalId // \"\"")"
case "${TRUST_STORE}" in arn:aws:elasticloadbalancing:*:truststore/*) ;; *)
  echo "FAIL: phase 3: ${TS_ID} recorded as '${TRUST_STORE}'" >&2; exit 1 ;; esac
expect "phase 3: the listener's mutual TLS trust store" \
  "$(aws elbv2 describe-listeners --region "${REGION}" --listener-arns "${LISTENER}" \
    --query 'Listeners[0].MutualAuthentication.[Mode,TrustStoreArn]' --output text | tr '\t' ' ')" \
  "verify ${TRUST_STORE}"
echo "    OK: the extra certificate is gone, the default one stays; only group B propagates; mTLS is on"

echo "==> Phase 4: destroy"
# THE ARM for issue #7874: ONE destroy removes the trust store the listener
# held, so this command exits 0 (before the fix it failed the trust store with
# "is currently associated" and needed a second run).
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force 2>&1 |
  tee "${WORK_DIR}/destroy.log" || {
  echo "FAIL: phase 4: the first destroy failed (issue #7874: the trust store's delete after its listener's)" >&2
  exit 1
}
assert_gone "trust store ${TRUST_STORE} still exists after destroy" \
  aws elbv2 describe-trust-stores --trust-store-arns "${TRUST_STORE}" --region "${REGION}"
assert_gone "listener ${LISTENER} still exists after destroy" \
  aws elbv2 describe-listeners --listener-arns "${LISTENER}" --region "${REGION}"
assert_gone "VPC ${VPC} still exists after destroy" aws ec2 describe-vpcs --vpc-ids "${VPC}" --region "${REGION}"
# A deleted VPN gateway stays listed as `deleted` for a while.
VGW_STATE="$(aws ec2 describe-vpn-gateways --vpn-gateway-ids "${VGW}" --region "${REGION}" \
  --query 'VpnGateways[0].State' --output text 2>&1 || true)"
case "${VGW_STATE}" in deleted|deleting|*NotFound*) ;; *) echo "FAIL: VPN gateway ${VGW} is '${VGW_STATE}' after destroy" >&2; exit 1 ;; esac
assert_gone "state file of ${STACK} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
delete_run_certs "${CERT_PREFIX}"
for c in default a b; do
  assert_gone "server certificate ${CERT_PREFIX}${c} still exists" \
    aws iam get-server-certificate --server-certificate-name "${CERT_PREFIX}${c}"
done
echo "    OK: nothing left"

echo ""
echo "[verify] PASS — ListenerCertificate and VPNGatewayRoutePropagation deploy, update in place, and delete without touching the listener's default certificate"
