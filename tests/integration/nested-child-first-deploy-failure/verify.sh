#!/usr/bin/env bash

set -euo pipefail

export AWS_PAGER=""
export AWS_CLI_AUTO_PROMPT=off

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

REGION="${AWS_REGION:-us-east-1}"
STACKS=("CdkdIntegNestedChildFail" "CdkdIntegNestedChildFailEmpty")
LEFT="CdkdIntegNestedChildFailLeft"
DEPLOY_PID=""
LOG_DIR=""
CHILD_ID="ChildNestedStackChildNestedStackResourceC40294CA"
LOCAL_DIST="${PWD}/../../../dist/cli.js"

strip_ansi() { sed $'s/\x1b\\[[0-9;]*m//g'; }

purge_child_records() { ( set +eu
  local stack="$1"
  case "${stack}" in
    CdkdIntegNestedChildFail?*|CdkdIntegNestedChildFail) ;;
    *) echo "teardown sweep refused: unexpected stack name '${stack}'" >&2; return 0 ;;
  esac
  [ -n "${STATE_BUCKET:-}" ] || return 0
  aws s3 rm "s3://${STATE_BUCKET}/cdkd/${stack}~${CHILD_ID}/${REGION}/" --recursive --region "${REGION}" >/dev/null 2>&1
) }

