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
STACK="CdkdAlbListenerRuleUpdateExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
# shellcheck source=../s3-versions.sh
. ../s3-versions.sh
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
LB_ARN=""
VPC_ID=""
CLEANED_UP=0
OIDC_CERT_PREFIX="cdkd-integ-alb-lr-oidc-"
OIDC_CERT=""
OIDC_TMP=""
HEADER_SECRET="cdkd-integ-alb-listener-rule-update-$$-${RANDOM}"
HEADER_SECRET_ARN=""
SECRET_LONG='cdkd-integ-dummy-origin-9730'
SECRET_SHORT='x7q'
cleanup() {
  [ "${CLEANED_UP}" = 1 ] && return 0
  CLEANED_UP=1
  (
    set +eu
    if [ -f "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
      env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" state destroy "${STACK}" \
        --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes
      s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" noncurrent
    fi
    :
  )
  delete_header_secret
  delete_oidc_certificate
}
delete_header_secret() {
  (
    set +eu
    [ -n "${HEADER_SECRET_ARN}" ] || exit 0
    aws secretsmanager delete-secret --region "${REGION}" --secret-id "${HEADER_SECRET_ARN}" \
      --force-delete-without-recovery >/dev/null
  )
}
# The certificate stays in use for a while after its listener is deleted.
delete_oidc_certificate() {
  (
    set +eu
    [ -n "${OIDC_TMP}" ] && rm -rf "${OIDC_TMP}"
    [ -n "${OIDC_CERT}" ] || exit 0
    for _ in $(seq 1 30); do
      aws iam delete-server-certificate --server-certificate-name "${OIDC_CERT}" >/dev/null 2>&1 && exit 0
      gone_probe aws iam get-server-certificate --server-certificate-name "${OIDC_CERT}" && exit 0
      sleep 10
    done
    echo "WARN: could not delete the server certificate ${OIDC_CERT}; delete it by hand" >&2
  )
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -n "${STATE_BUCKET:-}" ] || { echo "FAIL: STATE_BUCKET is required" >&2; exit 1; }
[ -f "${LOCAL_DIST}" ] || { echo "FAIL: run vp run build first" >&2; exit 1; }
if [ ! -d node_modules ]; then pnpm install --ignore-workspace --prefer-offline; fi
state_json() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" --only-show-errors
}
# Never upload an empty or truncated state: the destroy needs every record, or the ALB, VPC and
# certificate are left behind.
rewrite_state() { # usage: rewrite_state <jq args and filter...>
  local before after
  before=$(state_json) || { echo "FAIL: could not read the state to rewrite it" >&2; return 1; }
  after=$(printf '%s' "${before}" | jq "$@") || { echo "FAIL: the state rewrite's jq failed" >&2; return 1; }
  [ -n "${after}" ] || { echo "FAIL: the rewritten state is empty -- not uploading it" >&2; return 1; }
  local keys_before keys_after
  keys_before=$(printf '%s' "${before}" | jq -c '.resources | keys') || return 1
  keys_after=$(printf '%s' "${after}" | jq -c 'if type == "object" and (.resources | type == "object") then .resources | keys else error("no resources") end') \
    || { echo "FAIL: the rewritten state is not a state -- not uploading it" >&2; return 1; }
  [ "${keys_after}" != "[]" ] && [ "${keys_after}" = "${keys_before}" ] \
    || { echo "FAIL: the rewritten state lost resource records -- not uploading it" >&2; return 1; }
  printf '%s\n' "${after}" | aws s3 cp - "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}" --only-show-errors
}
deploy_phase() { # CDKD_TEST_UPDATE
  CDKD_TEST_UPDATE="$1" node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
}
rule_arn() { # RuleA|RuleB|RuleC
  local arns
  arns=$(state_json | jq -r --arg p "${STACK}/$1/Resource" \
    '[.resources[] | select(.constructPath == $p) | .physicalId]') || return 1
  [ "$(jq 'length' <<<"${arns}")" = 1 ] || { echo "FAIL: expected one $1 record, got ${arns}" >&2; exit 1; }
  jq -r '.[0]' <<<"${arns}"
}
live_rule() { # rule ARN
  aws elbv2 describe-rules --region "${REGION}" --rule-arns "$1" --output json |
    jq -r '.Rules[0] | "\(.Priority) \(.Actions[0].FixedResponseConfig.MessageBody) \(
      [.Conditions[] | (.PathPatternConfig.Values // .HostHeaderConfig.Values // .HttpHeaderConfig.Values // [])[], (.HttpHeaderConfig.HttpHeaderName // empty)] | sort | join(","))"'
}
expect_rule() { # rule ARN, expected live_rule line, label
  local got
  got=$(live_rule "$1") || { echo "FAIL: describe-rules failed for $3" >&2; exit 1; }
  [ "${got}" = "$2" ] || { echo "FAIL: $3: live rule is '${got}', expected '$2'" >&2; exit 1; }
  echo "    OK: $3 is '${got}'"
}
drifted_ids() {
  local report
  report=$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json) || true
  jq -r --arg stack "${STACK}" '
    [.[] | select(.stack == $stack)] as $r |
    if ($r | length) != 1 then error("no single report for the stack") else
    ([$r[0].drifted[].logicalId] | sort | join(",")) + "|" + ($r[0].notCompared | length | tostring) end
  ' <<<"${report}" || { echo "FAIL: unreadable drift report: ${report}" >&2; exit 1; }
}

cleanup
CLEANED_UP=0

# Only runs started over 2 hours ago (names carry the start time), never a live peer run's.
sweep_stale_certificates() {
  (
    set +eu
    local cutoff=$(( $(date +%s) - 7200 )) name started
    for name in $(aws iam list-server-certificates \
      --query "ServerCertificateMetadataList[?starts_with(ServerCertificateName, '${OIDC_CERT_PREFIX}')].ServerCertificateName" \
      --output text); do
      started="${name#"${OIDC_CERT_PREFIX}"}"; started="${started%%-*}"
      case "${started}" in ''|*[!0-9]*) continue ;; esac
      [ "${started}" -lt "${cutoff}" ] || continue
      aws iam delete-server-certificate --server-certificate-name "${name}" >/dev/null 2>&1 \
        || echo "WARN: could not delete the earlier run's certificate ${name}" >&2
    done
  )
}
sweep_stale_certificates
OIDC_TMP=$(mktemp -d)
openssl req -x509 -newkey rsa:2048 -nodes -keyout "${OIDC_TMP}/key.pem" -out "${OIDC_TMP}/cert.pem" \
  -days 2 -subj /CN=cdkd-integ-oidc.example.com 2>/dev/null
