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

STACK="CdkdCognitoDomainReplaceRevertExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"

state() { aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - ; }

cleanup() {
  echo "==> Cleanup"
  set +eu

  [ -x "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  local acct pool
  acct="$(aws sts get-caller-identity --query Account --output text 2>/dev/null)"
  if [ -n "${acct}" ]; then
    pool="$(aws cognito-idp describe-user-pool-domain --domain "cdkd-pool-revert-${acct}" --region "${REGION}" --query 'DomainDescription.UserPoolId' --output text 2>/dev/null)"
    if [ -n "${pool}" ] && [ "${pool}" != "None" ]; then
      aws cognito-idp delete-user-pool-domain --domain "cdkd-pool-revert-${acct}" --user-pool-id "${pool}" --region "${REGION}" >/dev/null 2>&1
      aws cognito-idp delete-user-pool --user-pool-id "${pool}" --region "${REGION}" >/dev/null 2>&1
    fi
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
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

echo "==> Phase 1: deploy a pool that signs in by user name, with a domain"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
pool_record() { state | jq -c '[.resources[] | select(.resourceType == "AWS::Cognito::UserPool")][0]'; }
POOL="$(pool_record | jq -r '.physicalId')"
[ -n "${POOL}" ] && [ "${POOL}" != "null" ] || { echo "FAIL: premise: no pool in state" >&2; exit 1; }
[ "$(pool_record | jq -c '.properties.UsernameAttributes')" = "null" ] || { echo "FAIL: premise: UsernameAttributes already recorded" >&2; exit 1; }

echo "==> Phase 2: a replacement of the pool fails on its domain"
RC=0
OUT="$(CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --replace --force-stateful-recreation --no-rollback --yes 2>&1)" || RC=$?
printf '%s\n' "${OUT}"
[ "${RC}" -ne 0 ] || { echo "FAIL: premise: the replacement succeeded" >&2; exit 1; }
grep -qF "still has the domain cdkd-pool-revert-" <<<"${OUT}" || { echo "FAIL: the failure does not name the pool's domain (#9197)" >&2; exit 1; }
echo "    OK: the failure names the domain"

echo "==> Phase 3: --revert-failed keeps the record at what AWS holds (#9195)"
node "${LOCAL_DIST}" rollback "${STACK}" --revert-failed --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
LIVE="$(aws cognito-idp describe-user-pool --user-pool-id "${POOL}" --region "${REGION}" --query 'UserPool.UsernameAttributes' --output json)"
[ "${LIVE}" = "null" ] || { echo "FAIL: AWS holds UsernameAttributes ${LIVE}" >&2; exit 1; }
REC="$(pool_record)"
[ "$(jq -r '.physicalId' <<<"${REC}")" = "${POOL}" ] || { echo "FAIL: the record names another pool" >&2; exit 1; }
[ "$(jq -c '.properties.UsernameAttributes' <<<"${REC}")" = "null" ] || {
  echo "FAIL: the record holds UsernameAttributes AWS never got: $(jq -c '.properties.UsernameAttributes' <<<"${REC}")" >&2; exit 1; }
echo "    OK: the record and the pool agree"

echo "==> Phase 4: the first template deploys with nothing to change"
OUT="$(env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)" || {
  printf '%s\n' "${OUT}" >&2; echo "FAIL: the first template no longer deploys" >&2; exit 1; }
printf '%s\n' "${OUT}"
grep -qi "no changes" <<<"${OUT}" || { echo "FAIL: the first template reports changes" >&2; exit 1; }

echo "==> Phase 5: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "user pool ${POOL} still exists after destroy" aws cognito-idp describe-user-pool --user-pool-id "${POOL}" --region "${REGION}"
assert_gone "state remains" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "[verify] PASS — cognito-domain-replace-revert"
