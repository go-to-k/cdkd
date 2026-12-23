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

STACK="CdkdCodeCommitExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
REPO="cdkdcodecommitexample-repo"
REPO_RENAMED="cdkdcodecommitexample-repo-renamed"
REPO_FRESH="cdkdcodecommitexample-repo-fresh"
TOPIC="cdkdcodecommitexample-triggers"
CLONE_URL_PARAM="/cdkdcodecommitexample/clone-url-http"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
DENY_ROLE="${STACK}-no-get"
DENY_POLICY_NAME="delete-without-get-repository"
DENY_ROLE_CREATED=""

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  aws codecommit delete-repository --repository-name "${REPO}" --region "${REGION}" >/dev/null 2>&1 || true
  aws codecommit delete-repository --repository-name "${REPO_RENAMED}" --region "${REGION}" >/dev/null 2>&1 || true
  aws codecommit delete-repository --repository-name "${REPO_FRESH}" --region "${REGION}" >/dev/null 2>&1 || true
  if [ -n "${DENY_ROLE_CREATED}" ]; then
    aws iam delete-role-policy --role-name "${DENY_ROLE}" --policy-name "${DENY_POLICY_NAME}" >/dev/null 2>&1 || true
    aws iam delete-role --role-name "${DENY_ROLE}" >/dev/null 2>&1 || true
  fi
  aws ssm delete-parameter --name "${CLONE_URL_PARAM}" --region "${REGION}" >/dev/null 2>&1 || true
  local acct
  acct="$(aws sts get-caller-identity --query Account --output text 2>/dev/null)"
  if [ -n "${acct}" ]; then
    aws sns delete-topic --topic-arn "arn:aws:sns:${REGION}:${acct}:${TOPIC}" --region "${REGION}" >/dev/null 2>&1 || true
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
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

repo_field() {
  local name="$1" field="$2"
  aws codecommit get-repository --repository-name "${name}" --region "${REGION}" \
    --query "repositoryMetadata.${field}" --output text
}

repo_arn() {
  repo_field "$1" "Arn"
}

tag_value() {
  local name="$1" key="$2"
  aws codecommit list-tags-for-resource --resource-arn "$(repo_arn "${name}")" --region "${REGION}" \
    --query "tags.\"${key}\"" --output text
}

echo "==> Phase 1: deploy CodeCommit repository"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

DESC1="$(repo_field "${REPO}" repositoryDescription)"
echo "    description (Phase 1): ${DESC1}"
[ "${DESC1}" = "initial description" ] || { echo "FAIL: expected 'initial description', got '${DESC1}'" >&2; exit 1; }

REPO_ID1="$(repo_field "${REPO}" repositoryId)"
echo "    repositoryId (Phase 1): ${REPO_ID1}"

ENVTAG1="$(tag_value "${REPO}" env)"
TEAMTAG1="$(tag_value "${REPO}" team)"
echo "    tags (Phase 1): env=${ENVTAG1} team=${TEAMTAG1}"
[ "${ENVTAG1}" = "dev" ] || { echo "FAIL: expected env=dev on create, got '${ENVTAG1}'" >&2; exit 1; }
[ "${TEAMTAG1}" = "platform" ] || { echo "FAIL: expected team=platform on create, got '${TEAMTAG1}'" >&2; exit 1; }
echo "    description + both tags reached AWS on create"

STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)"
OUT_ID="$(echo "${STATE_JSON}" | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{console.log(JSON.parse(d).outputs.RepositoryId??'')})")"
echo "    output RepositoryId: ${OUT_ID}"
[ "${OUT_ID}" = "${REPO_ID1}" ] || { echo "FAIL: Ref output '${OUT_ID}' != repositoryId '${REPO_ID1}' (Ref parity)" >&2; exit 1; }
case "${OUT_ID}" in
  "${REPO}") echo "FAIL: Ref output is the repository NAME, expected the GUID id" >&2; exit 1 ;;
esac
echo "    Ref resolves to the repository ID (CFn parity)"

