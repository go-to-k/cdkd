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
STACK="CdkdApigwDeploymentStageUpdateExample"
REGION="${AWS_REGION:-us-east-1}"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
fail() { echo "FAIL: $*" >&2; exit 1; }
[ -n "${STATE_BUCKET:-}" ] || fail "STATE_BUCKET required"
[ -f "${LOCAL_DIST}" ] || fail "build dist first"
CDKD_TEST_RUN_ID="$(node -p "require('node:crypto').randomBytes(8).toString('hex')")"
export CDKD_TEST_RUN_ID
NAME="cdkd-stage-${CDKD_TEST_RUN_ID}"
. ../s3-versions.sh
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
STATE_KEY="${STATE_PREFIX}state.json"
LOCK_KEY="${STATE_PREFIX}lock.json"
JOURNAL_KEY="${STATE_PREFIX}rollback-journal.json"
echo "==> Run ${NAME}"

state() { # logical id
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" | jq -ce --arg id "$1" '.resources[$id]'
}
assert_no_state() {
  local key
  for key in "${STATE_KEY}" "${LOCK_KEY}" "${JOURNAL_KEY}"; do
    assert_gone "${key} exists" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${key}" --region "${REGION}"
  done
}
STARTED=false
cleanup() {
  (
    set +eu
    if [ "${STARTED}" = true ]; then
      case "${CDKD_TEST_RUN_ID}" in
        ????????????????) ;;
        *) echo "WARN: teardown sweep refused for '${CDKD_TEST_RUN_ID}'" >&2; return 1 ;;
      esac
      node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
        --region "${REGION}" --yes || echo "WARN: state destroy failed" >&2
      local id
      for id in $(aws apigateway get-rest-apis --region "${REGION}" --query "items[?name=='${NAME}'].id" --output text); do
        aws apigateway delete-rest-api --rest-api-id "${id}" --region "${REGION}" ||
          echo "WARN: the REST API ${id} may still exist" >&2
      done
      # The current state stays for `cdkd state destroy`.
      s3_purge_prefix_versions "${STATE_BUCKET:-}" "${STATE_PREFIX}" noncurrent || true
    fi
  )
}
# EXIT owns teardown, even on interruption; the signal handler only reports it.
interrupted() { echo "Interrupted, cleaning up ${NAME}" >&2; }
trap cleanup EXIT
trap '(exit 130); interrupted; exit 130' INT
trap '(exit 143); interrupted; exit 143' TERM
assert_no_state
[ -d node_modules ] || npm install
STARTED=true

