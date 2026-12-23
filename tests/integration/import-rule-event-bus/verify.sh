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

STACK="CdkdImportRuleEventBusExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
LOG="${TMPDIR:-/tmp}/cdkd-9034-import-rule.$$.log"

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET must be set" >&2
  exit 1
fi
if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: ${LOCAL_DIST} not found; run 'vp run build' first" >&2
  exit 1
fi

export CDKD_TEST_NAME="cdkd-9034-$(date +%s)-$$"

cleanup() {
  if [ "${CLEANED_UP:-0}" = "1" ]; then
    return 0
  fi
  CLEANED_UP=1
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  rm -f "${LOG}"
  node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  aws events delete-rule --name "${CDKD_TEST_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  aws events delete-rule --name "${CDKD_TEST_NAME}" --event-bus-name "${CDKD_TEST_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  aws events delete-event-bus --name "${CDKD_TEST_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
  aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  set -eu
}

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

run_cdkd() {
  RC=0
  node "${LOCAL_DIST}" "$@" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
    </dev/null >"${LOG}" 2>&1 || RC=$?
}
fail() {
  echo "FAIL: $1" >&2
  cat "${LOG}" >&2
  exit 1
}

echo "==> Phase 1: a bus and a rule on it, made outside cdkd"
aws events create-event-bus --name "${CDKD_TEST_NAME}" --region "${REGION}" >/dev/null
RULE_ARN="$(aws events put-rule --name "${CDKD_TEST_NAME}" --event-bus-name "${CDKD_TEST_NAME}" \
  --description 'by hand' --event-pattern '{"source":["cdkd.9034"]}' --state DISABLED \
  --region "${REGION}" --query RuleArn --output text)"

echo "==> Phase 2: a rule on another event bus and a service in another cluster are refused"
# The refusal reads the ID alone, so the service need not exist.
SERVICE_ARN="${RULE_ARN%%:rule/*}:service/${CDKD_TEST_NAME}-actual/svc"
SERVICE_ARN="${SERVICE_ARN/:events:/:ecs:}"
CDKD_TEST_SERVICE=true run_cdkd import "${STACK}" --yes --resource "Bus=${CDKD_TEST_NAME}" \
  --resource "Rule=${RULE_ARN}" --resource "Svc=${SERVICE_ARN}"
[ "${RC}" -eq 2 ] || fail "import with two refused resources exited ${RC}, not 2"
grep -F "Failed to import Rule " "${LOG}" | grep -qF "names a resource with another EventBusName than the template declares" ||
  fail "the rule on another event bus was not refused by its bus"
grep -F "Failed to import Svc " "${LOG}" | grep -qF "names a resource with another Cluster than the template declares" ||
  fail "the service in another cluster was not refused by its cluster"
STATE="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")"
jq -e '.resources | has("Bus") and (has("Rule") or has("Svc") | not)' <<<"${STATE}" >/dev/null ||
  fail "state does not hold the bus alone"

echo "==> Phase 2b: a rule on the default bus is refused when the template names a bus already in state"
DEFAULT_ARN="$(aws events put-rule --name "${CDKD_TEST_NAME}" --event-pattern '{"source":["cdkd.9034"]}' \
  --state DISABLED --region "${REGION}" --query RuleArn --output text)"
CDKD_TEST_BUS=declared run_cdkd import "${STACK}" --yes --resource "Rule=${DEFAULT_ARN}"
[ "${RC}" -eq 2 ] || fail "import of the default bus's rule exited ${RC}, not 2"
grep -qF "names a resource with another EventBusName than the template declares" "${LOG}" ||
  fail "the rule on the default bus was not refused by its bus"
aws events delete-rule --name "${CDKD_TEST_NAME}" --region "${REGION}"

echo "==> Phase 3: with the event bus declared, the rule is adopted and updated in place"
export CDKD_TEST_BUS=declared
run_cdkd import "${STACK}" --yes --force --resource "Bus=${CDKD_TEST_NAME}" --resource "Rule=${RULE_ARN}"
[ "${RC}" -eq 0 ] || fail "import with the event bus declared exited ${RC}"
CDKD_TEST_UPDATE=updated run_cdkd deploy "${STACK}" --yes
[ "${RC}" -eq 0 ] || fail "deploy after the import exited ${RC}"
DESCRIPTION="$(aws events describe-rule --name "${CDKD_TEST_NAME}" --event-bus-name "${CDKD_TEST_NAME}" \
  --region "${REGION}" --query Description --output text)"
[ "${DESCRIPTION}" = "updated" ] || fail "the adopted rule was not updated (Description: ${DESCRIPTION})"
assert_gone "a second rule was created on the default event bus" \
  aws events describe-rule --name "${CDKD_TEST_NAME}" --region "${REGION}"

echo "==> Phase 4: destroy"
CDKD_TEST_UPDATE=updated node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "the event bus still exists after destroy" \
  aws events describe-event-bus --name "${CDKD_TEST_NAME}" --region "${REGION}"
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

trap - EXIT INT TERM
rm -f "${LOG}"
echo "[verify] PASS — import refuses a rule on another event bus"