PARAM_URL1="$(aws ssm get-parameter --name "${CLONE_URL_PARAM}" --region "${REGION}" --query Parameter.Value --output text)"
CLONE_URL1="$(repo_field "${REPO}" cloneUrlHttp)"
echo "    clone-URL reader (Phase 1): ${PARAM_URL1}"
[ "${PARAM_URL1}" = "${CLONE_URL1}" ] || { echo "FAIL: premise: the SSM reader holds '${PARAM_URL1}', expected the clone URL '${CLONE_URL1}'" >&2; exit 1; }

echo "==> Phase 1: assert the Code seed committed README.md (GetFile)"
if ! aws codecommit get-file --repository-name "${REPO}" --file-path README.md \
  --region "${REGION}" >/dev/null 2>&1; then
  echo "FAIL: seed file README.md not found in the repository (Code seed did not commit)" >&2; exit 1
fi
echo "    Code seed committed README.md on the initial commit"

echo "==> Phase 1: assert the Triggers entry applied (GetRepositoryTriggers)"
TRIGGER_NAME="$(aws codecommit get-repository-triggers --repository-name "${REPO}" \
  --region "${REGION}" --query 'triggers[0].name' --output text)"
echo "    trigger name: ${TRIGGER_NAME}"
[ "${TRIGGER_NAME}" = "commit-notify" ] || { echo "FAIL: expected trigger 'commit-notify', got '${TRIGGER_NAME}'" >&2; exit 1; }
echo "    Triggers entry applied via PutRepositoryTriggers"

echo "==> Phase 1b: drift is clean right after deploy (exit 0 expected)"
drift_rc=0
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" || drift_rc=$?
[ "${drift_rc}" -eq 0 ] || { echo "FAIL: expected zero drift after clean deploy, drift exited ${drift_rc}" >&2; exit 1; }
echo "    no drift on a freshly-deployed repository"

echo "==> Phase 1b: mutate the description on AWS, expect drift (exit 1 expected)"
aws codecommit update-repository-description --repository-name "${REPO}" \
  --repository-description "drifted out of band" --region "${REGION}"
drift_rc=0
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" || drift_rc=$?
[ "${drift_rc}" -eq 1 ] || { echo "FAIL: expected drift (exit 1) after out-of-band description change, drift exited ${drift_rc}" >&2; exit 1; }
echo "    out-of-band description change detected as drift"

echo "==> Phase 1b: revert the AWS-side description so state and AWS realign"
aws codecommit update-repository-description --repository-name "${REPO}" \
  --repository-description "initial description" --region "${REGION}"
drift_rc=0
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" || drift_rc=$?
[ "${drift_rc}" -eq 0 ] || { echo "FAIL: expected zero drift after reverting the description, drift exited ${drift_rc}" >&2; exit 1; }
echo "    drift clean again after revert"

echo "==> Phase 1b: change the trigger's events on AWS, expect Triggers drift (#6854)"
ORIG_TRIGGERS="$(aws codecommit get-repository-triggers --repository-name "${REPO}" \
  --region "${REGION}" --query 'triggers' --output json)"
[ "$(printf '%s' "${ORIG_TRIGGERS}" | jq -r '[.[].events[]] | join(",")')" = "all" ] || {
  echo "FAIL: #6854 premise: expected one trigger on event 'all', got ${ORIG_TRIGGERS}" >&2; exit 1; }
aws codecommit put-repository-triggers --repository-name "${REPO}" --region "${REGION}" \
  --triggers "$(printf '%s' "${ORIG_TRIGGERS}" | jq -c '[.[] | .events = ["createReference"]]')" >/dev/null