OIDC_CERT="${OIDC_CERT_PREFIX}$(date +%s)-$$-${RANDOM}"
CDKD_TEST_OIDC_CERT_ARN=$(aws iam upload-server-certificate --server-certificate-name "${OIDC_CERT}" \
  --certificate-body "file://${OIDC_TMP}/cert.pem" --private-key "file://${OIDC_TMP}/key.pem" \
  --query ServerCertificateMetadata.Arn --output text)
case "${CDKD_TEST_OIDC_CERT_ARN}" in arn:aws*:iam::*:server-certificate/?*) ;; *) echo "FAIL: no server certificate ARN: '${CDKD_TEST_OIDC_CERT_ARN}'" >&2; exit 1 ;; esac
export CDKD_TEST_OIDC_CERT_ARN
# ELBv2 answers CertificateNotFound for a few seconds after an upload.
sleep 30

HEADER_SECRET_ARN=$(aws secretsmanager create-secret --region "${REGION}" --name "${HEADER_SECRET}" \
  --tags Key=cdkd-integ,Value=alb-listener-rule-update \
  --secret-string "$(jq -nc --arg l "${SECRET_LONG}" --arg s "${SECRET_SHORT}" '{long: $l, short: $s}')" --query ARN --output text)
case "${HEADER_SECRET_ARN}" in arn:aws*:secretsmanager:*:secret:?*) ;; *) echo "FAIL: no header secret ARN: '${HEADER_SECRET_ARN}'" >&2; exit 1 ;; esac
export CDKD_TEST_HEADER_SECRET="${HEADER_SECRET}"

echo "==> Deploy the ALB with two listener rules"
deploy_phase false
LB_ARN=$(state_json | jq -r '.outputs.LoadBalancerArn')
case "${LB_ARN}" in arn:aws*:elasticloadbalancing:*:loadbalancer/app/?*) ;; *) echo "FAIL: no load balancer ARN" >&2; exit 1 ;; esac
VPC_ID=$(state_json | jq -r '.outputs.VpcId')
case "${VPC_ID}" in vpc-?*) ;; *) echo "FAIL: no VPC id" >&2; exit 1 ;; esac
RULE_A=$(rule_arn RuleA) || exit 1
RULE_B=$(rule_arn RuleB) || exit 1
expect_rule "${RULE_A}" "10 rule-a-v1 /a*,X-Fixture,yes" "RuleA after the create"
expect_rule "${RULE_B}" "20 rule-b /b*,b.example.com" "RuleB after the create"
RULE_C=$(rule_arn RuleC) || exit 1
expect_rule "${RULE_C}" "30 rule-c /c*" "RuleC after the create"

echo "==> Swap RuleA's and RuleB's priorities: the update fails, rolls back, and the conditions settle (#8827)"
SWAP_LOG="${OIDC_TMP}/swap.log"
SWAP_A_ID=$(state_json | jq -r --arg p "${STACK}/RuleA/Resource" '.resources | to_entries[] | select(.value.constructPath == $p) | .key') || exit 1
SWAP_B_ID=$(state_json | jq -r --arg p "${STACK}/RuleB/Resource" '.resources | to_entries[] | select(.value.constructPath == $p) | .key') || exit 1
[ -n "${SWAP_A_ID}" ] && [ -n "${SWAP_B_ID}" ] || { echo "FAIL: no RuleA / RuleB record in state" >&2; exit 1; }
if CDKD_TEST_UPDATE=swap node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${SWAP_LOG}" 2>&1; then
  echo "FAIL: the priority swap deployed; the arm needs a refused update" >&2; exit 1
fi
grep -q 'One or more priorities not found' "${SWAP_LOG}" \
  || { echo "FAIL: the swap failed for another reason:" >&2; tail -20 "${SWAP_LOG}" >&2; exit 1; }
for id in "${SWAP_A_ID}" "${SWAP_B_ID}"; do
  grep -q "Rollback: reverting what the failed UPDATE of ${id} .*left unsettled (.*Conditions" "${SWAP_LOG}" \
    || { echo "FAIL: the rollback did not re-send ${id}'s Conditions (wording changed?):" >&2; tail -20 "${SWAP_LOG}" >&2; exit 1; }
  grep -q "Rollback: ${id} reverted successfully" "${SWAP_LOG}" \
    || { echo "FAIL: the rollback did not revert ${id}:" >&2; tail -20 "${SWAP_LOG}" >&2; exit 1; }
done
if grep -q 'does not yet show the requested Conditions' "${SWAP_LOG}"; then
  echo "FAIL: the rollback left Conditions unsettled:" >&2; grep 'does not yet show' "${SWAP_LOG}" >&2; exit 1
