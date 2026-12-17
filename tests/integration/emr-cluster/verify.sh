#!/usr/bin/env bash
# verify.sh — cdkd AWS::EMR::Cluster SDK provider integ (issue #1043).
#
# The type was ProvisioningType: NON_PROVISIONABLE when the provider landed
# (AWS has since given it Cloud Control handlers) — this fixture proves the
# SDK provider end to end with
# the smallest / cheapest legal shape: a single master node (1x m5.xlarge, no
# core/task), emr-7.9.0, in a public subnet.
#
# Phases:
#   1. Deploy the cluster (+ minimal VPC + EMR default roles). Assert via
#      `aws emr describe-cluster` that it is WAITING/RUNNING, that the
#      MasterPublicDNS output (Fn::GetAtt) matches AWS, that the baseline
#      tags / StepConcurrencyLevel / AutoTerminationPolicy reached AWS, and
#      that state routes it via the SDK provider (provisionedBy=sdk).
#      The same deploy creates `SessionCluster` (issue #5824), carrying the
#      create-only `SessionEnabled` and `MonitoringConfiguration`; assert via
#      `describe-cluster` that both reached AWS with non-default values and
#      that it routes via the SDK provider. It is identical in every later
#      phase, so no later deploy touches it, and Phase 4 asserts the destroy
#      terminated it.
#   2. Re-deploy with CDKD_TEST_UPDATE=true: StepConcurrencyLevel 1 -> 5
#      (ModifyCluster) + AutoTerminationPolicy IdleTimeout 3600 -> 7200
#      (PutAutoTerminationPolicy) + tag value change AND tag removal (AddTags
#      / RemoveTags). Assert the ClusterId is UNCHANGED (in-place, no replace).
#      (VisibleToAllUsers is intentionally NOT exercised — AWS deprecated it,
#      so SetVisibleToAllUsers(false) is a no-op; the provider still issues the
#      call and its unit tests cover the mapping.)
#   2b. Re-deploy with CDKD_TEST_REMOVAL=true (issue #1160): StepConcurrencyLevel
#      is DROPPED from the template while a `removal` tag is added. Assert the
#      deploy succeeds and warns naming the removed property and saying
#      CloudFormation keeps it too, the live StepConcurrencyLevel stays 5 (cdkd
#      sends no reset), and the companion tag landed.
#   2c. Re-deploy with CDKD_TEST_MALFORMED_SCALING_POLICY=true (issue #7946):
#      a non-object ManagedScalingPolicy must be refused before any call.
#   3. Import round-trip (issue #1090, follow-up to PR #1080 which added the
#      provider's `import()` / `readCurrentState()`): drop ONLY the cluster
#      row from cdkd state via `cdkd orphan <stack>/<constructPath>` (AWS
#      untouched — the cluster must still be live afterwards), then re-adopt
#      it with `cdkd import --resource <logicalId>=<clusterId>` (selective
#      mode). Assert the re-adopted row carries the SAME physical id / type /
#      provisionedBy, that the unlisted sibling rows (VPC / IAM / SG) survived
#      the selective merge, and that `observedProperties` was seeded from the
#      LIVE cluster by `readCurrentState` (this is the assertion that actually
#      exercises PR #1080 against real AWS — it must reflect the Phase 2
#      UPDATE values, not the template's).
#   3b. Fix-forward of a failed cluster CREATE (issue #4606): a `--no-rollback`
#      deploy, run as a role denied `SetTerminationProtection`, adds
#      `OrphanCluster` with a bootstrap action that cannot be fetched; the
#      cluster terminates with errors, the create's own cleanup is denied, and
#      the journal holds it as a proven orphan. The fix-forward redeploy under
#      the same logical id succeeds, names the earlier cluster as already
#      terminated (deleted from the journal), keeps the new one and exits 0; a
#      plain deploy then removes the new one.
#   3c. An `Instances` change CloudFormation replaces (issue #5418):
#      `Instances.AdditionalMasterSecurityGroups` gains a fixture-owned SG.
#      `cdkd diff` must mark Instances `[requires replacement]`; a plain
#      deploy is refused (the type is in the stateful-recreate guard set) and
#      leaves the cluster alone; `--force-stateful-recreation` replaces it — a
#      new ClusterId carrying the SG (and a one-node core group for 3d), the old cluster TERMINATING/TERMINATED.
#   3d. `Instances` changes CloudFormation applies in place (issue #5422):
#      the replacement's core group 1 -> 2 and `UnhealthyNodeReplacement:
#      false`. Assert the ClusterId is unchanged, the core group is 2/2
#      RUNNING (the deploy waited for the resize) and the flag reached AWS.
#   3e. `UnhealthyNodeReplacement` removed (go-to-k/cdkd#8006): the template
#      drops it while the core group stays at 2. CloudFormation fails this
#      removal; cdkd sends EMR's default. Assert the ClusterId is unchanged
#      and the flag reads True (3d asserted False first).
#   3f. (go-to-k/cdkd#8554) A ManagedScalingPolicy the template never
#      declares, put out of band on the core-group cluster, is reported by
#      `cdkd drift`, and `drift --revert` removes it.
#   3g. (go-to-k/cdkd#8554) The same policy put again and accepted
#      (`drift --accept`) survives an in-place deploy: drift stays clean and
#      the policy stays live.
#   4. Destroy + assert the cluster is TERMINATED (an EMR cluster bills per
#      instance-hour, so a leftover is never acceptable) with no ACTIVE
#      cluster carrying the fixture tag, and the cdkd state file is removed.
#      Phase 3c's replacement already terminated the re-adopted cluster
#      THROUGH its imported state record (the round-trip is only proven if it
#      terminates from it); this destroy terminates the replacement, and both
#      ids, plus the Phase 3c SG, are asserted gone.
#
# NOTE: EMR cluster creation to WAITING takes ~5-15 minutes and termination a
# few more — expect a total wall clock of 20-40 minutes. Phase 3 adds only a
# few AWS API calls against the ALREADY-RUNNING cluster (no second cluster is
# launched), so it costs ~1 minute of wall clock and zero extra instance-hours
# — which is why the round-trip extends this fixture instead of standing up a
# dedicated `emr-import` one.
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

