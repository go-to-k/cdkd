#!/usr/bin/env bash
# verify.sh — cdkd Kinesis StreamMode-switch integ.
#
# Regression coverage for the bug where switching a Kinesis stream's StreamMode
# (PROVISIONED <-> ON_DEMAND) on redeploy was silently dropped: cdkd's
# kinesis-provider.update() had no UpdateStreamMode call, so the deploy reported
# success while AWS kept the old mode, and the next diff saw no change (state
# recorded the new mode), so it could never self-heal. CloudFormation / `cdk
# deploy` apply this in place via UpdateStreamMode. The fix wires UpdateStreamMode
# into update() and reconciles the shard count against the live open-shard count
# on the ON_DEMAND -> PROVISIONED direction.
#
# Phases:
#   1. Deploy a PROVISIONED (1 shard) stream. Assert AWS reports PROVISIONED.
#   1b. Reshard it to 2 out of band: `cdkd drift` must report ShardCount 1 -> 2
#      (the closed parent shard not counted), `--revert` must bring it back to
#      1 open shard, and the next drift must be clean (go-to-k/cdkd#6933).
#   2. Re-deploy with CDKD_TEST_UPDATE=true (ON_DEMAND). Assert AWS now reports
#      ON_DEMAND (the switch actually reached AWS, not just cdkd state).
#   2c. Re-deploy with CDKD_TEST_REMOVAL=true: the second stream's
#      RecordDistributionStrategy (created AUTO) is removed and must reset to
#      USER_PARTITION_KEY; the first stream keeps AUTO (go-to-k/cdkd#2762).
#      The first stream also drops MaxRecordSizeInKiB (4096) and must reset
#      to 1024 (go-to-k/cdkd#1160), and drops DesiredShardLevelMetrics (ALL),
#      whose seven metrics must stay enabled, as CloudFormation keeps them
#      (go-to-k/cdkd#7506), and drops RetentionPeriodHours (48), which must
#      stay 48 (go-to-k/cdkd#7538).
#   2r. The first stream declares [IncomingBytes] and a 72h retention beside a
#      queue SQS refuses, so the deploy rolls back to a record declaring
#      neither; the rollback must converge to the seven metrics and the 48h its
#      observed snapshot holds, where a blind removal disables IncomingBytes
#      (go-to-k/cdkd#7506) and lowers the retention to 24h (go-to-k/cdkd#7538).
#   2s. The first stream declares 24h and DesiredShardLevelMetrics [] over the
#      record the kept removals left without either (live 48h, seven metrics):
#      the stream must reach 24h with the seven metrics unchanged; a declared
#      [OutgoingBytes] over that recorded [] is a plain diff (the seven stay);
#      after a removal, [OutgoingBytes] over the record without the list must
#      leave exactly OutgoingBytes (CloudFormation A/Bs, go-to-k/cdkd#7563),
#      and a closing removal deploy restores 2d's starting record.
#   2d. Raise the second stream's retention to 48h under a 2s per-type
#      deadline, with --no-rollback: the deploy fails mid-update and the record must name
#      RetentionPeriodHours unsettled; once ACTIVE at 48h, a redeploy of the
#      template (declaring no retention since 2c) must decrease it to the 24h
#      the record's observed snapshot holds and clear the name
#      (go-to-k/cdkd#5487, go-to-k/cdkd#7538).
#   2e. The same cut-short raise WITHOUT --no-rollback (go-to-k/cdkd#5505):
#      the automatic rollback waits for the stream to leave UPDATING and
#      reverts it, so right after the failed deploy returns retention reads 24h
#      and the record names nothing unsettled, with no further deploy.
#   3. Destroy + assert both streams are gone and the cdkd state file is removed.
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

STACK="CdkdKinesisStreamModeSwitchExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
# AWS rate-limits StreamMode switches per stream NAME (a few per rolling 24h
# window), so each run uses a unique name to stay repeatable. Both phases of a
# single run share this one name (it must be stable WITHIN a run); the stack
# reads it via CDKD_KINESIS_STREAM_NAME.
STREAM_NAME="cdkd-kinesis-mode-switch-$(date +%s)"
export CDKD_KINESIS_STREAM_NAME="${STREAM_NAME}"
# go-to-k/cdkd#2762: the stack's second, always-ON_DEMAND stream.
STRATEGY_STREAM_NAME="${STREAM_NAME}-rds"

# Resolve the built CLI path without a `cd` into dist/ that fails cryptically
# (aborting under `set -e`) when dist/ is unbuilt -- the friendly guard below
# reports it instead. We are in the fixture dir, three levels below repo root.
LOCAL_DIST="${PWD}/../../../dist/cli.js"

# Phase 2e's auto-rolled-back deploy (go-to-k/cdkd#5505); removed by cleanup().
P2E_LOG="${TMPDIR:-/tmp}/cdkd-5505-kinesis-rollback.$$.log"

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  rm -f "${P2E_LOG}"
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  aws kinesis delete-stream --stream-name "${STREAM_NAME}" --enforce-consumer-deletion \
    --region "${REGION}" >/dev/null 2>&1 || true
  aws kinesis delete-stream --stream-name "${STRATEGY_STREAM_NAME}" --enforce-consumer-deletion \
    --region "${REGION}" >/dev/null 2>&1 || true
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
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

stream_mode() {
  aws kinesis describe-stream-summary --stream-name "${STREAM_NAME}" --region "${REGION}" \
    --query 'StreamDescriptionSummary.StreamModeDetails.StreamMode' --output text
}