fi
# Guards the grep above: a reworded warning would otherwise pass silently.
KEPT=$(grep 'keeps it unsettled' "${SWAP_LOG}" || true)
if [ -n "${KEPT}" ] && grep -qv 'does not yet show the requested' <<<"${KEPT}"; then
  echo "FAIL: an unsettled warning in an unexpected wording:" >&2; printf '%s\n' "${KEPT}" >&2; exit 1
fi
expect_rule "${RULE_A}" "10 rule-a-v1 /a*,X-Fixture,yes" "RuleA after the failed swap"
expect_rule "${RULE_B}" "20 rule-b /b*,b.example.com" "RuleB after the failed swap"
UNSETTLED=$(state_json | jq -c '[.resources | to_entries[] | select((.value.unsettledProperties // []) | length > 0) | .key]') || exit 1
[ "${UNSETTLED}" = "[]" ] || { echo "FAIL: records left unsettled after the rollback: ${UNSETTLED}" >&2; exit 1; }
# Require drift exit 0: drifted_ids alone also reads an unsupported or uncompared rule as clean.
SWAP_DRIFT_RC=0
SWAP_DRIFT=$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json) || SWAP_DRIFT_RC=$?
[ "${SWAP_DRIFT_RC}" = 0 ] || { echo "FAIL: drift exited ${SWAP_DRIFT_RC} after the failed swap: ${SWAP_DRIFT}" >&2; exit 1; }
jq -e --arg stack "${STACK}" --arg a "${SWAP_A_ID}" --arg b "${SWAP_B_ID}" '
  [.[] | select(.stack == $stack)] | length == 1 and (.[0] |
    (.drifted | length) == 0 and (.notCompared | length) == 0 and (.notSupported | length) == 0 and
    ([.clean[].logicalId] | index($a) != null and index($b) != null))
' <<<"${SWAP_DRIFT}" >/dev/null || { echo "FAIL: drift did not compare both rules clean: ${SWAP_DRIFT}" >&2; exit 1; }
echo "    OK: the rollback re-sent and settled both rules, and drift compares them clean"

echo "==> Change RuleA's action and RuleB's priority, conditions unchanged (#6663)"
deploy_phase true
[ "$(rule_arn RuleA)" = "${RULE_A}" ] || { echo "FAIL: RuleA was replaced" >&2; exit 1; }
[ "$(rule_arn RuleB)" = "${RULE_B}" ] || { echo "FAIL: RuleB was replaced" >&2; exit 1; }
expect_rule "${RULE_A}" "10 rule-a-v2 /a*,X-Fixture,yes" "RuleA after the update"
expect_rule "${RULE_B}" "25 rule-b /b*,b.example.com" "RuleB after the update"
[ "$(rule_arn RuleC)" = "${RULE_C}" ] || { echo "FAIL: RuleC was replaced" >&2; exit 1; }
expect_rule "${RULE_C}" "32 rule-c /c2*,X-Rule-C,yes" "RuleC after the update"
[ "$(drifted_ids)" = "|0" ] || { echo "FAIL: drift not clean after the update: $(drifted_ids)" >&2; exit 1; }
echo "    OK: drift is clean after the update"

echo "==> Change RuleA out of band, then drift --revert"
aws elbv2 set-rule-priorities --region "${REGION}" \
  --rule-priorities "RuleArn=${RULE_A},Priority=55" >/dev/null
aws elbv2 modify-rule --region "${REGION}" --rule-arn "${RULE_A}" \
  --actions '[{"Type":"fixed-response","FixedResponseConfig":{"StatusCode":"201","ContentType":"text/plain","MessageBody":"oob"}}]' >/dev/null
RULE_A_ID=$(state_json | jq -r --arg p "${STACK}/RuleA/Resource" '.resources | to_entries[] | select(.value.constructPath == $p) | .key')
[ "$(drifted_ids)" = "${RULE_A_ID}|0" ] || { echo "FAIL: drift did not report exactly RuleA: $(drifted_ids)" >&2; exit 1; }
echo "    OK: drift reports RuleA"
node "${LOCAL_DIST}" drift "${STACK}" --revert --yes --state-bucket "${STATE_BUCKET}" --region "${REGION}"
expect_rule "${RULE_A}" "10 rule-a-v2 /a*,X-Fixture,yes" "RuleA after drift --revert"
[ "$(drifted_ids)" = "|0" ] || { echo "FAIL: drift not clean after --revert: $(drifted_ids)" >&2; exit 1; }
echo "    OK: drift is clean after --revert"

echo "==> Change RuleC's priority out of band, then drift --revert (#7271)"
RULE_C_ID=$(state_json | jq -r --arg p "${STACK}/RuleC/Resource" '.resources | to_entries[] | select(.value.constructPath == $p) | .key') || exit 1
[ -n "${RULE_C_ID}" ] || { echo "FAIL: no RuleC record in state" >&2; exit 1; }
aws elbv2 set-rule-priorities --region "${REGION}" \
  --rule-priorities "RuleArn=${RULE_C},Priority=35" >/dev/null
[ "$(drifted_ids)" = "${RULE_C_ID}|0" ] || { echo "FAIL: drift did not report exactly RuleC: $(drifted_ids)" >&2; exit 1; }
echo "    OK: drift reports RuleC"
node "${LOCAL_DIST}" drift "${STACK}" --revert --yes --state-bucket "${STATE_BUCKET}" --region "${REGION}"
expect_rule "${RULE_C}" "32 rule-c /c2*,X-Rule-C,yes" "RuleC after drift --revert"