STACK="CdkdEmrClusterExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
CLUSTER_NAME="cdkd-integ-emr"
CLEANUP_TAG_KEY="cdkd-integ"
CLEANUP_TAG_VALUE="emr-cluster"
# Issue #5824: SessionCluster's configured log group (lib/emr-cluster-stack.ts
# SESSION_LOG_GROUP_NAME). Not a stack resource, and the instance profile
# cannot create it; read in Phase 1 and deleted by cleanup in case anything
# did create it.
SESSION_LOG_GROUP="/cdkd-integ/emr-cluster/session"
# Phase 2b (issue #1160): the provider's removal warning. The needle names the
# removed property; the sentinel is an independent substring of the same line,
# so a reworded warning fails loudly instead of reading as "not fired".
REMOVAL_NEEDLE="(AWS::EMR::Cluster): property StepConcurrencyLevel was removed from the template and keeps its current AWS value, as CloudFormation leaves it"
REMOVAL_SENTINEL="ModifyCluster keeps a setting it is not sent"
# Phase 3 (issue #8214): the import's report that it recorded AWS's values for
# the properties the template changes. A `${}`-free fragment of the literal in
# src/cli/commands/import/pending-changes.ts, so `grep -rlF` finds it there.
IMPORT_RECORDED_NEEDLE="State records AWS's values for those properties"
# The shared caller's line for a removal no provider handles. It claims a
# CloudFormation reset, which CloudFormation does not do for this property
# (CFn A/B on issue #1160), so it must not name the cluster.
SHARED_REMOVAL_CLAIM="(CloudFormation would reset it to its default)"
# Deploy logs, streamed through `tee` and read back for the greps; removed by
# cleanup on every exit path.
PHASE2_LOG=""
PHASE2B_LOG=""
# Phase 3: the re-adopting import's log, grepped for IMPORT_RECORDED_NEEDLE.
IMPORT_LOG=""
# Phase 3b (issue #4606): the rollback journal, the deploy log the phase greps,
# and the role its injection deploy runs as: this run's own, deleted by name;
# the stale sweep finds any run's by the literal prefix.
JOURNAL_KEY="cdkd/${STACK}/${REGION}/rollback-journal.json"
FF_LOG=""
# Phase 3c (issue #5418): the diff / deploy log it greps.
P3C_LOG=""
# Phase 3d (issue #5422): its deploy log.
P3D_LOG=""
DENY_ROLE="cdkd-emr-ff-deny-$(date +%s)-$$"
DENY_POLICY_NAME="cdkd-emr-ff-deny"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

# `aws emr list-instance-groups` is NOT an AWS CLI command: the CLI REMOVES it
# from the `aws emr` command table (awscli/customizations/removals.py) even
# though the EMR API operation exists and every SDK exposes it, so the CLI
# answers `Found invalid choice 'list-instance-groups'`. On a machine with
# `cli_auto_prompt` enabled that error instead surfaces as
# `Warning: Input is not a terminal (fd=0).` + `[Errno 22] Invalid argument`
# (or a hang), because the CLI tries to open its interactive prompter — which is
# how this was first misdiagnosed as an "AWS CLI customization". Read the
# per-group `Configurations` through the SDK instead — the repo root already
# depends on @aws-sdk/client-emr, so no extra install is needed.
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

# Ids of ACTIVE (not terminated) clusters named like the fixture and carrying
# the fixture's constant tag.
# Ids of ACTIVE clusters named like the fixture and carrying its constant tag.
# Returns NON-ZERO if any underlying AWS call fails, so a caller can tell
# "no leftover clusters" apart from "could not determine". This matters for
# the post-destroy leak assertion: a throttled / failed `list-clusters` prints
# nothing, and a naive caller would read that as "nothing leaked" and pass.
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

# Best-effort variant for cleanup(), where a transient API failure should not
# abort the teardown — the EXIT trap runs with `set +eu` and any leftover is
# caught by the next run's pre-run cleanup.
active_tagged_cluster_ids() {
  strict_active_tagged_cluster_ids 2>/dev/null || true
}

# Cluster state, assertion-grade: prints the state and returns 0, or returns
# non-zero with the AWS error on stderr.
#
# There is deliberately NO best-effort variant that swallows the failure. The
# swallowing form is a trap in assertion position: `X="$(probe ...)"` under
# `set -e` aborts the script at the ASSIGNMENT, so the FAIL branch never runs,
# the diagnostic never prints, and the exit code is the AWS CLI's rather than
# ours. Callers use the `&& rc=0 || rc=$?` form and report properly; the two
# polling callers pass `2>/dev/null` at the call site when they genuinely
# tolerate "don't know".
strict_cluster_state() {
  aws emr describe-cluster --cluster-id "$1" --region "${REGION}" \
    --query 'Cluster.Status.State' --output text
}

