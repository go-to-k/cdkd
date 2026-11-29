#!/usr/bin/env bash
#
# End-to-end real-AWS validation for `cdkd drift` + `cdkd drift --revert`
# against TAG-heavy and ARRAY-heavy resource types — the issue #802
# canonicalization path (`src/analyzer/drift-normalize.ts`).
#
# What this fixture proves that drift-revert / drift-revert-vpc do NOT:
#   - NO-FALSE-POSITIVE on a benign tag-list reorder: AWS returning a tag
#     set in a different order than the deploy-time snapshot must NOT show
#     as drift (canonicalizeTagListsDeep). Proven two ways: (a) a clean
#     deploy is drift-free even though several resources carry tag lists +
#     ARN arrays that AWS reorders on readback, and (b) an INDUCED reorder
#     (re-PUT the same S3 tags reversed) is still drift-free.
#   - TRUE-DRIFT still detected: a changed tag VALUE, an added managed-
#     policy Action, an added SG ingress rule, and an added ELBv2
#     TargetGroup target all surface as drift and are reverted.
#   - UNORDERED OBJECT ARRAYS (issue #1620): `TargetGroup.Targets` is an
#     array of `{Id, Port}` objects that AWS returns in no guaranteed
#     order, so it is declared in `getDriftUnorderedPaths` and sorted on
#     BOTH comparison sides. Two consecutive clean drift runs prove the
#     canonicalization; an out-of-band RegisterTargets proves a real added
#     member is still detected rather than absorbed.
#   - AWS-RENAMED PROPERTY VALUES (issue #1643): EC2 stores `IpProtocol: 6`
#     as `tcp`, so the recorded and read-back sides are two spellings of ONE
#     protocol — the VALUE-mapping sibling of the ORDER canonicalization
#     above. BOTH affected shapes are covered, because they break at
#     DIFFERENT layers and one fix does not imply the other:
#       * INLINE (`ArraysSecurityGroup`, 5th rule injected at the L1 since
#         the L2 `addIngressRule` can only emit a name) — asserted by
#         step 6b, NOT by the clean-deploy runs. A fresh deploy captures
#         `observedProperties` from the same readCurrentState the drift run
#         uses, so both sides already hold AWS's `tcp` and the comparator
#         pass is a NO-OP; step 6b strips observedProperties to reproduce
#         the template-baseline population it is actually for.
#       * STANDALONE (`NumericProtocolIngress`, on its OWN group) — breaks
#         one layer LOWER. Its physicalId carries the protocol cdkd SENT
#         (`sg-…|6|…`), so the rule lookup in
#         `readSecurityGroupIngressCurrentState` matched no AWS rule at all
#         and drift reported it as "drift unknown" forever; `sgProtocolKey`
#         canonicalizes the identity so the AWS-side bag exists to compare.
#         The exit code keys ONLY on `drifted`, so that bucket is invisible
#         to it — step 3a greps the report for the resource name instead.
#     The standalone rule deliberately gets its own security group: on the
#     shared one it would materialize a member into the parent's live
#     `IpPermissions` that the parent's template does not declare, which is
#     REAL drift on the parent (the #1498 sibling-materialization class).
#
# Steps:
#   1. install + build cdkd (root) + install fixture deps
#   2. cdkd deploy CdkdDriftArraysExample
#   3a. cdkd drift -> assert exit 0 (clean immediately after deploy)
#   3a2. cdkd drift AGAIN -> assert exit 0 + the templated TargetGroup
#       target set is intact (two consecutive runs disagreeing is the
#       unordered-readback signature; issue #1620 / #1515)
#   3b. inject benign tag reorder; cdkd drift -> assert exit 0 (no false
#       positive on reorder)
#   4. inject REAL drift (tag value + policy action + SG ingress rule +
#       an untemplated TargetGroup target); cdkd drift -> assert exit 1
#       (detected) and the fourth target is live
#   5. cdkd drift --revert -y -> assert exit 0
#   6. cdkd drift -> assert exit 0 (clean) + the untemplated target is
#       deregistered and the three templated ones RETAINED
#   6a. reverse the recorded EventBridge Rule `Targets` in state, then cdkd
#       drift -> assert exit 0 (#7274: a schema `insertionOrder: false` list
#       on an SDK-routed type compares as a set)
#   6b. strip observedProperties from the SGs that template ingress rules,
#       then cdkd drift -> assert exit 0. This is the ONLY step that fences
#       the inline numeric-IpProtocol arm: with the deploy-time observed
#       baseline both sides already hold AWS's spelling. Runs last so the
#       mutated state cannot affect any step above.
#   7. cdkd destroy --force
#
# Auto-resolves AWS account ID + state bucket. Run from anywhere.
# BSD/macOS-portable (no `grep -P`, no `date -d`); real rc captured and an
# explicit `[verify] PASS` printed only on full success.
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

# Lambda creates `/aws/lambda/<stack>-CustomS3AutoDeleteObjects...` when the S3
# auto-delete custom resource runs, and nothing in the stack owns it, so destroy
# leaves it behind (#3885).
. ../cr-log-groups.sh
. ../revert-identity.sh
REVERT_WORK=""

