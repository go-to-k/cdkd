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

STACK="CdkdSchemaScalarCoerce"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
RULE="${STACK}-rule"
LOG_GROUP="/cdkd-integ/${STACK}"
FILTER="${STACK}-filter"
QUEUE="${STACK}-refused"
MAP_NAME="${STACK}-map"
LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup"
  set +eu
  [ -f "${LOCAL_DIST}" ] && CDKD_TEST_SCALAR_ARMS=sdk,cc,map node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  aws events delete-rule --name "${RULE}" --region "${REGION}" >/dev/null 2>&1 || true
  aws logs delete-metric-filter --log-group-name "${LOG_GROUP}" --filter-name "${FILTER}" --region "${REGION}" >/dev/null 2>&1 || true
  aws logs delete-log-group --log-group-name "${LOG_GROUP}" --region "${REGION}" >/dev/null 2>&1 || true
  aws lambda delete-function --function-name "${MAP_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  MACHINE_ARN="$(aws stepfunctions list-state-machines --region "${REGION}" --query "stateMachines[?name=='${MAP_NAME}'].stateMachineArn | [0]" --output text 2>/dev/null)"
  [ -n "${MACHINE_ARN}" ] && [ "${MACHINE_ARN}" != "None" ] && aws stepfunctions delete-state-machine --state-machine-arn "${MACHINE_ARN}" --region "${REGION}" >/dev/null 2>&1
  aws glue delete-job --job-name "${MAP_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  aws iam delete-role --role-name "${MAP_NAME}" >/dev/null 2>&1 || true
  QURL="$(aws sqs get-queue-url --queue-name "${QUEUE}" --region "${REGION}" --query QueueUrl --output text 2>/dev/null)"
  [ -n "${QURL}" ] && [ "${QURL}" != "None" ] && aws sqs delete-queue --queue-url "${QURL}" --region "${REGION}" >/dev/null 2>&1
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

state_property_json() { # $1 = logical-id prefix, $2 = python expression over `props`
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null |
    python3 -c '
import json, sys
state = json.load(sys.stdin)
prefix, expr = sys.argv[1], sys.argv[2]
for logical_id, record in state["resources"].items():
    if logical_id.startswith(prefix):
        props = record.get("properties") or {}
        try:
            print(json.dumps(eval(expr, {}, {"props": props})))
        except (KeyError, IndexError, TypeError):
            print("ABSENT")
        break
else:
    print("ABSENT")
' "$1" "$2"
}

deploy_arms() { # $1 = CDKD_TEST_SCALAR_ARMS, then extra deploy flags
  local arms="$1"
  shift
  CDKD_TEST_SCALAR_ARMS="${arms}" node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes "$@" 2>&1
}

state_record_field() { # $1 = logical-id prefix, $2 = field
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null |
    python3 -c '
import json, sys
state = json.load(sys.stdin)
prefix, field = sys.argv[1], sys.argv[2]
for logical_id, record in state["resources"].items():
    if logical_id.startswith(prefix):
        print(json.dumps(record[field]) if field in record else "ABSENT")
        break
else:
    print("ABSENT")
' "$1" "$2"
}

echo "==> Arm (b): AWS::Events::Rule Description: 7896 (SDK provider)"
if OUT="$(deploy_arms sdk)"; then RC=0; else RC=$?; fi
printf '%s\n' "${OUT}" | tail -20
if [ "${RC}" -ne 0 ]; then
  echo "FAIL: arm (b): the deploy of a numeric Description on the SDK route failed (rc=${RC}); before go-to-k/cdkd#7896 EventBridge refused it with SerializationException" >&2
  exit 1
fi
DESC="$(aws events describe-rule --name "${RULE}" --region "${REGION}" --query Description --output text)"
if [ "${DESC}" != "7896" ]; then
  echo "FAIL: arm (b): EventBridge holds Description '${DESC}', expected '7896'" >&2
  exit 1
fi
REC="$(state_property_json MistypedRule 'props["Description"]')"
if [ "${REC}" != '"7896"' ]; then
  echo "FAIL: arm (b): cdkd recorded Description as ${REC}, expected the JSON string \"7896\" (what AWS was sent)" >&2
  exit 1
fi
echo "    OK: sent and recorded as the string \"7896\""

echo "==> Arm (a): AWS::Logs::MetricFilter DefaultValue: \"0\" (Cloud Control)"
if OUT="$(deploy_arms sdk,cc --verbose)"; then RC=0; else RC=$?; fi
printf '%s\n' "${OUT}" | tail -20
if [ "${RC}" -ne 0 ]; then
  echo "FAIL: arm (a): the deploy of a string DefaultValue on the Cloud Control route failed (rc=${RC}); before go-to-k/cdkd#7896 Cloud Control refused it with Model validation failed" >&2
  exit 1
