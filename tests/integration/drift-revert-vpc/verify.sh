#!/usr/bin/env bash
set -euo pipefail

REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"
STACK="CdkdDriftRevertVpcExample"

REPO_ROOT="$(git rev-parse --show-toplevel)"
TEST_DIR="${REPO_ROOT}/tests/integration/drift-revert-vpc"
CLI="node ${REPO_ROOT}/dist/cli.js"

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
# shellcheck source=../revert-identity.sh
. ../revert-identity.sh
REVERT_DIR="$(mktemp -d)"

cleanup() {
  rc=$?
  # Restore a planted state record before destroy reads it.
  if [ "${STATE_PLANTED:-0}" = 1 ] && [ -s "${STATE_ORIG:-}" ]; then
    aws s3 cp "${STATE_ORIG}" "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}" >/dev/null 2>&1 || true
  fi
  rm -f "${REVERT_DIR:-/nonexistent}"/revert-ids-* "${REVERT_DIR:-/nonexistent}"/revert-*.log 2>/dev/null || true
  rmdir "${REVERT_DIR:-/nonexistent}" 2>/dev/null || true
  rm -f "${STATE_TMP:-}" "${DEPLOY_LOG:-}" "${STATE_ORIG:-}" "${STATE_PLANT:-}" "${DRIFT_JSON:-}" "${STEP6_OUT:-}"
  [ -n "${DRIFT_JSON:-}" ] && rm -f "${DRIFT_JSON}.err"
  if [ "${TG2_ATTACHED:-0}" = 1 ]; then
    aws autoscaling detach-load-balancer-target-groups --auto-scaling-group-name "${ASG_NAME}" \
      --target-group-arns "${TG2_ARN}" --region "${REGION}" || true
    # Wait for the detach, or destroy can find tg2 still attached.
    wait_asg_tgs "${TG1_ARN}" || true
  fi
  if [ "${rc}" -ne 0 ]; then
    echo "[verify] FAIL (exit ${rc}) — attempting destroy to clean up"
    ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force || true
  fi
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

STATE_KEY="cdkd/${STACK}/${REGION}/state.json"

echo "[verify] step 2: cdkd deploy"
${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --verbose

# Mirrors ALL_GROUP_METRICS (asg/shared.ts), a lower bound: AWS may enable more, so the live set
# must be a superset. Check it before anything reads it.
KNOWN_METRICS="GroupAndWarmPoolDesiredCapacity GroupAndWarmPoolTotalCapacity GroupDesiredCapacity GroupInServiceCapacity GroupInServiceInstances GroupMaxSize GroupMinSize GroupPendingCapacity GroupPendingInstances GroupStandbyCapacity GroupStandbyInstances GroupTerminatingCapacity GroupTerminatingInstances GroupTerminatingRetainedCapacity GroupTerminatingRetainedInstances GroupTotalCapacity GroupTotalInstances WarmPoolDesiredCapacity WarmPoolMinSize WarmPoolPendingCapacity WarmPoolPendingRetainedCapacity WarmPoolTerminatingCapacity WarmPoolTerminatingRetainedCapacity WarmPoolTotalCapacity WarmPoolWarmedCapacity"
asg_metrics() {
  aws autoscaling describe-auto-scaling-groups --auto-scaling-group-names "${METRICS_ASG_NAME}" \
    --region "${REGION}" --query "join(' ', sort(AutoScalingGroups[0].EnabledMetrics[].Metric || \`[]\`))" --output text
}
wait_asg_metrics() {
  local got="" i m ok
  for i in $(seq 1 24); do
    got="$(asg_metrics)" || return 1
    ok=1
    for m in $1; do case " ${got} " in *" ${m} "*) ;; *) ok=0 ;; esac; done
    for m in $2; do case " ${got} " in *" ${m} "*) ok=0 ;; esac; done
    [ "${ok}" = 1 ] && return 0
    sleep 5
  done
  echo "[verify] FAIL: $3: EnabledMetrics never held '$1' without '$2' (last '${got}')"
  return 1
}
STATE_AFTER_DEPLOY="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")"
METRICS_ASG_NAME="$(printf '%s' "${STATE_AFTER_DEPLOY}" \
  | python3 -c "import json,sys; print(json.load(sys.stdin)['resources']['DriftAsg']['physicalId'])")"
