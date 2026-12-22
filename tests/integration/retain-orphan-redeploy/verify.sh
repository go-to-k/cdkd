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

# SQS answers a just-deleted queue for up to 60 s and a throttle is not an answer, so retry.
queue_state() { # usage: queue_state <url> <exists|gone>
  local url="$1" want="$2" out="" i
  for i in $(seq 1 15); do
    if out="$(aws sqs get-queue-attributes --queue-url "${url}" --attribute-names QueueArn 2>&1)"; then
      [ "${want}" = exists ] && return 0
    elif grep -qiE 'NonExistentQueue|does not exist' <<<"${out}"; then
      [ "${want}" = gone ] && return 0
      return 1
    fi
    sleep 6
  done
  echo "FAIL: queue ${url} is still not '${want}' after ~90 s: ${out:-it still answers}" >&2
  exit 1
}

# The stackInstanceId is piped from S3 into node and must never be printed.
state_name_suffix() { # usage: state_name_suffix <state-key> <logicalId> <generation>
  aws s3 cp "s3://${STATE_BUCKET}/$1" - | node -e '
const { createHash } = require("node:crypto");
let raw = "";
process.stdin.on("data", (c) => (raw += c)).on("end", () => {
  const [logicalId, generation] = process.argv.slice(1);
  const id = JSON.parse(raw).stackInstanceId;
  if (typeof id !== "string" || id === "" || !/^(0|[1-9][0-9]*)$/.test(generation ?? "")) {
    process.stderr.write("state.json carries no stackInstanceId, or the generation is not a number\n");
    process.exit(1);
  }
  const hash = createHash("sha256").update(id).update("\0").update(logicalId);
  if (generation !== "0") hash.update("\0").update(generation);
  process.stdout.write(hash.digest("hex").slice(0, 12));
});' "$2" "$3"
}

delete_role_best_effort() { # usage: delete_role_best_effort <name>
  (
  set +eu
  [ -n "$1" ] || exit 0
  for p in $(aws iam list-role-policies --role-name "$1" \
    --query 'PolicyNames[]' --output text 2>/dev/null); do
    aws iam delete-role-policy --role-name "$1" --policy-name "${p}" >/dev/null 2>&1
  done
  for a in $(aws iam list-attached-role-policies --role-name "$1" \
    --query 'AttachedPolicies[].PolicyArn' --output text 2>/dev/null); do
    aws iam detach-role-policy --role-name "$1" --policy-arn "${a}" >/dev/null 2>&1
  done
  aws iam delete-role --role-name "$1" >/dev/null 2>&1
  )
}

cd "$(dirname "$0")"

export AWS_PAGER=""

STACK="CdkdRetainOrphanRedeployExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"

ROLE_NAME=""
ROLE_LOGICAL_ID=""
SQUAT_ROLE_NAME=""
REDEPLOY_LOG=""
ADOPT_STACK="CdkdRetainOrphanAdoptExample"
ADOPT_STATE_KEY="cdkd/${ADOPT_STACK}/${REGION}/state.json"
ADOPT_ORPHAN_NAME=""
ADOPT_ROLE_NAME=""
ADOPT_ROLE_NAME_2=""
KEPT_TOPIC_ARN=""
KEPT_TOPIC_ARN_2=""
ADOPT_LOGICAL_ID=""
ADOPT_LOG=""
ORPHAN_STACK="CdkdRetainOrphanResourceExample"
ORPHAN_STATE_KEY="cdkd/${ORPHAN_STACK}/${REGION}/state.json"
ORPHAN_QUEUE_URL=""
REFUSE_LOG=""
REDEPLOY_ORPHAN_LOG=""
DESTROY_ORPHAN_LOG=""

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -x "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" \
      --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" \
      --yes
  fi
  delete_role_best_effort "${ROLE_NAME}"
  delete_role_best_effort "${SQUAT_ROLE_NAME}"
  if [ -x "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    node "${LOCAL_DIST}" state destroy "${ADOPT_STACK}" \
      --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" \
      --yes
  fi
  delete_role_best_effort "${ADOPT_ORPHAN_NAME}"
  delete_role_best_effort "${ADOPT_ROLE_NAME}"
  delete_role_best_effort "${ADOPT_ROLE_NAME_2}"
  for t in "${KEPT_TOPIC_ARN}" "${KEPT_TOPIC_ARN_2}"; do
    [ -n "${t}" ] && aws sns delete-topic --topic-arn "${t}" >/dev/null 2>&1
  done
  if [ -x "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    node "${LOCAL_DIST}" state destroy "${ORPHAN_STACK}" \
      --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" \
      --yes
  fi
  if [ -n "${ORPHAN_QUEUE_URL}" ]; then
    aws sqs delete-queue --queue-url "${ORPHAN_QUEUE_URL}" >/dev/null 2>&1
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${ORPHAN_STATE_KEY}" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${ORPHAN_STACK}/${REGION}/lock.json" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/${ADOPT_STATE_KEY}" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${ADOPT_STACK}/${REGION}/lock.json" >/dev/null 2>&1
    # The case guard keeps an empty name from widening the recursive delete.
    case "${ADOPT_STACK}" in
      CdkdRetainOrphanAdopt?*)
        aws s3 rm "s3://${STATE_BUCKET}/cdkd/${ADOPT_STACK}/" --recursive >/dev/null 2>&1
        ;;
      *) echo "teardown sweep refused: ADOPT_STACK='${ADOPT_STACK}'" >&2 ;;
    esac
  fi
  rm -f "${REDEPLOY_LOG:-}" "${ADOPT_LOG:-}" "${REFUSE_LOG:-}" "${REDEPLOY_ORPHAN_LOG:-}" "${DESTROY_ORPHAN_LOG:-}"
  set -eu
}

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET is required" >&2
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