fi
DEFAULT="$(aws logs describe-metric-filters --log-group-name "${LOG_GROUP}" --filter-name-prefix "${FILTER}" \
  --region "${REGION}" --query 'metricFilters[0].metricTransformations[0].defaultValue' --output text)"
case "${DEFAULT}" in
  0 | 0.0) ;;
  *)
    echo "FAIL: arm (a): the metric filter's defaultValue is '${DEFAULT}', expected 0" >&2
    exit 1
    ;;
esac
REC="$(state_property_json MistypedFilter 'props["MetricTransformations"][0]["DefaultValue"]')"
if [ "${REC}" != '0' ]; then
  echo "FAIL: arm (a): cdkd recorded DefaultValue as ${REC}, expected the JSON number 0" >&2
  exit 1
fi
ROUTE="$(state_record_field MistypedFilter provisionedBy)"
if [ "${ROUTE}" != '"cc-api"' ]; then
  echo "FAIL: arm (a): the metric filter's record says provisionedBy ${ROUTE}, expected \"cc-api\"; the arm no longer exercises the Cloud Control route" >&2
  exit 1
fi
if ! grep -qF -- "CREATE: MistypedFilter" <<<"${OUT}"; then
  echo "FAIL: arm (a): the deploy output has no 'CREATE: MistypedFilter' plan line, so the no-UPDATE check below proves nothing (log format drifted, or --verbose stopped printing it)" >&2
  exit 1
fi
if grep -qF -- "UPDATE: MistypedRule (" <<<"${OUT}"; then
  echo "FAIL: arm (a): the second deploy planned an UPDATE for the unchanged MistypedRule; the diff compared the template's number 7896 with the recorded \"7896\" unconverted" >&2
  exit 1
fi
echo "    OK: sent and recorded as the number 0, on Cloud Control; the unchanged rule planned no UPDATE"

echo "==> Arm (d): Number parameters and mistyped literals in a Lambda environment map, a Glue job's arguments and a definition's substitutions (go-to-k/cdkd#9604)"
if OUT="$(deploy_arms sdk,cc,map)"; then RC=0; else RC=$?; fi
printf '%s\n' "${OUT}" | tail -20
if [ "${RC}" -ne 0 ]; then
  echo "FAIL: arm (d): the deploy failed (rc=${RC}); before go-to-k/cdkd#9604 Lambda (an environment variable) and Glue (DefaultArguments) refused a number with SerializationException" >&2
  exit 1
fi
ENV_LIVE="$(aws lambda get-function-configuration --function-name "${MAP_NAME}" --region "${REGION}" \
  --query 'Environment.Variables' --output json | python3 -c 'import json, sys; print(json.dumps(json.load(sys.stdin), sort_keys=True))')"
ENV_WANT='{"FLAG": "true", "LEVEL": "5", "LITERAL": "7", "PIN": "0960417", "RATIO": "1.50"}'
if [ "${ENV_LIVE}" != "${ENV_WANT}" ]; then
  echo "FAIL: arm (d): Lambda holds ${ENV_LIVE}, expected ${ENV_WANT}" >&2
  exit 1
fi
ARGS_LIVE="$(aws glue get-job --job-name "${MAP_NAME}" --region "${REGION}" \
  --query 'Job.DefaultArguments' --output json | python3 -c 'import json, sys; print(json.dumps(json.load(sys.stdin), sort_keys=True))')"
ARGS_WANT='{"--flag": "true", "--num": "7", "--param": "5"}'
if [ "${ARGS_LIVE}" != "${ARGS_WANT}" ]; then
  echo "FAIL: arm (d): Glue holds DefaultArguments ${ARGS_LIVE}, expected ${ARGS_WANT}" >&2
  exit 1
fi
MACHINE_ARN="$(aws stepfunctions list-state-machines --region "${REGION}" \
  --query "stateMachines[?name=='${MAP_NAME}'].stateMachineArn | [0]" --output text)"
RESULT_LIVE="$(aws stepfunctions describe-state-machine --state-machine-arn "${MACHINE_ARN}" --region "${REGION}" \
  --query definition --output text | python3 -c 'import json, sys; print(json.load(sys.stdin)["States"]["P"]["Result"])')"
if [ "${RESULT_LIVE}" != '1.50|0120|7|true' ]; then
  echo "FAIL: arm (d): the live definition holds '${RESULT_LIVE}', expected '1.50|0120|7|true'" >&2
  exit 1
fi
for pair in 'LEVEL="5"' 'RATIO="1.50"' 'LITERAL="7"' 'FLAG="true"'; do
  REC="$(state_property_json MapFunction "props[\"Environment\"][\"Variables\"][\"${pair%%=*}\"]")"
  if [ "${REC}" != "${pair#*=}" ]; then
    echo "FAIL: arm (d): cdkd recorded ${pair%%=*} as ${REC}, expected ${pair#*=}" >&2
    exit 1
  fi
done
STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
if grep -qF -- '960417' <<<"${STATE_JSON}"; then
  echo "FAIL: arm (d): the state holds the NoEcho number in plaintext" >&2
  exit 1
