#!/usr/bin/env bash

set -euo pipefail

# The first-arg guard stops a missing assert_gone description passing silently: "command not
# found" matches not-found.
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
# shellcheck source=../revert-identity.sh
. ../revert-identity.sh

STACK="CdkdEcrScanningExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
REPO="cdkdecrscanningexample-repo"
KEEP_REPO="cdkdecrscanningexample-keep"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
WORK_DIR=""

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  aws ecr delete-repository --repository-name "${REPO}" --force --region "${REGION}" >/dev/null 2>&1 || true
  aws ecr delete-repository --repository-name "${KEEP_REPO}" --force --region "${REGION}" >/dev/null 2>&1 || true
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  if [ -n "${WORK_DIR:-}" ]; then rm -rf "${WORK_DIR}"; fi
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then echo "FAIL: STATE_BUCKET required" >&2; exit 1; fi
if [ ! -f "${LOCAL_DIST}" ]; then echo "FAIL: build dist first" >&2; exit 1; fi

echo "==> Installing fixture deps"
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"
cleanup
WORK_DIR="$(mktemp -d)"

scan_on_push() { # usage: scan_on_push [repository name, default REPO]
  aws ecr describe-repositories --repository-names "${1:-${REPO}}" --region "${REGION}" \
    --query 'repositories[0].imageScanningConfiguration.scanOnPush' --output text
}

tag_mutability() { # usage: tag_mutability [repository name, default REPO]
  aws ecr describe-repositories --repository-names "${1:-${REPO}}" --region "${REGION}" \
    --query 'repositories[0].imageTagMutability' --output text
}

# AWS does not preserve list order on readback, so sort before comparing.
exclusion_filter_patterns() { # usage: exclusion_filter_patterns [repository name, default REPO]
  aws ecr describe-repositories --repository-names "${1:-${REPO}}" --region "${REGION}" \
    --query "join(' ', sort(repositories[0].imageTagMutabilityExclusionFilters[].filter || \`[]\`))" \
    --output text
}

exclusion_filter_types() {
  aws ecr describe-repositories --repository-names "${REPO}" --region "${REGION}" \
    --query "join(' ', sort(repositories[0].imageTagMutabilityExclusionFilters[].filterType || \`[]\`))" \
    --output text
}

repo_arn() { # usage: repo_arn [repository name, default REPO]
  aws ecr describe-repositories --repository-names "${1:-${REPO}}" --region "${REGION}" \
    --query 'repositories[0].repositoryArn' --output text
}
tag_value() { # usage: tag_value <key> [repository name, default REPO]
  local key="$1"
  aws ecr list-tags-for-resource --resource-arn "$(repo_arn "${2:-${REPO}}")" --region "${REGION}" \
    --query "tags[?Key=='${key}'] | [0].Value" --output text
}
user_tag_count() {
  aws ecr list-tags-for-resource --resource-arn "$(repo_arn)" --region "${REGION}" \
    --query "length(tags[?!starts_with(Key, 'aws:')] || \`[]\`)" --output text
}

policy_actions() {
  aws ecr get-repository-policy --repository-name "${REPO}" --region "${REGION}" \
    --query policyText --output text |
    jq -r '[.Statement | if type == "array" then .[] else . end | select(.Sid == "CdkdIntegPull")
      | .Action | if type == "array" then .[] else . end] | sort | join(" ")'
}

repo_logical_id() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - |
    jq -r --arg repo "${REPO}" '[.resources | to_entries[]
      | select(.value.resourceType == "AWS::ECR::Repository" and .value.physicalId == $repo) | .key]
      | if length == 1 then .[0] else error("expected one repository record, got \(length)") end'
}

state_physical_id() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r --arg lid "${REPO_LID}" '.resources[$lid].physicalId // empty'
}
aws_repo_identity() {
  aws ecr describe-repositories --repository-names "${REPO}" --region "${REGION}" \
    --query 'repositories[0].[repositoryArn, createdAt]' --output text
}

valid_identity() {
  local arn="${1%%$'\t'*}" created="${1#*$'\t'}"
  [[ "${arn}" == arn:aws*:ecr:*:repository/"${REPO}" ]] && [ "${created}" != "$1" ] &&
    [ -n "${created}" ] && [ "${created}" != "None" ]
}

run_drift() { # usage: run_drift <json file>
  local rc
  set +e
  node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
    --json >"$1" 2>"$1.err"
  rc=$?
  set -e
  echo "${rc}"
}