echo "==> Phase 1: deploy (role under a cdkd-GENERATED name)"
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
ROLE_LOGICAL_ID=$(echo "${STATE}" | jq -r \
  '[.resources | to_entries[] | select(.value.resourceType == "AWS::IAM::Role") | .key] | first // ""')
ROLE_NAME=$(echo "${STATE}" | jq -r --arg k "${ROLE_LOGICAL_ID}" '.resources[$k].physicalId // ""')
if [ -z "${ROLE_LOGICAL_ID}" ] || [ -z "${ROLE_NAME}" ] || [ "${ROLE_NAME}" = "null" ]; then
  echo "FAIL: could not resolve the role's logical id / physical id from state" >&2
  echo "${STATE}" | jq '{resources: (.resources | keys)}' >&2
  exit 1
fi
echo "    logicalId=${ROLE_LOGICAL_ID} role=${ROLE_NAME}"

ROLE_BASE="${STACK}-${ROLE_LOGICAL_ID}"
ROLE_BASE="${ROLE_BASE:0:51}"
ROLE_BASE="${ROLE_BASE%%-}"
if ! grep -qE "^${ROLE_BASE}-[0-9a-f]{12}\$" <<<"${ROLE_NAME}"; then
  echo "FAIL: '${ROLE_NAME}' is not the cdkd derivation ${ROLE_BASE}-<12 hex> of ${STACK}/${ROLE_LOGICAL_ID} —" >&2
  echo "      the collision diagnosis under test would not fire for it" >&2
  exit 1
fi
ROLE_SUFFIX_G0="$(state_name_suffix "${STATE_KEY}" "${ROLE_LOGICAL_ID}" 0)" || exit 1
if [ "${ROLE_NAME}" != "${ROLE_BASE}-${ROLE_SUFFIX_G0}" ]; then
  echo "FAIL: '${ROLE_NAME}' does not end in the generation-0 suffix derived from state.json's stackInstanceId (${ROLE_SUFFIX_G0})" >&2
  exit 1
fi

echo "==> Phase 2: drop the role's state record, leave the role in AWS"
# Orphan with `--resource`, not the whole stack: the stack must keep its instance id for the
# generation-1 name.
node "${LOCAL_DIST}" state orphan "${STACK}" --resource "${ROLE_LOGICAL_ID}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
ORPHANED_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)
if [ "$(printf '%s' "${ORPHANED_STATE}" | jq -r --arg k "${ROLE_LOGICAL_ID}" '.resources | has($k)')" != "false" ]; then
  echo "FAIL: the role's record survived 'cdkd state orphan --resource ${ROLE_LOGICAL_ID}'" >&2
  exit 1
fi
if [ "$(printf '%s' "${ORPHANED_STATE}" | jq -r '.stackInstanceId // "" | length > 0')" != "true" ]; then
  echo "FAIL: the stack record lost its stackInstanceId — the redeploy would be a new lifetime" >&2
  exit 1
fi
if [ "$(printf '%s' "${ORPHANED_STATE}" | jq -r --arg k "${ROLE_LOGICAL_ID}" '.retiredNameGenerations[$k] // "none"')" != "0" ]; then
  echo "FAIL: 'state orphan --resource' did not retire ${ROLE_LOGICAL_ID} at generation 0 (retiredNameGenerations)" >&2
  exit 1
fi

if ! aws iam get-role --role-name "${ROLE_NAME}" >/dev/null 2>&1; then
  echo "FAIL: 'cdkd state orphan' deleted the AWS role — it must only drop state" >&2
  exit 1
fi
ROLE_CREATED="$(aws iam get-role --role-name "${ROLE_NAME}" --query 'Role.CreateDate' --output text)"
echo "    OK: role still live, state record gone, generation 0 retired"

# Create the holder with the template's trust policy and description, so adopting it changes
# nothing.
ROLE_SUFFIX_G1="$(state_name_suffix "${STATE_KEY}" "${ROLE_LOGICAL_ID}" 1)" || exit 1
SQUAT_CANDIDATE="${ROLE_BASE}-${ROLE_SUFFIX_G1}"
if [ "${SQUAT_CANDIDATE}" = "${ROLE_NAME}" ]; then
  echo "FAIL: generation 1's name equals generation 0's (${ROLE_NAME}) — the derivation is wrong" >&2
  exit 1
fi
if ! gone_probe aws iam get-role --role-name "${SQUAT_CANDIDATE}"; then
  echo "FAIL: ${SQUAT_CANDIDATE} exists before phase 2b planted it" >&2
  exit 1
fi
echo "==> Phase 2b: plant a role on the generation-1 name ${SQUAT_CANDIDATE}"
SQUAT_ROLE_NAME="${SQUAT_CANDIDATE}"
aws iam create-role --role-name "${SQUAT_ROLE_NAME}" \
  --description 'Resource whose cdkd-generated name the redeploy collides with' \
  --assume-role-policy-document '{"Version":"2012-10-17","Statement":[{"Action":"sts:AssumeRole","Effect":"Allow","Principal":{"Service":"ec2.amazonaws.com"}}]}' \
  >/dev/null

