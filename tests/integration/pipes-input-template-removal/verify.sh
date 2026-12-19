#!/usr/bin/env bash
# verify.sh — Pipe InputTemplate REMOVAL (issue #6233)
#
# `UpdatePipe` keeps a member it is not sent, so removing an `InputTemplate`
# from an AWS::Pipes::Pipe used to leave the live input transformer rewriting
# every event: warned when the whole `TargetParameters` block went, SILENT when
# only the member went and other target parameters stayed. Measured
# (us-east-1): `TargetParameters: {}` keeps the template, `InputTemplate: ''`
# clears it, and CloudFormation clears it on the same removal.
#
# Phase 1 templates both InputTemplates (enrichment + target) beside the
# target's `SqsQueueParameters.MessageGroupId`. Phase 2 (`CDKD_TEST_REMOVAL`)
# removes the whole `EnrichmentParameters` block and ONLY the target's
# `InputTemplate`; both must be gone from AWS, `MessageGroupId`, `Description`
# and `Enrichment` must survive, and no removal warning may print (nothing is
# left in place). Phase 3 is the no-op redeploy plus `cdkd drift`. Phase 4
# restores the baseline; phase 5 removes `Enrichment` together with
# `EnrichmentParameters`, so the update sends both clears at once.
#
# go-to-k/cdkd#7538: the pipe also declares a customer managed key and an
# ERROR-level log configuration. Phase 2 removes both from the pipe (the key
# and the log group stay in the stack): CloudFormation keeps both live values
# (real CloudFormation A/B), so the cleared InputTemplates prove the update ran
# while the key and logging must survive it. Phase 5 also removes the key
# go-to-k/cdkd#7603, in two steps: phase 5 also removes only the pipe's
# `KmsKeyIdentifier` and starts the pipe (the key is kept); phase 6 deletes the
# key RESOURCE while the pipe's template is unchanged. cdkd switches the pipe to
# the AWS owned key on the key's delete path, before the key's deletion
# (CloudFormation keeps the reference and the pipe stops delivering), so the
# pipe reads no key, was not updated, and still delivers a message.
# go-to-k/cdkd#8649: phase 4 recreates the key through Cloud Control
# (`--recreate-via-cc-api`), so phase 6 deletes a cc-api key record on the
# Cloud Control route, which must run the same detach.
#
# Run via: /run-integ pipes-input-template-removal
#         or: bash tests/integration/pipes-input-template-removal/verify.sh

set -euo pipefail

export AWS_PAGER=""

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

CDKD="node ../../../dist/cli.js"
AWS_REGION="${AWS_REGION:-us-east-1}"
ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
STATE_BUCKET="${STATE_BUCKET:-cdkd-state-${ACCOUNT_ID}}"
STACK="PipesInputTemplateRemovalStack"
STATE_KEY="cdkd/${STACK}/${AWS_REGION}/state.json"
TARGET_TEMPLATE='{"wrapped": <$.body>}'
ENRICHMENT_TEMPLATE='{"enriched": <$.body>}'

cleanup() {
  local rc=$?
  echo ""
  echo "==> Cleanup (errors tolerated)"
  ${CDKD} destroy ${STACK} --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" --force >/dev/null 2>&1 || true
  rm -f "${PHASE2_LOG:-}" "${PHASE3_LOG:-}" "${PHASE6_LOG:-}"
  exit ${rc}
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

# A physical id out of cdkd state by logical id: the exact id (an L1 such as
# `Pipe`), else the L2 spelling `<id><8 hex>`, so `Pipe` never matches `PipeRole...`.
physical_id() { # usage: physical_id "<state json>" <LogicalId>
  echo "$1" | python3 -c '
import sys, json, re
want = sys.argv[1]
res = json.load(sys.stdin)["resources"]
hit = [k for k in res if k == want] or [k for k in res if re.fullmatch(re.escape(want) + "[0-9A-F]{8}", k)]
print(res[hit[0]]["physicalId"] if len(hit) == 1 else "")
' "$2"
}

# One DescribePipe field; prints `None` when AWS does not report it.
pipe_field() { # usage: pipe_field <pipe name> <JMESPath>
  aws pipes describe-pipe --name "$1" --region "${AWS_REGION}" --query "$2" --output text
}

expect_field() { # usage: expect_field <pipe name> <JMESPath> <expected> <context>
  local got
  got=$(pipe_field "$1" "$2")
  if [[ "${got}" != "$3" ]]; then
    echo "FAIL: $4: $2 is '${got}', expected '$3'"
    exit 1
  fi
  echo "    $2=${got} (✓)"
}

echo "==> Installing fixture deps"
[ -d node_modules ] || vp install --prefer-offline

echo "==> Pre-flight orphan scan"
if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"; then
  echo "FAIL: state ${STATE_KEY} already exists — clean up first."
  exit 1
fi

echo ""
echo "==> Phase 1: deploy ${STACK} (baseline, both InputTemplates set)"
${CDKD} deploy ${STACK} --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}"

