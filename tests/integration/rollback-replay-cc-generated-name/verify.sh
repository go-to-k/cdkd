#!/usr/bin/env bash
set -euo pipefail

# The `aws` first-arg guard stops a forgotten description turning "command not found" into a
# passing "gone" check.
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

# Keep byte-identical to CANONICAL_CAPTURE_BLOCK in scripts/check-integ-capture-shape.ts.
capture() {
  local out err rc=0
  err="$(mktemp)"
  out="$("$@" 2>"${err}")" || rc=$?
  if [ "${rc}" -ne 0 ]; then
    echo "[verify] command exited ${rc}: $*" >&2
    echo "[verify] last stdout line: $(printf '%s\n' "${out}" | tail -1)" >&2
    echo "[verify] captured stderr (last 20 lines):" >&2
    tail -20 "${err}" >&2
    rm -f "${err}"
    return 0
  fi
  rm -f "${err}"
  printf '%s\n' "${out}" | tail -1
}

cd "$(dirname "$0")"

export AWS_PAGER=""

REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"

STACK="CdkdReplayCcName"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
FAILING_QUEUE_NAME="${STACK}-failing-queue"

# ROLE_PATH must equal the stack class's `ROLE_PATH`.
ROLE_PATH="/cdkd-replay-ccname/"

EXPLICIT_NAME="cdkd-replay-ccname-explicit"

GENERATED_NAME_PATTERN="^${STACK}-Role-[0-9a-f]{12}\$"

# stackInstanceId goes from S3 straight into node's stdin so it is never printed.
state_name_suffix() { # usage: state_name_suffix <logicalId> <generation>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | node -e '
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
});' "$1" "$2"
}

REPO_ROOT="$(git rev-parse --show-toplevel)"
LOCAL_DIST="${REPO_ROOT}/dist/cli.js"
CLI="node ${LOCAL_DIST}"

LOGICAL_ID=""
SDK_NAME=""
CC_NAME=""
DEPLOY_LOG=""

record() { # usage: record <jq-expression-over-the-resource-object>
  local json key
  json=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null) || return 1
  [ -n "${json}" ] || { echo "FAIL: state.json unreadable at ${STATE_KEY}" >&2; exit 1; }
  key=$(printf '%s' "${json}" | jq -r --arg p "${LOGICAL_ID}" \
    '.resources | keys[] | select(startswith($p))' | head -1)
  [ -n "${key}" ] || { echo "FAIL: no state resource whose logical id starts with ${LOGICAL_ID}" >&2; exit 1; }
  printf '%s' "${json}" | jq -r --arg k "${key}" ".resources[\$k] | $1"
}

superseded_count() { # usage: superseded_count <physical-id>
  local json
  json=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null) || return 1
  [ -n "${json}" ] || { echo "FAIL: state.json unreadable at ${STATE_KEY}" >&2; exit 1; }
  printf '%s' "${json}" | jq -r --arg id "$1" \
    '[.supersededResources // [] | .[] | select(.state.physicalId == $id)] | length'
}

state_output() { # usage: state_output <OutputKey>
  local json
  json=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null) || return 1
  [ -n "${json}" ] || { echo "FAIL: state.json unreadable at ${STATE_KEY}" >&2; exit 1; }
  printf '%s' "${json}" | jq -r --arg k "$1" '.outputs[$k] // empty'
}

# Enumerate roles by path, not name prefix, so a role AWS named randomly stays visible.
roles_under_path() { # echoes the fixture path's role NAMES, whitespace-separated
  [ -n "${ROLE_PATH}" ] || { echo "FAIL: roles_under_path called with an empty ROLE_PATH" >&2; exit 1; }
  aws iam list-roles --path-prefix "${ROLE_PATH}" --region "${REGION}" \
    --query 'sort(Roles[].RoleName)' --output text
}

