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
STACK="CdkdRtbfabricLinkUpdateExample"
REGION="${AWS_REGION:-us-east-1}"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
fail() { echo "FAIL: $*" >&2; exit 1; }
[ -n "${STATE_BUCKET:-}" ] || fail "STATE_BUCKET required"
[ -f "${LOCAL_DIST}" ] || fail "build dist first"
CDKD_TEST_RUN_ID="$(node -p "require('node:crypto').randomBytes(8).toString('hex')")"
export CDKD_TEST_RUN_ID
NAME="cdkd-rtb-${CDKD_TEST_RUN_ID}"
. ../s3-versions.sh
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
STATE_KEY="${STATE_PREFIX}state.json"
LOCK_KEY="${STATE_PREFIX}lock.json"
JOURNAL_KEY="${STATE_PREFIX}rollback-journal.json"
echo "==> Run ${NAME}"

state() { # logical id
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" | jq -ce --arg id "$1" '.resources[$id]'
}
assert_no_state() {
  local key
  for key in "${STATE_KEY}" "${LOCK_KEY}" "${JOURNAL_KEY}"; do
    assert_gone "${key} exists" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${key}" --region "${REGION}"
  done
}
REQUESTER=""
RESPONDER=""
LINK=""
VPC=""
link() { aws rtbfabric get-link --gateway-id "${REQUESTER}" --link-id "${LINK}" --region "${REGION}" --output json; }

# Find what this run made and the state does not hold: each gateway carries the run's tag.
gateway_of_run() { # requester or responder
  local id ids out
  if ! ids="$(aws rtbfabric "list-$1-gateways" --region "${REGION}" --query 'gatewayIds' --output text 2>&1)"; then
    echo "WARN: cannot list the $1 gateways, so one may still exist: ${ids}" >&2
    return 0
  fi
  for id in ${ids}; do
    if ! out="$(aws rtbfabric "get-$1-gateway" --gateway-id "${id}" --region "${REGION}" --output json 2>&1)"; then
      grep -qF ResourceNotFoundException <<<"${out}" ||
        echo "WARN: cannot read the $1 gateway ${id}, which may be this run's: ${out}" >&2
    elif jq -e --arg r "${CDKD_TEST_RUN_ID}" '.tags.Run == $r and .status != "DELETED"' <<<"${out}" >/dev/null; then
      echo "${id}"
    fi
  done
}
# Only "not found" says that something is gone: a throttled call does not.
delete_when_free() { # what, aws <service> <verb> [args...]: repeat a delete until AWS takes it
  local what="$1" out=""
  shift
  for _ in $(seq 1 90); do
    if out="$("$@" 2>&1)" || grep -qF ResourceNotFoundException <<<"${out}"; then return 0; fi
    sleep 10
  done
  echo "WARN: ${what} may still exist: ${out}" >&2
}
wait_gateway_gone() { # requester or responder, id
  local status=""
  for _ in $(seq 1 90); do
    if status="$(aws rtbfabric "get-$1-gateway" --gateway-id "$2" --region "${REGION}" --query status --output text 2>&1)"; then
      [ "${status}" != DELETED ] || return 0
    elif grep -qF ResourceNotFoundException <<<"${status}"; then
      return 0
    fi
    sleep 10
  done
  echo "WARN: the $1 gateway $2 may still exist: ${status}" >&2
}
live_links() { # gateway
  aws rtbfabric list-links --gateway-id "$1" --region "${REGION}" \
    --query 'links[?status!=`DELETED` && status!=`PENDING_DELETION`].linkId' --output text
}
STARTED=false
cleanup() {
  (
    set +eu
    if [ "${STARTED}" = true ]; then
      case "${CDKD_TEST_RUN_ID}" in
        ????????????????) ;;
        *) echo "WARN: teardown sweep refused for '${CDKD_TEST_RUN_ID}'" >&2; return 1 ;;
      esac
      # A first deploy that failed can leave a state with no resources, which would stop the next run.
      if aws s3api head-object --bucket "${STATE_BUCKET:-}" --key "${STATE_KEY}" --region "${REGION}" >/dev/null 2>&1; then
        node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
          --region "${REGION}" --yes || echo "WARN: state destroy failed" >&2
      fi
      local requester responder id vpc
      requester="$(gateway_of_run requester)"
      responder="$(gateway_of_run responder)"
      # A link refuses its deletion while an update runs, and a gateway while it has a link.
      local owned
      for id in ${requester}; do
        for owned in $(live_links "${id}"); do
          delete_when_free "the link ${owned}" aws rtbfabric delete-link --gateway-id "${id}" --link-id "${owned}" --region "${REGION}"
        done
        delete_when_free "the requester gateway ${id}" aws rtbfabric delete-requester-gateway --gateway-id "${id}" --region "${REGION}"
      done
      for id in ${responder}; do
        for owned in $(live_links "${id}"); do
          delete_when_free "the external link ${owned}" aws rtbfabric delete-inbound-external-link \
            --gateway-id "${id}" --link-id "${owned}" --region "${REGION}"
        done
        delete_when_free "the responder gateway ${id}" aws rtbfabric delete-responder-gateway --gateway-id "${id}" --region "${REGION}"
      done
      for id in ${requester}; do wait_gateway_gone requester "${id}"; done
      for id in ${responder}; do wait_gateway_gone responder "${id}"; done
      for vpc in $(aws ec2 describe-vpcs --filters "Name=tag:Name,Values=${NAME}" --region "${REGION}" \
        --query 'Vpcs[].VpcId' --output text); do
        for id in $(aws ec2 describe-subnets --filters "Name=vpc-id,Values=${vpc}" --region "${REGION}" --query 'Subnets[].SubnetId' --output text); do
          aws ec2 delete-subnet --subnet-id "${id}" --region "${REGION}" || echo "WARN: the subnet ${id} may still exist" >&2
        done
        for id in $(aws ec2 describe-security-groups --filters "Name=vpc-id,Values=${vpc}" --region "${REGION}" \
          --query "SecurityGroups[?GroupName!='default'].GroupId" --output text); do
          aws ec2 delete-security-group --group-id "${id}" --region "${REGION}" || echo "WARN: the security group ${id} may still exist" >&2
        done
        aws ec2 delete-vpc --vpc-id "${vpc}" --region "${REGION}" || echo "WARN: the VPC ${vpc} may still exist" >&2
      done
      # The current state stays for `cdkd state destroy`.
      s3_purge_prefix_versions "${STATE_BUCKET:-}" "${STATE_PREFIX}" noncurrent || true
    fi
  )
}
# EXIT owns teardown, even on interruption; the signal handler only reports it.
interrupted() { echo "Interrupted, cleaning up ${NAME}" >&2; }
trap cleanup EXIT
trap '(exit 130); interrupted; exit 130' INT
trap '(exit 143); interrupted; exit 143' TERM
assert_no_state
[ -d node_modules ] || npm install
# The account's quota is two gateways in a Region, so a run beside another one cannot create its own.
STARTED=true