# Issue #609 backfill readbacks. The metric list is SORTED on both sides: AWS
# returns enhanced-monitoring metrics in an arbitrary order (measured: neither
# request order nor alphabetical), so a raw join would be flaky and its failure
# would accuse the fix.
shard_level_metrics() {
  aws kinesis describe-stream-summary --stream-name "${STREAM_NAME}" --region "${REGION}" \
    --query "join(' ', sort(StreamDescriptionSummary.EnhancedMonitoring[0].ShardLevelMetrics || \`[]\`))" \
    --output text
}
# go-to-k/cdkd#2762: `RecordDistributionStrategy`, reported for ON_DEMAND
# streams only.
distribution_strategy() { # usage: distribution_strategy <stream name>
  aws kinesis describe-stream-summary --stream-name "$1" --region "${REGION}" \
    --query 'StreamDescriptionSummary.RecordDistributionStrategy' --output text
}
max_record_size() {
  aws kinesis describe-stream-summary --stream-name "${STREAM_NAME}" --region "${REGION}" \
    --query 'StreamDescriptionSummary.MaxRecordSizeInKiB' --output text
}
retention_of() { # usage: retention_of <stream name>
  aws kinesis describe-stream-summary --stream-name "$1" --region "${REGION}" \
    --query 'StreamDescriptionSummary.RetentionPeriodHours' --output text
}
assert_eq() { # usage: assert_eq "<what>" "<expected>" "<actual>"
  if [ "$2" != "$3" ]; then
    echo "FAIL: $1 — expected '$2', got '$3'" >&2
    exit 1
  fi
}

# The seven names AWS expands `ALL` into, space-joined in SORTED order.
ALL_METRICS_SORTED="IncomingBytes IncomingRecords IteratorAgeMilliseconds OutgoingBytes OutgoingRecords ReadProvisionedThroughputExceeded WriteProvisionedThroughputExceeded"

# --- Phase 1: deploy baseline (PROVISIONED) ---------------------------
echo "==> Phase 1: deploy PROVISIONED stream (1 shard)"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

MODE_P1="$(stream_mode)"
echo "    AWS stream mode (Phase 1): ${MODE_P1}"
if [ "${MODE_P1}" != "PROVISIONED" ]; then
  echo "FAIL: expected PROVISIONED after Phase 1, got '${MODE_P1}'" >&2
  exit 1
fi
echo "    stream is PROVISIONED"

# Issue #609: the two backfilled properties must be live on AWS after CREATE.
# Asserting the baseline here is what stops the Phase 2 assertions from passing
# vacuously — a value that never reached AWS at all would otherwise look like a
# successful "change" the moment Phase 2 happens to match.
METRICS_P1="$(shard_level_metrics)"
echo "    AWS shard-level metrics (Phase 1): ${METRICS_P1}"
assert_eq "DesiredShardLevelMetrics after Phase 1 (create path)" \
  "IncomingBytes OutgoingBytes" "${METRICS_P1}"

SIZE_P1="$(max_record_size)"
echo "    AWS MaxRecordSizeInKiB (Phase 1): ${SIZE_P1}"
assert_eq "MaxRecordSizeInKiB after Phase 1 (create path)" "2048" "${SIZE_P1}"
echo "    create-path DesiredShardLevelMetrics + MaxRecordSizeInKiB reached AWS"

# go-to-k/cdkd#2762 create path: AUTO rides on CreateStream. The AWS default is
# USER_PARTITION_KEY, so AUTO cannot be satisfied by cdkd sending nothing.
RDS_CREATE="$(distribution_strategy "${STRATEGY_STREAM_NAME}")"
echo "    AWS RecordDistributionStrategy on ${STRATEGY_STREAM_NAME} (Phase 1): ${RDS_CREATE}"
assert_eq "RecordDistributionStrategy after Phase 1 (create path)" "AUTO" "${RDS_CREATE}"

# --- Phase 1b: drift after an out-of-band reshard (go-to-k/cdkd#6933) ----
# A reshard leaves its CLOSED parent shards listed for the retention period.
# drift used to count them: 1 -> 2 read as 3, and after --revert brought the
# stream back to 1 open shard, drift read 4 and reported drift that was not there.
open_shards() {
  aws kinesis describe-stream-summary --stream-name "${STREAM_NAME}" --region "${REGION}" \
    --query 'StreamDescriptionSummary.OpenShardCount' --output text
}
wait_stream_active() {
  local status i
  for i in $(seq 1 60); do
    status="$(aws kinesis describe-stream-summary --stream-name "${STREAM_NAME}" --region "${REGION}" \
      --query 'StreamDescriptionSummary.StreamStatus' --output text)" || return 1
    [ "${status}" = "ACTIVE" ] && return 0
    sleep 5
  done
  echo "FAIL: ${STREAM_NAME} did not return to ACTIVE (last: ${status})" >&2
  exit 1
}
echo "==> Phase 1b: reshard ${STREAM_NAME} 1 -> 2 out of band, then cdkd drift / --revert"
STREAM_LID="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" \
  | jq -r --arg n "${STREAM_NAME}" '.resources | to_entries[] | select(.value.physicalId == $n) | .key')"
if [ -z "${STREAM_LID}" ]; then
  echo "FAIL: no state record has physicalId ${STREAM_NAME}" >&2
  exit 1
fi
aws kinesis update-shard-count --stream-name "${STREAM_NAME}" --region "${REGION}" \
  --target-shard-count 2 --scaling-type UNIFORM_SCALING >/dev/null
wait_stream_active || exit 1
assert_eq "OpenShardCount after the out-of-band reshard" "2" "$(open_shards)"
set +e
DRIFT_1B="$(node "${LOCAL_DIST}" drift "${STACK}" --json --state-bucket "${STATE_BUCKET}" --region "${REGION}")"
DRIFT_1B_RC=$?
set -e
assert_eq "cdkd drift exit after the reshard" "1" "${DRIFT_1B_RC}"
SHARDS_1B="$(jq -r --arg l "${STREAM_LID}" \
  '.[0].drifted[] | select(.logicalId == $l) | .changes[] | select(.path == "ShardCount") | "\(.stateValue)->\(.awsValue)"' \
  <<<"${DRIFT_1B}")"
