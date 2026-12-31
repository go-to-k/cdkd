#!/usr/bin/env bash
# Run in a Region other than us-west-2, which holds the canary's replica.

set -euo pipefail
cd "$(dirname "$0")"

STACK="CdkdCcTagEntryRemovalsExample"
REGION="${AWS_REGION:-us-east-1}"
REPLICA="us-west-2"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
NAME="cdkd-integ-9774"
CANARY="${NAME}-canary"
LOCAL_DIST="${PWD}/../../../dist/cli.js"

[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first" >&2; exit 1; }
[ "${REGION}" = "${REPLICA}" ] && { echo "FAIL: run it outside ${REPLICA}" >&2; exit 1; }
ACCOUNT="$(aws sts get-caller-identity --query Account --output text)"

fail() { echo "FAIL: $*" >&2; exit 1; }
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
keys() { jq -r 'keys | map(select(startswith("aws:") | not)) | join(" ")'; }
physical_id() { # usage: physical_id <logical id>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - |
    jq -r --arg id "$1" '.resources | to_entries[] | select(.key == $id) | .value.physicalId'
}
alias_tags() {
  local tags
  tags="$(aws lexv2-models list-tags-for-resource --region "${REGION}" --query 'tags || `{}`' --output json \
    --resource-arn "arn:aws:lex:${REGION}:${ACCOUNT}:bot-alias/${BOT}/TSTALIASID")" || return 1
  [ -n "${tags}" ] || tags="{}"
  keys <<<"${tags}"
}
replica_tags() {
  local tags
  tags="$(aws synthetics list-tags-for-resource --region "${REPLICA}" --query 'Tags || `{}`' --output json \
    --resource-arn "arn:aws:synthetics:${REPLICA}:${ACCOUNT}:canary:${CANARY}")" || return 1
  [ -n "${tags}" ] || tags="{}"
  keys <<<"${tags}"
}
function_tags() {
  local arn tags
  arn="$(aws synthetics get-canary --name "${CANARY}" --region "${REPLICA}" --query 'Canary.EngineConfigs[0].EngineArn || Canary.EngineArn' --output text)" || return 1
  tags="$(aws lambda list-tags --resource "$(cut -d: -f1-7 <<<"${arn}")" --region "${REPLICA}" --query 'Tags || `{}`' --output json)" || return 1
  [ -n "${tags}" ] || tags="{}"
  keys <<<"${tags}"
}
expect() { # usage: expect <what> <actual> <expected>
  [ "$2" = "$3" ] || fail "$1: got '$2', expected '$3'"
  echo "    OK: $1: '$2'"
}

cleanup() {
  echo "==> Cleanup"
  set +eu
  [ -f "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  local region name version
  aws synthetics delete-canary --name "${CANARY}" --delete-lambda --region "${REGION}" >/dev/null 2>&1
  for region in "${REGION}" "${REPLICA}"; do
    for name in $(aws logs describe-log-groups --log-group-name-prefix "/aws/lambda/cwsyn-${CANARY}-" --region "${region}" --query 'logGroups[].logGroupName' --output text 2>/dev/null); do
      aws logs delete-log-group --log-group-name "${name}" --region "${region}" >/dev/null 2>&1
    done
    for name in $(aws lambda list-layers --region "${region}" --query "Layers[?starts_with(LayerName,'cwsyn-${CANARY}-')].LayerName" --output text 2>/dev/null); do
      for version in $(aws lambda list-layer-versions --layer-name "${name}" --region "${region}" --query 'LayerVersions[].Version' --output text 2>/dev/null); do
        aws lambda delete-layer-version --layer-name "${name}" --version-number "${version}" --region "${region}" >/dev/null 2>&1
      done
    done
  done
  aws s3 rm "s3://${STATE_BUCKET:-}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"; cleanup

deploy() { # usage: deploy <phase>
  echo "==> Deploy (${1})"
  CDKD_TEST_PHASE="$1" node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
}
expect_tags() { # usage: expect_tags <when> <keys>
  local got
  got="$(alias_tags)" || fail "the tags of the test alias are unreadable"
  expect "tags of the test alias ${1}" "${got}" "$2"
  got="$(replica_tags)" || fail "the tags of the replica are unreadable"
  expect "tags of the replica ${1}" "${got}" "$2"
  got="$(function_tags)" || fail "the tags of the replica's function are unreadable"
  expect "tags of the replica's function ${1}" "${got}" "$2"
}

deploy roles
sleep 15
deploy full
BOT="$(physical_id Bot)"
expect_tags "at first" "one two"

deploy shrunk
expect_tags "after one was taken out" "one"

deploy full
expect_tags "after it came back" "one two"

deploy dropped
expect_tags "after the whole list was removed" ""
expect "the same bot" "$(physical_id Bot)" "${BOT}"

echo "==> Destroy"
CDKD_TEST_PHASE=dropped node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "the bot is left" aws lexv2-models describe-bot --bot-id "${BOT}" --region "${REGION}"
assert_gone "the canary is left" aws synthetics get-canary --name "${CANARY}" --region "${REGION}"
assert_gone "the replica is left" aws synthetics get-canary --name "${CANARY}" --region "${REPLICA}"
assert_gone "the state is left" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo ""
echo "[verify] PASS — cc-tag-entry-removals: the tags a deploy took out left the Lex test alias, the canary replica and its function (#9774)"
