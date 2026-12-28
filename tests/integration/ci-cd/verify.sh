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

STACK="CiCdStack"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
EXPECTED_AUTO_RETRY_LIMIT=2

# Resolve dist/cli.js without `cd`: a `cd` into an unbuilt dist/ aborts under `set -e` before the
# friendly guard.
LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup: destroying stack via cdkd state destroy, dropping state only on clean destroy"
  set +eu
  local destroy_rc=0
  if [ -x "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --yes --state-bucket "${STATE_BUCKET:-}" --region "${REGION}"
    destroy_rc=$?
  fi
  if [ "${destroy_rc}" -eq 0 ] && [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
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

echo "==> Phase 1: deploy with the local binary"
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
if [ -z "${STATE}" ]; then
  echo "FAIL: no state file at s3://${STATE_BUCKET}/${STATE_KEY} after deploy" >&2
  exit 1
fi

PROJECT_NAME=$(echo "${STATE}" | jq -r '.outputs.BuildProjectName // empty')
if [ -z "${PROJECT_NAME}" ]; then
  echo "FAIL: no BuildProjectName output in state file" >&2
  echo "${STATE}" | jq '.outputs'
  exit 1
fi
echo "    Resolved project name: ${PROJECT_NAME}"

ACTUAL=$(aws codebuild batch-get-projects \
  --names "${PROJECT_NAME}" --region "${REGION}" \
  --query 'projects[0].autoRetryLimit' --output text 2>/dev/null)

if [ "${ACTUAL}" != "${EXPECTED_AUTO_RETRY_LIMIT}" ]; then
  echo "FAIL: projects[0].autoRetryLimit is '${ACTUAL}', expected '${EXPECTED_AUTO_RETRY_LIMIT}' (silent-drop NOT closed)" >&2
  aws codebuild batch-get-projects --names "${PROJECT_NAME}" --region "${REGION}" \
    --query 'projects[0]' --output json
  exit 1
fi
echo "    OK: projects[0].autoRetryLimit == ${EXPECTED_AUTO_RETRY_LIMIT} on AWS (silent-drop CLOSED by #609)"

SUBKEYS_PROJECT=$(echo "${STATE}" | jq -r '.outputs.SubKeysProjectName // empty')
if [ -z "${SUBKEYS_PROJECT}" ]; then
  echo "FAIL: no SubKeysProjectName output in state file" >&2
  echo "${STATE}" | jq '.outputs'
  exit 1
fi
echo "    Resolved sub-keys project name: ${SUBKEYS_PROJECT}"

# Read the project once and assert every sub-key on that blob, so a throttle cannot make some
# assertions pass and others silently vanish.
SUBKEYS_JSON=$(aws codebuild batch-get-projects \
  --names "${SUBKEYS_PROJECT}" --region "${REGION}" \
  --query 'projects[0]' --output json)

assert_subkey() { # usage: assert_subkey <jq-path> <expected> <cfn-key description>
  local path="$1" expected="$2" desc="$3" actual
  # Not `//`: jq treats a literal `false` as absent.
  actual=$(echo "${SUBKEYS_JSON}" | jq -r "${path} | if . == null then \"<absent>\" else . end")
  if [ "${actual}" != "${expected}" ]; then
    echo "FAIL: ${desc} is '${actual}', expected '${expected}' (silent-drop NOT closed)" >&2
    echo "${SUBKEYS_JSON}" | jq '{source, cache}'
    exit 1
  fi
  echo "    OK: ${desc} == ${expected}"
}

assert_subkey '.source.gitSubmodulesConfig.fetchSubmodules' 'true' \
  'Source.GitSubmodulesConfig.FetchSubmodules'
assert_subkey '.source.buildStatusConfig.context' 'cdkd-integ-context' \
  'Source.BuildStatusConfig.Context'
assert_subkey '.source.buildStatusConfig.targetUrl' 'https://example.com/cdkd-integ-build' \
  'Source.BuildStatusConfig.TargetUrl'
assert_subkey '.cache.cacheNamespace' 'cdkd-integ-namespace' \
  'Cache.CacheNamespace'
assert_subkey '.source.sourceIdentifier' 'primary' \
  'Source.SourceIdentifier (primary source)'

echo "    OK: every issue #1386 nested sub-key reached AWS"

# Issue #9549: the S3 source renders PollForSourceChanges as a boolean, which CodePipeline reads
# back as text; a stage update must still count as shown, so drift --revert can revert the stages.
PIPELINE_ID="PipelineC660917D"
PIPELINE_NAME=$(echo "${STATE}" | jq -r '.outputs.PipelineName // empty')
if [ -z "${PIPELINE_NAME}" ]; then
  echo "FAIL: no PipelineName output in state file" >&2
  exit 1
fi

stage_mark() { # prints the Build action's STAGE_MARK value
  local vars
  vars=$(aws codepipeline get-pipeline --name "${PIPELINE_NAME}" --region "${REGION}" \
    --query 'pipeline.stages[1].actions[0].configuration.EnvironmentVariables' --output text) || return 1
  jq -r '.[] | select(.name == "STAGE_MARK") | .value' <<<"${vars}"
}
unshown_keys() { # prints the pipeline record's sentUnshownKeys as JSON
  local s
  s=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -) || return 1
  jq -ec --arg id "${PIPELINE_ID}" \
    '.resources[$id] | select(.resourceType == "AWS::CodePipeline::Pipeline") | .sentUnshownKeys // []' \
    <<<"${s}" || { echo "FAIL: no AWS::CodePipeline::Pipeline record ${PIPELINE_ID} in state" >&2; return 1; }
}
drift_rc() { # prints the exit code of cdkd drift with the given extra flags
  local rc=0
  node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" "$@" >&2 || rc=$?
  echo "${rc}"
}

MARK=$(stage_mark)
if [ "${MARK}" != "v1" ]; then
  echo "FAIL: STAGE_MARK is '${MARK}' after the first deploy, expected 'v1'" >&2
  exit 1
fi

echo "==> Phase 1b: update a stage (issue #9549)"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes
MARK=$(stage_mark)
if [ "${MARK}" != "v2" ]; then
  echo "FAIL: STAGE_MARK is '${MARK}' after the update, expected 'v2'" >&2
  exit 1
fi
UNSHOWN=$(unshown_keys)
if [ "${UNSHOWN}" != "[]" ]; then
  echo "FAIL: the stage update left sentUnshownKeys ${UNSHOWN} on ${PIPELINE_ID}" >&2
  exit 1
fi
RC=$(drift_rc)
if [ "${RC}" != "0" ]; then
  echo "FAIL: cdkd drift exited ${RC} right after the update, expected 0" >&2
  exit 1
fi
echo "    OK: the update reached AWS and counts as shown"

echo "==> Phase 1c: change the stage out of band, then drift --revert (issue #9549)"
PIPE_JSON=$(aws codepipeline get-pipeline --name "${PIPELINE_NAME}" --region "${REGION}" \
  --query pipeline --output json)
PIPE_INPUT=$(jq -c '{pipeline: (.stages[1].actions[0].configuration.EnvironmentVariables |= (fromjson
  | map(if .name == "STAGE_MARK" then .value = "oob" else . end) | tojson))}' <<<"${PIPE_JSON}")
