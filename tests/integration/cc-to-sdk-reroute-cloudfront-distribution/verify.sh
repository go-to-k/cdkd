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
assert_gone_as() { # usage: assert_gone_as "<leak description>" <ErrorCode> aws <service> <read-verb> [args...]
  local desc="$1" code="$2" out
  shift 2
  assert_gone "${desc}" "$@"
  out=$("$@" 2>&1 >/dev/null || true)
  grep -qF "${code}" <<<"${out}" || { echo "FAIL: ${desc}: the gone-probe answered without ${code}: ${out}" >&2; exit 1; }
}
cd "$(dirname "$0")"

STACK="CdkdCcToSdkRerouteCloudFrontDistributionExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
ID_SUBJECT=RerouteDistribution
TYPE="AWS::CloudFront::Distribution"
# Distribution id length varies (`E` + 12 or 13 seen) and AWS documents none.
DIST_ID='E[0-9A-Z]+'

STATE_JSON=""
load_state() {
  STATE_JSON=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)
  [ -n "${STATE_JSON}" ] || { echo "FAIL: state.json unreadable at ${STATE_KEY}" >&2; exit 1; }
}

record() { # usage: record <jq-expression-over-the-resource-object>
  printf '%s' "${STATE_JSON}" | jq -e --arg k "${ID_SUBJECT}" '.resources[$k]' >/dev/null || {
    echo "FAIL: no state resource ${ID_SUBJECT}" >&2
    exit 1
  }
  printf '%s' "${STATE_JSON}" | jq -r --arg k "${ID_SUBJECT}" ".resources[\$k] | $1"
}

output() { # usage: output <OutputKey>
  printf '%s' "${STATE_JSON}" | jq -r --arg k "$1" '.outputs[$k]'
}

get_dist() { # usage: get_dist <distributionId> <--query expression>
  aws cloudfront get-distribution --id "$1" --query "Distribution.$2" --output text
}

live_comment() { # usage: live_comment <distributionId>
  get_dist "$1" DistributionConfig.Comment
}

witness() { # usage: witness <distributionId>
  local id domain
  id=$(get_dist "$1" Id) || return 1
  domain=$(get_dist "$1" DomainName) || return 1
  [ "${id}" = "$1" ] || { echo "FAIL: get-distribution for $1 answered for ${id}" >&2; return 1; }
  grep -qE '^[a-z0-9]+\.cloudfront\.net$' <<<"${domain}" ||
    { echo "FAIL: distribution $1 reports DomainName '${domain}', not the measured form" >&2; return 1; }
  printf '%s %s' "${id}" "${domain}"
}

assert_layer() { # usage: assert_layer <phase-label> <sdk|cc-api>
  local layer
  layer=$(record '.provisionedBy')
  [ "${layer}" = "$2" ] || { echo "FAIL: $1: ${ID_SUBJECT} recorded provisionedBy=${layer}, expected $2" >&2; exit 1; }
}

assert_form() { # usage: assert_form <phase-label>
  local pid
  pid=$(record '.physicalId')
  grep -qE "^${DIST_ID}\$" <<<"${pid}" || { echo "FAIL: $1: ${ID_SUBJECT} recorded '${pid}', not a bare distribution Id" >&2; exit 1; }
}

assert_live_value() { # usage: assert_live_value <phase-label> <a|b>
  local pid got
  pid=$(record '.physicalId')
  got=$(live_comment "${pid}") || { echo "FAIL: $1: cannot read ${ID_SUBJECT}'s Comment through ${pid}" >&2; exit 1; }
  [ "${got}" = "cdkd-reroute-cf phase-$2" ] || {
    echo "FAIL: $1: ${ID_SUBJECT} (${pid}) holds Comment '${got}', expected 'cdkd-reroute-cf phase-$2'" >&2
    exit 1
  }
}

assert_deployed() { # usage: assert_deployed <phase-label>
  local pid st
  pid=$(record '.physicalId')
  st=$(get_dist "${pid}" Status) || { echo "FAIL: $1: cannot read ${ID_SUBJECT}'s status through ${pid}" >&2; exit 1; }
  [ "${st}" = "Deployed" ] || { echo "FAIL: $1: ${ID_SUBJECT} (${pid}) is '${st}' when the deploy returned, not Deployed" >&2; exit 1; }
}