# `iam list-roles` is eventually consistent; settle on the expected names, not a count: a stale
# listing also holds one role.
roles_under_path_settled() { # usage: roles_under_path_settled "<expected names, or empty>"
  local want="$1" names="" attempt=0
  while [ "${attempt}" -lt 12 ]; do
    # `|| names=""` keeps a throttled or failed `list-roles` from aborting the run under `set -e`.
    names="$(roles_under_path)" || names=""
    if [ "${names}" = "${want}" ]; then
      printf '%s' "${names}"
      return 0
    fi
    attempt=$((attempt + 1))
    [ "${attempt}" -lt 12 ] && sleep 5
  done
  # Return 0 when retries run out, so the caller's assertion message prints instead of `set -e`
  # aborting.
  printf '%s' "${names}"
}

count_words() { # usage: count_words "<string>"  -- BSD `wc` pads to width 8
  printf '%s\n' "$1" | wc -w | tr -d ' '
}

# The `case` needs a literal STACK prefix: under `set +eu` an empty STACK would widen the deletes
# to the whole account.
sweep_orphans() {
  (
  set +eu

  case "${STACK}" in
    CdkdReplayCcName*)
      : # the fixture's own scope — proceed
      ;;
    *)
      echo "[verify] teardown sweep refused: STACK is not this fixture's own name (got: '${STACK}')" >&2
      exit 0
      ;;
  esac

  local q_url
  q_url="$(aws sqs get-queue-url --queue-name "${FAILING_QUEUE_NAME}" --region "${REGION}" \
    --query 'QueueUrl' --output text 2>/dev/null || true)"
  if [ -n "${q_url}" ] && [ "${q_url}" != "None" ]; then
    echo "[verify]   deleting orphan queue ${FAILING_QUEUE_NAME}"
    aws sqs delete-queue --queue-url "${q_url}" --region "${REGION}" >/dev/null 2>&1 || true
  fi

  local role_name
  for role_name in "${SDK_NAME:-}" "${EXPLICIT_NAME}"; do
    [ -z "${role_name}" ] && continue
    echo "[verify]   deleting role ${role_name} if it exists"
    aws iam delete-role --role-name "${role_name}" --region "${REGION}" >/dev/null 2>&1 || true
  done
  for role_name in $(aws iam list-roles --path-prefix "${ROLE_PATH}" --region "${REGION}" \
    --query 'Roles[].RoleName' --output text 2>/dev/null || true); do
    [ -z "${role_name}" ] && continue
    [ "${role_name}" = "None" ] && continue
    echo "[verify]   deleting role ${role_name} left under ${ROLE_PATH}"
    aws iam delete-role --role-name "${role_name}" --region "${REGION}" >/dev/null 2>&1 || true
  done

  if [ -f "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" \
      --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/" --recursive >/dev/null 2>&1 || true
  fi
  )
}

teardown() {
  echo "[verify] teardown: sweeping fixture resources"
  if [ -n "${STATE_BUCKET:-}" ] && [ -f "${LOCAL_DIST}" ] \
    && aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" >/dev/null 2>&1; then
    echo "[verify]   cdkd destroy ${STACK}"
    ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >/dev/null 2>&1 || true
  fi
  sweep_orphans
  [ -n "${DEPLOY_LOG}" ] && rm -f "${DEPLOY_LOG}"
  return 0
}

cleanup() {
  rc=$?
  if [ "${rc}" -ne 0 ]; then
    echo "[verify] FAIL (exit ${rc}) — running teardown"
  fi
  teardown
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -n "${STATE_BUCKET:-}" ] || { echo "FAIL: STATE_BUCKET env var is required" >&2; exit 1; }
[ -f "${LOCAL_DIST}" ] || { echo "FAIL: build cdkd first (vp run build) — no ${LOCAL_DIST}" >&2; exit 1; }
command -v jq >/dev/null || { echo "FAIL: jq required" >&2; exit 1; }
[ -d node_modules ] || npm install

echo "[verify] region=${REGION} stack=${STACK} state-bucket=${STATE_BUCKET}"
echo "[verify] pre-run teardown"
teardown