repo_drift_paths() { # usage: repo_drift_paths <json file>
  jq -r --arg lid "${REPO_LID}" \
    '[.[] | .drifted[]? | select(.logicalId == $lid) | .changes[]? | .path] | unique | .[]' "$1"
}

read_repo_paths() { # usage: read_repo_paths <label> <json file> <rc>
  local paths
  if [ "$3" != "0" ] && [ "$3" != "1" ]; then
    echo "FAIL: $1: drift exited $3, expected 0 or 1" >&2
    cat "$2" "$2.err" >&2
    exit 1
  fi
  if ! jq -e 'type == "array" and length > 0' "$2" >/dev/null 2>&1; then
    echo "FAIL: $1: drift --json did not print a non-empty array (rc $3)" >&2
    cat "$2" "$2.err" >&2
    exit 1
  fi
  if ! jq -e --arg lid "${REPO_LID}" \
    '([.[] | (.clean[]?, .drifted[]?) | select(.logicalId == $lid)] | length == 1)
      and ([.[] | .notCompared[]? | select(.logicalId == $lid)] | length == 0)' "$2" >/dev/null; then
    echo "FAIL: $1: ${REPO_LID} is not listed once under clean / drifted (not compared?)" >&2
    cat "$2" "$2.err" >&2
    exit 1
  fi
  paths="$(repo_drift_paths "$2")" || {
    echo "FAIL: $1: drift --json is not readable (rc $3)" >&2
    cat "$2" "$2.err" >&2
    exit 1
  }
  printf '%s' "${paths}"
}

assert_no_policy_keys() { # usage: assert_no_policy_keys <label> <paths>
  local hits others
  hits="$(grep -E '^(RepositoryPolicyText|EmptyOnDelete)(\.|$)' <<<"$2" || true)"
  others="$(grep -vE '^(RepositoryPolicyText|EmptyOnDelete)(\.|$)' <<<"$2" || true)"
  if [ -n "${others}" ]; then
    echo "    NOTE: $1: other drifted repository paths: [${others//$'\n'/, }]"
  fi
  if [ -n "${hits}" ]; then
    echo "FAIL: $1: drift reported [${hits//$'\n'/, }] on a repository policy nobody changed (issue #6631)" >&2
    exit 1
  fi
}

assert_policy_reported() { # usage: assert_policy_reported <label> <json file> <rc>
  local paths
  paths="$(read_repo_paths "$1" "$2" "$3")"
  if ! grep -qE '^RepositoryPolicyText(\.|$)' <<<"${paths}"; then
    echo "FAIL: $1: drift did not report the out-of-band repository policy change; repository paths [${paths//$'\n'/, }] (issue #6631)" >&2
    cat "$2" >&2
    exit 1
  fi
  if [ "$3" != "1" ]; then
    echo "FAIL: $1: drift exited $3 with the policy drift reported, expected 1" >&2
    exit 1
  fi
}

echo "==> Phase 1: deploy ECR repo with imageScanOnPush=true"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

SOP1="$(scan_on_push)"
echo "    scanOnPush (Phase 1): ${SOP1}"
[ "${SOP1}" = "True" ] || { echo "FAIL: expected scanOnPush=true to reach AWS, got '${SOP1}'" >&2; exit 1; }
echo "    scanOnPush=true reached AWS"

ENC1="$(aws ecr describe-repositories --repository-names "${REPO}" --region "${REGION}" \
  --query 'repositories[0].encryptionConfiguration.encryptionType' --output text)"
echo "    encryptionType (Phase 1): ${ENC1}"
[ "${ENC1}" = "KMS" ] || { echo "FAIL: expected encryptionType=KMS to reach AWS, got '${ENC1}'" >&2; exit 1; }
KMSKEY1="$(aws ecr describe-repositories --repository-names "${REPO}" --region "${REGION}" \
  --query 'repositories[0].encryptionConfiguration.kmsKey' --output text)"
case "${KMSKEY1}" in
  arn:aws:kms:*) ;;
  *) echo "FAIL: expected a KMS key ARN in encryptionConfiguration.kmsKey, got '${KMSKEY1}'" >&2; exit 1 ;;
esac
echo "    encryptionType=KMS + kmsKey reached AWS"