echo "==> Phase 3: redeploy over the held generation-1 name (must fail WITH a diagnosis)"
REDEPLOY_LOG="$(mktemp)"
if node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes > "${REDEPLOY_LOG}" 2>&1; then
  echo "FAIL: the redeploy SUCCEEDED over a live holder of ${SQUAT_ROLE_NAME} — expected an already-exists failure" >&2
  cat "${REDEPLOY_LOG}" >&2
  exit 1
fi

if ! grep -q "already exists" "${REDEPLOY_LOG}"; then
  echo "FAIL: the redeploy failed WITHOUT an already-exists error — wrong failure" >&2
  cat "${REDEPLOY_LOG}" >&2
  exit 1
fi
if ! grep -q "is one cdkd DERIVED from" "${REDEPLOY_LOG}"; then
  echo "FAIL: cdkd printed no orphan diagnosis for a collision on its own generated name." >&2
  echo "      The AWS error IS present, so this is a missing/reworded diagnosis," >&2
  echo "      not an absent condition (issue #2902)." >&2
  cat "${REDEPLOY_LOG}" >&2
  exit 1
fi
if ! grep -F "is one cdkd DERIVED from" "${REDEPLOY_LOG}" | grep -qF "(${SQUAT_ROLE_NAME})"; then
  echo "FAIL: the diagnosis does not name ${SQUAT_ROLE_NAME}, the generation-1 name the redeploy derives:" >&2
  grep -F "is one cdkd DERIVED from" "${REDEPLOY_LOG}" | sed 's/^/  /' >&2
  exit 1
fi
if [ "$(aws iam get-role --role-name "${ROLE_NAME}" --query 'Role.CreateDate' --output text)" != "${ROLE_CREATED}" ]; then
  echo "FAIL: the orphaned role ${ROLE_NAME} was replaced or deleted by the failed redeploy" >&2
  exit 1
fi
echo "    OK: redeploy failed on ${SQUAT_ROLE_NAME} AND named the cause; the orphan ${ROLE_NAME} is untouched"

echo "==> Phase 4: follow cdkd's own remedy"
# The pattern accepts the message's single quotes. `|| true` stops pipefail from skipping the
# failure message below.
IMPORT_ARG=$(grep -o -- "--resource '\?${ROLE_LOGICAL_ID}=[A-Za-z0-9_+=,.@-]*'\?" "${REDEPLOY_LOG}" | head -1 || true)
if [ -z "${IMPORT_ARG}" ]; then
  echo "FAIL: the diagnosis carried no '--resource ${ROLE_LOGICAL_ID}=<name>' argument to run" >&2
  cat "${REDEPLOY_LOG}" >&2
  exit 1
fi
echo "    running: cdkd import ${STACK} ${IMPORT_ARG} --yes"
# `eval` re-parses the message's quotes as a paste would; the grep pattern limits what can reach
# the shell.
# shellcheck disable=SC2086,SC2294
# `cdkd import` has no `--region`; it reads AWS_REGION or the profile.
eval node '"${LOCAL_DIST}"' import '"${STACK}"' "${IMPORT_ARG}" \
  --state-bucket '"${STATE_BUCKET}"' --yes

STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
REIMPORTED=$(echo "${STATE}" | jq -r --arg k "${ROLE_LOGICAL_ID}" '.resources[$k].physicalId // ""')
if [ "${REIMPORTED}" != "${SQUAT_ROLE_NAME}" ]; then
  echo "FAIL: after the advised import, state names '${REIMPORTED}', expected '${SQUAT_ROLE_NAME}'" >&2
  exit 1
fi
echo "    OK: the advised command adopted ${SQUAT_ROLE_NAME} into state"

echo "==> Phase 5: redeploy again (must now SUCCEED)"
if ! node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes; then
  echo "FAIL: the deploy still fails after following cdkd's own remedy — the remedy does not work" >&2
  exit 1
fi
echo "    OK: deploy succeeds; the redeploy loop is broken"

echo "==> Phase 6: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

assert_gone "state file s3://${STATE_BUCKET}/${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state file is gone"
assert_gone "IAM role ${SQUAT_ROLE_NAME} still exists after destroy" aws iam get-role --role-name "${SQUAT_ROLE_NAME}"
echo "    OK: role gone"
if [ "$(aws iam get-role --role-name "${ROLE_NAME}" --query 'Role.CreateDate' --output text)" != "${ROLE_CREATED}" ]; then
  echo "FAIL: the destroy replaced or deleted the orphaned role ${ROLE_NAME}, which no record names" >&2
  exit 1
fi
aws iam delete-role --role-name "${ROLE_NAME}"
assert_gone "the orphaned role ${ROLE_NAME} survived its own delete" aws iam get-role --role-name "${ROLE_NAME}"
echo "    OK: orphan left by the destroy, then deleted by the fixture"

ROLE_NAME=""
SQUAT_ROLE_NAME=""