wait_asg_metrics "${KNOWN_METRICS}" "" "step 2 (ALL group metrics live after the first deploy, #4021)"
LIVE_METRICS="$(asg_metrics)"
OBSERVED_METRICS="$(printf '%s' "${STATE_AFTER_DEPLOY}" | python3 -c "
import json, sys
mc = json.load(sys.stdin)['resources']['DriftAsg'].get('observedProperties', {}).get('MetricsCollection') or []
print(' '.join(sorted(m for e in mc for m in (e.get('Metrics') or []))))")"
if [ "${OBSERVED_METRICS}" != "${LIVE_METRICS}" ]; then
  echo "[verify] FAIL: step 2: the deploy-time observed MetricsCollection '${OBSERVED_METRICS}' is not the live set '${LIVE_METRICS}' (#4021)"
  exit 1
fi
echo "[verify] step 2 ok: EnabledMetrics holds every known metric, and the observed capture matches the live set"

echo "[verify] step 3: inject drift"
node inject-drift.ts

ingress_record() { # prints "<groupId> <recorded attributes.Id>"
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" | python3 -c "
import json, sys
r = json.load(sys.stdin)['resources']['DriftSgIngress']
print(r['properties']['GroupId'], (r.get('attributes') or {}).get('Id', ''))"
}
live_ingress_ids() { # $1 = group id -> the live port-8443 ingress rule ids
  aws ec2 describe-security-group-rules --filters "Name=group-id,Values=$1" --region "${REGION}" \
    --query "SecurityGroupRules[?IsEgress==\`false\` && FromPort==\`8443\`].SecurityGroupRuleId" \
    --output text
}
# Assign first so a failed state read aborts under `set -e` instead of reading as an empty id.
INGRESS_REC="$(ingress_record)"
read -r INGRESS_SG OLD_INGRESS_ID <<<"${INGRESS_REC}"
LIVE_INGRESS_ID="$(live_ingress_ids "${INGRESS_SG}")"
if [ -z "${OLD_INGRESS_ID}" ] || [ "${LIVE_INGRESS_ID}" != "${OLD_INGRESS_ID}" ]; then
  echo "[verify] FAIL: step 3: the recorded ingress Id '${OLD_INGRESS_ID}' is not the one live rule '${LIVE_INGRESS_ID}'"
  exit 1
fi
aws ec2 update-security-group-rule-descriptions-ingress --group-id "${INGRESS_SG}" \
  --security-group-rule-descriptions "SecurityGroupRuleId=${OLD_INGRESS_ID},Description=drift-revert-vpc-DRIFTED" \
  --region "${REGION}" >/dev/null

echo "[verify] step 4: cdkd drift (expect exit 1)"
set +e
${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}"
rc=$?
set -e
if [ "${rc}" -ne 1 ]; then
  echo "[verify] FAIL: expected drift exit 1, got ${rc}"
  exit 1
fi
echo "[verify] step 4 ok: exit ${rc}"

echo "[verify] step 5: cdkd drift --revert -y (expect exit 0)"
state_lid() { # $1 = resource type, $2 = physical id ("" = the type must be unique)
  ${CLI} state show "${STACK}" --state-bucket "${STATE_BUCKET}" --stack-region "${REGION}" --json | python3 -c "
import json, sys
t, pid = sys.argv[1], sys.argv[2]
rs = json.load(sys.stdin)['state']['resources']
ids = [k for k, r in rs.items() if r.get('resourceType') == t and (not pid or r.get('physicalId') == pid)]
if len(ids) != 1:
    sys.exit('[verify] FAIL: step 5: expected exactly one ' + t + ' record' + (' for ' + pid if pid else '') + ', got ' + repr(ids))
print(ids[0])" "$1" "$2"
}
PUBLIC_SUBNET1_ID="$(${CLI} state show "${STACK}" --state-bucket "${STATE_BUCKET}" --stack-region "${REGION}" --json \
  | python3 -c "import json,sys; print(json.load(sys.stdin)['state']['outputs']['PublicSubnet1Id'])")"