echo "==> RuleC's two conditions in another order than the recorded baseline: drift is clean (#7271)"
# AWS may keep its own condition order, so if re-sending reversed doesn't differ, reverse the
# recorded baseline instead.
recorded_fields() {
  state_json | jq -r --arg id "${RULE_C_ID}" '[.resources[$id].observedProperties.Conditions[]?.Field] | join(",")'
}
live_fields() {
  aws cloudcontrol get-resource --region "${REGION}" \
    --type-name AWS::ElasticLoadBalancingV2::ListenerRule --identifier "${RULE_C}" \
    --query 'ResourceDescription.Properties' --output text | jq -r '[.Conditions[].Field] | join(",")'
}
RECORDED_FIELDS=$(recorded_fields) || exit 1
LIVE_FIELDS=$(live_fields) || exit 1
echo "    recorded condition order: ${RECORDED_FIELDS}; Cloud Control order: ${LIVE_FIELDS}"
case "${RECORDED_FIELDS}" in *,*) ;; *) echo "FAIL: RuleC's baseline does not hold two conditions: '${RECORDED_FIELDS}'" >&2; exit 1 ;; esac
[ -n "${LIVE_FIELDS}" ] || { echo "FAIL: unreadable live condition order" >&2; exit 1; }
if [ "${RECORDED_FIELDS}" = "${LIVE_FIELDS}" ]; then
  # Send only the *Config form: ModifyRule refuses the legacy `Values` beside it.
  REVERSED=$(aws elbv2 describe-rules --region "${REGION}" --rule-arns "${RULE_C}" --output json |
    jq -c '.Rules[0].Conditions | map({Field} + (with_entries(select(.key | endswith("Config"))))) | reverse') || exit 1
  aws elbv2 modify-rule --region "${REGION}" --rule-arn "${RULE_C}" --conditions "${REVERSED}" >/dev/null
  LIVE_FIELDS=$(live_fields) || exit 1
  echo "    after re-sending the conditions reversed, Cloud Control order: ${LIVE_FIELDS}"
fi
if [ "${RECORDED_FIELDS}" = "${LIVE_FIELDS}" ]; then
  rewrite_state --arg id "${RULE_C_ID}" '.resources[$id].observedProperties.Conditions |= reverse' || exit 1
  RECORDED_FIELDS=$(recorded_fields) || exit 1
  echo "    reversed the recorded baseline: ${RECORDED_FIELDS}"
fi
[ "${RECORDED_FIELDS}" != "${LIVE_FIELDS}" ] || {
  echo "FAIL: premise (#7271): the recorded and live condition orders are still equal, so this arm proves nothing" >&2
  exit 1
}
[ "$(tr ',' '\n' <<<"${RECORDED_FIELDS}" | sort | paste -sd, -)" = "$(tr ',' '\n' <<<"${LIVE_FIELDS}" | sort | paste -sd, -)" ] || {
  echo "FAIL: premise (#7271): recorded and live hold different conditions, not a reorder" >&2
  exit 1
}
expect_rule "${RULE_C}" "32 rule-c /c2*,X-Rule-C,yes" "RuleC with its conditions reordered"
[ "$(drifted_ids)" = "|0" ] || { echo "FAIL: drift reports the reordered conditions (#7271): $(drifted_ids)" >&2; exit 1; }
echo "    OK: drift is clean with the conditions in another order"
REVERT_LOG=$(node "${LOCAL_DIST}" drift "${STACK}" --revert --yes --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1) || {
  echo "FAIL: drift --revert failed on the reordered conditions (#7271): ${REVERT_LOG}" >&2
  exit 1
}
grep -q 'No drift detected — nothing to revert.' <<<"${REVERT_LOG}" || {
  echo "FAIL: drift --revert found something to revert on the reordered conditions (#7271): ${REVERT_LOG}" >&2
  exit 1
}
echo "    OK: drift --revert has nothing to do"

echo "==> A rule with a secret header keeps a comparable baseline once it is recorded again (#9730)"
secret_rule_ids() {
  state_json | jq -c --arg s "${STACK}" '[.resources | to_entries[]
    | select(.value.constructPath == "\($s)/RuleD/Resource" or .value.constructPath == "\($s)/RuleE/Resource") | .key] | sort'
}
SECRET_RULES=$(secret_rule_ids) || exit 1
[ "$(jq 'length' <<<"${SECRET_RULES}")" = 2 ] || { echo "FAIL: expected the RuleD and RuleE records, got ${SECRET_RULES}" >&2; exit 1; }
expect_secret_rules_compared() { # usage: expect_secret_rules_compared <label>
  local state rc=0
  state=$(state_json) || exit 1
  jq -e --argjson ids "${SECRET_RULES}" '[.resources[$ids[]]] | all(
    (.observedProperties.Conditions | length == 2 and (tostring | (contains("***") | not) and contains("{{resolve:secretsmanager:")))
    and (has("observedMaskedLeaves") | not))' <<<"${state}" >/dev/null || {
    echo "FAIL: $1: a secret rule's baseline is masked:" >&2
    jq -c --argjson ids "${SECRET_RULES}" '.resources[$ids[]].observedProperties.Conditions' <<<"${state}" >&2
    exit 1
  }
  if grep -qF -e "${SECRET_LONG}" -e "\"${SECRET_SHORT}\"" <<<"${state}"; then
    echo "FAIL: $1: the state holds a header secret" >&2; exit 1
  fi
  node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" >/dev/null || rc=$?
  [ "${rc}" = 0 ] || { echo "FAIL: $1: drift exited ${rc}: $(drifted_ids)" >&2; exit 1; }
  echo "    OK: $1"
}
expect_secret_rules_compared "the baseline of the create"
export CDKD_TEST_SECRET_RULE_PRIORITY=45
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" --no-capture-observed-state \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
state_json | jq -e --argjson ids "${SECRET_RULES}" '[.resources[$ids[]]] | all(has("observedProperties") | not)' >/dev/null \
  || { echo "FAIL: premise (#9730): a secret rule still has a baseline" >&2; exit 1; }