echo ""
echo "==> Phase 7: deploy the adoption stack with a resource that FAILS"
ADOPT_LOG="$(mktemp)"
CDKD_TEST_ADOPT=fail node "${LOCAL_DIST}" deploy "${ADOPT_STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" > "${ADOPT_LOG}" 2>&1 || true

ADOPT_STATE="$(aws s3 cp "s3://${STATE_BUCKET}/${ADOPT_STATE_KEY}" - 2>/dev/null || echo '{}')"
read -r ADOPT_LOGICAL_ID ADOPT_ORPHAN_NAME <<EOF
$(printf '%s' "${ADOPT_STATE}" | node -e '
let raw = ""; process.stdin.on("data", (c) => (raw += c)).on("end", () => {
  let parsed = {};
  try { parsed = JSON.parse(raw || "{}"); } catch { parsed = {}; }
  const first = (parsed.orphans ?? [])[0];
  process.stdout.write((first?.logicalId ?? "") + " " + (first?.state?.physicalId ?? ""));
});')
EOF
if [ -z "${ADOPT_ORPHAN_NAME}" ]; then
  echo "FAIL: the rollback wrote no orphan record to ${ADOPT_STATE_KEY}."
  echo "      Without it the redeploy has no orphan to step around, so a missing"
  echo "      record means the feature is not wired."
  printf '%s\n' "${ADOPT_STATE}" | head -40
  tail -40 "${ADOPT_LOG}"
  exit 1
fi
if ! aws iam get-role --role-name "${ADOPT_ORPHAN_NAME}" >/dev/null 2>&1; then
  echo "FAIL: the Retain role ${ADOPT_ORPHAN_NAME} is not in AWS after the failed deploy."
  echo "      Either the role was never created (the queue failed first, so the"
  echo "      dependsOn is not holding) or the rollback deleted it despite Retain."
  echo "      Either way the rest of this arm would assert nothing."
  tail -40 "${ADOPT_LOG}"
  exit 1
fi
ADOPT_ORPHAN_CREATED="$(aws iam get-role --role-name "${ADOPT_ORPHAN_NAME}" --query 'Role.CreateDate' --output text)"
echo "    OK: ${ADOPT_ORPHAN_NAME} survived the rollback"

ADOPT_BASE="${ADOPT_STACK}-${ADOPT_LOGICAL_ID}"
ADOPT_BASE="${ADOPT_BASE:0:51}"
ADOPT_BASE="${ADOPT_BASE%%-}"
ADOPT_SUFFIX_G0="$(state_name_suffix "${ADOPT_STATE_KEY}" "${ADOPT_LOGICAL_ID}" 0)" || exit 1
if [ "${ADOPT_ORPHAN_NAME}" != "${ADOPT_BASE}-${ADOPT_SUFFIX_G0}" ]; then
  echo "FAIL: the orphan '${ADOPT_ORPHAN_NAME}' is not ${ADOPT_LOGICAL_ID}'s generation-0 name ${ADOPT_BASE}-${ADOPT_SUFFIX_G0}"
  exit 1
fi
if [ "$(printf '%s' "${ADOPT_STATE}" | jq -r --arg k "${ADOPT_LOGICAL_ID}" '.retiredNameGenerations[$k] // "none"')" != "0" ]; then
  echo "FAIL: the rollback did not retire ${ADOPT_LOGICAL_ID} at generation 0 (retiredNameGenerations)"
  exit 1
fi
ADOPT_SUFFIX_G1="$(state_name_suffix "${ADOPT_STATE_KEY}" "${ADOPT_LOGICAL_ID}" 1)" || exit 1
ADOPT_EXPECTED_G1="${ADOPT_BASE}-${ADOPT_SUFFIX_G1}"
# Register for cleanup before the deploy, or a failed deploy could leak this Retain role.
ADOPT_ROLE_NAME="${ADOPT_EXPECTED_G1}"

echo "==> Phase 8: the rollback must have RECORDED exactly one orphan"
ORPHAN_COUNT="$(printf '%s' "${ADOPT_STATE}" | node -e '
let raw = ""; process.stdin.on("data", (c) => (raw += c)).on("end", () => {
  let parsed = {};
  try { parsed = JSON.parse(raw || "{}"); } catch { parsed = {}; }
  process.stdout.write(String((parsed.orphans ?? []).length));
});')"
if [ "${ORPHAN_COUNT}" != "1" ]; then
  echo "FAIL: expected exactly 1 orphan record in ${ADOPT_STATE_KEY}, got ${ORPHAN_COUNT}."
  echo "      Without the record the redeploy below has no orphan to step around"
  echo "      — so a 0 here means the feature is not wired."
  printf '%s\n' "${ADOPT_STATE}" | head -40
  exit 1
fi
echo "    OK: state carries 1 orphan record"

echo "==> Phase 8b: cdkd diff must NOT preview an adoption on a stack with an instance id"
DIFF_LOG="$(mktemp)"
DIFF_RC=0
CDKD_TEST_ADOPT=fixed node "${LOCAL_DIST}" diff "${ADOPT_STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" > "${DIFF_LOG}" 2>&1 || DIFF_RC=$?
if [ "${DIFF_RC}" != "0" ]; then
  echo "FAIL: cdkd diff exited ${DIFF_RC}; expected 0 (nothing here is refused —"
  echo "      no sibling stack claims this role). A 3 would mean the refusal"
  echo "      path fired on a record this run created and owns."
  tail -40 "${DIFF_LOG}"
  rm -f "${DIFF_LOG}"
  exit 1
fi
if ! grep -q "to create, " "${DIFF_LOG}"; then
  echo "FAIL: cdkd diff printed no summary line — the run did not produce a preview,"
  echo "      so the absence of an adoption line below would prove nothing."
  tail -40 "${DIFF_LOG}"
  rm -f "${DIFF_LOG}"
  exit 1
fi
if grep -q "resource(s) to adopt from a previous rollback" "${DIFF_LOG}"; then
  echo "FAIL: cdkd diff previewed an adoption of the rollback orphan on a stack with"
  echo "      a stack instance id, where the deploy creates a new resource instead"
  echo "      (go-to-k/cdkd#5064) — the preview/apply divergence go-to-k/cdkd#2943 closed."
  tail -40 "${DIFF_LOG}"
  rm -f "${DIFF_LOG}"
  exit 1
fi
echo "    OK: cdkd diff previews no adoption"
rm -f "${DIFF_LOG}"

echo "==> Phase 9: redeploy with the failure repaired (must SUCCEED with a NEW role, leaving the orphan)"
CDKD_TEST_ADOPT=fixed node "${LOCAL_DIST}" deploy "${ADOPT_STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" > "${ADOPT_LOG}" 2>&1 || {
  echo "FAIL: the redeploy did not succeed. On a stack with a stack instance id the"
  echo "      orphan's generation is retired, so the create asks for a new name —"
  echo "      an already-exists collision here means it asked for the orphan's."
  tail -40 "${ADOPT_LOG}"
  exit 1
}
if grep -qF -e "adopt it with: cdkd import" -e "This deploy does not take" "${ADOPT_LOG}"; then
  echo "FAIL: the redeploy warned about the rollback's orphan; it creates beside it silently"
  grep -F -e "adopt it with: cdkd import" -e "This deploy does not take" "${ADOPT_LOG}" | sed 's/^/  /'
  exit 1
fi
if grep -q "Adopting ${ADOPT_LOGICAL_ID}" "${ADOPT_LOG}"; then
  echo "FAIL: the redeploy re-adopted the rollback orphan on a stack with a stack instance id"
  tail -40 "${ADOPT_LOG}"
  exit 1
fi
echo "    OK: redeploy succeeded, said nothing about the orphan, adopted nothing"

echo "==> Phase 10: a new role under the generation-1 name; the orphan is untouched"
ADOPT_STATE="$(aws s3 cp "s3://${STATE_BUCKET}/${ADOPT_STATE_KEY}" -)"
ADOPT_ROLE_NAME="$(printf '%s' "${ADOPT_STATE}" | jq -r --arg k "${ADOPT_LOGICAL_ID}" '.resources[$k].physicalId // ""')"
if [ "${ADOPT_ROLE_NAME}" != "${ADOPT_EXPECTED_G1}" ]; then
  echo "FAIL: state records ${ADOPT_LOGICAL_ID} as '${ADOPT_ROLE_NAME}', expected the generation-1 name ${ADOPT_EXPECTED_G1}"
  echo "      (the rollback retired generation 0, so the create takes generation 1)."
  exit 1
fi
aws iam get-role --role-name "${ADOPT_ROLE_NAME}" >/dev/null
if [ "$(aws iam get-role --role-name "${ADOPT_ORPHAN_NAME}" --query 'Role.CreateDate' --output text)" != "${ADOPT_ORPHAN_CREATED}" ]; then
  echo "FAIL: the orphan ${ADOPT_ORPHAN_NAME} was replaced or deleted by the redeploy"
  exit 1
fi
# The orphan record is expected to remain: this deploy planned before the new role existed.
AFTER="$(printf '%s' "${ADOPT_STATE}" | jq -r '[((.orphans // []) | length), ((.orphans // [])[0].state.physicalId // "")] | map(tostring) | join(" ")')"
if [ "${AFTER}" != "1 ${ADOPT_ORPHAN_NAME}" ]; then
  echo "FAIL: expected the orphan record to be kept, still naming ${ADOPT_ORPHAN_NAME} ('1 ${ADOPT_ORPHAN_NAME}'), got '${AFTER}'."
  exit 1
fi
echo "    OK: ${ADOPT_ROLE_NAME} is managed; the orphan ${ADOPT_ORPHAN_NAME} and its record are kept"
aws iam delete-role --role-name "${ADOPT_ORPHAN_NAME}"
assert_gone "the orphan ${ADOPT_ORPHAN_NAME} survived its own delete" \
  aws iam get-role --role-name "${ADOPT_ORPHAN_NAME}"
ADOPT_ORPHAN_NAME=""
KEPT_TOPIC_ARN="$(printf '%s' "${ADOPT_STATE}" | jq -r '.resources.KeptTopic.physicalId // ""')"
if [ -z "${KEPT_TOPIC_ARN}" ]; then
  echo "FAIL: the fixed deploy recorded no KeptTopic — phase 11b's new-lifetime arm would assert nothing"
  exit 1
fi

echo "==> Phase 11: destroy the adoption stack"
node "${LOCAL_DIST}" destroy "${ADOPT_STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "state file s3://${STATE_BUCKET}/${ADOPT_STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${ADOPT_STATE_KEY}"
echo "    OK: adoption-arm state file is gone"

echo "==> Phase 11b: redeploy the destroyed adoption stack (a new lifetime)"
ADOPT_RETAINED="$(aws s3 cp "s3://${STATE_BUCKET}/cdkd/${ADOPT_STACK}/${REGION}/retained.json" -)" || {
  echo "FAIL: phase 11's destroy wrote no retained.json for ${ADOPT_STACK}"
  exit 1
}
KEPT_IDS="$(jq -r '.resources[]?.physicalId' <<<"${ADOPT_RETAINED}" | LC_ALL=C sort | paste -sd, -)"
WANT_IDS="$(printf '%s\n%s\n' "${ADOPT_ROLE_NAME}" "${KEPT_TOPIC_ARN}" | LC_ALL=C sort | paste -sd, -)"
if [ -z "${ADOPT_ROLE_NAME}" ] || [ -z "${KEPT_TOPIC_ARN}" ] || [ "${KEPT_IDS}" != "${WANT_IDS}" ]; then
  echo "FAIL: retained.json lists '${KEPT_IDS}', expected the kept role and topic '${WANT_IDS}'"
  exit 1
