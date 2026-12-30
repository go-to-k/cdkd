#!/usr/bin/env bash
set -euo pipefail

REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"
STACK="CdkdDriftArraysExample"

REPO_ROOT="$(git rev-parse --show-toplevel)"
TEST_DIR="${REPO_ROOT}/tests/integration/drift-revert-arrays"
CLI="node ${REPO_ROOT}/dist/cli.js"
DRIFT_OUT="$(mktemp -t cdkd-drift-arrays)"

ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
STATE_BUCKET="${STATE_BUCKET:-cdkd-state-${ACCOUNT_ID}}"
echo "[verify] region=${REGION} stack=${STACK} state-bucket=${STATE_BUCKET}"

echo "[verify] step 1: install + build cdkd"
(cd "${REPO_ROOT}" && pnpm install)
(cd "${REPO_ROOT}" && vp run build)

cd "${TEST_DIR}"
if [ ! -d node_modules ]; then
  vp install
fi

. ../cr-log-groups.sh
. ../revert-identity.sh
REVERT_WORK=""

lid_of() { # usage: lid_of <type> <logical-id prefix>
  ${CLI} state show "${STACK}" --state-bucket "${STATE_BUCKET}" --json \
    | node -e 'let b="";process.stdin.on("data",c=>b+=c).on("end",()=>{const r=(JSON.parse(b).state??JSON.parse(b)).resources;const ids=Object.keys(r).filter(k=>k.startsWith(process.argv[2])&&r[k].resourceType===process.argv[1]);if(ids.length!==1)throw new Error(`expected one ${process.argv[1]} ${process.argv[2]}, found ${ids.length}`);process.stdout.write(ids[0]);})' "$1" "$2"
}

cleanup_files() {
  # `:-` is required: cleanup can run under `set -u` before STATE_TMP is created (step 6b).
  rm -f "${DRIFT_OUT}" "${STATE_TMP:-}"
  if [ -n "${REVERT_WORK:-}" ]; then
    rm -f "${REVERT_WORK}/revert-ids-5-before" "${REVERT_WORK}/revert-ids-5-after"
    rm -f "${REVERT_WORK}/pl-before" "${REVERT_WORK}/pl-after"
    rmdir "${REVERT_WORK}" 2>/dev/null
  fi
}

