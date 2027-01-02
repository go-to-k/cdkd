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

STACK="CdkdListenerCertVgwPropagationExample"
REGION="${AWS_REGION:-us-east-1}"
# Per run, so cleanup never removes a peer run's certificates.
RUN_ID="$(date +%s)-$$"
export CDKD_INTEG_RUN_ID="${RUN_ID}"
CERT_PREFIX="cdkd-integ-lcvgw-${RUN_ID}-"
CA_BUCKET="cdkd-integ-lcvgw-ca-${RUN_ID}"
export CDKD_INTEG_CA_BUCKET="${CA_BUCKET}"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
# shellcheck source=../s3-versions.sh
. ../s3-versions.sh
# The server certificate's private key stands in the template, so in every version of the state.
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
PROBE_PREFIX="cdkd-integ-lcvgw-${RUN_ID}"
PROBE_KEY="${PROBE_PREFIX}/${STACK}/${REGION}/state.json"
WORK_DIR="$(mktemp -d)"
unset CDKD_TEST_UPDATE

LC_ID="AlbHttpsExtra1AC60DD12"
LC2_ID="AlbHttpsExtra27F425DEE"
PROP_ID="VpcRoutePropagationD79CF65C"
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
      # A Network Load Balancer's takes about 5 minutes.
      for _ in $(seq 40); do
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
    s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" noncurrent
    s3_purge_key_versions "${STATE_BUCKET}" "${PROBE_KEY}" all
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
# Sweep only runs started over 2 hours ago (names carry the start time), never a live peer run's.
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
make_cert() { # usage: make_cert <suffix> -- writes <suffix>.pem and <suffix>.key
  local dom="lcvgw-${RUN_ID}-$1.cdkd-integ.example.com"
  openssl req -x509 -newkey rsa:2048 -nodes -keyout "${WORK_DIR}/$1.key" -out "${WORK_DIR}/$1.pem" -days 2 \
    -subj "/CN=${dom}" -addext "subjectAltName=DNS:${dom}" >/dev/null 2>&1
}
upload_cert() { # usage: upload_cert <suffix> -- prints the server certificate ARN
  local name="${CERT_PREFIX}$1"
  make_cert "$1"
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

make_cert stack
export CDKD_INTEG_STACK_CERT_NAME="${CERT_PREFIX}stack"
CDKD_INTEG_STACK_CERT_BODY="$(cat "${WORK_DIR}/stack.pem")"
CDKD_INTEG_STACK_CERT_KEY="$(cat "${WORK_DIR}/stack.key")"
export CDKD_INTEG_STACK_CERT_BODY CDKD_INTEG_STACK_CERT_KEY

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
# ELBv2 answers CertificateNotFound for a few seconds after a server certificate upload.
sleep 30

echo "==> Phase 1: deploy v1 (certificate A; propagation into group A)"
deploy "phase 1" v1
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
expect "phase 1: the empty ListenerCertificate" "$(state_field '.resources.EmptyCertificates.properties.Certificates | tojson')" "[]"
TABLES_A="$(pids "${RT_A1}" "${RT_A2}")"

# Tamper only with a copy of state under a separate prefix; the real deployment must stay
# untouched.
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
expect "phase 3: the empty ListenerCertificate's record" "$(state_field '.resources.EmptyCertificates // "<absent>"')" "<absent>"
expect "phase 3: the listener's extra certificates" "$(listener_certs "${LISTENER}" false)" ""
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

NLB_TRUST_STORE="$(state_field '.resources.NlbTrustStore.physicalId // ""')"
NLB_TLS="$(state_field '.resources.NlbTls.physicalId // ""')"
STACK_CERT="$(state_field '.resources.NlbCertificate.physicalId // ""')"
expect "phase 3: the network listener's trust store" \
  "$(aws elbv2 describe-listeners --region "${REGION}" \
    --listener-arns "$(state_field '.resources.NlbMutualTls.physicalId // ""')" \
    --query 'Listeners[0].MutualAuthentication.TrustStoreArn' --output text)" "${NLB_TRUST_STORE}"
expect "phase 3: the network listener's certificate" "$(listener_certs "${NLB_TLS}" true)" \
  "$(aws iam get-server-certificate --server-certificate-name "${STACK_CERT}" \
    --query ServerCertificate.ServerCertificateMetadata.Arn --output text)"
echo "    OK: a network listener holds a trust store, another one a certificate of the stack"

echo "==> Phase 3b: one deploy deletes a network listener and the trust store it held (#9820)"
START="${SECONDS}"
deploy "phase 3b" v4
echo "    the deploy took $((SECONDS - START))s"
assert_gone "trust store ${NLB_TRUST_STORE} still exists after the deploy that removed it" \
  aws elbv2 describe-trust-stores --trust-store-arns "${NLB_TRUST_STORE}" --region "${REGION}"
expect "phase 3b: the trust store's record" "$(state_field '.resources.NlbTrustStore // "<absent>"')" "<absent>"
echo "    OK: the trust store went in the same deploy"

echo "==> Phase 4: destroy (waits for a network listener to let go of the certificate, #9820)"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force 2>&1 |
  tee "${WORK_DIR}/destroy.log" || {
  echo "FAIL: phase 4: the first destroy failed (issues #7874, #9820: a trust store or certificate still counted as in use after its listener's delete)" >&2
  exit 1
}
assert_gone "trust store ${TRUST_STORE} still exists after destroy" \
  aws elbv2 describe-trust-stores --trust-store-arns "${TRUST_STORE}" --region "${REGION}"
assert_gone "server certificate ${STACK_CERT} still exists after destroy" \
  aws iam get-server-certificate --server-certificate-name "${STACK_CERT}"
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
s3_purge_key_versions "${STATE_BUCKET}" "${PROBE_KEY}" all
s3_assert_key_versions_swept "${STATE_BUCKET}" "${PROBE_KEY}" all "orphan probe teardown"
trap - EXIT INT TERM
cleanup
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "stack state teardown"
echo "    OK: nothing left"

echo ""
echo "[verify] PASS — ListenerCertificate and VPNGatewayRoutePropagation deploy, update in place, and delete without touching the listener's default certificate"