fi
KEPT_COUNT="$(jq '[.resources[]?] | length' <<<"${ADOPT_RETAINED}")"
echo "    OK: retained.json lists the kept role and topic (${KEPT_COUNT})"
ADOPT_KEPT_CREATED="$(aws iam get-role --role-name "${ADOPT_ROLE_NAME}" --query 'Role.CreateDate' --output text)"
aws sns get-topic-attributes --topic-arn "${KEPT_TOPIC_ARN}" >/dev/null
CDKD_TEST_ADOPT=fixed node "${LOCAL_DIST}" deploy "${ADOPT_STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" > "${ADOPT_LOG}" 2>&1 || {
  echo "FAIL: the redeploy of a destroyed stack failed — a new lifetime must not collide with the kept role"
  tail -40 "${ADOPT_LOG}"
  exit 1
}
if grep -qF -e "adopt it with: cdkd import" -e "This deploy does not take" "${ADOPT_LOG}"; then
  echo "FAIL: the first deploy of a new lifetime warned about what the destroy kept; it creates beside it silently"
  grep -F -e "adopt it with: cdkd import" -e "This deploy does not take" "${ADOPT_LOG}" | sed 's/^/  /'
  exit 1
fi
if grep -q "Adopting ${ADOPT_LOGICAL_ID}" "${ADOPT_LOG}"; then
  echo "FAIL: a new lifetime re-adopted the kept role — it must create a new one"
  tail -40 "${ADOPT_LOG}"
  exit 1