STATE_BODY=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)
PIPE=$(physical_id "${STATE_BODY}" Pipe)
SOURCE_URL=$(physical_id "${STATE_BODY}" Source)
TARGET_URL=$(physical_id "${STATE_BODY}" Target)
FN=$(physical_id "${STATE_BODY}" Enrichment)
KEY_ID=$(physical_id "${STATE_BODY}" PipeKey)
LOG_GROUP=$(physical_id "${STATE_BODY}" PipeLogs)
if [[ -z "${PIPE}" || -z "${SOURCE_URL}" || -z "${TARGET_URL}" || -z "${FN}" || -z "${KEY_ID}" || -z "${LOG_GROUP}" ]]; then
  echo "FAIL: could not resolve every physical id from cdkd state"
  echo "    Pipe='${PIPE}' Source='${SOURCE_URL}' Target='${TARGET_URL}' Enrichment='${FN}' PipeKey='${KEY_ID}' PipeLogs='${LOG_GROUP}'"
  exit 1
fi
# The pipe's live key and logging, which phase 2 must leave as they are.
expect_kept_key_and_logging() { # usage: expect_kept_key_and_logging <context>
  expect_field "${PIPE}" KmsKeyIdentifier "${KEY_ID}" "$1"
  expect_field "${PIPE}" LogConfiguration.Level ERROR "$1"
  local arn
  arn=$(pipe_field "${PIPE}" LogConfiguration.CloudwatchLogsLogDestination.LogGroupArn)
  case "${arn}" in
    *":log-group:${LOG_GROUP}"|*":log-group:${LOG_GROUP}:*") echo "    LogGroupArn=${arn} (✓)" ;;
    *) echo "FAIL: $1: the pipe logs to '${arn}', expected log group ${LOG_GROUP}"; exit 1 ;;
  esac
}
echo "    pipe: ${PIPE}"

echo ""
echo "==> Assert phase-1 baseline reached AWS"
expect_field "${PIPE}" TargetParameters.InputTemplate "${TARGET_TEMPLATE}" "baseline"
expect_field "${PIPE}" EnrichmentParameters.InputTemplate "${ENRICHMENT_TEMPLATE}" "baseline"
expect_field "${PIPE}" TargetParameters.SqsQueueParameters.MessageGroupId cdkd-6233-group "baseline"
expect_field "${PIPE}" Description cdkd-6233-kept "baseline"
expect_kept_key_and_logging "baseline"

echo ""
echo "==> Phase 2 premise: the removal template declares no KmsKeyIdentifier / LogConfiguration"
CDKD_TEST_REMOVAL=true ${CDKD} synth --region "${AWS_REGION}" >/dev/null
DECLARED=$(jq -r '[.Resources[] | select(.Type == "AWS::Pipes::Pipe") | .Properties
  | (has("KmsKeyIdentifier"), has("LogConfiguration"))] | map(tostring) | join(",")' \
  "cdk.out/${STACK}.template.json")
if [[ "${DECLARED}" != "false,false" ]]; then
  echo "FAIL: the removal template's pipe still declares KmsKeyIdentifier,LogConfiguration ('${DECLARED}', expected 'false,false')"
  exit 1
fi
KEY_DECLARED=$(jq -r '[.Resources[] | select(.Type == "AWS::KMS::Key")] | length' "cdk.out/${STACK}.template.json")
if [[ "${KEY_DECLARED}" != "1" ]]; then
  echo "FAIL: the removal template must keep the key resource (found ${KEY_DECLARED} AWS::KMS::Key)"
  exit 1
fi
echo "    premise holds (✓)"

