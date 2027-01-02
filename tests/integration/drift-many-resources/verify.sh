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
STACK="CdkdDriftManyResourcesExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
TEMPLATE_PREFIX="cdkd-integ-drift-many-"
RESOURCES=132
# One read at a time takes about 60 s on this stack.
MAX_DRIFT_SECONDS=35
CLEANED_UP=0
cleanup() {
  [ "${CLEANED_UP}" = 1 ] && return 0
  CLEANED_UP=1
  (
    set +eu
    if [ -f "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
      node "${LOCAL_DIST}" state destroy "${STACK}" \
        --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes
    fi
    :
  )
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -n "${STATE_BUCKET:-}" ] || { echo "FAIL: STATE_BUCKET is required" >&2; exit 1; }
[ -f "${LOCAL_DIST}" ] || { echo "FAIL: run vp run build first" >&2; exit 1; }
if [ ! -d node_modules ]; then pnpm install --ignore-workspace --prefer-offline; fi
state_json() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" --only-show-errors
}
queue_url() { # logical id
  state_json | jq -er --arg id "$1" '.resources[$id].physicalId'
}
timeout_of() { # queue url
  aws sqs get-queue-attributes --region "${REGION}" --queue-url "$1" --attribute-names VisibilityTimeout \
    --query Attributes.VisibilityTimeout --output text
}
logical_id() { # construct id
  state_json | jq -er --arg p "${STACK}/$1" '.resources | to_entries[] | select(.value.constructPath | startswith($p + "/") or . == $p) | .key'
}
expect_drift() { # expected sorted drifted ids, label
  local report got started took attempt
  # Other work in the account can slow one run down, so a slow one is measured once more.
  for attempt in 1 2; do
    started=$(date +%s)
    report=$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json) || true
    took=$(($(date +%s) - started))
    echo "    drift run ${attempt}: ${took} s"
    [ "${took}" -le "${MAX_DRIFT_SECONDS}" ] && break
  done
  got=$(jq -r --arg stack "${STACK}" '
    [.[] | select(.stack == $stack)] as $r |
    if ($r | length) != 1 then error("no single report for the stack") else
    ([$r[0].drifted[].logicalId] | sort | join(",")) + "|" + ($r[0].notCompared | length | tostring) +
    "|" + ($r[0].clean | length | tostring) end
  ' <<<"${report}") || { echo "FAIL: unreadable drift report: ${report}" >&2; exit 1; }
  [ "${got}" = "$1" ] || { echo "FAIL: $2: drift reported '${got}', expected '$1'" >&2; exit 1; }
  [ "${took}" -le "${MAX_DRIFT_SECONDS}" ] ||
    { echo "FAIL: $2: cdkd drift took ${took} s, at most ${MAX_DRIFT_SECONDS} s expected" >&2; exit 1; }
  echo "    OK: $2 (${took} s)"
}

cleanup
CLEANED_UP=0

echo "==> Deploy ${RESOURCES} resources"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
[ "$(state_json | jq '.resources | length')" = "${RESOURCES}" ] ||
  { echo "FAIL: state does not hold ${RESOURCES} resources" >&2; exit 1; }
FIRST=$(logical_id Queue7)
SECOND=$(logical_id Queue101)
FIRST_URL=$(queue_url "${FIRST}")
SECOND_URL=$(queue_url "${SECOND}")
DRIFTED=$(printf '%s\n' "${FIRST}" "${SECOND}" | LC_ALL=C sort | paste -sd, -)

echo "==> drift reads several resources at once and compares every one (#10020)"
expect_drift "|0|${RESOURCES}" "no drift after deploy"

echo "==> Edit two queues by hand: drift reports those two, --revert puts them back"
for url in "${FIRST_URL}" "${SECOND_URL}"; do
  aws sqs set-queue-attributes --region "${REGION}" --queue-url "${url}" --attributes VisibilityTimeout=300
done
expect_drift "${DRIFTED}|0|$((RESOURCES - 2))" "the two edits are the only drift"
node "${LOCAL_DIST}" drift "${STACK}" --revert --yes --state-bucket "${STATE_BUCKET}" --region "${REGION}"
LIVE="$(timeout_of "${FIRST_URL}")|$(timeout_of "${SECOND_URL}")"
[ "${LIVE}" = "37|131" ] || { echo "FAIL: --revert left timeouts ${LIVE}, expected 37|131" >&2; exit 1; }
expect_drift "|0|${RESOURCES}" "no drift after --revert"

echo "==> Destroy and verify nothing is left"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --force
# The list can show a deleted queue for up to a minute.
for _ in $(seq 1 18); do
  LEFT=$(aws sqs list-queues --region "${REGION}" --queue-name-prefix "${STACK}-Queue" --query 'length(QueueUrls || `[]`)' --output text)
  [ "${LEFT}" = 0 ] && break
  sleep 5
done
[ "${LEFT}" = 0 ] || { echo "FAIL: ${LEFT} queues ${STACK}-Queue* still exist" >&2; exit 1; }
for url in "${FIRST_URL}" "${SECOND_URL}"; do
  assert_gone "queue ${url##*/} still exists" aws sqs get-queue-attributes --region "${REGION}" --queue-url "${url}" --attribute-names QueueArn
done
LEFT=$(aws ses list-templates --region "${REGION}" --max-items 1000 --query "length(TemplatesMetadata[?starts_with(Name, '${TEMPLATE_PREFIX}')])" --output text)
[ "${LEFT}" = 0 ] || { echo "FAIL: ${LEFT} SES templates ${TEMPLATE_PREFIX}* still exist" >&2; exit 1; }
assert_gone "state still exists" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
CLEANED_UP=1
trap - EXIT INT TERM
echo "[verify] PASS: drift of ${RESOURCES} resources read several at once, compared every one, reported and reverted two hand edits, clean destroy (#10020)"