deploy() {
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" --yes "$@"
}
stage() { aws apigateway get-stage --rest-api-id "${API_ID}" --stage-name live --region "${REGION}" --output json; }
patch_stage() { # patch operations
  aws apigateway update-stage --rest-api-id "${API_ID}" --stage-name live --region "${REGION}" --patch-operations "$@" >/dev/null
}
deployments() { aws apigateway get-deployments --rest-api-id "${API_ID}" --region "${REGION}" --output json; }
assert_stage() { # description, all-method rate, variables, rate by method, tags
  local held
  held="$(stage)" || fail "cannot read the stage"
  jq -e --arg description "$1" --argjson rate "$2" --argjson variables "$3" --argjson rates "$4" --argjson tags "$5" \
    --arg deployment "${DEPLOYMENT_ID}" '
    .deploymentId == $deployment and .description == $description
    and .methodSettings["*/*"].throttlingRateLimit == $rate
    and (.variables // {}) == $variables
    and (.methodSettings | length) == ($rates | length) + 1
    # API Gateway keeps the path as the create spelled it, with / or ~1.
    and (.methodSettings | del(.["*/*"]) | with_entries({key: (.key | gsub("~1"; "/") | ltrimstr("/")), value: .value.throttlingRateLimit})) == $rates
    and ((.tags // {}) | with_entries(select(.key | startswith("aws:") | not))) == $tags' <<<"${held}" >/dev/null ||
    fail "expected description $1, rate $2, variables $3, methods $4, tags $5; AWS holds ${held}"
}
assert_deployment() { # description
  local held
  held="$(deployments)" || fail "cannot read the deployments"
  jq -e --arg id "${DEPLOYMENT_ID}" --arg description "$1" \
    '[.items[] | [.id, .description]] == [[$id, $description]]' <<<"${held}" >/dev/null ||
    fail "expected only the deployment ${DEPLOYMENT_ID} with '$1'; AWS holds ${held}"
  state Deployment | jq -e --arg id "${PHYSICAL_ID}" '.physicalId == $id and (.unsettledProperties // []) == []' >/dev/null ||
    fail "the deployment was replaced or left unsettled"
}
assert_changed() { # stage description, variables someone else set
  assert_stage "$1" 60 "$(jq -nc --argjson others "${2:-null}" '($others // {}) + {kept: "2", added: "2"}')" '{"/GET":6,"pets/{id}/GET":8}' '{"Kept":"2","Added":"2"}'
}

unset CDKD_TEST_UPDATE
echo "==> Create a deployment that makes its stage"
deploy
state Deployment | jq -e '.provisionedBy == "cc-api"' >/dev/null || fail "the deployment is not on Cloud Control"
PHYSICAL_ID="$(state Deployment | jq -er '.physicalId')"
API_ID="$(state Api | jq -er '.physicalId')"
DEPLOYMENT_ID="$(deployments | jq -er '.items[0].id')"
assert_stage one 50 '{"kept":"1","dropped":"1"}' '{"/GET":5,"/POST":7,"pets/{id}/GET":9}' '{"Kept":"1","Dropped":"1"}'

echo "==> Change the stage's settings, add some and take some out, one of them already gone"
patch_stage op=remove,path=/~1/POST
CDKD_TEST_UPDATE=changed deploy
assert_deployment first
assert_changed two

echo "==> A new description of the deployment leaves a stage changed by hand"
patch_stage op=replace,path=/description,value=by-hand
CDKD_TEST_UPDATE=described deploy
assert_deployment second
assert_changed by-hand

echo "==> drift --revert puts the deployment's description and the declared settings back"
aws apigateway update-deployment --rest-api-id "${API_ID}" --deployment-id "${DEPLOYMENT_ID}" --region "${REGION}" \
  --patch-operations op=replace,path=/description,value=by-hand >/dev/null
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --stack-region "${REGION}" --revert --yes
assert_deployment second
assert_changed two

echo "==> A stage moved to another deployment by hand: only a change of its settings points it back"
MOVED_TO="$(aws apigateway create-deployment --rest-api-id "${API_ID}" --region "${REGION}" --query id --output text)"
patch_stage "op=replace,path=/deploymentId,value=${MOVED_TO}"
CDKD_TEST_UPDATE=changed deploy
[ "$(stage | jq -r .deploymentId)" = "${MOVED_TO}" ] || fail "a new description of the deployment moved the stage"
patch_stage op=replace,path=/description,value=by-hand
aws apigateway update-deployment --rest-api-id "${API_ID}" --deployment-id "${DEPLOYMENT_ID}" --region "${REGION}" \
  --patch-operations op=replace,path=/description,value=by-hand >/dev/null
out="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --stack-region "${REGION}" --revert --yes 2>&1)" ||
  fail "the drift revert failed: ${out}"
grep -qF 'the revert leaves that' <<<"${out}" || fail "the revert did not name the moved stage: ${out}"
stage | jq -e --arg id "${MOVED_TO}" '.deploymentId == $id and .description == "two"' >/dev/null ||
  fail "the drift revert moved the stage or left its settings"
CDKD_TEST_UPDATE=retagged deploy
stage | jq -e --arg id "${DEPLOYMENT_ID}" '.deploymentId == $id and .tags.Kept == "9"' >/dev/null ||
  fail "a changed tag did not point the stage back"
aws apigateway delete-deployment --rest-api-id "${API_ID}" --deployment-id "${MOVED_TO}" --region "${REGION}"
CDKD_TEST_UPDATE=described deploy
assert_deployment second
assert_changed two

echo "==> Tags refused after the settings changed: rollback --revert-failed puts the settings back"
# Variables someone else set: one the failing update names too, and one it does not.
patch_stage op=replace,path=/variables/theirs,value=1 op=replace,path=/variables/byHand,value=1
if out="$(CDKD_TEST_UPDATE=tag-fails deploy --no-rollback 2>&1)"; then fail "the reserved tag was accepted"; fi
grep -qF 'Tag keys cannot start with' <<<"${out}" || fail "the tag was not what failed: ${out}"
[ "$(stage | jq -r '.variables.lost')" = 3 ] ||
  fail "the settings did not change before the failure: ${out}"
node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force --revert-failed
assert_deployment second
assert_changed two '{"theirs":"3","byHand":"1"}'

echo "==> The same failure, rolled back by the deploy itself"
if out="$(CDKD_TEST_UPDATE=tag-fails deploy 2>&1)"; then fail "the reserved tag was accepted"; fi
grep -qF 'Tag keys cannot start with' <<<"${out}" || fail "the tag was not what failed: ${out}"
grep -qF 'Rollback: Deployment reverted successfully' <<<"${out}" || fail "the deployment was not rolled back: ${out}"
grep -qF 'asked for Variables theirs on the stage live' <<<"${out}" || fail "the kept variable was not named: ${out}"
assert_deployment second
assert_changed two '{"theirs":"3","byHand":"1"}'
patch_stage op=remove,path=/variables/theirs op=remove,path=/variables/byHand

echo "==> A later failure rolls the stage back"
if out="$(CDKD_TEST_UPDATE=later-fails deploy --verbose 2>&1)"; then fail "the refused parameter deployed"; fi
grep -qF 'Failed to create resource Refused' <<<"${out}" || fail "the parameter was not what failed: ${out}"
grep -qF 'Rollback: Deployment restored successfully' <<<"${out}" || fail "the deployment was not rolled back: ${out}"
assert_deployment second
assert_changed two

echo "==> A new StageName is refused, with nothing changed"
if out="$(CDKD_TEST_UPDATE=renamed deploy 2>&1)"; then fail "the stage was renamed"; fi
grep -qF 'API Gateway cannot change the StageName of Deployment' <<<"${out}" || fail "unexpected refusal: ${out}"
assert_deployment second
assert_changed two

echo "==> Without StageDescription the entries go and the other settings stay"
CDKD_TEST_UPDATE=removed deploy
assert_deployment first
assert_stage two 60 '{}' '{}' '{}'

echo "==> Destroy and verify cleanup"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --force
assert_gone "REST API ${API_ID} still exists" aws apigateway get-rest-api --rest-api-id "${API_ID}" --region "${REGION}"
assert_no_state
trap - EXIT INT TERM
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "apigw-deployment-stage-update state teardown"
echo "[verify] PASS — stage settings changed, added and taken out, a moved stage, two drift reverts, three rollbacks, a refused rename, and clean destroy"
