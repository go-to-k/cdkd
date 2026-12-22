#!/usr/bin/env bash
# verify.sh — an automatic rollback that SKIPS an operation keeps its journal
# segment, on real AWS (go-to-k/cdkd#7343).
#
# The skip a deploy can reach: a delete-first replacement whose new resource
# was CREATED, then failed its wiring and could not be cleaned up. The new load
# balancer's `deletion_protection.enabled` is applied, its minimum capacity is
# refused (1 LCU), and the provider's cleanup delete is refused by that
# protection. (A deadline inside the active-state wait no longer leaves it:
# since #8744 that wait ends itself, and the provider deletes the new one.)
# The chain, in src:
#   - providers/elbv2/load-balancer.ts: the failed cleanup reports the new ARN
#     (`markCreatedBeforeFailure`), so the failed UPDATE is tagged
#     `replacementOrphaned: delete-first` and its new resource is journaled as a
#     sibling CREATE orphan;
#   - rollback/perform.ts: the UPDATE joins the replay (`replacementNeverSwapped`);
#   - rollback-executor/plan/failed-ops.ts: the op journals
#     `oldDeletedBeforeCreate`, so it is `recreate-failed-replaced-deleted`;
#   - rollback-executor/replay-failed-replaced-deleted.ts: since #7349 that
#     action RE-CREATES the deleted old resource, unless the new copy is kept
#     for good and may hold its name (`newCopy === 'left'`). The flipped
#     template's `DeletionPolicy: Retain` keeps it (the orphan's
#     `orphan-failed-create-retain`), so the re-create is skipped: warned,
#     counted and recorded as ROLLBACK_RESOURCE_SKIPPED;
#   - execute/rollback-after-failure.ts: `skipped === 0` is false, so the
#     `auto-rollback-started` segment is KEPT, not settled.
#
# The vehicle is an ALB with a fixed Name whose create-only Scheme flips
# (internal -> internet-facing). Probed on AWS before this fixture was written
# (2026-11-30, us-east-1): the create-first CreateLoadBalancer fails in ~1 s
# with DuplicateLoadBalancerName ("exists, but with different settings"); the
# name is free right after DeleteLoadBalancer (DescribeLoadBalancers --names
# answers LoadBalancerNotFound at once); the same-name create then succeeds in
# ~1.4 s under a NEW ARN and reaches `active` 107-122 s later; a provisioning
# load balancer can be deleted, and is not found by ARN right after.
#
# Premise history (go-to-k/cdkd#7567): the fixture was written (#7343) when
# every failed delete-first replacement was skipped. #7349 (64d3206fb) made
# the rollback re-create the deleted old resource instead, so without the
# retained new copy the rollback re-creates the ALB, skips nothing, settles
# the journal, and phase 2 fails. The retained copy is the shape a deploy can
# still reach that skips; the re-create itself is pinned by
# `replace-delete-first-failed-rollback`.
#
# Phases:
#   1. Deploy the internal ALB (and its public-subnet VPC). Record its ARN.
#   2. Deploy the internet-facing ALB (DeletionPolicy Retain, UpdateReplacePolicy
#      Delete) with --replace. MUST exit 1. Assert:
#        - premise: the old ALB is gone (delete-first ran), the new one's
#          cleanup was refused (its line, and the RESOURCE_FAILED event), and
#          the journal holds the new ALB's ARN, a different one, as the created orphan;
#        - the skip: the warn line naming the kept new copy, the summary
#          line and one ROLLBACK_RESOURCE_SKIPPED event for Alb's UPDATE;
#        - the new copy was retained (its line), and is still live;
#        - the journal KEPT the auto-rollback-started segment naming the
#          skipped UPDATE (`replacementOrphaned: delete-first`);
#        - the record still names the old ARN.
#   3. `cdkd rollback --force` replays the kept segment: MUST exit 2
#      (PartialFailureError, "skipped/unrecoverable"), print the skip again,
#      record one ROLLBACK_RESOURCE_SKIPPED, and remove the journal. The
#      retained copy is still live.
#   4. Delete the retained copy (it is in no record), wait for the ALBs'
#      network interfaces to leave the subnets, destroy, and assert the
#      state, journal, VPC and both ALBs gone.
#
# Real-AWS cost: one VPC (two public subnets, an internet gateway), no NAT
# gateway, no Elastic IP. ~10-15 min, most of it the baseline ALB's active
# wait and the interfaces' release.
#
# After a run killed with SIGKILL (no trap runs), turn off deletion protection
# on the load balancer named `cdkd-rb-skip-delete-first`, delete it, then run
# `cdkd state destroy CdkdRollbackSkipDeleteFirstExample --state-bucket <bucket> --yes`.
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

