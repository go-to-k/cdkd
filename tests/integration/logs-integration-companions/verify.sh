#!/usr/bin/env bash
# verify.sh — cdkd names what deleting a CloudWatch Logs OpenSearch
# integration leaves in AWS (go-to-k/cdkd#8232).
#
# CloudWatch Logs creates an OpenSearch Serverless collection (billing OCU
# hours), its encryption, network, data-access and retention-lifecycle
# policies, and a direct-query data source for an AWS::Logs::Integration of
# type OPENSEARCH. Deleting the integration (Cloud Control sends
# DeleteIntegration with force) leaves all of them, as CloudFormation does.
# cdkd keeps that parity but must name each survivor with its delete command.
#
# Phases:
#   1. Deploy; the integration is ACTIVE. Record what GetIntegration names.
#   2. CDKD_TEST_REMOVE=true: the template drops the integration. The deploy
#      deletes it and warns naming the collection id, the four policies and
#      the data source, each with its exact command; they still exist (cdkd
#      deleted nothing beyond the integration). The printed commands are then
#      run, which also proves them.
#   3. Re-deploy the integration (a new one: new collection, new policies).
#   4. Destroy; the same warning for the new survivors, which are then
#      deleted with the printed commands. Integration, collection, policies,
#      data source and state are gone.
#
# Required env vars:
#   STATE_BUCKET — cdkd state bucket (e.g. cdkd-state-{accountId})
#   AWS_REGION   — defaults to us-east-1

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

STACK="CdkdLogsIntegrationCompanionsExample"
REGION="${AWS_REGION:-us-east-1}"
# Per run: the state prefix and the integration name are this run's own, so
# cleanup deletes only what this run created and never another run's state.
RUN_ID="$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')"
STATE_PREFIX="cdkd-integ-8232-${RUN_ID}"
STATE_KEY="${STATE_PREFIX}/${STACK}/${REGION}/state.json"
INTEGRATION="cdkd-integ-logs-int-${RUN_ID}"
export CDKD_TEST_INTEGRATION_NAME="${INTEGRATION}"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
WORK="$(mktemp -d)"
# The record (GetIntegration details) of the integration that exists now, if any.
CURRENT_RECORD=""

# Reads the integration's details into <file>; fails when it does not exist.
read_details() { # usage: read_details <file>
  aws logs get-integration --integration-name "${INTEGRATION}" --region "${REGION}" --output json >"$1"
}

# The fields of a details file, one per call.
field() { # usage: field <file> <jq path under openSearchIntegrationDetails>
  jq -r ".integrationDetails.openSearchIntegrationDetails.$2 // empty" "$1"
}

collection_id() { # usage: collection_id <details file>
  field "$1" 'collection.collectionArn' | sed -n 's#.*:collection/\([a-z0-9][a-z0-9]*\)$#\1#p'
}

# The commands cdkd must print for a details file, in its order.
expected_commands() { # usage: expected_commands <details file>
  local f="$1" e n a l
  e="$(field "${f}" 'encryptionPolicy.policyName')"
  n="$(field "${f}" 'networkPolicy.policyName')"
  a="$(field "${f}" 'accessPolicy.policyName')"
  l="$(field "${f}" 'lifecyclePolicy.policyName')"
  echo "aws opensearch delete-direct-query-data-source --data-source-name $(field "${f}" 'dataSource.dataSourceName') --region ${REGION}"
  echo "aws opensearchserverless delete-collection --id $(collection_id "${f}") --region ${REGION}"
  echo "aws opensearchserverless delete-security-policy --type encryption --name ${e} --region ${REGION}"
  echo "aws opensearchserverless delete-security-policy --type network --name ${n} --region ${REGION}"
  echo "aws opensearchserverless delete-access-policy --type data --name ${a} --region ${REGION}"
  echo "aws opensearchserverless delete-lifecycle-policy --type retention --name ${l} --region ${REGION}"
}