# Cloud Control returns a rule's conditions in an order of its own, which the ELB API does not
# share. Declare the other one, in the template and in the record: nothing is left to update.
CDKD_TEST_SECRET_HEADER_FIRST=""
for rule in RuleD:long RuleE:short; do
  SECRET_RULE_ARN=$(rule_arn "${rule%:*}") || exit 1
  FIRST_FIELD=$(aws cloudcontrol get-resource --region "${REGION}" \
    --type-name AWS::ElasticLoadBalancingV2::ListenerRule --identifier "${SECRET_RULE_ARN}" \
    --query 'ResourceDescription.Properties' --output text | jq -r '.Conditions[0].Field') || exit 1
  case "${FIRST_FIELD}" in
    path-pattern) CDKD_TEST_SECRET_HEADER_FIRST="${CDKD_TEST_SECRET_HEADER_FIRST},${rule#*:}" ;;
    http-header) ;;
    *) echo "FAIL: ${rule%:*}'s first condition reads '${FIRST_FIELD}'" >&2; exit 1 ;;
  esac
  rewrite_state --arg arn "${SECRET_RULE_ARN}" --arg last "${FIRST_FIELD}" '
    (.resources[] | select(.physicalId == $arn) | .properties.Conditions) |= sort_by(.Field == $last)' || exit 1
done
export CDKD_TEST_SECRET_HEADER_FIRST
# Without the secret, this read may not store text the template lacks; the next deploy settles it.
deploy_phase true
state_json | jq -e --argjson ids "${SECRET_RULES}" '[.resources[$ids[]].observedProperties.Conditions]
  | all(tostring | contains("***") and contains("{{resolve:secretsmanager:"))' >/dev/null \
  || { echo "FAIL: premise (#9730): the read with no secret in hand left no mask beside the reference" >&2; exit 1; }
deploy_phase true
expect_secret_rules_compared "a baseline read with no secret in hand, after the next deploy"
state_json | jq -e --argjson ids "${SECRET_RULES}" '[.resources[$ids[]]]
  | all([.properties.Conditions[].Field] == ([.observedProperties.Conditions[].Field] | reverse))' >/dev/null \
  || { echo "FAIL: premise (#9730): AWS returns the conditions in the template's order" >&2; exit 1; }
# The two shapes earlier versions recorded.
rewrite_state --argjson ids "${SECRET_RULES}" 'reduce $ids[] as $id (.; .resources[$id].observedProperties.Conditions
  |= map(if .Field == "http-header" then .HttpHeaderConfig.Values = ["***"] else .Values = ["***"] end))' || exit 1
deploy_phase true
expect_secret_rules_compared "a baseline with a masked public text"
rewrite_state --argjson ids "${SECRET_RULES}" 'reduce $ids[] as $id (.; .resources[$id].observedProperties.Conditions
  |= map(if .Field == "http-header" then .HttpHeaderConfig.Values = ["***"] else "***" end))' || exit 1
deploy_phase true
expect_secret_rules_compared "a baseline with an element masked whole"
RULE_E=$(rule_arn RuleE) || exit 1
RULE_E_ID=$(state_json | jq -r --arg arn "${RULE_E}" '.resources | to_entries[] | select(.value.physicalId == $arn) | .key') || exit 1
aws elbv2 modify-rule --region "${REGION}" --rule-arn "${RULE_E}" --conditions \
  "$(jq -nc --arg s "${SECRET_SHORT}" '[{Field: "path-pattern", PathPatternConfig: {Values: ["/edited*"]}},
    {Field: "http-header", HttpHeaderConfig: {HttpHeaderName: "X-Origin-Verify", Values: [$s]}}]')" >/dev/null
[ "$(drifted_ids)" = "${RULE_E_ID}|0" ] || { echo "FAIL: drift did not report exactly RuleE's edited path: $(drifted_ids)" >&2; exit 1; }
node "${LOCAL_DIST}" drift "${STACK}" --revert --yes --state-bucket "${STATE_BUCKET}" --region "${REGION}"
expect_rule "${RULE_E}" "46 short /short*,X-Origin-Verify,${SECRET_SHORT}" "RuleE after drift --revert"
expect_secret_rules_compared "the baseline after drift --revert"

echo "==> OIDC listener: port changed out of band, then drift --revert (#8427)"
OIDC_SECRET='cdkd-integ-oidc-dummy-8427'
OIDC_ARN=$(state_json | jq -r '.outputs.OidcListenerArn') || exit 1
case "${OIDC_ARN}" in arn:aws*:elasticloadbalancing:*:listener/app/?*) ;; *) echo "FAIL: no OIDC listener ARN: '${OIDC_ARN}'" >&2; exit 1 ;; esac
OIDC_ID=$(state_json | jq -r --arg arn "${OIDC_ARN}" '.resources | to_entries[] | select(.value.physicalId == $arn) | .key') || exit 1
[ -n "${OIDC_ID}" ] || { echo "FAIL: no OIDC listener record in state" >&2; exit 1; }
OIDC_ROUTE=$(state_json | jq -r --arg id "${OIDC_ID}" '.resources[$id].provisionedBy // "sdk"') || exit 1
[ "${OIDC_ROUTE}" != cc-api ] || { echo "FAIL: premise (#8427): the OIDC listener is Cloud Control routed" >&2; exit 1; }
state_json | jq -e --arg id "${OIDC_ID}" '.resources[$id].observedProperties.DefaultActions | length == 2' >/dev/null \
  || { echo "FAIL: premise (#8427): the OIDC listener has no read-back baseline" >&2; exit 1; }
