#!/usr/bin/env bash
# verify.sh — cdkd Synthetics Canary (CC-API) integ.
# Regression guard for the failed-create remnant cleanup: the canary create
# materializes the entity before stabilizing it, and the IAM-propagation race
# routinely fails the first attempt — without the cleanup every retry dies
# with AlreadyExists and the ERROR canary orphans. Deploy succeeding at all
# exercises the fix whenever the race fires (it did on both /hunt-bugs runs).
# Phases: deploy -> assert canary -> UPDATE (schedule + script) -> destroy -> orphan sweep.
# The second canary runs syn-nodejs-puppeteer-10.0, whose code is a layer: its
# script change is a whole-object op on Code, which must carry the live
# read-only Code.SourceLocationArn or Cloud Control refuses it (#6553).
# A raced first attempt has already had its code layer published, named
# cwsyn-<name>-<that attempt's canary Id>; the remnant cleanup must delete it
# (#7997). Any cwsyn-* layer whose Id is not a live canary's is that leak.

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

STACK="CdkdSyntheticsCanaryExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
CANARY="cdkd-integ-canary"
# The puppeteer 10.0 canary (#6553); its cwsyn-* names share the CANARY prefix.
LCANARY="cdkd-integ-canary-l10"
BUCKET="$(echo "${STACK}" | tr '[:upper:]' '[:lower:]')-artifacts"
# Resolve the built CLI path without a `cd` into dist/ that fails cryptically
# (aborting under `set -e`) when dist/ is unbuilt -- the friendly guard below
# reports it instead. We are in the fixture dir, three levels below repo root.
LOCAL_DIST="${PWD}/../../../dist/cli.js"

sweep_canary_backend() {
  # Synthetics provisions a backing Lambda (cwsyn-<name>-<uuid>) + log group.
  # The CC delete handler removes them on the happy path; sweep defensively
  # for interrupted runs.
  for fn in $(aws lambda list-functions --region "${REGION}" \
    --query "Functions[?starts_with(FunctionName,'cwsyn-${CANARY}')].FunctionName" --output text 2>/dev/null); do
    aws lambda delete-function --function-name "${fn}" --region "${REGION}" >/dev/null 2>&1 || true
  done
  for lg in $(aws logs describe-log-groups --region "${REGION}" \
    --log-group-name-prefix "/aws/lambda/cwsyn-${CANARY}" \
    --query "logGroups[].logGroupName" --output text 2>/dev/null); do
    aws logs delete-log-group --log-group-name "${lg}" --region "${REGION}" >/dev/null 2>&1 || true
  done
  # A puppeteer <= 10.0 canary's code layer: the delete removes only its
  # latest version, so an UPDATE's earlier versions stay in the account.
  for layer in $(aws lambda list-layers --region "${REGION}" \
    --query "Layers[?starts_with(LayerName,'cwsyn-${CANARY}')].LayerName" --output text 2>/dev/null); do
    for v in $(aws lambda list-layer-versions --layer-name "${layer}" --region "${REGION}" \
      --query "LayerVersions[].Version" --output text 2>/dev/null); do
      aws lambda delete-layer-version --layer-name "${layer}" --version-number "${v}" --region "${REGION}" >/dev/null 2>&1 || true
    done
  done
}