# Deletes what a details file names (never the shared OpenSearch application).
# Each name is guarded to CloudWatch Logs' own spelling: an empty field would
# otherwise address nothing, or the wrong thing.
sweep_survivors() { ( # usage: sweep_survivors <details file>
  set +eu
  f="$1"
  ds="$(field "${f}" 'dataSource.dataSourceName')"
  case "${ds}" in
    cloudwatch_logs_?*) aws opensearch delete-direct-query-data-source --data-source-name "${ds}" --region "${REGION}" >/dev/null 2>&1 ;;
    *) echo "    WARN: teardown sweep refused a data source outside cloudwatch_logs_*: '${ds:-<empty>}'" >&2 ;;
  esac
  cid="$(collection_id "${f}")"
  case "${cid}" in
    ?*)
      aws opensearchserverless delete-collection --id "${cid}" --region "${REGION}" >/dev/null 2>&1
      for _ in $(seq 1 60); do
        n="$(aws opensearchserverless batch-get-collection --ids "${cid}" --region "${REGION}" \
          --query 'length(collectionDetails)' --output text 2>/dev/null)"
        [ "${n}" = "0" ] && break
        sleep 10
      done
      ;;
    *) echo "    WARN: teardown sweep refused an empty collection id" >&2 ;;
  esac
  for pair in "encryption:encryptionPolicy" "network:networkPolicy"; do
    p="$(field "${f}" "${pair#*:}.policyName")"
    case "${p}" in
      cloudwatch-logs-?*) aws opensearchserverless delete-security-policy --type "${pair%%:*}" --name "${p}" --region "${REGION}" >/dev/null 2>&1 ;;
      *) echo "    WARN: teardown sweep refused a policy outside cloudwatch-logs-*: '${p:-<empty>}'" >&2 ;;
    esac
  done
  p="$(field "${f}" 'accessPolicy.policyName')"
  case "${p}" in
    cloudwatch-logs-?*) aws opensearchserverless delete-access-policy --type data --name "${p}" --region "${REGION}" >/dev/null 2>&1 ;;
    *) echo "    WARN: teardown sweep refused a policy outside cloudwatch-logs-*: '${p:-<empty>}'" >&2 ;;
  esac
  p="$(field "${f}" 'lifecyclePolicy.policyName')"
  case "${p}" in
    cloudwatch-logs-?*) aws opensearchserverless delete-lifecycle-policy --type retention --name "${p}" --region "${REGION}" >/dev/null 2>&1 ;;
    *) echo "    WARN: teardown sweep refused a policy outside cloudwatch-logs-*: '${p:-<empty>}'" >&2 ;;
  esac
) }