${CLI} synth --region "${REGION}" >/dev/null
TEMPLATE="cdk.out/${STACK}.template.json"
[ -f "${TEMPLATE}" ] || { echo "FAIL: no synth template at ${TEMPLATE}" >&2; exit 1; }
LOGICAL_ID=$(jq -r '.Resources | to_entries[]
  | select(.value.Type == "AWS::IAM::Role") | .key' "${TEMPLATE}" | head -1)
[ -n "${LOGICAL_ID}" ] || { echo "FAIL: no AWS::IAM::Role in ${TEMPLATE}" >&2; exit 1; }

jq -e --arg k "${LOGICAL_ID}" \
  '(.Resources[$k].Properties // {}) | has("RoleName") | not' "${TEMPLATE}" >/dev/null \
  || { echo "FAIL: ${LOGICAL_ID} declares a RoleName in ${TEMPLATE}. This fixture only exercises #3199 while the role is UNNAMED — the fill is a no-op otherwise." >&2; exit 1; }

TEMPLATE_PATH=$(jq -r --arg k "${LOGICAL_ID}" '.Resources[$k].Properties.Path // ""' "${TEMPLATE}")
[ "${TEMPLATE_PATH}" = "${ROLE_PATH}" ] || { echo "FAIL: ${LOGICAL_ID} declares Path '${TEMPLATE_PATH}' but this script enumerates '${ROLE_PATH}'. Phase 4's list-roles --path-prefix would see nothing." >&2; exit 1; }
echo "[verify] resource under test: ${LOGICAL_ID} (unnamed in the template, under ${ROLE_PATH})"

echo "[verify] phase 1: cdkd deploy ${STACK} (no routing flags, no env seams)"
${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

LAYER0=$(record '.provisionedBy')
[ "${LAYER0}" = "sdk" ] || { echo "FAIL: fresh deploy recorded provisionedBy=${LAYER0}, expected sdk. Phase 2's migration would then be a no-op and every assertion below vacuous." >&2; exit 1; }

SDK_NAME=$(record '.physicalId')
[ -n "${SDK_NAME}" ] || { echo "FAIL: state record has no physicalId after phase 1" >&2; exit 1; }
grep -qE "${GENERATED_NAME_PATTERN}" <<<"${SDK_NAME}" || { echo "FAIL: the SDK route did not mint a cdkd-generated name (got '${SDK_NAME}', expected ${STACK}-Role-<12 hex>)" >&2; exit 1; }
SUFFIX_G0="$(state_name_suffix "${LOGICAL_ID}" 0)" || { echo "FAIL: could not derive generation 0's suffix from state.json" >&2; exit 1; }
[ "${SDK_NAME}" = "${STACK}-Role-${SUFFIX_G0}" ] || { echo "FAIL: the SDK route minted '${SDK_NAME}', not generation 0's '${STACK}-Role-${SUFFIX_G0}'" >&2; exit 1; }

OUT_NAME=$(state_output RoleName)
[ "${OUT_NAME}" = "${SDK_NAME}" ] || { echo "FAIL: the RoleName output is '${OUT_NAME}' but the state physicalId is '${SDK_NAME}' — Ref on AWS::IAM::Role must resolve to the role name" >&2; exit 1; }
echo "[verify] phase 1 ok: SDK-routed role '${SDK_NAME}'"

MIGRATED_DESCRIPTION='cdkd #3199 migrated'
echo "[verify] phase 2: ROLE_DESCRIPTION='${MIGRATED_DESCRIPTION}' cdkd deploy --recreate-via-cc-api ${LOGICAL_ID}"
ROLE_DESCRIPTION="${MIGRATED_DESCRIPTION}" ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --recreate-via-cc-api "${LOGICAL_ID}" --yes

LAYER1=$(record '.provisionedBy')
[ "${LAYER1}" = "cc-api" ] || { echo "FAIL: after --recreate-via-cc-api the record says provisionedBy=${LAYER1}, expected cc-api. The migration did not take, so the rollback below would replay on the SDK route and #3199's arm would never run." >&2; exit 1; }

HAS_NAME=$(record '.properties | has("RoleName")')
[ "${HAS_NAME}" = "false" ] || { echo "FAIL: the state record's properties bag holds a RoleName key (has(\"RoleName\")=${HAS_NAME}). #3199's premise is that it never does — the replay fill would be a no-op and this fixture vacuous." >&2; exit 1; }

RECORDED_PATH=$(record '.properties.Path // empty')
[ "${RECORDED_PATH}" = "${ROLE_PATH}" ] || { echo "FAIL: the state record's Path is '${RECORDED_PATH}', expected '${ROLE_PATH}'. The replay creates from this bag, so a missing or different Path puts the restored role outside the prefix every assertion and every sweep in this fixture looks under." >&2; exit 1; }

CC_NAME=$(record '.physicalId')
[ -n "${CC_NAME}" ] || { echo "FAIL: state record has no physicalId after phase 2" >&2; exit 1; }
grep -qE "${GENERATED_NAME_PATTERN}" <<<"${CC_NAME}" || { echo "FAIL: the Cloud Control re-create did not carry a cdkd-generated name (got '${CC_NAME}', expected ${STACK}-Role-<12 hex>). preparePropertiesForCcApi should have filled it." >&2; exit 1; }
SUFFIX_G1="$(state_name_suffix "${LOGICAL_ID}" 1)" || { echo "FAIL: could not derive generation 1's suffix from state.json" >&2; exit 1; }
[ "${CC_NAME}" = "${STACK}-Role-${SUFFIX_G1}" ] || { echo "FAIL: the Cloud Control route minted '${CC_NAME}', not generation 1's '${STACK}-Role-${SUFFIX_G1}' by the SDK route's formula (generation 0 was '${SDK_NAME}')" >&2; exit 1; }
GEN1=$(record '.nameGeneration // 0')
[ "${GEN1}" = "1" ] || { echo "FAIL: after the --recreate-via-cc-api replacement the record says nameGeneration=${GEN1}, expected 1" >&2; exit 1; }
assert_gone "the generation-0 role ${SDK_NAME} survived its --recreate-via-cc-api replacement" \
  aws iam get-role --role-name "${SDK_NAME}" --region "${REGION}"

CC_ROLES=$(roles_under_path_settled "${CC_NAME}")
N_CC=$(count_words "${CC_ROLES}")
[ "${N_CC}" = "1" ] || { echo "FAIL: expected exactly 1 role under ${ROLE_PATH} after phase 2, found ${N_CC}: ${CC_ROLES}" >&2; exit 1; }
[ "${CC_ROLES}" = "${CC_NAME}" ] || { echo "FAIL: the role under ${ROLE_PATH} is '${CC_ROLES}' but state records '${CC_NAME}'" >&2; exit 1; }

DESC_SEEDED=$(capture aws iam get-role --role-name "${CC_NAME}" --region "${REGION}" \
  --query 'Role.Description' --output text)
[ "${DESC_SEEDED}" = "${MIGRATED_DESCRIPTION}" ] || { echo "FAIL: the Cloud Control re-create did not reach AWS (Role.Description='${DESC_SEEDED}', expected '${MIGRATED_DESCRIPTION}')" >&2; exit 1; }

CREATED_AT_1=$(capture aws iam get-role --role-name "${CC_NAME}" --region "${REGION}" \
  --query 'Role.CreateDate' --output text)
[ -n "${CREATED_AT_1}" ] || { echo "FAIL: could not read Role.CreateDate for ${CC_NAME} after phase 2 — the phase-4 sentinel would be unfalsifiable" >&2; exit 1; }
echo "[verify] phase 2 ok: cc-api-routed role '${CC_NAME}' (CreateDate=${CREATED_AT_1}), record holds no RoleName"

# Keep ROLE_DESCRIPTION at the phase-2 value so `RoleName` is the only change on the role.
echo "[verify] phase 3: ROLE_EXPLICIT_NAME=${EXPLICIT_NAME} REPLAY_CC_NAME_FAIL=true deploy (expect FAILURE)"
DEPLOY_LOG="$(mktemp)"
set +e
ROLE_EXPLICIT_NAME="${EXPLICIT_NAME}" ROLE_DESCRIPTION="${MIGRATED_DESCRIPTION}" REPLAY_CC_NAME_FAIL=true \
  ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --no-rollback \
    > "${DEPLOY_LOG}" 2>&1
DEPLOY_RC=$?
set -e
sed 's/^/  /' "${DEPLOY_LOG}" || true
[ "${DEPLOY_RC}" -ne 0 ] || { echo "FAIL: the deploy with REPLAY_CC_NAME_FAIL=true unexpectedly SUCCEEDED (rc=0). The injected queue must be rejected by AWS, otherwise no rollback runs." >&2; exit 1; }
echo "[verify] phase 3 ok: deploy failed as designed (rc=${DEPLOY_RC})"

# The old role's delete is deferred: unless deleted out of band, rollback re-adopts it and the
# re-create arm never runs.
echo "[verify] phase 3b: delete the old role ${CC_NAME} out of band, then cdkd rollback"
KEPT_AT=$(capture aws iam get-role --role-name "${CC_NAME}" --region "${REGION}" \
  --query 'Role.CreateDate' --output text)
[ "${KEPT_AT}" = "${CREATED_AT_1}" ] || { echo "FAIL: after the failed deploy the old role ${CC_NAME} is not the phase-2 role (CreateDate '${KEPT_AT}', expected ${CREATED_AT_1}) -- the deploy deleted it instead of keeping it for the cleanup phase (#6374)" >&2; exit 1; }
[ "$(superseded_count "${CC_NAME}")" = "1" ] || { echo "FAIL: state does not record the kept old role ${CC_NAME} as superseded after the failed deploy" >&2; exit 1; }
aws iam delete-role --role-name "${CC_NAME}" --region "${REGION}"
assert_gone "old role ${CC_NAME} still exists after its out-of-band delete" \
  aws iam get-role --role-name "${CC_NAME}" --region "${REGION}"
ROLLBACK_LOG="$(mktemp)"
set +e
${CLI} rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --force > "${ROLLBACK_LOG}" 2>&1
ROLLBACK_RC=$?
set -e
sed 's/^/  /' "${ROLLBACK_LOG}" || true
[ "${ROLLBACK_RC}" -eq 0 ] || { echo "FAIL: cdkd rollback exited ${ROLLBACK_RC}" >&2; exit 1; }
echo "[verify] phase 3b ok: cdkd rollback exited 0 (its re-create is asserted after phase 4's data checks)"

echo "[verify] phase 4: assert the reverse-replacement replay restored the GENERATED name"

CREATED_AT_2=$(capture aws iam get-role --role-name "${CC_NAME}" --region "${REGION}" \
  --query 'Role.CreateDate' --output text)
[ "${CREATED_AT_2}" != "${CREATED_AT_1}" ] || { echo "FAIL: role ${CC_NAME} still carries its phase-2 CreateDate (${CREATED_AT_1}) — it was never destroyed and re-created, so the reverse-replacement replay-CREATE was NEVER ENTERED and this run proves NOTHING about #3199. Check the deploy log above: if it ends before the replacement, the forward path died early." >&2; exit 1; }

POST_ROLES=$(roles_under_path_settled "${CC_NAME}")
N_POST=$(count_words "${POST_ROLES}")
[ "${N_POST}" = "1" ] || { echo "FAIL: expected exactly 1 role under ${ROLE_PATH} after the rollback, found ${N_POST}: ${POST_ROLES}. More than one means the replacement's new role was not deleted; zero means the replay never re-created the old one." >&2; exit 1; }
[ "${POST_ROLES}" = "${CC_NAME}" ] || { echo "FAIL: the rollback restored the role under '${POST_ROLES}', not the cdkd-generated name '${CC_NAME}'. That is issue #3199: the reverse-replacement replay-CREATE did not run its bag through applyDefaultNameForFallback on the Cloud Control route, so the create went out with no RoleName and AWS minted the name instead." >&2; exit 1; }
echo "[verify]   ok: exactly one role under ${ROLE_PATH}, named '${CC_NAME}', CreateDate moved ${CREATED_AT_1} -> ${CREATED_AT_2}"

assert_gone "the replacement's role ${EXPLICIT_NAME} survived the rollback — the reverse-replacement did not delete the new resource" \
  aws iam get-role --role-name "${EXPLICIT_NAME}" --region "${REGION}"
echo "[verify]   ok: ${EXPLICIT_NAME} is gone"

P2=$(record '.physicalId')
[ "${P2}" = "${CC_NAME}" ] || { echo "FAIL: the state physicalId is '${P2}', expected the restored '${CC_NAME}'" >&2; exit 1; }
GEN2=$(record '.nameGeneration // 0')
[ "${GEN2}" = "1" ] || { echo "FAIL: after the rollback the record says nameGeneration=${GEN2}, expected the restored generation 1" >&2; exit 1; }
LIVE_ARN=$(capture aws iam get-role --role-name "${P2}" --region "${REGION}" \
  --query 'Role.Arn' --output text)
case "${LIVE_ARN}" in
  arn:*:iam::*:role"${ROLE_PATH}${CC_NAME}") : ;;
  *) echo "FAIL: the state physicalId ${P2} does not resolve live to a role at ${ROLE_PATH}${CC_NAME} (read back Arn: '${LIVE_ARN}')" >&2; exit 1 ;;