fi
ADOPT_STATE_2="$(aws s3 cp "s3://${STATE_BUCKET}/${ADOPT_STATE_KEY}" -)"
ADOPT_ROLE_NAME_2="$(printf '%s' "${ADOPT_STATE_2}" | jq -r --arg k "${ADOPT_LOGICAL_ID}" '.resources[$k].physicalId // ""')"
KEPT_TOPIC_ARN_2="$(printf '%s' "${ADOPT_STATE_2}" | jq -r '.resources.KeptTopic.physicalId // ""')"
for arn in "${KEPT_TOPIC_ARN}" "${KEPT_TOPIC_ARN_2}"; do
  if ! grep -qE "^${ADOPT_STACK}-KeptTopic-[0-9a-f]{12}\$" <<<"${arn##*:}"; then
    echo "FAIL: KeptTopic '${arn}' is not a generated ${ADOPT_STACK}-KeptTopic-<12 hex> topic"
    exit 1
  fi
done
if [ "${KEPT_TOPIC_ARN_2}" = "${KEPT_TOPIC_ARN}" ]; then
  echo "FAIL: the new lifetime took the kept topic ${KEPT_TOPIC_ARN} back — it must create a new one under a new name"
  exit 1
fi
aws sns get-topic-attributes --topic-arn "${KEPT_TOPIC_ARN}" >/dev/null || {
  echo "FAIL: the kept topic ${KEPT_TOPIC_ARN} is gone after the new lifetime's deploy"
  exit 1
}
for n in "${ADOPT_ROLE_NAME}" "${ADOPT_ROLE_NAME_2}"; do
  if ! grep -qE "^${ADOPT_BASE}-[0-9a-f]{12}\$" <<<"${n}"; then
    echo "FAIL: '${n}' is not a generated ${ADOPT_BASE}-<12 hex> name"
    exit 1
  fi
done
if [ "${ADOPT_ROLE_NAME_2}" = "${ADOPT_ROLE_NAME}" ]; then
  echo "FAIL: the new lifetime generated the SAME name ${ADOPT_ROLE_NAME} — its stack instance id was not renewed"
  exit 1
fi
if [ "$(aws iam get-role --role-name "${ADOPT_ROLE_NAME}" --query 'Role.CreateDate' --output text)" != "${ADOPT_KEPT_CREATED}" ]; then
  echo "FAIL: the kept role ${ADOPT_ROLE_NAME} was replaced or touched by the new lifetime"
  exit 1
fi
aws iam get-role --role-name "${ADOPT_ROLE_NAME_2}" >/dev/null
echo "    OK: new role and topic beside the untouched kept ${ADOPT_ROLE_NAME} / ${KEPT_TOPIC_ARN}, without a kept-resource warning"

