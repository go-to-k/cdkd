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

STACK="CdkdEmrClusterExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
CLUSTER_NAME="cdkd-integ-emr"
CLEANUP_TAG_KEY="cdkd-integ"
CLEANUP_TAG_VALUE="emr-cluster"
# Must match SESSION_LOG_GROUP_NAME in lib/emr-cluster-stack.ts.
SESSION_LOG_GROUP="/cdkd-integ/emr-cluster/session"
REMOVAL_NEEDLE="(AWS::EMR::Cluster): property StepConcurrencyLevel was removed from the template and keeps its current AWS value, as CloudFormation leaves it"
REMOVAL_SENTINEL="ModifyCluster keeps a setting it is not sent"
# Keep `${}`-free: `grep -rlF` must find it in src/cli/commands/import/pending-changes.ts.
IMPORT_RECORDED_NEEDLE="State records AWS's values for those properties"
SHARED_REMOVAL_CLAIM="(CloudFormation would reset it to its default)"
PHASE2_LOG=""
PHASE2B_LOG=""
IMPORT_LOG=""
JOURNAL_KEY="cdkd/${STACK}/${REGION}/rollback-journal.json"
FF_LOG=""
P3C_LOG=""
P3D_LOG=""
DENY_ROLE="cdkd-emr-ff-deny-$(date +%s)-$$"
DENY_POLICY_NAME="cdkd-emr-ff-deny"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

# The AWS CLI has no `aws emr list-instance-groups` command (it removes it), so read instance
# groups through the SDK.
REPO_ROOT="${PWD}/../../.."
list_instance_groups_json() { # $1 = cluster id -> JSON array of InstanceGroups
  ( cd "${REPO_ROOT}" && REGION="${REGION}" node --input-type=module -e "
import { EMRClient, ListInstanceGroupsCommand } from '@aws-sdk/client-emr';
const client = new EMRClient({ region: process.env.REGION });
const groups = [];
let marker;
// Follow Marker for parity with the provider's own paginated listInstanceGroups
// — a partial first page would silently satisfy the assertions below.
do {
  const res = await client.send(
    new ListInstanceGroupsCommand({ ClusterId: process.argv[1], Marker: marker })
  );
  groups.push(...(res.InstanceGroups ?? []));
  marker = res.Marker;
} while (marker);
process.stdout.write(JSON.stringify(groups));
" "$1" ) || return 1
}

strict_active_tagged_cluster_ids() {
  local ids id tags
  ids="$(aws emr list-clusters --active --region "${REGION}" \
    --query "Clusters[?Name=='${CLUSTER_NAME}'].Id" --output text)" || return 1
  ids="$(printf '%s' "${ids}" | tr '\t' '\n' | sed '/^$/d')"
  for id in ${ids}; do
    tags="$(aws emr describe-cluster --cluster-id "${id}" --region "${REGION}" \
      --query "Cluster.Tags[?Key=='${CLEANUP_TAG_KEY}' && Value=='${CLEANUP_TAG_VALUE}']" \
      --output text)" || return 1
    if grep -q . <<<"${tags}"; then
      echo "${id}"
    fi
  done
}

active_tagged_cluster_ids() {
  strict_active_tagged_cluster_ids 2>/dev/null || true
}

strict_cluster_state() {
  aws emr describe-cluster --cluster-id "$1" --region "${REGION}" \
    --query 'Cluster.Status.State' --output text
}

# A DescribeCluster failure must not read as TERMINATED, or cleanup tears down the VPC under a
# live cluster.
wait_cluster_terminated() {
  local id="$1"
  local deadline=$((SECONDS + 1800))
  local st rc
  while [ ${SECONDS} -lt ${deadline} ]; do
    st="$(strict_cluster_state "${id}" 2>/dev/null)" && rc=0 || rc=$?
    if [ ${rc} -ne 0 ]; then
      if ! strict_active_tagged_cluster_ids 2>/dev/null | grep -qx "${id}"; then
        return 0
      fi
    elif [ "${st}" = "TERMINATED" ] || [ "${st}" = "TERMINATED_WITH_ERRORS" ]; then
      return 0
    fi
    sleep 15
  done
  return 1
}

delete_deny_role() { # usage: delete_deny_role <role-name>
  (
    set +eu
    aws iam delete-role-policy --role-name "$1" --policy-name "${DENY_POLICY_NAME}" >/dev/null 2>&1
    if aws iam delete-role --role-name "$1" >/dev/null 2>&1; then
      echo "    deleted deny role $1"
    elif aws iam get-role --role-name "$1" >/dev/null 2>&1; then
      echo "    WARN: could not delete role $1; delete it by hand" >&2
    fi
  )
}

# Older than 2h means the trust policy has expired, so a concurrent run's live role is never
# deleted.
sweep_stale_deny_roles() {
  (
    set +eu
    cutoff="$(node -e 'process.stdout.write(new Date(Date.now()-2*3600e3).toISOString().slice(0,19))')"
    aws iam list-roles \
      --query "Roles[?starts_with(RoleName, 'cdkd-emr-ff-deny-')].[RoleName,CreateDate]" \
      --output text 2>/dev/null | while read -r r created; do
      [ -z "${r}" ] || [ "${r}" = "None" ] && continue
      [[ "${created:0:19}" < "${cutoff}" ]] || continue
      tagged="$(aws iam list-role-tags --role-name "${r}" \
        --query "Tags[?Key=='cdkd-integ' && Value=='emr-cluster'] | length(@)" --output text 2>/dev/null)"
      [ "${tagged}" = "1" ] || continue
      delete_deny_role "${r}"
    done
  )
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  [ -n "${PHASE2_LOG:-}" ] && rm -f "${PHASE2_LOG}"
  [ -n "${PHASE2B_LOG:-}" ] && rm -f "${PHASE2B_LOG}"
  [ -n "${PHASE2C_LOG:-}" ] && rm -f "${PHASE2C_LOG}"
  [ -n "${IMPORT_LOG:-}" ] && rm -f "${IMPORT_LOG}"
  [ -n "${FF_LOG:-}" ] && rm -f "${FF_LOG}"
  [ -n "${P3C_LOG:-}" ] && rm -f "${P3C_LOG}"
  [ -n "${P3D_LOG:-}" ] && rm -f "${P3D_LOG}"
  [ -n "${P3H_LOG:-}" ] && rm -f "${P3H_LOG}"
  delete_deny_role "${DENY_ROLE}"
  # Sweep clusters before `state destroy`: Phase 3 can leave one live but untracked, whose ENIs
  # would block the VPC delete.
  cluster_wait_failed=false
  for cid in $(active_tagged_cluster_ids); do
    echo "    terminating leftover EMR cluster ${cid}"
    aws emr modify-cluster-attributes --cluster-id "${cid}" --no-termination-protected \
      --region "${REGION}" >/dev/null 2>&1
    aws emr terminate-clusters --cluster-ids "${cid}" --region "${REGION}" >/dev/null 2>&1
    if ! wait_cluster_terminated "${cid}"; then
      cluster_wait_failed=true
      echo "    WARNING: could not confirm EMR cluster ${cid} reached TERMINATED" >&2
      echo "             (timed out, or DescribeCluster kept failing)" >&2
    fi
  done

  state_destroy_ok=true
  if [ -f "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
      --stack-region "${REGION}" --yes >/dev/null 2>&1 || state_destroy_ok=false
  fi

  if [ "${cluster_wait_failed}" = "true" ]; then
    echo "    WARNING: skipping the VPC sweep — a cluster may still be running." >&2
    echo "             Re-run verify.sh (its pre-run cleanup retries) or check:" >&2
    echo "             aws emr list-clusters --active --region ${REGION}" >&2
  else
  for vpcid in $(aws ec2 describe-vpcs --region "${REGION}" \
    --filters "Name=tag:Name,Values=${STACK}/Vpc" \
    --query 'Vpcs[].VpcId' --output text 2>/dev/null); do
    echo "    deleting leftover VPC ${vpcid}"
    # EMR-created SGs reference each other: revoke all rules before deleting, or
    # DependencyViolation orphans the VPC.
    sgs="$(aws ec2 describe-security-groups --region "${REGION}" \
      --filters "Name=vpc-id,Values=${vpcid}" \
      --query "SecurityGroups[?GroupName!='default'].GroupId" --output text 2>/dev/null)"
    for sg in ${sgs}; do
      ingress="$(aws ec2 describe-security-groups --region "${REGION}" --group-ids "${sg}" \
        --query 'SecurityGroups[0].IpPermissions' --output json 2>/dev/null)"
      [ -n "${ingress}" ] && [ "${ingress}" != "[]" ] && \
        aws ec2 revoke-security-group-ingress --region "${REGION}" --group-id "${sg}" \
          --ip-permissions "${ingress}" >/dev/null 2>&1
      egress="$(aws ec2 describe-security-groups --region "${REGION}" --group-ids "${sg}" \
        --query 'SecurityGroups[0].IpPermissionsEgress' --output json 2>/dev/null)"
      [ -n "${egress}" ] && [ "${egress}" != "[]" ] && \
        aws ec2 revoke-security-group-egress --region "${REGION}" --group-id "${sg}" \
          --ip-permissions "${egress}" >/dev/null 2>&1
    done
    for sg in ${sgs}; do
      aws ec2 delete-security-group --group-id "${sg}" --region "${REGION}" >/dev/null 2>&1
    done
    for subnet in $(aws ec2 describe-subnets --region "${REGION}" \
      --filters "Name=vpc-id,Values=${vpcid}" --query 'Subnets[].SubnetId' --output text 2>/dev/null); do
      aws ec2 delete-subnet --subnet-id "${subnet}" --region "${REGION}" >/dev/null 2>&1
    done
    for rt in $(aws ec2 describe-route-tables --region "${REGION}" \
      --filters "Name=vpc-id,Values=${vpcid}" \
      --query 'RouteTables[?Associations[0].Main!=`true`].RouteTableId' --output text 2>/dev/null); do
      aws ec2 delete-route-table --route-table-id "${rt}" --region "${REGION}" >/dev/null 2>&1
    done
    for igw in $(aws ec2 describe-internet-gateways --region "${REGION}" \
      --filters "Name=attachment.vpc-id,Values=${vpcid}" \
      --query 'InternetGateways[].InternetGatewayId' --output text 2>/dev/null); do
      aws ec2 detach-internet-gateway --internet-gateway-id "${igw}" --vpc-id "${vpcid}" \
        --region "${REGION}" >/dev/null 2>&1
      aws ec2 delete-internet-gateway --internet-gateway-id "${igw}" --region "${REGION}" >/dev/null 2>&1
    done
    aws ec2 delete-vpc --vpc-id "${vpcid}" --region "${REGION}" >/dev/null 2>&1
  done
  fi

  if [ "${cluster_wait_failed}" != "true" ]; then
    aws logs delete-log-group --log-group-name "${SESSION_LOG_GROUP}" \
      --region "${REGION}" >/dev/null 2>&1
  fi

  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi

  # state.json may be the only record of leaks (IAM roles are not swept here): delete it only
  # after a confirmed clean teardown.
  if [ -n "${STATE_BUCKET:-}" ]; then
    if [ "${state_destroy_ok}" = "true" ] && [ "${cluster_wait_failed}" != "true" ]; then
      aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    elif ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"; then
      echo "    WARNING: leaving ${STATE_KEY} in place — teardown was not confirmed clean." >&2
      echo "             It is the only record of what may have leaked. Inspect with:" >&2
      echo "             aws s3 cp s3://${STATE_BUCKET}/${STATE_KEY} -" >&2
    fi
  fi
  set -eu
}

# Exit explicitly: a bare `trap cleanup INT` resumes the script and can report PASS for a killed
# run.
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
sweep_stale_deny_roles

state_json() {
  node "${LOCAL_DIST}" state show "${STACK}" --state-bucket "${STATE_BUCKET}" \
    --stack-region "${REGION}" --json 2>/dev/null
}

output_value() {
  state_json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);process.stdout.write((j.state.outputs&&j.state.outputs[process.argv[1]])||"")})' "$1"
}