unlock() { # usage: unlock <stack>
  node "${LOCAL_DIST}" force-unlock "$1" --state-bucket "${STATE_BUCKET:-}" --stack-region "${REGION}" --yes >/dev/null 2>&1
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -n "${DEPLOY_PID}" ]; then
    kill -KILL "${DEPLOY_PID}" 2>/dev/null
    wait "${DEPLOY_PID}" 2>/dev/null
    DEPLOY_PID=""
  fi
  if [ -f "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    unlock "${LEFT}"
    unlock "${LEFT}~${CHILD_ID}"
    # An arm that retained the child left it to be destroyed under its own name.
    node "${LOCAL_DIST}" state destroy "${LEFT}~${CHILD_ID}" --state-bucket "${STATE_BUCKET:-}" --stack-region "${REGION}" --yes >/dev/null 2>&1
  fi
  for stack in "${STACKS[@]}" "${LEFT}"; do
    if [ -f "${LOCAL_DIST}" ]; then
      node "${LOCAL_DIST}" destroy "${stack}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --force >/dev/null 2>&1
      node "${LOCAL_DIST}" state destroy "${stack}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
    fi
    purge_child_records "${stack}"
    aws ssm delete-parameter --name "/cdkd-integ/${stack}/parent" --region "${REGION}" >/dev/null 2>&1
    aws ssm delete-parameter --name "/cdkd-integ/${stack}/child" --region "${REGION}" >/dev/null 2>&1
    aws ssm delete-parameter --name "/cdkd-integ/${stack}/after" --region "${REGION}" >/dev/null 2>&1
  done
  aws lambda delete-function --function-name "${LEFT}-slow" --region "${REGION}" >/dev/null 2>&1
  aws iam delete-role --role-name "${LEFT}-slow" >/dev/null 2>&1
  [ -n "${LOG_DIR}" ] && rm -rf "${LOG_DIR}"
  LOG_DIR=""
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

for STACK in "${STACKS[@]}"; do
  CHILD="${STACK}~${CHILD_ID}"
  CHILD_STATE="cdkd/${CHILD}/${REGION}/state.json"
  CHILD_JOURNAL="cdkd/${CHILD}/${REGION}/rollback-journal.json"

  if [ "${STACK}" = "CdkdIntegNestedChildFail" ]; then
    echo "==> [${STACK}] Phase 0: deploy the parent with its own parameter, no child yet"
    env -u CDKD_TEST_CHILD node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
  fi

  echo "==> [${STACK}] Phase 1: deploy fails inside the nested child"
  DEPLOY_RC=0
  DEPLOY_OUT="$(CDKD_TEST_CHILD=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)" || DEPLOY_RC=$?
  DEPLOY_OUT="$(printf '%s\n' "${DEPLOY_OUT}" | strip_ansi)"
  if [ "${DEPLOY_RC}" -eq 0 ]; then
    printf '%s\n' "${DEPLOY_OUT}" >&2
    echo "FAIL: [${STACK}] the deploy succeeded; the child's queue should have been refused" >&2
    exit 1
  fi
  if ! grep -q 'Failed to create BadQueue' <<<"${DEPLOY_OUT}"; then
    printf '%s\n' "${DEPLOY_OUT}" >&2
    echo "FAIL: [${STACK}] the deploy failed, but not on the child's queue" >&2
    exit 1
  fi
  if ! grep -qE 'ChildParam[A-F0-9]* \(AWS::SSM::Parameter\) created' <<<"${DEPLOY_OUT}"; then
    printf '%s\n' "${DEPLOY_OUT}" >&2
    echo "FAIL: [${STACK}] the child's parameter was not created before the failure (nothing to roll back)" >&2
    exit 1
  fi

  echo "==> [${STACK}] Phase 2: the failed child's record exists"
  if gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${CHILD_STATE}"; then
    echo "FAIL: [${STACK}] no child record at ${CHILD_STATE}: the case this fixture guards was not produced" >&2
    exit 1
  fi

  echo "==> [${STACK}] Phase 3: destroy retires the child's record"
  if gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "cdkd/${STACK}/${REGION}/state.json"; then
    echo "FAIL: [${STACK}] no parent record before the destroy: the destroy path is not exercised" >&2
    exit 1
  fi
  DESTROY_RC=0
  DESTROY_OUT="$(CDKD_TEST_CHILD=true node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force 2>&1)" || DESTROY_RC=$?
  DESTROY_OUT="$(printf '%s\n' "${DESTROY_OUT}" | strip_ansi)"
  printf '%s\n' "${DESTROY_OUT}"
  if [ "${DESTROY_RC}" -ne 0 ]; then
    echo "FAIL: [${STACK}] cdkd destroy exited ${DESTROY_RC}" >&2
    exit 1
  fi
  FAST_PATH_LINE="Stack ${STACK} has no resources, cleaning up state..."
  case "${STACK}" in
    *Empty)
      grep -qF "${FAST_PATH_LINE}" <<<"${DESTROY_OUT}" || {
        echo "FAIL: [${STACK}] the destroy did not take the empty-record path (wording changed?)" >&2
        exit 1
      } ;;
    *)
      if grep -qF "${FAST_PATH_LINE}" <<<"${DESTROY_OUT}"; then
        echo "FAIL: [${STACK}] the destroy took the empty-record path; the main path is not exercised" >&2
        exit 1
      fi ;;
  esac
  assert_gone "#6396: [${STACK}] child ${CHILD_STATE} outlived the parent's destroy" \
    aws s3api head-object --bucket "${STATE_BUCKET}" --key "${CHILD_STATE}"
  assert_gone "#6396: [${STACK}] child ${CHILD_JOURNAL} outlived the parent's destroy" \
    aws s3api head-object --bucket "${STATE_BUCKET}" --key "${CHILD_JOURNAL}"
  assert_gone "[${STACK}] parent state.json still exists after destroy" \
    aws s3api head-object --bucket "${STATE_BUCKET}" --key "cdkd/${STACK}/${REGION}/state.json"
  assert_gone "[${STACK}] parent parameter still exists" \
    aws ssm get-parameter --name "/cdkd-integ/${STACK}/parent" --region "${REGION}"
  assert_gone "[${STACK}] child parameter still exists" \
    aws ssm get-parameter --name "/cdkd-integ/${STACK}/child" --region "${REGION}"
  LISTED="$(node "${LOCAL_DIST}" state list --state-bucket "${STATE_BUCKET}" 2>/dev/null | strip_ansi | grep -F "${CHILD}" || true)"
  if [ -n "${LISTED}" ]; then
    echo "FAIL: #6396: [${STACK}] cdkd state list still lists ${CHILD}" >&2
    exit 1
  fi
  echo "    [${STACK}] child record retired; nothing left"
