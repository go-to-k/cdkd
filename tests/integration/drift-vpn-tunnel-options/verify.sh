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

REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"
export AWS_PAGER="" AWS_CLI_AUTO_PROMPT=off
STACK="CdkdDriftVpnTunnelOptionsExample"

REPO_ROOT="$(git rev-parse --show-toplevel)"
TEST_DIR="${REPO_ROOT}/tests/integration/drift-vpn-tunnel-options"
CLI="node ${REPO_ROOT}/dist/cli.js"

ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
STATE_BUCKET="${STATE_BUCKET:-cdkd-state-${ACCOUNT_ID}}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
echo "[verify] region=${REGION} stack=${STACK}"

echo "[verify] step 1: install + build cdkd"
(cd "${REPO_ROOT}" && pnpm install)
(cd "${REPO_ROOT}" && vp run build)

cd "${TEST_DIR}"
if [ ! -d node_modules ]; then
  vp install
fi
LOG="$(mktemp)"
STATE="$(mktemp)"

cleanup() {
  rc=$?
  rm -f "${LOG:-}" "${STATE:-}"
  if [ "${rc}" -ne 0 ]; then
    echo "[verify] FAIL (exit ${rc}) — attempting destroy to clean up"
    # A connection cannot be deleted while a tunnel is being modified.
    if [ -n "${VPN:-}" ]; then
      for _ in $(seq 1 80); do
        [ "$(read_vpn | jq -r '.VpnConnections[0].State')" = "modifying" ] || break
        sleep 15
      done
    fi
    ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force || true
  fi
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

expect_exit() {
  local want="$1" got=0
  shift
  "$@" >"${LOG}" 2>&1 </dev/null || got=$?
  cat "${LOG}"
  if [ "${got}" -ne "${want}" ]; then
    echo "[verify] FAIL: expected exit ${want}, got ${got}: $*"
    exit 1
  fi
}

id_of() { jq -er --arg id "$1" '.resources[$id].physicalId' "${STATE}"; }

read_vpn() {
  aws ec2 describe-vpn-connections --vpn-connection-ids "${VPN}" --region "${REGION}" --output json </dev/null
}
# The options of the tunnel under test, without its pre-shared key.
read_tunnel() {
  read_vpn | jq -c --arg ip "${TUNNEL_IP}" \
    '.VpnConnections[0].Options.TunnelOptions[] | select(.OutsideIpAddress == $ip) | del(.PreSharedKey)'
}
# A digest, so the key itself is never printed.
key_digest() {
  read_vpn | jq -j --arg ip "${TUNNEL_IP}" \
    '.VpnConnections[0].Options.TunnelOptions[] | select(.OutsideIpAddress == $ip) | .PreSharedKey // "none"' \
    | shasum -a 256 | cut -d' ' -f1
}
# Waits until the connection is available and the tunnel satisfies the jq filter.
wait_tunnel() { # usage: wait_tunnel "<what>" '<jq filter>'
  local state=""
  for _ in $(seq 1 120); do
    state="$(read_vpn | jq -r '.VpnConnections[0].State')"
    if [ "${state}" = "available" ] && read_tunnel | jq -e "$2" >/dev/null; then
      return 0
    fi
    sleep 15
  done
  echo "[verify] FAIL: $1 (state ${state}): $(read_tunnel)"
  exit 1
}

echo "[verify] step 2: cdkd deploy"
${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --require-approval never --yes </dev/null
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${STATE}" --region "${REGION}" --only-show-errors
VPN="$(id_of Vpn)"
VPN_GATEWAY="$(id_of VpnGateway)"
CUSTOMER_GATEWAY="$(id_of CustomerGateway)"
jq -e '.resources.Vpn | .provisionedBy == "cc-api"
  and (.properties | has("VpnTunnelOptionsSpecifications") | not)
  and (.observedProperties.VpnTunnelOptionsSpecifications | length == 2)
  and ([.observedProperties.VpnTunnelOptionsSpecifications[] | has("StartupAction")] | any | not)' "${STATE}" >/dev/null \
  || { echo "[verify] FAIL: the record holds a tunnel option already, so the revert arm proves nothing"; exit 1; }
TUNNEL_IP="$(read_vpn | jq -er '.VpnConnections[0].Options.TunnelOptions[0].OutsideIpAddress')"
CIDR="$(read_tunnel | jq -er .TunnelInsideCidr)"
KEY_DIGEST="$(key_digest)"

echo "[verify] step 3: cdkd drift is clean after the deploy"
expect_exit 0 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}"

echo "[verify] step 4: change every option of one tunnel outside cdkd (about 10 minutes)"
aws ec2 modify-vpn-tunnel-options --vpn-connection-id "${VPN}" --region "${REGION}" \
  --vpn-tunnel-outside-ip-address "${TUNNEL_IP}" --tunnel-options '{
    "DPDTimeoutAction": "restart",
    "DPDTimeoutSeconds": 45,
    "EnableTunnelLifecycleControl": true,
    "IKEVersions": [{"Value": "ikev2"}],
    "Phase1DHGroupNumbers": [{"Value": 14}],
    "Phase1EncryptionAlgorithms": [{"Value": "AES256"}],
    "Phase1IntegrityAlgorithms": [{"Value": "SHA2-256"}],
    "Phase1LifetimeSeconds": 14400,
    "Phase2DHGroupNumbers": [{"Value": 14}],
    "Phase2EncryptionAlgorithms": [{"Value": "AES256"}],
    "Phase2IntegrityAlgorithms": [{"Value": "SHA2-256"}],
    "Phase2LifetimeSeconds": 1800,
    "RekeyFuzzPercentage": 50,
    "RekeyMarginTimeSeconds": 100,
    "ReplayWindowSize": 512,
    "StartupAction": "start"
  }' </dev/null >/dev/null