drift_rc=0
DRIFT_JSON="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json 2>/dev/null)" || drift_rc=$?
[ "${drift_rc}" -eq 1 ] || { echo "FAIL: expected drift (exit 1) after out-of-band trigger change, drift exited ${drift_rc}" >&2; exit 1; }
TRIGGER_DRIFT="$(printf '%s' "${DRIFT_JSON}" | jq '[.[].drifted[] | select(.type == "AWS::CodeCommit::Repository") | .changes[] | select(.path | test("^Triggers"))] | length')"
[ "${TRIGGER_DRIFT}" -ge 1 ] || { echo "FAIL: cdkd drift did not report Triggers after the out-of-band trigger change (#6854)" >&2; printf '%s' "${DRIFT_JSON}" | jq '.[].drifted' >&2; exit 1; }
echo "    out-of-band trigger change detected as Triggers drift"
aws codecommit put-repository-triggers --repository-name "${REPO}" --region "${REGION}" \
  --triggers "$(printf '%s' "${ORIG_TRIGGERS}" | jq -c '.')" >/dev/null
drift_rc=0
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" || drift_rc=$?
[ "${drift_rc}" -eq 0 ] || { echo "FAIL: expected zero drift after restoring the triggers, drift exited ${drift_rc}" >&2; exit 1; }
echo "    drift clean again after restoring the triggers"

echo "==> Phase 2: re-deploy with rename + description change + tag change/removal (UPDATE)"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

assert_gone "old repository name ${REPO} still exists after rename" aws codecommit get-repository --repository-name "${REPO}" --region "${REGION}"
REPO_ID2="$(repo_field "${REPO_RENAMED}" repositoryId)"
echo "    repositoryId (Phase 2): ${REPO_ID2}"
[ "${REPO_ID2}" = "${REPO_ID1}" ] || { echo "FAIL: repositoryId changed across rename ('${REPO_ID1}' -> '${REPO_ID2}') — repo was replaced, not renamed" >&2; exit 1; }
echo "    rename was in-place (repository ID survived)"

DESC2="$(repo_field "${REPO_RENAMED}" repositoryDescription)"
echo "    description (Phase 2): ${DESC2}"
[ "${DESC2}" = "updated description" ] || { echo "FAIL: expected 'updated description', got '${DESC2}'" >&2; exit 1; }

ENVTAG2="$(tag_value "${REPO_RENAMED}" env)"
TEAMTAG2="$(tag_value "${REPO_RENAMED}" team)"
echo "    tags (Phase 2): env=${ENVTAG2} team=${TEAMTAG2}"
[ "${ENVTAG2}" = "prod" ] || { echo "FAIL: expected env=prod after update, got '${ENVTAG2}'" >&2; exit 1; }
[ "${TEAMTAG2}" = "None" ] || { echo "FAIL: expected team tag to be UNTAGGED after update, still present as '${TEAMTAG2}'" >&2; exit 1; }
echo "    removed tag untagged + changed tag updated on AWS"

TRIGGERS2="$(aws codecommit get-repository-triggers --repository-name "${REPO_RENAMED}" \
  --region "${REGION}" --query 'sort(triggers[].name)' --output json | tr -d ' \n')"
echo "    triggers (Phase 2): ${TRIGGERS2}"
[ "${TRIGGERS2}" = '["branch-notify","commit-notify"]' ] || { echo "FAIL: expected triggers [branch-notify, commit-notify] after update, got ${TRIGGERS2}" >&2; exit 1; }
echo "    added trigger applied, kept trigger preserved (full-set PutRepositoryTriggers)"

PARAM_URL2="$(aws ssm get-parameter --name "${CLONE_URL_PARAM}" --region "${REGION}" --query Parameter.Value --output text)"
CLONE_URL2="$(repo_field "${REPO_RENAMED}" cloneUrlHttp)"
echo "    clone-URL reader (Phase 2): ${PARAM_URL2}"
[ "${CLONE_URL2}" != "${CLONE_URL1}" ] || { echo "FAIL: premise: the rename did not change the clone URL ('${CLONE_URL2}')" >&2; exit 1; }
[ "${PARAM_URL2}" = "${CLONE_URL2}" ] || { echo "FAIL: the SSM reader of CloneUrlHttp kept '${PARAM_URL2}' after the in-place rename, expected '${CLONE_URL2}' (#7001)" >&2; exit 1; }
echo "    the clone-URL reader followed the in-place rename (#7001)"