done

# --- #9540: a nested create that never finished ---
CHILD="${LEFT}~${CHILD_ID}"
PARENT_STATE="cdkd/${LEFT}/${REGION}/state.json"
LEFT_CHILD_STATE="cdkd/${CHILD}/${REGION}/state.json"
LOG_DIR="$(mktemp -d)"

logged() { # usage: logged <log name> <command...>; sets RC and leaves the output in the log
  local log="${LOG_DIR}/$1"
  shift
  RC=0
  "$@" >"${log}.raw" 2>&1 || RC=$?
  strip_ansi <"${log}.raw" >"${log}"
}
must() { # usage: must <ok|fails> <log name>
  if { [ "$1" = ok ] && [ "${RC}" -ne 0 ]; } || { [ "$1" = fails ] && [ "${RC}" -eq 0 ]; }; then
    cat "${LOG_DIR}/$2" >&2
    echo "FAIL: [${LEFT}] $2 exited ${RC}, expected it to be: $1" >&2
    exit 1
  fi
}
says() { # usage: says <log name> <fixed string>
  if ! grep -qF -- "$2" "${LOG_DIR}/$1"; then
    cat "${LOG_DIR}/$1" >&2
    echo "FAIL: [${LEFT}] $1 does not say: $2" >&2
    exit 1
  fi
}
exists() { # usage: exists <description> aws <service> <read-verb> [args...]
  local desc="$1"
  shift
  if gone_probe "$@"; then
    echo "FAIL: [${LEFT}] ${desc}" >&2
    exit 1
  fi
}
row_mark() { # prints the parent's nested row: none, creating or finished
  aws s3 cp "s3://${STATE_BUCKET}/${PARENT_STATE}" - --region "${REGION}" |
    node -e 'let s="";process.stdin.on("data",(d)=>(s+=d)).on("end",()=>{const r=(JSON.parse(s).resources??{})[process.argv[1]];console.log(!r?"none":r.properties?.["cdkd:ChildRecordChanged"]==="creating"?"creating":"finished")})' "${CHILD_ID}"
}
MARK=""
# Checked after an arm's own assertion, so that a leak fails the arm as a leak.
was_creating() {
  if [ "${MARK}" != creating ]; then
    echo "FAIL: [${LEFT}] the parent's nested row was '${MARK}' after its create stopped, expected 'creating'" >&2
    exit 1
  fi
}
expect_mark() { # usage: expect_mark <none|finished>
  MARK="$(row_mark)"
  if [ "${MARK}" != "$1" ]; then
    echo "FAIL: [${LEFT}] the parent's nested row is '${MARK}', expected '$1'" >&2
    exit 1
  fi
}
nothing_left() { # usage: nothing_left <arm>
  assert_gone "#9540: [$1] the child's parameter outlived the parent" \
    aws ssm get-parameter --name "/cdkd-integ/${LEFT}/child" --region "${REGION}"
  assert_gone "[$1] the parent's parameter is left" \
    aws ssm get-parameter --name "/cdkd-integ/${LEFT}/parent" --region "${REGION}"
  assert_gone "[$1] the parameter after the custom resource is left" \
    aws ssm get-parameter --name "/cdkd-integ/${LEFT}/after" --region "${REGION}"
  assert_gone "[$1] the function is left" \
    aws lambda get-function --function-name "${LEFT}-slow" --region "${REGION}"
  assert_gone "[$1] the role is left" aws iam get-role --role-name "${LEFT}-slow"
  assert_gone "[$1] the parent's record is left" \
    aws s3api head-object --bucket "${STATE_BUCKET}" --key "${PARENT_STATE}"
  assert_gone "#9540: [$1] the child's record is left" \
    aws s3api head-object --bucket "${STATE_BUCKET}" --key "${LEFT_CHILD_STATE}"
  echo "    [$1] nothing left"
}
fail_child() { # usage: fail_child <arm>
  logged "$1-deploy" node "${LOCAL_DIST}" deploy "${LEFT}" --yes --no-rollback \
  --state-bucket "${STATE_BUCKET:-}" --region "${REGION}"
  must fails "$1-deploy"
  says "$1-deploy" 'Failed to create BadQueue'
  exists "premise: the child's parameter was not created" \
    aws ssm get-parameter --name "/cdkd-integ/${LEFT}/child" --region "${REGION}"
  MARK="$(row_mark)"
}
# The late answer of a custom resource whose deploy was stopped is an object no command reads.
# cdkd does not wait for its write of the rule, so this runs before the deploy is stopped.
responses_expire() {
  local shape=""
  for _ in $(seq 1 15); do
    # A bucket with no rule yet answers with an error.
    aws s3api get-bucket-lifecycle-configuration --bucket "${STATE_BUCKET}" --region "${REGION}" \
      --query "Rules[?ID=='cdkd-custom-resource-responses-expiration'].[Status,Filter.Prefix,Expiration.Days]" \
      --output text >"${LOG_DIR}/lifecycle" 2>&1 || true
    shape="$(tr '\t' ' ' <"${LOG_DIR}/lifecycle")"
    if [ "${shape}" = "Enabled custom-resource-responses/cdkd-1 1" ]; then return 0; fi
    sleep 1
  done
  echo "FAIL: [${LEFT}] no lifecycle rule expires a late custom resource response (last answer: '${shape}')" >&2
  exit 1
}
stop_in_child() { # usage: stop_in_child <arm> <KILL|INT>
  local log="${LOG_DIR}/$1-stopped" ready=no body
  CDKD_TEST_LEFT=slow node "${LOCAL_DIST}" deploy "${LEFT}" --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" --yes --no-rollback >"${log}" 2>&1 &
  DEPLOY_PID=$!
  for _ in $(seq 1 120); do
    kill -0 "${DEPLOY_PID}" 2>/dev/null || break
    # The child's record names the function: only the custom resource is still in flight.
    body="$(aws s3 cp "s3://${STATE_BUCKET}/${LEFT_CHILD_STATE}" - --region "${REGION}" 2>/dev/null || true)"
    if grep -qF 'AWS::Lambda::Function' <<<"${body}"; then
      ready=yes
      break
    fi
    sleep 1
  done
  if [ "${ready}" = yes ]; then responses_expire; fi
  kill "-$2" "${DEPLOY_PID}" 2>/dev/null || true
  RC=0
  wait "${DEPLOY_PID}" 2>/dev/null || RC=$?
  DEPLOY_PID=""
  if [ "${ready}" != yes ] || [ "${RC}" -eq 0 ]; then
    cat "${log}" >&2
    echo "FAIL: [${LEFT}] premise: the deploy ended (exit ${RC}) before it was stopped in the child" >&2
    exit 1
  fi
  if [ "$2" = KILL ]; then
    unlock "${LEFT}" || { echo "FAIL: could not unlock ${LEFT}" >&2; exit 1; }
    unlock "${CHILD}" || { echo "FAIL: could not unlock ${CHILD}" >&2; exit 1; }
  fi
  MARK="$(row_mark)"
}