echo "==> Phase 11c: destroy the second lifetime (roles and topics are RETAIN; the cleanup deletes all four)"
node "${LOCAL_DIST}" destroy "${ADOPT_STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "state file s3://${STATE_BUCKET}/${ADOPT_STATE_KEY} still exists after the second destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${ADOPT_STATE_KEY}"
echo "    OK: second lifetime destroyed"

echo ""
echo "==> Phase 12: deploy the single-record arm (a queue + a parameter that depends on it)"
CDKD_TEST_ORPHAN_RESOURCE=with node "${LOCAL_DIST}" deploy "${ORPHAN_STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

ORPHAN_STATE="$(aws s3 cp "s3://${STATE_BUCKET}/${ORPHAN_STATE_KEY}" - 2>/dev/null || echo '{}')"
QUEUE_LOGICAL_ID=$(printf '%s' "${ORPHAN_STATE}" | jq -r \
  '[.resources | to_entries[] | select(.value.resourceType == "AWS::SQS::Queue") | .key] | first // ""')
KEEPER_LOGICAL_ID=$(printf '%s' "${ORPHAN_STATE}" | jq -r \
  '[.resources | to_entries[] | select(.value.resourceType == "AWS::SSM::Parameter") | .key] | first // ""')
ORPHAN_QUEUE_URL=$(printf '%s' "${ORPHAN_STATE}" | jq -r --arg k "${QUEUE_LOGICAL_ID}" '.resources[$k].physicalId // ""')
KEEPER_NAME=$(printf '%s' "${ORPHAN_STATE}" | jq -r --arg k "${KEEPER_LOGICAL_ID}" '.resources[$k].physicalId // ""')
BEFORE_KEYS=$(printf '%s' "${ORPHAN_STATE}" | jq -c '.resources | keys')
if [ -z "${QUEUE_LOGICAL_ID}" ] || [ -z "${KEEPER_LOGICAL_ID}" ] || [ -z "${ORPHAN_QUEUE_URL}" ] || [ -z "${KEEPER_NAME}" ]; then
  echo "FAIL: could not resolve the queue / parameter records from ${ORPHAN_STATE_KEY}" >&2
  printf '%s\n' "${ORPHAN_STATE}" | jq '{resources: (.resources | keys)}' >&2
  exit 1
fi
if ! printf '%s' "${ORPHAN_STATE}" | jq -e --arg k "${KEEPER_LOGICAL_ID}" --arg q "${QUEUE_LOGICAL_ID}" \
  '.resources[$k].dependencies | index($q) != null' >/dev/null; then
  echo "FAIL: premise: ${KEEPER_LOGICAL_ID}'s record does not list ${QUEUE_LOGICAL_ID} in its dependencies" >&2
  printf '%s\n' "${ORPHAN_STATE}" | jq --arg k "${KEEPER_LOGICAL_ID}" '.resources[$k]' >&2
  exit 1
fi
echo "    queue=${QUEUE_LOGICAL_ID} parameter=${KEEPER_LOGICAL_ID} (depends on the queue)"

echo "==> Phase 13: an unknown --resource refuses and writes nothing"
REFUSE_LOG="$(mktemp)"
if node "${LOCAL_DIST}" state orphan "${ORPHAN_STACK}" \
  --state-bucket "${STATE_BUCKET}" --stack-region "${REGION}" \
  --resource NoSuchLogicalId4602 --yes > "${REFUSE_LOG}" 2>&1; then
  echo "FAIL: 'state orphan --resource NoSuchLogicalId4602' succeeded; it must refuse an id the record does not hold" >&2
  cat "${REFUSE_LOG}" >&2
  exit 1
fi
if ! grep -q "Resource(s) not in state for" "${REFUSE_LOG}"; then
  echo "FAIL: the refusal is not the unknown-logical-id one" >&2
  cat "${REFUSE_LOG}" >&2
  exit 1
fi
AFTER_KEYS=$(aws s3 cp "s3://${STATE_BUCKET}/${ORPHAN_STATE_KEY}" - 2>/dev/null | jq -c '.resources | keys')
if [ "${AFTER_KEYS}" != "${BEFORE_KEYS}" ]; then
  echo "FAIL: the refused run changed the record: ${BEFORE_KEYS} -> ${AFTER_KEYS}" >&2
  exit 1
fi
echo "    OK: refused, record unchanged"

echo "==> Phase 14: state orphan --resource ${QUEUE_LOGICAL_ID} (drop ONLY the queue's record)"
node "${LOCAL_DIST}" state orphan "${ORPHAN_STACK}" \
  --state-bucket "${STATE_BUCKET}" --stack-region "${REGION}" \
  --resource "${QUEUE_LOGICAL_ID}" --yes

ORPHAN_STATE="$(aws s3 cp "s3://${STATE_BUCKET}/${ORPHAN_STATE_KEY}" - 2>/dev/null || echo '{}')"
EXPECTED_KEYS=$(printf '%s' "${BEFORE_KEYS}" | jq -c --arg q "${QUEUE_LOGICAL_ID}" 'map(select(. != $q))')
AFTER_KEYS=$(printf '%s' "${ORPHAN_STATE}" | jq -c '.resources | keys')
if [ "${AFTER_KEYS}" != "${EXPECTED_KEYS}" ]; then
  echo "FAIL: expected exactly the queue's record to go: ${BEFORE_KEYS} -> ${AFTER_KEYS} (wanted ${EXPECTED_KEYS})" >&2
  exit 1