# #8375: a fresh role, a separate per-run tag and the Id we saw immediately
# after failure constrain teardown, including the EXIT trap, to this run.
REPLICA_ARMED=false
REPLICA_DELETE_SENT=false
REPLICA_LOG=""
DESTROY_LOG=""
REPLICA_ID=""
replica_id() {
  local model
  model=$(aws synthetics get-canary --name "${REPLICA_NAME}" --region "${REGION}" --output json) || return 1
  jq -er --arg name "${REPLICA_NAME}" --arg role "${REPLICA_ROLE}" --arg probe "${REPLICA_TAG}" '
    .Canary | select(.Name == $name and .ExecutionRoleArn == $role and .Tags.Probe == $probe)
    | .Id | select(type == "string" and length > 0)' <<<"${model}"
}
remove_replica_canary() {
  local current
  [ "${REPLICA_DELETE_SENT}" = false ] || return 0
  if [ -z "${REPLICA_ID}" ] && (gone_probe aws synthetics get-canary --name "${REPLICA_NAME}" --region "${REGION}"); then
    # Failure before CREATE: nothing to identify or delete.
    return 0
  fi
  current=$(replica_id) || { echo "FAIL: #8375 cannot identify the test canary, refusing teardown" >&2; return 1; }
  if [ -n "${REPLICA_ID}" ] && [ "${REPLICA_ID}" != "${current}" ]; then
    echo "FAIL: #8375 the canary ID changed, refusing teardown" >&2
    return 1
  fi
  REPLICA_ID="${current}"
  aws synthetics delete-canary --name "${REPLICA_NAME}" --region "${REGION}" --delete-lambda || return 1
  REPLICA_DELETE_SENT=true
}
wait_for_replica_removal() {
  local location="$1" i
  for ((i=0; i<30; i++)); do
    if gone_probe aws synthetics get-canary --name "${REPLICA_NAME}" --region "${location}"; then return 0; fi
    sleep 5
  done
  assert_gone "test canary remains in ${location}" aws synthetics get-canary --name "${REPLICA_NAME}" --region "${location}"
}

# The invalid trust policy prevents execution. A prefix alone does not
# identify a backend resource as ours, so report any residue in either
# region instead of deleting somebody else's function, layer or logs.
check_replica_backend() {
  local location="$1" left
  left=$(aws lambda list-functions --region "${location}" \
    --query "Functions[?starts_with(FunctionName,'cwsyn-${REPLICA_NAME}-')].FunctionName" --output text) || return 1
  [ -z "${left}" ] || { echo "FAIL: #8375 backing Lambda in ${location}" >&2; return 1; }
  left=$(aws lambda list-layers --region "${location}" \
    --query "Layers[?starts_with(LayerName,'cwsyn-${REPLICA_NAME}-')].LayerName" --output text) || return 1
  [ -z "${left}" ] || { echo "FAIL: #8375 code layer in ${location}" >&2; return 1; }
  left=$(aws logs describe-log-groups --region "${location}" \
    --log-group-name-prefix "/aws/lambda/cwsyn-${REPLICA_NAME}-" --query 'logGroups[].logGroupName' --output text) || return 1
  [ -z "${left}" ] || { echo "FAIL: #8375 log group in ${location}" >&2; return 1; }
}

# A failed deploy can stop before rollback or destroy removes the test role.
remove_replica_role() {
  local model
  if gone_probe aws iam get-role --role-name "${REPLICA_NAME}-role"; then return 0; fi
  model=$(aws iam get-role --role-name "${REPLICA_NAME}-role" --output json) || return 1
  jq -e --arg arn "${REPLICA_ROLE}" --arg marker "cdkd replica probe ${REPLICA_TAG}" \
    '.Role.Arn == $arn and .Role.Description == $marker' <<<"${model}" >/dev/null || return 1
  aws iam delete-role --role-name "${REPLICA_NAME}-role" || return 1
  assert_gone "test role remains after teardown" aws iam get-role --role-name "${REPLICA_NAME}-role"
}