ENVTAG1="$(tag_value env)"
TEAMTAG1="$(tag_value team)"
echo "    tags (Phase 1): env=${ENVTAG1} team=${TEAMTAG1}"
[ "${ENVTAG1}" = "dev" ] || { echo "FAIL: expected env=dev on create, got '${ENVTAG1}'" >&2; exit 1; }
[ "${TEAMTAG1}" = "platform" ] || { echo "FAIL: expected team=platform on create, got '${TEAMTAG1}'" >&2; exit 1; }
echo "    both tags reached AWS on create"

MUT1="$(tag_mutability)"
FILTERS1="$(exclusion_filter_patterns)"
FTYPES1="$(exclusion_filter_types)"
echo "    mutability (Phase 1): ${MUT1} filters=[${FILTERS1}] types=[${FTYPES1}]"
[ "${MUT1}" = "IMMUTABLE_WITH_EXCLUSION" ] || { echo "FAIL: expected imageTagMutability=IMMUTABLE_WITH_EXCLUSION, got '${MUT1}'" >&2; exit 1; }
[ "${FILTERS1}" = "dev-*" ] || { echo "FAIL: expected exclusion filter 'dev-*' on create, got '${FILTERS1}'" >&2; exit 1; }
[ "${FTYPES1}" = "WILDCARD" ] || { echo "FAIL: expected filterType WILDCARD on create, got '${FTYPES1}'" >&2; exit 1; }
echo "    exclusion filters reached AWS on create"

KSOP1="$(scan_on_push "${KEEP_REPO}")"
KMUT1="$(tag_mutability "${KEEP_REPO}")"
KFILT1="$(exclusion_filter_patterns "${KEEP_REPO}")"
KTAG1="$(tag_value keep "${KEEP_REPO}")"
echo "    KeepRepo (Phase 1): scanOnPush=${KSOP1} mutability=${KMUT1} filters=[${KFILT1}] keep=${KTAG1}"
[ "${KSOP1}" = "True" ] && [ "${KMUT1}" = "IMMUTABLE_WITH_EXCLUSION" ] && [ "${KFILT1}" = "keep-*" ] && [ "${KTAG1}" = "v1" ] ||
  { echo "FAIL: KeepRepo Phase 1 premise: expected scanOnPush=True, IMMUTABLE_WITH_EXCLUSION, filters [keep-*], keep=v1" >&2; exit 1; }

echo "==> Phase 2: re-deploy with imageScanOnPush=false (UPDATE)"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

SOP2="$(scan_on_push)"
echo "    scanOnPush (Phase 2): ${SOP2}"
[ "${SOP2}" = "False" ] || { echo "FAIL: expected scanOnPush=false after update, got '${SOP2}'" >&2; exit 1; }
echo "    scanOnPush=false reached AWS"

ENVTAG2="$(tag_value env)"
TEAMTAG2="$(tag_value team)"
UTC2="$(user_tag_count)"
echo "    tags (Phase 2): env=${ENVTAG2} team=${TEAMTAG2} user_tag_count=${UTC2}"
[ "${ENVTAG2}" = "prod" ] || { echo "FAIL: expected env=prod after update, got '${ENVTAG2}'" >&2; exit 1; }
[ "${TEAMTAG2}" = "None" ] || { echo "FAIL: expected team tag to be UNTAGGED after update, still present as '${TEAMTAG2}'" >&2; exit 1; }
[ "${UTC2}" = "1" ] || { echo "FAIL: expected exactly 1 user tag after update (env only), got '${UTC2}'" >&2; exit 1; }
echo "    removed tag untagged + changed tag updated on AWS"

MUT2="$(tag_mutability)"
FILTERS2="$(exclusion_filter_patterns)"
FTYPES2="$(exclusion_filter_types)"
echo "    mutability (Phase 2): ${MUT2} filters=[${FILTERS2}] types=[${FTYPES2}]"
[ "${MUT2}" = "IMMUTABLE_WITH_EXCLUSION" ] || { echo "FAIL: expected imageTagMutability to stay IMMUTABLE_WITH_EXCLUSION, got '${MUT2}'" >&2; exit 1; }
[ "${FILTERS2}" = "hotfix-* release-v*" ] || { echo "FAIL: expected the changed exclusion filters 'hotfix-* release-v*' after a filters-only update, got '${FILTERS2}'" >&2; exit 1; }
[ "${FTYPES2}" = "WILDCARD WILDCARD" ] || { echo "FAIL: expected both filters to carry filterType WILDCARD after update, got '${FTYPES2}'" >&2; exit 1; }
echo "    filters-only update reached AWS"