if state_json | jq -e --arg id "${OIDC_ID}" --arg s "${OIDC_SECRET}" '.resources[$id].observedProperties | tostring | contains($s)' >/dev/null; then
  echo "FAIL: the OIDC listener's read-back baseline holds the client secret" >&2
  exit 1
fi
live_oidc() { # "<port> <client id>" of the OIDC listener
  local out
  out=$(aws elbv2 describe-listeners --region "${REGION}" --listener-arns "${OIDC_ARN}" \
    --query 'Listeners[0].[Port, DefaultActions[?Type==`authenticate-oidc`] | [0].AuthenticateOidcConfig.ClientId]' --output text) || return 1
  printf '%s\n' "${out//$'\t'/ }"
}
[ "$(live_oidc)" = "8443 cdkd-integ" ] || { echo "FAIL: the OIDC listener reads '$(live_oidc)', expected '8443 cdkd-integ'" >&2; exit 1; }
aws elbv2 modify-listener --region "${REGION}" --listener-arn "${OIDC_ARN}" --port 8444 >/dev/null
[ "$(drifted_ids)" = "${OIDC_ID}|0" ] || { echo "FAIL: drift did not report exactly the OIDC listener: $(drifted_ids)" >&2; exit 1; }
REVERT_LOG=$(node "${LOCAL_DIST}" drift "${STACK}" --revert --yes --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1) || {
  echo "FAIL: drift --revert of the OIDC listener's port failed (#8427): ${REVERT_LOG}" >&2
  exit 1
}
grep -qF "fills in the template's write-only fields of DefaultActions" <<<"${REVERT_LOG}" || {
  echo "FAIL: the revert plan did not name the OIDC listener's write-only DefaultActions (#8427): ${REVERT_LOG}" >&2
  exit 1
}
if grep -qF "${OIDC_SECRET}" <<<"${REVERT_LOG}"; then
  echo "FAIL: drift --revert printed the OIDC client secret" >&2
  exit 1
fi
[ "$(live_oidc)" = "8443 cdkd-integ" ] || { echo "FAIL: after drift --revert the OIDC listener reads '$(live_oidc)', expected '8443 cdkd-integ'" >&2; exit 1; }
[ "$(drifted_ids)" = "|0" ] || { echo "FAIL: drift not clean after the OIDC listener's revert: $(drifted_ids)" >&2; exit 1; }
echo "    OK: drift --revert restored the OIDC listener's port, sending the template's secret"

echo "==> OIDC and forward listeners compared against their templates: no phantom drift, no secret printed (#8428, #8430)"
FWD_ARN=$(state_json | jq -r '.outputs.ForwardListenerArn') || exit 1
FWD_ID=$(state_json | jq -r --arg arn "${FWD_ARN}" '.resources | to_entries[] | select(.value.physicalId == $arn) | .key') || exit 1
[ -n "${FWD_ID}" ] || { echo "FAIL: no forward listener record in state" >&2; exit 1; }
rewrite_state --arg id "${OIDC_ID}" --arg fwd "${FWD_ID}" \
  'del(.resources[$id].observedProperties) | del(.resources[$fwd].observedProperties)' || exit 1
state_json | jq -e --arg id "${OIDC_ID}" --arg fwd "${FWD_ID}" \
  '[.resources[$id], .resources[$fwd]] | all(has("observedProperties") | not)' >/dev/null \
  || { echo "FAIL: premise (#8428): a listener still has a read-back baseline" >&2; exit 1; }
state_json | jq -e --arg id "${OIDC_ID}" '.resources[$id].properties.DefaultActions
  | (map(select(.Type == "authenticate-oidc"))[0].AuthenticateOidcConfig
      | (.SessionTimeout | type == "string") and (has("Scope") | not) and (has("SessionCookieName") | not))
    and (map(select(.Type == "fixed-response"))[0].FixedResponseConfig | has("ContentType") | not)' >/dev/null \
  || { echo "FAIL: premise (#8430): the OIDC listener's template declares the members AWS fills" >&2; exit 1; }
state_json | jq -e --arg fwd "${FWD_ID}" '.resources[$fwd].properties.DefaultActions
  | length == 1 and .[0].Type == "forward" and (.[0] | has("ForwardConfig") | not)' >/dev/null \
  || { echo "FAIL: premise (#8430): the forward listener's template is not one bare forward action" >&2; exit 1; }
DRIFT_RC=0
DRIFT_REPORT=$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json) || DRIFT_RC=$?
[ "${DRIFT_RC}" = 0 ] || { echo "FAIL: drift --json exited ${DRIFT_RC} on the template-baseline listeners (#8428, #8430): $(drifted_ids)" >&2; exit 1; }
if grep -qF "${OIDC_SECRET}" <<<"${DRIFT_REPORT}"; then
  echo "FAIL: drift --json printed the OIDC client secret (#8428)" >&2
  exit 1