echo "    cdkd drift ShardCount: ${SHARDS_1B}"
assert_eq "drift ShardCount (open shards only, closed parent not counted)" "1->2" "${SHARDS_1B}"

node "${LOCAL_DIST}" drift "${STACK}" --revert --yes --state-bucket "${STATE_BUCKET}" --region "${REGION}"
wait_stream_active || exit 1
assert_eq "OpenShardCount after drift --revert" "1" "$(open_shards)"
TOTAL_SHARDS="$(aws kinesis list-shards --stream-name "${STREAM_NAME}" --region "${REGION}" \
  --query 'length(Shards)' --output text)"
echo "    shards listed after --revert (open + closed): ${TOTAL_SHARDS}"
if [ "${TOTAL_SHARDS}" -le 1 ]; then
  echo "FAIL: expected closed parent shards to be listed, so the next drift can tell open from all" >&2
  exit 1
fi
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}"
echo "    drift is clean with ${TOTAL_SHARDS} shards listed and 1 open"

# --- Phase 1c/1d: ShardCount removal is refused (go-to-k/cdkd#7538) -------
# CloudFormation fails a template removing ShardCount from a PROVISIONED
# stream ("ShardCount is expected when StreamMode=PROVISIONED") with the
# shards unchanged. cdkd used to read the missing count as 1 and reshard, so
# the stream goes to 2 first: a pre-fix build lowers it back to 1 here.
echo "==> Phase 1c: reshard ${STREAM_NAME} to 2 through the template"
CDKD_TEST_SHARDS=2 env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
wait_stream_active || exit 1
assert_eq "OpenShardCount after the template reshard" "2" "$(open_shards)"
echo "==> Phase 1d: drop ShardCount from the PROVISIONED stream (expect a refusal)"
CDKD_TEST_SHARDS=2 CDKD_TEST_SHARDCOUNT_REMOVAL=true env -u CDKD_TEST_UPDATE \
  node "${LOCAL_DIST}" synth --region "${REGION}" >/dev/null
DECLARED_SC="$(jq -r --arg n "${STREAM_NAME}" '[.Resources[] | select(.Type == "AWS::Kinesis::Stream" and .Properties.Name == $n) | .Properties | has("ShardCount")] | map(tostring) | join(",")' "cdk.out/${STACK}.template.json")"
assert_eq "#7538 premise: the removal template's stream declares ShardCount" "false" "${DECLARED_SC}"
DEPLOY_1D_LOG="$(mktemp)"
if CDKD_TEST_SHARDS=2 CDKD_TEST_SHARDCOUNT_REMOVAL=true env -u CDKD_TEST_UPDATE \
  node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${DEPLOY_1D_LOG}" 2>&1; then
  echo "FAIL: #7538: the deploy removing ShardCount succeeded; CloudFormation fails it. Tail:" >&2
  tail -30 "${DEPLOY_1D_LOG}" >&2
  exit 1
fi
grep -qF "removes ShardCount while the stream mode is PROVISIONED" "${DEPLOY_1D_LOG}" ||
  { echo "FAIL: #7538: the failed deploy does not name the ShardCount refusal. Tail:" >&2; tail -30 "${DEPLOY_1D_LOG}" >&2; exit 1; }
rm -f "${DEPLOY_1D_LOG}"
wait_stream_active || exit 1
assert_eq "#7538: OpenShardCount after the refused ShardCount removal" "2" "$(open_shards)"
echo "    ShardCount removal refused, 2 open shards kept"

# --- Phase 2: switch to ON_DEMAND (must actually reach AWS) ------------
echo "==> Phase 2: re-deploy as ON_DEMAND (StreamMode switch via UpdateStreamMode)"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

MODE_P2="$(stream_mode)"
echo "    AWS stream mode (Phase 2): ${MODE_P2}"
if [ "${MODE_P2}" != "ON_DEMAND" ]; then
  echo "FAIL: expected ON_DEMAND after Phase 2 (StreamMode switch silently dropped?), got '${MODE_P2}'" >&2
  exit 1
fi
echo "    stream switched to ON_DEMAND (reached AWS, not just cdkd state)"

# Issue #609 update path. `ALL` is the interesting case: AWS expands it to seven
# names and never stores the literal, so this asserts the EXPANDED set.
METRICS_P2="$(shard_level_metrics)"
echo "    AWS shard-level metrics (Phase 2): ${METRICS_P2}"
assert_eq "DesiredShardLevelMetrics after Phase 2 (ALL must expand to seven)" \
  "${ALL_METRICS_SORTED}" "${METRICS_P2}"

SIZE_P2="$(max_record_size)"
echo "    AWS MaxRecordSizeInKiB (Phase 2): ${SIZE_P2}"
assert_eq "MaxRecordSizeInKiB after Phase 2 (UpdateMaxRecordSize)" "4096" "${SIZE_P2}"
# go-to-k/cdkd#7538: the baseline Phase 2c's retention removal must keep.
assert_eq "RetentionPeriodHours on ${STREAM_NAME} after Phase 2 (raised to 48)" \
  "48" "$(retention_of "${STREAM_NAME}")"
echo "    update-path DesiredShardLevelMetrics + MaxRecordSizeInKiB reached AWS"

# go-to-k/cdkd#2762 update path: AUTO arrives with the switch to ON_DEMAND, so
# UpdateStreamRecordDistributionStrategy must follow UpdateStreamMode.
RDS_UPDATE="$(distribution_strategy "${STREAM_NAME}")"
echo "    AWS RecordDistributionStrategy on ${STREAM_NAME} (Phase 2): ${RDS_UPDATE}"
assert_eq "RecordDistributionStrategy after Phase 2 (update path)" "AUTO" "${RDS_UPDATE}"