export AWS_PAGER=""
export AWS_CLI_AUTO_PROMPT=off

STACK="CdkdRollbackSkipDeleteFirstExample"
REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
JOURNAL_KEY="cdkd/${STACK}/${REGION}/rollback-journal.json"
# lib/rollback-skip-delete-first-stack.ts `LOAD_BALANCER_NAME`.
LB_NAME="cdkd-rb-skip-delete-first"
LB_TYPE="AWS::ElasticLoadBalancingV2::LoadBalancer"
LB_LOGICAL_ID="Alb"

LOCAL_DIST="${PWD}/../../../dist/cli.js"
CLI="node ${LOCAL_DIST}"
LOG_DIR=""

# Needles, copied from src (each with a sentinel from the same line, so a
# reworded line fails as a drift instead of reading as "did not happen"):
#   providers/elbv2/load-balancer.ts, the refused cleanup of a failed create
CLEANUP_NEEDLE="Failed to clean up partially-created LoadBalancer ${LB_LOGICAL_ID} ("
CLEANUP_SENTINEL="Manual deletion may be required before the next deploy: "
#   the same create's error
CREATE_FAILED="Failed to create LoadBalancer ${LB_LOGICAL_ID}: "
#   rollback-executor/replay-failed-replaced-deleted.ts skipFailedReplacedDeleted
SKIP_NEEDLE="Rollback: Skipping failed UPDATE of ${LB_LOGICAL_ID} (${LB_TYPE}) — its replacement deleted the old resource"
SKIP_SENTINEL="before the new one's create failed, so there is nothing to revert"
#   the same line's `keptNewCopy` suffix (the #7349 `newCopy === 'left'` skip)
KEPT_NEEDLE="so there is nothing to revert (the new copy its replacement left is kept, and may hold its name)"
#   rollback-executor/replay-failed.ts `orphan-failed-create-retain`
RETAIN_NEEDLE="Rollback: leaving partially-created ${LB_LOGICAL_ID} (${LB_TYPE}) in AWS (DeletionPolicy: Retain)"
RETAIN_SENTINEL="Rollback: leaving partially-created "
#   deploy-engine/execute/rollback-after-failure.ts (skipped > 0, journal kept)
SUMMARY_NEEDLE="The automatic rollback could not revert 1 operation(s)"
SUMMARY_SENTINEL="each is recorded as a ROLLBACK_RESOURCE_SKIPPED event"
SUMMARY_KEPT="The rollback journal keeps them."
#   cli/commands/rollback/replay.ts (totalWarnings > 0 -> PartialFailureError, exit 2)
RB_NEEDLE="skipped/unrecoverable operation(s) (see warnings above)"
#   cli/commands/rollback/render.ts failedActionLabel, the
#   `recreate-failed-replaced-deleted` row whose new copy is kept (#7570):
#   the plan names the skip the replay takes, never a re-create
PLAN_SKIP_NEEDLE="  - skip     ${LB_LOGICAL_ID} (${LB_TYPE}) — failed replacement deleted the old resource"
PLAN_KEPT_NEEDLE="before its create failed; not re-created: the new copy its replacement left is kept, and may hold its name; state still records it"
PLAN_RECREATE_NEEDLE="  - recreate ${LB_LOGICAL_ID} ("
RB_SENTINEL="Rollback completed with"

CLEANED_UP=0