# Pass values from AWS through `args`; never splice them into the code.
state_query() {
  state_json | node -e '
let s = "";
process.stdin.on("data", (d) => (s += d)).on("end", () => {
  if (s.trim() === "") {
    process.stderr.write(
      "state_query: cdkd state show returned nothing — the state record is missing " +
      "or the AWS call failed (expression: " + process.argv[1] + ")\n"
    );
    process.exit(1);
  }
  let st;
  try {
    st = JSON.parse(s).state;
  } catch {
    process.stderr.write("state_query: could not parse state show output as JSON\n");
    process.exit(1);
  }
  const v = new Function("st", "args", "return (" + process.argv[1] + ");")(st, process.argv.slice(2));
  process.stdout.write(v === undefined || v === null ? "" : String(v));
});' "$@"
}

cluster_logical_id() {
  state_query 'Object.keys(st.resources).find((k) => st.resources[k].resourceType === "AWS::EMR::Cluster" && !k.startsWith("SessionCluster")) || ""'
}

echo "==> Phase 1: deploy single-node EMR cluster (this takes ~5-15 min)"
env -u CDKD_TEST_UPDATE -u CDKD_TEST_REMOVAL node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

CID_P1="$(output_value ClusterId)"
DNS_OUT="$(output_value MasterPublicDns)"
if [ -z "${CID_P1}" ]; then
  echo "FAIL: ClusterId output missing from cdkd state after Phase 1" >&2
  exit 1
fi
echo "    cluster id: ${CID_P1}"

read -r STATE_P1 STEP_P1 DNS_AWS <<EOF
$(aws emr describe-cluster --cluster-id "${CID_P1}" --region "${REGION}" \
  --query 'Cluster.[Status.State,StepConcurrencyLevel,MasterPublicDnsName]' \
  --output text)
EOF

if [ "${STATE_P1}" != "WAITING" ] && [ "${STATE_P1}" != "RUNNING" ]; then
  echo "FAIL: Phase 1 expected cluster state WAITING/RUNNING, got '${STATE_P1}'" >&2
  exit 1
fi
echo "    cluster is ${STATE_P1}"

if [ "${STEP_P1}" != "1" ]; then
  echo "FAIL: Phase 1 expected StepConcurrencyLevel 1, got '${STEP_P1}'" >&2
  exit 1
fi
IDLE_P1="$(aws emr get-auto-termination-policy --cluster-id "${CID_P1}" --region "${REGION}" \
  --query 'AutoTerminationPolicy.IdleTimeout' --output text 2>/dev/null)"
if [ "${IDLE_P1}" != "3600" ]; then
  echo "FAIL: Phase 1 expected AutoTerminationPolicy IdleTimeout 3600, got '${IDLE_P1}'" >&2
  exit 1
fi
echo "    baseline StepConcurrencyLevel=1, AutoTerminationPolicy IdleTimeout=3600"

atp_drift_paths() {
  local out err rc=0
  err="$(mktemp)"
  out="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json 2>"${err}")" || rc=$?
  if [ "${rc}" -ne 0 ] && [ "${rc}" -ne 1 ]; then
    echo "FAIL [6854]: cdkd drift exited ${rc}" >&2
    cat "${err}" >&2
    return 1
  fi
  printf '%s' "${out}" | jq -c --arg id "$(cluster_logical_id)" \
    '[.[].drifted[] | select(.logicalId == $id) | .changes[].path | select(test("^AutoTerminationPolicy"))]'
}
echo "==> Phase 1a: out-of-band AutoTerminationPolicy change is drift (#6854)"
ATP_BEFORE="$(atp_drift_paths)" || exit 1
if [ "${ATP_BEFORE}" != "[]" ]; then
  echo "FAIL [6854]: AutoTerminationPolicy reported as drift on the freshly-deployed cluster: ${ATP_BEFORE}" >&2
  exit 1
fi
aws emr put-auto-termination-policy --cluster-id "${CID_P1}" --region "${REGION}" \
  --auto-termination-policy IdleTimeout=5400
ATP_AFTER="$(atp_drift_paths)" || exit 1
if [ "${ATP_AFTER}" != '["AutoTerminationPolicy.IdleTimeout"]' ]; then
  echo "FAIL [6854]: expected drift at AutoTerminationPolicy.IdleTimeout after the out-of-band change, got ${ATP_AFTER}" >&2
  exit 1
fi
aws emr put-auto-termination-policy --cluster-id "${CID_P1}" --region "${REGION}" \
  --auto-termination-policy IdleTimeout=3600
ATP_RESTORED="$(atp_drift_paths)" || exit 1
if [ "${ATP_RESTORED}" != "[]" ]; then
  echo "FAIL [6854]: AutoTerminationPolicy still reported after restoring IdleTimeout 3600: ${ATP_RESTORED}" >&2
  exit 1
fi
echo "    out-of-band IdleTimeout 5400 reported at AutoTerminationPolicy.IdleTimeout; clean once restored"

if [ -z "${DNS_OUT}" ] || [ "${DNS_OUT}" != "${DNS_AWS}" ]; then
  echo "FAIL: MasterPublicDns output '${DNS_OUT}' does not match AWS MasterPublicDnsName '${DNS_AWS}'" >&2
  exit 1
fi
echo "    Fn::GetAtt MasterPublicDNS matches AWS (${DNS_OUT})"

ENV_TAG_P1="$(aws emr describe-cluster --cluster-id "${CID_P1}" --region "${REGION}" \
  --query "Cluster.Tags[?Key=='env'].Value | [0]" --output text)"
DROPME_P1="$(aws emr describe-cluster --cluster-id "${CID_P1}" --region "${REGION}" \
  --query "Cluster.Tags[?Key=='dropme'].Value | [0]" --output text)"
if [ "${ENV_TAG_P1}" != "test" ] || [ "${DROPME_P1}" != "yes" ]; then
  echo "FAIL: Phase 1 expected tags env=test dropme=yes, got env='${ENV_TAG_P1}' dropme='${DROPME_P1}'" >&2
  exit 1
fi
echo "    baseline tags reached AWS (env=test, dropme=yes)"

PROVISIONED_BY="$(state_query 'st.resources["'"$(cluster_logical_id)"'"]?.provisionedBy')"
if [ "${PROVISIONED_BY}" != "sdk" ]; then
  echo "FAIL: expected EMR cluster provisionedBy=sdk, got '${PROVISIONED_BY}'" >&2
  exit 1
fi
echo "    cluster routed via SDK provider (provisionedBy=sdk)"

SESSION_CID="$(output_value SessionClusterId)"
if [ -z "${SESSION_CID}" ]; then
  echo "FAIL [5824]: SessionClusterId output missing from cdkd state after Phase 1" >&2
  exit 1
fi
SESSION_LID="$(state_query 'Object.keys(st.resources).find((k) => st.resources[k].physicalId === args[0]) || ""' "${SESSION_CID}")"
SESSION_PROV="$(state_query 'st.resources["'"${SESSION_LID}"'"]?.provisionedBy')"
if [ -z "${SESSION_LID}" ] || [ "${SESSION_PROV}" != "sdk" ]; then
  echo "FAIL [5824]: SessionCluster ${SESSION_CID} expected provisionedBy=sdk, got row '${SESSION_LID}' provisionedBy '${SESSION_PROV}'" >&2
  exit 1
fi
SESSION_JSON="$(aws emr describe-cluster --cluster-id "${SESSION_CID}" --region "${REGION}" \
  --query 'Cluster.{state: Status.State, session: SessionEnabled, autoTerminate: AutoTerminate, cw: MonitoringConfiguration.CloudWatchLogConfiguration}' \
  --output json)" || { echo "FAIL [5824]: describe-cluster ${SESSION_CID} failed" >&2; exit 1; }
echo "    SessionCluster ${SESSION_CID}: ${SESSION_JSON}"
SESSION_CHECK="$(node -e '
const c = JSON.parse(process.argv[1]);
const cw = c.cw || {};
const lt = cw.LogTypes || {};
const bad = [];
if (c.state !== "WAITING" && c.state !== "RUNNING") bad.push(`state ${c.state}`);
if (c.session !== true) bad.push(`SessionEnabled ${c.session}`);
if (c.autoTerminate !== false) bad.push(`AutoTerminate ${c.autoTerminate} with KeepJobFlowAliveWhenNoSteps undeclared, expected false (#9002)`);
if (cw.Enabled !== true) bad.push(`CloudWatchLogConfiguration.Enabled ${cw.Enabled}`);
if (cw.LogGroupName !== process.argv[2]) bad.push(`LogGroupName ${cw.LogGroupName}`);
if (cw.LogStreamNamePrefix !== "cdkd-integ") bad.push(`LogStreamNamePrefix ${cw.LogStreamNamePrefix}`);
const types = Object.keys(lt).sort().join(",");
const step = (lt.STEP_LOGS || []).slice().sort().join(",");
if (types !== "STEP_LOGS" || step !== "STDERR") bad.push(`LogTypes ${JSON.stringify(lt)}`);
process.stdout.write(bad.join("; "));
' "${SESSION_JSON}" "${SESSION_LOG_GROUP}")" || { echo "FAIL [5824]: could not parse describe-cluster output" >&2; exit 1; }
if [ -n "${SESSION_CHECK}" ]; then
  echo "FAIL [5824]: SessionCluster is not as the template asks: ${SESSION_CHECK}" >&2
  exit 1
fi
echo "    SessionEnabled=true, the CloudWatch log configuration and AutoTerminate=false (undeclared) reached AWS; provisionedBy=sdk"

TOP_CFG="$(aws emr describe-cluster --cluster-id "${CID_P1}" --region "${REGION}" \
  --query "Cluster.Configurations[?Classification=='core-site'].Properties.\"cdkd.integ.marker\" | [0]" \
  --output text)"
if [ "${TOP_CFG}" != "top-level" ]; then
  echo "FAIL: top-level Configurations core-site 'cdkd.integ.marker' is '${TOP_CFG}', expected 'top-level' (issue #1383 NOT closed)" >&2
  aws emr describe-cluster --cluster-id "${CID_P1}" --region "${REGION}" --query 'Cluster.Configurations' >&2
  exit 1
fi
NESTED_CFG="$(aws emr describe-cluster --cluster-id "${CID_P1}" --region "${REGION}" \
  --query "Cluster.Configurations[?Classification=='hadoop-env'].Configurations[0].Properties.CDKD_INTEG_NESTED | [0]" \
  --output text)"
if [ "${NESTED_CFG}" != "yes" ]; then
  echo "FAIL: NESTED Configurations hadoop-env/export CDKD_INTEG_NESTED is '${NESTED_CFG}', expected 'yes' (recursive rename NOT applied)" >&2
  aws emr describe-cluster --cluster-id "${CID_P1}" --region "${REGION}" --query 'Cluster.Configurations' >&2
  exit 1
fi
echo "    top-level + NESTED ConfigurationProperties reached AWS (issue #1383 closed)"

GROUPS_JSON="$(list_instance_groups_json "${CID_P1}")"
GROUP_CFG="$(printf '%s' "${GROUPS_JSON}" | jq -r '
  [ .[] | select(.InstanceGroupType == "MASTER")
        | .Configurations[]? | select(.Classification == "core-site")
        | .Properties["cdkd.integ.marker"] ] | first // empty')"
if [ "${GROUP_CFG}" != "master-group" ]; then
  echo "FAIL: master instance-group Configurations 'cdkd.integ.marker' is '${GROUP_CFG}', expected 'master-group' (per-group rename NOT applied)" >&2
  echo "      raw groups: ${GROUPS_JSON}" >&2
  exit 1
fi
echo "    per-instance-group ConfigurationProperties reached AWS"

STEP_PROP="$(aws emr list-steps --cluster-id "${CID_P1}" --region "${REGION}" \
  --query "Steps[?Name=='cdkd-integ-step'].Config.Properties.\"cdkd.integ.step\" | [0]" \
  --output text)"
if [ "${STEP_PROP}" != "yes" ]; then
  echo "FAIL: step Properties 'cdkd.integ.step' is '${STEP_PROP}', expected 'yes' (StepProperties rename NOT applied)" >&2
  aws emr list-steps --cluster-id "${CID_P1}" --region "${REGION}" --query 'Steps[].Config' >&2
  exit 1
fi
echo "    HadoopJarStep StepProperties reached AWS"