wait_tunnel "the out-of-band options are not live" '
  .DpdTimeoutAction == "restart" and .DpdTimeoutSeconds == 45 and .StartupAction == "start"
  and .EnableTunnelLifecycleControl == true and .ReplayWindowSize == 512
  and .Phase1LifetimeSeconds == 14400 and .Phase2LifetimeSeconds == 1800
  and .RekeyFuzzPercentage == 50 and .RekeyMarginTimeSeconds == 100
  and [.IkeVersions[].Value] == ["ikev2"] and [.Phase1DHGroupNumbers[].Value] == [14]'

echo "[verify] step 5: cdkd drift reports the connection"
expect_exit 1 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}"
for needle in "Vpn (AWS::EC2::VPNConnection)" "VpnTunnelOptionsSpecifications" "StartupAction"; do
  grep -qF "${needle}" "${LOG}" || { echo "[verify] FAIL: drift did not report ${needle}"; exit 1; }
done

echo "[verify] step 6: cdkd drift --revert puts every option back (about 10 minutes)"
expect_exit 0 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}" --revert --yes
if grep -qE "not applied by AWS —|AWS update failed|not reverted —" "${LOG}"; then
  echo "[verify] FAIL: the revert was not applied"
  exit 1
fi
wait_tunnel "an option was not put back" '
  .DpdTimeoutAction == "clear" and .DpdTimeoutSeconds == 30 and .StartupAction == "add"
  and .EnableTunnelLifecycleControl != true and .ReplayWindowSize == 1024
  and .Phase1LifetimeSeconds == 28800 and .Phase2LifetimeSeconds == 3600
  and .RekeyFuzzPercentage == 100 and .RekeyMarginTimeSeconds == 270
  and ([.IkeVersions[].Value] | sort) == ["ikev1", "ikev2"]
  and ([.Phase1DHGroupNumbers[].Value] | sort) == [2, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24]
  and ([.Phase2DHGroupNumbers[].Value] | sort) == [2, 5, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24]
  and ([.Phase1EncryptionAlgorithms, .Phase2EncryptionAlgorithms | map(.Value) | sort] | unique)
    == [["AES128", "AES128-GCM-16", "AES256", "AES256-GCM-16"]]
  and ([.Phase1IntegrityAlgorithms, .Phase2IntegrityAlgorithms | map(.Value) | sort] | unique)
    == [["SHA1", "SHA2-256", "SHA2-384", "SHA2-512"]]'
[ "$(read_tunnel | jq -r .TunnelInsideCidr)" = "${CIDR}" ] \
  || { echo "[verify] FAIL: the revert changed the inside CIDR"; exit 1; }
[ "$(key_digest)" = "${KEY_DIGEST}" ] \
  || { echo "[verify] FAIL: the revert changed the pre-shared key"; exit 1; }

echo "[verify] step 7: cdkd drift is clean with the defaults read back"
expect_exit 0 ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}"

echo "[verify] step 8: cdkd destroy"
${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force </dev/null
LEFT="$(aws ec2 describe-vpn-connections --region "${REGION}" \
  --filters "Name=vpn-connection-id,Values=${VPN}" "Name=state,Values=pending,available,modifying" \
  --query 'VpnConnections[].VpnConnectionId' --output text </dev/null)"
LEFT+="$(aws ec2 describe-vpn-gateways --region "${REGION}" \
  --filters "Name=vpn-gateway-id,Values=${VPN_GATEWAY}" "Name=state,Values=pending,available" \
  --query 'VpnGateways[].VpnGatewayId' --output text </dev/null)"
LEFT+="$(aws ec2 describe-customer-gateways --region "${REGION}" \
  --filters "Name=customer-gateway-id,Values=${CUSTOMER_GATEWAY}" "Name=state,Values=pending,available" \
  --query 'CustomerGateways[].CustomerGatewayId' --output text </dev/null)"
if [ -n "${LEFT}" ]; then
  echo "[verify] FAIL: left after the destroy: ${LEFT}"
  exit 1
fi
assert_gone "state.json survived the destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

trap - EXIT INT TERM
rm -f "${LOG}" "${STATE}"
echo "[verify] PASS"