fi
if grep -qF -- '960417' <<<"${OUT}"; then
  echo "FAIL: arm (d): the deploy printed the NoEcho number" >&2
  exit 1
fi
map_modified_at() {
  aws lambda get-function-configuration --function-name "${MAP_NAME}" --region "${REGION}" --query LastModified --output text
}
MODIFIED="$(map_modified_at)"
if OUT="$(deploy_arms sdk,cc,map)"; then RC=0; else RC=$?; fi
if [ "${RC}" -ne 0 ] || ! grep -qF -- 'No changes detected' <<<"${OUT}"; then
  printf '%s\n' "${OUT}" | tail -20
  echo "FAIL: arm (d): the unchanged re-deploy was not a no-op (rc=${RC})" >&2
  exit 1
fi
MODIFIED_AFTER="$(map_modified_at)"
if [ "${MODIFIED_AFTER}" != "${MODIFIED}" ]; then
  echo "FAIL: arm (d): the unchanged re-deploy updated the function (${MODIFIED} -> ${MODIFIED_AFTER})" >&2
  exit 1
fi
if OUT="$(CDKD_TEST_SCALAR_ARMS=sdk,cc,map node "${LOCAL_DIST}" drift "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1)"; then RC=0; else RC=$?; fi
if [ "${RC}" -ne 0 ] || ! grep -qF -- 'no drift detected' <<<"${OUT}"; then
  printf '%s\n' "${OUT}" | tail -20
  echo "FAIL: arm (d): cdkd drift is not clean after the deploy (rc=${RC})" >&2
  exit 1
fi
echo "    OK: sent and recorded as text, the NoEcho number hidden, no change and no drift afterwards"

echo "==> Arm (c): AWS::SQS::Queue DelaySeconds: \"abc\" (refused before any AWS call)"
if OUT="$(deploy_arms sdk,cc,map,refuse)"; then RC=0; else RC=$?; fi
printf '%s\n' "${OUT}" | tail -20
if [ "${RC}" -eq 0 ]; then
  echo "FAIL: arm (c): a DelaySeconds CloudFormation refuses deployed" >&2
  exit 1
fi
NEEDLE='#/DelaySeconds: expected type: Integer, found: String'
if ! grep -qF -- "${NEEDLE}" <<<"${OUT}"; then
  echo "FAIL: arm (c): the deploy failed without naming the member and its type ('${NEEDLE}'); before go-to-k/cdkd#7896 the create reached SQS" >&2
  exit 1
fi
if ! grep -qF -- 'Properties validation failed' <<<"${OUT}"; then
  echo "FAIL: arm (c): the refusal's lead line is missing; the wording drifted" >&2
  exit 1
fi
assert_gone "arm (c): the refused queue exists; something reached SQS" \
  aws sqs get-queue-url --queue-name "${QUEUE}" --region "${REGION}"
echo "    OK: refused before any AWS call, naming the member and its type"

echo "==> Destroy"
CDKD_TEST_SCALAR_ARMS=sdk,cc,map node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

assert_gone "rule still exists after destroy" aws events describe-rule --name "${RULE}" --region "${REGION}"
# A prefix listing succeeds when empty, so this is no gone-probe: match the exact name.
GROUPS_LEFT="$(aws logs describe-log-groups --log-group-name-prefix "${LOG_GROUP}" --region "${REGION}" \
  --query 'logGroups[].logGroupName' --output text)"
if grep -qxF -- "${LOG_GROUP}" <<<"$(tr '\t' '\n' <<<"${GROUPS_LEFT}")"; then
  echo "FAIL: log group ${LOG_GROUP} still exists after destroy" >&2
  exit 1
fi
assert_gone "function still exists after destroy" aws lambda get-function --function-name "${MAP_NAME}" --region "${REGION}"
# A deleted state machine may read as DELETING for a while; a listing drops it.
MACHINES_LEFT="$(aws stepfunctions list-state-machines --region "${REGION}" \
  --query "stateMachines[?name=='${MAP_NAME}'].stateMachineArn" --output text)"
for _ in 1 2 3 4 5 6 7 8 9 10 11 12; do
  [ -z "${MACHINES_LEFT}" ] && break
  sleep 10
  MACHINES_LEFT="$(aws stepfunctions list-state-machines --region "${REGION}" \
    --query "stateMachines[?name=='${MAP_NAME}'].stateMachineArn" --output text)"
done
if [ -n "${MACHINES_LEFT}" ]; then
  echo "FAIL: state machine ${MAP_NAME} still exists after destroy" >&2
  exit 1
fi
assert_gone "Glue job still exists after destroy" aws glue get-job --job-name "${MAP_NAME}" --region "${REGION}"
assert_gone "role still exists after destroy" aws iam get-role --role-name "${MAP_NAME}"
assert_gone "state remains" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: everything gone"
echo ""
echo "==> schema-scalar-coerce test passed"