NS_LID="$(state_lid AWS::ServiceDiscovery::PrivateDnsNamespace "")"
LB_LID="$(state_lid AWS::ElasticLoadBalancingV2::LoadBalancer "")"
SUBNET_LID="$(state_lid AWS::EC2::Subnet "${PUBLIC_SUBNET1_ID}")"
REVERT_LIDS=(DriftFileSystem DriftMountTarget "${NS_LID}" "${LB_LID}" "${SUBNET_LID}" DriftAsg DriftSgIngress)
revert_identity_snapshot "${REVERT_DIR}/revert-ids-1-before" "${STACK}" "${REVERT_LIDS[@]}" || exit 1
REVERT_RC=0
${CLI} drift "${STACK}" --revert -y --state-bucket "${STATE_BUCKET}" 2>&1 | tee "${REVERT_DIR}/revert-1.log" || REVERT_RC=$?
revert_identity_verify "${REVERT_DIR}/revert-ids-1-before" "${REVERT_DIR}/revert-ids-1-after" 7 "${REVERT_DIR}/revert-1.log" || exit 1
[ "${REVERT_RC}" -eq 0 ] || { echo "[verify] FAIL: step 5: cdkd drift --revert -y exited ${REVERT_RC}, expected 0"; exit 1; }

echo "[verify] step 5b: the ingress rule's description is restored in place, under the same id"
INGRESS_REC="$(ingress_record)"
read -r _ RECORDED_INGRESS_ID <<<"${INGRESS_REC}"
live_ingress_desc() { # $1 = rule id -> its live description
  aws ec2 describe-security-group-rules --security-group-rule-ids "$1" \
    --region "${REGION}" --query 'SecurityGroupRules[0].Description' --output text
}
# EC2 reads can lag the description update.
wait_restored_ingress() { # $1 = group id, $2 = old rule id, $3 = wanted description
  local ids="" n=0 desc="" i
  for i in $(seq 1 12); do
    ids="$(live_ingress_ids "$1")" || return 1
    n=$(printf '%s\n' ${ids} | grep -c . || true)
    if [ "${n}" = 1 ] && [ "${ids}" = "$2" ]; then
      desc="$(live_ingress_desc "$2")" \
        || { echo "[verify] FAIL: step 5b: could not read rule '$2' after the revert" >&2; return 1; }
      [ "${desc}" = "$3" ] && return 0
    fi
    sleep 5
  done
  if [ -z "${ids}" ]; then
    echo "[verify] FAIL: step 5b: no live port-8443 ingress rule on $1 after the revert" >&2
  elif [ "${n}" -gt 1 ]; then
    echo "[verify] FAIL: step 5b: ${n} live port-8443 ingress rules on $1 after the revert (${ids}); expected the one rule '$2' (#6514)" >&2
  elif [ "${ids}" != "$2" ]; then
    echo "[verify] FAIL: step 5b: the revert re-created the rule as '${ids}'; expected an in-place description update keeping '$2' (#6514)" >&2
  else
    echo "[verify] FAIL: step 5b: rule '$2' still describes itself as '${desc}' after the revert" >&2
  fi
  return 1
}
wait_restored_ingress "${INGRESS_SG}" "${OLD_INGRESS_ID}" "drift-revert-vpc standalone ingress (templated)"
if [ "${RECORDED_INGRESS_ID}" != "${OLD_INGRESS_ID}" ]; then
  echo "[verify] FAIL: step 5b: the record names '${RECORDED_INGRESS_ID}', the live rule is '${OLD_INGRESS_ID}' (#4476)"
  exit 1