# Delete the load balancer holding the fixture's name, whichever copy it is
# (the skip's orphan included), and wait until it is gone. Exact name, so no
# scope guard is needed beyond the ARN shape check.
reap_lb() {
  (
    set +eu
    arns="$(aws elbv2 describe-load-balancers --names "${LB_NAME}" --region "${REGION}" \
      --query 'LoadBalancers[].LoadBalancerArn' --output text 2>/dev/null)"
    for arn in ${arns}; do
      case "${arn}" in
        arn:*:loadbalancer/app/cdkd-rb-skip-delete-first/?*)
          aws elbv2 modify-load-balancer-attributes --load-balancer-arn "${arn}" --region "${REGION}" \
            --attributes Key=deletion_protection.enabled,Value=false >/dev/null 2>&1
          aws elbv2 delete-load-balancer --load-balancer-arn "${arn}" --region "${REGION}" >/dev/null 2>&1
          aws elbv2 wait load-balancers-deleted --load-balancer-arns "${arn}" --region "${REGION}" >/dev/null 2>&1
          ;;
        *) echo "WARN: teardown sweep refused an ARN outside ${LB_NAME}: '${arn}'" >&2 ;;
      esac
    done
    true
  )
}

# A deleted load balancer's interfaces leave its subnets minutes after the
# delete; until they do, the subnets cannot be deleted. Returns 1 on a failed
# read or the timeout.
wait_lb_enis_released() { # usage: wait_lb_enis_released <timeout seconds>
  local deadline ids
  deadline=$(( $(date +%s) + $1 ))
  while :; do
    ids="$(aws ec2 describe-network-interfaces --region "${REGION}" \
      --filters "Name=description,Values=ELB app/${LB_NAME}/*" \
      --query 'NetworkInterfaces[].NetworkInterfaceId' --output text)" || return 1
    [ -z "${ids}" ] && return 0
    [ "$(date +%s)" -ge "${deadline}" ] && return 1
    sleep 15
  done
}

cleanup() {
  if [ "${CLEANED_UP}" = "1" ]; then
    return 0
  fi
  CLEANED_UP=1
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  reap_lb
  wait_lb_enis_released 600 >/dev/null 2>&1 \
    || echo "WARN: ${LB_NAME}'s network interfaces are still in the subnets; the state destroy may fail on them" >&2
  destroy_rc=0
  if [ -f "${LOCAL_DIST}" ]; then
    destroy_out=$(node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" --yes 2>&1)
    destroy_rc=$?
    # No record left (the pre-run sweep, or after the phase 4 destroy) is
    # the clean outcome, not a failed destroy.
    if [ "${destroy_rc}" -ne 0 ] && grep -q 'No state found' <<<"${destroy_out}"; then
      destroy_rc=0
    fi
  fi
  # A failed state destroy leaves resources the record is the only route to:
  # keep the prefix so a re-run (or the command below) can still reach them.
  if [ "${destroy_rc}" -ne 0 ]; then
    echo "WARN: the state destroy failed (rc=${destroy_rc}); state kept. Finish it with: cdkd state destroy ${STACK} --state-bucket <bucket> --region ${REGION} --yes" >&2
  elif [ -n "${STATE_BUCKET:-}" ]; then
    case "${STACK}" in
      CdkdRollbackSkip?*)
        # state.json, lock.json, rollback-journal.json and deployments/**.
        aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/" --recursive >/dev/null 2>&1
        ;;
      *) echo "WARN: teardown sweep refused a stack scope outside CdkdRollbackSkip*: '${STACK:-<empty>}'" >&2 ;;
    esac
  fi
  [ -n "${LOG_DIR}" ] && rm -rf "${LOG_DIR}"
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
command -v jq >/dev/null || { echo "FAIL: jq is required" >&2; exit 1; }

# Pre-run sweep (an interrupted earlier run), then re-arm the latch.
cleanup
CLEANED_UP=0
LOG_DIR="$(mktemp -d "${TMPDIR:-/tmp}/rbsdf.XXXXXX")"

# The retained new copy holds the fixture's name, internet-facing.
assert_new_copy_live() { # usage: assert_new_copy_live <phase>
  local live
  if ! live="$(aws elbv2 describe-load-balancers --names "${LB_NAME}" --region "${REGION}" \
    --query 'LoadBalancers[0].[LoadBalancerArn,Scheme]' --output text)"; then
    echo "[verify] FAIL: $1: could not read ${LB_NAME} — the retained new copy is gone" >&2
    exit 1
  fi
  if [ "${live}" != "${NEW_ARN}	internet-facing" ]; then
    echo "[verify] FAIL: $1: ${LB_NAME} reads '${live}', expected the retained '${NEW_ARN}<TAB>internet-facing'" >&2
    exit 1
  fi
}

# usage: expect_line <log> <needle> <sentinel> <what>
expect_line() {
  if grep -qF -- "$2" "$1"; then
    return 0
  fi
  if grep -qF -- "$3" "$1"; then
    echo "[verify] FAIL: $4: a line carries '$3' but not '$2' — the wording drifted; re-copy the needle from src:" >&2
    grep -F -- "$3" "$1" | sed 's/^/  /' >&2
    exit 1
  fi
  echo "[verify] FAIL: $4: no line carries '$2' (log tail below)" >&2
  tail -60 "$1" | sed 's/^/  /' >&2
  exit 1
}
state_json() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -
}
# The newest run's id, which must be a run of <command>.
newest_run_id() { # usage: newest_run_id <command>
  local runs id cmd
  runs="$(${CLI} events "${STACK}" --state-bucket "${STATE_BUCKET}" --stack-region "${REGION}" --format json)" || return 1
  id="$(jq -r '.runs[0].runId' <<<"${runs}")" || return 1
  cmd="$(jq -r '.runs[0].command' <<<"${runs}")" || return 1
  if [ "${cmd}" != "$1" ] || [ -z "${id}" ] || [ "${id}" = "null" ]; then
    echo "[verify] FAIL: the newest run is not a $1 (command=${cmd} runId=${id})" >&2
    return 1
  fi
  printf '%s' "${id}"
}

# ---------------------------------------------------------------------------
# PHASE 1: baseline — internal ALB
# ---------------------------------------------------------------------------
echo "[verify] phase 1: deploy ${STACK} (internal ${LB_NAME})"
env -u CDKD_TEST_UPDATE ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
OLD_ARN="$(state_json | jq -r --arg id "${LB_LOGICAL_ID}" '.resources[$id].physicalId // ""')"
case "${OLD_ARN}" in
  arn:*:loadbalancer/app/${LB_NAME}/?*) ;;
  *) echo "[verify] FAIL: phase 1: state records ${LB_LOGICAL_ID} as '${OLD_ARN}', not an ARN of ${LB_NAME}" >&2; exit 1 ;;
esac
LIVE="$(aws elbv2 describe-load-balancers --names "${LB_NAME}" --region "${REGION}" \
  --query 'LoadBalancers[0].[LoadBalancerArn,Scheme]' --output text)"
if [ "${LIVE}" != "${OLD_ARN}	internal" ]; then
  echo "[verify] FAIL: phase 1: ${LB_NAME} reads '${LIVE}', expected '${OLD_ARN}<TAB>internal'" >&2
  exit 1
fi
VPC_ID="$(state_json | jq -r '[.resources[] | select(.resourceType == "AWS::EC2::VPC") | .physicalId] | if length == 1 then .[0] else "" end')"
case "${VPC_ID}" in
  vpc-?*) ;;
  *) echo "[verify] FAIL: phase 1: state does not record exactly one VPC" >&2; exit 1 ;;
esac
echo "[verify] phase 1 ok: internal ALB live, state records it"

# ---------------------------------------------------------------------------
# PHASE 2: THE ARM — delete-first replacement whose new copy cannot be cleaned up
# ---------------------------------------------------------------------------
P2_LOG="${LOG_DIR}/phase2-deploy.log"
echo "[verify] phase 2: flip Scheme with --replace (MUST FAIL, rolled back)"
P2_RC=0
CDKD_TEST_UPDATE=true ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes \
  --replace >"${P2_LOG}" 2>&1 || P2_RC=$?
sed 's/^/  /' "${P2_LOG}"
if [ "${P2_RC}" -ne 1 ]; then
  echo "[verify] FAIL: phase 2 deploy exited ${P2_RC} (expected 1: the refused capacity, rolled back)" >&2
  exit 1
fi

# PREMISE 1: the delete-first ran — the old ALB is gone.
assert_gone "phase 2: the old ALB ${OLD_ARN} still exists — the replacement never went delete-first" \
  aws elbv2 describe-load-balancers --load-balancer-arns "${OLD_ARN}" --region "${REGION}"
# PREMISE 2: the new ALB's wiring failed and its cleanup was refused.
expect_line "${P2_LOG}" "${CLEANUP_NEEDLE}" "${CLEANUP_SENTINEL}" "phase 2: the refused cleanup"
P2_RUN_ID="$(newest_run_id deploy)"
if ! P2_EVENTS="$(${CLI} events "${STACK}" --state-bucket "${STATE_BUCKET}" --stack-region "${REGION}" --run "${P2_RUN_ID}" --format json)"; then
  echo "[verify] FAIL: could not read run ${P2_RUN_ID}'s events" >&2
  exit 1
fi
if ! jq -e --arg id "${LB_LOGICAL_ID}" --arg t "${CREATE_FAILED}" \
  '[.[] | select(.eventType == "RESOURCE_FAILED" and .logicalId == $id and ((.error.message // "") | contains($t)))] | length == 1' \
  >/dev/null <<<"${P2_EVENTS}"; then
  echo "[verify] FAIL: phase 2: run ${P2_RUN_ID} has no single RESOURCE_FAILED for ${LB_LOGICAL_ID} naming the failed create" >&2
  jq --arg id "${LB_LOGICAL_ID}" '[.[] | select(.logicalId == $id)]' <<<"${P2_EVENTS}" | sed 's/^/  /' >&2
  exit 1
fi

# THE KEPT SEGMENT (rollback-after-failure.ts: `skipped === 0` is false).
if ! P2_JOURNAL="$(aws s3 cp "s3://${STATE_BUCKET}/${JOURNAL_KEY}" -)"; then
  echo "[verify] FAIL: phase 2: no rollback journal after an automatic rollback that skipped an op" >&2
  echo "         (a settled clean rollback deletes it, or keeps only a failed-only segment)" >&2
  exit 1
fi
SEG_REASON="$(jq -r '.segments[-1].reason // ""' <<<"${P2_JOURNAL}")"
if [ "${SEG_REASON}" != "auto-rollback-started" ]; then
  echo "[verify] FAIL: phase 2: the newest journal segment's reason is '${SEG_REASON}', expected auto-rollback-started" >&2
  echo "         (the automatic rollback settled the segment although it skipped an op)" >&2
  jq '.segments[-1] | {reason, failedOperations: [(.failedOperations // [])[] | {logicalId, changeType, replacementOrphaned}]}' <<<"${P2_JOURNAL}" | sed 's/^/  /' >&2
  exit 1
fi
UPD_COUNT="$(jq --arg id "${LB_LOGICAL_ID}" --arg old "${OLD_ARN}" \
  '[(.segments[-1].failedOperations // [])[] | select(.logicalId == $id and .changeType == "UPDATE" and .replacementOrphaned == "delete-first" and .oldDeletedBeforeCreate == true and .physicalId == $old)] | length' \
  <<<"${P2_JOURNAL}")"
if [ "${UPD_COUNT}" != "1" ]; then
  echo "[verify] FAIL: phase 2: the kept segment does not name ${LB_LOGICAL_ID}'s failed delete-first UPDATE of ${OLD_ARN} (found ${UPD_COUNT})" >&2
  jq '.segments[-1].failedOperations' <<<"${P2_JOURNAL}" | sed 's/^/  /' >&2
  exit 1
fi
# PREMISE 3: the new ALB was CREATED (CreateLoadBalancer returned its ARN),
# under a different ARN than the one the record names.
NEW_ARN="$(jq -r --arg id "${LB_LOGICAL_ID}" --arg old "${OLD_ARN}" \
  '[(.segments[-1].failedOperations // [])[] | select(.logicalId == $id and .changeType == "CREATE" and .physicalIdRecoveredFromError == true and .replacedPhysicalId == $old and .replacedResourceDeleted == true) | .physicalId] | if length == 1 then .[0] else "" end' \
  <<<"${P2_JOURNAL}")"
case "${NEW_ARN}" in
  arn:*:loadbalancer/app/${LB_NAME}/?*) ;;
  *)
    echo "[verify] FAIL: phase 2: the kept segment journals no created orphan of ${LB_LOGICAL_ID} (got '${NEW_ARN}');" >&2
    echo "         the provider never reported the new ALB it could not clean up" >&2
    jq '.segments[-1].failedOperations' <<<"${P2_JOURNAL}" | sed 's/^/  /' >&2
    exit 1
    ;;
esac
if [ "${NEW_ARN}" = "${OLD_ARN}" ]; then
  echo "[verify] FAIL: phase 2: the created orphan's ARN equals the old one (${OLD_ARN})" >&2
  exit 1
fi
echo "[verify]   premise ok: old ALB deleted, new ALB ${NEW_ARN##*/} created, its cleanup refused"
echo "[verify]   ok: journal kept the auto-rollback-started segment naming the skipped UPDATE"