# Poll until the cluster reaches a terminal state. Returns non-zero on
# timeout OR if the state could never be read.
#
# An API failure must NOT read as TERMINATED: the old `[ -z "${st}" ]` branch
# returned success on a throttle, so cleanup would walk into the VPC teardown
# with a live cluster still holding ENIs and silently orphan the VPC. Billing
# is already stopped by the preceding terminate, so this is a teardown-
# completeness bug rather than a cost leak — but it must be loud.
wait_cluster_terminated() {
  local id="$1"
  local deadline=$((SECONDS + 1800))
  local st rc
  while [ ${SECONDS} -lt ${deadline} ]; do
    st="$(strict_cluster_state "${id}" 2>/dev/null)" && rc=0 || rc=$?
    if [ ${rc} -ne 0 ]; then
      # DescribeCluster failing for an id that existed usually means it aged
      # out of the API — treat as gone ONLY after re-confirming it is not in
      # the active list; otherwise keep polling.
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

# Delete one Phase 3b deny role by name. Idempotent and soft-failing.
delete_deny_role() { # usage: delete_deny_role <role-name>
  (
    # Best-effort, in a subshell: the caller's errexit is untouched.
    set +eu
    aws iam delete-role-policy --role-name "$1" --policy-name "${DENY_POLICY_NAME}" >/dev/null 2>&1
    if aws iam delete-role --role-name "$1" >/dev/null 2>&1; then
      echo "    deleted deny role $1"
    elif aws iam get-role --role-name "$1" >/dev/null 2>&1; then
      # Still there (a throttle, a failed delete): say so. A role that never
      # existed (the pre-run cleanup) stays silent.
      echo "    WARN: could not delete role $1; delete it by hand" >&2
    fi
  )
}

# Delete Phase 3b deny roles an earlier run left behind (a SIGKILL skips the
# trap): only roles with the literal prefix, carrying the fixture's tag, and
# created more than 2 hours ago -- their trust policy has expired by then
# (`DateLessThan`), so a concurrent run's live role is never one of them.
sweep_stale_deny_roles() {
  (
    set +eu
    cutoff="$(node -e 'process.stdout.write(new Date(Date.now()-2*3600e3).toISOString().slice(0,19))')"
    aws iam list-roles \
      --query "Roles[?starts_with(RoleName, 'cdkd-emr-ff-deny-')].[RoleName,CreateDate]" \
      --output text 2>/dev/null | while read -r r created; do
      [ -z "${r}" ] || [ "${r}" = "None" ] && continue
      # ISO-8601 UTC sorts lexically; compare to the second.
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
  # Only THIS run's role: another run's may be live.
  delete_deny_role "${DENY_ROLE}"
  # ORDER MATTERS — the tag-scoped cluster sweep MUST run before
  # `state destroy`. The sweep finds the cluster by NAME + TAG, so it works
  # whether or not the cluster is still tracked in cdkd state; `state destroy`
  # only knows what state records. Phase 3 deliberately creates a window (the
  # `cdkd orphan` -> `cdkd import` gap) where the cluster is LIVE but ABSENT
  # from state, and an interrupted run can leave the fixture exactly there.
  # With `state destroy` first, it would skip the untracked cluster, walk
  # straight into the VPC teardown, and block indefinitely on `delete-vpc`
  # because the running cluster's EC2 instances / ENIs hold the subnets — the
  # terminate below would never be reached while the cluster kept billing.
  # (Observed live: an interrupted run wedged here for 18+ minutes.)
  # Terminate any leftover active cluster (disable termination protection
  # first, defensively) and wait until it is gone — its ENIs / EC2 instances
  # block the VPC teardown below and it bills per instance-hour.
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

  # Skip the VPC sweep if a cluster may still be alive — its ENIs / EC2
  # instances would make every delete below fail anyway, and blindly deleting
  # subnets/SGs around a live cluster just produces a half-torn VPC that is
  # harder to reason about than an intact one.
  if [ "${cluster_wait_failed}" = "true" ]; then
    echo "    WARNING: skipping the VPC sweep — a cluster may still be running." >&2
    echo "             Re-run verify.sh (its pre-run cleanup retries) or check:" >&2
    echo "             aws emr list-clusters --active --region ${REGION}" >&2
  else
  # Best-effort teardown of the fixture VPC (found via the CDK Name tag).
  for vpcid in $(aws ec2 describe-vpcs --region "${REGION}" \
    --filters "Name=tag:Name,Values=${STACK}/Vpc" \
    --query 'Vpcs[].VpcId' --output text 2>/dev/null); do
    echo "    deleting leftover VPC ${vpcid}"
    # EMR auto-creates ElasticMapReduce-master / -slave security groups in the
    # cluster's VPC (NOT part of the CDK template, so cdkd's destroy never
    # touches them) and they reference EACH OTHER, so a plain delete-security-
    # group fails with DependencyViolation and orphans the whole VPC. Revoke
    # every ingress/egress rule on all non-default SGs FIRST, then delete.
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

  # Issue #5824: SessionCluster's log group, once no cluster can write to it.
  if [ "${cluster_wait_failed}" != "true" ]; then
    aws logs delete-log-group --log-group-name "${SESSION_LOG_GROUP}" \
      --region "${REGION}" >/dev/null 2>&1
  fi

  # The lock is always safe to drop — it only blocks the next run.
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi

  # state.json is NOT safe to drop blindly. Nothing in this cleanup sweeps the
  # fixture's own IAM roles, so if `state destroy` failed partway the state file is the only
  # record of what actually leaked — deleting it destroys the evidence and
  # leaves orphans nothing points at. Keep it whenever the teardown was not
  # confirmed clean.
  if [ -n "${STATE_BUCKET:-}" ]; then
    if [ "${state_destroy_ok}" = "true" ] && [ "${cluster_wait_failed}" != "true" ]; then
      aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    elif ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"; then
      # Only warn when state.json actually EXISTS. This cleanup also runs at
      # pre-run (nothing deployed yet) and after a clean PASS (the main flow
      # already destroyed the stack and confirmed the 404), and warning on
      # those paths reads like a leak report on a clean run (issue #1339).
      # An undetermined probe (throttle / auth) hard-fails via gone_probe
      # rather than silently skipping or fabricating the warning.
      echo "    WARNING: leaving ${STATE_KEY} in place — teardown was not confirmed clean." >&2
      echo "             It is the only record of what may have leaked. Inspect with:" >&2
      echo "             aws s3 cp s3://${STATE_BUCKET}/${STATE_KEY} -" >&2
    fi
  fi
  set -eu
}

# INT / TERM need their OWN handlers that exit explicitly. A bare
# `trap cleanup INT` would run cleanup and then RETURN to the interrupted
# point, letting the script resume and potentially exit 0 — i.e. report PASS
# for a run that was killed partway through. The explicit `exit 130` / `143`
# (128 + signal) also make a harness timeout distinguishable from a real
# failure. Cleanup is idempotent, so the re-entry via the EXIT trap is a
# fast no-op once the sweep above has already run.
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

# Evaluate a JS expression against the parsed `state show --json` payload.
# `st` is the StackState object; the expression's value is printed raw (an
# `undefined` / `null` result prints as the empty string so callers can test
# with `[ -z ... ]`). Keeps the Phase 3 assertions readable instead of
# repeating a 200-char `node -e` per check. Arguments after the expression
# reach it as `args`, so a value from AWS is never spliced into the code.
#
# A missing / unreadable state payload is reported as an explicit diagnostic
# rather than a bare JSON parse trace. Callers assign in the `X="$(state_query
# ...)"` form, which under `set -e` aborts at the assignment — so without this
# message the run would die with no indication of which step failed or why.
# (`state_json` itself swallows stderr, so "no state" and "AWS call failed"
# both arrive here as empty input.)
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

# Logical id of the EMR cluster row in state. Derived (not hardcoded to
# `Cluster`) so a future CDK logical-id hashing change does not silently
# break the phase. `SessionCluster` (issue #5824) is the other cluster in
# every phase, so it is excluded by name.
cluster_logical_id() {
  state_query 'Object.keys(st.resources).find((k) => st.resources[k].resourceType === "AWS::EMR::Cluster" && !k.startsWith("SessionCluster")) || ""'
}

# --- Phase 1: deploy baseline ------------------------------------------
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

# --- Phase 1a: declared AutoTerminationPolicy drift (issue #6854) ---------
# AutoTerminationPolicy used to be skipped whole by drift. It is now read
# (GetAutoTerminationPolicy) and compared when declared. Only this cluster's
# AutoTerminationPolicy paths are asserted (the stack's other drift is not
# this arm's subject): none before, one after an out-of-band
# PutAutoTerminationPolicy, none again once it is put back.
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

# Fn::GetAtt MasterPublicDNS output must match the AWS-side value.
if [ -z "${DNS_OUT}" ] || [ "${DNS_OUT}" != "${DNS_AWS}" ]; then
  echo "FAIL: MasterPublicDns output '${DNS_OUT}' does not match AWS MasterPublicDnsName '${DNS_AWS}'" >&2
  exit 1
fi
echo "    Fn::GetAtt MasterPublicDNS matches AWS (${DNS_OUT})"

# Baseline tags reached AWS.
ENV_TAG_P1="$(aws emr describe-cluster --cluster-id "${CID_P1}" --region "${REGION}" \
  --query "Cluster.Tags[?Key=='env'].Value | [0]" --output text)"
DROPME_P1="$(aws emr describe-cluster --cluster-id "${CID_P1}" --region "${REGION}" \
  --query "Cluster.Tags[?Key=='dropme'].Value | [0]" --output text)"
if [ "${ENV_TAG_P1}" != "test" ] || [ "${DROPME_P1}" != "yes" ]; then
  echo "FAIL: Phase 1 expected tags env=test dropme=yes, got env='${ENV_TAG_P1}' dropme='${DROPME_P1}'" >&2
  exit 1
fi
echo "    baseline tags reached AWS (env=test, dropme=yes)"

# The cluster must route via the SDK provider (catch a routing flip).
PROVISIONED_BY="$(state_query 'st.resources["'"$(cluster_logical_id)"'"]?.provisionedBy')"
if [ "${PROVISIONED_BY}" != "sdk" ]; then
  echo "FAIL: expected EMR cluster provisionedBy=sdk, got '${PROVISIONED_BY}'" >&2
  exit 1
fi
echo "    cluster routed via SDK provider (provisionedBy=sdk)"

# --- Assertions: issue #5824 SessionEnabled / MonitoringConfiguration ---
# Both are create-only and were wired into RunJobFlow by #5824; before it
# the SDK provider did not declare them, and AWS::EMR::Cluster has no Cloud
# Control route, so the deploy was refused. Every expected value differs from
# AWS's default, so a value the request did not carry reads back as the
# default and fails here.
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
  --query 'Cluster.{state: Status.State, session: SessionEnabled, cw: MonitoringConfiguration.CloudWatchLogConfiguration}' \
  --output json)" || { echo "FAIL [5824]: describe-cluster ${SESSION_CID} failed" >&2; exit 1; }
echo "    SessionCluster ${SESSION_CID}: ${SESSION_JSON}"
SESSION_CHECK="$(node -e '
const c = JSON.parse(process.argv[1]);
const cw = c.cw || {};
const lt = cw.LogTypes || {};
const bad = [];
if (c.state !== "WAITING" && c.state !== "RUNNING") bad.push(`state ${c.state}`);
if (c.session !== true) bad.push(`SessionEnabled ${c.session}`);
if (cw.Enabled !== true) bad.push(`CloudWatchLogConfiguration.Enabled ${cw.Enabled}`);
if (cw.LogGroupName !== process.argv[2]) bad.push(`LogGroupName ${cw.LogGroupName}`);
if (cw.LogStreamNamePrefix !== "cdkd-integ") bad.push(`LogStreamNamePrefix ${cw.LogStreamNamePrefix}`);
const types = Object.keys(lt).sort().join(",");
const step = (lt.STEP_LOGS || []).slice().sort().join(",");
if (types !== "STEP_LOGS" || step !== "STDERR") bad.push(`LogTypes ${JSON.stringify(lt)}`);
process.stdout.write(bad.join("; "));
' "${SESSION_JSON}" "${SESSION_LOG_GROUP}")" || { echo "FAIL [5824]: could not parse describe-cluster output" >&2; exit 1; }
if [ -n "${SESSION_CHECK}" ]; then
  echo "FAIL [5824]: SessionCluster's declared values did not reach AWS: ${SESSION_CHECK}" >&2
  exit 1
fi
echo "    SessionEnabled=true and the CloudWatch log configuration reached AWS; provisionedBy=sdk"

# --- Assertions: issue #1383 nested-key renames reached AWS ------------
# CFn spells the property bag `ConfigurationProperties` and the step bag
# `StepProperties`, while the SDK members are both `Properties`. The AWS SDK v3
# serializer drops unknown members, so before the fix EVERY application
# configuration silently vanished and the cluster came up unconfigured while
# cdkd reported success. Read the values back from AWS, not from cdkd state.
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

# --- Phase 1b: members the reads return are compared (go-to-k/cdkd#8448) ---
# DescribeCluster / ListInstanceGroups return the cluster and group
# Configurations, KeepJobFlowAliveWhenNoSteps (as AutoTerminate), the group
# EBS volumes and the Kerberos realm; drift used to declare them unreadable.
# Both clusters compare clean right after the deploy (EMR fills an empty
# `Properties` into the nested-only hadoop-env entry and default volumes into
# the master group), an out-of-band ModifyInstanceGroups of the master group's
# configurations is reported at that path, its revert is refused (the group's
# configurations replace the cluster in CloudFormation) before any write, and
# the cluster compares clean once the configurations are put back.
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
  # A reconfiguration took about 2 minutes (measured 2026-12-17); 15 minutes caps it.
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
# go-to-k/cdkd#8510: ListSteps lists every step submitted after creation; only
# the declared `cdkd-integ-step` is compared, matched by name to the oldest
# step of that name, so a later step (here under the declared name, with
# other args) is no drift. Steps are immutable on AWS (no API edits or
# deletes one), so the declared step cannot be drifted out of band; the
# unit tests cover a declared step the read lacks.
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

# --- Phase 2: in-place update ------------------------------------------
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
# Negative control for Phase 2b's needle: this deploy CHANGES
# StepConcurrencyLevel and removes nothing, so the removal warning must not
# appear here.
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

# --- Phase 2b: removal of StepConcurrencyLevel (issue #1160) ------------
# StepConcurrencyLevel leaves the template while its live value is 5 (asserted
# in Phase 2; AWS's default is 1). ModifyCluster keeps a field it is not sent
# and cdkd sends no reset, as CloudFormation leaves it (CFn A/B on issue
# #1160), so: the deploy succeeds, the value STAYS 5, and the deploy names the
# removal in a warning that says CloudFormation keeps it too. A
# `removal` tag is ADDED in the same deploy, so the update demonstrably runs
# beside the removal. Phase 3 below still holds: it reads StepConcurrencyLevel
# 5 and env=changed from the live cluster, and ignores the extra tag.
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
# Needle and sentinel are independent substrings of the SAME warning line: the
# sentinel without the needle means the wording drifted, not that the warning
# did not fire.
if ! grep -qF "${REMOVAL_NEEDLE}" <<<"${PHASE2B_PLAIN}"; then
  if grep -qF "${REMOVAL_SENTINEL}" <<<"${PHASE2B_PLAIN}"; then
    echo "FAIL [phase 2b]: a removal warning fired but no longer reads '${REMOVAL_NEEDLE}' -- the wording drifted; update this fixture" >&2
  else
    echo "FAIL [phase 2b]: removing StepConcurrencyLevel produced no warning (issue #1160: the removal was dropped silently)" >&2
  fi
  exit 1
fi
# One process, not `grep | grep -q`: under pipefail the second grep exiting
# early on a match SIGPIPEs the first, and the pipeline then reads as "no match".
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

# --- Phase 2c: a declared ManagedScalingPolicy cdkd cannot build (issue #7946)
# `ManagedScalingPolicy: 'not-a-policy'` used to route to
# RemoveManagedScalingPolicy and exit 0. CloudFormation refuses it at template
# validation, so cdkd must refuse it before any call: the deploy fails naming
# the block, and the cluster's other settings (IdleTimeout 7200) are untouched.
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

# --- Phase 3: import round-trip (issue #1090) ----------------------------
# Adopt the LIVE cluster back into cdkd state after dropping its row. This is
# the end-to-end proof of the provider's `import()` + `readCurrentState()`
# (PR #1080), which unit tests + a wire-format check covered but no integ did.
#
# Why `cdkd orphan <path>` (per-resource) and not `cdkd state orphan <stack>`
# (whole-stack): the fixture's VPC / IAM / SG rows have no `import()` reachable
# by physical id here, and cdkd deploy does NOT propagate `aws:cdk:path` as an
# AWS tag (AWS reserves the `aws:` prefix), so whole-stack AUTO import cannot
# re-adopt them — they would stay out of state and leak on destroy. Dropping
# only the cluster keeps the destroy path complete AND exercises the selective
# merge, which must preserve every unlisted sibling row.
echo "==> Phase 3: import round-trip (orphan the cluster row, re-adopt via cdkd import)"

CLUSTER_LID="$(cluster_logical_id)"
if [ -z "${CLUSTER_LID}" ]; then
  echo "FAIL: no AWS::EMR::Cluster row found in state before the import round-trip" >&2
  exit 1
fi
RES_COUNT_PRE="$(state_query 'Object.keys(st.resources).length')"
echo "    cluster logical id: ${CLUSTER_LID} (${RES_COUNT_PRE} resource rows in state)"

# Capture one SIBLING row's identity so the post-import check can prove the
# selective merge preserved it byte-for-byte. A row-count check alone is not
# enough: `buildStackState` merges via shallow spread, so a bug that corrupts
# a sibling's physicalId or properties keeps the count intact and passes.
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

# !! INVARIANT — from here until the `cdkd import` below succeeds, the cluster
# !! is LIVE IN AWS BUT ABSENT FROM cdkd STATE, and it is billing per
# !! instance-hour. Nothing state-driven (`cdkd destroy` / `cdkd state
# !! destroy`) can clean it up in this window. The ONLY thing that recovers an
# !! interrupted run here is cleanup()'s tag-scoped sweep, which finds the
# !! cluster by name + `cdkd-integ` tag rather than through state — which is
# !! exactly why that sweep must stay ORDERED BEFORE `state destroy` in
# !! cleanup(). Do not "tidy" that ordering back; see the comment there.
#
# `orphan` takes a CONSTRUCT path, not a logical id — `Cluster` here is the
# construct id from lib/emr-cluster-stack.ts (`new emr.CfnCluster(this,
# 'Cluster')`), a source-level fact, whereas CLUSTER_LID above is a synth
# output read back from state. They happen to match today (a direct stack
# child gets no hash suffix) but are not the same thing.
#
# SYNTH MODE — deliberately BASELINE (no CDKD_TEST_UPDATE), unlike Phase 2.
# This is what makes the observedProperties assertions below meaningful. The
# baseline template says StepConcurrencyLevel 1 / env=test / dropme=yes, while
# the LIVE cluster is at 5 / changed / no-dropme after Phase 2. So a bug that
# seeded `observedProperties` from the template instead of from AWS would
# produce the template's values and FAIL. Under CDKD_TEST_UPDATE=true the two
# are byte-identical and the assertions would pass either way — i.e. they
# would not test anything. STEP 1 below pins this divergence explicitly so
# re-adding CDKD_TEST_UPDATE here breaks loudly rather than silently hollowing
# out the phase.
#
# FLAG NOTE: `orphan` accepts TWO different region flags. `--stack-region`
# selects the STATE RECORD to operate on; `--region` is the general
# AWS-region flag (the highest-precedence region source, NOT a no-op). We pass `--stack-region`
# because it names precisely what this call needs and matches the
# `state show` / `state destroy` invocations above that read the same record.
# The AWS region itself arrives via AWS_REGION, pinned explicitly here so the
# synth / AWS region cannot fall back to the ambient profile when the caller
# left AWS_REGION unset (REGION defaults to us-east-1 in that case, and the
# two must not diverge). Verified against `cdkd orphan --help` and
# src/cli/options.ts (`regionOption`).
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

# `orphan` must NOT touch AWS — the cluster has to still be running for the
# re-adoption to mean anything. Use the STRICT probe: the best-effort one
# would abort the script at this assignment on an API failure, so this FAIL
# branch would never print.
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
# FLAG NOTE: `cdkd import` takes no `--stack-region` (unlike the `state`
# subcommands), so the region reaches import via AWS_REGION. Set it
# explicitly here so the binding does not depend on how verify.sh itself was
# invoked.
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

# --- re-adoption assertions ---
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

# `attributes` are the provider's import() return value, persisted into state
# by PR #1099 (issue #1098 — filed off this fixture's first draft, which could
# only assert an empty map because import discarded them). EMR's
# buildAttributes emits `Id` and `MasterPublicDNS` from DescribeCluster, so
# these are AWS-sourced values and must match the live cluster.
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

# Selective mode is a MERGE — the unlisted sibling rows must all survive.
RES_COUNT_POST="$(state_query 'Object.keys(st.resources).length')"
if [ "${RES_COUNT_POST}" != "${RES_COUNT_PRE}" ]; then
  echo "FAIL: selective import should restore the row count to ${RES_COUNT_PRE}, got ${RES_COUNT_POST}" >&2
  exit 1
fi
# ...and the count alone is not enough. `buildStackState` merges via shallow
# spread, so a bug that corrupts a surviving sibling keeps the count intact.
# Assert the witness row is byte-identical to its pre-orphan self.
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

# `observedProperties` is seeded post-import by the provider's
# `readCurrentState` against the LIVE cluster. These values must reflect the
# Phase 2 UPDATE values rather than the baseline template's — see the SYNTH
# MODE note above.
#
# STEP 1 — pin the divergence. Without it the observed-vs-template
# distinction rests on a comment, and re-adding CDKD_TEST_UPDATE to the import
# above would silently collapse the two into the same values, leaving the
# assertions below passing while testing nothing. Since #8214 an import
# records AWS's value in `properties` for each property the template changes,
# so `properties` no longer carries the template's value; the divergence is
# pinned on what #8214 guarantees instead:
#   (a) the template the import synthesized still says 1 / env=test,
#   (b) the import reported those properties as differing from the template,
#   (c) `properties` holds AWS's values (5 / changed), not the template's.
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
# The keys inside the cluster's own parenthesised list, not anywhere in the line.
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

# STEP 2 — the DISCRIMINATING assertions. Each expected value differs from
# what the import's template holds, so a readCurrentState that echoed the
# template would fail here.
OBS_STEP="$(state_query 'st.resources["'"${CLUSTER_LID}"'"]?.observedProperties?.StepConcurrencyLevel')"
if [ "${OBS_STEP}" != "5" ]; then
  echo "FAIL: observedProperties.StepConcurrencyLevel is '${OBS_STEP}', expected 5 from the live cluster" >&2
  echo "      (template says 1; empty means readCurrentState did not run or was swallowed)" >&2
  exit 1
fi
# Tags come back through normalizeAwsTagsToCfn. Phase 2 changed `env` and
# REMOVED `dropme`; the baseline template still carries env=test + dropme=yes,
# so both directions discriminate.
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
# A field the template NEVER carries in either synth mode (verified against
# cdk.out): the fixture does not set VisibleToAllUsers, but DescribeCluster
# always reports it. Structurally AWS-only, so it holds even if someone later
# re-aligns the template with the live cluster.
OBS_VISIBLE="$(state_query 'st.resources["'"${CLUSTER_LID}"'"]?.observedProperties?.VisibleToAllUsers')"
if [ "${OBS_VISIBLE}" != "true" ]; then
  echo "FAIL: observedProperties.VisibleToAllUsers is '${OBS_VISIBLE}', expected 'true' from DescribeCluster" >&2
  echo "      (this key is absent from the template entirely — it can ONLY come from AWS)" >&2
  exit 1
fi

# STEP 3 — shape assertions. These values are identical in template and AWS,
# so they do NOT discriminate template-vs-AWS; they check that the reverse
# mapping produced the right SHAPE (ListInstanceGroups -> role-keyed CFn
# block), which is the bulk of readCurrentState's work.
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

# --- Phase 3b: the fix-forward of a failed cluster CREATE (issue #4606) ---
# A `--no-rollback` deploy whose CREATE fails after AWS made the resource
# journals it as a proven orphan. The fix-forward redeploy keeps the logical id
# with a valid shape, so the CREATE succeeds and a record under that id holds a
# NEW cluster. `EMRClusterProvider.isSameResource` proves the earlier one is
# another cluster: the deploy settles it (already terminated, so named and
# cleared), keeps the new one, exits 0 and drops the journal. Before #4606 it
# warned, named the earlier one and exited 2.
#
# Every deploy here synths BASELINE (no CDKD_TEST_UPDATE), the template Phase
# 3's import synthesized. Since #8214 that import recorded AWS's values for the
# properties the template changes (StepConcurrencyLevel 5, env=changed,
# AutoTerminationPolicy), so the first deploy here that reaches `Cluster`
# UPDATES it back to the template; the plain deploy closing this phase asserts
# that the update landed.

# The journal's failed operation for a logical id (compact JSON, empty if none).
journal_op() { # usage: journal_op <logical-id> <when>
  local body
  if ! body="$(aws s3 cp "s3://${STATE_BUCKET}/${JOURNAL_KEY}" -)"; then
    echo "FAIL: no rollback journal $2" >&2
    exit 1
  fi
  printf '%s' "${body}" | jq -c --arg id "$1" \
    '[.segments[]?.failedOperations[]? | select(.logicalId == $id)] | last // empty'
}

# The journaled proven orphan's physical id for a logical id, or a FAIL.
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
# RunJobFlow passes both fixture roles; their names are the state records'
# physical ids (CDK roles live at path `/`).
PASS_ROLE_NAMES="$(state_query 'Object.values(st.resources).filter((r) => r.resourceType === "AWS::IAM::Role").map((r) => r.physicalId).join(" ")')"
if [ -z "${ACCOUNT_ID}" ] || [ -z "${CALLER_USERID}" ] || [ "$(printf '%s\n' ${PASS_ROLE_NAMES} | grep -c .)" != "2" ]; then
  echo "FAIL: precondition — account '${ACCOUNT_ID}', caller '${CALLER_USERID}' or the two fixture roles '${PASS_ROLE_NAMES}' are missing" >&2
  exit 1
fi
# Assumable by THIS caller identity only, not by the whole account, and only
# for 2 hours: a role a SIGKILL leaves behind (no trap) expires on its own.
TRUST="$(node -e 'const until=new Date(Date.now()+2*3600e3).toISOString().replace(/\.\d{3}Z$/,"Z");process.stdout.write(JSON.stringify({Version:"2012-10-17",Statement:[{Effect:"Allow",Principal:{AWS:`arn:aws:iam::${process.argv[1]}:root`},Action:"sts:AssumeRole",Condition:{StringEquals:{"aws:userid":process.argv[2]},DateLessThan:{"aws:CurrentTime":until}}}]}))' "${ACCOUNT_ID}" "${CALLER_USERID}")"
# Scoped to what the injection deploy calls, never `*`: the role is assumable
# by the caller for minutes, and an inline `Allow *` would hand it more than
# the caller may have. The stack publishes no assets, so S3 is the state
# bucket only. The Deny makes the create's cleanup fail.
DENY_POLICY="$(node -e 'const [acct,bucket,...roles]=process.argv.slice(1);process.stdout.write(JSON.stringify({Version:"2012-10-17",Statement:[{Effect:"Allow",Action:"s3:*",Resource:[`arn:aws:s3:::${bucket}`,`arn:aws:s3:::${bucket}/*`]},{Effect:"Allow",Action:["elasticmapreduce:*","ec2:Describe*","iam:Get*","iam:List*","cloudformation:Describe*","cloudformation:List*","ssm:GetParameter","ssm:GetParameters","kms:Decrypt","kms:GenerateDataKey","sts:GetCallerIdentity"],Resource:"*"},{Effect:"Allow",Action:"iam:PassRole",Resource:roles.map((r)=>`arn:aws:iam::${acct}:role/${r}`)},{Effect:"Deny",Action:["elasticmapreduce:SetTerminationProtection","elasticmapreduce:TerminateJobFlows"],Resource:"*"}]}))' "${ACCOUNT_ID}" "${STATE_BUCKET}" ${PASS_ROLE_NAMES})"
aws iam create-role --role-name "${DENY_ROLE}" --assume-role-policy-document "${TRUST}" \
  --tags Key=cdkd-integ,Value=emr-cluster >/dev/null
aws iam put-role-policy --role-name "${DENY_ROLE}" --policy-name "${DENY_POLICY_NAME}" \
  --policy-document "${DENY_POLICY}"
# A new role is assumable only once IAM has propagated it.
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
# Process substitution, not a here-string: bash 3.2 backs a here-string with a
# temp file, and these are live credentials.
read -r DENY_AK DENY_SK DENY_ST < <(printf '%s\n' "${DENY_CREDS}")
unset DENY_CREDS
# Run a command as the deny role, in a subshell that EXPORTS the keys: on an
# `env` argv they would be readable in `ps`. A profile in the environment would
# win over the key variables in the SDK's credential chain, so it is dropped.
as_deny_role() {
  (
    unset AWS_PROFILE AWS_DEFAULT_PROFILE
    export AWS_ACCESS_KEY_ID="${DENY_AK}" AWS_SECRET_ACCESS_KEY="${DENY_SK}" AWS_SESSION_TOKEN="${DENY_ST}"
    "$@"
  )
}
# Fresh role credentials can be refused for a while: poll until STS takes them.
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
# STS needs no permission: poll a call only the inline policy grants, so a
# policy not yet in effect fails here rather than as a missing journal below.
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
# Pinned to the injection's mechanism: the bootstrap failure terminated it, and
# its create's cleanup then failed (denied to this role; EMR may also refuse
# the calls on a terminated cluster), which is what journaled it.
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
# Sentinel for that negative grep, independent of its wording: the skip warning
# names the earlier cluster id and tells you to act on it by hand.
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
# The new cluster is the record's: settling the earlier one must not touch it.
FF_STATE="$(strict_cluster_state "${FF_CID}")" || { echo "FAIL: could not read the fix-forward cluster ${FF_CID} (DescribeCluster failed)" >&2; exit 1; }
if [ "${FF_STATE}" != "WAITING" ] && [ "${FF_STATE}" != "RUNNING" ]; then
  echo "FAIL: the fix-forward cluster ${FF_CID} is '${FF_STATE}' (expected WAITING/RUNNING -- the settle must not terminate the record's cluster)" >&2
  exit 1
fi
echo "    OK: the fix-forward settled ${ORPHAN_CID}, kept ${FF_CID} (${FF_STATE}), exited 0 and dropped the journal"

# The fix-forward cluster is a normal state resource: the next plain deploy
# removes it from the template and terminates it.
env -u CDKD_TEST_UPDATE -u CDKD_TEST_REMOVAL node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
FF_FINAL_STATE="$(strict_cluster_state "${FF_CID}")" || { echo "FAIL: could not read the fix-forward cluster ${FF_CID} (DescribeCluster failed)" >&2; exit 1; }
if [ "${FF_FINAL_STATE}" != "TERMINATED" ] && [ "${FF_FINAL_STATE}" != "TERMINATED_WITH_ERRORS" ]; then
  echo "FAIL: the fix-forward cluster ${FF_CID} is '${FF_FINAL_STATE}' after the deploy that removed it" >&2
  exit 1
fi
# #8214's other half: "the next 'cdkd deploy' applies" the template's change the
# import recorded as pending. Phase 3's import left the cluster at AWS's 5; the
# baseline template says 1, so by now a deploy must have sent it.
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

# --- Phase 3c: an Instances change CloudFormation replaces (issue #5418) ---
# The template adds `Instances.AdditionalMasterSecurityGroups` (a fixture-owned
# SG). CloudFormation replaces the cluster for that change (raw CFn A/B on
# #5418). Before the fix the diff called it an in-place update, which the
# provider refused, so the cluster could not be changed at all. Baseline synth
# otherwise, like Phase 3b.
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
# The property line under `[~] Cluster`. Its sentinel is the same line without
# the marker, so a reworded marker fails loudly instead of reading as in place.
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

# AWS::EMR::Cluster is in cdkd's stateful-recreate guard set, so a plain deploy
# refuses the replacement before touching the cluster; the refusal must name
# the property and the consent flag.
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
# The L2 SecurityGroup's logical id carries a hash suffix (ExtraMasterSg<hash>).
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

# --- Phase 3d: Instances changes CloudFormation applies in place (issue #5422) ---
# The replacement's core group goes 1 -> 2 and `UnhealthyNodeReplacement: false`
# is added. CloudFormation applies both to the running cluster (raw CFn A/B on
# #5418), so the ClusterId must not change. Before #5422 the provider refused
# both ("which cdkd does not do yet") and the deploy failed.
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

# --- Phase 3e: UnhealthyNodeReplacement removed (go-to-k/cdkd#8006) ------
# The template drops the member 3d set to false; the core group stays at 2
# (the retained sibling). CloudFormation fails this removal (NotStabilized,
# measured 2026-12-10); cdkd sends EMR's default, true, through
# SetUnhealthyNodeReplacement. Before #8006 the deploy was refused.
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

# --- Phase 3f: an undeclared ManagedScalingPolicy put out of band (go-to-k/cdkd#8554) ---
# The template never declares ManagedScalingPolicy. Drift used to skip it
# whole (no Get call), so one put out of band read clean. Drift now reads it
# and compares it against unset (the deploy still makes no Get call). Here, on
# the core-group cluster 3c-3e left: nothing reported after the deploy; a
# policy put out of band is reported at ManagedScalingPolicy; `drift --revert`
# removes it (RemoveManagedScalingPolicy); clean again. MIN is the core
# group's 2 nodes (the limits count core and task nodes only; EMR refuses
# MAX = MIN), so the idle cluster never scales below what it runs.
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
  printf '%s' "${out}" | jq -c '[.[].drifted[] | select(.logicalId == "Cluster") | .changes[].path | select(test("^ManagedScalingPolicy"))]'
}
live_msp() {
  aws emr get-managed-scaling-policy --cluster-id "${CID_P3E}" --region "${REGION}" \
    --query 'ManagedScalingPolicy.ComputeLimits.MaximumCapacityUnits' --output text
}
MSP_LIMITS='ComputeLimits={UnitType=Instances,MinimumCapacityUnits=2,MaximumCapacityUnits=3}'
MSP_BEFORE="$(msp_drift_paths)" || exit 1
if [ "${MSP_BEFORE}" != "[]" ]; then
  echo "FAIL [8554]: ManagedScalingPolicy reported on a cluster whose template never declared it: ${MSP_BEFORE}" >&2
  exit 1
