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
. ../revert-identity.sh
# shellcheck source=../s3-versions.sh
. ../s3-versions.sh
REVERT_DIR=""

STACK="CdkdDriftSgSiblingRulesExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
# An inherited CDKD_TEST_UPDATE would deploy phase 3's change early.
unset CDKD_TEST_UPDATE
DRIFT_LOG=""
PLANT_FILE=""
GROUP_A=""
GROUP_B=""
GROUP_C=""
GROUP_D=""
GROUP_E=""
RULE_SECRET=""
RULE_CIDR=""
VPC_ID=""

LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup: destroying any leftover stack + state"
  set +eu
  rm -f "${DRIFT_LOG:-}" "${PLANT_FILE:-}"
  [ -n "${REVERT_DIR:-}" ] && rm -rf "${REVERT_DIR}"
  if [ -x "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" \
      --region "${REGION}" --force >/dev/null 2>&1
  fi
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/rollback-journal.json" >/dev/null 2>&1
    s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX:-}" noncurrent || true
  fi
  if [ -n "${RULE_SECRET:-}" ]; then
    aws secretsmanager delete-secret --secret-id "${RULE_SECRET}" --region "${REGION}" \
      --force-delete-without-recovery >/dev/null 2>&1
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
REVERT_DIR="$(mktemp -d)"

echo "==> Creating the secret SgD's separate rules take their address from (go-to-k/cdkd#8931)"
RULE_CIDR="10.$((RANDOM % 200 + 20)).$((RANDOM % 250 + 1)).$((RANDOM % 250 + 1))/32"
RULE_SECRET="cdkd-drift-sg-sibling-rules-$$-${RANDOM}"
aws secretsmanager create-secret --name "${RULE_SECRET}" --region "${REGION}" \
  --secret-string "${RULE_CIDR}" >/dev/null
export CDKD_TEST_RULE_SECRET="${RULE_SECRET}"
withhold() { sed "s|${RULE_CIDR}|<withheld>|g"; }
assert_no_value() { # usage: assert_no_value <label> <text>; never prints the value
  if grep -qF -- "${RULE_CIDR}" <<<"$2"; then
    echo "FAIL: $1 holds the secret address of SgD's separate rules (#8931)" >&2
    exit 1
  fi
}