# THE SKIP, as printed and as recorded.
expect_line "${P2_LOG}" "${SKIP_NEEDLE}" "${SKIP_SENTINEL}" "phase 2: the skip warning"
expect_line "${P2_LOG}" "${KEPT_NEEDLE}" "${SKIP_SENTINEL}" "phase 2: the skip naming the kept new copy"
expect_line "${P2_LOG}" "${RETAIN_NEEDLE}" "${RETAIN_SENTINEL}" "phase 2: the retained new copy"
expect_line "${P2_LOG}" "${SUMMARY_NEEDLE}" "${SUMMARY_SENTINEL}" "phase 2: the skip summary"
if ! grep -F -- "${SUMMARY_NEEDLE}" "${P2_LOG}" | grep -qF -- "${SUMMARY_KEPT}"; then
  echo "[verify] FAIL: phase 2: the skip summary does not say '${SUMMARY_KEPT}'" >&2
  exit 1
fi
if ! jq -e '[.[] | select(.eventType == "ROLLBACK_FINISHED")] | length == 1' >/dev/null <<<"${P2_EVENTS}"; then
  echo "[verify] FAIL: phase 2: run ${P2_RUN_ID} has no single ROLLBACK_FINISHED — the automatic rollback did not run" >&2
  exit 1
fi
if ! jq -e --arg id "${LB_LOGICAL_ID}" \
  '[.[] | select(.eventType == "ROLLBACK_RESOURCE_SKIPPED" and .logicalId == $id and .operation == "UPDATE" and ((.reason // "") | length) > 0 and (has("physicalId") | not))] | length == 1' \
  >/dev/null <<<"${P2_EVENTS}"; then
  echo "[verify] FAIL: phase 2: run ${P2_RUN_ID} has no single ROLLBACK_RESOURCE_SKIPPED for ${LB_LOGICAL_ID}'s UPDATE" >&2
  jq '[.[] | select(.eventType | startswith("ROLLBACK_"))]' <<<"${P2_EVENTS}" | sed 's/^/  /' >&2
  exit 1