cleanup() {
  echo "==> Cleanup"
  set +eu
  [ -z "${REPLICA_LOG}" ] || rm -f -- "${REPLICA_LOG}"
  [ -z "${DESTROY_LOG}" ] || rm -f -- "${DESTROY_LOG}"
  if [ "${REPLICA_ARMED}" = true ]; then
    remove_replica_canary
    # Deleting the primary also removes its replicas. Check both independently
    # even if one probe fails, without issuing a delete by replica name.
    local location
    for location in "${REGION}" "${REPLICA_REGION}"; do
      (wait_for_replica_removal "${location}") || echo "FAIL: #8375 verify ${REPLICA_NAME} in ${location}" >&2
      check_replica_backend "${location}" || echo "FAIL: #8375 check the backend for ${REPLICA_NAME} in ${location}" >&2
    done
    (remove_replica_role) || echo "FAIL: #8375 could not verify and remove ${REPLICA_NAME}-role" >&2
  fi
  [ -x "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  aws synthetics delete-canary --name "${CANARY}" --region "${REGION}" >/dev/null 2>&1 || true
  aws synthetics delete-canary --name "${LCANARY}" --region "${REGION}" --delete-lambda >/dev/null 2>&1 || true
  aws s3 rb "s3://${BUCKET}" --force >/dev/null 2>&1 || true
  sweep_canary_backend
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
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first" >&2; exit 1; }
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"; cleanup

echo "==> Deploy (base: rate(30 minutes))"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

STATE=$(aws synthetics get-canary --name "${CANARY}" --region "${REGION}" \
  --query 'Canary.Status.State' --output text)
if [ "${STATE}" != "READY" ] && [ "${STATE}" != "STOPPED" ]; then
  echo "FAIL: canary state is '${STATE}', expected READY/STOPPED" >&2
  exit 1
fi
EXPR=$(aws synthetics get-canary --name "${CANARY}" --region "${REGION}" \
  --query 'Canary.Schedule.Expression' --output text)
[ "${EXPR}" = "rate(30 minutes)" ] || { echo "FAIL: base schedule is '${EXPR}'" >&2; exit 1; }
echo "    OK: canary reached AWS (State: ${STATE}, Schedule: ${EXPR})"
BASE_LAYER=$(aws synthetics get-canary --name "${LCANARY}" --region "${REGION}" \
  --query 'Canary.Code.SourceLocationArn' --output text)
[ -n "${BASE_LAYER}" ] && [ "${BASE_LAYER}" != "None" ] \
  || { echo "FAIL: the puppeteer 10.0 canary has no Code.SourceLocationArn" >&2; exit 1; }

# #7997: every cwsyn-* layer must belong to a live canary (its Id in the
# name). A layer named after another Id is a failed attempt's, left behind.
CANARY_ID=$(aws synthetics get-canary --name "${CANARY}" --region "${REGION}" --query 'Canary.Id' --output text)
LCANARY_ID=$(aws synthetics get-canary --name "${LCANARY}" --region "${REGION}" --query 'Canary.Id' --output text)
[ -n "${CANARY_ID}" ] && [ -n "${LCANARY_ID}" ] || { echo "FAIL: could not read the canary Ids" >&2; exit 1; }
foreign_layers() {
  local layers
  layers=$(aws lambda list-layers --region "${REGION}" \
    --query "Layers[?starts_with(LayerName,'cwsyn-${CANARY}')].LayerName" --output text) || return 1
  for layer in ${layers}; do
    case "${layer}" in
      "cwsyn-${CANARY}-${CANARY_ID}" | "cwsyn-${LCANARY}-${LCANARY_ID}") ;;
      *) echo "${layer}" ;;
    esac
  done
}
FOREIGN=$(foreign_layers) || { echo "FAIL: could not list the cwsyn-* layers" >&2; exit 1; }
[ -z "${FOREIGN}" ] || { echo "FAIL: a failed attempt's code layer was left behind: ${FOREIGN}" >&2; exit 1; }
echo "    OK: every cwsyn-* layer belongs to a live canary (${CANARY_ID}, ${LCANARY_ID})"

echo "==> UPDATE (schedule -> rate(1 hour); the 10.0 canary's script -> 'ok-v2')"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

EXPR=$(aws synthetics get-canary --name "${CANARY}" --region "${REGION}" \
  --query 'Canary.Schedule.Expression' --output text)
[ "${EXPR}" = "rate(1 hour)" ] || { echo "FAIL: updated schedule is '${EXPR}'" >&2; exit 1; }
echo "    OK: in-place UPDATE reached AWS (Schedule: ${EXPR})"
NEW_LAYER=$(aws synthetics get-canary --name "${LCANARY}" --region "${REGION}" \
  --query 'Canary.Code.SourceLocationArn' --output text)