ports() { # usage: ports <group-id> IpPermissions|IpPermissionsEgress
  local out
  out="$(aws ec2 describe-security-groups --group-ids "$1" \
    --query "SecurityGroups[0].$2[].[FromPort || \`-1\`]" --output text)" || return 1
  printf '%s\n' "${out}" | tr -s ' \t' '\n' | grep -v '^$' | sort -n | tr '\n' ' ' | sed 's/ $//'
}
read_ports() { # sets A_IN / A_OUT / B_IN; top level only, so a failed read ends the RUN
  if ! A_IN="$(ports "${GROUP_A}" IpPermissions)"; then
    echo "FAIL: describe-security-groups ${GROUP_A} failed" >&2
    exit 1
  fi
  if ! A_OUT="$(ports "${GROUP_A}" IpPermissionsEgress)"; then
    echo "FAIL: describe-security-groups ${GROUP_A} (egress) failed" >&2
    exit 1
  fi
  if ! B_IN="$(ports "${GROUP_B}" IpPermissions)"; then
    echo "FAIL: describe-security-groups ${GROUP_B} failed" >&2
    exit 1
  fi
}
expect_ports() { # usage: expect_ports <label> <got> <want>
  if [ "$2" != "$3" ]; then
    echo "FAIL: $1 ports: want [$3], got [$2]" >&2
    exit 1
  fi
  echo "    ok: $1 ports [$2]"
}
run_drift() { # usage: run_drift [extra drift flags...] -> sets DRIFT_RC; output in DRIFT_LOG
  DRIFT_LOG="$(mktemp)"
  set +e
  node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" "$@" \
    >"${DRIFT_LOG}" 2>&1
  DRIFT_RC=$?
  set -e
  sed 's/^/    | /' "${DRIFT_LOG}" | withhold
  assert_no_value "the cdkd drift output" "$(cat "${DRIFT_LOG}")"
}
expect_drift_rc() { # usage: expect_drift_rc <want> <phase label>
  if [ "${DRIFT_RC}" != "$1" ]; then
    echo "FAIL: $2: cdkd drift exited ${DRIFT_RC}, want $1" >&2
    exit 1
  fi
}

echo "==> Phase 1: deploy"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes | withhold
STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
GROUP_A="$(jq -r '.outputs.GroupA // empty' <<<"${STATE_JSON}")"
GROUP_B="$(jq -r '.outputs.GroupB // empty' <<<"${STATE_JSON}")"
GROUP_C="$(jq -r '.outputs.GroupC // empty' <<<"${STATE_JSON}")"
GROUP_D="$(jq -r '.outputs.GroupD // empty' <<<"${STATE_JSON}")"
GROUP_E="$(jq -r '.outputs.GroupE // empty' <<<"${STATE_JSON}")"
VPC_ID="$(jq -r '.outputs.VpcId // empty' <<<"${STATE_JSON}")"
case "${GROUP_A}" in sg-?*) ;; *) echo "FAIL: GroupA output is not a group id: '${GROUP_A}'" >&2; exit 1 ;; esac
case "${GROUP_B}" in sg-?*) ;; *) echo "FAIL: GroupB output is not a group id: '${GROUP_B}'" >&2; exit 1 ;; esac
case "${GROUP_C}" in sg-?*) ;; *) echo "FAIL: GroupC output is not a group id: '${GROUP_C}'" >&2; exit 1 ;; esac
case "${GROUP_D}" in sg-?*) ;; *) echo "FAIL: GroupD output is not a group id: '${GROUP_D}'" >&2; exit 1 ;; esac
case "${GROUP_E}" in sg-?*) ;; *) echo "FAIL: GroupE output is not a group id: '${GROUP_E}'" >&2; exit 1 ;; esac
case "${VPC_ID}" in vpc-?*) ;; *) echo "FAIL: VpcId output is not a VPC id: '${VPC_ID}'" >&2; exit 1 ;; esac
read_ports
expect_ports "SgA ingress" "${A_IN}" "443 5432"
expect_ports "SgA egress" "${A_OUT}" "443 8080"
expect_ports "SgB ingress" "${B_IN}" "22 8080"

for rule in "${GROUP_A}|tcp|5432|5432" "${GROUP_B}|tcp|8080|8080"; do
  if ! jq -e --arg id "${rule}" '[.resources[] | select(.resourceType == "AWS::EC2::SecurityGroupIngress" and .physicalId == $id)]
      | length == 1 and (.[0].observedProperties | type) == "object"' <<<"${STATE_JSON}" >/dev/null; then
    echo "FAIL: the standalone ingress ${rule} recorded no observed baseline on create (#7620)" >&2
    exit 1
  fi
done
echo "    ok: both SG-to-SG standalone ingress rules recorded a baseline on create"
echo "==> Phase 1b: a no-change redeploy refreshes no baseline (#7620)"
set +e
REDEPLOY_LOG="$(node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)"
REDEPLOY_RC=$?
set -e
printf '%s\n' "${REDEPLOY_LOG}" | sed 's/^/    | /' | withhold
if [ "${REDEPLOY_RC}" != 0 ]; then
  echo "FAIL: the no-change redeploy exited ${REDEPLOY_RC}" >&2
  exit 1
fi
# Proves the redeploy output was captured, so the absence check below cannot pass vacuously.
if ! grep -q 'No changes detected' <<<"${REDEPLOY_LOG}"; then
  echo "FAIL: the redeploy did not report 'No changes detected'" >&2
  exit 1
fi
if grep -q 'refreshing observed-properties baseline' <<<"${REDEPLOY_LOG}"; then
  echo "FAIL: a no-change redeploy refreshed an observed baseline the create should have recorded (#7620)" >&2
  exit 1
fi
echo "    ok: no baseline refresh on the no-change redeploy"
STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
baseline_ports() { # usage: baseline_ports <group id> <member key>
  jq -r --arg g "$1" --arg k "$2" \
    '[.resources[] | select(.resourceType == "AWS::EC2::SecurityGroup" and .physicalId == $g)
      | .observedProperties[$k][]? | .FromPort // .IpProtocol] | map(tostring) | sort | join(" ")' \
    <<<"${STATE_JSON}"
}
expect_ports "SgA ingress baseline after the create (#6609)" "$(baseline_ports "${GROUP_A}" SecurityGroupIngress)" "443"
expect_ports "SgA egress baseline after the create (#6609)" "$(baseline_ports "${GROUP_A}" SecurityGroupEgress)" "443"
expect_ports "SgB ingress baseline after the create (#6609)" "$(baseline_ports "${GROUP_B}" SecurityGroupIngress)" "22"
expect_ports "SgB egress baseline after the create (#6609)" "$(baseline_ports "${GROUP_B}" SecurityGroupEgress)" "-1"
expect_ports "SgC egress" "$(ports "${GROUP_C}" IpPermissionsEgress)" "-1"
expect_ports "SgC egress baseline after the create (#6761)" "$(baseline_ports "${GROUP_C}" SecurityGroupEgress)" "-1"

echo "==> Phase 2: cdkd drift on the fresh stack reports no drift"
run_drift
expect_drift_rc 0 "Phase 2"

echo "==> Phase 2b: SgD's separate rules hold a secret address (go-to-k/cdkd#8931)"
assert_secret_rules_live() { # usage: assert_secret_rules_live <label>
  local key live
  for key in IpPermissions IpPermissionsEgress; do
    live="$(aws ec2 describe-security-groups --group-ids "${GROUP_D}" --region "${REGION}" \
      --query "SecurityGroups[0].${key}" --output json)" || return 1
    grep -qF -- "${RULE_CIDR}" <<<"${live}" \
      || { echo "FAIL: $1: SgD's ${key} does not hold its separate rule's address" >&2; exit 1; }
  done
  echo "    ok: both separate rules are live on SgD ($1)"
}
assert_state_clean() { # usage: assert_state_clean <label>; sets STATE_JSON
  STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
  jq -e '.resources | length > 0' <<<"${STATE_JSON}" >/dev/null \
    || { echo "FAIL: $1: the state object could not be read" >&2; exit 1; }
  assert_no_value "the state object $1" "${STATE_JSON}"
  echo "    ok: the state object does not hold the address $1"
}
refresh_observed() {
  node "${LOCAL_DIST}" state refresh-observed "${STACK}" --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" --yes 2>&1 | withhold
}
assert_secret_rules_live "after the deploy"
assert_state_clean "after the deploy"
refresh_observed
assert_state_clean "after refresh-observed"
run_drift
expect_drift_rc 0 "Phase 2b (refreshed)"

echo "==> Phase 2b: a baseline an older cdkd wrote with the address is not printed, and is healed"
PLANT_FILE="$(mktemp)"
jq --arg g "${GROUP_D}" --arg c "${RULE_CIDR}" '
  (.resources[] | select(.resourceType == "AWS::EC2::SecurityGroup" and .physicalId == $g) | .observedProperties)
    |= (.SecurityGroupIngress = ((.SecurityGroupIngress // [])
          + [{IpProtocol: "tcp", FromPort: 6443, ToPort: 6443, CidrIp: $c}])
      | .SecurityGroupEgress = ((.SecurityGroupEgress // [])
          + [{IpProtocol: "tcp", FromPort: 7443, ToPort: 7443, CidrIp: $c}]))' \
  <<<"${STATE_JSON}" >"${PLANT_FILE}"
grep -qF -- "${RULE_CIDR}" "${PLANT_FILE}" \
  || { echo "FAIL: premise: could not plant the address in ${GROUP_D}'s baseline" >&2; exit 1; }
aws s3 cp "${PLANT_FILE}" "s3://${STATE_BUCKET}/${STATE_KEY}" --content-type application/json >/dev/null
rm -f "${PLANT_FILE}"
run_drift
expect_drift_rc 0 "Phase 2b (planted)"
refresh_observed
assert_state_clean "after healing the planted baseline"

echo "==> Phase 2b: a rule added beside the secret one is told apart by its rule id"
aws ec2 authorize-security-group-ingress --group-id "${GROUP_D}" --region "${REGION}" \
  --ip-permissions 'IpProtocol=tcp,FromPort=6443,ToPort=6443,IpRanges=[{CidrIp=10.9.0.0/16}]' >/dev/null
run_drift
expect_drift_rc 1 "Phase 2b (rule added out of band)"
grep -qF '10.9.0.0/16' "${DRIFT_LOG}" \
  || { echo "FAIL: Phase 2b: the drift report does not name the added rule" >&2; exit 1; }
echo "==> Phase 2b: --accept does not record it, and --revert keeps it and says so"
run_drift --accept -y
expect_drift_rc 0 "Phase 2b (--accept)"
assert_state_clean "after --accept"
if grep -qF '10.9.0.0/16' <<<"${STATE_JSON}"; then
  echo "FAIL: Phase 2b: --accept recorded a rule that may be the secret one's" >&2
  exit 1
fi
run_drift --revert -y
expect_drift_rc 2 "Phase 2b (--revert)"
grep -qF 'so it was kept' "${DRIFT_LOG}" \
  || { echo "FAIL: Phase 2b: --revert does not say it kept the added rule" >&2; exit 1; }
expect_ports "SgD ingress (after --revert)" "$(ports "${GROUP_D}" IpPermissions)" "22 6443"
assert_secret_rules_live "after --revert"
assert_state_clean "after --revert"
# Revoking succeeds only while the added rule is still there.
aws ec2 revoke-security-group-ingress --group-id "${GROUP_D}" --region "${REGION}" \
  --ip-permissions 'IpProtocol=tcp,FromPort=6443,ToPort=6443,IpRanges=[{CidrIp=10.9.0.0/16}]' >/dev/null
run_drift
expect_drift_rc 0 "Phase 2b (added rule revoked)"

echo "==> Phase 3: UPDATE SgA while the sibling rules exist"
CDKD_TEST_UPDATE=inline node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --yes | withhold
read_ports
expect_ports "SgA ingress (after update)" "${A_IN}" "443 5432 8443"
expect_ports "SgA egress (after update)" "${A_OUT}" "443 8080"
expect_ports "SgB ingress (after update)" "${B_IN}" "22 8080"
STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
SG_A_LID="$(jq -r --arg g "${GROUP_A}" \
  '.resources | to_entries[] | select(.value.resourceType == "AWS::EC2::SecurityGroup" and .value.physicalId == $g) | .key' \
  <<<"${STATE_JSON}")"
if [ -z "${SG_A_LID}" ]; then
  echo "FAIL: no AWS::EC2::SecurityGroup record holds ${GROUP_A}" >&2
  exit 1
fi
BASE_IN="$(jq -r --arg l "${SG_A_LID}" \
  '[.resources[$l].observedProperties.SecurityGroupIngress[]?.FromPort] | sort | map(tostring) | join(" ")' \
  <<<"${STATE_JSON}")"
BASE_OUT="$(jq -r --arg l "${SG_A_LID}" \
  '[.resources[$l].observedProperties.SecurityGroupEgress[]?.FromPort] | sort | map(tostring) | join(" ")' \
  <<<"${STATE_JSON}")"
expect_ports "SgA re-captured ingress baseline" "${BASE_IN}" "443 8443"
expect_ports "SgA re-captured egress baseline" "${BASE_OUT}" "443"
run_drift
expect_drift_rc 0 "Phase 3"

echo "==> Phase 4: an out-of-band 9999 ingress on SgA is drift"
aws ec2 authorize-security-group-ingress --group-id "${GROUP_A}" \
  --ip-permissions 'IpProtocol=tcp,FromPort=9999,ToPort=9999,IpRanges=[{CidrIp=10.9.0.0/16}]' >/dev/null
run_drift
expect_drift_rc 1 "Phase 4"
if ! grep -q "(AWS::EC2::SecurityGroup)" "${DRIFT_LOG}"; then
  echo "FAIL: Phase 4: no AWS::EC2::SecurityGroup drift block — the report wording drifted" >&2
  exit 1
fi
if ! grep -q '"FromPort":9999' "${DRIFT_LOG}"; then
  echo "FAIL: Phase 4: the drift report does not name the out-of-band 9999 rule" >&2
  exit 1
fi
if grep -qE '"FromPort":(5432|8080)' "${DRIFT_LOG}"; then
  echo "FAIL: Phase 4: the drift report names a sibling-owned rule (5432 / 8080)" >&2
  exit 1
fi

echo "==> Phase 5: cdkd drift --revert -y revokes only the out-of-band rule"
revert_identity_snapshot "${REVERT_DIR}/revert-ids-5-before" "${STACK}" "${SG_A_LID}" || exit 1
run_drift --revert -y
revert_identity_verify "${REVERT_DIR}/revert-ids-5-before" "${REVERT_DIR}/revert-ids-5-after" 1 "${DRIFT_LOG}" || exit 1
expect_drift_rc 0 "Phase 5"
read_ports
expect_ports "SgA ingress (after revert)" "${A_IN}" "443 5432 8443"
expect_ports "SgA egress (after revert)" "${A_OUT}" "443 8080"
expect_ports "SgB ingress (after revert)" "${B_IN}" "22 8080"

echo "==> Phase 6: cdkd drift is clean again"
run_drift
expect_drift_rc 0 "Phase 6"

revert_drift_json() { # usage: revert_drift_json [env args...] -- prints `cdkd drift --json`; exit 0..2 is a report
  local out rc=0
  out=$(env "$@" node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json) || rc=$?
  if [ "${rc}" -gt 2 ] || ! jq -e . >/dev/null 2>&1 <<<"${out}"; then
    echo "FAIL: cdkd drift exited ${rc} without a JSON report (#6609 revert arm)" >&2
    printf '%s\n' "${out}" | withhold >&2
    return 1
  fi
  assert_no_value "the cdkd drift --json report" "${out}"
  printf '%s' "${out}"
}
assert_member_drifted() { # usage: assert_member_drifted <drift JSON> <type> <member key> <label>
  jq -e --arg t "$2" --arg k "$3" '
    def member: .path == $k or (.path | startswith($k + ".")) or (.path | startswith($k + "["));
    [.[] | (.drifted // [])[] | select(.type == $t) | .changes[] | select(member)] | length > 0
  ' <<<"$1" >/dev/null || {
    echo "FAIL: cdkd drift does not report the out-of-band $2 $3 after $4 (#6609)" >&2
    printf '%s\n' "$1" >&2
    exit 1
  }
  echo "    OK: cdkd drift reports the out-of-band $2 $3 after $4 (#6609)"
}
assert_drift_clean() { # usage: assert_drift_clean <label> [env args...]
  local rc=0 label="$1"
  shift
  env "$@" node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" >/dev/null 2>&1 || rc=$?
  [ "${rc}" -eq 0 ] || { echo "FAIL: cdkd drift exited ${rc} after ${label}, want 0 (#6609)" >&2; exit 1; }
  echo "    OK: cdkd drift is clean after ${label} (#6609)"
}
run_revert() { # usage: run_revert [env args...]
  env "$@" node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --revert --yes
}
assert_same() { # usage: assert_same <label> <before> <after>
  [ -n "$2" ] && [ "$2" = "$3" ] || { echo "FAIL: $1 changed across the revert: '$2' -> '$3' (#6609: a delete / create)" >&2; exit 1; }
  echo "    OK: $1 unchanged across the revert ($2)"
}

echo "==> Phase 6a: a revoked DECLARED SgA rule is reverted in place (#6609)"
SG_A_PID_BEFORE="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r --arg l "${SG_A_LID}" '.resources[$l].physicalId')"
aws ec2 revoke-security-group-ingress --group-id "${GROUP_A}" --region "${REGION}" \
  --ip-permissions 'IpProtocol=tcp,FromPort=443,ToPort=443,IpRanges=[{CidrIp=10.0.0.0/16}]' >/dev/null
read_ports
expect_ports "SgA ingress (443 revoked out of band)" "${A_IN}" "5432 8443"
DRIFT_6A="$(revert_drift_json)" || exit 1
assert_member_drifted "${DRIFT_6A}" AWS::EC2::SecurityGroup SecurityGroupIngress "an out-of-band revoke"
revert_identity_snapshot "${REVERT_DIR}/revert-ids-6a-before" "${STACK}" "${SG_A_LID}" || exit 1
REVERT_6A_RC=0
run_revert >"${REVERT_DIR}/revert-6a.log" 2>&1 || REVERT_6A_RC=$?
sed 's/^/    | /' "${REVERT_DIR}/revert-6a.log" | withhold
revert_identity_verify "${REVERT_DIR}/revert-ids-6a-before" "${REVERT_DIR}/revert-ids-6a-after" 1 "${REVERT_DIR}/revert-6a.log" || exit 1
[ "${REVERT_6A_RC}" -eq 0 ] || { echo "FAIL: Phase 6a: cdkd drift --revert exited ${REVERT_6A_RC}, want 0" >&2; exit 1; }
read_ports
expect_ports "SgA ingress (after the revert)" "${A_IN}" "443 5432 8443"
expect_ports "SgA egress (after the revert)" "${A_OUT}" "443 8080"
expect_ports "SgB ingress (after the revert)" "${B_IN}" "22 8080"
assert_same "SgA's state physical id" "${SG_A_PID_BEFORE}" \
  "$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r --arg l "${SG_A_LID}" '.resources[$l].physicalId')"
assert_same "SgA's group id" "${GROUP_A}" "${SG_A_PID_BEFORE}"
aws ec2 describe-security-groups --group-ids "${GROUP_A}" --region "${REGION}" >/dev/null \
  || { echo "FAIL: ${GROUP_A} is gone after the revert (#6609)" >&2; exit 1; }
assert_drift_clean "the phase 6a revert"

echo "==> Phase 6b: plant the sibling's 5432 rule in SgA's recorded baseline (go-to-k/cdkd#6420)"
# Plants what an older binary recorded: the current capture leaves sibling rules out.
PLANT_FILE="$(mktemp)"
if ! aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | node -e '
    let d = ""; process.stdin.on("data", (c) => (d += c)).on("end", () => {
      const s = JSON.parse(d);
      const g = Object.values(s.resources).find(
        (r) => r.resourceType === "AWS::EC2::SecurityGroup" && r.physicalId === process.argv[1]);
      const rules = g && g.observedProperties && g.observedProperties.SecurityGroupIngress;
      if (!Array.isArray(rules)) { process.stderr.write("group has no baseline SecurityGroupIngress\n"); process.exit(1); }
      rules.push({ IpProtocol: "tcp", FromPort: 5432, ToPort: 5432, SourceSecurityGroupId: process.argv[2],
        SourceSecurityGroupOwnerId: process.argv[3], Description: "from B" });
      process.stdout.write(JSON.stringify(s));
    });' "${GROUP_A}" "${GROUP_B}" "$(aws sts get-caller-identity --query Account --output text)" >"${PLANT_FILE}"; then
  rm -f "${PLANT_FILE}"
  echo "FAIL: premise: could not plant the 5432 rule in ${GROUP_A}'s recorded baseline" >&2
  exit 1
fi
aws s3 cp "${PLANT_FILE}" "s3://${STATE_BUCKET}/${STATE_KEY}" --content-type application/json >/dev/null
rm -f "${PLANT_FILE}"
run_drift
expect_drift_rc 0 "Phase 6b (planted, sibling still recorded)"
echo "==> Phase 6b: remove the standalone 5432 ingress"
CDKD_TEST_UPDATE=inline,nofrom node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --yes | withhold
read_ports
expect_ports "SgA ingress (sibling removed)" "${A_IN}" "443 8443"
STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
BASE_IN="$(jq -r --arg l "${SG_A_LID}" \
  '[.resources[$l].observedProperties.SecurityGroupIngress[]?.FromPort] | sort | map(tostring) | join(" ")' \
  <<<"${STATE_JSON}")"
expect_ports "SgA baseline after the sibling's removal" "${BASE_IN}" "443 8443"
run_drift
expect_drift_rc 0 "Phase 6b (sibling removed)"
revert_identity_snapshot "${REVERT_DIR}/revert-ids-6b-before" "${STACK}" "${SG_A_LID}" || exit 1
run_drift --revert -y
revert_identity_verify "${REVERT_DIR}/revert-ids-6b-before" "${REVERT_DIR}/revert-ids-6b-after" 1 "${DRIFT_LOG}" || exit 1
expect_drift_rc 0 "Phase 6b (--revert)"
read_ports
expect_ports "SgA ingress (after --revert)" "${A_IN}" "443 8443"

echo "==> Phase 6c: UPDATE SgA, dropping its inline 8443 ingress (go-to-k/cdkd#6609, D)"
CDKD_TEST_UPDATE=nofrom node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --yes | withhold
read_ports
expect_ports "SgA ingress (8443 dropped)" "${A_IN}" "443"
expect_ports "SgA egress (8443 dropped)" "${A_OUT}" "443 8080"
STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
expect_ports "SgA ingress baseline after the revoke (#6609 D)" "$(baseline_ports "${GROUP_A}" SecurityGroupIngress)" "443"
expect_ports "SgA egress baseline after the revoke (#6609 D)" "$(baseline_ports "${GROUP_A}" SecurityGroupEgress)" "443"
echo "==> Phase 6c: re-authorize the revoked 8443 ingress and the allow-all egress out of band"
aws ec2 authorize-security-group-ingress --group-id "${GROUP_A}" --region "${REGION}" \
  --ip-permissions 'IpProtocol=tcp,FromPort=8443,ToPort=8443,IpRanges=[{CidrIp=10.2.0.0/16}]' >/dev/null
aws ec2 authorize-security-group-egress --group-id "${GROUP_A}" --region "${REGION}" \
  --ip-permissions 'IpProtocol=-1,IpRanges=[{CidrIp=0.0.0.0/0}]' >/dev/null
read_ports
expect_ports "SgA ingress (8443 re-added out of band)" "${A_IN}" "443 8443"
expect_ports "SgA egress (allow-all re-added out of band)" "${A_OUT}" "-1 443 8080"
DRIFT_6C="$(revert_drift_json CDKD_TEST_UPDATE=nofrom)" || exit 1
assert_member_drifted "${DRIFT_6C}" AWS::EC2::SecurityGroup SecurityGroupIngress "an out-of-band re-add of the revoked 8443 rule"
assert_member_drifted "${DRIFT_6C}" AWS::EC2::SecurityGroup SecurityGroupEgress "an out-of-band re-add of the allow-all egress"
revert_identity_snapshot "${REVERT_DIR}/revert-ids-6c-before" "${STACK}" "${SG_A_LID}" || exit 1
REVERT_6C_RC=0
run_revert CDKD_TEST_UPDATE=nofrom >"${REVERT_DIR}/revert-6c.log" 2>&1 || REVERT_6C_RC=$?
sed 's/^/    | /' "${REVERT_DIR}/revert-6c.log" | withhold
revert_identity_verify "${REVERT_DIR}/revert-ids-6c-before" "${REVERT_DIR}/revert-ids-6c-after" 1 "${REVERT_DIR}/revert-6c.log" || exit 1
[ "${REVERT_6C_RC}" -eq 0 ] || { echo "FAIL: Phase 6c: cdkd drift --revert exited ${REVERT_6C_RC}, want 0" >&2; exit 1; }
read_ports
expect_ports "SgA ingress (after the 6c revert)" "${A_IN}" "443"
expect_ports "SgA egress (after the 6c revert)" "${A_OUT}" "443 8080"
expect_ports "SgB ingress (after the 6c revert)" "${B_IN}" "22 8080"
assert_drift_clean "the phase 6c revert" CDKD_TEST_UPDATE=nofrom

group_lid() { # usage: group_lid <group id>; reads the STATE_JSON Phase 6c fetched
  jq -r --arg g "$1" \
    '.resources | to_entries[] | select(.value.resourceType == "AWS::EC2::SecurityGroup" and .value.physicalId == $g) | .key' \
    <<<"${STATE_JSON}"
}
group_drifted_paths() { # usage: group_drifted_paths <drift JSON> <logical id>
  jq -r --arg l "$2" '[.[] | (.drifted // [])[] | select(.logicalId == $l) | .changes[].path] | unique | join(",")' <<<"$1"
}
expect_group_drift() { # usage: expect_group_drift <label> <drift JSON> <logical id> <want paths> <want other drifted ids>
  local got others
  got="$(group_drifted_paths "$2" "$3")"
  others="$(jq -r --arg l "$3" '[.[] | (.drifted // [])[] | select(.logicalId != $l) | .logicalId] | unique | join(",")' <<<"$2")"
  [ "${got}" = "$4" ] && [ "${others}" = "$5" ] || {
    echo "FAIL: $1: $3 drifted on [${got}] (want [$4]), other drifted [${others}] (want [$5]) (#6761)" >&2
    printf '%s\n' "$2" >&2
    exit 1
  }
  echo "    OK: $1"
}
SG_B_LID="$(group_lid "${GROUP_B}")"
SG_C_LID="$(group_lid "${GROUP_C}")"
[ -n "${SG_B_LID}" ] && [ -n "${SG_C_LID}" ] \
  || { echo "FAIL: no AWS::EC2::SecurityGroup record holds ${GROUP_B} / ${GROUP_C}" >&2; exit 1; }

echo "==> Phase 6d: revoke SgC's default allow-all egress out of band (go-to-k/cdkd#6761)"
aws ec2 revoke-security-group-egress --group-id "${GROUP_C}" --region "${REGION}" \
  --ip-permissions 'IpProtocol=-1,IpRanges=[{CidrIp=0.0.0.0/0}]' >/dev/null
expect_ports "SgC egress (default revoked out of band)" "$(ports "${GROUP_C}" IpPermissionsEgress)" ""
DRIFT_6D="$(revert_drift_json CDKD_TEST_UPDATE=nofrom)" || exit 1
expect_group_drift "drift reports SgC's revoked default egress" "${DRIFT_6D}" "${SG_C_LID}" SecurityGroupEgress ""
revert_identity_snapshot "${REVERT_DIR}/revert-ids-6d-before" "${STACK}" "${SG_C_LID}" || exit 1
REVERT_6D_RC=0
run_revert CDKD_TEST_UPDATE=nofrom >"${REVERT_DIR}/revert-6d.log" 2>&1 || REVERT_6D_RC=$?
sed 's/^/    | /' "${REVERT_DIR}/revert-6d.log" | withhold
revert_identity_verify "${REVERT_DIR}/revert-ids-6d-before" "${REVERT_DIR}/revert-ids-6d-after" 1 "${REVERT_DIR}/revert-6d.log" || exit 1
[ "${REVERT_6D_RC}" -eq 0 ] || { echo "FAIL: Phase 6d: cdkd drift --revert exited ${REVERT_6D_RC}, want 0" >&2; exit 1; }
expect_ports "SgC egress (after the 6d revert)" "$(ports "${GROUP_C}" IpPermissionsEgress)" "-1"
assert_drift_clean "the phase 6d revert" CDKD_TEST_UPDATE=nofrom

for target in "SgC:${GROUP_C}:${SG_C_LID}" "SgB:${GROUP_B}:${SG_B_LID}"; do
  IFS=: read -r name gid lid <<<"${target}"
  echo "==> Phase 6d: an out-of-band 9443 egress on ${name} is drift (go-to-k/cdkd#6761)"
  aws ec2 authorize-security-group-egress --group-id "${gid}" --region "${REGION}" \
    --ip-permissions 'IpProtocol=tcp,FromPort=9443,ToPort=9443,IpRanges=[{CidrIp=10.9.0.0/16}]' >/dev/null
  expect_ports "${name} egress (9443 added out of band)" "$(ports "${gid}" IpPermissionsEgress)" "-1 9443"
  DRIFT_6D="$(revert_drift_json CDKD_TEST_UPDATE=nofrom)" || exit 1
  expect_group_drift "drift reports ${name}'s added 9443 egress" "${DRIFT_6D}" "${lid}" SecurityGroupEgress ""
  aws ec2 revoke-security-group-egress --group-id "${gid}" --region "${REGION}" \
    --ip-permissions 'IpProtocol=tcp,FromPort=9443,ToPort=9443,IpRanges=[{CidrIp=10.9.0.0/16}]' >/dev/null
  expect_ports "${name} egress (9443 revoked again)" "$(ports "${gid}" IpPermissionsEgress)" "-1"
  assert_drift_clean "revoking ${name}'s 9443 egress" CDKD_TEST_UPDATE=nofrom
done

echo "==> Phase 6e: a rule added to a group that declares no ingress itself is drift (go-to-k/cdkd#9076)"
SG_E_LID="$(group_lid "${GROUP_E}")"
[ -n "${SG_E_LID}" ] || { echo "FAIL: no AWS::EC2::SecurityGroup record holds ${GROUP_E}" >&2; exit 1; }
expect_ports "SgE ingress (separate rule only)" "$(ports "${GROUP_E}" IpPermissions)" "6379"
aws ec2 authorize-security-group-ingress --group-id "${GROUP_E}" --region "${REGION}" \
  --ip-permissions 'IpProtocol=tcp,FromPort=9022,ToPort=9022,IpRanges=[{CidrIp=10.9.0.0/16}]' >/dev/null
assert_only_hand_rule() { # usage: assert_only_hand_rule <drift JSON> <label>
  local got
  got="$(jq -c --arg l "${SG_E_LID}" '[.[] | (.drifted // [])[] | select(.logicalId == $l) | .changes[].awsValue[].FromPort]' <<<"$1")"
  [ "${got}" = "[9022]" ] || { echo "FAIL: $2: SgE's drift names the ports ${got}, want [9022] (#9076)" >&2; exit 1; }
  echo "    OK: $2: only the hand-added rule is named"
}
DRIFT_6E="$(revert_drift_json CDKD_TEST_UPDATE=nofrom)" || exit 1
expect_group_drift "drift reports SgE's added 9022 ingress" "${DRIFT_6E}" "${SG_E_LID}" SecurityGroupIngress ""
assert_only_hand_rule "${DRIFT_6E}" "before the deploy"
echo "==> Phase 6e: a deploy that updates SgE and adds a separate rule does not record the added one"
CDKD_TEST_UPDATE=nofrom,group-e node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --yes | withhold
expect_ports "SgE ingress (after the deploy)" "$(ports "${GROUP_E}" IpPermissions)" "6379 6380 9022"
DRIFT_6E="$(revert_drift_json CDKD_TEST_UPDATE=nofrom,group-e)" || exit 1
expect_group_drift "drift still reports SgE's 9022 ingress" "${DRIFT_6E}" "${SG_E_LID}" SecurityGroupIngress ""
assert_only_hand_rule "${DRIFT_6E}" "after the deploy"
revert_identity_snapshot "${REVERT_DIR}/revert-ids-6e-before" "${STACK}" "${SG_E_LID}" || exit 1
REVERT_6E_RC=0
run_revert CDKD_TEST_UPDATE=nofrom,group-e >"${REVERT_DIR}/revert-6e.log" 2>&1 || REVERT_6E_RC=$?
sed 's/^/    | /' "${REVERT_DIR}/revert-6e.log" | withhold
revert_identity_verify "${REVERT_DIR}/revert-ids-6e-before" "${REVERT_DIR}/revert-ids-6e-after" 1 "${REVERT_DIR}/revert-6e.log" || exit 1
[ "${REVERT_6E_RC}" -eq 0 ] || { echo "FAIL: Phase 6e: cdkd drift --revert exited ${REVERT_6E_RC}, want 0" >&2; exit 1; }
expect_ports "SgE ingress (after the 6e revert)" "$(ports "${GROUP_E}" IpPermissions)" "6379 6380"
assert_drift_clean "the phase 6e revert" CDKD_TEST_UPDATE=nofrom,group-e

echo "==> Phase 6f: a declared SgA rule opened by hand is still drift after a deploy that adds another rule (go-to-k/cdkd#9714)"
https_cidrs() {
  aws ec2 describe-security-groups --group-ids "${GROUP_A}" --region "${REGION}" \
    --query 'SecurityGroups[0].IpPermissions[?FromPort==`443`].IpRanges[].CidrIp' --output text | tr '\t' '\n' | sort | paste -sd' ' -
}
expect_https() { # usage: expect_https <label> <want CIDRs>
  local got
  got="$(https_cidrs)"
  [ "${got}" = "$2" ] || { echo "FAIL: $1: SgA's 443 ingress is open to '${got}', want '$2' (#9714)" >&2; exit 1; }
  echo "    OK: $1: '${got}'"
}
expect_https "before" "10.0.0.0/16"
aws ec2 revoke-security-group-ingress --group-id "${GROUP_A}" --region "${REGION}" \
  --ip-permissions 'IpProtocol=tcp,FromPort=443,ToPort=443,IpRanges=[{CidrIp=10.0.0.0/16}]' >/dev/null
aws ec2 authorize-security-group-ingress --group-id "${GROUP_A}" --region "${REGION}" \
  --ip-permissions 'IpProtocol=tcp,FromPort=443,ToPort=443,IpRanges=[{CidrIp=198.51.100.0/24}]' >/dev/null
expect_https "opened by hand" "198.51.100.0/24"
CDKD_TEST_UPDATE=nofrom,group-e,inline node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --yes | withhold
expect_ports "SgA ingress (after the 6f deploy)" "$(ports "${GROUP_A}" IpPermissions)" "443 8443"
expect_https "the deploy sent its own rule only" "198.51.100.0/24"
DRIFT_6F="$(revert_drift_json CDKD_TEST_UPDATE=nofrom,group-e,inline)" || exit 1
expect_group_drift "drift still reports SgA's opened rule" "${DRIFT_6F}" "${SG_A_LID}" SecurityGroupIngress ""
BASE_6F="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - \
  | jq -c --arg l "${SG_A_LID}" '[.resources[$l].observedProperties.SecurityGroupIngress[] | [.FromPort, .CidrIp]] | sort')"
[ "${BASE_6F}" = '[[443,"10.0.0.0/16"],[8443,"10.2.0.0/16"]]' ] \
  || { echo "FAIL: Phase 6f: SgA's baseline holds ${BASE_6F} (#9714)" >&2; exit 1; }
revert_identity_snapshot "${REVERT_DIR}/revert-ids-6f-before" "${STACK}" "${SG_A_LID}" || exit 1
REVERT_6F_RC=0
run_revert CDKD_TEST_UPDATE=nofrom,group-e,inline >"${REVERT_DIR}/revert-6f.log" 2>&1 || REVERT_6F_RC=$?
sed 's/^/    | /' "${REVERT_DIR}/revert-6f.log" | withhold
revert_identity_verify "${REVERT_DIR}/revert-ids-6f-before" "${REVERT_DIR}/revert-ids-6f-after" 1 "${REVERT_DIR}/revert-6f.log" || exit 1
[ "${REVERT_6F_RC}" -eq 0 ] || { echo "FAIL: Phase 6f: cdkd drift --revert exited ${REVERT_6F_RC}, want 0" >&2; exit 1; }
expect_https "after the revert" "10.0.0.0/16"
assert_drift_clean "the phase 6f revert" CDKD_TEST_UPDATE=nofrom,group-e,inline

echo "==> Phase 7: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "security group ${GROUP_A} leaked" aws ec2 describe-security-groups --group-ids "${GROUP_A}"
assert_gone "security group ${GROUP_B} leaked" aws ec2 describe-security-groups --group-ids "${GROUP_B}"
assert_gone "security group ${GROUP_C} leaked" aws ec2 describe-security-groups --group-ids "${GROUP_C}"
assert_gone "security group ${GROUP_D} leaked" aws ec2 describe-security-groups --group-ids "${GROUP_D}"
assert_gone "security group ${GROUP_E} leaked" aws ec2 describe-security-groups --group-ids "${GROUP_E}"
assert_gone "VPC ${VPC_ID} leaked" aws ec2 describe-vpcs --vpc-ids "${VPC_ID}"
assert_gone "state ${STATE_KEY} leaked" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

aws secretsmanager delete-secret --secret-id "${RULE_SECRET}" --region "${REGION}" \
  --force-delete-without-recovery >/dev/null
trap - EXIT INT TERM
# Phase 2b planted the address in one state version, so the versions go too.
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "drift-sg-sibling-rules state teardown"
rm -f "${DRIFT_LOG:-}"
rm -rf "${REVERT_DIR}"
echo "PASS: drift-sg-sibling-rules"