echo "==> Phase 2b: replace ${REPO_RENAMED} out of band with a foreign repository"
aws codecommit delete-repository --repository-name "${REPO_RENAMED}" --region "${REGION}" >/dev/null
FOREIGN_ID="$(aws codecommit create-repository --repository-name "${REPO_RENAMED}" \
  --repository-description "foreign repository" --region "${REGION}" \
  --query 'repositoryMetadata.repositoryId' --output text)"
echo "    foreign repositoryId: ${FOREIGN_ID}"
[ -n "${FOREIGN_ID}" ] && [ "${FOREIGN_ID}" != "${REPO_ID2}" ] || { echo "FAIL: premise: the foreign repository must carry a new id (got '${FOREIGN_ID}')" >&2; exit 1; }

echo "==> Phase 2b: an in-place update (description only) must be refused"
deploy_rc=0
DEPLOY_OUT="$(CDKD_TEST_UPDATE=true CDKD_TEST_FOREIGN_PROBE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)" || deploy_rc=$?
echo "${DEPLOY_OUT}" | tail -20
[ "${deploy_rc}" -ne 0 ] || { echo "FAIL: deploy over a foreign repository under the recorded name succeeded" >&2; exit 1; }
grep -qF "is not this resource's" <<<"${DEPLOY_OUT}" || { echo "FAIL: the deploy did not fail on the recorded-id refusal" >&2; exit 1; }
grep -qF "cdkd orphan" <<<"${DEPLOY_OUT}" || { echo "FAIL: the refusal names no cdkd orphan remedy" >&2; exit 1; }
DESC_FOREIGN="$(repo_field "${REPO_RENAMED}" repositoryDescription)"
[ "${DESC_FOREIGN}" = "foreign repository" ] || { echo "FAIL: the foreign repository was written to (description '${DESC_FOREIGN}')" >&2; exit 1; }
echo "    update refused; the foreign repository was not written to"

echo "==> Phase 2b: destroy must refuse to delete the foreign repository"
destroy_rc=0
DESTROY_OUT="$(CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force 2>&1)" || destroy_rc=$?
echo "${DESTROY_OUT}" | tail -20
[ "${destroy_rc}" -ne 0 ] || { echo "FAIL: destroy over a foreign repository under the recorded name exited 0" >&2; exit 1; }
grep -qF "cdkd did not delete it" <<<"${DESTROY_OUT}" || { echo "FAIL: the destroy did not fail on the recorded-id refusal" >&2; exit 1; }
[ "$(repo_field "${REPO_RENAMED}" repositoryId)" = "${FOREIGN_ID}" ] || { echo "FAIL: destroy deleted the foreign repository" >&2; exit 1; }
aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" >/dev/null || { echo "FAIL: destroy dropped the state holding the refused record" >&2; exit 1; }
echo "    destroy refused; the foreign repository survived and the record was kept"

echo "==> Phase 2b: destroy by a role that may delete the repository but not read it must refuse too (#8981)"
assert_gone "precondition: role ${DENY_ROLE} already exists (left by an earlier run); delete it first" \
  aws iam get-role --role-name "${DENY_ROLE}"
ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
CALLER_USERID="$(aws sts get-caller-identity --query UserId --output text)"
TRUST="$(node -e 'process.stdout.write(JSON.stringify({Version:"2012-10-17",Statement:[{Effect:"Allow",Principal:{AWS:`arn:aws:iam::${process.argv[1]}:root`},Action:"sts:AssumeRole",Condition:{StringEquals:{"aws:userid":process.argv[2]}}}]}))' "${ACCOUNT_ID}" "${CALLER_USERID}")"
DENY_POLICY="$(node -e 'const [bucket,stack,repo,topic,acct]=process.argv.slice(1);const allow=(Action,Resource)=>({Effect:"Allow",Action,Resource});process.stdout.write(JSON.stringify({Version:"2012-10-17",Statement:[allow(["s3:ListBucket","s3:ListBucketVersions","s3:GetBucketLocation","s3:GetReplicationConfiguration"],`arn:aws:s3:::${bucket}`),allow(["s3:GetObject"],`arn:aws:s3:::${bucket}/*`),allow(["s3:PutObject","s3:DeleteObject","s3:DeleteObjectVersion"],`arn:aws:s3:::${bucket}/cdkd/${stack}/*`),{...allow(["kms:Decrypt","kms:GenerateDataKey"],`arn:aws:kms:*:${acct}:key/*`),Condition:{StringLike:{"kms:ViaService":"s3.*.amazonaws.com"}}},allow(["ssm:GetParameter","ssm:GetParameters"],`arn:aws:ssm:*:${acct}:parameter/cdk-bootstrap/*`),allow(["cloudformation:Describe*","cloudformation:List*","sts:GetCallerIdentity"],"*"),allow(["codecommit:DeleteRepository"],`arn:aws:codecommit:*:${acct}:${repo}`),allow(["sns:GetTopicAttributes","sns:SetTopicAttributes","sns:ListSubscriptionsByTopic","sns:DeleteTopic"],`arn:aws:sns:*:${acct}:${topic}`),{Effect:"Deny",Action:"codecommit:GetRepository",Resource:"*"}]}))' "${STATE_BUCKET}" "${STACK}" "${REPO_RENAMED}" "${TOPIC}" "${ACCOUNT_ID}")"
aws iam create-role --role-name "${DENY_ROLE}" --assume-role-policy-document "${TRUST}" \
  --tags Key=cdkd-integ,Value=codecommit >/dev/null