echo "==> [${LEFT}] A: --no-rollback failure, then destroy"
export CDKD_TEST_LEFT=bad
fail_child A
logged A-destroy node "${LOCAL_DIST}" destroy "${LEFT}" --force \
  --state-bucket "${STATE_BUCKET:-}" --region "${REGION}"
must ok A-destroy
nothing_left A
was_creating

echo "==> [${LEFT}] B: --no-rollback failure, then the nested stack leaves the app"
fail_child B
export CDKD_TEST_LEFT=none
logged B-diff node "${LOCAL_DIST}" diff "${LEFT}" --fail-on=destructive \
  --state-bucket "${STATE_BUCKET:-}" --region "${REGION}"
if [ "${RC}" -ne 1 ]; then
  cat "${LOG_DIR}/B-diff" >&2
  echo "FAIL: [${LEFT}] B-diff exited ${RC}, expected 1 (a destructive change)" >&2
  exit 1
fi
says B-diff "[-] ${CHILD_ID}"
was_creating
logged B-redeploy node "${LOCAL_DIST}" deploy "${LEFT}" --yes \
  --state-bucket "${STATE_BUCKET:-}" --region "${REGION}"
must ok B-redeploy
expect_mark none
assert_gone "#9540: [B] the deploy that dropped the nested stack left its parameter" \
  aws ssm get-parameter --name "/cdkd-integ/${LEFT}/child" --region "${REGION}"