esac
echo "[verify]   ok: state physicalId ${P2} resolves live to ${LIVE_ARN}"

LAYER2=$(record '.provisionedBy')
[ "${LAYER2}" = "cc-api" ] || { echo "FAIL: after the rollback the record says provisionedBy=${LAYER2}, expected cc-api" >&2; exit 1; }

if ! gone_probe aws sqs get-queue-url --queue-name "${FAILING_QUEUE_NAME}" --region "${REGION}"; then
  echo "FAIL: the failing queue ${FAILING_QUEUE_NAME} exists — the invalid CreateQueue should have been rejected outright" >&2
  exit 1
fi
[ "$(superseded_count "${CC_NAME}")" = "0" ] || { echo "FAIL: state still records ${CC_NAME} as superseded after the rollback re-created it -- the next deploy would delete the stack's live role" >&2; exit 1; }

if ! grep -qF "is gone — re-creating it" "${ROLLBACK_LOG}"; then
  echo "FAIL: cdkd rollback never took the re-create arm for the gone old role" >&2
  exit 1
fi
rm -f "${ROLLBACK_LOG}"
echo "[verify] phase 4 ok: replay restored the generated name on a NEW role, new one deleted, state live, no orphan queue"

echo "[verify] phase 5: cdkd destroy ${STACK}"
${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

assert_gone "role ${CC_NAME} survived destroy" \
  aws iam get-role --role-name "${CC_NAME}" --region "${REGION}"
assert_gone "role ${EXPLICIT_NAME} survived destroy" \
  aws iam get-role --role-name "${EXPLICIT_NAME}" --region "${REGION}"
assert_gone "state.json still present after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

LEFTOVER_ROLES=$(roles_under_path_settled "")
N_LEFT=$(count_words "${LEFTOVER_ROLES}")
[ "${N_LEFT}" = "0" ] || { echo "FAIL: ${N_LEFT} role(s) still under ${ROLE_PATH} after destroy: ${LEFTOVER_ROLES}" >&2; exit 1; }
echo "[verify] phase 5 ok: both role names, the fixture path and the state all gone"

aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/" --recursive >/dev/null 2>&1 || true
# `--recursive` is required: a delimited `s3 ls` shows only `PRE <region>/`, so the grep below
# could never match.
REMAINING="$(aws s3 ls "s3://${STATE_BUCKET}/cdkd/${STACK}/" --recursive 2>&1 || true)"
if printf '%s' "${REMAINING}" | grep -E -q '\.(jsonl|json)$'; then
  echo "FAIL: events sidecar not fully removed:" >&2
  printf '%s\n' "${REMAINING}" | sed 's/^/  /' >&2
  exit 1
fi

rm -f "${DEPLOY_LOG}"
DEPLOY_LOG=""
trap - EXIT INT TERM
echo "[verify] PASS: rollback-replay-cc-generated-name (issue #3199)"
