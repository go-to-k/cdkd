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

export AWS_CLI_AUTO_PROMPT=off AWS_PAGER=
STACK="CdkdDetectiveGraphTagsExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"

[ -n "${STATE_BUCKET:-}" ] || { echo "FAIL: STATE_BUCKET env var is required" >&2; exit 1; }
[ -f "${LOCAL_DIST}" ] || { echo "FAIL: build dist first (vp run build)" >&2; exit 1; }
[ -d node_modules ] || npm install

graph_arns() { aws detective list-graphs --region "${REGION}" --query 'GraphList[].Arn' --output text; }
# An account holds one graph per region, so one that exists is not this run's to touch.
EXISTING="$(graph_arns)"
if [ -n "${EXISTING}" ] && [ "${EXISTING}" != "None" ]; then
  echo "FAIL: ${REGION} already has a Detective graph; run this in a region without one" >&2
  exit 1
fi

STARTED=0
GRAPH=""
cleanup() {
  [ "${STARTED}" = 1 ] || return 0
  echo "==> Cleanup"
  set +eu
  node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  local arn
  arn="$(graph_arns)"
  case "${arn}" in
    arn:*:detective:*)
      if [ -n "${GRAPH}" ] && [ "${arn}" != "${GRAPH}" ]; then
        echo "WARN: the Detective graph in ${REGION} is not the one this run made; left as is" >&2
        set -eu
        return 0
      fi
      # No graph existed when this run started.
      aws detective delete-graph --graph-arn "${arn}" --region "${REGION}" || echo "WARN: a Detective graph may remain in ${REGION}" >&2
      ;;
    *) ;;
  esac
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

deploy() { # usage: deploy <phase>
  echo "==> Phase $1: deploy"
  STARTED=1
  CDKD_TEST_PHASE="$1" node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes
}
recorded_id() { # usage: recorded_id <logical id>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" | jq -er --arg id "$1" '.resources[$id].physicalId'
}

tags() { aws detective list-tags-for-resource --resource-arn "${GRAPH}" --region "${REGION}" --output json | jq -cS '.Tags // {}'; }
expect_tags() { # usage: expect_tags <json> <phase>
  local held
  held="$(tags)"
  [ "${held}" = "$1" ] || { echo "FAIL: after phase $2 the graph's tags are ${held}, expected $1 (go-to-k/cdkd#8999)" >&2; exit 1; }
  [ "$(recorded_id Graph)" = "${GRAPH}" ] || { echo "FAIL: phase $2 replaced the graph" >&2; exit 1; }
  echo "    OK: tags are $1"
}

deploy 1
GRAPH="$(recorded_id Graph)"
expect_tags '{"cdkd-integ":"phase-1"}' 1
# Load-bearing: Cloud Control refuses both updates outside an AWS Organization.
deploy 2
expect_tags '{"cdkd-integ":"phase-2"}' 2
deploy 3
expect_tags '{}' 3

echo "==> Destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --force
LEFT="$(graph_arns)"
[ -z "${LEFT}" ] || [ "${LEFT}" = "None" ] || { echo "FAIL: a Detective graph remains after destroy" >&2; exit 1; }
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
trap - EXIT INT TERM
echo "[verify] PASS — a Detective graph's tags change and go away where Cloud Control cannot read it"