fi
RECORDED_INGRESS_DESC="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" | python3 -c "
import json, sys
print(json.load(sys.stdin)['resources']['DriftSgIngress']['properties'].get('Description', ''))")"
if [ "${RECORDED_INGRESS_DESC}" != "drift-revert-vpc standalone ingress (templated)" ]; then
  echo "[verify] FAIL: step 5b: the record's Description is '${RECORDED_INGRESS_DESC}' after the revert"
  exit 1
fi
echo "[verify] step 5b ok: rule ${OLD_INGRESS_ID} kept its id, its description is restored in AWS, and the record still names it with the templated description"

# Known flake: AWS returns ALB `ddos_protection.syn_cookie.mode` only sometimes, showing as drift;
# re-run.
echo "[verify] step 6: cdkd drift again (expect exit 0, every resource compared)"
STEP6_OUT="$(mktemp)"
set +e
${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}" >"${STEP6_OUT}" 2>&1
rc=$?
set -e
cat "${STEP6_OUT}"
if [ "${rc}" -ne 0 ]; then
  rm -f "${STEP6_OUT}"
  echo "[verify] FAIL: step 6: expected drift exit 0, got ${rc}"
  exit 1
fi
if ! grep -qE 'no drift detected \([0-9]+ resources checked, 0 unsupported\)' "${STEP6_OUT}"; then
  rm -f "${STEP6_OUT}"
  echo "[verify] FAIL: step 6: exit 0 without the fully-compared summary line"
  exit 1
fi
if [ "$(grep -cE '^ +\? ' "${STEP6_OUT}" || true)" != 0 ]; then
  rm -f "${STEP6_OUT}"
  echo "[verify] FAIL: step 6: a drift-unknown row appeared (a reader regressing to no read-back?)"
  exit 1
fi
rm -f "${STEP6_OUT}"
echo "[verify] step 6 ok: exit 0, every resource compared, nothing drift unknown"

# Attach tg2 out of band first, so ADD-only, read-as-empty and take-whole give different results.
echo "[verify] step 6b: import-style recorded TargetGroupARNs [{Ref}] -> deploy reads live ADD-only"
STATE_TMP="$(mktemp)"
DEPLOY_LOG="$(mktemp)"
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${STATE_TMP}" --region "${REGION}" >/dev/null
ASG_NAME="$(python3 -c "import json,sys; print(json.load(open(sys.argv[1]))['resources']['DriftAsg']['physicalId'])" "${STATE_TMP}")"
TG1_ARN="$(python3 -c "import json,sys; v=json.load(open(sys.argv[1]))['resources']['DriftAsg']['properties']['TargetGroupARNs']; assert isinstance(v,list) and len(v)==1 and isinstance(v[0],str), v; print(v[0])" "${STATE_TMP}")"
TG1_LOGICAL_ID="$(python3 - "${STATE_TMP}" "${TG1_ARN}" <<'PY'
import json, sys
s = json.load(open(sys.argv[1]))
ids = [k for k, r in s['resources'].items()
       if r.get('resourceType') == 'AWS::ElasticLoadBalancingV2::TargetGroup'
       and r.get('physicalId') == sys.argv[2]]
assert len(ids) == 1, ids
print(ids[0])
PY
)"
TG2_ARN="$(python3 - "${STATE_TMP}" "${TG1_ARN}" <<'PY'
import json, sys
s = json.load(open(sys.argv[1]))
arns = [r['physicalId'] for r in s['resources'].values()
        if r.get('resourceType') == 'AWS::ElasticLoadBalancingV2::TargetGroup'
        and r.get('physicalId') != sys.argv[2]]
assert len(arns) == 1 and arns[0].startswith('arn:'), arns
print(arns[0])
PY
)"
asg_tgs() {
  aws autoscaling describe-auto-scaling-groups --auto-scaling-group-names "${ASG_NAME}" \
    --region "${REGION}" --query "join(' ', sort(AutoScalingGroups[0].TargetGroupARNs || \`[]\`))" --output text
}
wait_asg_tgs() {
  local want="$1" got="" i
  for i in $(seq 1 30); do
    got="$(asg_tgs)" || return 1
    [ "${got}" = "${want}" ] && return 0
    sleep 5
  done
  echo "[verify] FAIL: ASG target groups never became '${want}' (last '${got}')"
  return 1
}
# Set before the call: an attach can land and still error, and the trap must detach it.
TG2_ATTACHED=1
aws autoscaling attach-load-balancer-target-groups --auto-scaling-group-name "${ASG_NAME}" \
  --target-group-arns "${TG2_ARN}" --region "${REGION}"
