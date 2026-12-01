#!/usr/bin/env bash
# verify.sh -- cdkd write-only force / pending-window delete options integ
# (issue #7515). Cloud Control DeleteResource sends only the identifier, so a
# report group holding reports (DeleteReports), a recently used Location API
# key (ForceDelete) failed every destroy, and a KMS replica key was scheduled
# for 30 days instead of its declared PendingWindowInDays.
# Phases: create the primary multi-Region key (another region) -> deploy ->
# run a build into the report group and use the API key, proving the premise
# (a plain DeleteReportGroup is refused) -> destroy -> everything gone, the
# replica pending deletion within its declared 7 days.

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

STACK="CdkdForceDeleteOptionsExample"
REGION="${AWS_REGION:-us-east-1}"
# The replica's primary key lives in another region.
PRIMARY_REGION="us-west-2"
[ "${REGION}" != "${PRIMARY_REGION}" ] || PRIMARY_REGION="us-east-2"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
P="cdkd-fdo"
GROUP_ARN=""
LOCAL_DIST="${PWD}/../../../dist/cli.js"
PRIMARY_KEY_ARN=""

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  # Destroy reads the record; the template's primary ARN is a placeholder
  # when this run never created its key.
  if [ -x "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --force >/dev/null 2>&1
  fi
  if [ -x "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  # Best effort: what a failed destroy can leave, deleted directly.
  aws codebuild delete-report-group --arn "arn:aws:codebuild:${REGION}:${ACCOUNT:-0}:report-group/${P}-reports" \
    --delete-reports --region "${REGION}" >/dev/null 2>&1
  aws codebuild delete-project --name "${P}-project" --region "${REGION}" >/dev/null 2>&1
  aws location delete-key --key-name "${P}-key" --force-delete --region "${REGION}" >/dev/null 2>&1
  for id in $(aws appconfig list-applications --region "${REGION}" \
    --query "Items[?Name=='${P}-app'].Id" --output text 2>/dev/null); do
    for pid in $(aws appconfig list-configuration-profiles --application-id "${id}" --region "${REGION}" \
      --query 'Items[].Id' --output text 2>/dev/null); do
      aws appconfig delete-configuration-profile --application-id "${id}" --configuration-profile-id "${pid}" \
        --deletion-protection-check BYPASS --region "${REGION}" >/dev/null 2>&1
    done
    for eid in $(aws appconfig list-environments --application-id "${id}" --region "${REGION}" \
      --query 'Items[].Id' --output text 2>/dev/null); do
      aws appconfig delete-environment --application-id "${id}" --environment-id "${eid}" \
        --deletion-protection-check BYPASS --region "${REGION}" >/dev/null 2>&1
    done
    aws appconfig delete-application --application-id "${id}" --region "${REGION}" >/dev/null 2>&1
  done
  # A key pending deletion is the terminal state of a deleted key (7 days is
  # AWS's minimum); the replica is scheduled first, then its primary. The
  # primary carries the alias, so a run killed before its trap is found here.
  [ -n "${PRIMARY_KEY_ARN}" ] || PRIMARY_KEY_ARN=$(aws kms describe-key --key-id "alias/${P}-primary" \
    --region "${PRIMARY_REGION}" --query KeyMetadata.Arn --output text 2>/dev/null)
  if [ -n "${PRIMARY_KEY_ARN}" ] && [ "${PRIMARY_KEY_ARN}" != "None" ]; then
    KID="${PRIMARY_KEY_ARN##*/}"
    aws kms schedule-key-deletion --key-id "${KID}" --pending-window-in-days 7 --region "${REGION}" >/dev/null 2>&1
    aws kms schedule-key-deletion --key-id "${PRIMARY_KEY_ARN}" --pending-window-in-days 7 \
      --region "${PRIMARY_REGION}" >/dev/null 2>&1
  fi
  aws kms delete-alias --alias-name "alias/${P}-primary" --region "${PRIMARY_REGION}" >/dev/null 2>&1
  PRIMARY_KEY_ARN=""
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first (vp run build)" >&2; exit 1; }
[ -d node_modules ] || npm install
ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
echo "==> Pre-run cleanup"; cleanup

record_field() { # usage: record_field <logicalId> <jq path under the record>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r --arg id "$1" ".resources[\$id]$2 // \"<absent>\""
}
record_of_type() { # usage: record_of_type <type> <jq path under the record>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - |
    jq -r --arg t "$1" "[.resources[] | select(.resourceType == \$t)][0]$2 | tostring"
}

echo "==> Phase 0: Primary multi-Region key in ${PRIMARY_REGION}"
PRIMARY_KEY_ARN=$(aws kms create-key --multi-region --region "${PRIMARY_REGION}" \
  --description "cdkd integ force-delete-options primary (issue 7515)" --query KeyMetadata.Arn --output text)
[ -n "${PRIMARY_KEY_ARN}" ] || { echo "FAIL: no primary key" >&2; exit 1; }
aws kms create-alias --alias-name "alias/${P}-primary" --target-key-id "${PRIMARY_KEY_ARN##*/}" \
  --region "${PRIMARY_REGION}"
export PRIMARY_KEY_ARN

echo "==> Phase 1: Deploy"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

for t in AWS::CodeBuild::ReportGroup AWS::Location::APIKey AWS::KMS::ReplicaKey AWS::AppConfig::ConfigurationProfile; do
  BY=$(record_of_type "${t}" '.provisionedBy')
  [ "${BY}" = "cc-api" ] || { echo "FAIL: premise: ${t} is provisioned by '${BY}', not Cloud Control (the #7515 route)" >&2; exit 1; }
done
[ "$(record_of_type AWS::CodeBuild::ReportGroup '.properties.DeleteReports')" = "true" ] || { echo "FAIL: premise: DeleteReports not recorded" >&2; exit 1; }
[ "$(record_of_type AWS::Location::APIKey '.properties.ForceDelete')" = "true" ] || { echo "FAIL: premise: ForceDelete not recorded" >&2; exit 1; }
[ "$(record_of_type AWS::KMS::ReplicaKey '.properties.PendingWindowInDays')" = "7" ] || { echo "FAIL: premise: PendingWindowInDays not recorded" >&2; exit 1; }
GROUP_ARN=$(record_of_type AWS::CodeBuild::ReportGroup '.physicalId')
REPLICA_ID=$(record_of_type AWS::KMS::ReplicaKey '.physicalId')
echo "    OK: Cloud Control records carry DeleteReports, ForceDelete and PendingWindowInDays"

echo "==> Phase 2: Use the report group and the API key"
STATUS=""
for attempt in 1 2 3 4 5; do
  # The project role's grants propagate after the deploy: retry the build.
  BUILD=$(aws codebuild start-build --project-name "${P}-project" --region "${REGION}" --query build.id --output text) || BUILD=""
  STATUS="NOT_STARTED"
  for _ in $(seq 1 60); do
    [ -n "${BUILD}" ] || break
    STATUS=$(aws codebuild batch-get-builds --ids "${BUILD}" --region "${REGION}" --query 'builds[0].buildStatus' --output text)
    [ "${STATUS}" != "IN_PROGRESS" ] && break
    sleep 10
  done
  [ "${STATUS}" = "SUCCEEDED" ] && break
  echo "    build attempt ${attempt} ended ${STATUS}; retrying"
  sleep 30
done
[ "${STATUS}" = "SUCCEEDED" ] || { echo "FAIL: the build never succeeded (${STATUS})" >&2; exit 1; }
REPORTS=$(aws codebuild list-reports-for-report-group --report-group-arn "${GROUP_ARN}" --region "${REGION}" \
  --query 'reports' --output text)
[ -n "${REPORTS}" ] || { echo "FAIL: premise: the report group holds no report" >&2; exit 1; }
if PREMISE=$(aws codebuild delete-report-group --arn "${GROUP_ARN}" --region "${REGION}" 2>&1); then
  echo "FAIL: premise: a DeleteReportGroup without deleteReports succeeded on a group holding a report" >&2
  exit 1
fi
grep -q 'reports are deleted' <<<"${PREMISE}" || { echo "FAIL: premise: unexpected refusal: ${PREMISE}" >&2; exit 1; }
echo "    OK: premise holds -- a plain delete of the used report group is refused"
KEY=$(aws location describe-key --key-name "${P}-key" --region "${REGION}" --query Key --output text)
CODE=$(curl -s -o /dev/null -w '%{http_code}' "https://places.geo.${REGION}.amazonaws.com/v2/geocode?key=${KEY}" \
  -H 'Content-Type: application/json' -d '{"QueryText":"Seattle"}')
[ "${CODE}" = "200" ] || { echo "FAIL: premise: the API key call answered ${CODE}" >&2; exit 1; }
echo "    OK: the API key was used"

echo "==> Phase 3: Destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

N=$(aws codebuild batch-get-report-groups --report-group-arns "${GROUP_ARN}" --region "${REGION}" \
  --query 'reportGroups[].arn' --output text)
[ -z "${N}" ] || { echo "FAIL: report group ${GROUP_ARN} still exists after destroy" >&2; exit 1; }
assert_gone "API key ${P}-key still exists after destroy" aws location describe-key --key-name "${P}-key" --region "${REGION}"
STATE=$(aws kms describe-key --key-id "${REPLICA_ID}" --region "${REGION}" --query 'KeyMetadata.KeyState' --output text)
[ "${STATE}" = "PendingDeletion" ] || { echo "FAIL: replica ${REPLICA_ID} is '${STATE}' after destroy" >&2; exit 1; }
DUE=$(aws kms describe-key --key-id "${REPLICA_ID}" --region "${REGION}" --query 'KeyMetadata.DeletionDate' --output text)
DAYS=$(node -e 'console.log(Math.round((Date.parse(process.argv[1]) - Date.now()) / 86400000))' "${DUE}")
[ "${DAYS}" -le 8 ] || { echo "FAIL: the replica is due in ${DAYS} days, not the declared 7 (PendingWindowInDays dropped)" >&2; exit 1; }
echo "    OK: report group and API key gone; replica pending deletion in ${DAYS} days"
APPS=$(aws appconfig list-applications --region "${REGION}" --query "Items[?Name=='${P}-app'].Id" --output text)
[ -z "${APPS}" ] || { echo "FAIL: AppConfig application ${APPS} still exists after destroy" >&2; exit 1; }
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: AppConfig application and state gone"

echo "[verify] PASS -- used report group and API key destroyed; replica scheduled for its declared window"