fi

# The record is unmoved, and the rollback kept the retained orphan.
P2_RECORDED="$(state_json | jq -r --arg id "${LB_LOGICAL_ID}" '.resources[$id].physicalId // ""')"
if [ "${P2_RECORDED}" != "${OLD_ARN}" ]; then
  echo "[verify] FAIL: phase 2: state records ${LB_LOGICAL_ID} as '${P2_RECORDED}', expected the old ARN" >&2
  exit 1
fi
assert_new_copy_live "phase 2"
echo "[verify] phase 2 ok: the new copy retained, the skip warned, recorded, and its segment kept"

# ---------------------------------------------------------------------------
# PHASE 3: cdkd rollback replays the kept segment
# ---------------------------------------------------------------------------
P3_LOG="${LOG_DIR}/phase3-rollback.log"
echo "[verify] phase 3: cdkd rollback ${STACK} --force (expect exit 2: the skip again)"
P3_RC=0
${CLI} rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --force >"${P3_LOG}" 2>&1 || P3_RC=$?
sed 's/^/  /' "${P3_LOG}"
if [ "${P3_RC}" -ne 2 ]; then
  echo "[verify] FAIL: phase 3: the rollback of the kept segment exited ${P3_RC} (expected 2, partial)" >&2
  exit 1