echo ""
echo "==> Phase 2: re-deploy with CDKD_TEST_REMOVAL=true (EnrichmentParameters + target InputTemplate + key + logging removed)"
PHASE2_LOG="$(mktemp -t pipes-input-template-removal-phase2)"
CDKD_TEST_REMOVAL=true ${CDKD} deploy ${STACK} --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" 2>&1 \
  | tee "${PHASE2_LOG}"

echo ""
echo "==> Assert both InputTemplates were CLEARED, as CloudFormation clears them"
expect_field "${PIPE}" TargetParameters.InputTemplate None "after removal"
expect_field "${PIPE}" EnrichmentParameters.InputTemplate None "after removal"

echo ""
echo "==> Assert the retained siblings survived the same update"
expect_field "${PIPE}" TargetParameters.SqsQueueParameters.MessageGroupId cdkd-6233-group "after removal"
expect_field "${PIPE}" Description cdkd-6233-kept "after removal"
expect_field "${PIPE}" Enrichment "$(aws lambda get-function --function-name "${FN}" --region "${AWS_REGION}" \
  --query Configuration.FunctionArn --output text)" "after removal"

echo ""
echo "==> Assert the removed key and logging were KEPT, as CloudFormation keeps them (go-to-k/cdkd#7538)"
expect_kept_key_and_logging "after removal"

echo ""
echo "==> Assert no removal warning printed (nothing was left in place)"
PHASE2_PLAIN=$(sed -E $'s/\x1b\\[[0-9;]*m//g' "${PHASE2_LOG}")
# Sentinel: the pipe's per-resource update line must be there, so a log that
# lost its output cannot pass the absence check below.
if ! grep -qE 'Pipe \(AWS::Pipes::Pipe\)[[:space:]]+updated' <<<"${PHASE2_PLAIN}"; then
  echo "FAIL: the removal deploy's log has no 'Pipe (AWS::Pipes::Pipe) updated' line;"
  echo "    cdkd's status wording drifted or the update never ran."
  rm -f "${PHASE2_LOG}"
  exit 1
fi
if grep -q 'removed from the template' <<<"${PHASE2_PLAIN}"; then
  echo "FAIL: the removal deploy warned that a removed property was left in place:"
  grep 'removed from the template' <<<"${PHASE2_PLAIN}" | head -5
  rm -f "${PHASE2_LOG}"
  exit 1
fi
echo "    no left-in-place warning (✓)"

echo ""
echo "==> Phase 3: re-deploy unchanged — must be a clean no-op (phantom-drift guard)"
PHASE3_LOG="$(mktemp -t pipes-input-template-removal-phase3)"
CDKD_TEST_REMOVAL=true ${CDKD} deploy ${STACK} --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" 2>&1 \
  | tee "${PHASE3_LOG}"
# Match only PER-RESOURCE status lines (`<glyph> <id> (AWS::Type) <verb>`), never
# the run summary, which says "created" / "updated" / "deleted" on a no-op too.
# The phase-2 sentinel above proves the same pattern still matches cdkd's output.
PHASE3_CHANGES=$(sed -E $'s/\x1b\\[[0-9;]*m//g' "${PHASE3_LOG}" \
  | grep -E '\(AWS::[^)]+\)[[:space:]]+(created|updated|replaced|deleted)' || true)
rm -f "${PHASE2_LOG}" "${PHASE3_LOG}"
if [[ -n "${PHASE3_CHANGES}" ]]; then
  echo "FAIL: the unchanged re-deploy reported resource changes. Offending lines:"
  printf '%s\n' "${PHASE3_CHANGES}" | head -10
  exit 1
fi
echo "    no-op redeploy changed nothing (✓)"

echo ""
echo "==> Assert cdkd drift reports nothing after the removal"
DRIFT_RC=0
${CDKD} drift ${STACK} --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" || DRIFT_RC=$?
if [[ "${DRIFT_RC}" -ne 0 ]]; then
  echo "FAIL: cdkd drift exited ${DRIFT_RC} after the removal deploy, expected 0"
  echo "    (a cleared EnrichmentParameters read back as drift)"
  exit 1
fi
echo "    drift exit 0 (✓)"