assert_refs() { # usage: assert_refs <phase-label>
  local pid domain
  pid=$(record '.physicalId') || { echo "FAIL: $1: cannot read ${ID_SUBJECT}'s state record" >&2; exit 1; }
  domain=$(get_dist "${pid}" DomainName) || { echo "FAIL: $1: cannot read ${ID_SUBJECT}'s DomainName through ${pid}" >&2; exit 1; }
  [ "$(output DistributionRef)" = "${pid}" ] || { echo "FAIL: $1: Ref of ${ID_SUBJECT} resolved to '$(output DistributionRef)', expected ${pid}" >&2; exit 1; }
  [ "$(output DistributionId)" = "${pid}" ] || { echo "FAIL: $1: GetAtt ${ID_SUBJECT}.Id resolved to '$(output DistributionId)', expected ${pid}" >&2; exit 1; }
  [ "$(output DistributionDomainName)" = "${domain}" ] || {
    echo "FAIL: $1: GetAtt ${ID_SUBJECT}.DomainName resolved to '$(output DistributionDomainName)', expected ${domain}" >&2
    exit 1
  }
}

cleanup() {
  echo "==> Cleanup"
  set +eu
  local destroy_rc=1 destroy_out=""
  if [ -f "${LOCAL_DIST}" ]; then
    destroy_out=$(node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes 2>&1)
    destroy_rc=$?
    if [ "${destroy_rc}" -ne 0 ] && ! grep -q 'No state found' <<<"${destroy_out}"; then
      echo "WARN: cdkd state destroy exited ${destroy_rc}; state was kept, so check the account for leftovers" >&2
    fi
  fi
  if [ -n "${STATE_BUCKET:-}" ] && [ "${destroy_rc}" -eq 0 ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/rollback-journal.json" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
  fi
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first" >&2; exit 1; }
command -v jq >/dev/null || { echo "FAIL: jq required" >&2; exit 1; }
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"; cleanup

node "${LOCAL_DIST}" synth --region "${REGION}" >/dev/null 2>&1
TEMPLATE="cdk.out/${STACK}.template.json"
[ -f "${TEMPLATE}" ] || { echo "FAIL: no synth template at ${TEMPLATE}" >&2; exit 1; }
jq -e --arg k "${ID_SUBJECT}" --arg t "${TYPE}" '.Resources[$k].Type == $t' "${TEMPLATE}" >/dev/null ||
  { echo "FAIL: ${TEMPLATE} declares no ${ID_SUBJECT} of type ${TYPE}" >&2; exit 1; }

echo "==> Phase 1: Deploy (SDK route by default -- the type has no SDK-unwired properties)"
env CDKD_TEST_PHASE=base \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
load_state
assert_layer "phase 1 (fresh deploy)" sdk
assert_form "phase 1 (fresh deploy)"
P0=$(record '.physicalId')
W0=$(witness "${P0}") || { echo "FAIL: phase 1: cannot read ${ID_SUBJECT}'s identity witness through ${P0}" >&2; exit 1; }
assert_live_value "phase 1 (SDK create)" a
assert_refs "phase 1"
echo "    OK: created on the SDK route (${W0})"

echo "==> Phase 2: force the distribution onto Cloud Control (--recreate-via-cc-api)"
env CDKD_TEST_PHASE=seed \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
    --recreate-via-cc-api "${ID_SUBJECT}" --force-stateful-recreation --yes
load_state
assert_layer "phase 2 (after --recreate-via-cc-api)" cc-api
assert_form "phase 2 (after --recreate-via-cc-api)"
P1=$(record '.physicalId')
W1=$(witness "${P1}") || { echo "FAIL: phase 2: cannot read ${ID_SUBJECT}'s identity witness through ${P1}" >&2; exit 1; }
[ "${P1}" != "${P0}" ] && [ "${W1}" != "${W0}" ] || {
  echo "FAIL: the recreate kept ${ID_SUBJECT}'s Id (${P0}); it was not recreated, so the witness cannot prove phase 5" >&2
  exit 1
}
assert_gone_as "${ID_SUBJECT}'s SDK-created distribution ${P0} survived its recreate" NoSuchDistribution \
  aws cloudfront get-distribution --id "${P0}"
assert_deployed "phase 2 (CC create)"
assert_live_value "phase 2 (CC recreate)" b
assert_refs "phase 2"
echo "    OK: pinned to Cloud Control under the bare Id, with a fresh witness (${W1})"

echo "==> Phase 3: the plan ANNOUNCES the return"
# `pinned`, not `flip`: seed already declares flip's value, and cdkd diff shows the routing token
# only on a changed resource.
DIFF_OUT=$(env CDKD_TEST_PHASE=pinned \
  node "${LOCAL_DIST}" diff "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1 || true)
row=$(grep -F "] ${ID_SUBJECT} (AWS::" <<<"${DIFF_OUT}" || true)
[ -n "${row}" ] || { echo "FAIL: cdkd diff shows no change row for ${ID_SUBJECT}" >&2; printf '%s\n' "${DIFF_OUT}" >&2; exit 1; }
grep -qF '[returning to SDK provider]' <<<"${row}" || {
  echo "FAIL: cdkd diff did not announce ${ID_SUBJECT}'s return: ${row}" >&2
  exit 1
}
if grep -q 'via CC API: sticky' <<<"${DIFF_OUT}"; then
  echo "FAIL: cdkd diff still renders the sticky tag for ${ID_SUBJECT}, which is about to leave Cloud Control" >&2
  printf '%s\n' "${DIFF_OUT}" >&2
  exit 1
fi
echo "    OK: plan says 'returning to SDK provider' for ${ID_SUBJECT}"

echo "==> Phase 4: --pin-cc-api DECLINES the flip"
env CDKD_TEST_PHASE=pinned \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
    --pin-cc-api "${ID_SUBJECT}" --yes
load_state
assert_layer "phase 4 (--pin-cc-api)" cc-api
[ "$(record '.physicalId')" = "${P1}" ] || { echo "FAIL: the pinned deploy changed ${ID_SUBJECT}'s id" >&2; exit 1; }
w=$(witness "${P1}") || { echo "FAIL: phase 4: cannot read ${ID_SUBJECT}'s identity witness through ${P1}" >&2; exit 1; }
[ "${w}" = "${W1}" ] || { echo "FAIL: the pinned Cloud Control update replaced ${ID_SUBJECT} (its witness changed)" >&2; exit 1; }
assert_deployed "phase 4 (CC update)"
assert_live_value "phase 4 (CC update)" a
echo "    OK: still on Cloud Control, update applied via CC"

echo "==> Phase 5: THE ARM -- redeploy unpinned; the flip must be churn-free"
env CDKD_TEST_PHASE=flip \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
load_state
assert_layer "phase 5 (flip)" sdk
P2=$(record '.physicalId')
[ "${P2}" = "${P1}" ] || {
  echo "FAIL: PHYSICAL ID CHURN across ${ID_SUBJECT}'s flip: ${P1} -> ${P2}. This type must not carry an 'sdk-coverage' exemption." >&2
  exit 1
}
w2=$(witness "${P2}") || { echo "FAIL: phase 5: cannot read ${ID_SUBJECT}'s identity witness through the flipped id ${P2}" >&2; exit 1; }
[ "${w2}" = "${W1}" ] || { echo "FAIL: ${ID_SUBJECT}'s witness changed across the flip (${W1} -> ${w2}); the SDK provider replaced it" >&2; exit 1; }
assert_live_value "phase 5 (SDK update)" b
assert_refs "phase 5"
# The SDK update returns before `Deployed` without --full-wait, so status is not asserted.
echo "    NOTE: ${ID_SUBJECT} is '$(get_dist "${P2}" Status)' as the default-mode SDK update returned"
echo "    OK: same id and witness, record flipped to sdk, update applied in place"

echo "==> Phase 6: drift on the flipped record"
DRIFT_OUT=""
DRIFT_RC=0
run_drift() {
  set +e
  DRIFT_OUT=$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" --stack-region "${REGION}" --json 2>/dev/null)
  DRIFT_RC=$?
  set -e
}
drift_bucket() {
  jq -r --arg id "${ID_SUBJECT}" '[.. | objects | to_entries[]
    | select((.value | type) == "array") | .key as $bucket
    | .value[]? | objects | select(.logicalId == $id) | $bucket] | join(",")' \
    <<<"${DRIFT_OUT}" 2>/dev/null || true
}
drift_fail() { # usage: drift_fail <message>
  echo "FAIL: $1" >&2
  printf '%s\n' "${DRIFT_OUT}" >&2
  exit 1
}

run_drift
bucket=$(drift_bucket)
[ "${bucket}" = "clean" ] || drift_fail "6a: cdkd drift put ${ID_SUBJECT} in bucket '${bucket}', expected clean"
jq -e '[.[].drifted[]] | length == 0' <<<"${DRIFT_OUT}" >/dev/null ||
  drift_fail "6a: cdkd drift reports a drifted resource"
[ "${DRIFT_RC}" -eq 0 ] || drift_fail "6a: cdkd drift exited ${DRIFT_RC} although ${ID_SUBJECT} is clean"
echo "    OK (6a): cdkd drift reported ${ID_SUBJECT} clean (rc=0)"

OOB_DIR=$(mktemp -d)
aws cloudfront get-distribution-config --id "${P2}" --output json >"${OOB_DIR}/current.json" ||
  { echo "FAIL: 6b: cannot read ${ID_SUBJECT}'s configuration through ${P2}" >&2; exit 1; }
ETAG=$(jq -r '.ETag' "${OOB_DIR}/current.json")
jq '.DistributionConfig | .Comment = "oob"' "${OOB_DIR}/current.json" >"${OOB_DIR}/config.json"
aws cloudfront update-distribution --id "${P2}" --if-match "${ETAG}" \
  --distribution-config "file://${OOB_DIR}/config.json" >/dev/null ||
  { echo "FAIL: 6b: the out-of-band Comment change of ${ID_SUBJECT} failed" >&2; exit 1; }
rm -rf "${OOB_DIR}"
run_drift
bucket=$(drift_bucket)
[ "${bucket}" = "drifted" ] || drift_fail "6b: cdkd drift put ${ID_SUBJECT} in bucket '${bucket}', expected drifted by its out-of-band Comment change"
paths=$(jq -c --arg id "${ID_SUBJECT}" '[.[].drifted[] | select(.logicalId == $id) | .changes[].path]' <<<"${DRIFT_OUT}") ||
  drift_fail "6b: cdkd drift's JSON report is unreadable for ${ID_SUBJECT}"
jq -e 'length > 0 and all(. == "DistributionConfig.Comment")' <<<"${paths}" >/dev/null ||
  drift_fail "6b: ${ID_SUBJECT} drifted by ${paths}, expected only DistributionConfig.Comment"
jq -e '[.[].drifted[]] | length == 1' <<<"${DRIFT_OUT}" >/dev/null ||
  drift_fail "6b: cdkd drift reports a drifted resource other than ${ID_SUBJECT}"
[ "${DRIFT_RC}" -ne 0 ] || drift_fail "6b: cdkd drift exited 0 although it reports ${ID_SUBJECT} drifted"
echo "    OK (6b): ${ID_SUBJECT} drifted by its out-of-band Comment change alone (rc=${DRIFT_RC})"

echo "==> Phase 7: a failed deploy narrows OriginSSLProtocols; its rollback restores the pre-deploy set"
live_tls() { # usage: live_tls <distributionId>  -> sorted JSON array
  aws cloudfront get-distribution-config --id "$1" \
    --query 'DistributionConfig.Origins.Items[0].CustomOriginConfig.OriginSslProtocols.Items' \
    --output json | jq -c 'sort'
}
load_state
PRE_TLS=$(live_tls "${P2}") || { echo "FAIL: phase 7: cannot read ${ID_SUBJECT}'s origin TLS set through ${P2}" >&2; exit 1; }
SNAP_TLS=$(record '.observedProperties.DistributionConfig.Origins[0].CustomOriginConfig.OriginSSLProtocols // [] | sort | tojson')
[ "${SNAP_TLS}" = "${PRE_TLS}" ] || {
  echo "FAIL: phase 7 precondition: the record's observed OriginSSLProtocols ${SNAP_TLS} differ from AWS's ${PRE_TLS}" >&2
  exit 1
}
[ "${PRE_TLS}" != '["TLSv1"]' ] && [ "${PRE_TLS}" != '[]' ] || {
  echo "FAIL: phase 7 precondition: the pre-deploy set ${PRE_TLS} cannot tell a restore from the failed deploy's [TLSv1]" >&2
  exit 1
}
set +e
REPLAY_OUT=$(env CDKD_TEST_PHASE=replay \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1 | tee /dev/stderr)
REPLAY_RC=${PIPESTATUS[0]}
set -e
REPLAY_PLAIN=$(sed $'s/\033\\[[0-9;]*m//g' <<<"${REPLAY_OUT}")
[ "${REPLAY_RC}" -ne 0 ] || { echo "FAIL: phase 7: the deploy with the failing queue exited 0" >&2; exit 1; }
grep -qF "Rollback: ${ID_SUBJECT} restored successfully" <<<"${REPLAY_PLAIN}" || {
  echo "FAIL: phase 7: the rollback did not revert ${ID_SUBJECT}'s update" >&2
  exit 1
}
if grep -qF "so the value the failed deploy applied stays" <<<"${REPLAY_PLAIN}"; then
  echo "FAIL: phase 7: the rollback kept the failed deploy's OriginSSLProtocols instead of restoring the snapshot's" >&2
  exit 1
fi
POST_TLS=$(live_tls "${P2}") || { echo "FAIL: phase 7: cannot read ${ID_SUBJECT}'s origin TLS set after the rollback" >&2; exit 1; }
[ "${POST_TLS}" = "${PRE_TLS}" ] || {
  echo "FAIL: phase 7: after the rollback ${ID_SUBJECT}'s origin holds OriginSslProtocols ${POST_TLS}, expected the pre-deploy ${PRE_TLS}" >&2
  exit 1
}
load_state
assert_layer "phase 7 (rollback replay)" sdk
[ "$(record '.physicalId')" = "${P2}" ] || { echo "FAIL: phase 7: the rollback changed ${ID_SUBJECT}'s id" >&2; exit 1; }
printf '%s' "${STATE_JSON}" | jq -e '.resources | has("FailQueue") | not' >/dev/null ||
  { echo "FAIL: phase 7: state records the queue CreateQueue refused" >&2; exit 1; }
[ "$(record '.unsettledProperties // [] | length')" = "0" ] || {
  echo "FAIL: phase 7: the rollback left ${ID_SUBJECT} unsettled: $(record '.unsettledProperties | tojson')" >&2
  exit 1
}
echo "    OK: the rollback restored ${ID_SUBJECT}'s origin TLS set ${PRE_TLS}"

echo "==> Phase 8: OriginSSLProtocols dropped from the template stays, settles, and is not sent again"
live_config() { # usage: live_config <distributionId>  -> {etag, http, ipv6, tls}
  aws cloudfront get-distribution-config --id "$1" --output json | jq -c '{etag: .ETag,
    http: .DistributionConfig.HttpVersion, ipv6: .DistributionConfig.IsIPV6Enabled,
    tls: .DistributionConfig.Origins.Items[0].CustomOriginConfig.OriginSslProtocols.Items}'
}
deploy_settled() { # usage: deploy_settled <phase> <label>  -> output in DEPLOY_PLAIN
  local out
  out=$(env CDKD_TEST_PHASE="$1" \
    node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1 | tee /dev/stderr)
  DEPLOY_PLAIN=$(sed $'s/\033\\[[0-9;]*m//g' <<<"${out}")
  load_state
  [ "$(record '.unsettledProperties // [] | length')" = "0" ] || {
    echo "FAIL: $2: ${ID_SUBJECT} is left unsettled: $(record '.unsettledProperties | tojson')" >&2
    exit 1
  }
}
deploy_settled tls "phase 8 (declared)"
TLS_BEFORE=$(live_config "${P2}") || { echo "FAIL: phase 8: cannot read ${ID_SUBJECT}'s configuration" >&2; exit 1; }
[ "$(jq -c '.tls' <<<"${TLS_BEFORE}")" = '["TLSv1.2"]' ] || {
  echo "FAIL: phase 8 precondition: the declared OriginSSLProtocols are not live: ${TLS_BEFORE}" >&2
  exit 1
}
deploy_settled untls "phase 8 (removed)"
grep -qF "keeping the live value" <<<"${DEPLOY_PLAIN}" || {
  echo "FAIL: phase 8: the deploy did not say that it keeps the removed OriginSSLProtocols" >&2
  exit 1
}
# Let the read catch up, so that the next comparison sees no late change. The kept configuration may
# also leave the ETag as it was.
for _ in 1 2 3 4 5; do
  [ "$(live_config "${P2}" | jq -r '.etag')" = "$(jq -r '.etag' <<<"${TLS_BEFORE}")" ] || break
  sleep 3
done
TLS_KEPT=$(live_config "${P2}") || { echo "FAIL: phase 8: cannot read ${ID_SUBJECT}'s configuration after the removal" >&2; exit 1; }
[ "$(jq -c 'del(.etag)' <<<"${TLS_KEPT}")" = "$(jq -c 'del(.etag)' <<<"${TLS_BEFORE}")" ] || {
  echo "FAIL: phase 8: the removal changed ${TLS_BEFORE} to ${TLS_KEPT}" >&2
  exit 1
}
run_drift
[ "$(drift_bucket)" = "clean" ] && [ "${DRIFT_RC}" -eq 0 ] ||
  drift_fail "phase 8: cdkd drift is not clean after the removal (rc=${DRIFT_RC})"
deploy_settled untls "phase 8 (same template)"
TLS_AGAIN=$(live_config "${P2}") || { echo "FAIL: phase 8: cannot read ${ID_SUBJECT}'s configuration after the third deploy" >&2; exit 1; }
[ "${TLS_AGAIN}" = "${TLS_KEPT}" ] || {
  echo "FAIL: phase 8: a deploy of an unchanged template updated ${ID_SUBJECT}: ${TLS_KEPT} -> ${TLS_AGAIN}" >&2
  exit 1
}
echo "    OK: ${ID_SUBJECT} kept ${TLS_KEPT}, settled, and an unchanged deploy sent nothing"

SEEDED=$(jq --arg id "${ID_SUBJECT}" '.resources[$id].unsettledProperties = ["DistributionConfig"]' <<<"${STATE_JSON}")
aws s3 cp - "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}" --content-type application/json <<<"${SEEDED}" >/dev/null
load_state
[ "$(record '.unsettledProperties | tojson')" = '["DistributionConfig"]' ] || {
  echo "FAIL: phase 8: the seeded record does not name DistributionConfig unsettled" >&2
  exit 1
}
deploy_settled untls "phase 8 (re-send)"
grep -qE "${ID_SUBJECT}.*updated" <<<"${DEPLOY_PLAIN}" || {
  echo "FAIL: phase 8 precondition: the deploy did not send the unsettled ${ID_SUBJECT} again" >&2
  exit 1
}
if grep -qE "IPV6Enabled|HttpVersion|Staging" <<<"${DEPLOY_PLAIN}"; then
  echo "FAIL: phase 8: the re-send treats a setting only CloudFront filled in as removed" >&2
  exit 1
fi
TLS_RESENT=$(live_config "${P2}") || { echo "FAIL: phase 8: cannot read ${ID_SUBJECT}'s configuration after the re-send" >&2; exit 1; }
[ "$(jq -c 'del(.etag)' <<<"${TLS_RESENT}")" = "$(jq -c 'del(.etag)' <<<"${TLS_BEFORE}")" ] || {
  echo "FAIL: phase 8: the re-send changed ${TLS_BEFORE} to ${TLS_RESENT}" >&2
  exit 1
}
echo "    OK: a re-send of an unsettled ${ID_SUBJECT} reset nothing CloudFront filled in"

echo "==> Phase 9: Destroy on the flipped record + gone-probe"
DESTROY_OUT=$(node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1 | tee /dev/stderr)
DESTROY_PLAIN=$(sed $'s/\033\\[[0-9;]*m//g' <<<"${DESTROY_OUT}")
grep -qF "${ID_SUBJECT} (${TYPE})" <<<"${DESTROY_PLAIN}" || {
  echo "FAIL: the destroy printed no line for ${ID_SUBJECT} (${TYPE})" >&2
  exit 1
}
assert_gone_as "distribution ${P2} survived its delete under the flipped id" NoSuchDistribution \
  aws cloudfront get-distribution --id "${P2}"
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: destroyed clean"

echo "[verify] PASS -- cc-to-sdk-reroute-cloudfront-distribution (the distribution flipped in place under the Id both layers record)"