fi
expect_line "${P3_LOG}" "${SKIP_NEEDLE}" "${SKIP_SENTINEL}" "phase 3: the replayed skip warning"
expect_line "${P3_LOG}" "${KEPT_NEEDLE}" "${SKIP_SENTINEL}" "phase 3: the replayed skip naming the kept new copy"
expect_line "${P3_LOG}" "${RB_NEEDLE}" "${RB_SENTINEL}" "phase 3: the partial-rollback summary"
# The plan row the --force run confirmed names that skip (#7570).
expect_line "${P3_LOG}" "${PLAN_SKIP_NEEDLE}" "${PLAN_RECREATE_NEEDLE}" "phase 3: the plan row (says recreate, the replay skips)"
if ! grep -F -- "${PLAN_SKIP_NEEDLE}" "${P3_LOG}" | grep -qF -- "${PLAN_KEPT_NEEDLE}"; then
  echo "[verify] FAIL: phase 3: the plan's skip row of ${LB_LOGICAL_ID} does not say '${PLAN_KEPT_NEEDLE}'" >&2
  grep -F -- "${PLAN_SKIP_NEEDLE}" "${P3_LOG}" | sed 's/^/  /' >&2
  exit 1
fi
if grep -qF -- "${PLAN_RECREATE_NEEDLE}" "${P3_LOG}"; then
  echo "[verify] FAIL: phase 3: the plan still promises a re-create of ${LB_LOGICAL_ID}:" >&2
  grep -F -- "${PLAN_RECREATE_NEEDLE}" "${P3_LOG}" | sed 's/^/  /' >&2
  exit 1