echo ""
echo "==> Phase 4: re-deploy the baseline (both InputTemplates added back); move the key onto Cloud Control"
# go-to-k/cdkd#8649: the key is recreated through Cloud Control, so its record
# is cc-api: its 'sdk-coverage' exemption never returns a delete to
# KMSProvider, and phase 6 deletes it on the Cloud Control route.
KEY_LOGICAL=$(echo "${STATE_BODY}" | python3 -c '
import sys, json, re
hit = [k for k in json.load(sys.stdin)["resources"] if re.fullmatch("PipeKey[0-9A-F]{8}", k)]
print(hit[0] if len(hit) == 1 else "")
')
[[ -n "${KEY_LOGICAL}" ]] || { echo "FAIL: could not resolve the PipeKey logical id from cdkd state"; exit 1; }
${CDKD} deploy ${STACK} --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" \
  --recreate-via-cc-api "${KEY_LOGICAL}" --force-stateful-recreation -y
OLD_KEY_ID="${KEY_ID}"
STATE_BODY=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)
KEY_ID=$(physical_id "${STATE_BODY}" PipeKey)
key_route() { aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r --arg id "${KEY_LOGICAL}" '.resources[$id].provisionedBy // "<absent>"'; }
[[ -n "${KEY_ID}" && "${KEY_ID}" != "${OLD_KEY_ID}" ]] \
  || { echo "FAIL: premise: --recreate-via-cc-api did not replace key ${OLD_KEY_ID} (now '${KEY_ID}')"; exit 1; }
[[ "$(key_route)" == "cc-api" ]] \
  || { echo "FAIL: premise: key ${KEY_LOGICAL} is provisioned by '$(key_route)' after --recreate-via-cc-api, not Cloud Control (the #8649 route)"; exit 1; }
echo "    key ${KEY_LOGICAL} recreated through Cloud Control as ${KEY_ID} (✓)"
expect_field "${PIPE}" TargetParameters.InputTemplate "${TARGET_TEMPLATE}" "after re-adding"
expect_field "${PIPE}" EnrichmentParameters.InputTemplate "${ENRICHMENT_TEMPLATE}" "after re-adding"
expect_kept_key_and_logging "after re-adding"

echo ""
echo "==> Phase 5: remove Enrichment TOGETHER with EnrichmentParameters; remove ONLY the pipe's KmsKeyIdentifier; start the pipe"
# The update carries `Enrichment: ''` beside `EnrichmentParameters:
# { InputTemplate: '' }`; AWS must accept the pair and hold neither.
# go-to-k/cdkd#7603 step 1: the key stays in the stack, so the pipe keeps it.
CDKD_TEST_REMOVE_ENRICHMENT=true CDKD_TEST_DROP_KEY_PROP=true CDKD_TEST_RUNNING=true \
  ${CDKD} deploy ${STACK} --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" --pin-cc-api "${KEY_LOGICAL}"
expect_field "${PIPE}" Enrichment None "after removing the enrichment"
expect_field "${PIPE}" EnrichmentParameters.InputTemplate None "after removing the enrichment"
expect_field "${PIPE}" TargetParameters.InputTemplate "${TARGET_TEMPLATE}" "after removing the enrichment"
expect_field "${PIPE}" CurrentState RUNNING "after starting the pipe"
expect_field "${PIPE}" KmsKeyIdentifier "${KEY_ID}" "after removing only the pipe's KmsKeyIdentifier"

[[ "$(key_route)" == "cc-api" ]] \
  || { echo "FAIL: premise: key ${KEY_LOGICAL} left Cloud Control before its delete ('$(key_route)'), so phase 6 would not test the #8649 route"; exit 1; }

echo ""
echo "==> Phase 6: delete the cc-api key resource; the pipe's template is unchanged (go-to-k/cdkd#7603 step 2, #8649 Cloud Control route)"
CDKD_TEST_REMOVE_ENRICHMENT=true CDKD_TEST_REMOVE_KEY=true CDKD_TEST_RUNNING=true \
  ${CDKD} synth --region "${AWS_REGION}" >/dev/null
KEYS_LEFT=$(jq -r '[.Resources[] | select(.Type == "AWS::KMS::Key")] | length' "cdk.out/${STACK}.template.json")
[[ "${KEYS_LEFT}" == "0" ]] || { echo "FAIL: the phase-6 template still declares ${KEYS_LEFT} AWS::KMS::Key"; exit 1; }
PHASE6_LOG="$(mktemp -t pipes-input-template-removal-phase6)"
CDKD_TEST_REMOVE_ENRICHMENT=true CDKD_TEST_REMOVE_KEY=true CDKD_TEST_RUNNING=true \
  ${CDKD} deploy ${STACK} --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" 2>&1 | tee "${PHASE6_LOG}"