# `effectiveProperties`: cdkd must RECORD the expanded list, not the literal
# `ALL` the template declared — a state record AWS's readback can never match
# is exactly the permanent phantom drift this mechanism exists to prevent.
STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")"
# Selected by physical id: the stack holds a second stream (go-to-k/cdkd#2762)
# that declares no metrics, and `first` over both read whichever came first.
RECORDED_METRICS="$(printf '%s' "${STATE_JSON}" \
  | jq -r --arg n "${STREAM_NAME}" '[.resources[] | select(.resourceType == "AWS::Kinesis::Stream" and .physicalId == $n)
            | .properties.DesiredShardLevelMetrics // []] | if length == 1 then first | sort | join(" ") else "NO-UNIQUE-RECORD-FOR-\($n)" end')"
echo "    cdkd state DesiredShardLevelMetrics: ${RECORDED_METRICS}"
if grep -qw "ALL" <<<"${RECORDED_METRICS}"; then
  echo "FAIL: cdkd state recorded the literal 'ALL' — AWS stores the expanded seven, so this is permanent phantom drift (effectiveProperties not applied?)" >&2
  exit 1
fi
assert_eq "state-recorded DesiredShardLevelMetrics (effectiveProperties)" \
  "${ALL_METRICS_SORTED}" "${RECORDED_METRICS}"
echo "    state records the EXPANDED metric list (effectiveProperties applied)"

# Routing guard (issue #609 per-PR rule): the assertions above only prove the
# properties reached AWS, not WHICH layer put them there. A silent flip to the
# Cloud Control route would still satisfy them while leaving the SDK provider's
# wiring — the thing this PR adds — completely unexercised.
PROVISIONED_BY="$(printf '%s' "${STATE_JSON}" \
  | jq -r '[.resources[] | select(.resourceType == "AWS::Kinesis::Stream")
            | .provisionedBy // "sdk"] | join(" ")')"
# Two streams; both must be on the SDK route (#2762's RecordDistributionStrategy
# used to auto-route a stream declaring it to Cloud Control).
assert_eq "AWS::Kinesis::Stream routing layer (both streams)" "sdk sdk" "${PROVISIONED_BY}"
echo "    both streams were provisioned by the SDK provider (provisionedBy=sdk)"

# `canonicalizeDesiredProperties`: the paired half. With only the recording
# half, the template still says `ALL` while state holds seven names, so the very
# next diff reports a change the user never made. A clean diff here is what
# proves the two halves narrow identically.
echo "==> Phase 2b: cdkd diff must be clean (ALL vs expanded seven is NOT a change)"
DIFF_OUT="$(CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" diff "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1)"
printf '%s\n' "${DIFF_OUT}" | sed 's/^/    | /'
# POSITIVE control first. A bare `grep -q DesiredShardLevelMetrics` negative is
# satisfied by a diff that printed nothing at all (a crash, a wrong stack name,
# an empty template), so it would pass for entirely the wrong reason. Requiring
# the explicit no-changes line makes the negative below meaningful.
if ! grep -q "No changes detected" <<<"${DIFF_OUT}"; then
  echo "FAIL: cdkd diff did not report 'No changes detected' for ${STACK} — the cleanliness check below would pass vacuously" >&2
  exit 1
fi
# Only cdkd's own diff body: synth runs first and aws-cdk-lib's template
# validation prints a `WARNING RecordDistributionStrategy: ...` line of its own,
# which names the property without any change behind it.
DIFF_BODY="$(printf '%s\n' "${DIFF_OUT}" | sed -n '/Calculating diff for stack:/,$p')"
if [ -z "${DIFF_BODY}" ]; then
  echo "FAIL: cdkd diff printed no 'Calculating diff for stack:' line — the property checks below would read nothing" >&2
  exit 1
fi
for PROP in DesiredShardLevelMetrics MaxRecordSizeInKiB RecordDistributionStrategy; do
  if grep -q "${PROP}" <<<"${DIFF_BODY}"; then
    echo "FAIL: cdkd diff reports a ${PROP} change on an untouched stream — the desired and wire-path narrowing disagree" >&2
    exit 1
  fi
done
echo "    diff reports no changes; neither backfilled property appears (both sides narrowed identically)"

# --- Phase 2c: remove RecordDistributionStrategy (go-to-k/cdkd#2762) ----
# The second stream drops its AUTO; CloudFormation resets a removed strategy to
# USER_PARTITION_KEY (CFn A/B), so cdkd must send that reset. The first stream
# keeps declaring AUTO and must keep it (the retained sibling).
echo "==> Phase 2c: re-deploy with CDKD_TEST_REMOVAL=true (strategy removed from ${STRATEGY_STREAM_NAME}, MaxRecordSizeInKiB from ${STREAM_NAME})"
CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

RDS_REMOVED="$(distribution_strategy "${STRATEGY_STREAM_NAME}")"
echo "    AWS RecordDistributionStrategy on ${STRATEGY_STREAM_NAME} (Phase 2c): ${RDS_REMOVED}"
assert_eq "RecordDistributionStrategy after its removal (reset to the default)" \
  "USER_PARTITION_KEY" "${RDS_REMOVED}"
RDS_KEPT="$(distribution_strategy "${STREAM_NAME}")"
echo "    AWS RecordDistributionStrategy on ${STREAM_NAME} (Phase 2c): ${RDS_KEPT}"
assert_eq "RecordDistributionStrategy on the retained sibling" "AUTO" "${RDS_KEPT}"
echo "    removal reset the strategy; the sibling kept AUTO"

# go-to-k/cdkd#1160: the first stream dropped MaxRecordSizeInKiB (4096 in
# Phase 2, asserted above), and CloudFormation resets a removed size to 1024
# (CFn A/B), so cdkd must send UpdateMaxRecordSize(1024).
SIZE_REMOVED="$(max_record_size)"
echo "    AWS MaxRecordSizeInKiB on ${STREAM_NAME} (Phase 2c): ${SIZE_REMOVED}"
assert_eq "MaxRecordSizeInKiB after its removal (reset to the default, go-to-k/cdkd#1160)" \
  "1024" "${SIZE_REMOVED}"
echo "    removal reset MaxRecordSizeInKiB to 1024"