fi
P3_RUN_ID="$(newest_run_id rollback)"
if ! P3_EVENTS="$(${CLI} events "${STACK}" --state-bucket "${STATE_BUCKET}" --stack-region "${REGION}" --run "${P3_RUN_ID}" --format json)"; then
  echo "[verify] FAIL: could not read run ${P3_RUN_ID}'s events" >&2
  exit 1
fi
if ! jq -e --arg id "${LB_LOGICAL_ID}" \
  '[.[] | select(.eventType == "ROLLBACK_RESOURCE_SKIPPED" and .logicalId == $id and .operation == "UPDATE")] | length == 1' \
  >/dev/null <<<"${P3_EVENTS}"; then
  echo "[verify] FAIL: phase 3: the rollback run ${P3_RUN_ID} has no single ROLLBACK_RESOURCE_SKIPPED for ${LB_LOGICAL_ID}" >&2
  jq '[.[] | select(.eventType | startswith("ROLLBACK_"))]' <<<"${P3_EVENTS}" | sed 's/^/  /' >&2
  exit 1
fi
assert_gone "phase 3: rollback journal still present after the rollback replayed the kept segment" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"
assert_new_copy_live "phase 3"
echo "[verify] phase 3 ok: the rollback replayed the skip, exited 2, cleared the journal"

# ---------------------------------------------------------------------------
# PHASE 4: destroy
# ---------------------------------------------------------------------------
echo "[verify] phase 4: delete the retained ${NEW_ARN##*/}, wait for ${LB_NAME}'s interfaces to leave the subnets, then destroy"
reap_lb
assert_gone "phase 4: the retained ${NEW_ARN##*/} survived its delete" \
  aws elbv2 describe-load-balancers --names "${LB_NAME}" --region "${REGION}"
wait_lb_enis_released 900 \
  || { echo "[verify] FAIL: phase 4: the deleted ALBs' network interfaces are still in the subnets (or unreadable)" >&2; exit 1; }
env -u CDKD_TEST_UPDATE ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
assert_gone "rollback journal ${JOURNAL_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"
assert_gone "VPC ${VPC_ID} still exists after destroy" \
  aws ec2 describe-vpcs --vpc-ids "${VPC_ID}" --region "${REGION}"
assert_gone "a load balancer named ${LB_NAME} still exists after destroy" \
  aws elbv2 describe-load-balancers --names "${LB_NAME}" --region "${REGION}"

cleanup
trap - EXIT INT TERM
echo "[verify] PASS — an automatic rollback that skipped a delete-first replacement (its new copy retained) kept its journal segment, and cdkd rollback replayed it"
