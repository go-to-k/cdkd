#!/usr/bin/env bash
# A rollback puts back a member set outside the template. Then a CloudFront staging
# distribution and its continuous deployment policy: added, compared,
# removed while the staging distribution still propagates, added again, reverted, destroyed.

set -euo pipefail
# A profile's auto-prompt or pager would hang a rejected `aws` command instead of failing it.
export AWS_CLI_AUTO_PROMPT=off AWS_PAGER=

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

STACK="CdkdCfContinuousDeploymentExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
STAGING_COMMENT="cdkd-integ-continuous-deployment staging"
OUT="$(mktemp)"
LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup: destroying any leftover stack + state"
  set +eu
  if [ -x "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" \
      --region "${REGION}" --force >/dev/null 2>&1
  fi
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  set -eu
}

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET env var is required" >&2
  exit 1
fi
if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: local binary not built at ${LOCAL_DIST} — run 'vp run build' from repo root first" >&2
  exit 1
fi

fail() { echo "FAIL: $*" >&2; exit 1; }
expect_eq() { # usage: expect_eq <got> <want> <what>
  [ "$1" = "$2" ] || fail "$3 is '$1', want '$2'"
  echo "    ok: $3 = $2"
}
run_rc() { # usage: run_rc <want rc> <what> <cli.js> <cdkd args...>; output in OUT, colours stripped
  local want="$1" what="$2" rc=0
  shift 2
  node "$@" --state-bucket "${STATE_BUCKET}" --region "${REGION}" >"${OUT}.raw" 2>&1 || rc=$?
  sed $'s/\x1b\\[[0-9;]*m//g' "${OUT}.raw" >"${OUT}"
  sed 's/^/    | /' "${OUT}"
  [ "${rc}" = "${want}" ] || fail "${what}: exited ${rc}, want ${want}"
}
physical_id() { # usage: physical_id <logical id>; empty when the state has no such record
  local state
  state="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)" || return 1
  jq -r --arg id "$1" '.resources[$id].physicalId // empty' <<<"${state}"
}
policy_id_of() { # usage: policy_id_of <distribution id>
  aws cloudfront get-distribution-config --id "$1" --query 'DistributionConfig.ContinuousDeploymentPolicyId' --output text
}
dist_field() { # usage: dist_field <distribution id> <DistributionConfig member>
  aws cloudfront get-distribution-config --id "$1" --query "DistributionConfig.$2" --output text
}

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  npm install
fi

echo "==> Pre-run cleanup"
cleanup

echo "==> Phase 1: deploy the primary alone"
CDKD_TEST_REMOVAL=true run_rc 0 "Phase 1" "${LOCAL_DIST}" deploy "${STACK}" --yes
PRIMARY="$(physical_id Primary)"
[ -n "${PRIMARY}" ] || fail "Phase 1: no primary distribution in the state"

echo "==> Phase 1b: a rollback puts back the cache tag header set outside the template"
RAW="$(aws cloudfront get-distribution-config --id "${PRIMARY}" --output json)"
aws cloudfront update-distribution --id "${PRIMARY}" --if-match "$(jq -r .ETag <<<"${RAW}")" \
  --distribution-config "$(jq -c '.DistributionConfig | .CacheTagConfig = {HeaderName: "x-cdkd-old"}' <<<"${RAW}")" >/dev/null
GOT="$(dist_field "${PRIMARY}" CacheTagConfig.HeaderName)"
expect_eq "${GOT}" "x-cdkd-old" "premise: the header set outside the template"
run_rc 0 "Phase 1b refresh" "${LOCAL_DIST}" state refresh-observed "${STACK}" --yes
CDKD_TEST_REMOVAL=true CDKD_TEST_FAIL=true run_rc 1 "Phase 1b" "${LOCAL_DIST}" deploy "${STACK}" --yes
grep -qE 'Primary \(AWS::CloudFront::Distribution\) updated' "${OUT}" \
  || fail "premise: the failed deploy did not update the primary first"
GOT="$(dist_field "${PRIMARY}" CacheTagConfig.HeaderName)"
expect_eq "${GOT}" "x-cdkd-old" "Phase 1b: the header after the rollback"
# CloudFront refuses to attach a policy to a primary that keeps the header.
RAW="$(aws cloudfront get-distribution-config --id "${PRIMARY}" --output json)"
aws cloudfront update-distribution --id "${PRIMARY}" --if-match "$(jq -r .ETag <<<"${RAW}")" \
  --distribution-config "$(jq -c '.DistributionConfig | del(.CacheTagConfig)' <<<"${RAW}")" >/dev/null