fi
if printf '%s' "${ORPHAN_STATE}" | jq -e --arg k "${KEEPER_LOGICAL_ID}" --arg q "${QUEUE_LOGICAL_ID}" \
  '.resources[$k].dependencies | index($q) != null' >/dev/null; then
  echo "FAIL: ${KEEPER_LOGICAL_ID}'s record still depends on the removed ${QUEUE_LOGICAL_ID}" >&2
  exit 1
fi
if [ "$(printf '%s' "${ORPHAN_STATE}" | jq -r --arg k "${KEEPER_LOGICAL_ID}" '.resources[$k].physicalId // ""')" != "${KEEPER_NAME}" ]; then
  echo "FAIL: the surviving parameter's record lost its physical id" >&2
  exit 1
fi
KEEPER_RECORDED=$(printf '%s' "${ORPHAN_STATE}" | jq -c --arg k "${KEEPER_LOGICAL_ID}" '.resources[$k].properties.Value')
if [ "${KEEPER_RECORDED}" != "$(jq -cn --arg u "${ORPHAN_QUEUE_URL}" '$u')" ]; then
  echo "FAIL: ${KEEPER_LOGICAL_ID}'s recorded Value is ${KEEPER_RECORDED}, expected the queue URL" >&2
  exit 1
fi
if ! queue_state "${ORPHAN_QUEUE_URL}" exists; then
  echo "FAIL: 'state orphan --resource' deleted the queue — it must only drop the record" >&2
  exit 1
fi
echo "    OK: only the queue's record is gone, the dependency is rewritten, the queue is live"

echo "==> Phase 15: redeploy with the queue gone from the template (must leave the queue alone)"
REDEPLOY_ORPHAN_LOG="$(mktemp)"
CDKD_TEST_ORPHAN_RESOURCE=without node "${LOCAL_DIST}" deploy "${ORPHAN_STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1 | tee "${REDEPLOY_ORPHAN_LOG}"
# Single awk: `grep | grep -q` can false-negative under pipefail. Skip URL lines, since the URL
# contains the logical id.
if awk -v id="${QUEUE_LOGICAL_ID}" -v url="${ORPHAN_QUEUE_URL}" 'index($0, id) && !index($0, url) && tolower($0) ~ /delet/ {f = 1} END {exit !f}' \
  "${REDEPLOY_ORPHAN_LOG}"; then
  echo "FAIL: the redeploy planned or ran a delete of ${QUEUE_LOGICAL_ID}, whose record was orphaned" >&2
  rm -f "${REDEPLOY_ORPHAN_LOG}"
  exit 1
fi
rm -f "${REDEPLOY_ORPHAN_LOG}"
if ! queue_state "${ORPHAN_QUEUE_URL}" exists; then
  echo "FAIL: the redeploy deleted the orphaned queue; with no record cdkd must leave it alone" >&2
  exit 1
fi
KEEPER_VALUE=$(aws ssm get-parameter --name "${KEEPER_NAME}" --query 'Parameter.Value' --output text)
if [ "${KEEPER_VALUE}" != "detached" ]; then
  echo "FAIL: the surviving parameter was not updated by the redeploy (value: ${KEEPER_VALUE})" >&2
  exit 1
fi
echo "    OK: redeploy updated the survivor and left the orphaned queue in place"

echo "==> Phase 16: destroy the single-record arm, then delete the orphaned queue by URL"
DESTROY_ORPHAN_LOG="$(mktemp)"
CDKD_TEST_ORPHAN_RESOURCE=without node "${LOCAL_DIST}" destroy "${ORPHAN_STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force 2>&1 | tee "${DESTROY_ORPHAN_LOG}"
if awk -v id="${QUEUE_LOGICAL_ID}" -v url="${ORPHAN_QUEUE_URL}" 'index($0, id) && !index($0, url) && tolower($0) ~ /delet/ {f = 1} END {exit !f}' \
  "${DESTROY_ORPHAN_LOG}"; then
  echo "FAIL: the destroy deleted ${QUEUE_LOGICAL_ID}, whose record was orphaned" >&2
  exit 1
fi
assert_gone "state file s3://${STATE_BUCKET}/${ORPHAN_STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${ORPHAN_STATE_KEY}"
assert_gone "SSM parameter ${KEEPER_NAME} still exists after destroy" \
  aws ssm get-parameter --name "${KEEPER_NAME}"
if ! queue_state "${ORPHAN_QUEUE_URL}" exists; then
  echo "FAIL: the destroy deleted the orphaned queue, which no record names" >&2
  exit 1
fi
aws sqs delete-queue --queue-url "${ORPHAN_QUEUE_URL}"
queue_state "${ORPHAN_QUEUE_URL}" gone
ORPHAN_QUEUE_URL=""
echo "    OK: stack destroyed, orphaned queue deleted by URL"

cleanup
trap - EXIT INT TERM

echo ""
echo "=== PASS: retain-orphan-redeploy integ (a held derived name diagnosed + advised remedy recovers; a rollback orphan is left alone and the redeploy creates under the next name generation; a new lifetime leaves a kept resource alone; state orphan --resource drops one record) ==="
