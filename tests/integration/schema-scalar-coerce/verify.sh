#!/usr/bin/env bash
# verify.sh — go-to-k/cdkd#7896: a template scalar in the wrong JSON type is
# sent in its schema's type, as CloudFormation sends it, and one
# CloudFormation refuses is refused before any AWS call.
#
# Three arms, each its own deploy (CDKD_TEST_SCALAR_ARMS, monotonic), so a
# pre-fix red lands on the arm's own assertion:
#   (b) sdk:    an AWS::Events::Rule (SDK provider, JSON protocol) with
#               `Description: 7896` (a NUMBER on a string member). Pre-fix:
#               SerializationException at the deploy.
#   (a) cc:     an AWS::Logs::MetricFilter (Cloud Control) with
#               `MetricTransformations[0].DefaultValue: "0"` (a STRING on a
#               number member). Pre-fix: Model validation failed.
#   (c) refuse: an AWS::SQS::Queue with `DelaySeconds: "abc"`. Must be refused
#               before any AWS call, naming the member and its type; pre-fix
#               the create reached SQS.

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

STACK="CdkdSchemaScalarCoerce"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
RULE="${STACK}-rule"
LOG_GROUP="/cdkd-integ/${STACK}"
FILTER="${STACK}-filter"
QUEUE="${STACK}-refused"
LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup"
  set +eu
  [ -f "${LOCAL_DIST}" ] && CDKD_TEST_SCALAR_ARMS=sdk,cc node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  aws events delete-rule --name "${RULE}" --region "${REGION}" >/dev/null 2>&1 || true
  aws logs delete-metric-filter --log-group-name "${LOG_GROUP}" --filter-name "${FILTER}" --region "${REGION}" >/dev/null 2>&1 || true
  aws logs delete-log-group --log-group-name "${LOG_GROUP}" --region "${REGION}" >/dev/null 2>&1 || true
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

# The recorded value of one property, as JSON (`ABSENT` when not recorded).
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

# One deploy of the given arms; prints its output, returns its rc.
deploy_arms() { # $1 = CDKD_TEST_SCALAR_ARMS, then extra deploy flags
  local arms="$1"
  shift
  CDKD_TEST_SCALAR_ARMS="${arms}" node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes "$@" 2>&1
}

# A record's own field (not a property), as JSON (`ABSENT` when not recorded).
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

# --- (b) SDK route, JSON protocol: a number on a string member -------------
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

# --- (a) Cloud Control route: a string on a number member ------------------
echo "==> Arm (a): AWS::Logs::MetricFilter DefaultValue: \"0\" (Cloud Control)"
# `--verbose` for the diff's plan lines: the rule this deploy does not change
# must plan no UPDATE, which proves the diff converts both sides (the template
# still spells Description as the number 7896, the record holds "7896").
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
# Sentinel: the plan lines are in this output at all (the new filter's CREATE).
if ! grep -qF -- "CREATE: MistypedFilter" <<<"${OUT}"; then
  echo "FAIL: arm (a): the deploy output has no 'CREATE: MistypedFilter' plan line, so the no-UPDATE check below proves nothing (log format drifted, or --verbose stopped printing it)" >&2
  exit 1
fi
if grep -qF -- "UPDATE: MistypedRule (" <<<"${OUT}"; then
  echo "FAIL: arm (a): the second deploy planned an UPDATE for the unchanged MistypedRule; the diff compared the template's number 7896 with the recorded \"7896\" unconverted" >&2
  exit 1
fi
echo "    OK: sent and recorded as the number 0, on Cloud Control; the unchanged rule planned no UPDATE"

# --- (c) the pre-flight refusal ---------------------------------------------
echo "==> Arm (c): AWS::SQS::Queue DelaySeconds: \"abc\" (refused before any AWS call)"
if OUT="$(deploy_arms sdk,cc,refuse)"; then RC=0; else RC=$?; fi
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
# Sentinel, independent of the parsed line: the refusal's own lead.
if ! grep -qF -- 'Properties validation failed' <<<"${OUT}"; then
  echo "FAIL: arm (c): the refusal's lead line is missing; the wording drifted" >&2
  exit 1
fi
assert_gone "arm (c): the refused queue exists; something reached SQS" \
  aws sqs get-queue-url --queue-name "${QUEUE}" --region "${REGION}"
echo "    OK: refused before any AWS call, naming the member and its type"

echo "==> Destroy"
CDKD_TEST_SCALAR_ARMS=sdk,cc node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

assert_gone "rule still exists after destroy" aws events describe-rule --name "${RULE}" --region "${REGION}"
# A prefix listing succeeds when empty, so this is no gone-probe: the exact
# name must not be among the groups it lists.
GROUPS_LEFT="$(aws logs describe-log-groups --log-group-name-prefix "${LOG_GROUP}" --region "${REGION}" \
  --query 'logGroups[].logGroupName' --output text)"
if grep -qxF -- "${LOG_GROUP}" <<<"$(tr '\t' '\n' <<<"${GROUPS_LEFT}")"; then
  echo "FAIL: log group ${LOG_GROUP} still exists after destroy" >&2
  exit 1
fi
assert_gone "state remains" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: everything gone"
echo ""
echo "==> schema-scalar-coerce test passed"