cleanup() {
  echo "==> Cleanup"
  set +eu
  # This run's integration (its name is this run's own): read what it names
  # BEFORE anything deletes it -- the delete erases the link to its
  # collection, policies and data source.
  # Retried: a throttle must not read as "gone". Without the details (or a
  # record of the current integration, or proof it does not exist) nothing
  # below may delete it, or the collection's id is lost with it.
  # stdout and stderr apart: a CLI warning must not corrupt the JSON.
  integ="unknown"
  err=""
  for _ in 1 2 3 4 5; do
    if aws logs get-integration --integration-name "${INTEGRATION}" --region "${REGION}" \
      --output json >"${WORK}/cleanup.json" 2>"${WORK}/cleanup.err" \
      && jq -e . "${WORK}/cleanup.json" >/dev/null 2>&1; then
      integ="read"; break
    fi
    err="$(cat "${WORK}/cleanup.err" 2>/dev/null)"
    rm -f "${WORK}/cleanup.json"
    case "${err}" in
      *ResourceNotFoundException*) integ="absent"; break ;;
    esac
    sleep 5
  done
  if [ "${integ}" = unknown ] && [ -n "${CURRENT_RECORD:-}" ] && [ -s "${CURRENT_RECORD}" ]; then
    integ="recorded"
  fi
  # The role this run's state recorded, read before the state goes.
  if [ ! -s "${WORK}/role" ] && [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 cp "s3://${STATE_BUCKET:-}/${STATE_KEY}" - 2>/dev/null \
      | jq -r '.resources.DataSourceRole4B8362A3.physicalId // empty' >"${WORK}/role" 2>/dev/null
  fi
  # This run's own state prefix only. A failed destroy keeps the state and
  # its lock, so the record of what is left survives.
  destroyed=false
  if [ "${integ}" = unknown ]; then
    echo "    WARN: could not read integration ${INTEGRATION} (${err:-no valid answer}); left it and this run's state in place." >&2
    echo "    WARN: by hand: aws logs get-integration --integration-name ${INTEGRATION} --region ${REGION}, delete each collection/policy/data source it names, then delete the integration and s3://${STATE_BUCKET:-<unset>}/${STATE_PREFIX}/" >&2
  elif [ -f "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ] \
    && node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
      --state-prefix "${STATE_PREFIX}" --region "${REGION}" --yes >/dev/null 2>&1; then
    destroyed=true
  elif [ -n "${STATE_BUCKET:-}" ]; then
    # No state to destroy only on a CONFIRMED 404; a throttle or timeout keeps it.
    if aws s3api head-object --bucket "${STATE_BUCKET:-}" --key "${STATE_KEY}" \
      >/dev/null 2>"${WORK}/head.err"; then
      :
    elif head="$(cat "${WORK}/head.err" 2>/dev/null)" && grep -qE '\(404\)|Not Found' <<<"${head}"; then
      destroyed=true # the run's own destroy already removed it
    else
      echo "    WARN: could not confirm the state is gone (${head}); keeping it" >&2
    fi
  fi
  [ "${integ}" != unknown ] \
    && aws logs delete-integration --integration-name "${INTEGRATION}" --force --region "${REGION}" >/dev/null 2>&1
  for f in "${WORK}/cleanup.json" "${WORK}"/phase*.json; do [ -s "${f}" ] && sweep_survivors "${f}"; done
  role="$(cat "${WORK}/role" 2>/dev/null)"
  case "${role}" in
    ?*)
      for p in $(aws iam list-role-policies --role-name "${role}" --query 'PolicyNames[]' --output text 2>/dev/null); do
        aws iam delete-role-policy --role-name "${role}" --policy-name "${p}" >/dev/null 2>&1
      done
      aws iam delete-role --role-name "${role}" >/dev/null 2>&1
      ;;
  esac
  if [ "${destroyed}" = true ]; then
    aws s3 rm "s3://${STATE_BUCKET:-}/${STATE_PREFIX}/" --recursive >/dev/null 2>&1
  else
    echo "    WARN: state destroy failed; kept s3://${STATE_BUCKET:-<unset>}/${STATE_PREFIX}/" >&2
  fi
  rm -rf "${WORK}"
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first" >&2; exit 1; }
[ -d node_modules ] || npm install
# Nothing to pre-clean: the state prefix and the integration name are new.

# CloudWatch Logs holds one integration per account and region.
OTHER="$(aws logs list-integrations --region "${REGION}" --query 'integrationSummaries[].integrationName' --output text)"
[ -z "${OTHER}" ] || { echo "FAIL: premise: another integration exists in ${REGION} (${OTHER}); one per account" >&2; exit 1; }

wait_active() {
  local st=""
  for _ in $(seq 1 60); do
    st="$(aws logs list-integrations --region "${REGION}" \
      --query "integrationSummaries[?integrationName=='${INTEGRATION}'].integrationStatus" --output text)" || return 1
    [ "${st}" = "ACTIVE" ] && return 0
    [ "${st}" = "FAILED" ] && break
    sleep 15
  done
  echo "FAIL: integration ${INTEGRATION} is '${st}', expected ACTIVE" >&2
  exit 1
}

# Every survivor of <details file> still exists (cdkd deleted none of them).
assert_survivors_exist() { # usage: assert_survivors_exist <details file> <label>
  local f="$1" cid n
  cid="$(collection_id "${f}")"
  n="$(aws opensearchserverless batch-get-collection --ids "${cid}" --region "${REGION}" \
    --query 'length(collectionDetails)' --output text)" || return 1
  [ "${n}" = "1" ] || { echo "FAIL: $2: collection ${cid} is gone (cdkd must leave it, as CloudFormation does)" >&2; exit 1; }
  aws opensearchserverless get-security-policy --type encryption --name "$(field "${f}" 'encryptionPolicy.policyName')" \
    --region "${REGION}" >/dev/null || { echo "FAIL: $2: the encryption policy is gone" >&2; exit 1; }
  aws opensearchserverless get-security-policy --type network --name "$(field "${f}" 'networkPolicy.policyName')" \
    --region "${REGION}" >/dev/null || { echo "FAIL: $2: the network policy is gone" >&2; exit 1; }
  aws opensearchserverless get-access-policy --type data --name "$(field "${f}" 'accessPolicy.policyName')" \
    --region "${REGION}" >/dev/null || { echo "FAIL: $2: the data access policy is gone" >&2; exit 1; }
  n="$(aws opensearchserverless batch-get-lifecycle-policy --region "${REGION}" \
    --identifiers "type=retention,name=$(field "${f}" 'lifecyclePolicy.policyName')" \
    --query 'length(lifecyclePolicyDetails)' --output text)" || return 1
  [ "${n}" = "1" ] || { echo "FAIL: $2: the lifecycle policy is gone" >&2; exit 1; }
  aws opensearch get-direct-query-data-source --data-source-name "$(field "${f}" 'dataSource.dataSourceName')" \
    --region "${REGION}" >/dev/null || { echo "FAIL: $2: the data source is gone" >&2; exit 1; }
}

# The warning names every survivor with its exact command.
assert_warned() { # usage: assert_warned <details file> <log file> <label>
  local cmd
  grep -q "leaves in AWS" "$2" || { cat "$2"; echo "FAIL: $3: no warning about what the delete leaves" >&2; exit 1; }
  grep -q "OpenSearch Compute Unit (OCU) hours" "$2" || { cat "$2"; echo "FAIL: $3: the warning does not say the collection bills" >&2; exit 1; }
  while IFS= read -r cmd; do
    grep -qF -- "${cmd}" "$2" || { cat "$2"; echo "FAIL: $3: the warning lacks: ${cmd}" >&2; exit 1; }
  done < <(expected_commands "$1")
}

# Runs the commands the warning printed for these survivors, then waits
# for each to be gone.
run_printed() { # usage: run_printed <details file> <log file>
  local cmd cid
  while IFS= read -r cmd; do
    grep -qF -- "${cmd}" "$2"
    # shellcheck disable=SC2086 # the command is cdkd's printed, unquoted words
    ${cmd} >/dev/null
    case "${cmd}" in
      *delete-collection*)
        cid="$(collection_id "$1")"
        for _ in $(seq 1 60); do
          [ "$(aws opensearchserverless batch-get-collection --ids "${cid}" --region "${REGION}" \
            --query 'length(collectionDetails)' --output text)" = "0" ] && break
          sleep 10
        done
        ;;
    esac
  done < <(expected_commands "$1")
  cid="$(collection_id "$1")"
  [ "$(aws opensearchserverless batch-get-collection --ids "${cid}" --region "${REGION}" \
    --query 'length(collectionDetails)' --output text)" = "0" ] \
    || { echo "FAIL: collection ${cid} remains after its printed delete" >&2; exit 1; }
  assert_gone "encryption policy remains after its printed delete" \
    aws opensearchserverless get-security-policy --type encryption --name "$(field "$1" 'encryptionPolicy.policyName')" --region "${REGION}"
  assert_gone "network policy remains after its printed delete" \
    aws opensearchserverless get-security-policy --type network --name "$(field "$1" 'networkPolicy.policyName')" --region "${REGION}"
  assert_gone "data access policy remains after its printed delete" \
    aws opensearchserverless get-access-policy --type data --name "$(field "$1" 'accessPolicy.policyName')" --region "${REGION}"
  assert_gone "data source remains after its printed delete" \
    aws opensearch get-direct-query-data-source --data-source-name "$(field "$1" 'dataSource.dataSourceName')" --region "${REGION}"
}