[ "${NEW_LAYER}" != "${BASE_LAYER}" ] \
  || { echo "FAIL: script change published no new code layer (${NEW_LAYER})" >&2; exit 1; }
LAYER_URL=$(aws lambda get-layer-version-by-arn --arn "${NEW_LAYER}" --region "${REGION}" \
  --query 'Content.Location' --output text)
LAYER_ZIP="$(mktemp -d)/layer.zip"
curl -fsS -o "${LAYER_ZIP}" "${LAYER_URL}"
if ! unzip -p "${LAYER_ZIP}" | grep -q "ok-v2"; then
  rm -rf "$(dirname "${LAYER_ZIP}")"
  echo "FAIL: the canary's new code layer does not carry the updated script" >&2
  exit 1
fi
rm -rf "$(dirname "${LAYER_ZIP}")"
echo "    OK: script UPDATE reached AWS (code layer ${BASE_LAYER##*:} -> ${NEW_LAYER##*:})"

echo "==> #8375: failed multi-location create"
REPLICA_NAME="cdkd-r-$(openssl rand -hex 7)"
REPLICA_TAG="$(openssl rand -hex 16)"
REPLICA_REGION=us-west-2
if [ "${REGION}" = "${REPLICA_REGION}" ]; then REPLICA_REGION=us-east-1; fi
BASE_ROLE=$(aws synthetics get-canary --name "${CANARY}" --region "${REGION}" --query 'Canary.ExecutionRoleArn' --output text)
REPLICA_ROLE="${BASE_ROLE%:role/*}:role/${REPLICA_NAME}-role"
assert_gone "replica test role already exists" aws iam get-role --role-name "${REPLICA_NAME}-role"
for location in "${REGION}" "${REPLICA_REGION}"; do
  assert_gone "replica test name occupied in ${location}" aws synthetics get-canary --name "${REPLICA_NAME}" --region "${location}"
  check_replica_backend "${location}"
done
REPLICA_LOG=$(mktemp)
REPLICA_ARMED=true
if CDKD_TEST_REPLICA_NAME="${REPLICA_NAME}" CDKD_TEST_REPLICA_TAG="${REPLICA_TAG}" \
  CDKD_TEST_REPLICA_REGION="${REPLICA_REGION}" CDKD_TEST_UPDATE=true \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --verbose >"${REPLICA_LOG}" 2>&1; then
  echo "FAIL: #8375 expected Lambda to refuse the execution role" >&2
  exit 1
fi
if ! grep -Fq 'The role defined for the function cannot be assumed by Lambda' "${REPLICA_LOG}"; then
  tail -30 "${REPLICA_LOG}" >&2
  echo "FAIL: #8375 did not reach the Lambda trust refusal" >&2
  exit 1
fi
if ! grep -Fq 'cdkd cannot verify ownership by name' "${REPLICA_LOG}" ||
   [ "$(grep -Fc 'Create request submitted for ReplicaCanary,' "${REPLICA_LOG}")" != 1 ] ||
   grep -Fq 'Delete request submitted for ReplicaCanary,' "${REPLICA_LOG}"; then
  echo "FAIL: #8375 expected one CREATE, no compensating DELETE and an ownership warning" >&2
  exit 1
fi
REPLICA_ID=$(replica_id)
# Inspect the actual persisted failure from this attempt, after rollback.
EVENT_KEY=$(aws s3api list-objects-v2 --bucket "${STATE_BUCKET}" --prefix "cdkd/${STACK}/${REGION}/deployments/" --output json |
  jq -er '[.Contents[] | select(.Key | endswith(".jsonl"))] | max_by(.LastModified).Key')