DENY_ROLE_CREATED=1
aws iam put-role-policy --role-name "${DENY_ROLE}" --policy-name "${DENY_POLICY_NAME}" --policy-document "${DENY_POLICY}"
DENY_CREDS=""
for _ in $(seq 1 24); do
  if DENY_CREDS="$(aws sts assume-role --role-arn "arn:aws:iam::${ACCOUNT_ID}:role/${DENY_ROLE}" \
    --role-session-name cdkd-codecommit \
    --query 'Credentials.[AccessKeyId,SecretAccessKey,SessionToken]' --output text 2>/dev/null)"; then
    break
  fi
  DENY_CREDS=""
  sleep 5
done
[ -n "${DENY_CREDS}" ] || { echo "FAIL: precondition: could not assume ${DENY_ROLE} within 2 minutes" >&2; exit 1; }
# Process substitution, not a here-string: bash 3.2 backs a here-string with a temp file, and
# these are live credentials.
read -r DENY_AK DENY_SK DENY_ST < <(printf '%s\n' "${DENY_CREDS}")
unset DENY_CREDS
# Drop the profile, which would win over the key variables, and CDKD_ROLE_ARN, which this role
# cannot assume.
as_deny_role() {
  (
    unset AWS_PROFILE AWS_DEFAULT_PROFILE CDKD_ROLE_ARN
    export AWS_ACCESS_KEY_ID="${DENY_AK}" AWS_SECRET_ACCESS_KEY="${DENY_SK}" AWS_SESSION_TOKEN="${DENY_ST}"
    exec "$@"
  )
}
# Wait for the EXPLICIT deny: until the policy propagates, the delete would be denied as well.
DENY_PROBE=""
for _ in $(seq 1 24); do
  if DENY_PROBE="$(as_deny_role aws codecommit get-repository --repository-name "${REPO_RENAMED}" --region "${REGION}" 2>&1)"; then
    echo "FAIL: precondition: ${DENY_ROLE} read the repository" >&2; exit 1
  fi
  if grep -qi 'explicit deny' <<<"${DENY_PROBE}" \
    && as_deny_role aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" >/dev/null 2>&1; then
    break
  fi
  sleep 5
done
grep -qi 'explicit deny' <<<"${DENY_PROBE}" || { echo "FAIL: precondition: the deny on GetRepository never took effect within 2 minutes" >&2; exit 1; }