echo "==> Phase 1: deploy the integration"
env -u CDKD_TEST_REMOVE node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --state-prefix "${STATE_PREFIX}" --region "${REGION}" --require-approval never
wait_active
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '.resources.DataSourceRole4B8362A3.physicalId // empty' >"${WORK}/role"
read_details "${WORK}/phase1.json"
CURRENT_RECORD="${WORK}/phase1.json"
[ -n "$(collection_id "${WORK}/phase1.json")" ] || { cat "${WORK}/phase1.json"; echo "FAIL: premise: GetIntegration names no collection" >&2; exit 1; }
echo "    OK: ACTIVE, collection $(collection_id "${WORK}/phase1.json")"

echo "==> Phase 2: remove the integration from the template"
CDKD_TEST_REMOVE=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --state-prefix "${STATE_PREFIX}" --region "${REGION}" --require-approval never >"${WORK}/phase2.log" 2>&1 \
  || { cat "${WORK}/phase2.log"; echo "FAIL: the removal deploy failed" >&2; exit 1; }
assert_gone "integration ${INTEGRATION} remains after the removal deploy" \
  aws logs get-integration --integration-name "${INTEGRATION}" --region "${REGION}"
assert_survivors_exist "${WORK}/phase1.json" "removal"
assert_warned "${WORK}/phase1.json" "${WORK}/phase2.log" "removal"
run_printed "${WORK}/phase1.json" "${WORK}/phase2.log"
grep -qF "delete-application" "${WORK}/phase2.log" \
  && { cat "${WORK}/phase2.log"; echo "FAIL: the warning printed a delete for the shared OpenSearch application" >&2; exit 1; }
