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
# State, including every S3 version, holds the users' password: sweep the prefix's versions.
. ../s3-versions.sh

STACK="CdkdCcWriteOnlyKeptBesideExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
# User names are account-wide: one suffix per run, shared by every phase.
WOKB_SUFFIX="r$(date +%s | tail -c 9)"
# Throwaway password: never print it.
WOKB_PASSWORD="$(openssl rand -hex 12)Aa1"
export WOKB_SUFFIX WOKB_PASSWORD
SECRET_ID="WokbSecret"
SECRET_DESCRIPTION="cdkd cc-write-only-kept-beside"
MDB_USER="cdkd-wokb-mdb-${WOKB_SUFFIX}"
EC_USER="cdkd-wokb-ec-${WOKB_SUFFIX}"
PHASE_LOG=""

cleanup() {
  echo "==> Cleanup"
  set +eu
  rm -f "${PHASE_LOG:-}"
  [ -f "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  # Deleting by prefix is safe: `cdkd-wokb-` names belong only to this fixture, including
  # interrupted runs.
  for u in $(aws memorydb describe-users --region "${REGION}" \
    --query "Users[?starts_with(Name, 'cdkd-wokb-mdb-')].Name" --output text 2>/dev/null); do
    aws memorydb delete-user --user-name "${u}" --region "${REGION}" >/dev/null 2>&1
  done
  for u in $(aws elasticache describe-users --region "${REGION}" \
    --query "Users[?starts_with(UserId, 'cdkd-wokb-ec-')].UserId" --output text 2>/dev/null); do
    aws elasticache delete-user --user-id "${u}" --region "${REGION}" >/dev/null 2>&1
  done
  for l in $(aws route53resolver list-firewall-domain-lists --region "${REGION}" \
    --query "FirewallDomainLists[?Name=='cdkd-wokb-fdl-${WOKB_SUFFIX}'].Id" --output text 2>/dev/null); do
    aws route53resolver delete-firewall-domain-list --firewall-domain-list-id "${l}" --region "${REGION}" >/dev/null 2>&1
  done
  for a in $(aws secretsmanager list-secrets --region "${REGION}" \
    --filters "Key=description,Values=${SECRET_DESCRIPTION}" \
    --query 'SecretList[].ARN' --output text 2>/dev/null); do
    aws secretsmanager delete-secret --secret-id "${a}" --force-delete-without-recovery \
      --region "${REGION}" >/dev/null 2>&1
  done
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
    s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX:-}" noncurrent || true
  fi
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first" >&2; exit 1; }
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"; cleanup

deploy_phase() {
  local rc phase="$1"
  shift
  PHASE_LOG="$(mktemp)"
  set +e
  WOKB_PHASE="${phase}" node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" "$@" --yes > "${PHASE_LOG}" 2>&1
  rc=$?
  set -e
  cat "${PHASE_LOG}"
  if grep -qE 'Unknown error|InternalFailure' "${PHASE_LOG}"; then
    echo "FAIL: phase ${phase}: a Cloud Control update failed without a handler message (#8085 regression)" >&2
    exit 1
  fi
  [ "${rc}" -eq 0 ] || { echo "FAIL: phase ${phase} deploy exited ${rc}" >&2; exit 1; }
  rm -f "${PHASE_LOG}"
}
fdl_id() {
  aws route53resolver list-firewall-domain-lists --region "${REGION}" \
    --query "FirewallDomainLists[?Name=='cdkd-wokb-fdl-${WOKB_SUFFIX}'].Id | [0]" --output text
}
fdl_phase_tags() {
  local arn
  arn="$(aws route53resolver get-firewall-domain-list --firewall-domain-list-id "${FDL_ID}" --region "${REGION}" \
    --query FirewallDomainList.Arn --output text)" || return 1
  aws route53resolver list-tags-for-resource --resource-arn "${arn}" --region "${REGION}" \
    --query "length(Tags[?Key=='phase'])" --output text
}
assert_domains_kept() { # usage: assert_domains_kept <when>
  local domains
  domains="$(aws route53resolver list-firewall-domains --firewall-domain-list-id "${FDL_ID}" --region "${REGION}" \
    --query 'join(`,`, sort(Domains))' --output text)" || return 1
  [ "${domains}" = "b.example.com.,c.example.com." ] || { echo "FAIL: ${1}: the firewall domain list holds '${domains}'" >&2; exit 1; }
}
mdb_arn() {
  aws memorydb describe-users --user-name "${MDB_USER}" --region "${REGION}" --query 'Users[0].ARN' --output text
}
mdb_access() {
  aws memorydb describe-users --user-name "${MDB_USER}" --region "${REGION}" --query 'Users[0].AccessString' --output text
}
ec_arn() {
  aws elasticache describe-users --user-id "${EC_USER}" --region "${REGION}" --query 'Users[0].ARN' --output text
}
secret_record() { # usage: secret_record <jq-expression over the secret's state record>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r --arg k "${SECRET_ID}" ".resources[\$k]$1"
}
# Compare the secret value; never print it.
secret_value() {
  aws secretsmanager get-secret-value --secret-id "$1" --region "${REGION}" --query SecretString --output text
}
ec_access() {
  aws elasticache describe-users --user-id "${EC_USER}" --region "${REGION}" --query 'Users[0].AccessString' --output text
}

echo "==> Deploy (phase 1: tagged)"
deploy_phase 1
MDB_ARN=$(mdb_arn)
EC_ARN=$(ec_arn)
N=$(aws memorydb list-tags --resource-arn "${MDB_ARN}" --region "${REGION}" --query "length(TagList[?Key=='phase'])" --output text)
[ "${N}" = "1" ] || { echo "FAIL: phase 1: the MemoryDB user carries ${N} 'phase' tags, expected 1" >&2; exit 1; }
N=$(aws elasticache list-tags-for-resource --resource-name "${EC_ARN}" --region "${REGION}" --query "length(TagList[?Key=='phase'])" --output text)
[ "${N}" = "1" ] || { echo "FAIL: phase 1: the ElastiCache user carries ${N} 'phase' tags, expected 1" >&2; exit 1; }
echo "    OK: both users deployed and tagged"

FDL_ID="$(fdl_id)"
assert_domains_kept "phase 1 (premise)"
FDL_TAG="$(fdl_phase_tags)"
[ "${FDL_TAG}" = "1" ] || { echo "FAIL: phase 1: the firewall domain list carries ${FDL_TAG} 'phase' tags, expected 1" >&2; exit 1; }

echo "==> UPDATE (phase 2: Tags removed, write-only keys unchanged) — the #8085 repro"
deploy_phase 2
[ "$(mdb_arn)" = "${MDB_ARN}" ] || { echo "FAIL: phase 2: the MemoryDB user was replaced" >&2; exit 1; }
N=$(aws memorydb list-tags --resource-arn "${MDB_ARN}" --region "${REGION}" --query "length(TagList[?Key=='phase'])" --output text)
[ "${N}" = "0" ] || { echo "FAIL: #8085: the MemoryDB user still carries its 'phase' tag after phase 2" >&2; exit 1; }
N=$(aws elasticache list-tags-for-resource --resource-name "${EC_ARN}" --region "${REGION}" --query "length(TagList[?Key=='phase'])" --output text)
[ "${N}" = "0" ] || { echo "FAIL: phase 2: the ElastiCache user still carries its 'phase' tag" >&2; exit 1; }
echo "    OK: tags removed in place on both users"

[ "$(fdl_id)" = "${FDL_ID}" ] || { echo "FAIL: the firewall domain list was replaced" >&2; exit 1; }
assert_domains_kept "phase 2 (Domains removed from the template)"
FDL_TAG="$(fdl_phase_tags)"
[ "${FDL_TAG}" = "0" ] || { echo "FAIL: phase 2 did not update the firewall domain list (its phase tag is still there)" >&2; exit 1; }

echo "==> UPDATE (phase 3: AccessString changed)"
deploy_phase 3
A=$(mdb_access)
[[ "${A}" == *"+@hash"* ]] || { echo "FAIL: #8085: the MemoryDB user's AccessString is '${A}', expected it to grant +@hash" >&2; exit 1; }
A=$(ec_access)
[[ "${A}" == *"+@hash"* ]] || { echo "FAIL: phase 3: the ElastiCache user's AccessString is '${A}', expected it to grant +@hash" >&2; exit 1; }
echo "    OK: the new AccessString applied in place on both users"

echo "==> UPDATE (phase 4: password changed, AccessString unchanged)"
WOKB_PASSWORD="$(openssl rand -hex 12)Bb2"
export WOKB_PASSWORD
deploy_phase 3
A=$(mdb_access)
[[ "${A}" == *"+@hash"* ]] || { echo "FAIL: #8085: the MemoryDB user's AccessString is '${A}' after a password-only change, expected it kept" >&2; exit 1; }
A=$(ec_access)
[[ "${A}" == *"+@hash"* ]] || { echo "FAIL: phase 4: the ElastiCache user's AccessString is '${A}' after a password-only change, expected it kept" >&2; exit 1; }
echo "    OK: the password change applied in place with the AccessString kept"

echo "==> #8241 (phase 5): force the secret onto Cloud Control (--recreate-via-cc-api)"
deploy_phase 3 --recreate-via-cc-api "${SECRET_ID}" --force-stateful-recreation
[ "$(secret_record .provisionedBy)" = "cc-api" ] || { echo "FAIL: #8241: the secret is not on Cloud Control after --recreate-via-cc-api; every assertion below would be vacuous" >&2; exit 1; }
SECRET_ARN=$(secret_record .physicalId)
GENERATED_0=$(secret_value "${SECRET_ARN}")
[ -n "${GENERATED_0}" ] && [ "${GENERATED_0}" != "None" ] || { echo "FAIL: #8241: the recreated secret has no generated value" >&2; exit 1; }
echo "    OK: the secret is on Cloud Control with a generated value"

echo "==> #8241 (phase 6): GenerateSecretString -> SecretString, pinned to Cloud Control"
WOKB_SECRET="$(openssl rand -hex 16)"
export WOKB_SECRET
deploy_phase 3 --pin-cc-api "${SECRET_ID}"
[ "$(secret_record .provisionedBy)" = "cc-api" ] || { echo "FAIL: #8241: --pin-cc-api did not hold the secret on Cloud Control" >&2; exit 1; }
[ "$(secret_record .physicalId)" = "${SECRET_ARN}" ] || { echo "FAIL: #8241: the switch replaced the secret" >&2; exit 1; }
[ "$(secret_value "${SECRET_ARN}")" = "${WOKB_SECRET}" ] || { echo "FAIL: #8241: the secret's value is not the declared SecretString after the switch" >&2; exit 1; }
echo "    OK: switched in place; the declared SecretString is the secret's value"

echo "==> #8241 (phase 7): SecretString -> GenerateSecretString, pinned to Cloud Control"
unset WOKB_SECRET
deploy_phase 3 --pin-cc-api "${SECRET_ID}"
[ "$(secret_record .provisionedBy)" = "cc-api" ] || { echo "FAIL: #8241: --pin-cc-api did not hold the secret on Cloud Control" >&2; exit 1; }
[ "$(secret_record .physicalId)" = "${SECRET_ARN}" ] || { echo "FAIL: #8241: the switch back replaced the secret" >&2; exit 1; }
GENERATED_1=$(secret_value "${SECRET_ARN}")
[ -n "${GENERATED_1}" ] && [ "${GENERATED_1}" != "None" ] || { echo "FAIL: #8241: no value after switching back" >&2; exit 1; }
[ "${#GENERATED_1}" -eq 24 ] || { echo "FAIL: #8241: the value after switching back is ${#GENERATED_1} characters, expected a generated 24" >&2; exit 1; }
[ "${GENERATED_1}" != "${GENERATED_0}" ] || { echo "FAIL: #8241: switching back restored the first generated value instead of generating" >&2; exit 1; }
echo "    OK: switched back in place; a new value was generated"

echo "==> Destroy"
WOKB_PHASE=3 node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

for probe in "memorydb describe-users --user-name ${MDB_USER}" "elasticache describe-users --user-id ${EC_USER}"; do
  GONE=""
  for _ in $(seq 1 36); do
    # shellcheck disable=SC2086
    if gone_probe aws ${probe} --region "${REGION}"; then GONE=1; break; fi
    sleep 5
  done
  [ -n "${GONE}" ] || { echo "FAIL: ${probe} still finds the user after destroy" >&2; exit 1; }
done
# A force-deleted secret stays describable for a few seconds.
GONE=""
for _ in $(seq 1 12); do
  if gone_probe aws secretsmanager describe-secret --secret-id "${SECRET_ARN}" --region "${REGION}"; then GONE=1; break; fi
  sleep 5
done
[ -n "${GONE}" ] || { echo "FAIL: secret ${SECRET_ARN} survived destroy" >&2; exit 1; }
if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"; then
  echo "FAIL: state remains after destroy" >&2
  exit 1
fi
assert_gone "firewall domain list ${FDL_ID} survived destroy" aws route53resolver get-firewall-domain-list \
  --firewall-domain-list-id "${FDL_ID}" --region "${REGION}"
echo "    OK: both users, the domain list and state gone"
trap - EXIT INT TERM
cleanup
# Must run AFTER cleanup: its `aws s3 rm` of each key writes a delete marker.
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "cc-write-only-kept-beside state teardown"
echo ""
echo "==> cc-write-only-kept-beside test passed"