fi
# The baseline a drift-path read records (review of PR #8556): an unset
# undeclared policy must not be recorded as a captured-empty `{}`, which drift
# never compares, so the put below must still be reported.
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

# --- Phase 3g: an accepted undeclared policy survives an in-place deploy (go-to-k/cdkd#8554) ---
# The deploy's own-write capture never reads an undeclared policy (no extra
# call), so it carries the value `drift --accept` recorded. Without that carry
# the capture drops the key and the next drift reports the accepted policy
# again. Put the policy, accept it, deploy an unrelated in-place change
# (CDKD_TEST_UPDATE: StepConcurrencyLevel, AutoTerminationPolicy, tags), then
# drift must report no ManagedScalingPolicy and the policy must still be live.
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
if [ "${MSP_LIVE_P3G}" != "3" ]; then
  echo "FAIL [8554]: the in-place deploy changed the accepted ManagedScalingPolicy (MaximumCapacityUnits '${MSP_LIVE_P3G}')" >&2
  exit 1
fi
echo "    OK: accepted policy kept through the in-place deploy; drift clean; policy still live"

# --- Phase 4: destroy ----------------------------------------------------
# Phase 3c's replacement terminated the cluster Phase 3 re-adopted, through its
# imported record; this destroy terminates the replacement Phase 3c created.
echo "==> Phase 4: destroy (EMR termination takes a few minutes)"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