read_back_drift_paths() { # usage: read_back_drift_paths <logical-id>
  local out err rc=0
  err="$(mktemp)"
  out="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json 2>"${err}")" || rc=$?
  if [ "${rc}" -ne 0 ] && [ "${rc}" -ne 1 ]; then
    echo "FAIL [8448]: cdkd drift exited ${rc}" >&2
    cat "${err}" >&2
    rm -f "${err}"
    return 1
  fi
  rm -f "${err}"
  printf '%s' "${out}" | jq -c --arg id "$1" \
    '[.[].drifted[] | select(.logicalId == $id) | .changes[].path
      | select(test("^(Instances|Configurations|Applications|KerberosAttributes|PlacementGroupConfigs|MonitoringConfiguration|SessionEnabled|Steps|BootstrapActions)(\\.|$)"))]'
}
master_group_id() { # usage: master_group_id <cluster-id>
  list_instance_groups_json "$1" | jq -r '[.[] | select(.InstanceGroupType == "MASTER") | .Id] | first // empty'
}
set_master_marker() { # usage: set_master_marker <cluster-id> <marker>; waits until EMR applied it
  local cid="$1" ig version applied state i
  ig="$(master_group_id "${cid}")"
  [ -n "${ig}" ] || { echo "FAIL [8448]: no MASTER instance group on ${cid}" >&2; return 1; }
  aws emr modify-instance-groups --cluster-id "${cid}" --region "${REGION}" --instance-groups \
    "[{\"InstanceGroupId\":\"${ig}\",\"Configurations\":[{\"Classification\":\"core-site\",\"Properties\":{\"cdkd.integ.marker\":\"$2\"}}]}]" \
    || { echo "FAIL [8448]: modify-instance-groups on ${ig} failed" >&2; return 1; }
  for i in $(seq 1 45); do
    read -r state version applied <<<"$(list_instance_groups_json "${cid}" | jq -r \
      '[.[] | select(.InstanceGroupType == "MASTER")] | first | "\(.Status.State) \(.ConfigurationsVersion) \(.LastSuccessfullyAppliedConfigurationsVersion)"')"
    if [ "${state}" = "RUNNING" ] && [ "${version}" = "${applied}" ]; then return 0; fi
    sleep 20
  done
  echo "FAIL [8448]: master group ${ig} reconfiguration did not settle (state ${state}, version ${version}, applied ${applied})" >&2
  return 1
}
echo "==> Phase 1b: members the reads return are compared (#8448)"
for lid in "$(cluster_logical_id)" "${SESSION_LID}"; do
  RB_BEFORE="$(read_back_drift_paths "${lid}")" || exit 1
  if [ "${RB_BEFORE}" != "[]" ]; then
    echo "FAIL [8448]: ${lid} reports drift on the freshly-deployed cluster: ${RB_BEFORE}" >&2
    exit 1
  fi
done
aws emr add-steps --cluster-id "${CID_P1}" --region "${REGION}" --steps \
  'Type=CUSTOM_JAR,Name=cdkd-integ-step,ActionOnFailure=CONTINUE,Jar=command-runner.jar,Args=[echo,cdkd-integ-8510-later]' \
  >/dev/null || { echo "FAIL [8510]: add-steps on ${CID_P1} failed" >&2; exit 1; }
set_master_marker "${CID_P1}" "oob-8448" || exit 1
RB_AFTER="$(read_back_drift_paths "$(cluster_logical_id)")" || exit 1
if [ "${RB_AFTER}" != '["Instances.MasterInstanceGroup.Configurations"]' ]; then
  echo "FAIL [8448]: expected drift at Instances.MasterInstanceGroup.Configurations after the out-of-band reconfiguration, got ${RB_AFTER}" >&2
  exit 1
fi
RB_REVERT_LOG="$(mktemp)"
RB_REVERT_RC=0
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --revert --yes >"${RB_REVERT_LOG}" 2>&1 || RB_REVERT_RC=$?
RB_REVERT_PLAIN="$(sed 's/\x1b\[[0-9;]*m//g' "${RB_REVERT_LOG}")"
rm -f "${RB_REVERT_LOG}"
if [ "${RB_REVERT_RC}" -eq 0 ] || ! grep -qF "Instances.MasterInstanceGroup" <<<"${RB_REVERT_PLAIN}"; then
  echo "FAIL [8448]: the revert of a master-group configuration was not refused naming Instances.MasterInstanceGroup (exit ${RB_REVERT_RC})" >&2
  printf '%s\n' "${RB_REVERT_PLAIN}" >&2
  exit 1
fi
RB_LIVE="$(list_instance_groups_json "${CID_P1}" | jq -r '[.[] | select(.InstanceGroupType == "MASTER")
  | .Configurations[]? | select(.Classification == "core-site") | .Properties["cdkd.integ.marker"]] | first // empty')"
if [ "${RB_LIVE}" != "oob-8448" ]; then
  echo "FAIL [8448]: the refused revert changed the master group's configurations (marker '${RB_LIVE}')" >&2
  exit 1
fi
set_master_marker "${CID_P1}" "master-group" || exit 1
RB_RESTORED="$(read_back_drift_paths "$(cluster_logical_id)")" || exit 1
if [ "${RB_RESTORED}" != "[]" ]; then
  echo "FAIL [8448]: drift still reported after restoring the master group's configurations: ${RB_RESTORED}" >&2
  exit 1
fi
echo "    clean after deploy; out-of-band reconfiguration reported at Instances.MasterInstanceGroup.Configurations (a later step under the declared step's name not reported), its revert refused before any write; clean once restored"

# An older cdkd left such a cluster set to end after its last step (#9002). The step holds it open.
aws emr add-steps --cluster-id "${SESSION_CID}" --region "${REGION}" --steps \
  'Type=CUSTOM_JAR,Name=cdkd-integ-hold,ActionOnFailure=CONTINUE,Jar=command-runner.jar,Args=[sleep,900]' \
  >/dev/null || { echo "FAIL [#9002]: add-steps on ${SESSION_CID} failed" >&2; exit 1; }
aws emr modify-cluster-attributes --cluster-id "${SESSION_CID}" --region "${REGION}" --auto-terminate >/dev/null \
  || { echo "FAIL [#9002]: could not turn auto-termination on for ${SESSION_CID}" >&2; exit 1; }
SESSION_AT_BEFORE="$(aws emr describe-cluster --cluster-id "${SESSION_CID}" --region "${REGION}" \
  --query 'Cluster.AutoTerminate' --output text)"
if [ "${SESSION_AT_BEFORE}" != "True" ]; then
  echo "FAIL [#9002]: SessionCluster ${SESSION_CID} should read AutoTerminate True before phase 2, got '${SESSION_AT_BEFORE}'" >&2
  exit 1
fi

echo "==> Phase 2: re-deploy with CDKD_TEST_UPDATE=true (step concurrency, auto-termination, tags)"
PHASE2_LOG="$(mktemp)"
set +e
env -u CDKD_TEST_REMOVAL CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1 | tee "${PHASE2_LOG}"
PHASE2_RC=${PIPESTATUS[0]}
set -e
if [ "${PHASE2_RC}" -ne 0 ]; then
  echo "FAIL [phase 2]: deploy exited ${PHASE2_RC}" >&2
  exit 1
fi
PHASE2_PLAIN="$(sed 's/\x1b\[[0-9;]*m//g' "${PHASE2_LOG}")"
if grep -qF "${REMOVAL_SENTINEL}" <<<"${PHASE2_PLAIN}"; then
  echo "FAIL [phase 2]: the #1160 removal warning fired on a deploy that removed no property" >&2
  exit 1
fi

CID_P2="$(output_value ClusterId)"
if [ "${CID_P1}" != "${CID_P2}" ]; then
  echo "FAIL: cluster was REPLACED (${CID_P1} -> ${CID_P2})" >&2
  exit 1
fi
echo "    cluster identity preserved (${CID_P2}) — in-place update"

SESSION_CID_P2="$(output_value SessionClusterId)"
SESSION_AT_P2="$(aws emr describe-cluster --cluster-id "${SESSION_CID}" --region "${REGION}" \
  --query 'Cluster.AutoTerminate' --output text)"
if [ "${SESSION_CID_P2}" != "${SESSION_CID}" ] || [ "${SESSION_AT_P2}" != "False" ]; then
  echo "FAIL [phase 2 / #9002]: declaring KeepJobFlowAliveWhenNoSteps: true must keep SessionCluster ${SESSION_CID} alive in place, got id '${SESSION_CID_P2}' AutoTerminate '${SESSION_AT_P2}'" >&2
  exit 1
fi
echo "    SessionCluster kept in place, auto-termination turned off, when KeepJobFlowAliveWhenNoSteps: true was declared"

STEP_P2="$(aws emr describe-cluster --cluster-id "${CID_P2}" --region "${REGION}" \
  --query 'Cluster.StepConcurrencyLevel' --output text)"
if [ "${STEP_P2}" != "5" ]; then
  echo "FAIL: Phase 2 expected StepConcurrencyLevel 5 (ModifyCluster), got '${STEP_P2}'" >&2
  exit 1
fi
IDLE_P2="$(aws emr get-auto-termination-policy --cluster-id "${CID_P2}" --region "${REGION}" \
  --query 'AutoTerminationPolicy.IdleTimeout' --output text 2>/dev/null)"
if [ "${IDLE_P2}" != "7200" ]; then
  echo "FAIL: Phase 2 expected AutoTerminationPolicy IdleTimeout 7200 (PutAutoTerminationPolicy), got '${IDLE_P2}'" >&2
  exit 1
fi
ENV_TAG_P2="$(aws emr describe-cluster --cluster-id "${CID_P2}" --region "${REGION}" \
  --query "Cluster.Tags[?Key=='env'].Value | [0]" --output text)"
DROPME_P2="$(aws emr describe-cluster --cluster-id "${CID_P2}" --region "${REGION}" \
  --query "Cluster.Tags[?Key=='dropme'].Value | [0]" --output text)"
if [ "${ENV_TAG_P2}" != "changed" ]; then
  echo "FAIL: Phase 2 expected tag env=changed, got '${ENV_TAG_P2}'" >&2
  exit 1
fi
if [ "${DROPME_P2}" != "None" ] && [ -n "${DROPME_P2}" ]; then
  echo "FAIL: Phase 2 expected tag 'dropme' to be REMOVED (RemoveTags), still '${DROPME_P2}'" >&2
  exit 1
fi
echo "    update reached AWS (StepConcurrencyLevel 5, AutoTerminationPolicy IdleTimeout 7200, env=changed, dropme removed)"

echo "==> Phase 2b: re-deploy with CDKD_TEST_REMOVAL=true (StepConcurrencyLevel dropped, removal tag added)"
PHASE2B_LOG="$(mktemp)"
set +e
CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1 | tee "${PHASE2B_LOG}"
PHASE2B_RC=${PIPESTATUS[0]}
set -e
if [ "${PHASE2B_RC}" -ne 0 ]; then
  echo "FAIL [phase 2b]: removing StepConcurrencyLevel failed the deploy (exit ${PHASE2B_RC}); cdkd must leave it in place and warn" >&2
  exit 1
fi
PHASE2B_PLAIN="$(sed 's/\x1b\[[0-9;]*m//g' "${PHASE2B_LOG}")"
if ! grep -qF "${REMOVAL_NEEDLE}" <<<"${PHASE2B_PLAIN}"; then
  if grep -qF "${REMOVAL_SENTINEL}" <<<"${PHASE2B_PLAIN}"; then
    echo "FAIL [phase 2b]: a removal warning fired but no longer reads '${REMOVAL_NEEDLE}' -- the wording drifted; update this fixture" >&2
  else
    echo "FAIL [phase 2b]: removing StepConcurrencyLevel produced no warning (issue #1160: the removal was dropped silently)" >&2
  fi
  exit 1
fi
# One process: under pipefail, `grep | grep -q` SIGPIPEs the first grep and reads as "no match".
if awk -v a="(AWS::EMR::Cluster)" -v b="${SHARED_REMOVAL_CLAIM}" 'index($0, a) && index($0, b) { f = 1 } END { exit !f }' <<<"${PHASE2B_PLAIN}"; then
  echo "FAIL [phase 2b]: the shared removal warning claimed a CloudFormation reset for the cluster; the provider must handle the removal itself" >&2
  exit 1
