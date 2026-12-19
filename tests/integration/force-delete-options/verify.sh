#!/usr/bin/env bash
# verify.sh -- cdkd write-only force / pending-window delete options integ
# (issue #7515). Cloud Control DeleteResource sends only the identifier, so a
# report group holding reports (DeleteReports), a recently used Location API
# key (ForceDelete) failed every destroy, and a KMS replica key was scheduled
# for 30 days instead of its declared PendingWindowInDays. Issue #8640: the
# same for a KMS key and an ECR repository (EmptyOnDelete) recorded as cc-api,
# whose sticky exemption never sends a delete back to the SDK provider.
# Phases: create the primary multi-Region key (another region) -> deploy ->
# move the KMS key and the ECR repository onto Cloud Control
# (--recreate-via-cc-api) -> run a build into the report group, use the API
# key and push an image into the repository, proving the premises (a plain
# DeleteReportGroup and DeleteRepository are refused) -> destroy -> everything
# gone, both keys pending deletion within their declared 7 days. Issue #8651:
# SdkKey, on the SDK route and declaring no window, is scheduled for
# CloudFormation's 30-day default (cdkd used to send 7). Issue #8667:
# TagRepo, opted in by CDK's `autoDeleteImages` tag alone, moved onto Cloud
# Control too and holding an image, must be force-deleted as the SDK delete
# does (its Cloud Control delete was refused, the repository not empty).
# CcTableBucket, moved onto Cloud Control, gets a namespace and table from
# outside the stack and is re-created under --force-stateful-recreation
# back onto the SDK provider (Phase 1c): its Cloud Control delete must
# empty it, as the SDK delete does.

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
# Every AWS::KMS::Key id this run created (the SDK one the recreate replaces,
# the Cloud Control one, and SdkKey).
CC_KEY_IDS=""
SCRATCH=""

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
  aws ecr delete-repository --repository-name "${P}-repo" --force --region "${REGION}" >/dev/null 2>&1
  aws ecr delete-repository --repository-name "${P}-tag-repo" --force --region "${REGION}" >/dev/null 2>&1
  TB="arn:aws:s3tables:${REGION}:${ACCOUNT:-0}:bucket/${P}-tb"
  aws s3tables delete-table --table-bucket-arn "${TB}" --namespace cdkd_oob_8667 --name t --region "${REGION}" >/dev/null 2>&1
  aws s3tables delete-namespace --table-bucket-arn "${TB}" --namespace cdkd_oob_8667 --region "${REGION}" >/dev/null 2>&1
  aws s3tables delete-table-bucket --table-bucket-arn "${TB}" --region "${REGION}" >/dev/null 2>&1
  for kid in ${CC_KEY_IDS}; do
    aws kms schedule-key-deletion --key-id "${kid}" --pending-window-in-days 7 --region "${REGION}" >/dev/null 2>&1
  done
  CC_KEY_IDS=""
  [ -z "${SCRATCH}" ] || rm -rf "${SCRATCH}"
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

echo "==> Phase 1b: Move the KMS key and the ECR repository onto Cloud Control (#8640)"
CC_KEY_IDS="$(record_field CcKey '.physicalId')"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes \
  --recreate-via-cc-api CcKey --recreate-via-cc-api Repo --recreate-via-cc-api TagRepo \
  --recreate-via-cc-api CcTableBucket --force-stateful-recreation
CC_KEY_ID=$(record_field CcKey '.physicalId')
CC_KEY_IDS="${CC_KEY_IDS} ${CC_KEY_ID}"
for id in CcKey Repo TagRepo CcTableBucket; do
  BY=$(record_field "${id}" '.provisionedBy')
  [ "${BY}" = "cc-api" ] || { echo "FAIL: premise: ${id} is provisioned by '${BY}' after --recreate-via-cc-api, not Cloud Control (the #8640 route)" >&2; exit 1; }
done
[ "$(record_field CcKey '.properties.PendingWindowInDays')" = "7" ] || { echo "FAIL: premise: CcKey PendingWindowInDays not recorded" >&2; exit 1; }
[ "$(record_field Repo '.properties.EmptyOnDelete')" = "true" ] || { echo "FAIL: premise: Repo EmptyOnDelete not recorded" >&2; exit 1; }
[ "$(record_field TagRepo '.properties.EmptyOnDelete')" = "<absent>" ] || { echo "FAIL: premise: TagRepo records an EmptyOnDelete" >&2; exit 1; }
[ "$(record_field TagRepo '.properties.Tags | map(select(.Key == "aws-cdk:auto-delete-images"))[0].Value')" = "true" ] \
  || { echo "FAIL: premise: TagRepo does not record the autoDeleteImages tag" >&2; exit 1; }