# go-to-k/cdkd#7506: the first stream dropped DesiredShardLevelMetrics (ALL in
# Phase 2, asserted above) in this same update, whose MaxRecordSizeInKiB reset
# above proves it ran. CloudFormation keeps the live metrics (CFn A/B); pre-fix
# cdkd disabled all seven.
METRICS_REMOVED="$(shard_level_metrics)"
echo "    AWS shard-level metrics on ${STREAM_NAME} (Phase 2c): ${METRICS_REMOVED}"
assert_eq "DesiredShardLevelMetrics after its removal (kept enabled, CFn parity, go-to-k/cdkd#7506)" \
  "${ALL_METRICS_SORTED}" "${METRICS_REMOVED}"
echo "    removal kept the seven shard-level metrics enabled"

# go-to-k/cdkd#7538: the first stream dropped RetentionPeriodHours (48 in
# Phase 2, asserted above) in this same update. CloudFormation keeps the live
# retention (CFn A/B); pre-fix cdkd decreased it to 24.
RETENTION_REMOVED="$(retention_of "${STREAM_NAME}")"
echo "    AWS RetentionPeriodHours on ${STREAM_NAME} (Phase 2c): ${RETENTION_REMOVED}"
assert_eq "RetentionPeriodHours after its removal (kept, CFn parity, go-to-k/cdkd#7538)" \
  "48" "${RETENTION_REMOVED}"
echo "    removal kept the 48h retention"

# --- Phase 2c2: ON_DEMAND -> PROVISIONED without ShardCount is refused (go-to-k/cdkd#7619)
# CloudFormation fails the switch ("ShardCount is expected when
# StreamMode=PROVISIONED"), declared and with StreamModeDetails removed, and
# the stream stays ON_DEMAND. cdkd used to read the missing count as 1, so a
# pre-fix build calls UpdateStreamMode (PROVISIONED) and then UpdateShardCount
# to 1, which Kinesis may itself refuse from the ON_DEMAND shard count (below
# half): either way the deploy is not the refusal, so the refusal-text grep is
# this arm's discriminator, and the live mode check catches a switch no
# rollback undid. Phase 2c reset the strategy off AUTO, which UpdateStreamMode
# would refuse for its own reason.
RDS_SHARDS_BEFORE="$(aws kinesis describe-stream-summary --stream-name "${STRATEGY_STREAM_NAME}" \
  --region "${REGION}" --query 'StreamDescriptionSummary.OpenShardCount' --output text)"
assert_eq "#7619 premise: ${STRATEGY_STREAM_NAME} mode before the switch" "ON_DEMAND" \
  "$(aws kinesis describe-stream-summary --stream-name "${STRATEGY_STREAM_NAME}" --region "${REGION}" \
    --query 'StreamDescriptionSummary.StreamModeDetails.StreamMode' --output text)"