WANT_BOTH="$(printf '%s\n%s\n' "${TG1_ARN}" "${TG2_ARN}" | LC_ALL=C sort | tr '\n' ' ' | sed 's/ $//')"
wait_asg_tgs "${WANT_BOTH}"
python3 - "${STATE_TMP}" "${TG1_LOGICAL_ID}" <<'PY'
import json, sys
p = sys.argv[1]
s = json.load(open(p))
s['resources']['DriftAsg']['properties']['TargetGroupARNs'] = [{'Ref': sys.argv[2]}]
json.dump(s, open(p, 'w'))
PY
aws s3 cp "${STATE_TMP}" "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}" >/dev/null
rm -f "${STATE_TMP}"
${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --verbose 2>&1 | tee "${DEPLOY_LOG}"
LIVE_TGS="$(asg_tgs)"
if [ "${LIVE_TGS}" != "${WANT_BOTH}" ]; then
  echo "[verify] FAIL: step 6b expected tg1 AND the out-of-band tg2 still attached, got '${LIVE_TGS}'"
  exit 1
fi
WARN_LINES="$(grep -F 'left them attached' "${DEPLOY_LOG}" || true)"
SENTINEL_LINES="$(grep -F 'TargetGroupARNs of AutoScalingGroup' "${DEPLOY_LOG}" | grep -F 'read it from Auto Scaling' || true)"
if [ -z "${WARN_LINES}" ] || [ -z "${SENTINEL_LINES}" ]; then
  echo "[verify] FAIL: step 6b expected the retained-entries warning (marker: '${WARN_LINES}', sentinel: '${SENTINEL_LINES}')"
  exit 1
fi
rm -f "${DEPLOY_LOG}"
RECORDED_TGS="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" \
  | python3 -c "import json,sys; print(json.dumps(json.load(sys.stdin)['resources']['DriftAsg']['properties']['TargetGroupARNs']))")"
if [ "${RECORDED_TGS}" != "[\"${TG1_ARN}\"]" ]; then
  echo "[verify] FAIL: step 6b expected the record to heal to [\"${TG1_ARN}\"], got ${RECORDED_TGS}"
  exit 1
fi
# tg2 is no template dependency of the ASG: detach it and wait, or destroy may delete it while
# attached.
aws autoscaling detach-load-balancer-target-groups --auto-scaling-group-name "${ASG_NAME}" \
  --target-group-arns "${TG2_ARN}" --region "${REGION}"
wait_asg_tgs "${TG1_ARN}"
TG2_ATTACHED=0
echo "[verify] step 6b ok: tg1 and tg2 attached after deploy, warning printed, record healed"

echo "[verify] step 6c: ALL group metrics — legacy-baseline drift, out-of-band disable (#4021)"
wait_asg_metrics "${KNOWN_METRICS}" "" "step 6c (ALL still enabled after steps 3-6b)"