echo "    OK: CcKey (${CC_KEY_ID}) and Repo are recorded cc-api with their delete parameters"
SDK_KEY_ID=$(record_field SdkKey '.physicalId')
CC_KEY_IDS="${CC_KEY_IDS} ${SDK_KEY_ID}"
[ "$(record_field SdkKey '.provisionedBy')" = "sdk" ] || { echo "FAIL: premise: SdkKey is provisioned by '$(record_field SdkKey '.provisionedBy')', not the SDK provider (the #8651 route)" >&2; exit 1; }
[ "$(record_field SdkKey '.properties.PendingWindowInDays')" = "<absent>" ] || { echo "FAIL: premise: SdkKey records a PendingWindowInDays" >&2; exit 1; }
echo "    OK: SdkKey (${SDK_KEY_ID}) is recorded sdk with no PendingWindowInDays"

echo "==> Phase 1c: a Cloud Control table bucket is emptied on a consented re-create (#8667)"
TB_ARN=$(record_field CcTableBucket '.physicalId')
case "${TB_ARN}" in arn:*:s3tables:*:bucket/${P}-tb) ;; *) echo "FAIL: premise: CcTableBucket records '${TB_ARN}', not its ARN" >&2; exit 1 ;; esac
aws s3tables create-namespace --table-bucket-arn "${TB_ARN}" --namespace cdkd_oob_8667 --region "${REGION}" >/dev/null
aws s3tables create-table --table-bucket-arn "${TB_ARN}" --namespace cdkd_oob_8667 --name t \
  --format ICEBERG --region "${REGION}" >/dev/null
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes \
  --pin-cc-api CcKey --pin-cc-api Repo --pin-cc-api TagRepo \
  --recreate-via-sdk-provider CcTableBucket --force-stateful-recreation || {
  echo "FAIL: the re-create of the Cloud Control table bucket holding cdkd_oob_8667.t failed (#8667: its delete did not empty it)" >&2
  exit 1
}
# Back on the SDK provider (a --recreate-via-cc-api of a cc-api record is a
# refused no-op); the old copy's delete was Cloud Control's.
case "$(record_field CcTableBucket '.provisionedBy')" in sdk | "<absent>") ;; *) echo "FAIL: premise: CcTableBucket is not back on the SDK provider" >&2; exit 1 ;; esac
assert_gone "namespace cdkd_oob_8667 is still in ${P}-tb after its consented re-create (#8667)" \
  aws s3tables get-namespace --table-bucket-arn "$(record_field CcTableBucket '.physicalId')" --namespace cdkd_oob_8667 --region "${REGION}"
echo "    OK: the Cloud Control table bucket was emptied and re-created"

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

# One image (a config blob and one layer, uploaded through the ECR API).
SCRATCH=$(mktemp -d)
echo hi >"${SCRATCH}/f.txt"
tar -czf "${SCRATCH}/layer.tgz" -C "${SCRATCH}" f.txt
upload_blob() { # usage: upload_blob <repository> <file>; prints "<digest> <size>"
  local repo="$1" f="$2" dig size up
  dig="sha256:$(shasum -a 256 "${f}" | cut -d' ' -f1)"
  size=$(wc -c <"${f}" | tr -d ' ')
  up=$(aws ecr initiate-layer-upload --repository-name "${repo}" --region "${REGION}" --query uploadId --output text)
  aws ecr upload-layer-part --repository-name "${repo}" --region "${REGION}" --upload-id "${up}" \
    --part-first-byte 0 --part-last-byte $((size - 1)) --layer-part-blob "fileb://${f}" >/dev/null
  aws ecr complete-layer-upload --repository-name "${repo}" --region "${REGION}" --upload-id "${up}" \
    --layer-digests "${dig}" >/dev/null
  echo "${dig} ${size}"
}
DIFF_ID="sha256:$(gunzip -c "${SCRATCH}/layer.tgz" | shasum -a 256 | cut -d' ' -f1)"
printf '{"architecture":"amd64","os":"linux","rootfs":{"type":"layers","diff_ids":["%s"]},"config":{}}' \
  "${DIFF_ID}" >"${SCRATCH}/config.json"
# go-to-k/cdkd#8667: the same image in TagRepo.
for repo in "${P}-repo" "${P}-tag-repo"; do
  read -r LAYER_DIGEST LAYER_SIZE < <(upload_blob "${repo}" "${SCRATCH}/layer.tgz")
  read -r CONFIG_DIGEST CONFIG_SIZE < <(upload_blob "${repo}" "${SCRATCH}/config.json")
  printf '{"schemaVersion":2,"mediaType":"application/vnd.oci.image.manifest.v1+json","config":{"mediaType":"application/vnd.oci.image.config.v1+json","digest":"%s","size":%s},"layers":[{"mediaType":"application/vnd.oci.image.layer.v1.tar+gzip","digest":"%s","size":%s}]}' \
    "${CONFIG_DIGEST}" "${CONFIG_SIZE}" "${LAYER_DIGEST}" "${LAYER_SIZE}" >"${SCRATCH}/manifest.json"
  aws ecr put-image --repository-name "${repo}" --region "${REGION}" --image-tag v1 \
    --image-manifest "file://${SCRATCH}/manifest.json" >/dev/null
  if PREMISE=$(aws ecr delete-repository --repository-name "${repo}" --region "${REGION}" 2>&1); then
    echo "FAIL: premise: a DeleteRepository without force succeeded on ${repo}, which holds an image" >&2
    exit 1
  fi
  grep -q 'RepositoryNotEmptyException' <<<"${PREMISE}" || { echo "FAIL: premise: unexpected refusal: ${PREMISE}" >&2; exit 1; }