denied_rc=0
DENIED_OUT="$(as_deny_role env CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force 2>&1)" || denied_rc=$?
echo "${DENIED_OUT//${ACCOUNT_ID}/<account>}" | tail -20
[ "${denied_rc}" -ne 0 ] || { echo "FAIL: destroy without codecommit:GetRepository exited 0" >&2; exit 1; }
grep -qF "Allow codecommit:GetRepository" <<<"${DENIED_OUT}" || { echo "FAIL: the refusal does not name codecommit:GetRepository" >&2; exit 1; }
[ "$(repo_field "${REPO_RENAMED}" repositoryId)" = "${FOREIGN_ID}" ] || { echo "FAIL: destroy without codecommit:GetRepository deleted the foreign repository" >&2; exit 1; }
KEPT_STATE="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)" || { echo "FAIL: the denied destroy dropped the state holding the record" >&2; exit 1; }
node -e 'const r=JSON.parse(process.argv[1]).resources??{};process.exit(Object.values(r).some((x)=>x.resourceType==="AWS::CodeCommit::Repository"&&x.attributes?.RepositoryId===process.argv[2])?0:1)' "${KEPT_STATE}" "${REPO_ID2}" || { echo "FAIL: the denied destroy dropped the repository's record" >&2; exit 1; }
unset DENY_AK DENY_SK DENY_ST
aws iam delete-role-policy --role-name "${DENY_ROLE}" --policy-name "${DENY_POLICY_NAME}"
aws iam delete-role --role-name "${DENY_ROLE}"
DENY_ROLE_CREATED=""
echo "    destroy refused without the read; the foreign repository survived"

echo "==> Phase 2b: the remedy — orphan the record, then deploy under a free name"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" orphan "${STACK}/Repo" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
CDKD_TEST_UPDATE=true CDKD_TEST_FRESH_NAME=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
REPO_ID3="$(repo_field "${REPO_FRESH}" repositoryId)"
[ -n "${REPO_ID3}" ] && [ "${REPO_ID3}" != "${FOREIGN_ID}" ] || { echo "FAIL: the remedy's deploy did not create a new repository (id '${REPO_ID3}')" >&2; exit 1; }
[ "$(repo_field "${REPO_RENAMED}" repositoryId)" = "${FOREIGN_ID}" ] || { echo "FAIL: the remedy's deploy touched the foreign repository" >&2; exit 1; }
echo "    orphan + a free RepositoryName created a new repository; the foreign one untouched"

echo "==> Phase 3: destroy"
CDKD_TEST_UPDATE=true CDKD_TEST_FRESH_NAME=true node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

assert_gone "repo ${REPO_FRESH} still exists after destroy" aws codecommit get-repository --repository-name "${REPO_FRESH}" --region "${REGION}"
echo "    repo deleted"
[ "$(repo_field "${REPO_RENAMED}" repositoryId)" = "${FOREIGN_ID}" ] || { echo "FAIL: destroy deleted the foreign repository after the orphan" >&2; exit 1; }
aws codecommit delete-repository --repository-name "${REPO_RENAMED}" --region "${REGION}" >/dev/null
assert_gone "foreign repo ${REPO_RENAMED} still exists after its removal" aws codecommit get-repository --repository-name "${REPO_RENAMED}" --region "${REGION}"
echo "    foreign repository survived the destroy; removed by the script"
ACCT="$(aws sts get-caller-identity --query Account --output text 2>/dev/null)"
if [ -n "${ACCT}" ] && aws sns get-topic-attributes \
  --topic-arn "arn:aws:sns:${REGION}:${ACCT}:${TOPIC}" --region "${REGION}" >/dev/null 2>&1; then
  echo "FAIL: SNS topic ${TOPIC} still exists after destroy" >&2; exit 1
fi
echo "    SNS trigger topic deleted"
assert_gone "SSM parameter ${CLONE_URL_PARAM} still exists after destroy" aws ssm get-parameter --name "${CLONE_URL_PARAM}" --region "${REGION}"
echo "    clone-URL reader parameter deleted"
assert_gone "state file still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    cdkd state removed"

echo "[verify] PASS — CodeCommit repository create (desc+tags+Ref id parity+Code seed+SNS trigger), in-place rename + tag untag + trigger add on update, clone-URL reader followed the rename (#7001), foreign holder refused on update + destroy with a working orphan remedy (#4157), and on destroy without codecommit:GetRepository (#8981), clean destroy, 4 phases passed"