fi
[ "$(drifted_ids)" = "|0" ] || { echo "FAIL: drift reports a template-baseline listener (#8428, #8430): $(drifted_ids)" >&2; exit 1; }
echo "    OK: the template-baseline OIDC and forward listeners compare clean"
aws elbv2 modify-listener --region "${REGION}" --listener-arn "${OIDC_ARN}" --port 8444 >/dev/null
[ "$(drifted_ids)" = "${OIDC_ID}|0" ] || { echo "FAIL: drift did not report the template-baseline OIDC listener's port: $(drifted_ids)" >&2; exit 1; }
REVERT_LOG=$(node "${LOCAL_DIST}" drift "${STACK}" --revert --yes --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1) || {
  echo "FAIL: drift --revert of the template-baseline OIDC listener failed (#8427): ${REVERT_LOG}" >&2
  exit 1
}
[ "$(live_oidc)" = "8443 cdkd-integ" ] || { echo "FAIL: after the template-baseline revert the OIDC listener reads '$(live_oidc)'" >&2; exit 1; }
echo "    OK: drift --revert restored the template-baseline OIDC listener's port"

echo "==> A deploy that names the OIDC secret no more keeps the stored one (#9822), and is settled (#9823)"
OIDC_RULE_ARN=$(state_json | jq -r '.outputs.OidcRuleArn') || exit 1
OIDC_RULE_ID=$(state_json | jq -r --arg arn "${OIDC_RULE_ARN}" '.resources | to_entries[] | select(.value.physicalId == $arn) | .key') || exit 1
[ -n "${OIDC_RULE_ID}" ] || { echo "FAIL: no OIDC rule record in state" >&2; exit 1; }
[ "$(state_json | jq -r --arg id "${OIDC_RULE_ID}" '.resources[$id].provisionedBy')" = cc-api ] \
  || { echo "FAIL: premise (#9823): the OIDC rule is not Cloud Control routed" >&2; exit 1; }
export CDKD_TEST_OIDC_KEEP=true
deploy_phase true || { echo "FAIL: the deploy without a client secret failed (#9822)" >&2; exit 1; }
[ "$(aws elbv2 describe-listeners --region "${REGION}" --listener-arns "${OIDC_ARN}" \
  --query 'Listeners[0].DefaultActions[?Type==`authenticate-oidc`] | [0].AuthenticateOidcConfig.Scope' --output text)" = "openid email" ] \
  || { echo "FAIL: the OIDC listener's scope did not change (#9822)" >&2; exit 1; }
UNSETTLED=$(state_json | jq -c --arg l "${OIDC_ID}" --arg r "${OIDC_RULE_ID}" '[.resources[$l, $r].unsettledProperties // [] | .[]]') || exit 1
[ "${UNSETTLED}" = "[]" ] || { echo "FAIL: the deploy left OIDC actions unsettled (#9823): ${UNSETTLED}" >&2; exit 1; }
KEEP_DRIFT_RC=0
KEEP_DRIFT=$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json) || KEEP_DRIFT_RC=$?
[ "${KEEP_DRIFT_RC}" = 0 ] || { echo "FAIL: drift nobody made after the secret was kept (#9823): ${KEEP_DRIFT}" >&2; exit 1; }
jq -e --arg stack "${STACK}" --arg l "${OIDC_ID}" --arg r "${OIDC_RULE_ID}" '
  [.[] | select(.stack == $stack)] | length == 1 and ([.[0].clean[].logicalId] | index($l) != null and index($r) != null)
' <<<"${KEEP_DRIFT}" >/dev/null || { echo "FAIL: drift did not compare both OIDC actions clean: ${KEEP_DRIFT}" >&2; exit 1; }
KEEP_LOG=$(deploy_phase true 2>&1) || { echo "FAIL: the unchanged deploy failed: ${KEEP_LOG}" >&2; exit 1; }
grep -qF "No changes detected" <<<"${KEEP_LOG}" || { echo "FAIL: an unchanged deploy sent an update again (#9823): ${KEEP_LOG}" >&2; exit 1; }
echo "    OK: both kept the stored secret; drift is clean, and an unchanged deploy sends nothing"

echo "==> An out-of-band change of the OIDC rule is reported, and --revert keeps the secret"
OIDC_RULE_ACTIONS=$(aws elbv2 describe-rules --region "${REGION}" --rule-arns "${OIDC_RULE_ARN}" \
  --query 'Rules[0].Actions' --output json) || exit 1
aws elbv2 modify-rule --region "${REGION}" --rule-arn "${OIDC_RULE_ARN}" --actions \
  "$(jq -c 'map(if .Type == "authenticate-oidc" then .AuthenticateOidcConfig += {ClientId: "oob", UseExistingClientSecret: true} else . end)' <<<"${OIDC_RULE_ACTIONS}")" >/dev/null
[ "$(drifted_ids)" = "${OIDC_RULE_ID}|0" ] || { echo "FAIL: drift did not report exactly the OIDC rule: $(drifted_ids)" >&2; exit 1; }
node "${LOCAL_DIST}" drift "${STACK}" --revert --yes --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  || { echo "FAIL: drift --revert of the OIDC rule failed (#9823)" >&2; exit 1; }
[ "$(aws elbv2 describe-rules --region "${REGION}" --rule-arns "${OIDC_RULE_ARN}" \
  --query 'Rules[0].Actions[?Type==`authenticate-oidc`] | [0].AuthenticateOidcConfig.ClientId' --output text)" = "cdkd-integ" ] \
  || { echo "FAIL: --revert did not restore the OIDC rule's client id" >&2; exit 1; }
[ "$(drifted_ids)" = "|0" ] || { echo "FAIL: drift not clean after the OIDC rule's revert: $(drifted_ids)" >&2; exit 1; }
echo "    OK: --revert restored the OIDC rule"