echo "    OK: the removal deploy named each survivor; its printed commands deleted them"

echo "==> Phase 3: deploy the integration again"
CURRENT_RECORD="" # a new integration: phase 1's record no longer describes it
env -u CDKD_TEST_REMOVE node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --state-prefix "${STATE_PREFIX}" --region "${REGION}" --require-approval never
wait_active
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '.resources.DataSourceRole4B8362A3.physicalId // empty' >"${WORK}/role"
read_details "${WORK}/phase3.json"
CURRENT_RECORD="${WORK}/phase3.json"
echo "    OK: ACTIVE, collection $(collection_id "${WORK}/phase3.json")"

echo "==> Phase 4: destroy"
env -u CDKD_TEST_REMOVE node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --state-prefix "${STATE_PREFIX}" --region "${REGION}" --force >"${WORK}/phase4.log" 2>&1 \
  || { cat "${WORK}/phase4.log"; echo "FAIL: destroy failed" >&2; exit 1; }
assert_gone "integration ${INTEGRATION} remains after destroy" \
  aws logs get-integration --integration-name "${INTEGRATION}" --region "${REGION}"
assert_survivors_exist "${WORK}/phase3.json" "destroy"
assert_warned "${WORK}/phase3.json" "${WORK}/phase4.log" "destroy"
run_printed "${WORK}/phase3.json" "${WORK}/phase4.log"
grep -qF "delete-application" "${WORK}/phase4.log" \
  && { cat "${WORK}/phase4.log"; echo "FAIL: the warning printed a delete for the shared OpenSearch application" >&2; exit 1; }
assert_gone "state remains" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: destroy named each survivor; its printed commands deleted them; state gone"

trap - EXIT INT TERM
cleanup
echo ""
echo "[verify] PASS — logs-integration-companions: deleting an OpenSearch integration (template removal and destroy) names the collection, four policies and data source CloudWatch Logs leaves, with commands that delete them"