for RDS_MODE in provisioned removed; do
  echo "==> Phase 2c2 (${RDS_MODE}): switch ${STRATEGY_STREAM_NAME} to PROVISIONED without ShardCount (expect a refusal)"
  CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true CDKD_TEST_RDS_MODE="${RDS_MODE}" \
    node "${LOCAL_DIST}" synth --region "${REGION}" >/dev/null
  DECLARED_RDS="$(jq -r --arg n "${STRATEGY_STREAM_NAME}" '[.Resources[] | select(.Type == "AWS::Kinesis::Stream" and .Properties.Name == $n) | .Properties | "\(has("ShardCount")):\(.StreamModeDetails.StreamMode // "ABSENT")"] | join(",")' "cdk.out/${STACK}.template.json")"
  if [ "${RDS_MODE}" = provisioned ]; then EXPECTED_RDS="false:PROVISIONED"; else EXPECTED_RDS="false:ABSENT"; fi
  assert_eq "#7619 premise: the ${RDS_MODE} template's ShardCount:StreamMode" "${EXPECTED_RDS}" "${DECLARED_RDS}"
  DEPLOY_2C2_LOG="$(mktemp)"
  if CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true CDKD_TEST_RDS_MODE="${RDS_MODE}" \
    node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${DEPLOY_2C2_LOG}" 2>&1; then
    echo "FAIL: #7619 (${RDS_MODE}): the deploy switching to PROVISIONED without ShardCount succeeded; CloudFormation fails it. Tail:" >&2
    tail -30 "${DEPLOY_2C2_LOG}" >&2
    exit 1
  fi
  grep -qF "switches the stream mode from ON_DEMAND to PROVISIONED without ShardCount" "${DEPLOY_2C2_LOG}" ||
    { echo "FAIL: #7619 (${RDS_MODE}): the failed deploy does not name the mode-switch refusal. Tail:" >&2; tail -30 "${DEPLOY_2C2_LOG}" >&2; exit 1; }
  rm -f "${DEPLOY_2C2_LOG}"
  assert_eq "#7619 (${RDS_MODE}): ${STRATEGY_STREAM_NAME} mode after the refused switch" "ON_DEMAND" \
    "$(aws kinesis describe-stream-summary --stream-name "${STRATEGY_STREAM_NAME}" --region "${REGION}" \
      --query 'StreamDescriptionSummary.StreamModeDetails.StreamMode' --output text)"
  assert_eq "#7619 (${RDS_MODE}): ${STRATEGY_STREAM_NAME} OpenShardCount after the refused switch" \
    "${RDS_SHARDS_BEFORE}" \
    "$(aws kinesis describe-stream-summary --stream-name "${STRATEGY_STREAM_NAME}" --region "${REGION}" \
      --query 'StreamDescriptionSummary.OpenShardCount' --output text)"
done
echo "    both switches refused; ${STRATEGY_STREAM_NAME} stayed ON_DEMAND with ${RDS_SHARDS_BEFORE} shards"

# --- Phase 2r: a rollback keeps the observed metrics (go-to-k/cdkd#7506) ----
# The restored record no longer names DesiredShardLevelMetrics, so only its
# observed snapshot (the seven, read after Phase 2c) says what was on before
# this failing deploy. Pre-fix, the rollback disabled IncomingBytes; now it
# re-enables the six the forward update disabled.
echo "==> Phase 2r: declare [IncomingBytes] beside a queue SQS refuses (expect a rollback)"
DEPLOY_2R_LOG="$(mktemp)"
if env -u CDKD_NO_WAIT -u CDKD_FULL_WAIT \
  CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true CDKD_TEST_METRICS_ROLLBACK=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --verbose >"${DEPLOY_2R_LOG}" 2>&1; then
  echo "FAIL: the deploy with the refused queue succeeded. Tail:" >&2
  tail -30 "${DEPLOY_2R_LOG}" >&2
  exit 1
fi
# The forward update converged the live seven to exactly [IncomingBytes]: the
# record it starts from declares no list, so the declared one is synced
# against the live metrics, as CloudFormation does (go-to-k/cdkd#7563), and
# the six others are disabled (cdkd's debug line in update()). The deploy then
# failed on the queue and rolled back.
grep -qE "Disabling 6 shard-level metric\(s\) on ${STREAM_NAME}" "${DEPLOY_2R_LOG}" ||
  { echo "FAIL: the forward update did not converge the metrics to [IncomingBytes] (go-to-k/cdkd#7563). Tail:" >&2; tail -30 "${DEPLOY_2R_LOG}" >&2; exit 1; }
# go-to-k/cdkd#7538: the forward update raised the retention to 72. The
# record it starts from declares none, so the "from" side is the live 48h
# (go-to-k/cdkd#7563; it read a guessed 24 before).
grep -qE "Updating retention period for ${STREAM_NAME}: from 48 to 72" "${DEPLOY_2R_LOG}" ||
  { echo "FAIL: the forward update did not raise the retention to 72h. Tail:" >&2; tail -30 "${DEPLOY_2R_LOG}" >&2; exit 1; }
grep -iE "DoomedQueue.*(fail|error)|(fail|error).*DoomedQueue" "${DEPLOY_2R_LOG}" >/dev/null ||
  { echo "FAIL: no failure line names DoomedQueue. Tail:" >&2; tail -30 "${DEPLOY_2R_LOG}" >&2; exit 1; }
grep -qiF "rollback completed" "${DEPLOY_2R_LOG}" ||
  { echo "FAIL: the failed deploy did not report a completed rollback. Tail:" >&2; tail -30 "${DEPLOY_2R_LOG}" >&2; exit 1; }
# "Rollback completed." prints even when a rollback op failed; that case
# names its failures, so refuse it here. The live read below is the proof.
if grep -qiE "Rollback completed with [0-9]+ failed|Rollback failed" "${DEPLOY_2R_LOG}"; then
  echo "FAIL: the rollback reported failed operations. Tail:" >&2; tail -30 "${DEPLOY_2R_LOG}" >&2; exit 1
fi
# The forward update's line above is the only disable: a rollback that
# disabled IncomingBytes (go-to-k/cdkd#7506) adds a second.
P2R_DISABLES="$(grep -cE "Disabling [0-9]+ shard-level metric\(s\) on ${STREAM_NAME}" "${DEPLOY_2R_LOG}" || true)"
if [ "${P2R_DISABLES}" != "1" ]; then
  echo "FAIL: ${P2R_DISABLES} disable lines; the rollback disabled a shard-level metric the observed snapshot holds (go-to-k/cdkd#7506)" >&2
  exit 1
fi
rm -f "${DEPLOY_2R_LOG}"
METRICS_2R="$(shard_level_metrics)"
echo "    AWS shard-level metrics on ${STREAM_NAME} (Phase 2r): ${METRICS_2R}"
assert_eq "DesiredShardLevelMetrics after the rollback (the observed seven, go-to-k/cdkd#7506)" \
  "${ALL_METRICS_SORTED}" "${METRICS_2R}"
echo "    the rollback kept the seven observed shard-level metrics"
# go-to-k/cdkd#7538: the restored record declares no retention, so only its
# observed snapshot (48h, read after Phase 2c) says what it was. Pre-fix, the
# rollback lowered it to AWS's 24h default.
RETENTION_2R="$(retention_of "${STREAM_NAME}")"
echo "    AWS RetentionPeriodHours on ${STREAM_NAME} (Phase 2r): ${RETENTION_2R}"
assert_eq "RetentionPeriodHours after the rollback (the observed 48h, go-to-k/cdkd#7538)" \
  "48" "${RETENTION_2R}"
echo "    the rollback converged the retention to the observed 48h"

# --- Phase 2s: re-declared values after the kept removals (go-to-k/cdkd#7563)
# The record (restored by 2r) declares neither the retention nor the metrics,
# while AWS holds 48h and the seven metrics. CloudFormation A/B (us-east-1):
# a re-declared 24h is applied (DecreaseStreamRetentionPeriod), a declared
# [] over the missing list is a no-op, a non-empty list over a missing one is
# synced exactly, and one over a recorded [] is diffed against [] only (an
# out-of-band metric stays).
# Before the fix the missing record retention read as 24, so 24h sent nothing
# (live stayed 48h, the record said 24), and [OutgoingBytes] only enabled
# OutgoingBytes, leaving the other six on.
record_has_of() { # usage: record_has_of <property> -- whether STREAM_NAME's record declares it
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" \
    | jq -r --arg name "${STREAM_NAME}" --arg key "$1" '[.resources[]
        | select(.resourceType == "AWS::Kinesis::Stream" and .physicalId == $name)
        | (.properties | has($key))] | map(tostring) | join(",")'
}
record_metrics_of() { # usage: record_metrics_of -- STREAM_NAME's recorded list, JSON
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" \
    | jq -c --arg name "${STREAM_NAME}" '[.resources[]
        | select(.resourceType == "AWS::Kinesis::Stream" and .physicalId == $name)
        | .properties.DesiredShardLevelMetrics]'
}
echo "==> Phase 2s: declare RetentionPeriodHours 24 and DesiredShardLevelMetrics [] on ${STREAM_NAME} over the record the removals left without them"
assert_eq "${STREAM_NAME} record declares RetentionPeriodHours before Phase 2s (premise: the kept removal left none)" \
  "false" "$(record_has_of RetentionPeriodHours)"