run_rc 0 "Phase 1b second refresh" "${LOCAL_DIST}" state refresh-observed "${STACK}" --yes

echo "==> Phase 2: add the staging distribution and its policy"
run_rc 0 "Phase 2" "${LOCAL_DIST}" deploy "${STACK}" --yes
STAGING="$(physical_id Staging)"
POLICY="$(physical_id Policy)"
[ -n "${STAGING}" ] && [ -n "${POLICY}" ] || fail "Phase 2: the state lacks the staging distribution or its policy"
GOT="$(policy_id_of "${PRIMARY}")"
expect_eq "${GOT}" "${POLICY}" "Phase 2: the primary's policy id"
GOT="$(policy_id_of "${STAGING}")"
expect_eq "${GOT}" "${POLICY}" "premise: the id CloudFront writes onto the staging distribution"

echo "==> Phase 3: a clean stack has no drift"
run_rc 0 "Phase 3" "${LOCAL_DIST}" drift "${STACK}"

echo "==> Phase 4: remove both while the staging distribution still propagates"
GOT="$(aws cloudfront get-distribution --id "${STAGING}" --query Distribution.Status --output text)"
expect_eq "${GOT}" "InProgress" "premise: the staging distribution"
CDKD_TEST_REMOVAL=true run_rc 0 "Phase 4" "${LOCAL_DIST}" deploy "${STACK}" --yes
grep -qF 'CloudFront is still deploying its staging distribution' "${OUT}" \
  || echo "    note: CloudFront did not refuse the policy's delete in this run"
GOT="$(policy_id_of "${PRIMARY}")"
expect_eq "${GOT}" "" "Phase 4: the primary's policy id"
GOT="$(physical_id Policy)"
expect_eq "${GOT}" "" "Phase 4: the policy's record"
assert_gone "policy ${POLICY} leaked" aws cloudfront get-continuous-deployment-policy --id "${POLICY}"
assert_gone "staging distribution ${STAGING} leaked" aws cloudfront get-distribution --id "${STAGING}"
CDKD_TEST_REMOVAL=true run_rc 0 "Phase 4 drift" "${LOCAL_DIST}" drift "${STACK}"

echo "==> Phase 5: add both again"
run_rc 0 "Phase 5 deploy" "${LOCAL_DIST}" deploy "${STACK}" --yes
GOT="$(physical_id Primary)"
expect_eq "${GOT}" "${PRIMARY}" "Phase 5: the primary was kept"
STAGING="$(physical_id Staging)"
POLICY="$(physical_id Policy)"
[ -n "${STAGING}" ] && [ -n "${POLICY}" ] || fail "Phase 5: the state lacks the staging distribution or its policy"

echo "==> Phase 6: a drifted staging distribution is reported for that alone, and reverted"
aws cloudfront wait distribution-deployed --id "${STAGING}"
RAW="$(aws cloudfront get-distribution-config --id "${STAGING}" --output json)"
aws cloudfront update-distribution --id "${STAGING}" --if-match "$(jq -r .ETag <<<"${RAW}")" \
  --distribution-config "$(jq -c '.DistributionConfig | .Comment = "out of band"' <<<"${RAW}")" >/dev/null
run_rc 1 "Phase 6 drift" "${LOCAL_DIST}" drift "${STACK}"
grep -qF 'DistributionConfig.Comment' "${OUT}" || fail "Phase 6: the comment's drift is not reported"
if grep -qF 'ContinuousDeploymentPolicyId' "${OUT}"; then fail "Phase 6: the id CloudFront owns is reported as drift"; fi
run_rc 0 "Phase 6 revert" "${LOCAL_DIST}" drift "${STACK}" --revert -y
GOT="$(dist_field "${STAGING}" Comment)"
expect_eq "${GOT}" "${STAGING_COMMENT}" "Phase 6: the staging comment"
GOT="$(policy_id_of "${STAGING}")"
expect_eq "${GOT}" "${POLICY}" "Phase 6: the staging policy id"

echo "==> Phase 7: destroy all three"
run_rc 0 "Phase 7 destroy" "${LOCAL_DIST}" destroy "${STACK}" --force
assert_gone "primary distribution ${PRIMARY} leaked" aws cloudfront get-distribution --id "${PRIMARY}"
assert_gone "policy ${POLICY} leaked" aws cloudfront get-continuous-deployment-policy --id "${POLICY}"
assert_gone "staging distribution ${STAGING} leaked" aws cloudfront get-distribution --id "${STAGING}"
assert_gone "state ${STATE_KEY} leaked" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

trap - EXIT INT TERM
rm -f "${OUT}" "${OUT}.raw"
echo "PASS: cloudfront-continuous-deployment"