fi
echo "    deploy warned that StepConcurrencyLevel is left in place"

CID_P2B="$(output_value ClusterId)"
if [ "${CID_P2}" != "${CID_P2B}" ]; then
  echo "FAIL: cluster was REPLACED in Phase 2b (${CID_P2} -> ${CID_P2B})" >&2
  exit 1
fi
read -r STEP_P2B REMOVAL_TAG_P2B <<EOF
$(aws emr describe-cluster --cluster-id "${CID_P2B}" --region "${REGION}" \
  --query "Cluster.[StepConcurrencyLevel,Tags[?Key=='removal'].Value | [0]]" --output text)
EOF
if [ "${STEP_P2B}" != "5" ]; then
  echo "FAIL [phase 2b]: expected StepConcurrencyLevel to stay 5 (cdkd sends no reset), got '${STEP_P2B}'" >&2
  exit 1
fi
if [ "${REMOVAL_TAG_P2B}" != "yes" ]; then
  echo "FAIL [phase 2b]: expected the companion tag removal=yes, got '${REMOVAL_TAG_P2B}' (the update did not apply)" >&2
  exit 1
fi
echo "    removal left in place (StepConcurrencyLevel 5) beside an applied change (tag removal=yes)"

echo "==> Phase 2c: re-deploy with a non-object ManagedScalingPolicy (must be refused)"
PHASE2C_LOG="$(mktemp)"
set +e
CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true CDKD_TEST_MALFORMED_SCALING_POLICY=true \
  node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1 | tee "${PHASE2C_LOG}"
PHASE2C_RC=${PIPESTATUS[0]}
set -e
if [ "${PHASE2C_RC}" -eq 0 ]; then
  echo "FAIL [phase 2c / #7946]: the deploy exited 0 for a non-object ManagedScalingPolicy; cdkd must refuse it" >&2
  exit 1
fi
PHASE2C_PLAIN="$(sed 's/\x1b\[[0-9;]*m//g' "${PHASE2C_LOG}")"
if ! grep -qF "ManagedScalingPolicy is not an object" <<<"${PHASE2C_PLAIN}"; then
  echo "FAIL [phase 2c / #7946]: the deploy failed (exit ${PHASE2C_RC}) without the refusal naming ManagedScalingPolicy" >&2
  exit 1
fi
IDLE_P2C="$(aws emr get-auto-termination-policy --cluster-id "${CID_P2B}" --region "${REGION}" \
  --query 'AutoTerminationPolicy.IdleTimeout' --output text)"
if [ "${IDLE_P2C}" != "7200" ]; then
  echo "FAIL [phase 2c / #7946]: the refused deploy changed the cluster (IdleTimeout '${IDLE_P2C}', expected 7200)" >&2
  exit 1
fi
echo "    refused before any call; the cluster is unchanged"

echo "==> Phase 3: import round-trip (orphan the cluster row, re-adopt via cdkd import)"

CLUSTER_LID="$(cluster_logical_id)"
if [ -z "${CLUSTER_LID}" ]; then
  echo "FAIL: no AWS::EMR::Cluster row found in state before the import round-trip" >&2
  exit 1
fi
RES_COUNT_PRE="$(state_query 'Object.keys(st.resources).length')"
echo "    cluster logical id: ${CLUSTER_LID} (${RES_COUNT_PRE} resource rows in state)"

VPC_LID="$(state_query 'Object.keys(st.resources).find((k) => st.resources[k].resourceType === "AWS::EC2::VPC") || ""')"
if [ -z "${VPC_LID}" ]; then
  echo "FAIL: no AWS::EC2::VPC row found in state — needed as the sibling-preservation witness" >&2
  exit 1
fi
VPC_PHYS_PRE="$(state_query 'st.resources["'"${VPC_LID}"'"]?.physicalId')"
VPC_PROPS_PRE="$(state_query 'JSON.stringify(st.resources["'"${VPC_LID}"'"]?.properties)')"
if [ -z "${VPC_PHYS_PRE}" ]; then
  echo "FAIL: sibling VPC row ${VPC_LID} has no physicalId before the round-trip" >&2
  exit 1
fi
echo "    sibling witness: ${VPC_LID} -> ${VPC_PHYS_PRE}"

# Synth baseline here (no CDKD_TEST_UPDATE): if the template matches live AWS, the
# observedProperties checks pass vacuously.
AWS_REGION="${REGION}" env -u CDKD_TEST_UPDATE -u CDKD_TEST_REMOVAL node "${LOCAL_DIST}" orphan "${STACK}/Cluster" \
  --state-bucket "${STATE_BUCKET}" --stack-region "${REGION}" --yes

if [ -n "$(cluster_logical_id)" ]; then
  echo "FAIL: AWS::EMR::Cluster row still present in state after 'cdkd orphan'" >&2
  exit 1
fi
RES_COUNT_ORPHANED="$(state_query 'Object.keys(st.resources).length')"
if [ "${RES_COUNT_ORPHANED}" != "$((RES_COUNT_PRE - 1))" ]; then
  echo "FAIL: 'cdkd orphan' should drop exactly 1 row, went ${RES_COUNT_PRE} -> ${RES_COUNT_ORPHANED}" >&2
  exit 1
fi
echo "    cluster row dropped from state (${RES_COUNT_PRE} -> ${RES_COUNT_ORPHANED} rows)"

STATE_ORPHANED="$(strict_cluster_state "${CID_P2}" 2>/dev/null)" && ORPH_RC=0 || ORPH_RC=$?
if [ ${ORPH_RC} -ne 0 ]; then
  echo "FAIL: could not read cluster ${CID_P2} state after 'cdkd orphan' (DescribeCluster failed)" >&2
  exit 1
fi
if [ "${STATE_ORPHANED}" != "WAITING" ] && [ "${STATE_ORPHANED}" != "RUNNING" ]; then
  echo "FAIL: cluster ${CID_P2} is '${STATE_ORPHANED}' after 'cdkd orphan' — orphan must leave AWS untouched" >&2
  exit 1
fi
echo "    cluster still ${STATE_ORPHANED} in AWS (orphan left it alone)"

echo "    re-adopting via cdkd import --resource ${CLUSTER_LID}=${CID_P2}"
IMPORT_LOG="$(mktemp)"
set +e
AWS_REGION="${REGION}" env -u CDKD_TEST_UPDATE -u CDKD_TEST_REMOVAL node "${LOCAL_DIST}" import "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --resource "${CLUSTER_LID}=${CID_P2}" --yes 2>&1 | tee "${IMPORT_LOG}"
IMPORT_RC=${PIPESTATUS[0]}
set -e
if [ "${IMPORT_RC}" -ne 0 ]; then
  echo "FAIL [phase 3]: import exited ${IMPORT_RC}" >&2
  exit 1
fi

CID_IMPORTED="$(state_query 'st.resources["'"${CLUSTER_LID}"'"]?.physicalId')"
if [ "${CID_IMPORTED}" != "${CID_P2}" ]; then
  echo "FAIL: imported physicalId '${CID_IMPORTED}' != live cluster id '${CID_P2}'" >&2
  exit 1
fi
TYPE_IMPORTED="$(state_query 'st.resources["'"${CLUSTER_LID}"'"]?.resourceType')"
if [ "${TYPE_IMPORTED}" != "AWS::EMR::Cluster" ]; then
  echo "FAIL: imported resourceType '${TYPE_IMPORTED}' != 'AWS::EMR::Cluster'" >&2
  exit 1
fi
PROV_IMPORTED="$(state_query 'st.resources["'"${CLUSTER_LID}"'"]?.provisionedBy')"
if [ "${PROV_IMPORTED}" != "sdk" ]; then
  echo "FAIL: imported provisionedBy '${PROV_IMPORTED}' != 'sdk'" >&2
  exit 1
fi
echo "    re-adopted: physicalId=${CID_IMPORTED}, type=${TYPE_IMPORTED}, provisionedBy=${PROV_IMPORTED}"

ATTR_ID="$(state_query 'st.resources["'"${CLUSTER_LID}"'"]?.attributes?.Id')"
if [ "${ATTR_ID}" != "${CID_P2}" ]; then
  echo "FAIL: imported attributes.Id is '${ATTR_ID}', expected the live cluster id '${CID_P2}'" >&2
  echo "      (empty means import() attributes were not persisted — regression of PR #1099)" >&2
  exit 1
fi
ATTR_DNS="$(state_query 'st.resources["'"${CLUSTER_LID}"'"]?.attributes?.MasterPublicDNS')"
if [ -z "${ATTR_DNS}" ] || [ "${ATTR_DNS}" != "${DNS_AWS}" ]; then
  echo "FAIL: imported attributes.MasterPublicDNS is '${ATTR_DNS}', expected '${DNS_AWS}' from AWS" >&2
  exit 1
fi
echo "    attributes persisted from import(): Id=${ATTR_ID}, MasterPublicDNS=${ATTR_DNS}"

RES_COUNT_POST="$(state_query 'Object.keys(st.resources).length')"
if [ "${RES_COUNT_POST}" != "${RES_COUNT_PRE}" ]; then
  echo "FAIL: selective import should restore the row count to ${RES_COUNT_PRE}, got ${RES_COUNT_POST}" >&2
  exit 1
fi
VPC_PHYS_POST="$(state_query 'st.resources["'"${VPC_LID}"'"]?.physicalId')"
if [ "${VPC_PHYS_POST}" != "${VPC_PHYS_PRE}" ]; then
  echo "FAIL: selective import mutated sibling ${VPC_LID}: physicalId '${VPC_PHYS_PRE}' -> '${VPC_PHYS_POST}'" >&2
  exit 1
fi
VPC_PROPS_POST="$(state_query 'JSON.stringify(st.resources["'"${VPC_LID}"'"]?.properties)')"
if [ "${VPC_PROPS_POST}" != "${VPC_PROPS_PRE}" ]; then
  echo "FAIL: selective import mutated sibling ${VPC_LID} properties" >&2
  echo "      before: ${VPC_PROPS_PRE}" >&2
  echo "      after:  ${VPC_PROPS_POST}" >&2
  exit 1
fi
echo "    unlisted sibling rows preserved (${RES_COUNT_POST} rows; ${VPC_LID} identity + properties unchanged)"

IMPORT_TEMPLATE="cdk.out/${STACK}.template.json"
TMPL_STEP="$(jq -r --arg id "${CLUSTER_LID}" '.Resources[$id].Properties.StepConcurrencyLevel // empty' "${IMPORT_TEMPLATE}")"
if [ "${TMPL_STEP}" != "1" ]; then
  echo "FAIL: the import's template has StepConcurrencyLevel '${TMPL_STEP}', expected 1 (BASELINE)." >&2
  echo "      The import must synth WITHOUT CDKD_TEST_UPDATE, otherwise template and AWS" >&2
  echo "      agree and the observedProperties assertions below stop discriminating." >&2
  exit 1
fi
TMPL_ENV_TAG="$(jq -r --arg id "${CLUSTER_LID}" '(.Resources[$id].Properties.Tags // [])[] | select(.Key == "env") | .Value' "${IMPORT_TEMPLATE}")"
if [ "${TMPL_ENV_TAG}" != "test" ]; then
  echo "FAIL: the import's template has Tags env '${TMPL_ENV_TAG}', expected 'test' (BASELINE)" >&2
  exit 1
fi
IMPORT_PLAIN="$(sed 's/\x1b\[[0-9;]*m//g' "${IMPORT_LOG}")"
IMPORT_RECORDED_LINE="$(grep -F "${IMPORT_RECORDED_NEEDLE}" <<<"${IMPORT_PLAIN}" || true)"
if [ -z "${IMPORT_RECORDED_LINE}" ]; then
  echo "FAIL: the import did not report recording AWS's values (needle: ${IMPORT_RECORDED_NEEDLE})" >&2
  exit 1