deploy() {
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" --yes "$@"
}
FILTER='["FilterB",{"openRtbAttribute":{"action":{"noBid":{"noBidReasonCode":1}},"filterConfiguration":[{"criteria":[{"path":"$.id","values":["x"]}]}],"filterType":"INCLUDE","holdbackPercentage":1}}]'
no_bid() { echo "[\"NoBidA\",{\"noBid\":{\"passThroughPercentage\":$1}}]"; }
assert_link() { # modules in order, error and filter rates, Probe tag, whether Dropped is set
  local held
  held="$(link)" || fail "cannot read the link"
  jq -e --argjson modules "$1" --argjson log "$2" --arg probe "$3" --argjson dropped "$4" --arg run "${CDKD_TEST_RUN_ID}" '
    .status == "ACTIVE"
    and [.flowModules[]? | [.name, .moduleParameters]] == $modules
    and (.pendingFlowModules // []) == []
    and [.logSettings.applicationLogs.sampling | .errorLog, .filterLog] == $log
    and (.tags | with_entries(select(.key | startswith("aws:") | not)))
      == ({Run: $run, Probe: $probe} + (if $dropped then {Dropped: "x"} else {} end))' <<<"${held}" >/dev/null ||
    fail "expected modules $1, log $2, Probe=$3, Dropped=$4; AWS holds ${held}"
}
assert_in_place() {
  state Link | jq -e --arg arn "${LINK_ARN}" '.physicalId == $arn and (.unsettledProperties // []) == []' >/dev/null ||
    fail "the link was replaced or left unsettled"
}

inbound_tags() { aws rtbfabric list-tags-for-resource --resource-arn "${INBOUND_ARN}" --region "${REGION}" --output json; }
assert_inbound() { # Probe tag
  local held
  held="$(inbound_tags)" || fail "cannot read the tags of the external link"
  jq -e --arg probe "$1" --arg run "${CDKD_TEST_RUN_ID}" '
    (.tags | with_entries(select(.key | startswith("aws:") | not))) == {Run: $run, Probe: $probe}' <<<"${held}" >/dev/null ||
    fail "expected Probe=$1 on the external link; AWS holds ${held}"
}

unset CDKD_TEST_UPDATE
echo "==> Create the gateways and the link, then accept it"
deploy
LINK_ARN="$(state Link | jq -er '.physicalId')"
state Link | jq -e '.provisionedBy == "cc-api"' >/dev/null || fail "the link is not on Cloud Control"
LINK="${LINK_ARN##*/}"
REQUESTER="$(state Link | jq -er '.properties.GatewayId')"
INBOUND_ARN="$(state Inbound | jq -er '.physicalId')"
RESPONDER="$(state Link | jq -er '.properties.PeerGatewayId')"
VPC="$(state Vpc | jq -er '.physicalId')"
# The responder's side can show the link later than the requester's.
for _ in $(seq 1 30); do
  if out="$(aws rtbfabric accept-link --gateway-id "${RESPONDER}" --link-id "${LINK}" --region "${REGION}" \
    --log-settings '{"applicationLogs":{"sampling":{"errorLog":0,"filterLog":0}}}' 2>&1)"; then
    break
  fi
  grep -qF ResourceNotFoundException <<<"${out}" || fail "cannot accept the link: ${out}"
  sleep 10
done
for _ in $(seq 1 90); do
  STATUS="$(link | jq -r .status)" || fail "cannot read the link"
  [ "${STATUS}" != ACTIVE ] || break
  sleep 10
done
[ "${STATUS}" = ACTIVE ] || fail "the accepted link is still ${STATUS}"
assert_link '[]' '[0,0]' before true
assert_inbound before

update_link() { # phase
  CDKD_TEST_UPDATE="$1" deploy
  assert_in_place
}
echo "==> Add two modules"
update_link modules
assert_link "[$(no_bid 5),${FILTER}]" '[0,0]' before true

echo "==> Take one module out"
update_link shortened
assert_link "[$(no_bid 5)]" '[0,0]' before true

echo "==> Change one tag and drop another, and change a tag of the external link"
CDKD_TEST_UPDATE=tagged deploy
assert_in_place
assert_inbound after
state Inbound | jq -e --arg arn "${INBOUND_ARN}" '.physicalId == $arn' >/dev/null || fail "the external link was replaced"
assert_link "[$(no_bid 5)]" '[0,0]' after false

echo "==> Change the log settings"
update_link settled
assert_link "[$(no_bid 5)]" '[10,5]' after false

echo "==> Tags refused after the modules changed: rollback --revert-failed puts the modules back"
if out="$(CDKD_TEST_UPDATE=tag-fails deploy --no-rollback 2>&1)"; then fail "51 tags were accepted"; fi
[ "$(link | jq -r '[.flowModules[]?.name] | join(",")')" = FilterB ] ||
  fail "the modules did not change before the failure: ${out}"
node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force --revert-failed
assert_in_place
assert_link "[$(no_bid 5)]" '[10,5]' after false

# After the rollback command: the failed create this leaves in the journal would fail that command.
echo "==> A failed deploy puts the modules, the log settings and the tags back"
if out="$(CDKD_TEST_UPDATE=rollback deploy --verbose 2>&1)"; then fail "the refused parameter deployed"; fi
grep -qF 'Failed to create resource Refused' <<<"${out}" || fail "the parameter was not what failed: ${out}"
grep -qF 'Rollback: Link restored successfully' <<<"${out}" || fail "the link was not rolled back: ${out}"
assert_in_place
assert_link "[$(no_bid 5)]" '[10,5]' after false

echo "==> drift --revert puts the log settings, the modules and a tag back"
update_by_hand() { # update-link or update-link-module-flow, args
  aws rtbfabric "$1" --gateway-id "${REQUESTER}" --link-id "${LINK}" --region "${REGION}" "${@:2}" >/dev/null
  for _ in $(seq 1 60); do
    sleep 5
    STATUS="$(link | jq -r .status)" || fail "cannot read the link"
    [ "${STATUS}" != ACTIVE ] || return 0
  done
  fail "the link is still ${STATUS} after a change by hand"
}
update_by_hand update-link --log-settings '{"applicationLogs":{"sampling":{"errorLog":1,"filterLog":1}}}'
update_by_hand update-link-module-flow --modules '[]'
aws rtbfabric tag-resource --resource-arn "${LINK_ARN}" --tags Probe=by-hand --region "${REGION}"
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --stack-region "${REGION}" --revert --yes
assert_in_place
assert_link "[$(no_bid 5)]" '[10,5]' after false

echo "==> Remove the whole module list"
CDKD_TEST_UPDATE=cleared deploy
assert_in_place
assert_link '[]' '[10,5]' after false

echo "==> Change the log settings of a link that declares no modules, which asks Cloud Control first"
out="$(CDKD_TEST_UPDATE=logs deploy --verbose 2>&1)" || fail "the phase logs failed: ${out}"
grep -qF "Link: Cloud Control refused its own read model; updated through the service's API" <<<"${out}" ||
  fail "Cloud Control now updates the link: review service-tag-types.ts"
assert_in_place
assert_link '[]' '[15,5]' after false

echo "==> An update refused before its modules: rollback --revert-failed leaves a module set by hand"
update_by_hand update-link-module-flow \
  --modules '[{"name":"NoBidA","version":"v1","moduleParameters":{"noBid":{"passThroughPercentage":5}}}]'
if out="$(CDKD_TEST_UPDATE=refused deploy --no-rollback 2>&1)"; then fail "an error rate of 101 was accepted"; fi
state Link | jq -e '(.unsettledProperties // []) | index("ModuleConfigurationList") == null' >/dev/null ||
  fail "the modules were sent before the refusal: ${out}"
grep -qF 'Failed to update resource Link' <<<"${out}" || fail "the link was not what failed: ${out}"
assert_link "[$(no_bid 5)]" '[15,5]' after false
out="$(node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force --revert-failed 2>&1)" ||
  fail "the rollback failed: ${out}"
grep -qF 'Rollback: Link reverted successfully' <<<"${out}" || fail "the rollback did not replay the link: ${out}"
assert_in_place
assert_link "[$(no_bid 5)]" '[15,5]' after false

echo "==> Tags refused after a module joined the one set by hand: only that module goes"
if out="$(CDKD_TEST_UPDATE=kept deploy --no-rollback 2>&1)"; then fail "51 tags were accepted"; fi
[ "$(link | jq -r '[.flowModules[]?.name] | sort | join(",")')" = FilterB,NoBidA ] ||
  fail "the modules did not change before the failure: ${out}"
node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force --revert-failed
assert_in_place
assert_link "[$(no_bid 5)]" '[15,5]' after false

echo "==> Change all three in one deploy"
update_link mixed
assert_link "[${FILTER},$(no_bid 7)]" '[20,0]' mixed false

echo "==> Destroy and verify cleanup"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --force
for pair in "requester ${REQUESTER}" "responder ${RESPONDER}"; do
  # A deleted gateway can stay readable for a moment, with its status.
  if out="$(aws rtbfabric "get-${pair%% *}-gateway" --gateway-id "${pair#* }" --region "${REGION}" --query status --output text 2>&1)"; then
    [ "${out}" = DELETED ] || fail "the ${pair%% *} gateway still exists (${out})"
  else
    grep -qF ResourceNotFoundException <<<"${out}" || fail "cannot check the ${pair%% *} gateway: ${out}"
  fi
done
if out="$(link 2>&1)"; then
  jq -e '.status == "DELETED"' <<<"${out}" >/dev/null || fail "the link still exists: ${out}"
else
  grep -qF ResourceNotFoundException <<<"${out}" || fail "cannot check the link: ${out}"
fi
if out="$(aws rtbfabric get-inbound-external-link --gateway-id "${RESPONDER}" --link-id "${INBOUND_ARN##*/}" --region "${REGION}" 2>&1)"; then
  jq -e '.status == "DELETED"' <<<"${out}" >/dev/null || fail "the external link still exists: ${out}"
else
  grep -qF ResourceNotFoundException <<<"${out}" || fail "cannot check the external link: ${out}"
fi
assert_gone "VPC ${VPC} still exists" aws ec2 describe-vpcs --vpc-ids "${VPC}" --region "${REGION}"
assert_no_state
trap - EXIT INT TERM
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "rtbfabric-link-update state teardown"
echo "[verify] PASS — modules added, taken out, changed and cleared, log settings, tags (an external link's too), five rollbacks, a drift revert, and clean destroy"