# Strict probe: a DescribeCluster failure must not abort at the assignment
# (best-effort variant) nor be read as "terminated".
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
# Phase 3c's replacement: the cluster the destroy ran through, and its extra SG.
FINAL_STATE="$(strict_cluster_state "${CID_P3C}")" || { echo "FAIL: could not read the replacement cluster ${CID_P3C} after destroy (DescribeCluster failed)" >&2; exit 1; }
if [ "${FINAL_STATE}" != "TERMINATED" ] && [ "${FINAL_STATE}" != "TERMINATED_WITH_ERRORS" ]; then
  echo "FAIL: the replacement EMR cluster ${CID_P3C} not terminated after destroy (state '${FINAL_STATE}')" >&2
  exit 1
fi
# Phase 3 re-adopts the same cluster, so the replaced one is normally CID_P2,
# checked above; check it here only when it is another.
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
# Issue #5824: SessionCluster. Its idle timeout outlasts the run, so a
# TERMINATED here is the destroy's.
FINAL_STATE="$(strict_cluster_state "${SESSION_CID}")" || { echo "FAIL: could not read SessionCluster ${SESSION_CID} after destroy (DescribeCluster failed)" >&2; exit 1; }
if [ "${FINAL_STATE}" != "TERMINATED" ] && [ "${FINAL_STATE}" != "TERMINATED_WITH_ERRORS" ]; then
  echo "FAIL: SessionCluster ${SESSION_CID} not terminated after destroy (state '${FINAL_STATE}')" >&2
  exit 1
fi
echo "    SessionCluster ${SESSION_CID} terminated"

# Leak assertion — use the STRICT lookup so a throttled `emr list-clusters`
# cannot masquerade as "no leftover clusters". Retry a few times before
# giving up, then hard-fail rather than pass on an undetermined result.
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

# Distinguish "the object is genuinely gone" (404) from "the call failed"
# (throttle / expired credentials / network). The naive
# `if aws s3api head-object ... >/dev/null 2>&1` form reads ANY failure as
# "gone" and would silently pass this leak assertion on a throttle.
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

echo "[verify] PASS — AWS::EMR::Cluster SDK provider: deploy + in-place update (incl. tag removal) + StepConcurrencyLevel removal warning + import round-trip (orphan -> import -> observedProperties from live AWS) + fix-forward of a failed CREATE (#4606) + Instances change replaces the cluster (#5418) + core resize / UnhealthyNodeReplacement in place (#5422) + UnhealthyNodeReplacement removal resets to true (#8006) + SessionEnabled / MonitoringConfiguration on RunJobFlow (#5824) + destroy (TERMINATED) all passed"