fi
IMPORT_RECORDED_KEYS="${IMPORT_RECORDED_LINE#*"${CLUSTER_LID} ("}"
if [ "${IMPORT_RECORDED_KEYS}" = "${IMPORT_RECORDED_LINE}" ]; then
  IMPORT_RECORDED_KEYS=""
fi
IMPORT_RECORDED_KEYS="${IMPORT_RECORDED_KEYS%%)*}"
for key in StepConcurrencyLevel Tags; do
  if ! grep -qwF "${key}" <<<"${IMPORT_RECORDED_KEYS}"; then
    echo "FAIL: the import's recorded-values line does not name ${CLUSTER_LID} / ${key}:" >&2
    echo "      ${IMPORT_RECORDED_LINE}" >&2
    exit 1
  fi
done
PROP_STEP="$(state_query 'st.resources["'"${CLUSTER_LID}"'"]?.properties?.StepConcurrencyLevel')"
if [ "${PROP_STEP}" != "5" ]; then
  echo "FAIL: properties.StepConcurrencyLevel is '${PROP_STEP}', expected AWS's 5 (#8214 records AWS's value" >&2
  echo "      for a property the template changes; the template says 1)" >&2
  exit 1
fi
PROP_ENV_TAG="$(state_query '(st.resources["'"${CLUSTER_LID}"'"]?.properties?.Tags ?? []).find((t) => t.Key === "env")?.Value')"
if [ "${PROP_ENV_TAG}" != "changed" ]; then
  echo "FAIL: properties Tags env is '${PROP_ENV_TAG}', expected AWS's 'changed' (#8214; the template says 'test')" >&2
  exit 1
fi
echo "    template divergence pinned (template: StepConcurrencyLevel=1, env=test;"
echo "      import reported them; properties: StepConcurrencyLevel=5, env=changed per #8214)"

OBS_STEP="$(state_query 'st.resources["'"${CLUSTER_LID}"'"]?.observedProperties?.StepConcurrencyLevel')"
if [ "${OBS_STEP}" != "5" ]; then
  echo "FAIL: observedProperties.StepConcurrencyLevel is '${OBS_STEP}', expected 5 from the live cluster" >&2
  echo "      (template says 1; empty means readCurrentState did not run or was swallowed)" >&2
  exit 1
fi
OBS_ENV_TAG="$(state_query '(st.resources["'"${CLUSTER_LID}"'"]?.observedProperties?.Tags ?? []).find((t) => t.Key === "env")?.Value')"
if [ "${OBS_ENV_TAG}" != "changed" ]; then
  echo "FAIL: observedProperties Tags env is '${OBS_ENV_TAG}', expected 'changed' (template says 'test')" >&2
  exit 1
fi
OBS_DROPME="$(state_query '(st.resources["'"${CLUSTER_LID}"'"]?.observedProperties?.Tags ?? []).find((t) => t.Key === "dropme")?.Value')"
if [ -n "${OBS_DROPME}" ]; then
  echo "FAIL: observedProperties still carries tag dropme='${OBS_DROPME}'. AWS removed it in Phase 2;" >&2
  echo "      only the BASELINE template still has it, so this came from the template, not AWS." >&2
  exit 1
fi
OBS_VISIBLE="$(state_query 'st.resources["'"${CLUSTER_LID}"'"]?.observedProperties?.VisibleToAllUsers')"
if [ "${OBS_VISIBLE}" != "true" ]; then
  echo "FAIL: observedProperties.VisibleToAllUsers is '${OBS_VISIBLE}', expected 'true' from DescribeCluster" >&2
  echo "      (this key is absent from the template entirely — it can ONLY come from AWS)" >&2
  exit 1
fi

OBS_RELEASE="$(state_query 'st.resources["'"${CLUSTER_LID}"'"]?.observedProperties?.ReleaseLabel')"
if [ "${OBS_RELEASE}" != "emr-7.9.0" ]; then
  echo "FAIL: observedProperties.ReleaseLabel is '${OBS_RELEASE}', expected 'emr-7.9.0'" >&2
  exit 1
fi
OBS_MASTER_TYPE="$(state_query 'st.resources["'"${CLUSTER_LID}"'"]?.observedProperties?.Instances?.MasterInstanceGroup?.InstanceType')"
if [ "${OBS_MASTER_TYPE}" != "m5.xlarge" ]; then
  echo "FAIL: observedProperties.Instances.MasterInstanceGroup.InstanceType is '${OBS_MASTER_TYPE}', expected 'm5.xlarge'" >&2
  exit 1
fi
echo "    observedProperties seeded from the LIVE cluster by readCurrentState"
echo "      discriminating: StepConcurrencyLevel=5 (tmpl 1), env=changed (tmpl test),"
echo "                      dropme absent (tmpl present), VisibleToAllUsers=true (tmpl absent)"
echo "      shape:          ReleaseLabel=emr-7.9.0, MasterInstanceGroup.InstanceType=m5.xlarge"

journal_op() { # usage: journal_op <logical-id> <when>
  local body
  if ! body="$(aws s3 cp "s3://${STATE_BUCKET}/${JOURNAL_KEY}" -)"; then
    echo "FAIL: no rollback journal $2" >&2
    exit 1
  fi
  printf '%s' "${body}" | jq -c --arg id "$1" \
    '[.segments[]?.failedOperations[]? | select(.logicalId == $id)] | last // empty'
}

journaled_orphan_id() { # usage: journaled_orphan_id <logical-id> <when>
  local op
  op="$(journal_op "$1" "$2")"
  if [ -z "${op}" ] || [ "$(printf '%s' "${op}" | jq -r '.physicalIdRecoveredFromError // "<absent>"')" != "true" ]; then
    echo "FAIL: the journal does not carry $1 as a proven orphan $2 (op: ${op:-<none>})" >&2
    exit 1
  fi
  printf '%s' "${op}" | jq -r '.physicalId // ""'
}

FF_LOG="$(mktemp)"

echo "==> Phase 3b: a role that may not call SetTerminationProtection / TerminateJobFlows"
ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
CALLER_USERID="$(aws sts get-caller-identity --query UserId --output text)"
PASS_ROLE_NAMES="$(state_query 'Object.entries(st.resources).filter(([id, r]) => r.resourceType === "AWS::IAM::Role" && !id.startsWith("EmrAutoScalingRole")).map(([, r]) => r.physicalId).join(" ")')"
if [ -z "${ACCOUNT_ID}" ] || [ -z "${CALLER_USERID}" ] || [ "$(printf '%s\n' ${PASS_ROLE_NAMES} | grep -c .)" != "2" ]; then
  echo "FAIL: precondition — account '${ACCOUNT_ID}', caller '${CALLER_USERID}' or the two fixture roles '${PASS_ROLE_NAMES}' are missing" >&2
  exit 1
fi
# Trust only this caller, for 2 hours: a role left behind by SIGKILL must expire on its own.
TRUST="$(node -e 'const until=new Date(Date.now()+2*3600e3).toISOString().replace(/\.\d{3}Z$/,"Z");process.stdout.write(JSON.stringify({Version:"2012-10-17",Statement:[{Effect:"Allow",Principal:{AWS:`arn:aws:iam::${process.argv[1]}:root`},Action:"sts:AssumeRole",Condition:{StringEquals:{"aws:userid":process.argv[2]},DateLessThan:{"aws:CurrentTime":until}}}]}))' "${ACCOUNT_ID}" "${CALLER_USERID}")"
# Grant only what the injection deploy calls, never `*`. The Deny makes the create's own cleanup
# fail.
DENY_POLICY="$(node -e 'const [acct,bucket,...roles]=process.argv.slice(1);process.stdout.write(JSON.stringify({Version:"2012-10-17",Statement:[{Effect:"Allow",Action:"s3:*",Resource:[`arn:aws:s3:::${bucket}`,`arn:aws:s3:::${bucket}/*`]},{Effect:"Allow",Action:["elasticmapreduce:*","ec2:Describe*","iam:Get*","iam:List*","cloudformation:Describe*","cloudformation:List*","ssm:GetParameter","ssm:GetParameters","kms:Decrypt","kms:GenerateDataKey","sts:GetCallerIdentity"],Resource:"*"},{Effect:"Allow",Action:"iam:PassRole",Resource:roles.map((r)=>`arn:aws:iam::${acct}:role/${r}`)},{Effect:"Deny",Action:["elasticmapreduce:SetTerminationProtection","elasticmapreduce:TerminateJobFlows"],Resource:"*"}]}))' "${ACCOUNT_ID}" "${STATE_BUCKET}" ${PASS_ROLE_NAMES})"
aws iam create-role --role-name "${DENY_ROLE}" --assume-role-policy-document "${TRUST}" \
  --tags Key=cdkd-integ,Value=emr-cluster >/dev/null
aws iam put-role-policy --role-name "${DENY_ROLE}" --policy-name "${DENY_POLICY_NAME}" \
  --policy-document "${DENY_POLICY}"
DENY_CREDS=""
for _ in $(seq 1 24); do
  if DENY_CREDS="$(aws sts assume-role --role-arn "arn:aws:iam::${ACCOUNT_ID}:role/${DENY_ROLE}" \
    --role-session-name cdkd-emr-ff \
    --query 'Credentials.[AccessKeyId,SecretAccessKey,SessionToken]' --output text 2>/dev/null)"; then
    break
  fi
  DENY_CREDS=""
  sleep 5
done
if [ -z "${DENY_CREDS}" ]; then
  echo "FAIL: precondition — could not assume ${DENY_ROLE} within 2 minutes" >&2
  exit 1
fi
# Process substitution, not a here-string: bash 3.2 writes here-strings to a temp file, and these
# are live credentials.
read -r DENY_AK DENY_SK DENY_ST < <(printf '%s\n' "${DENY_CREDS}")
unset DENY_CREDS
# Export the keys in a subshell (`env` argv shows in `ps`); unset the profile, which would
# override them.
as_deny_role() {
  (
    unset AWS_PROFILE AWS_DEFAULT_PROFILE
    export AWS_ACCESS_KEY_ID="${DENY_AK}" AWS_SECRET_ACCESS_KEY="${DENY_SK}" AWS_SESSION_TOKEN="${DENY_ST}"
    "$@"
  )
}
DENY_ARN=""
for _ in $(seq 1 24); do
  if DENY_ARN="$(as_deny_role aws sts get-caller-identity --query Arn --output text 2>/dev/null)"; then
    break
  fi
  DENY_ARN=""
  sleep 5
done
case "${DENY_ARN}" in
  *":assumed-role/${DENY_ROLE}/"*) ;;
  *)
    echo "FAIL: precondition — the injection deploy would run as '${DENY_ARN:-<STS never accepted the role>}', not ${DENY_ROLE}" >&2
    exit 1
    ;;
esac
# STS needs no permission: poll a call only the inline policy grants, to prove the policy is in
# effect.
DENY_POLICY_LIVE=false
for _ in $(seq 1 24); do
  if as_deny_role aws s3api head-bucket --bucket "${STATE_BUCKET}" >/dev/null 2>&1; then
    DENY_POLICY_LIVE=true
    break
  fi
  sleep 5
done
if [ "${DENY_POLICY_LIVE}" != "true" ]; then
  echo "FAIL: precondition — ${DENY_ROLE}'s inline policy never let it read ${STATE_BUCKET} within 2 minutes" >&2
  exit 1
fi

echo "==> Phase 3b: --no-rollback deploy whose OrphanCluster bootstrap fails (as ${DENY_ROLE}; ~10 min)"
set +e
as_deny_role env -u CDKD_TEST_UPDATE -u CDKD_TEST_REMOVAL INJECT_CLUSTER_ORPHAN=true \
  node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --no-rollback >"${FF_LOG}" 2>&1
CLUSTER_FAIL_RC=$?
set -e
sed 's/^/  /' "${FF_LOG}"
delete_deny_role "${DENY_ROLE}"
if [ "${CLUSTER_FAIL_RC}" -eq 0 ]; then
  echo "FAIL: the OrphanCluster injection deploy unexpectedly SUCCEEDED (its bootstrap action names a missing script)" >&2
  exit 1
fi
ORPHAN_RECORD="$(state_query 'st.resources["OrphanCluster"]?.physicalId')" || {
  echo "FAIL: could not read the state record after the injection deploy" >&2
  exit 1
}
if [ -n "${ORPHAN_RECORD}" ]; then
  echo "FAIL: state records OrphanCluster after a CREATE that threw (expected no record)" >&2
  exit 1