# The state logical id of the one resource of <type> whose id starts with <prefix>
# (an L2 gets a hash suffix; the revert-identity snapshots name exact ids).
lid_of() { # usage: lid_of <type> <logical-id prefix>
  ${CLI} state show "${STACK}" --state-bucket "${STATE_BUCKET}" --json \
    | node -e 'let b="";process.stdin.on("data",c=>b+=c).on("end",()=>{const r=(JSON.parse(b).state??JSON.parse(b)).resources;const ids=Object.keys(r).filter(k=>k.startsWith(process.argv[2])&&r[k].resourceType===process.argv[1]);if(ids.length!==1)throw new Error(`expected one ${process.argv[1]} ${process.argv[2]}, found ${ids.length}`);process.stdout.write(ids[0]);})' "$1" "$2"
}

cleanup() {
  rc=$?
  # `:-` is required on STATE_TMP: it is created late (step 6b) while `set -u`
  # is active, so cleanup can fire before it exists.
  rm -f "${DRIFT_OUT}" "${STATE_TMP:-}"
  if [ -n "${REVERT_WORK:-}" ]; then
    rm -f "${REVERT_WORK}/revert-ids-5-before" "${REVERT_WORK}/revert-ids-5-after"
    rmdir "${REVERT_WORK}" 2>/dev/null
  fi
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
# Issue #1643, standalone arm. The exit code keys ONLY on `drifted`, so a
# resource whose readCurrentState returns undefined lands in the `unsupported`
# ("drift unknown") bucket and still exits 0 — i.e. the defect this arm exists
# for is INVISIBLE to the exit code. Assert the resource is actually COMPARED.
if grep -q 'NumericProtocolIngress' "${DRIFT_OUT}"; then
  echo "[verify] FAIL: NumericProtocolIngress appears in the drift report — a clean run must not mention it at all."
  echo "[verify]       A 'drift unknown' row here means the numeric-protocol physicalId (sg-...|6|...) matched no"
  echo "[verify]       AWS rule, i.e. sgProtocolKey stopped canonicalizing (issue #1643)."
  sed -n '/NumericProtocolIngress/,+2p' "${DRIFT_OUT}"
  exit 1
fi
echo "[verify] step 3a ok: clean deploy is drift-free, and the standalone numeric-protocol rule is compared"

# The TargetGroup arm needs its ARN for the direct readback assertions below.
TARGET_GROUP_ARN="$(${CLI} state show "${STACK}" --state-bucket "${STATE_BUCKET}" --json \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const o=JSON.parse(s).state?.outputs??{};if(!o.TargetGroupArn)throw new Error("no TargetGroupArn output");process.stdout.write(o.TargetGroupArn)})')"
export TARGET_GROUP_ARN
echo "[verify] target group: ${TARGET_GROUP_ARN}"

# Registered target IPs, sorted so the assertion is order-insensitive (AWS
# gives no readback-order guarantee — the very reason #1620 exists). A
# `draining` target is excluded here for the same reason the provider
# excludes it: it is being removed, not registered.
registered_target_ips() {
  local out
  out="$(aws elbv2 describe-target-health \
    --target-group-arn "${TARGET_GROUP_ARN}" \
    --query "join(' ', sort(TargetHealthDescriptions[?TargetHealth.State!='draining'].Target.Id || \`[]\`))" \
    --output text)" || return 1
  printf '%s' "${out}"
}

echo "[verify] step 3a2: a SECOND back-to-back cdkd drift (expect exit 0)"
# Two consecutive runs disagreeing with no code change in between is the
# signature the unordered-array class produces (issue #1515) — one run is not
# enough to prove the object-array pass (#1620) actually canonicalizes.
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
# BINDING assertion for #1620: exit 1 alone is satisfied by the S3 / IAM / SG
# drifts, so it would pass identically with `Targets` back in
# getDriftUnknownPaths (never compared). The report must NAME the Targets path.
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

# go-to-k/cdkd#7274: an SDK-routed list the registry schema marks
# `insertionOrder: false` compares as a set. `ArraysRule`'s provider declares
# no unordered path, and its readback keeps `ListTargetsByRule`'s order, so the
# arm REVERSES the recorded `Targets` (what a later read in another order looks
# like from the baseline's side). Before the fix the comparator compared the
# two-target list positionally and drift exited 1 here.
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

# Issue #1643, inline arm. Everything above runs against the deploy-time
# `observedProperties` baseline, which is captured from the SAME readCurrentState
# the drift run uses — so both sides already hold AWS's `tcp` and
# drift-protocol-normalize.ts is a NO-OP there. The population that pass exists
# for is the one whose baseline is the user's TEMPLATE: state written before
# observed-capture existed, or a provider that captures none. Reproduce it by
# stripping observedProperties from the two security groups, which makes the
# comparator fall back to `properties` — where state holds the templated '6' and
# AWS reports 'tcp'. Run LAST so a mutated state cannot affect any step above.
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
sweep_stack_lambda_log_groups "${STACK}" "${REGION}"
echo "[verify] PASS"