done
echo "    OK: premise holds -- a plain delete of either image-holding repository is refused"

echo "==> Phase 3: Destroy"
# The exit code is checked after the #8640 assertions, so a refused repository
# delete still reports which delete parameter was dropped (and the key's window).
DESTROY_RC=0
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force || DESTROY_RC=$?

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
# go-to-k/cdkd#8640: the cc-api key and repository, each checked before either fails the run.
FAILS=0
if ! gone_probe aws ecr describe-repositories --repository-names "${P}-repo" --region "${REGION}"; then
  echo "FAIL: ECR repository ${P}-repo still exists after destroy (EmptyOnDelete dropped)" >&2
  FAILS=$((FAILS + 1))
fi
if ! gone_probe aws s3tables get-table-bucket --table-bucket-arn "arn:aws:s3tables:${REGION}:${ACCOUNT}:bucket/${P}-tb" --region "${REGION}"; then
  echo "FAIL: table bucket ${P}-tb still exists after destroy" >&2
  FAILS=$((FAILS + 1))
fi
if ! gone_probe aws ecr describe-repositories --repository-names "${P}-tag-repo" --region "${REGION}"; then
  echo "FAIL: ECR repository ${P}-tag-repo still exists after destroy (the autoDeleteImages tag ignored on Cloud Control, #8667)" >&2
  FAILS=$((FAILS + 1))
fi
STATE=$(aws kms describe-key --key-id "${CC_KEY_ID}" --region "${REGION}" --query 'KeyMetadata.KeyState' --output text)
if [ "${STATE}" != "PendingDeletion" ]; then
  echo "FAIL: key ${CC_KEY_ID} is '${STATE}' after destroy" >&2
  FAILS=$((FAILS + 1))
else
  DUE=$(aws kms describe-key --key-id "${CC_KEY_ID}" --region "${REGION}" --query 'KeyMetadata.DeletionDate' --output text)
  DAYS=$(node -e 'console.log(Math.round((Date.parse(process.argv[1]) - Date.now()) / 86400000))' "${DUE}")
  if [ "${DAYS}" -gt 8 ]; then
    echo "FAIL: the cc-api key is due in ${DAYS} days, not the declared 7 (PendingWindowInDays dropped)" >&2
    FAILS=$((FAILS + 1))
  fi
fi
# go-to-k/cdkd#8651: CloudFormation's default window for an undeclared one.
STATE=$(aws kms describe-key --key-id "${SDK_KEY_ID}" --region "${REGION}" --query 'KeyMetadata.KeyState' --output text)
if [ "${STATE}" != "PendingDeletion" ]; then
  echo "FAIL: SdkKey ${SDK_KEY_ID} is '${STATE}' after destroy" >&2
  FAILS=$((FAILS + 1))
else
  DUE=$(aws kms describe-key --key-id "${SDK_KEY_ID}" --region "${REGION}" --query 'KeyMetadata.DeletionDate' --output text)
  SDK_DAYS=$(node -e 'console.log(Math.round((Date.parse(process.argv[1]) - Date.now()) / 86400000))' "${DUE}")
  if [ "${SDK_DAYS}" -lt 29 ]; then
    echo "FAIL: SdkKey (no PendingWindowInDays) is due in ${SDK_DAYS} days, not CloudFormation's 30-day default (#8651)" >&2
    FAILS=$((FAILS + 1))
  fi
fi
[ "${FAILS}" -eq 0 ] || exit 1
[ "${DESTROY_RC}" -eq 0 ] || { echo "FAIL: destroy exited ${DESTROY_RC}" >&2; exit 1; }
echo "    OK: cc-api repository gone; cc-api key pending deletion in ${DAYS} days; SdkKey in ${SDK_DAYS} days"
APPS=$(aws appconfig list-applications --region "${REGION}" --query "Items[?Name=='${P}-app'].Id" --output text)
[ -z "${APPS}" ] || { echo "FAIL: AppConfig application ${APPS} still exists after destroy" >&2; exit 1; }
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: AppConfig application and state gone"

echo "[verify] PASS -- used report group, API key and image-holding repository destroyed; replica and cc-api key scheduled for their declared window, an undeclared one for 30 days"