fi
ORPHAN_CID="$(journaled_orphan_id OrphanCluster 'after the --no-rollback deploy of Phase 3b')"
case "${ORPHAN_CID}" in j-*) ;; *) echo "FAIL: journaled OrphanCluster id is not a cluster id: '${ORPHAN_CID}'" >&2; exit 1;; esac
ORPHAN_STATE="$(strict_cluster_state "${ORPHAN_CID}")" || { echo "FAIL: could not read the journaled cluster ${ORPHAN_CID} (DescribeCluster failed)" >&2; exit 1; }
if [ "${ORPHAN_STATE}" != "TERMINATED_WITH_ERRORS" ]; then
  echo "FAIL: the journaled ${ORPHAN_CID} is '${ORPHAN_STATE}' before the fix-forward, expected TERMINATED_WITH_ERRORS (the missing-bootstrap injection did not fire as designed)" >&2
  exit 1
fi
if ! grep -q "Failed to roll back partially-created EMR Cluster ${ORPHAN_CID}" "${FF_LOG}"; then
  echo "FAIL: the injection deploy did not report its failed cleanup of ${ORPHAN_CID} (output above)" >&2
  exit 1
fi
echo "    OK: OrphanCluster ${ORPHAN_CID} (${ORPHAN_STATE}) is journaled as a proven orphan, no state record"

echo "==> Phase 3b: the fix-forward deploy (same logical id, no bootstrap action; ~10 min)"
set +e
env -u CDKD_TEST_UPDATE -u CDKD_TEST_REMOVAL INJECT_CLUSTER_ORPHAN=true CLUSTER_FIX_FORWARD=true \
  node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${FF_LOG}" 2>&1
CLUSTER_FF_RC=$?
set -e
sed 's/^/  /' "${FF_LOG}"
if [ "${CLUSTER_FF_RC}" -ne 0 ]; then
  echo "FAIL: the OrphanCluster fix-forward deploy exited ${CLUSTER_FF_RC} (expected 0: the earlier cluster is proven another one and settled -- output above)" >&2
  echo "      (before go-to-k/cdkd#4606 it exited 2 and warned about the earlier OrphanCluster)" >&2
  exit 1
fi
if ! grep -q "deleting partially-created OrphanCluster" "${FF_LOG}"; then
  echo "FAIL: the fix-forward deploy did not delete the earlier attempt's OrphanCluster (output above)" >&2
  exit 1
fi
if grep -q "Skipping failed CREATE of OrphanCluster" "${FF_LOG}"; then
  echo "FAIL: the fix-forward deploy still warned about the earlier OrphanCluster instead of deleting it (output above)" >&2
  exit 1
fi
# One process: under pipefail, `grep | grep -q` fails open on SIGPIPE.
if awk -v id="${ORPHAN_CID}" 'index($0, id) && tolower($0) ~ /skipping|manual/ { f = 1 } END { exit !f }' "${FF_LOG}"; then
  echo "FAIL: the fix-forward deploy printed a skip / manual-action line naming ${ORPHAN_CID} (output above) -- reworded skip warning?" >&2
  exit 1
fi
if ! grep -q "EMR cluster ${ORPHAN_CID} (OrphanCluster), which a failed deploy created, is already TERMINATED_WITH_ERRORS" "${FF_LOG}"; then
  echo "FAIL: the fix-forward deploy did not name ${ORPHAN_CID} as already terminated (output above)" >&2
  exit 1
fi
assert_gone "rollback journal s3://${STATE_BUCKET}/${JOURNAL_KEY} still present after the OrphanCluster fix-forward deploy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"
FF_CID="$(state_query 'st.resources["OrphanCluster"]?.physicalId')"
case "${FF_CID}" in j-*) ;; *) echo "FAIL: state records OrphanCluster as '${FF_CID}' after the fix-forward (expected a cluster id)" >&2; exit 1;; esac
if [ "${FF_CID}" = "${ORPHAN_CID}" ]; then
  echo "FAIL: state records OrphanCluster as the earlier attempt's ${ORPHAN_CID}" >&2
  exit 1
fi
FF_STATE="$(strict_cluster_state "${FF_CID}")" || { echo "FAIL: could not read the fix-forward cluster ${FF_CID} (DescribeCluster failed)" >&2; exit 1; }
if [ "${FF_STATE}" != "WAITING" ] && [ "${FF_STATE}" != "RUNNING" ]; then
  echo "FAIL: the fix-forward cluster ${FF_CID} is '${FF_STATE}' (expected WAITING/RUNNING -- the settle must not terminate the record's cluster)" >&2
  exit 1
fi
echo "    OK: the fix-forward settled ${ORPHAN_CID}, kept ${FF_CID} (${FF_STATE}), exited 0 and dropped the journal"

env -u CDKD_TEST_UPDATE -u CDKD_TEST_REMOVAL node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
FF_FINAL_STATE="$(strict_cluster_state "${FF_CID}")" || { echo "FAIL: could not read the fix-forward cluster ${FF_CID} (DescribeCluster failed)" >&2; exit 1; }
if [ "${FF_FINAL_STATE}" != "TERMINATED" ] && [ "${FF_FINAL_STATE}" != "TERMINATED_WITH_ERRORS" ]; then
  echo "FAIL: the fix-forward cluster ${FF_CID} is '${FF_FINAL_STATE}' after the deploy that removed it" >&2
  exit 1
fi
CLUSTER_STEP_P3B="$(AWS_PAGER= AWS_CLI_AUTO_PROMPT=off aws emr describe-cluster --cluster-id "${CID_P2}" --region "${REGION}" \
  --query 'Cluster.StepConcurrencyLevel' --output text)" && STEP_P3B_RC=0 || STEP_P3B_RC=$?
if [ ${STEP_P3B_RC} -ne 0 ]; then
  echo "FAIL: could not read cluster ${CID_P2}'s StepConcurrencyLevel after Phase 3b's deploys (DescribeCluster exited ${STEP_P3B_RC})" >&2
  exit 1
fi
if [ "${CLUSTER_STEP_P3B}" != "1" ]; then
  echo "FAIL: cluster ${CID_P2} has StepConcurrencyLevel '${CLUSTER_STEP_P3B}' after Phase 3b's baseline deploys, expected 1:" >&2
  echo "      the import recorded AWS's 5 as pending (#8214), so the next deploy must apply the template's 1" >&2
  exit 1
fi
echo "    OK: the deploy after the import applied the template's StepConcurrencyLevel 1 to ${CID_P2} (#8214)"
rm -f "${FF_LOG}"
echo "    OK: Phase 3b passed"

CID_P3C_OLD="$(state_query 'st.resources["Cluster"]?.physicalId')"
case "${CID_P3C_OLD}" in j-*) ;; *) echo "FAIL [phase 3c]: state records Cluster as '${CID_P3C_OLD}' (expected a cluster id)" >&2; exit 1;; esac

echo "==> Phase 3c: cdkd diff must call the Instances change a replacement"
P3C_LOG="$(mktemp)"
set +e
env -u CDKD_TEST_UPDATE -u CDKD_TEST_REMOVAL CDKD_TEST_INSTANCES_REPLACE=true \
  node "${LOCAL_DIST}" diff "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" >"${P3C_LOG}" 2>&1
P3C_RC=$?
set -e
sed 's/^/  /' "${P3C_LOG}"
if [ "${P3C_RC}" -ne 0 ]; then
  echo "FAIL [phase 3c]: cdkd diff exited ${P3C_RC} (output above)" >&2
  exit 1
fi
P3C_PLAIN="$(sed 's/\x1b\[[0-9;]*m//g' "${P3C_LOG}")"
if ! awk 'index($0, "Instances") && index($0, "[requires replacement]") { f = 1 } END { exit !f }' <<<"${P3C_PLAIN}"; then
  if grep -q "Instances" <<<"${P3C_PLAIN}"; then
    echo "FAIL [phase 3c]: cdkd diff shows the Instances change without [requires replacement] (go-to-k/cdkd#5418: an in-place update the provider refuses)" >&2
  else
    echo "FAIL [phase 3c]: cdkd diff does not show the Instances change at all (output above)" >&2
  fi
  exit 1
fi
echo "    OK: diff marks Instances [requires replacement]"

echo "==> Phase 3c: a deploy without --force-stateful-recreation is refused"
set +e
env -u CDKD_TEST_UPDATE -u CDKD_TEST_REMOVAL CDKD_TEST_INSTANCES_REPLACE=true \
  node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${P3C_LOG}" 2>&1
P3C_RC=$?
set -e
sed 's/^/  /' "${P3C_LOG}"
P3C_PLAIN="$(sed 's/\x1b\[[0-9;]*m//g' "${P3C_LOG}")"
if [ "${P3C_RC}" -eq 0 ]; then
  echo "FAIL [phase 3c]: the deploy replacing a stateful EMR cluster succeeded without --force-stateful-recreation" >&2
  exit 1
fi
if ! grep -qF "requires replacement (immutable property changed: Instances)" <<<"${P3C_PLAIN}" \
  || ! grep -qF -- "--force-stateful-recreation" <<<"${P3C_PLAIN}"; then
  echo "FAIL [phase 3c]: the refusal does not name the Instances replacement and --force-stateful-recreation (output above)" >&2
  exit 1
fi
P3C_STATE="$(strict_cluster_state "${CID_P3C_OLD}")" || { echo "FAIL [phase 3c]: could not read ${CID_P3C_OLD} (DescribeCluster failed)" >&2; exit 1; }
if [ "${P3C_STATE}" != "WAITING" ] && [ "${P3C_STATE}" != "RUNNING" ]; then
  echo "FAIL [phase 3c]: the refused deploy left ${CID_P3C_OLD} '${P3C_STATE}' (expected WAITING/RUNNING)" >&2
  exit 1
fi
echo "    OK: refused with STATEFUL_REPLACE_BLOCKED; ${CID_P3C_OLD} untouched (${P3C_STATE})"

echo "==> Phase 3c: the replacement with --force-stateful-recreation (~10 min)"
set +e
env -u CDKD_TEST_UPDATE -u CDKD_TEST_REMOVAL CDKD_TEST_INSTANCES_REPLACE=true \
  node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --force-stateful-recreation \
  >"${P3C_LOG}" 2>&1
P3C_RC=$?
set -e
sed 's/^/  /' "${P3C_LOG}"
if [ "${P3C_RC}" -ne 0 ]; then
  echo "FAIL [phase 3c]: the replacing deploy exited ${P3C_RC} (output above; before go-to-k/cdkd#5418 the provider refused Instances.AdditionalMasterSecurityGroups as an in-place update)" >&2
  exit 1
fi
CID_P3C="$(state_query 'st.resources["Cluster"]?.physicalId')"
case "${CID_P3C}" in j-*) ;; *) echo "FAIL [phase 3c]: state records Cluster as '${CID_P3C}' after the replacement" >&2; exit 1;; esac
if [ "${CID_P3C}" = "${CID_P3C_OLD}" ]; then
  echo "FAIL [phase 3c]: the cluster was NOT replaced (still ${CID_P3C})" >&2
  exit 1
fi
if [ "$(output_value ClusterId)" != "${CID_P3C}" ]; then
  echo "FAIL [phase 3c]: the ClusterId output '$(output_value ClusterId)' is not the new cluster ${CID_P3C}" >&2
  exit 1
fi
P3C_STATE="$(strict_cluster_state "${CID_P3C_OLD}")" || { echo "FAIL [phase 3c]: could not read the old cluster ${CID_P3C_OLD} (DescribeCluster failed)" >&2; exit 1; }
case "${P3C_STATE}" in
  TERMINATING|TERMINATED) ;;
  *) echo "FAIL [phase 3c]: the replaced cluster ${CID_P3C_OLD} is '${P3C_STATE}' (expected TERMINATING/TERMINATED)" >&2; exit 1;;