echo "==> Cloud Control-routed template-baseline listeners whose lists AWS reads in its own order (#8442)"
WGT_ARN=$(state_json | jq -r '.outputs.WeightedListenerArn') || exit 1
WGT_ID=$(state_json | jq -r --arg arn "${WGT_ARN}" '.resources | to_entries[] | select(.value.physicalId == $arn) | .key') || exit 1
[ -n "${WGT_ID}" ] || { echo "FAIL: no weighted listener record in state" >&2; exit 1; }
cc_read() {
  aws cloudcontrol get-resource --region "${REGION}" --type-name AWS::ElasticLoadBalancingV2::Listener \
    --identifier "$1" --query 'ResourceDescription.Properties' --output text
}
LIVE_TYPES=$(cc_read "${OIDC_ARN}" | jq -c '[.DefaultActions[].Type]') || exit 1
LIVE_TGS=$(cc_read "${WGT_ARN}" | jq -c '[.DefaultActions[0].ForwardConfig.TargetGroups[].TargetGroupArn]') || exit 1
rewrite_state --arg id "${OIDC_ID}" --arg s "${OIDC_SECRET}" --arg wgt "${WGT_ID}" --argjson types "${LIVE_TYPES}" --argjson tgs "${LIVE_TGS}" '
  del(.resources[$id].observedProperties) | del(.resources[$wgt].observedProperties)
  | .resources[$id].provisionedBy = "cc-api" | .resources[$wgt].provisionedBy = "cc-api"
  | (.resources[$id].properties.DefaultActions[] | select(.Type == "authenticate-oidc") | .AuthenticateOidcConfig.ClientSecret) = $s
  | .resources[$id].properties.DefaultActions |= (sort_by(.Type as $t | $types | index($t)) | reverse)
  | .resources[$wgt].properties.DefaultActions[0].ForwardConfig.TargetGroups |=
      (sort_by(.TargetGroupArn as $a | $tgs | index($a)) | reverse)' || exit 1
state_json | jq -e --arg id "${OIDC_ID}" --arg wgt "${WGT_ID}" --argjson types "${LIVE_TYPES}" --argjson tgs "${LIVE_TGS}" '
  [.resources[$id], .resources[$wgt]] | all(.provisionedBy == "cc-api" and (has("observedProperties") | not))
  and ($types | length == 2) and ($tgs | length == 2)
  and ([.[0].properties.DefaultActions[].Type] == ($types | reverse))
  and ([.[1].properties.DefaultActions[0].ForwardConfig.TargetGroups[].TargetGroupArn] == ($tgs | reverse))' >/dev/null \
  || { echo "FAIL: premise (#8442): the listener records are not reversed Cloud Control records without a baseline" >&2; exit 1; }
DRIFT_RC=0
DRIFT_REPORT=$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json) || DRIFT_RC=$?
[ "${DRIFT_RC}" = 0 ] || { echo "FAIL: drift --json exited ${DRIFT_RC} on the reordered Cloud Control listeners (#8442): $(drifted_ids)" >&2; exit 1; }
if grep -qF "${OIDC_SECRET}" <<<"${DRIFT_REPORT}"; then
  echo "FAIL: drift --json printed the OIDC client secret (#8442)" >&2
  exit 1
fi
echo "    OK: the reordered Cloud Control listeners compare clean"
WGT_ACTION=$(aws elbv2 describe-listeners --region "${REGION}" --listener-arns "${WGT_ARN}" \
  --query 'Listeners[0].DefaultActions' --output json) || exit 1
aws elbv2 modify-listener --region "${REGION}" --listener-arn "${WGT_ARN}" --default-actions \
  "$(jq -c '.[0].ForwardConfig.TargetGroups |= map(.Weight = 100 - .Weight)' <<<"${WGT_ACTION}")" >/dev/null
[ "$(drifted_ids)" = "${WGT_ID}|0" ] || { echo "FAIL: drift did not report the weighted listener's moved weights (#8442): $(drifted_ids)" >&2; exit 1; }
aws elbv2 modify-listener --region "${REGION}" --listener-arn "${WGT_ARN}" --default-actions "${WGT_ACTION}" >/dev/null
[ "$(drifted_ids)" = "|0" ] || { echo "FAIL: drift not clean after the weights were put back (#8442): $(drifted_ids)" >&2; exit 1; }
echo "    OK: a moved weight is drift, and putting it back is clean"

echo "==> Destroy and verify resources and state are gone"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --force
assert_gone "load balancer still exists" aws elbv2 describe-load-balancers --region "${REGION}" --load-balancer-arns "${LB_ARN}"
assert_gone "VPC still exists" aws ec2 describe-vpcs --region "${REGION}" --vpc-ids "${VPC_ID}"
assert_gone "state still exists" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
CLEANED_UP=1
delete_header_secret
# A force delete completes asynchronously.
for _ in 1 2 3 4 5 6; do
  gone_probe aws secretsmanager describe-secret --region "${REGION}" --secret-id "${HEADER_SECRET_ARN}" && break
  sleep 5
done
delete_oidc_certificate
assert_gone "header secret still exists" aws secretsmanager describe-secret --region "${REGION}" --secret-id "${HEADER_SECRET_ARN}"
assert_gone "OIDC server certificate still exists" aws iam get-server-certificate --server-certificate-name "${OIDC_CERT}"
trap - EXIT INT TERM
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "stack state teardown"
echo "[verify] PASS: listener rule updates with unchanged conditions applied in place, drift --revert restored an out-of-band change, reordered conditions are no drift (#7271), the OIDC listener's revert sends its secret (#8427), a deploy that names it no more keeps it (#9822, #9823), and its template baseline compares clean (#8428) beside the members AWS fills, as does a forward listener's (#8430), a secret header's baseline stays comparable (#9730), clean destroy (#6663)"