assert_eq "${STREAM_NAME} record declares DesiredShardLevelMetrics before Phase 2s (premise: the kept removal left none)" \
  "false" "$(record_has_of DesiredShardLevelMetrics)"
assert_eq "retention on ${STREAM_NAME} before Phase 2s" "48" "$(retention_of "${STREAM_NAME}")"
assert_eq "shard-level metrics on ${STREAM_NAME} before Phase 2s" \
  "${ALL_METRICS_SORTED}" "$(shard_level_metrics)"
CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true CDKD_TEST_REDECLARE=empty node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_eq "retention on ${STREAM_NAME} after re-declaring 24h (go-to-k/cdkd#7563: stayed 48h)" \
  "24" "$(retention_of "${STREAM_NAME}")"
# Premise of the [] arm: the template really declared an empty list.
assert_eq "${STREAM_NAME} record's DesiredShardLevelMetrics after declaring [] (premise)" \
  "[[]]" "$(record_metrics_of)"
assert_eq "shard-level metrics on ${STREAM_NAME} after declaring [] over no record (no-op, CFn parity, go-to-k/cdkd#7563)" \
  "${ALL_METRICS_SORTED}" "$(shard_level_metrics)"
echo "    the re-declared 24h reached AWS; the declared [] changed no metric"

echo "==> Phase 2s: declare [OutgoingBytes] over the recorded [] (a plain diff: the seven stay)"
CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true CDKD_TEST_REDECLARE=outgoing node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_eq "shard-level metrics on ${STREAM_NAME} after declaring [OutgoingBytes] over the recorded [] (diffed against [] only, CFn A/B, go-to-k/cdkd#7563)" \
  "${ALL_METRICS_SORTED}" "$(shard_level_metrics)"
echo "    the recorded [] was diffed, not synced: the kept metrics stayed"

echo "==> Phase 2s: remove the list, then declare [OutgoingBytes] over the record without it (synced exactly)"
CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_eq "${STREAM_NAME} record declares DesiredShardLevelMetrics after the removal (premise)" \
  "false" "$(record_has_of DesiredShardLevelMetrics)"
assert_eq "shard-level metrics on ${STREAM_NAME} after the removal (kept)" \
  "${ALL_METRICS_SORTED}" "$(shard_level_metrics)"
CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true CDKD_TEST_REDECLARE=outgoing node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_eq "shard-level metrics on ${STREAM_NAME} after declaring [OutgoingBytes] over no record (exactly the declared set, CFn A/B, go-to-k/cdkd#7563)" \
  "OutgoingBytes" "$(shard_level_metrics)"
echo "    the declared [OutgoingBytes] replaced the kept metrics exactly"
# Back to the removal template, so Phase 2d's deploys find the first stream
# with no diff, as before this phase.
CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_eq "shard-level metrics on ${STREAM_NAME} after Phase 2s's closing removal (kept)" \
  "OutgoingBytes" "$(shard_level_metrics)"