KTAG2="$(tag_value keep "${KEEP_REPO}")"
[ "${KTAG2}" = "v2" ] || { echo "FAIL: Phase 2k premise: KeepRepo's companion tag change did not apply (keep=${KTAG2}), so the update never ran" >&2; exit 1; }
assert_keep_repo_kept() { # usage: assert_keep_repo_kept <label>
  local sop mut filt
  sop="$(scan_on_push "${KEEP_REPO}")"
  mut="$(tag_mutability "${KEEP_REPO}")"
  filt="$(exclusion_filter_patterns "${KEEP_REPO}")"
  echo "    KeepRepo ($1): scanOnPush=${sop} mutability=${mut} filters=[${filt}]"
  [ "${sop}" = "True" ] || { echo "FAIL: $1: KeepRepo scanOnPush is ${sop}, expected True kept (CloudFormation parity, #7538)" >&2; exit 1; }
  [ "${mut}" = "IMMUTABLE_WITH_EXCLUSION" ] || { echo "FAIL: $1: KeepRepo imageTagMutability is ${mut}, expected IMMUTABLE_WITH_EXCLUSION kept (CloudFormation parity, #7538)" >&2; exit 1; }
  [ "${filt}" = "keep-*" ] || { echo "FAIL: $1: KeepRepo exclusion filters are [${filt}], expected [keep-*] kept (#7538)" >&2; exit 1; }
}
assert_keep_repo_kept "Phase 2k"
echo "    removed scan / mutability / filters kept, as CloudFormation does"

echo "==> Phase 2r: declare scanOnPush false + MUTABLE on KeepRepo beside a queue SQS refuses (expect a rollback)"
DEPLOY_2R_LOG="${WORK_DIR}/deploy2r.log"
if CDKD_TEST_UPDATE=true CDKD_TEST_KEEP_ROLLBACK=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --verbose >"${DEPLOY_2R_LOG}" 2>&1; then
  echo "FAIL: the deploy with the refused queue succeeded. Tail:" >&2
  tail -30 "${DEPLOY_2R_LOG}" >&2
  exit 1
fi
for needle in "Updated image scanning configuration for ${KEEP_REPO}" "Updated image tag mutability for ${KEEP_REPO}"; do
  N="$(grep -cF "${needle}" "${DEPLOY_2R_LOG}" || true)"
  [ "${N}" -ge 2 ] ||
    { echo "FAIL: Phase 2r: expected the forward and the rollback write '${needle}', saw ${N}. Tail:" >&2; tail -30 "${DEPLOY_2R_LOG}" >&2; exit 1; }
done
grep -iE "DoomedQueue.*(fail|error)|(fail|error).*DoomedQueue" "${DEPLOY_2R_LOG}" >/dev/null ||
  { echo "FAIL: Phase 2r: no failure line names DoomedQueue. Tail:" >&2; tail -30 "${DEPLOY_2R_LOG}" >&2; exit 1; }
grep -qiF "rollback completed" "${DEPLOY_2R_LOG}" ||
  { echo "FAIL: Phase 2r: the failed deploy did not report a completed rollback. Tail:" >&2; tail -30 "${DEPLOY_2R_LOG}" >&2; exit 1; }
if grep -qiE "Rollback completed with [0-9]+ failed|Rollback failed" "${DEPLOY_2R_LOG}"; then
  echo "FAIL: Phase 2r: the rollback reported failed operations. Tail:" >&2; tail -30 "${DEPLOY_2R_LOG}" >&2; exit 1
fi
assert_keep_repo_kept "Phase 2r"
echo "    rolled back to scanOnPush=True, IMMUTABLE_WITH_EXCLUSION + keep-*"

DECLARED_ACTIONS="ecr:BatchGetImage ecr:GetDownloadUrlForLayer"
ACTIONS0="$(policy_actions)"
[ "${ACTIONS0}" = "${DECLARED_ACTIONS}" ] || { echo "FAIL: Phase 3 premise: the live CdkdIntegPull actions are [${ACTIONS0}], expected [${DECLARED_ACTIONS}]" >&2; exit 1; }
REPO_LID="$(repo_logical_id)"
echo "    repository record ${REPO_LID}; live policy carries the declared actions"

echo "==> Phase 3a: the post-write capture recorded the repository policy"
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${WORK_DIR}/state3a.json" >/dev/null
OBS_SID="$(jq -r --arg lid "${REPO_LID}" \
  '.resources[$lid].observedProperties.RepositoryPolicyText.Statement
    | if type == "array" then .[0].Sid elif type == "object" then .Sid else "ABSENT" end' \
  "${WORK_DIR}/state3a.json")"