cleanup() {
  rc=$?
  cleanup_files
  if [ "${rc}" -ne 0 ]; then
    echo "[verify] FAIL (exit ${rc}) — attempting destroy to clean up"
    ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force || true
  fi
  sweep_stack_lambda_log_groups "${STACK}" "${REGION}"
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

echo "[verify] step 2: cdkd deploy"
${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --verbose

echo "[verify] step 3a: cdkd drift immediately after a clean deploy (expect exit 0)"
set +e
${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}" 2>&1 | tee "${DRIFT_OUT}"
rc=${PIPESTATUS[0]}
set -e
if [ "${rc}" -ne 0 ]; then
  echo "[verify] FAIL: a clean deploy reported drift (exit ${rc}); tag-list / ARN-array reorder canonicalization regressed"
  exit 1
fi
# The exit code keys only on `drifted`; a "drift unknown" resource still exits 0, so grep the
# report.
if grep -q 'NumericProtocolIngress' "${DRIFT_OUT}"; then
  echo "[verify] FAIL: NumericProtocolIngress appears in the drift report — a clean run must not mention it at all."
  echo "[verify]       A 'drift unknown' row here means the numeric-protocol physicalId (sg-...|6|...) matched no"
  echo "[verify]       AWS rule, i.e. sgProtocolKey stopped canonicalizing (issue #1643)."
  sed -n '/NumericProtocolIngress/,+2p' "${DRIFT_OUT}"
  exit 1
fi
echo "[verify] step 3a ok: clean deploy is drift-free, and the standalone numeric-protocol rule is compared"

TARGET_GROUP_ARN="$(${CLI} state show "${STACK}" --state-bucket "${STATE_BUCKET}" --json \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const o=JSON.parse(s).state?.outputs??{};if(!o.TargetGroupArn)throw new Error("no TargetGroupArn output");process.stdout.write(o.TargetGroupArn)})')"
export TARGET_GROUP_ARN
echo "[verify] target group: ${TARGET_GROUP_ARN}"

registered_target_ips() {
  local out
  out="$(aws elbv2 describe-target-health \
    --target-group-arn "${TARGET_GROUP_ARN}" \
    --query "join(' ', sort(TargetHealthDescriptions[?TargetHealth.State!='draining'].Target.Id || \`[]\`))" \
    --output text)" || return 1
  printf '%s' "${out}"
}

echo "[verify] step 3a2: a SECOND back-to-back cdkd drift (expect exit 0)"
# Run drift twice on purpose: an unordered readback can pass once and differ on the next run.
set +e
${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}"
rc=$?
set -e
if [ "${rc}" -ne 0 ]; then
  echo "[verify] FAIL: the second consecutive drift run reported drift (exit ${rc}) — an unordered readback (TargetGroup.Targets / tag lists) is not being canonicalized"
  exit 1
fi
BASELINE_TARGETS="$(registered_target_ips)"
if [ "${BASELINE_TARGETS}" != "10.0.0.10 10.0.0.11 10.0.0.12" ]; then
  echo "[verify] FAIL: expected the three templated targets, got '${BASELINE_TARGETS}'"
  exit 1
fi
echo "[verify] step 3a2 ok: repeated drift is stable; targets = ${BASELINE_TARGETS}"

echo "[verify] step 3b: induce a BENIGN tag reorder, then cdkd drift (expect exit 0)"
node inject-drift.ts reorder
set +e
${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}"
rc=$?
set -e
if [ "${rc}" -ne 0 ]; then
  echo "[verify] FAIL: a pure tag-list REORDER (same set, different order) was reported as drift (exit ${rc}) — #802 canonicalizeTagListsDeep regressed"
  exit 1
fi
echo "[verify] step 3b ok: benign reorder is NOT a false positive"

echo "[verify] step 4: inject REAL drift, then cdkd drift (expect exit 1)"
node inject-drift.ts drift
set +e
${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}" > "${DRIFT_OUT}" 2>&1
rc=$?
set -e
cat "${DRIFT_OUT}"
if [ "${rc}" -ne 1 ]; then
  echo "[verify] FAIL: expected real drift exit 1, got ${rc}"
  exit 1
fi
# Exit 1 alone is also met by the S3/IAM/SG drifts, so the report must name `Targets`.
if ! grep -q 'Targets' "${DRIFT_OUT}"; then
  echo "[verify] FAIL: the drift report does not mention 'Targets' — the TargetGroup target list is not being compared at all (#1620 regressed to getDriftUnknownPaths?)"
  exit 1
fi
DRIFTED_TARGETS="$(registered_target_ips)"
if [ "${DRIFTED_TARGETS}" != "10.0.0.10 10.0.0.11 10.0.0.12 10.0.0.99" ]; then
  echo "[verify] FAIL: the injected fourth target is not live before the revert (got '${DRIFTED_TARGETS}') — the revert assertion below would pass vacuously"
  exit 1
fi
echo "[verify] step 4 ok: real drift detected (exit ${rc}); targets = ${DRIFTED_TARGETS}"

echo "[verify] step 5: cdkd drift --revert -y (expect exit 0)"
REVERT_WORK="$(mktemp -d)"
LID_BUCKET="$(lid_of AWS::S3::Bucket ArraysBucket)" || exit 1
LID_POLICY="$(lid_of AWS::IAM::ManagedPolicy ArraysPolicy)" || exit 1
LID_SG="$(lid_of AWS::EC2::SecurityGroup ArraysSecurityGroup)" || exit 1
LID_TG="$(lid_of AWS::ElasticLoadBalancingV2::TargetGroup ArraysTargetGroup)" || exit 1
revert_identity_snapshot "${REVERT_WORK}/revert-ids-5-before" "${STACK}" "${LID_BUCKET}" "${LID_POLICY}" "${LID_SG}" "${LID_TG}" || exit 1
set +e
${CLI} drift "${STACK}" --revert -y --state-bucket "${STATE_BUCKET}" >"${DRIFT_OUT}" 2>&1
REVERT_RC=$?
set -e
cat "${DRIFT_OUT}"
revert_identity_verify "${REVERT_WORK}/revert-ids-5-before" "${REVERT_WORK}/revert-ids-5-after" 4 "${DRIFT_OUT}" || exit 1
if [ "${REVERT_RC}" -ne 0 ]; then
  echo "[verify] FAIL: drift --revert -y exited ${REVERT_RC}, expected 0"
  exit 1
fi

echo "[verify] step 6: cdkd drift again (expect exit 0)"
set +e
${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}"
rc=$?
set -e
if [ "${rc}" -ne 0 ]; then
  echo "[verify] FAIL: drift remained after --revert (exit ${rc})"
  exit 1
fi
REVERTED_TARGETS="$(registered_target_ips)"
if [ "${REVERTED_TARGETS}" != "10.0.0.10 10.0.0.11 10.0.0.12" ]; then
  echo "[verify] FAIL: --revert did not restore the templated target set (got '${REVERTED_TARGETS}') — expected the untemplated 10.0.0.99 deregistered and the other three RETAINED"
  exit 1
fi
echo "[verify] step 6 ok: AWS reverted to template, drift clean; targets = ${REVERTED_TARGETS}"

echo "[verify] step 6a: the recorded EventBridge targets reversed (expect exit 0, #7274)"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LID_RULE="$(lid_of AWS::Events::Rule ArraysRule)" || exit 1
RULE_STATE="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" --only-show-errors)"
RULE_PHYS="$(jq -r --arg id "${LID_RULE}" '.resources[$id].physicalId' <<<"${RULE_STATE}")"
RULE_NAME="${RULE_PHYS##*/}"
[ -n "${RULE_NAME}" ] && [ "${RULE_NAME}" != null ] || { echo "[verify] FAIL: no ArraysRule physical id"; exit 1; }
LIVE_IDS="$(aws events list-targets-by-rule --rule "${RULE_NAME}" --region "${REGION}" --output json | jq -r '[.Targets[].Id] | join(",")')"
jq --arg id "${LID_RULE}" '.resources[$id].observedProperties.Targets |= reverse' <<<"${RULE_STATE}" |
  aws s3 cp - "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}" --only-show-errors
RECORDED_IDS="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" --only-show-errors |
  jq -r --arg id "${LID_RULE}" '[.resources[$id].observedProperties.Targets[]?.Id] | join(",")')"
echo "[verify] recorded target order: ${RECORDED_IDS}; live order: ${LIVE_IDS}"
case "${RECORDED_IDS}" in *,*) ;; *) echo "[verify] FAIL: premise (#7274): the recorded Targets do not hold two targets"; exit 1 ;; esac
if [ "${RECORDED_IDS}" = "${LIVE_IDS}" ] ||
  [ "$(tr ',' '\n' <<<"${RECORDED_IDS}" | sort | paste -sd, -)" != "$(tr ',' '\n' <<<"${LIVE_IDS}" | sort | paste -sd, -)" ]; then
  echo "[verify] FAIL: premise (#7274): the recorded and live targets are not the same set in two orders"
  exit 1
fi
set +e
${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}"
rc=$?
set -e
if [ "${rc}" -ne 0 ]; then
  echo "[verify] FAIL: the reordered EventBridge targets reported drift (exit ${rc}) — a schema insertionOrder: false list on an SDK-routed type is compared in order (#7274)"
  exit 1
fi
echo "[verify] step 6a ok: reordered targets are not drift"

echo "[verify] step 6a2: a prefix list entry removed by hand is reverted, whatever order EC2 returns (#9607)"
PL_LID="$(lid_of AWS::EC2::PrefixList ArraysPrefixList)"
PL_STATE="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" --only-show-errors)"
PL_ID="$(jq -er --arg lid "${PL_LID}" '.resources[$lid].physicalId' <<<"${PL_STATE}")"
case "${PL_ID}" in pl-*) ;; *) echo "[verify] FAIL: premise (#9607): no prefix list id in state (got '${PL_ID}')"; exit 1 ;; esac
# v0.388.6 recorded the EC2 read in reverse order and could not confirm the write.
PL_OLD="$(jq -e --arg lid "${PL_LID}" --slurpfile prior ../../fixtures/prefix-list-v0.388.6.json '
  .resources[$lid] |= (
    $prior[0] as $old |
    select(.provisionedBy == $old.provisionedBy and .resourceType == $old.resourceType and
      .properties.Entries == $old.properties.Entries and
      (.observedProperties.Entries | sort_by(.Cidr)) == ($old.observedProperties.Entries | sort_by(.Cidr))) |
    .observedProperties.Entries = $old.observedProperties.Entries |
    .sentUnshownKeys = $old.sentUnshownKeys
  ) | select(.resources[$lid].sentUnshownKeys == ["Entries"])
' <<<"${PL_STATE}")"
aws s3 cp - "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}" --only-show-errors <<<"${PL_OLD}"
pl_cidrs() {
  aws ec2 get-managed-prefix-list-entries --prefix-list-id "${PL_ID}" --region "${REGION}" \
    --query 'Entries[].Cidr' --output text | tr '\t' ' '
}
pl_settle() { # usage: pl_settle <CIDRs in sorted order>
  local got="" state=""
  for _ in $(seq 1 30); do
    state="$(aws ec2 describe-managed-prefix-lists --prefix-list-ids "${PL_ID}" --region "${REGION}" --query 'PrefixLists[0].State' --output text)" || return 1
    got="$(pl_cidrs)" || return 1
    got="$(tr ' ' '\n' <<<"${got}" | sort | paste -sd' ' -)"
    case "${state}" in *-complete) [ "${got}" = "$1" ] && return 0 ;; esac
    sleep 2
  done
  echo "[verify] FAIL: prefix list ${PL_ID} is '${state}' with '${got}', expected '$1'"
  return 1
}
PL_VERSION="$(aws ec2 describe-managed-prefix-lists --prefix-list-ids "${PL_ID}" --region "${REGION}" --query 'PrefixLists[0].Version' --output text)"
aws ec2 modify-managed-prefix-list --prefix-list-id "${PL_ID}" --current-version "${PL_VERSION}" \
  --remove-entries Cidr=10.10.0.0/16 --region "${REGION}" >/dev/null
pl_settle "10.20.0.0/16" || exit 1
set +e
${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}" > "${DRIFT_OUT}" 2>&1
rc=$?
set -e
if [ "${rc}" -ne 1 ] || ! grep -q 'ArraysPrefixList' "${DRIFT_OUT}"; then
  cat "${DRIFT_OUT}"
  echo "[verify] FAIL: premise (#9607): the removed prefix list entry was not reported (exit ${rc})"
  exit 1
fi
revert_identity_snapshot "${REVERT_WORK}/pl-before" "${STACK}" "${PL_LID}"
set +e
${CLI} drift "${STACK}" --revert -y --state-bucket "${STATE_BUCKET}" >"${DRIFT_OUT}" 2>&1
rc=$?
set -e
revert_identity_verify "${REVERT_WORK}/pl-before" "${REVERT_WORK}/pl-after" 1 "${DRIFT_OUT}"
if [ "${rc}" -ne 0 ]; then
  cat "${DRIFT_OUT}"
  echo "[verify] FAIL: reverting the prefix list exited ${rc}, expected 0 (#9607: pre-fix 'not applied by AWS' at Entries)"
  exit 1
fi
pl_settle "10.10.0.0/16 10.20.0.0/16" || exit 1
aws ec2 get-managed-prefix-list-entries --prefix-list-id "${PL_ID}" --region "${REGION}" --output json |
  jq -e '[.Entries[] | [.Cidr,.Description]] | sort == [["10.10.0.0/16","integ-a"],["10.20.0.0/16","integ-b"]]' >/dev/null
# AWS does not always answer in another order, so record the reverse of what drift will read.
if ! PL_LIVE="$(aws cloudcontrol get-resource --type-name AWS::EC2::PrefixList --identifier "${PL_ID}" \
  --region "${REGION}" --query 'ResourceDescription.Properties' --output text | jq -r '[.Entries[].Cidr] | join(" ")')"; then
  echo "[verify] FAIL: premise (#9607): Cloud Control did not return the entries of ${PL_ID}"
  exit 1
fi
PL_STATE="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" --only-show-errors)"
jq --arg id "${PL_ID}" --arg live "${PL_LIVE}" '
  (.resources[] | select(.physicalId == $id) | .observedProperties.Entries)
    |= sort_by(.Cidr as $c | $live | split(" ") | index($c) | -.)' <<<"${PL_STATE}" |
  aws s3 cp - "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}" --only-show-errors
PL_RECORDED="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" --only-show-errors |
  jq -r --arg id "${PL_ID}" '[.resources[] | select(.physicalId == $id) | .observedProperties.Entries[]?.Cidr] | join(" ")')"
echo "[verify] recorded prefix list order: ${PL_RECORDED}; live order: ${PL_LIVE}"
if [ "${PL_RECORDED}" = "${PL_LIVE}" ] ||
  [ "$(tr ' ' '\n' <<<"${PL_RECORDED}" | sort | paste -sd' ' -)" != "10.10.0.0/16 10.20.0.0/16" ]; then
  echo "[verify] FAIL: premise (#9607): the recorded and live entries are not the same set in two orders"
  exit 1
fi
set +e
${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}" > "${DRIFT_OUT}" 2>&1
rc=$?
set -e
if [ "${rc}" -ne 0 ]; then
  cat "${DRIFT_OUT}"
  echo "[verify] FAIL: the reverted prefix list still reports drift (exit ${rc}, #9607)"
  exit 1
fi
echo "[verify] step 6a2 ok: the reverted prefix list is clean"

# Strip observedProperties so the template '6' is the baseline (else both sides hold `tcp`). Keep
# this step last.
echo "[verify] step 6b: properties-fallback baseline for the inline numeric rule (expect exit 0)"
STATE_TMP="$(mktemp -t cdkd-state-arrays)"  # removed by cleanup on any failure path
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${STATE_TMP}" --region "${REGION}" >/dev/null
node -e '
const fs = require("fs");
const p = process.argv[1];
const s = JSON.parse(fs.readFileSync(p, "utf8"));
let stripped = 0;
const targets = [];
for (const [id, r] of Object.entries(s.resources ?? {})) {
  if (r.resourceType !== "AWS::EC2::SecurityGroup") continue;
  if (r.observedProperties === undefined) continue;
  // Only a group that TEMPLATES ingress rules can exercise the fallback: with
  // no templated key the comparator has nothing to descend into. NumericProtocolSg
  // deliberately templates none (it exists to host the standalone rule), so it
  // is skipped rather than treated as an error.
  if (!Array.isArray(r.properties?.SecurityGroupIngress)) continue;
  delete r.observedProperties;
  stripped++;
  targets.push(id);
}
if (stripped === 0) {
  throw new Error("no SecurityGroup with templated SecurityGroupIngress had observedProperties to strip");
}
// Fence the assertion against a fixture edit that drops the numeric rule: the
// fallback baseline must actually contain the spelling under test.
const numeric = targets.some((id) =>
  (s.resources[id].properties?.SecurityGroupIngress ?? []).some(
    (x) => String(x?.IpProtocol) === "6"
  )
);
if (!numeric) throw new Error("no templated numeric IpProtocol 6 rule left to exercise (issue #1643)");
fs.writeFileSync(p, JSON.stringify(s));
process.stdout.write(`stripped observedProperties from ${stripped} security group(s)\n`);
' "${STATE_TMP}"
aws s3 cp "${STATE_TMP}" "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}" >/dev/null
rm -f "${STATE_TMP}"
set +e
${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}" 2>&1 | tee "${DRIFT_OUT}"
rc=${PIPESTATUS[0]}
set -e
if [ "${rc}" -ne 0 ]; then
  echo "[verify] FAIL: the properties-fallback baseline reported drift (exit ${rc}) — the template's numeric"
  echo "[verify]       IpProtocol ('6') is not being canonicalized against AWS's name ('tcp') on both"
  echo "[verify]       comparison sides (issue #1643, src/analyzer/drift-protocol-normalize.ts)."
  exit 1
fi
echo "[verify] step 6b ok: a template-baseline numeric IpProtocol is not phantom drift"

echo "[verify] step 7: cdkd destroy --force"
${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force

trap - EXIT INT TERM
cleanup_files
sweep_stack_lambda_log_groups "${STACK}" "${REGION}"
echo "[verify] PASS"
