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

PRODUCER="CdkdRecreateMultiStackProducer"
CONSUMER="CdkdRecreateMultiStackConsumer"
REGION="${AWS_REGION:-us-east-1}"
PARAM="${CONSUMER}-imported-api-id"
LOCAL_DIST="${PWD}/../../../dist/cli.js"

state_key() { echo "cdkd/$1/${REGION}/state.json"; }

record() { # usage: record <stack> <logical-id> <jq-expression-over-the-resource-object>
  local json
  json=$(aws s3 cp "s3://${STATE_BUCKET}/$(state_key "$1")" - 2>/dev/null)
  [ -n "${json}" ] || { echo "FAIL: state.json of $1 unreadable" >&2; exit 1; }
  printf '%s' "${json}" | jq -er --arg k "$2" ".resources[\$k] | $3" || {
    echo "FAIL: no $3 recorded for $2 in $1" >&2
    exit 1
  }
}

param_value() {
  aws ssm get-parameter --name "${PARAM}" --region "${REGION}" \
    --query 'Parameter.Value' --output text
}

cdkd() { # usage: cdkd <command> [args...]
  local cmd="$1"
  shift
  node "${LOCAL_DIST}" "${cmd}" "$@" --state-bucket "${STATE_BUCKET}" --region "${REGION}"
}