OBS_EOD="$(jq -r --arg lid "${REPO_LID}" \
  '.resources[$lid].observedProperties | has("EmptyOnDelete")' "${WORK_DIR}/state3a.json")"
[ "${OBS_SID}" = "CdkdIntegPull" ] || { echo "FAIL: Phase 3a: observedProperties.RepositoryPolicyText holds Sid '${OBS_SID}', expected CdkdIntegPull: the capture did not read the policy back (issue #6631)" >&2; exit 1; }
[ "${OBS_EOD}" = "false" ] || { echo "FAIL: Phase 3a: observedProperties records EmptyOnDelete ('${OBS_EOD}'), which AWS cannot report" >&2; exit 1; }
echo "    observed baseline holds the policy, and no EmptyOnDelete"

echo "==> Phase 3b: drift on the untouched repository"
RC3B="$(run_drift "${WORK_DIR}/drift3b.json")"
P3B="$(read_repo_paths "Phase 3b" "${WORK_DIR}/drift3b.json" "${RC3B}")"
assert_no_policy_keys "Phase 3b" "${P3B}"
echo "    no policy drift reported (rc ${RC3B})"

echo "==> Phase 3c: add an action to the policy out of band"
aws ecr get-repository-policy --repository-name "${REPO}" --region "${REGION}" \
  --query policyText --output text |
  jq -c '.Statement |= ((if type == "array" then . else [.] end) | map(if .Sid == "CdkdIntegPull"
    then .Action = ((if (.Action | type) == "array" then .Action else [.Action] end) + ["ecr:DescribeImages"])
    else . end))' >"${WORK_DIR}/oob-policy.json"
aws ecr set-repository-policy --repository-name "${REPO}" --region "${REGION}" \
  --policy-text "file://${WORK_DIR}/oob-policy.json" >/dev/null
ACTIONS3C="$(policy_actions)"
[ "${ACTIONS3C}" = "ecr:BatchGetImage ecr:DescribeImages ecr:GetDownloadUrlForLayer" ] || { echo "FAIL: Phase 3c premise: the out-of-band edit left actions [${ACTIONS3C}]" >&2; exit 1; }
RC3C="$(run_drift "${WORK_DIR}/drift3c.json")"
assert_policy_reported "Phase 3c" "${WORK_DIR}/drift3c.json" "${RC3C}"
echo "    the out-of-band policy change reported"

echo "==> Phase 3d: cdkd drift --revert restores the declared policy"
PID_BEFORE="$(state_physical_id)"
AWSID_BEFORE="$(aws_repo_identity)"
[ -n "${PID_BEFORE}" ] && valid_identity "${AWSID_BEFORE}" || { echo "FAIL: Phase 3d premise: empty identity before the revert (physicalId '${PID_BEFORE}', AWS '${AWSID_BEFORE}')" >&2; exit 1; }
revert_identity_snapshot "${WORK_DIR}/revert-ids-1-before" "${STACK}" "${REPO_LID}" || exit 1
REVERT3D_RC=0
node "${LOCAL_DIST}" drift "${STACK}" --revert -y --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  >"${WORK_DIR}/revert3d.log" 2>&1 || REVERT3D_RC=$?
cat "${WORK_DIR}/revert3d.log"
revert_identity_verify "${WORK_DIR}/revert-ids-1-before" "${WORK_DIR}/revert-ids-1-after" 1 "${WORK_DIR}/revert3d.log" || exit 1
[ "${REVERT3D_RC}" -eq 0 ] || { echo "FAIL: Phase 3d: drift --revert failed" >&2; cat "${WORK_DIR}/revert3d.log" >&2; exit 1; }
grep -qF "/${REPO_LID} (AWS::ECR::Repository): reverted" "${WORK_DIR}/revert3d.log" || { echo "FAIL: Phase 3d: the revert output has no 'reverted' line for ${REPO_LID}" >&2; exit 1; }
if grep -qiE 'replac|recreat|re-creat' "${WORK_DIR}/revert3d.log"; then
  echo "FAIL: Phase 3d: the revert output mentions a replacement / re-create" >&2
  grep -iE 'replac|recreat|re-creat' "${WORK_DIR}/revert3d.log" >&2
  exit 1