esac
EXTRA_SG="$(state_query 'Object.entries(st.resources).find(([id]) => id.startsWith("ExtraMasterSg"))?.[1]?.physicalId')"
case "${EXTRA_SG}" in sg-*) ;; *) echo "FAIL [phase 3c]: state records ExtraMasterSg as '${EXTRA_SG}'" >&2; exit 1;; esac
P3C_DESCRIBE="$(aws emr describe-cluster --cluster-id "${CID_P3C}" --region "${REGION}" \
  --query "Cluster.[Status.State,join(',', Ec2InstanceAttributes.AdditionalMasterSecurityGroups || \`[]\`)]" --output text)" \
  || { echo "FAIL [phase 3c]: DescribeCluster ${CID_P3C} failed" >&2; exit 1; }
read -r P3C_NEW_STATE P3C_EXTRA_SGS <<<"${P3C_DESCRIBE}"
if [ "${P3C_NEW_STATE}" != "WAITING" ] && [ "${P3C_NEW_STATE}" != "RUNNING" ]; then
  echo "FAIL [phase 3c]: the new cluster ${CID_P3C} is '${P3C_NEW_STATE}' (expected WAITING/RUNNING)" >&2
  exit 1
fi
if [ "${P3C_EXTRA_SGS}" != "${EXTRA_SG}" ]; then
  echo "FAIL [phase 3c]: the new cluster's AdditionalMasterSecurityGroups is '${P3C_EXTRA_SGS}', expected ${EXTRA_SG}" >&2
  exit 1
fi
rm -f "${P3C_LOG}"
echo "    OK: replaced ${CID_P3C_OLD} (${P3C_STATE}) with ${CID_P3C} (${P3C_NEW_STATE}, AdditionalMasterSecurityGroups=${EXTRA_SG})"

echo "==> Phase 3d: resize the core group 1 -> 2 and set UnhealthyNodeReplacement in place (~5 min)"
P3D_LOG="$(mktemp)"
set +e
env -u CDKD_TEST_UPDATE -u CDKD_TEST_REMOVAL CDKD_TEST_INSTANCES_REPLACE=true \
  CDKD_TEST_INSTANCES_IN_PLACE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${P3D_LOG}" 2>&1
P3D_RC=$?
set -e
sed 's/^/  /' "${P3D_LOG}"
if [ "${P3D_RC}" -ne 0 ]; then
  echo "FAIL [phase 3d]: the in-place deploy exited ${P3D_RC} (output above; before go-to-k/cdkd#5422 the provider refused the core resize and UnhealthyNodeReplacement)" >&2
  exit 1
fi
CID_P3D="$(state_query 'st.resources["Cluster"]?.physicalId')"
if [ "${CID_P3D}" != "${CID_P3C}" ]; then
  echo "FAIL [phase 3d]: the cluster was REPLACED (${CID_P3C} -> ${CID_P3D}); CloudFormation updates both changes in place" >&2
  exit 1
fi
P3D_GROUPS="$(list_instance_groups_json "${CID_P3D}")" || { echo "FAIL [phase 3d]: ListInstanceGroups ${CID_P3D} failed" >&2; exit 1; }
P3D_CORE="$(printf '%s' "${P3D_GROUPS}" | jq -r '
  [ .[] | select(.InstanceGroupType == "CORE")
        | "\(.RequestedInstanceCount)/\(.RunningInstanceCount)/\(.Status.State)" ] | join(",")')"
if [ "${P3D_CORE}" != "2/2/RUNNING" ]; then
  echo "FAIL [phase 3d]: core group requested/running/state is '${P3D_CORE}', expected '2/2/RUNNING' (the deploy must wait for the resize)" >&2
  exit 1
fi
P3D_UNR="$(aws emr describe-cluster --cluster-id "${CID_P3D}" --region "${REGION}" \
  --query 'Cluster.UnhealthyNodeReplacement' --output text)" \
  || { echo "FAIL [phase 3d]: DescribeCluster ${CID_P3D} failed" >&2; exit 1; }
if [ "${P3D_UNR}" != "False" ]; then
  echo "FAIL [phase 3d]: UnhealthyNodeReplacement is '${P3D_UNR}', expected False (SetUnhealthyNodeReplacement)" >&2
  exit 1
fi
rm -f "${P3D_LOG}"
echo "    OK: ${CID_P3D} kept; core group 2/2 RUNNING; UnhealthyNodeReplacement False"

echo "==> Phase 3d2: Instances changed out of band is put back, though EMR filled members into the task group entry (#9815)"
P3D2_UNSET="$(state_query 'JSON.stringify((st.resources["Cluster"]?.properties?.Instances?.TaskInstanceGroups ?? []).map((g) => g.Market ?? null))')"
P3D2_FILLED="$(state_query 'JSON.stringify((st.resources["Cluster"]?.observedProperties?.Instances?.TaskInstanceGroups ?? []).map((g) => g.Market ?? null))')"
if [ "${P3D2_UNSET}" != "[null]" ] || [ "${P3D2_FILLED}" != '["ON_DEMAND"]' ]; then
  echo "FAIL [9815]: premise: the task group's Market is ${P3D2_UNSET} in the template and ${P3D2_FILLED} in the read, expected [null] and [\"ON_DEMAND\"]" >&2
  exit 1
fi
P3D2_MARKS="$(state_query 'JSON.stringify([st.resources["Cluster"]?.sentUnshownKeys ?? [], st.resources["Cluster"]?.unsettledProperties ?? []])')"
if [ "${P3D2_MARKS}" != "[[],[]]" ]; then
  echo "FAIL [9815]: the resize EMR applied is recorded as not shown: ${P3D2_MARKS}" >&2
  exit 1
fi
aws emr modify-cluster-attributes --cluster-id "${CID_P3D}" --region "${REGION}" --unhealthy-node-replacement \
  || { echo "FAIL [9815]: modify-cluster-attributes on ${CID_P3D} failed" >&2; exit 1; }
P3D2_OOB="$(aws emr describe-cluster --cluster-id "${CID_P3D}" --region "${REGION}" \
  --query 'Cluster.UnhealthyNodeReplacement' --output text)" \
  || { echo "FAIL [9815]: DescribeCluster ${CID_P3D} failed" >&2; exit 1; }
if [ "${P3D2_OOB}" != "True" ]; then
  echo "FAIL [9815]: the out-of-band UnhealthyNodeReplacement did not land (${P3D2_OOB}); the revert below would be vacuous" >&2
  exit 1
fi
P3D2_LOG="$(mktemp)"
P3D2_RC=0
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --revert --yes >"${P3D2_LOG}" 2>&1 || P3D2_RC=$?
P3D2_UNR="$(aws emr describe-cluster --cluster-id "${CID_P3D}" --region "${REGION}" \
  --query 'Cluster.UnhealthyNodeReplacement' --output text)" \
  || { echo "FAIL [9815]: DescribeCluster ${CID_P3D} failed" >&2; exit 1; }
if [ "${P3D2_RC}" -ne 0 ] || [ "${P3D2_UNR}" != "False" ]; then
  sed 's/^/  /' "${P3D2_LOG}" >&2
  echo "FAIL [9815]: drift --revert exited ${P3D2_RC} and UnhealthyNodeReplacement is '${P3D2_UNR}', expected 0 and False" >&2
  exit 1
fi
rm -f "${P3D2_LOG}"
echo "    OK: no mark after the resize, and --revert put UnhealthyNodeReplacement back to False"

echo "==> Phase 3e: remove UnhealthyNodeReplacement (must reset to true in place)"
P3E_LOG="$(mktemp)"
set +e
env -u CDKD_TEST_UPDATE -u CDKD_TEST_REMOVAL CDKD_TEST_INSTANCES_REPLACE=true \
  CDKD_TEST_INSTANCES_IN_PLACE=true CDKD_TEST_INSTANCES_REMOVAL=true \
  node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${P3E_LOG}" 2>&1
P3E_RC=$?
set -e
sed 's/^/  /' "${P3E_LOG}"
if [ "${P3E_RC}" -ne 0 ]; then
  echo "FAIL [phase 3e]: the removal deploy exited ${P3E_RC} (output above; before go-to-k/cdkd#8006 the provider refused this removal)" >&2
  exit 1
fi
CID_P3E="$(state_query 'st.resources["Cluster"]?.physicalId')"
if [ "${CID_P3E}" != "${CID_P3D}" ]; then
  echo "FAIL [phase 3e]: the cluster was REPLACED (${CID_P3D} -> ${CID_P3E}); the reset is in place" >&2
  exit 1
fi
P3E_UNR="$(aws emr describe-cluster --cluster-id "${CID_P3E}" --region "${REGION}" \
  --query 'Cluster.UnhealthyNodeReplacement' --output text)" \
  || { echo "FAIL [phase 3e]: DescribeCluster ${CID_P3E} failed" >&2; exit 1; }
if [ "${P3E_UNR}" != "True" ]; then
  echo "FAIL [phase 3e]: UnhealthyNodeReplacement is '${P3E_UNR}', expected True (EMR's default, sent on removal)" >&2
  exit 1
fi
rm -f "${P3E_LOG}"
echo "    OK: ${CID_P3E} kept; UnhealthyNodeReplacement reset to True"

# MIN is the core group's 2 nodes and the task group's 1 (limits count core and task only) so it never scales down; EMR
# refuses MAX = MIN.
echo "==> Phase 3f: an undeclared ManagedScalingPolicy put out of band is drift, and --revert removes it (#8554)"
msp_drift_paths() {
  local out err rc=0
  err="$(mktemp)"
  out="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json 2>"${err}")" || rc=$?
  if [ "${rc}" -ne 0 ] && [ "${rc}" -ne 1 ]; then
    echo "FAIL [8554]: cdkd drift exited ${rc}" >&2
    cat "${err}" >&2
    rm -f "${err}"
    return 1
  fi
  rm -f "${err}"
  printf '%s' "${out}" | jq -ce '[.[].drifted[] | select(.logicalId == "Cluster") | .changes[].path | select(test("^ManagedScalingPolicy"))]'
}
live_msp() {
  aws emr get-managed-scaling-policy --cluster-id "${CID_P3E}" --region "${REGION}" \
    --query 'ManagedScalingPolicy.ComputeLimits.MaximumCapacityUnits' --output text
}
MSP_LIMITS='ComputeLimits={UnitType=Instances,MinimumCapacityUnits=3,MaximumCapacityUnits=4}'
MSP_BEFORE="$(msp_drift_paths)" || exit 1
if [ "${MSP_BEFORE}" != "[]" ]; then
  echo "FAIL [8554]: ManagedScalingPolicy reported on a cluster whose template never declared it: ${MSP_BEFORE}" >&2
  exit 1
fi
node "${LOCAL_DIST}" state refresh-observed "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes \
  || { echo "FAIL [8554]: state refresh-observed exited non-zero" >&2; exit 1; }
REFRESHED_MSP="$(state_query 'JSON.stringify(st.resources["Cluster"]?.observedProperties?.ManagedScalingPolicy ?? null)')"
if [ "${REFRESHED_MSP}" != "null" ]; then
  echo "FAIL [8554]: state refresh-observed recorded an unset ManagedScalingPolicy as ${REFRESHED_MSP}" >&2
  exit 1
fi
aws emr put-managed-scaling-policy --cluster-id "${CID_P3E}" --region "${REGION}" \
  --managed-scaling-policy "${MSP_LIMITS}" \
  || { echo "FAIL [8554]: put-managed-scaling-policy on ${CID_P3E} failed" >&2; exit 1; }
MSP_AFTER="$(msp_drift_paths)" || exit 1
if [ "${MSP_AFTER}" = "[]" ]; then
  echo "FAIL [8554]: the ManagedScalingPolicy put out of band was not reported (drift read the cluster clean)" >&2
  exit 1
fi
MSP_REVERT_LOG="$(mktemp)"
MSP_REVERT_RC=0
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --revert --yes >"${MSP_REVERT_LOG}" 2>&1 || MSP_REVERT_RC=$?
if [ "${MSP_REVERT_RC}" -ne 0 ]; then
  echo "FAIL [8554]: drift --revert exited ${MSP_REVERT_RC}" >&2
  sed 's/\x1b\[[0-9;]*m//g' "${MSP_REVERT_LOG}" >&2
  rm -f "${MSP_REVERT_LOG}"
  exit 1
fi
rm -f "${MSP_REVERT_LOG}"
MSP_LIVE="$(live_msp)" || { echo "FAIL [8554]: get-managed-scaling-policy on ${CID_P3E} failed" >&2; exit 1; }
if [ "${MSP_LIVE}" != "None" ]; then
  echo "FAIL [8554]: the revert left the ManagedScalingPolicy in place (MaximumCapacityUnits '${MSP_LIVE}')" >&2
  exit 1
fi
MSP_RESTORED="$(msp_drift_paths)" || exit 1
if [ "${MSP_RESTORED}" != "[]" ]; then
  echo "FAIL [8554]: ManagedScalingPolicy still reported after the revert: ${MSP_RESTORED}" >&2
  exit 1
fi
echo "    OK: clean after deploy; out-of-band policy reported at ${MSP_AFTER}; --revert removed it; clean again"

echo "==> Phase 3g: an accepted undeclared ManagedScalingPolicy survives an in-place deploy (#8554)"
aws emr put-managed-scaling-policy --cluster-id "${CID_P3E}" --region "${REGION}" \
  --managed-scaling-policy "${MSP_LIMITS}" \
  || { echo "FAIL [8554]: put-managed-scaling-policy on ${CID_P3E} failed" >&2; exit 1; }
MSP_ACCEPT_RC=0
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --accept --yes >/dev/null 2>&1 || MSP_ACCEPT_RC=$?
if [ "${MSP_ACCEPT_RC}" -ne 0 ]; then
  echo "FAIL [8554]: drift --accept exited ${MSP_ACCEPT_RC}" >&2
  exit 1
fi
MSP_ACCEPTED="$(msp_drift_paths)" || exit 1
if [ "${MSP_ACCEPTED}" != "[]" ]; then
  echo "FAIL [8554]: ManagedScalingPolicy still reported after drift --accept: ${MSP_ACCEPTED}" >&2
  exit 1
fi
P3G_LOG="$(mktemp)"
P3G_RC=0
env -u CDKD_TEST_REMOVAL CDKD_TEST_UPDATE=true CDKD_TEST_INSTANCES_REPLACE=true \
  CDKD_TEST_INSTANCES_IN_PLACE=true CDKD_TEST_INSTANCES_REMOVAL=true \
  node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${P3G_LOG}" 2>&1 || P3G_RC=$?
if [ "${P3G_RC}" -ne 0 ]; then
  sed 's/^/  /' "${P3G_LOG}"
  echo "FAIL [8554]: the in-place deploy exited ${P3G_RC}" >&2
  rm -f "${P3G_LOG}"
  exit 1
fi
rm -f "${P3G_LOG}"
CID_P3G="$(state_query 'st.resources["Cluster"]?.physicalId')"
if [ "${CID_P3G}" != "${CID_P3E}" ]; then
  echo "FAIL [8554]: the cluster was REPLACED (${CID_P3E} -> ${CID_P3G}); the deploy is in place" >&2
  exit 1
fi
MSP_KEPT="$(msp_drift_paths)" || exit 1
if [ "${MSP_KEPT}" != "[]" ]; then
  echo "FAIL [8554]: the accepted ManagedScalingPolicy was reported again after an in-place deploy: ${MSP_KEPT}" >&2
  exit 1
fi
MSP_LIVE_P3G="$(live_msp)" || { echo "FAIL [8554]: get-managed-scaling-policy on ${CID_P3E} failed" >&2; exit 1; }
if [ "${MSP_LIVE_P3G}" != "4" ]; then
  echo "FAIL [8554]: the in-place deploy changed the accepted ManagedScalingPolicy (MaximumCapacityUnits '${MSP_LIVE_P3G}')" >&2
  exit 1
fi
echo "    OK: accepted policy kept through the in-place deploy; drift clean; policy still live"

echo "==> Phase 3h: a cluster with an automatic scaling policy has no managed policy, and drift reads it so (#9821)"
aws emr remove-managed-scaling-policy --cluster-id "${CID_P3E}" --region "${REGION}" \
  || { echo "FAIL [9821]: remove-managed-scaling-policy on ${CID_P3E} failed" >&2; exit 1; }
MSP_REMOVED="$(msp_drift_paths)" || exit 1
if [ "${MSP_REMOVED}" = "[]" ]; then
  echo "FAIL [9821]: the accepted ManagedScalingPolicy, removed out of band, was not reported" >&2
  exit 1
fi
P3H_LOG="$(mktemp)"
P3H_RC=0
env -u CDKD_TEST_REMOVAL CDKD_TEST_UPDATE=true CDKD_TEST_INSTANCES_REPLACE=true \
  CDKD_TEST_INSTANCES_IN_PLACE=true CDKD_TEST_INSTANCES_REMOVAL=true CDKD_TEST_AUTO_SCALING=true \
  node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${P3H_LOG}" 2>&1 || P3H_RC=$?
if [ "${P3H_RC}" -ne 0 ]; then
  sed 's/^/  /' "${P3H_LOG}"
  echo "FAIL [9821]: the deploy adding AutoScalingPolicy to the core group exited ${P3H_RC}" >&2
  rm -f "${P3H_LOG}"
  exit 1
fi
CID_P3H="$(state_query 'st.resources["Cluster"]?.physicalId')"
if [ "${CID_P3H}" != "${CID_P3E}" ]; then
  echo "FAIL [9821]: the cluster was REPLACED (${CID_P3E} -> ${CID_P3H}); the deploy is in place" >&2
  exit 1
fi
MSP_REFUSAL=""
for _ in 1 2 3 4 5 6 7 8 9 10 11 12; do
  MSP_REFUSAL="$(live_msp 2>&1)" || true
  grep -qF "Managed scaling not available for clusters with existing auto scaling policies" <<<"${MSP_REFUSAL}" && break
  sleep 10
done
if ! grep -qF "Managed scaling not available for clusters with existing auto scaling policies" <<<"${MSP_REFUSAL}"; then
  echo "FAIL [9821]: precondition: EMR answers get-managed-scaling-policy with '${MSP_REFUSAL}', not the refusal under test" >&2
  exit 1
fi
MSP_REFUSED="$(msp_drift_paths)" || exit 1
if [ "${MSP_REFUSED}" != "${MSP_REMOVED}" ]; then
  echo "FAIL [9821]: beside an automatic policy the removed ManagedScalingPolicy reads '${MSP_REFUSED}', expected '${MSP_REMOVED}'" >&2
  exit 1
fi
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --accept --yes >"${P3H_LOG}" 2>&1 || {
  sed 's/^/  /' "${P3H_LOG}"
  echo "FAIL [9821]: drift --accept exited non-zero" >&2
  exit 1
}
P3H_RC=0
P3H_REPORT="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json 2>"${P3H_LOG}")" || P3H_RC=$?
if ! jq -e 'length > 0 and all(.[]; any(.clean[]; .logicalId == "Cluster"))' <<<"${P3H_REPORT}" >/dev/null \
  || grep -q "ManagedScalingPolicy" "${P3H_LOG}"; then
  sed 's/^/  /' "${P3H_LOG}"
  echo "FAIL [9821]: cdkd drift (exit ${P3H_RC}) did not compare the cluster in full and clean beside an automatic scaling policy: ${P3H_REPORT}" >&2
  exit 1
fi
rm -f "${P3H_LOG}"
echo "    OK: EMR refuses the read, and drift compares the cluster in full"

echo "==> Phase 4: destroy (EMR termination takes a few minutes)"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

FINAL_STATE="$(strict_cluster_state "${CID_P2}" 2>/dev/null)" && FINAL_RC=0 || FINAL_RC=$?
if [ ${FINAL_RC} -ne 0 ]; then
  echo "FAIL: could not read cluster ${CID_P2} state after destroy (DescribeCluster failed)" >&2
  echo "      refusing to report PASS on an unverified termination check" >&2
  exit 1
fi
if [ "${FINAL_STATE}" != "TERMINATED" ] && [ "${FINAL_STATE}" != "TERMINATED_WITH_ERRORS" ]; then
  echo "FAIL: EMR cluster ${CID_P2} not terminated after destroy (state '${FINAL_STATE}')" >&2
  exit 1
fi
echo "    cluster ${FINAL_STATE} (by id)"
FINAL_STATE="$(strict_cluster_state "${CID_P3C}")" || { echo "FAIL: could not read the replacement cluster ${CID_P3C} after destroy (DescribeCluster failed)" >&2; exit 1; }
if [ "${FINAL_STATE}" != "TERMINATED" ] && [ "${FINAL_STATE}" != "TERMINATED_WITH_ERRORS" ]; then
  echo "FAIL: the replacement EMR cluster ${CID_P3C} not terminated after destroy (state '${FINAL_STATE}')" >&2
  exit 1
fi
if [ "${CID_P3C_OLD}" != "${CID_P2}" ]; then
  FINAL_STATE="$(strict_cluster_state "${CID_P3C_OLD}")" || { echo "FAIL: could not read the replaced cluster ${CID_P3C_OLD} after destroy (DescribeCluster failed)" >&2; exit 1; }
  if [ "${FINAL_STATE}" != "TERMINATED" ] && [ "${FINAL_STATE}" != "TERMINATED_WITH_ERRORS" ]; then
    echo "FAIL: the cluster Phase 3c replaced, ${CID_P3C_OLD}, is '${FINAL_STATE}' after destroy" >&2
    exit 1
  fi
fi
assert_gone "security group ${EXTRA_SG} (ExtraMasterSg) still exists after destroy" \
  aws ec2 describe-security-groups --group-ids "${EXTRA_SG}" --region "${REGION}"
echo "    replacement cluster ${CID_P3C} and replaced ${CID_P3C_OLD} terminated, ${EXTRA_SG} deleted"
FINAL_STATE="$(strict_cluster_state "${SESSION_CID}")" || { echo "FAIL: could not read SessionCluster ${SESSION_CID} after destroy (DescribeCluster failed)" >&2; exit 1; }
if [ "${FINAL_STATE}" != "TERMINATED" ] && [ "${FINAL_STATE}" != "TERMINATED_WITH_ERRORS" ]; then
  echo "FAIL: SessionCluster ${SESSION_CID} not terminated after destroy (state '${FINAL_STATE}')" >&2
  exit 1
fi
echo "    SessionCluster ${SESSION_CID} terminated"

LEFTOVERS=""
LEAK_CHECK_OK=false
for attempt in 1 2 3; do
  if LEFTOVERS="$(strict_active_tagged_cluster_ids)"; then
    LEAK_CHECK_OK=true
    break
  fi
  echo "    warn: 'aws emr list-clusters --active' failed (attempt ${attempt}/3), retrying" >&2
  sleep 5
done
if [ "${LEAK_CHECK_OK}" != "true" ]; then
  echo "FAIL: could not determine whether ACTIVE EMR clusters remain (AWS API calls failed 3x)" >&2
  echo "      refusing to report PASS on an unverified leak check — check the account manually" >&2
  exit 1
fi
if [ -n "${LEFTOVERS}" ]; then
  echo "FAIL: ACTIVE EMR cluster(s) with tag ${CLEANUP_TAG_KEY}=${CLEANUP_TAG_VALUE} still exist after destroy: ${LEFTOVERS}" >&2
  exit 1
fi
echo "    no active cluster with the fixture tag remains (verified, not inferred from a failed call)"

HEAD_ERR="$(aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" 2>&1 >/dev/null)" \
  && HEAD_RC=0 || HEAD_RC=$?
if [ "${HEAD_RC}" -eq 0 ]; then
  echo "FAIL: state file ${STATE_KEY} still exists after destroy" >&2
  exit 1
fi
if ! grep -qiE '404|Not Found' <<<"${HEAD_ERR}"; then
  echo "FAIL: could not determine whether ${STATE_KEY} still exists — head-object failed with:" >&2
  echo "      ${HEAD_ERR}" >&2
  echo "      refusing to report PASS on an unverified leak check" >&2
  exit 1
fi
echo "    cdkd state removed (confirmed via a 404, not an ambiguous error)"

echo "[verify] PASS — AWS::EMR::Cluster SDK provider: deploy + in-place update (incl. tag removal) + StepConcurrencyLevel removal warning + import round-trip (orphan -> import -> observedProperties from live AWS) + fix-forward of a failed CREATE (#4606) + Instances change replaces the cluster (#5418) + core resize / UnhealthyNodeReplacement in place (#5422) + drift --revert over a list entry EMR filled in (#9815) + UnhealthyNodeReplacement removal resets to true (#8006) + SessionEnabled / MonitoringConfiguration on RunJobFlow (#5824) + an undeclared KeepJobFlowAliveWhenNoSteps keeps the cluster (#9002) + drift beside an automatic scaling policy (#9821) + destroy (TERMINATED) all passed"