PHASE6_PLAIN=$(sed -E $'s/\x1b\\[[0-9;]*m//g' "${PHASE6_LOG}")
rm -f "${PHASE6_LOG}"
if grep -qE 'Pipe \(AWS::Pipes::Pipe\)[[:space:]]+updated' <<<"${PHASE6_PLAIN}"; then
  echo "FAIL: phase 6 updated the pipe; the detach must come from the key's delete path, not a pipe update"
  exit 1
fi
grep -q 'switched to the AWS owned key so KMS key' <<<"${PHASE6_PLAIN}" \
  || { echo "FAIL: phase 6 printed no delete-path detach line for the pipe on the Cloud Control route (go-to-k/cdkd#7603, #8649)"; exit 1; }
LIVE_KEY=$(pipe_field "${PIPE}" KmsKeyIdentifier)
if [[ "${LIVE_KEY}" != "None" && -n "${LIVE_KEY}" ]]; then
  echo "FAIL: after deleting the key, the pipe still names key '${LIVE_KEY}' (go-to-k/cdkd#7603)"
  exit 1
fi
echo "    KmsKeyIdentifier=${LIVE_KEY} (detached, ✓)"
KEY_STATE=$(aws kms describe-key --key-id "${KEY_ID}" --region "${AWS_REGION}" --query KeyMetadata.KeyState --output text)
[[ "${KEY_STATE}" == "PendingDeletion" ]] || { echo "FAIL: the removed key ${KEY_ID} is '${KEY_STATE}', expected PendingDeletion"; exit 1; }
echo "    key ${KEY_ID} PendingDeletion (✓)"
expect_field "${PIPE}" CurrentState RUNNING "after deleting the key"

echo ""
echo "==> Assert the pipe still delivers after the key's deletion"
PROBE_BODY="cdkd-7603-$(date +%s)"
aws sqs send-message --queue-url "${SOURCE_URL}" --message-body "${PROBE_BODY}" --region "${AWS_REGION}" >/dev/null
DELIVERED=""
for _ in $(seq 1 9); do
  GOT=$(aws sqs receive-message --queue-url "${TARGET_URL}" --wait-time-seconds 20 --region "${AWS_REGION}" \
    --query 'Messages[0].Body' --output text)
  if [[ "${GOT}" == *"${PROBE_BODY}"* ]]; then DELIVERED=1; break; fi
done
[[ -n "${DELIVERED}" ]] || { echo "FAIL: the pipe delivered nothing within 3 minutes of the key's deletion (go-to-k/cdkd#7603)"; exit 1; }
echo "    message delivered after the key's deletion (✓)"

echo ""
echo "==> Destroy"
${CDKD} destroy ${STACK} --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" --force

echo ""
echo "==> Verify clean"
assert_gone "pipe ${PIPE} still exists after destroy" \
  aws pipes describe-pipe --name "${PIPE}" --region "${AWS_REGION}"
assert_gone "enrichment function ${FN} still exists after destroy" \
  aws lambda get-function --function-name "${FN}" --region "${AWS_REGION}"
assert_gone "source queue ${SOURCE_URL} still exists after destroy" \
  aws sqs get-queue-attributes --queue-url "${SOURCE_URL}" --region "${AWS_REGION}"
assert_gone "target queue ${TARGET_URL} still exists after destroy" \
  aws sqs get-queue-attributes --queue-url "${TARGET_URL}" --region "${AWS_REGION}"
LOG_LEFT=$(aws logs describe-log-groups --log-group-name-prefix "${LOG_GROUP}" --region "${AWS_REGION}" \
  --query "length(logGroups[?logGroupName=='${LOG_GROUP}'])" --output text)
[[ "${LOG_LEFT}" == "0" ]] || { echo "FAIL: log group ${LOG_GROUP} still exists after destroy"; exit 1; }
assert_gone "state ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    pipe, function, both queues, log group gone, state removed (✓)"

trap - EXIT INT TERM
echo ""
echo "PASS: pipes-input-template-removal (#6233 removed InputTemplates cleared; siblings kept; #7538 removed key + logging kept; #7603/#8649 pipe detached on the cc-api key's Cloud Control delete and still delivering; no-op + drift clean; enrichment + parameters removed together)"