fi
PID_AFTER="$(state_physical_id)"
AWSID_AFTER="$(aws_repo_identity)"
[ -n "${PID_AFTER}" ] && valid_identity "${AWSID_AFTER}" || { echo "FAIL: Phase 3d: empty identity after the revert (physicalId '${PID_AFTER}', AWS '${AWSID_AFTER}')" >&2; exit 1; }
[ "${PID_AFTER}" = "${PID_BEFORE}" ] || { echo "FAIL: Phase 3d: the revert changed the state physicalId '${PID_BEFORE}' -> '${PID_AFTER}' (a replacement)" >&2; exit 1; }
[ "${AWSID_AFTER}" = "${AWSID_BEFORE}" ] || { echo "FAIL: Phase 3d: the revert changed the repository's ARN / createdAt '${AWSID_BEFORE}' -> '${AWSID_AFTER}' (deleted and re-created)" >&2; exit 1; }
echo "    revert kept the repository: physicalId ${PID_AFTER}, AWS identity unchanged"
ACTIONS3D="$(policy_actions)"
[ "${ACTIONS3D}" = "${DECLARED_ACTIONS}" ] || { echo "FAIL: Phase 3d: --revert left actions [${ACTIONS3D}], expected [${DECLARED_ACTIONS}] (issue #6631)" >&2; exit 1; }
RC3D="$(run_drift "${WORK_DIR}/drift3d.json")"
P3D="$(read_repo_paths "Phase 3d" "${WORK_DIR}/drift3d.json" "${RC3D}")"
assert_no_policy_keys "Phase 3d" "${P3D}"
echo "    declared actions restored; drift no longer reports the policy"

echo "==> Phase 3e: drift on the template-only baseline (observedProperties stripped)"
if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "cdkd/${STACK}/${REGION}/lock.json"; then
  echo "FAIL: Phase 3e: a lock is held on ${STACK}; the state rewrite needs none" >&2
  exit 1
fi
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${WORK_DIR}/state3e.json" >/dev/null
HAS_OBS="$(jq -r --arg lid "${REPO_LID}" '.resources[$lid] | has("observedProperties")' "${WORK_DIR}/state3e.json")"
[ "${HAS_OBS}" = "true" ] || { echo "FAIL: Phase 3e premise: ${REPO_LID} has no observedProperties to strip ('${HAS_OBS}')" >&2; exit 1; }
jq --arg lid "${REPO_LID}" 'del(.resources[$lid].observedProperties)' "${WORK_DIR}/state3e.json" >"${WORK_DIR}/stripped.json"
aws s3 cp "${WORK_DIR}/stripped.json" "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null
STRIPPED="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r --arg lid "${REPO_LID}" '.resources[$lid] | has("observedProperties")')"
[ "${STRIPPED}" = "false" ] || { echo "FAIL: Phase 3e: the rewritten record still has observedProperties ('${STRIPPED}')" >&2; exit 1; }
RC3E="$(run_drift "${WORK_DIR}/drift3e.json")"
P3E="$(read_repo_paths "Phase 3e" "${WORK_DIR}/drift3e.json" "${RC3E}")"
assert_no_policy_keys "Phase 3e" "${P3E}"
echo "    no policy or EmptyOnDelete drift on the template-only baseline (rc ${RC3E})"

echo "==> Phase 3f: delete the policy out of band (template-only baseline)"
aws ecr delete-repository-policy --repository-name "${REPO}" --region "${REGION}" >/dev/null
RC3F="$(run_drift "${WORK_DIR}/drift3f.json")"
assert_policy_reported "Phase 3f" "${WORK_DIR}/drift3f.json" "${RC3F}"
echo "    the deleted policy reported"

echo "==> Phase 4: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

assert_gone "repo ${REPO} still exists after destroy" aws ecr describe-repositories --repository-names "${REPO}" --region "${REGION}"
echo "    repo deleted"
assert_gone "repo ${KEEP_REPO} still exists after destroy" aws ecr describe-repositories --repository-names "${KEEP_REPO}" --region "${REGION}"
echo "    KeepRepo deleted"
assert_gone "state file still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    cdkd state removed"

echo "[verify] PASS — ECR scanOnPush (CFn->SDK casing) + tag add/change/untag on update + ImageTagMutabilityExclusionFilters on create and on a filters-only update reach AWS + the repository policy's drift (capture, report, revert, template-only baseline), KeepRepo's removed scan / mutability / filters kept and put back by a rollback (#7538), 4 phases passed"