cleanup() {
  echo "==> Cleanup"
  set +eu
  local stack api_id
  for stack in "${CONSUMER}" "${PRODUCER}"; do
    [ -f "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" state destroy "${stack}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
    case "${stack}" in
      CdkdRecreateMultiStack?*)
        for api_id in $(aws apigatewayv2 get-apis --region "${REGION}" \
          --query "Items[?Name=='${stack}-api'].ApiId" --output text 2>/dev/null); do
          aws apigatewayv2 delete-api --api-id "${api_id}" --region "${REGION}" >/dev/null 2>&1 || true
        done
        ;;
    esac
    if [ -n "${STATE_BUCKET:-}" ]; then
      for file in state rollback-journal lock; do
        aws s3 rm "s3://${STATE_BUCKET}/cdkd/${stack}/${REGION}/${file}.json" >/dev/null 2>&1 || true
      done
    fi
  done
  aws ssm delete-parameter --name "${PARAM}" --region "${REGION}" >/dev/null 2>&1 || true
  set -eu
}
[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first" >&2; exit 1; }
command -v jq >/dev/null || { echo "FAIL: jq required" >&2; exit 1; }
[ -d node_modules ] || npm install
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM
echo "==> Pre-run cleanup"; cleanup

echo "==> Phase 1: Deploy both stacks (SDK route)"
cdkd deploy "${PRODUCER}" "${CONSUMER}" --yes
P0=$(record "${PRODUCER}" ProducerApi .physicalId)
C0=$(record "${CONSUMER}" ConsumerApi .physicalId)
[ "$(record "${PRODUCER}" ProducerApi .provisionedBy)" = "sdk" ] || { echo "FAIL: premise: the producer's API is not on the SDK route" >&2; exit 1; }
[ "$(param_value)" = "${P0}" ] || { echo "FAIL: premise: the consumer's parameter does not hold ${P0}" >&2; exit 1; }
echo "    OK: producer API ${P0}, consumer API ${C0}"

echo "==> Phase 2: an id no stack declares is refused before any stack deploys"
set +e
UNKNOWN_OUT=$(cdkd deploy "${PRODUCER}" "${CONSUMER}" --recreate-via-cc-api ProducerApi --recreate-via-cc-api NoSuchId --yes 2>&1)
UNKNOWN_RC=$?
set -e
[ "${UNKNOWN_RC}" -ne 0 ] || { echo "FAIL: an unknown id was accepted" >&2; exit 1; }
grep -qF "Stacks in this run: ${PRODUCER}, ${CONSUMER}" <<<"${UNKNOWN_OUT}" || {
  printf '%s\n' "${UNKNOWN_OUT}" >&2
  echo "FAIL: the refusal does not name the stacks of the run" >&2
  exit 1
}
if grep -qF "Deploying stack" <<<"${UNKNOWN_OUT}"; then
  echo "FAIL: a stack started deploying before the unknown id was refused" >&2
  exit 1
fi
[ "$(record "${PRODUCER}" ProducerApi .physicalId)" = "${P0}" ] || { echo "FAIL: the refused run recreated the producer's API" >&2; exit 1; }
echo "    OK: refused, nothing changed"

echo "==> Phase 2b: a target refused in the second stack leaves the first one alone"
set +e
STATEFUL_OUT=$(cdkd deploy "${PRODUCER}" "${CONSUMER}" --recreate-via-cc-api ProducerApi --recreate-via-cc-api ImportedApiId --yes 2>&1)
STATEFUL_RC=$?
set -e
[ "${STATEFUL_RC}" -ne 0 ] || { echo "FAIL: a stateful target was accepted without --force-stateful-recreation" >&2; exit 1; }
grep -qF "Stack ${CONSUMER}: " <<<"${STATEFUL_OUT}" || {
  printf '%s\n' "${STATEFUL_OUT}" >&2
  echo "FAIL: the refusal does not name the stack it is about" >&2
  exit 1
}
[ "$(record "${PRODUCER}" ProducerApi .physicalId)" = "${P0}" ] || { echo "FAIL: the producer's API was recreated before the consumer's target was refused" >&2; exit 1; }
aws apigatewayv2 get-api --api-id "${P0}" --region "${REGION}" >/dev/null
echo "    OK: refused, nothing changed"

echo "==> Phase 3: recreate the resource whose export the other stack imports"
OUT=$(cdkd deploy "${PRODUCER}" "${CONSUMER}" --recreate-via-cc-api ProducerApi --yes 2>&1) || {
  printf '%s\n' "${OUT}" >&2
  echo "FAIL: recreating the producer's resource with its consumer in the run failed (issue #9643)" >&2
  exit 1
}
printf '%s\n' "${OUT}"
P1=$(record "${PRODUCER}" ProducerApi .physicalId)
[ "$(record "${PRODUCER}" ProducerApi .provisionedBy)" = "cc-api" ] || { echo "FAIL: the producer's API did not move to Cloud Control" >&2; exit 1; }
[ "${P1}" != "${P0}" ] || { echo "FAIL: the producer's API was not recreated" >&2; exit 1; }
assert_gone "the old producer API ${P0} survived its recreate" \
  aws apigatewayv2 get-api --api-id "${P0}" --region "${REGION}"
[ "$(param_value)" = "${P1}" ] || { echo "FAIL: the consumer still holds the old API id after the run" >&2; exit 1; }
[ "$(record "${CONSUMER}" ConsumerApi .physicalId)" = "${C0}" ] || { echo "FAIL: the consumer's own API was recreated" >&2; exit 1; }
if grep -qF "will need re-deploy after this run" <<<"${OUT}"; then
  echo "FAIL: the plan asks for a re-deploy of the consumer this run deploys" >&2
  exit 1
fi
echo "    OK: producer API is ${P1}; the consumer follows in the same run"

echo "==> Phase 4: recreate a resource of a stack whose producer the run includes by itself"
OUT=$(cdkd deploy "${CONSUMER}" --recreate-via-cc-api ConsumerApi --yes 2>&1) || {
  printf '%s\n' "${OUT}" >&2
  echo "FAIL: recreating a resource of a stack with a producer failed (issue #9643)" >&2
  exit 1
}
printf '%s\n' "${OUT}"
grep -qE "Deploying stack:.*${PRODUCER}" <<<"${OUT}" || { echo "FAIL: premise: the run did not include the producer" >&2; exit 1; }
C1=$(record "${CONSUMER}" ConsumerApi .physicalId)
[ "${C1}" != "${C0}" ] || { echo "FAIL: the consumer's API was not recreated" >&2; exit 1; }
[ "$(record "${CONSUMER}" ConsumerApi .provisionedBy)" = "cc-api" ] || { echo "FAIL: the consumer's API did not move to Cloud Control" >&2; exit 1; }
[ "$(record "${PRODUCER}" ProducerApi .physicalId)" = "${P1}" ] || { echo "FAIL: the included producer's API was recreated" >&2; exit 1; }
echo "    OK: consumer API is ${C1}; the producer is unchanged"

echo "==> Phase 5: Destroy + gone-probes"
cdkd destroy "${CONSUMER}" "${PRODUCER}" --yes
for api in "${C0}" "${C1}" "${P1}"; do
  assert_gone "HTTP API ${api} survived destroy" \
    aws apigatewayv2 get-api --api-id "${api}" --region "${REGION}"
done
assert_gone "SSM parameter ${PARAM} survived destroy" \
  aws ssm get-parameter --name "${PARAM}" --region "${REGION}"
for stack in "${PRODUCER}" "${CONSUMER}"; do
  assert_gone "state of ${stack} still exists after destroy" \
    aws s3api head-object --bucket "${STATE_BUCKET}" --key "$(state_key "${stack}")"
done
echo "    OK: destroyed clean"

echo "[verify] PASS — recreate-multi-stack (each stack of a run recreates only its own --recreate-via-* targets)"