# --- Phase 2d: a retention change the deadline cut short (go-to-k/cdkd#5487)
# IncreaseStreamRetentionPeriod puts the stream in UPDATING; a 2s per-type
# deadline fails the update after that call. Before the fix the record kept 24,
# so the redeploy of the 24h template below diffed empty and the stream stayed
# at 48. Now the record names RetentionPeriodHours unsettled, and the redeploy
# compares it with the live period and decreases it to the 24h the record's
# observed snapshot holds (the template declares none, go-to-k/cdkd#7538).
status_of() { # usage: status_of <stream name>
  aws kinesis describe-stream-summary --stream-name "$1" --region "${REGION}" \
    --query 'StreamDescriptionSummary.StreamStatus' --output text
}
unsettled_of() { # usage: unsettled_of <stream name> -- the record's unsettledProperties, comma-joined
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" \
    | jq -r --arg name "$1" '[.resources[]
        | select(.resourceType == "AWS::Kinesis::Stream" and .physicalId == $name)
        | (.unsettledProperties // [])[]] | join(",")'
}
assert_eq "retention on ${STRATEGY_STREAM_NAME} before Phase 2d" "24" "$(retention_of "${STRATEGY_STREAM_NAME}")"
echo "==> Phase 2d: raise retention on ${STRATEGY_STREAM_NAME} to 48h under a 2s Kinesis deadline (must fail mid-update)"
set +e
CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true CDKD_TEST_RETENTION=48 node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --no-rollback \
  --resource-warn-after AWS::Kinesis::Stream=1s \
  --resource-timeout AWS::Kinesis::Stream=2s
P2D_EXIT=$?
set -e
if [ "${P2D_EXIT}" -eq 0 ]; then
  echo "FAIL: Phase 2d's deploy succeeded; the 2s deadline must cut the UPDATING transition short (premise of the arm)" >&2
  exit 1
fi
assert_eq "${STRATEGY_STREAM_NAME} record's unsettledProperties after the cut-short deploy (go-to-k/cdkd#5487)" \
  "RetentionPeriodHours" "$(unsettled_of "${STRATEGY_STREAM_NAME}")"
P2D_STATUS=""
for _ in $(seq 1 60); do
  P2D_STATUS="$(status_of "${STRATEGY_STREAM_NAME}")"
  [ "${P2D_STATUS}" = "ACTIVE" ] && break
  sleep 2
done
assert_eq "${STRATEGY_STREAM_NAME} status once the cut-short increase finished" "ACTIVE" "${P2D_STATUS}"
assert_eq "retention on ${STRATEGY_STREAM_NAME} once the increase finished" "48" "$(retention_of "${STRATEGY_STREAM_NAME}")"
echo "==> Phase 2d: redeploy the template declaring no retention (the record's own; its snapshot holds 24h)"
CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_eq "retention on ${STRATEGY_STREAM_NAME} after redeploying the recorded template (go-to-k/cdkd#5487: the redeploy diffed empty and left 48h)" \
  "24" "$(retention_of "${STRATEGY_STREAM_NAME}")"
assert_eq "${STRATEGY_STREAM_NAME} record's unsettledProperties after the converging deploy" \
  "" "$(unsettled_of "${STRATEGY_STREAM_NAME}")"
echo "    the unsettled retention converged on redeploy (go-to-k/cdkd#5487)"

# --- Phase 2e: the automatic rollback reverts the cut-short raise (go-to-k/cdkd#5505)
# Phase 2d's raise again, WITHOUT --no-rollback. The rollback waits for the
# deadline-abandoned call and for the stream to leave UPDATING, then puts the
# retention back to 24h, as CloudFormation rolls a failed update back. Before
# the fix the stream stayed at 48h and the record kept the name (Phase 2d's
# --no-rollback run still asserts that path). CDKD_NO_WAIT / CDKD_FULL_WAIT
# are dropped: a no-wait revert would return mid-UPDATING.
assert_eq "retention on ${STRATEGY_STREAM_NAME} before Phase 2e" "24" "$(retention_of "${STRATEGY_STREAM_NAME}")"
echo "==> Phase 2e: raise retention on ${STRATEGY_STREAM_NAME} to 48h under a 2s Kinesis deadline, with the automatic rollback"
set +e
env -u CDKD_NO_WAIT -u CDKD_FULL_WAIT \
  CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true CDKD_TEST_RETENTION=48 node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes \
  --resource-warn-after AWS::Kinesis::Stream=1s \
  --resource-timeout AWS::Kinesis::Stream=2s >"${P2E_LOG}" 2>&1
P2E_EXIT=$?
set -e
cat "${P2E_LOG}"
if [ "${P2E_EXIT}" -eq 0 ]; then
  echo "FAIL: Phase 2e's deploy succeeded; the 2s deadline must cut the UPDATING transition short (premise of the arm)" >&2
  exit 1
fi
# AWS first, the moment the deploy returned: the subject of the arm.
assert_eq "retention on ${STRATEGY_STREAM_NAME} right after the auto-rolled-back deploy (go-to-k/cdkd#5505: the rollback must revert the cut-short raise)" \
  "24" "$(retention_of "${STRATEGY_STREAM_NAME}")"
# The record checks read "nothing unsettled" off an empty result, so first
# prove the state file was read and holds exactly one record for the stream.
P2E_STATE="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")"
P2E_RECORDS="$(jq -r --arg name "${STRATEGY_STREAM_NAME}" '[.resources[]
    | select(.resourceType == "AWS::Kinesis::Stream" and .physicalId == $name)] | length' <<<"${P2E_STATE}")"
assert_eq "${STRATEGY_STREAM_NAME} records in the state after the automatic rollback" "1" "${P2E_RECORDS}"
P2E_UNSETTLED="$(jq -r --arg name "${STRATEGY_STREAM_NAME}" '[.resources[]
    | select(.resourceType == "AWS::Kinesis::Stream" and .physicalId == $name)
    | (.unsettledProperties // [])[]] | join(",")' <<<"${P2E_STATE}")"
assert_eq "${STRATEGY_STREAM_NAME} record's unsettledProperties after the automatic rollback reverted them (go-to-k/cdkd#5505)" "" "${P2E_UNSETTLED}"
P2E_ITEMS="$(jq -r --arg name "${STRATEGY_STREAM_NAME}" '[.resources[]
    | select(.resourceType == "AWS::Kinesis::Stream" and .physicalId == $name)
    | has("unsettledItems")] | any' <<<"${P2E_STATE}")"
assert_eq "${STRATEGY_STREAM_NAME} record carries unsettledItems after the automatic rollback" "false" "${P2E_ITEMS}"
# Premise: the revert is cdkd's. Either line of the arm: the call the
# deadline abandoned may complete once ACTIVE ("... whose call completed after
# the deploy gave up on it, to its pre-deploy properties"), else the line
# names what it left unsettled. The shared tail is the sentinel.
if ! grep -qE 'Rollback: reverting (what )?the failed UPDATE of .*to its pre-deploy properties' "${P2E_LOG}"; then
  if grep -q 'to its pre-deploy properties' "${P2E_LOG}"; then
    echo "FAIL: the rollback's revert line changed wording; update this arm's needle (go-to-k/cdkd#5505)" >&2
  else
    echo "FAIL: the automatic rollback logged no revert of the cut-short retention raise (go-to-k/cdkd#5505)" >&2
  fi
  exit 1
fi
echo "    the automatic rollback reverted the cut-short raise: 24h and the name cleared right after the failed deploy (go-to-k/cdkd#5505)"

# --- Phase 3: destroy --------------------------------------------------
echo "==> Phase 3: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

# No polling: DeleteStream is async (the stream sits in DELETING for a few
# seconds), but cdkd's delete() returns only once the stream is gone (issue
# #3872), so it must already be gone when destroy returns.
assert_gone "stream ${STREAM_NAME} still exists after destroy" \
  aws kinesis describe-stream-summary --stream-name "${STREAM_NAME}" --region "${REGION}"
assert_gone "stream ${STRATEGY_STREAM_NAME} still exists after destroy" \
  aws kinesis describe-stream-summary --stream-name "${STRATEGY_STREAM_NAME}" --region "${REGION}"
echo "    streams deleted"

assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    cdkd state removed"

echo "[verify] PASS — Kinesis StreamMode switch (PROVISIONED -> ON_DEMAND) reaches AWS, all 3 phases passed"
