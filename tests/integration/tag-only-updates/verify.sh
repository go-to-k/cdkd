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

export AWS_PAGER=""
export AWS_CLI_AUTO_PROMPT=off

STACK="CdkdTagOnlyUpdatesExample"
REGION="${AWS_REGION:-us-east-1}"
export CDK_DEFAULT_REGION="${REGION}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
STATE_JSON=""

if [ -z "${STATE_BUCKET:-}" ]; then echo "FAIL: STATE_BUCKET required" >&2; exit 1; fi
if [ ! -f "${LOCAL_DIST}" ]; then echo "FAIL: build dist first (vp run build)" >&2; exit 1; fi

load_state() {
  STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")"
}
pid() { # $1 = logical id
  jq -er --arg id "$1" '.resources[$id].physicalId' <<<"${STATE_JSON}"
}

CLEANED_UP=0
cleanup() {
  if [ "${CLEANED_UP}" = "1" ]; then return 0; fi
  CLEANED_UP=1
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" >/dev/null 2>&1; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes ||
      echo "WARN: state destroy failed: s3://${STATE_BUCKET}/${STATE_KEY} is kept, and resources of ${STACK} may remain" >&2
  fi
  aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

echo "==> Installing fixture deps"
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"
cleanup
CLEANED_UP=0

expect() { # usage: expect "<what>" "<actual>" "<expected>"
  [ "$2" = "$3" ] || { echo "FAIL: $1 is '$2', expected '$3'" >&2; exit 1; }
}
tags_json() { # $1 = logical id; prints one {key: value} object
  case "$1" in
    CacheSubnets) aws elasticache list-tags-for-resource --resource-name "${CACHE_ARN}" --region "${REGION}" --query TagList --output json | jq 'from_entries' ;;
    Job) aws glue get-tags --resource-arn "${JOB_ARN}" --region "${REGION}" --query Tags --output json ;;
    Vectors) aws s3vectors list-tags-for-resource --resource-arn "${VECTORS_ARN}" --region "${REGION}" --query tags --output json ;;
    Files) aws fsx list-tags-for-resource --resource-arn "${FILES_ARN}" --region "${REGION}" --query Tags --output json | jq 'from_entries' ;;
    *) echo "FAIL: tags_json: unknown id $1" >&2; exit 1 ;;
  esac
}
summary() { # $1 = logical id; the count, and one tag of each kind: dropped, changed, added
  tags_json "$1" | jq -r '[length, .["kept-0"] // "none", .["kept-45"] // "none", .["new-0"] // "none"] | join(" ")'
}
assert_drift_clean() { # $1 = phase
  local out
  out="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" 2>&1)" ||
    { echo "${out}"; echo "FAIL: drift after $1 is not clean" >&2; exit 1; }
}

echo "==> Phase 1: deploy with 46 tags on each resource"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes
load_state
CACHE="$(pid CacheSubnets)"; JOB="$(pid Job)"; VECTORS="$(pid Vectors)"; FILES="$(pid Files)"
ACCOUNT="$(aws sts get-caller-identity --query Account --output text)"
CACHE_ARN="$(aws elasticache describe-cache-subnet-groups --cache-subnet-group-name "${CACHE}" --region "${REGION}" --query 'CacheSubnetGroups[0].ARN' --output text)"
JOB_ARN="arn:aws:glue:${REGION}:${ACCOUNT}:job/${JOB}"
VECTORS_ARN="arn:aws:s3vectors:${REGION}:${ACCOUNT}:bucket/${VECTORS##*/}"
FILES_ARN="$(aws fsx describe-file-systems --file-system-ids "${FILES}" --region "${REGION}" --query 'FileSystems[0].ResourceARN' --output text)"
for id in CacheSubnets Job Vectors Files; do
  expect "the tags of ${id} after the create" "$(summary "${id}")" "46 value-0 value-45 none"
done

echo "==> Phase 2: change only tags, old and new together over the limit of 50"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes
load_state
for id in CacheSubnets Job Vectors Files; do
  expect "the tags of ${id} after the update" "$(summary "${id}")" "40 none changed-45 value-0"
done
expect "the subnet group" "$(pid CacheSubnets)" "${CACHE}"
expect "the file system" "$(pid Files)" "${FILES}"
assert_drift_clean "the update"

echo "==> Phase 3: change a tag of the subnet group outside cdkd, and revert it"
aws elasticache add-tags-to-resource --resource-name "${CACHE_ARN}" --tags Key=kept-45,Value=by-hand --region "${REGION}" >/dev/null
rc=0
out="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" 2>&1)" || rc=$?
[ "${rc}" = "1" ] && grep -q 'CacheSubnets' <<<"${out}" ||
  { echo "${out}"; echo "FAIL: drift (exit ${rc}) does not report the changed tag" >&2; exit 1; }
node "${LOCAL_DIST}" drift "${STACK}" --revert --yes --state-bucket "${STATE_BUCKET:-}" --region "${REGION}"
expect "the tags of the subnet group after the revert" "$(summary CacheSubnets)" "40 none changed-45 value-0"
assert_drift_clean "the revert"

echo "==> Phase 4: destroy"
VPC="$(jq -er '[.resources[] | select(.resourceType == "AWS::EC2::VPC")][0].physicalId' <<<"${STATE_JSON}")"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --force
assert_gone "subnet group ${CACHE} still exists after destroy" aws elasticache describe-cache-subnet-groups --cache-subnet-group-name "${CACHE}" --region "${REGION}"
assert_gone "Glue job ${JOB} still exists after destroy" aws glue get-job --job-name "${JOB}" --region "${REGION}"
assert_gone "vector bucket ${VECTORS_ARN} still exists after destroy" aws s3vectors get-vector-bucket --vector-bucket-arn "${VECTORS_ARN}" --region "${REGION}"
assert_gone "file system ${FILES} still exists after destroy" aws fsx describe-file-systems --file-system-ids "${FILES}" --region "${REGION}"
assert_gone "VPC ${VPC} still exists after destroy" aws ec2 describe-vpcs --vpc-ids "${VPC}" --region "${REGION}"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

trap - EXIT INT TERM
echo "[verify] PASS — updates of tags alone near the 50-tag limit deployed, reverted and destroyed"