aws codepipeline update-pipeline --region "${REGION}" --cli-input-json "${PIPE_INPUT}" >/dev/null
MARK=$(stage_mark)
if [ "${MARK}" != "oob" ]; then
  echo "FAIL: the out-of-band change did not land (STAGE_MARK '${MARK}')" >&2
  exit 1
fi
RC=$(drift_rc)
if [ "${RC}" != "1" ]; then
  echo "FAIL: cdkd drift exited ${RC} after the out-of-band change, expected 1" >&2
  exit 1
fi
RC=$(drift_rc --revert --yes)
if [ "${RC}" != "0" ]; then
  echo "FAIL: cdkd drift --revert exited ${RC}, expected 0 (Stages refused as not shown?)" >&2
  exit 1
fi
MARK=$(stage_mark)
if [ "${MARK}" != "v2" ]; then
  echo "FAIL: STAGE_MARK is '${MARK}' after drift --revert, expected 'v2'" >&2
  exit 1
fi
RC=$(drift_rc)
if [ "${RC}" != "0" ]; then
  echo "FAIL: cdkd drift exited ${RC} after the revert, expected 0" >&2
  exit 1
fi
echo "    OK: drift --revert put the stage back"

echo "==> Phase 2: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force

NOT_FOUND=$(aws codebuild batch-get-projects \
  --names "${PROJECT_NAME}" --region "${REGION}" \
  --query 'projectsNotFound[0]' --output text 2>/dev/null)
PROJECTS_LEN=$(aws codebuild batch-get-projects \
  --names "${PROJECT_NAME}" --region "${REGION}" \
  --query 'length(projects)' --output text 2>/dev/null)

if [ "${NOT_FOUND}" != "${PROJECT_NAME}" ] || [ "${PROJECTS_LEN}" != "0" ]; then
  echo "FAIL: CodeBuild project ${PROJECT_NAME} still exists after destroy (projectsNotFound='${NOT_FOUND}', projects len='${PROJECTS_LEN}')" >&2
  exit 1
fi
echo "    OK: CodeBuild project is gone"

SUBKEYS_NOT_FOUND=$(aws codebuild batch-get-projects \
  --names "${SUBKEYS_PROJECT}" --region "${REGION}" \
  --query 'projectsNotFound[0]' --output text 2>/dev/null)
SUBKEYS_LEN=$(aws codebuild batch-get-projects \
  --names "${SUBKEYS_PROJECT}" --region "${REGION}" \
  --query 'length(projects)' --output text 2>/dev/null)

if [ "${SUBKEYS_NOT_FOUND}" != "${SUBKEYS_PROJECT}" ] || [ "${SUBKEYS_LEN}" != "0" ]; then
  echo "FAIL: CodeBuild project ${SUBKEYS_PROJECT} still exists after destroy (projectsNotFound='${SUBKEYS_NOT_FOUND}', projects len='${SUBKEYS_LEN}')" >&2
  exit 1
fi
echo "    OK: sub-keys CodeBuild project is gone"

assert_gone "state file s3://${STATE_BUCKET}/${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state file is gone"

echo ""
echo "==> ci-cd test passed (AutoRetryLimit + #1386 nested sub-keys closed + #9549 stage update and revert + clean destroy)"