# Without observedProperties other keys may differ, so assert only MetricsCollection, and that the
# ASG was compared.
STATE_ORIG="$(mktemp)"
STATE_PLANT="$(mktemp)"
DRIFT_JSON="$(mktemp)"
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${STATE_ORIG}" --region "${REGION}" >/dev/null
python3 - "${STATE_ORIG}" "${STATE_PLANT}" <<'PY'
import json, sys
s = json.load(open(sys.argv[1]))
asg = s['resources']['DriftAsg']
asg.pop('observedProperties', None)
asg['properties']['MetricsCollection'] = [{'Granularity': '1Minute'}]
json.dump(s, open(sys.argv[2], 'w'))
PY
python3 - "${STATE_PLANT}" <<'PY'
import json, sys
asg = json.load(open(sys.argv[1]))['resources']['DriftAsg']
assert 'observedProperties' not in asg and asg['properties']['MetricsCollection'] == [{'Granularity': '1Minute'}], asg
PY
STATE_PLANTED=1
aws s3 cp "${STATE_PLANT}" "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}" >/dev/null
metrics_drift() { # $1 = label -> prints the number of MetricsCollection changes on the ASG
  ${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}" --json >"${DRIFT_JSON}" 2>/dev/null || true
  python3 - "${DRIFT_JSON}" "$1" <<'PY'
import json, sys
try:
    report = json.load(open(sys.argv[1]))
except Exception as e:
    sys.exit(f"[verify] FAIL: {sys.argv[2]}: cdkd drift --json produced no parseable report ({e})")
if not isinstance(report, list) or not report:
    sys.exit(f"[verify] FAIL: {sys.argv[2]}: cdkd drift --json reported no stacks")
compared = [r for st in report for bucket in ('clean', 'drifted') for r in st.get(bucket, [])
            if r.get('logicalId') == 'DriftAsg']
if len(compared) != 1:
    sys.exit(f"[verify] FAIL: {sys.argv[2]}: the ASG was not compared: {json.dumps(report)}")
changes = [c for st in report for r in st.get('drifted', []) if r.get('logicalId') == 'DriftAsg'
           for c in r.get('changes', []) if c.get('path', '').startswith('MetricsCollection')]
print(len(changes))
PY
}
N=$(metrics_drift "step 6c (legacy ALL baseline)")
if [ "${N}" != "0" ]; then
  echo "[verify] FAIL: step 6c: cdkd drift reported MetricsCollection drift for ALL against the per-metric readback (#4021)"
  exit 1
fi
echo "[verify] step 6c ok: legacy ALL baseline compares clean against the per-metric readback"

aws autoscaling disable-metrics-collection --auto-scaling-group-name "${ASG_NAME}" \
  --metrics GroupMinSize --region "${REGION}"
wait_asg_metrics "" "GroupMinSize" "step 6c (out-of-band disable)"
N=$(metrics_drift "step 6c (legacy ALL baseline, GroupMinSize disabled)")
if [ "${N}" = "0" ]; then
  echo "[verify] FAIL: step 6c: cdkd drift did not report GroupMinSize disabled out of band under an ALL baseline"
  exit 1
fi
echo "[verify] step 6c ok: an out-of-band disable under ALL is reported as drift"

revert_identity_snapshot "${REVERT_DIR}/revert-ids-2-before" "${STACK}" DriftAsg || exit 1
REVERT_RC=0
${CLI} drift "${STACK}" --revert -y --state-bucket "${STATE_BUCKET}" >"${REVERT_DIR}/revert-2.log" 2>&1 || REVERT_RC=$?
cat "${REVERT_DIR}/revert-2.log"
revert_identity_verify "${REVERT_DIR}/revert-ids-2-before" "${REVERT_DIR}/revert-ids-2-after" 1 "${REVERT_DIR}/revert-2.log" || exit 1
if [ "${REVERT_RC}" -ne 0 ]; then
  echo "[verify] FAIL: step 6c: cdkd drift --revert of the legacy ALL record failed:"
  tail -30 "${REVERT_DIR}/revert-2.log"
  exit 1
fi
rm -f "${DRIFT_JSON}.err"
wait_asg_metrics "${KNOWN_METRICS}" "" "step 6c (drift --revert re-enabled every known metric, #4021)"
echo "[verify] step 6c ok: drift --revert of the legacy ALL record restored every known metric"
aws s3 cp "${STATE_ORIG}" "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}" >/dev/null
STATE_PLANTED=0
rm -f "${STATE_ORIG}" "${STATE_PLANT}" "${DRIFT_JSON}"

echo "[verify] step 7: cdkd destroy --force"
${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force

trap - EXIT INT TERM
echo "[verify] PASS"