exists "the deploy deleted the parent's own parameter" \
  aws ssm get-parameter --name "/cdkd-integ/${LEFT}/parent" --region "${REGION}"
logged B-destroy node "${LOCAL_DIST}" destroy "${LEFT}" --force \
  --state-bucket "${STATE_BUCKET:-}" --region "${REGION}"
must ok B-destroy
nothing_left B

echo "==> [${LEFT}] C: SIGKILL inside the child, then the same deploy finishes it"
stop_in_child C KILL
export CDKD_TEST_LEFT=done
logged C-redeploy node "${LOCAL_DIST}" deploy "${LEFT}" --yes \
  --state-bucket "${STATE_BUCKET:-}" --region "${REGION}"
must ok C-redeploy
was_creating
expect_mark finished
logged C-destroy node "${LOCAL_DIST}" destroy "${LEFT}" --force \
  --state-bucket "${STATE_BUCKET:-}" --region "${REGION}"
must ok C-destroy
nothing_left C

echo "==> [${LEFT}] D: SIGKILL inside the child, then destroy"
stop_in_child D KILL
logged D-destroy node "${LOCAL_DIST}" destroy "${LEFT}" --force \
  --state-bucket "${STATE_BUCKET:-}" --region "${REGION}"
must ok D-destroy
nothing_left D
was_creating

echo "==> [${LEFT}] F: Ctrl-C inside the child, then destroy"
stop_in_child F INT
logged F-destroy node "${LOCAL_DIST}" destroy "${LEFT}" --force \
  --state-bucket "${STATE_BUCKET:-}" --region "${REGION}"
must ok F-destroy
nothing_left F
was_creating

# CloudFormation keeps both when the parent is deleted; only a rollback deletes under the second.
for ARM in E-true E-except; do
  export CDKD_TEST_RETAIN="${ARM#E-}"
  echo "==> [${LEFT}] ${ARM}: a nested stack its DeletionPolicy retains whose create failed is kept, then destroyed by name"
  export CDKD_TEST_LEFT=bad
  fail_child "${ARM}"
  logged "${ARM}-destroy" node "${LOCAL_DIST}" destroy "${LEFT}" --force \
    --state-bucket "${STATE_BUCKET:-}" --region "${REGION}"
  must ok "${ARM}-destroy"
  says "${ARM}-destroy" 'its create never finished'
  exists "the destroy deleted what its DeletionPolicy retains" \
    aws ssm get-parameter --name "/cdkd-integ/${LEFT}/child" --region "${REGION}"
  RC=0
  node "${LOCAL_DIST}" state destroy "${CHILD}" --state-bucket "${STATE_BUCKET:-}" --stack-region "${REGION}" --region "${REGION}" --yes >"${LOG_DIR}/${ARM}-child" 2>&1 || RC=$?
  must ok "${ARM}-child"
  nothing_left "${ARM}"
  was_creating
done

cleanup
trap - EXIT INT TERM
echo "PASS: nested-child-first-deploy-failure"