aws s3 cp "s3://${STATE_BUCKET}/${EVENT_KEY}" - | jq -es --arg name "${REPLICA_NAME}" '
  any(.[]; .eventType == "RESOURCE_FAILED" and .logicalId == "ReplicaCanary" and
    (.error.message | contains($name) and contains("canary ID") and contains("execution role") and
      contains("cannot be assumed by Lambda") and contains("get-resource-request-status --request-token")))' >/dev/null ||
  { echo "FAIL: #8375 the deployment event lost the original failure or the recovery handle" >&2; exit 1; }
echo "    OK: original failure and recovery instructions recorded for ${REPLICA_NAME}"

echo "==> Destroy"
DESTROY_LOG="$(mktemp)"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force >"${DESTROY_LOG}" 2>&1 \
  || { cat "${DESTROY_LOG}"; echo "FAIL: destroy failed" >&2; exit 1; }
# go-to-k/cdkd#8232: the delete removes the CURRENT code layer version only;
# the destroy names the earlier one with the command that deletes it.
L10_LAYER="cwsyn-${LCANARY}-${LCANARY_ID}"
L10_LEFT="aws lambda delete-layer-version --layer-name ${L10_LAYER} --version-number ${BASE_LAYER##*:} --region ${REGION}"
grep -qF -- "${L10_LEFT}" "${DESTROY_LOG}" \
  || { cat "${DESTROY_LOG}"; echo "FAIL: #8232: the destroy did not name the kept layer version: ${L10_LEFT}" >&2; exit 1; }
grep -qF -- "--version-number ${NEW_LAYER##*:} " "${DESTROY_LOG}" \
  && { cat "${DESTROY_LOG}"; echo "FAIL: #8232: the destroy named the deleted current layer version" >&2; exit 1; }
# shellcheck disable=SC2086 # cdkd's printed command, unquoted words
${L10_LEFT} >/dev/null
L10_VERSIONS=$(aws lambda list-layer-versions --layer-name "${L10_LAYER}" --region "${REGION}" \
  --query 'length(LayerVersions)' --output text)
[ "${L10_VERSIONS}" = "0" ] || { echo "FAIL: #8232: ${L10_VERSIONS} layer versions remain after the printed delete" >&2; exit 1; }
echo "    OK: destroy named the kept layer version ${BASE_LAYER##*:}; its printed command deleted it (#8232)"

# A later destroy must not adopt the unverified name as an orphan.
[ "$(replica_id)" = "${REPLICA_ID}" ] || { echo "FAIL: #8375 lost the unverified canary on destroy" >&2; exit 1; }
remove_replica_canary
for location in "${REGION}" "${REPLICA_REGION}"; do
  wait_for_replica_removal "${location}"
  check_replica_backend "${location}"
done
assert_gone "test role remains after destroy" aws iam get-role --role-name "${REPLICA_NAME}-role"
REPLICA_ARMED=false
echo "    OK: inspected and removed this run's failed canary (#8375)"

assert_gone "canary still exists after destroy" aws synthetics get-canary --name "${CANARY}" --region "${REGION}"
assert_gone "puppeteer 10.0 canary still exists after destroy" aws synthetics get-canary --name "${LCANARY}" --region "${REGION}"
echo "    OK: canaries gone"
LEFT=$(aws lambda list-functions --region "${REGION}" \
  --query "Functions[?starts_with(FunctionName,'cwsyn-${CANARY}')].FunctionName" --output text)
[ -n "${LEFT}" ] && { echo "FAIL: backing lambda remains: ${LEFT}" >&2; exit 1; }
echo "    OK: no cwsyn-* backing lambda remains"
FOREIGN=$(foreign_layers) || { echo "FAIL: could not list the cwsyn-* layers" >&2; exit 1; }
[ -z "${FOREIGN}" ] || { echo "FAIL: a failed attempt's code layer was left behind: ${FOREIGN}" >&2; exit 1; }
echo "    OK: no cwsyn-* layer of a failed attempt remains"
assert_gone "artifacts bucket remains" aws s3api head-bucket --bucket "${BUCKET}"
echo "    OK: artifacts bucket gone"
assert_gone "state remains" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state gone"
echo ""
echo "==> synthetics-canary test passed"
