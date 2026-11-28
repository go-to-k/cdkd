#!/usr/bin/env bash
# verify.sh — cdkd integ for go-to-k/cdkd#7211.
#
# `cdkd drift --revert` reverts a stack's drifted resources concurrently, and
# updating a cache policy, origin request policy or function a distribution
# uses changes the distribution's ETag at once. A dependent's revert landing
# between the distribution's GetDistributionConfig and its UpdateDistribution
# made CloudFront refuse the update with PreconditionFailed, so the revert
# exited 2. The provider now re-reads and resends on PreconditionFailed.
#
# The race is timing-dependent, so the drift + revert cycle runs ROUNDS times
# (default 3) and the script counts the rounds where the retry fired (its
# debug line, read from the --verbose revert output). A round where it did
# not fire still proves the revert; the count is printed, never asserted.
#
# Phases:
#   1. Deploy. Premise: the distribution is SDK provisioned.
#   2. `cdkd drift` exits 0.
#   Per round:
#   3. Out of band: the distribution's comment and price class, the cache
#      policy's default TTL, the origin request policy's comment, the
#      function's comment and code (published).
#   4. `cdkd drift` exits 1 and names all four.
#   5. `cdkd drift --revert -y --verbose` exits 0, keeps all four (identity),
#      and the live values are the template's again.
#   6. `cdkd drift` exits 0.
#   Then:
#   7. Destroy + gone-probes.
#
# Required env vars:
#   STATE_BUCKET — cdkd state bucket (e.g. cdkd-state-{accountId})
#   AWS_REGION   — defaults to us-east-1
# Optional:
#   ROUNDS       — drift + revert cycles (default 3)

set -euo pipefail
# Every ad hoc `aws` call below: a profile's auto-prompt or pager would hang a
# rejected command instead of failing it.
export AWS_CLI_AUTO_PROMPT=off AWS_PAGER=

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
# shellcheck source=../revert-identity.sh
. ../revert-identity.sh

STACK="CdkdDriftRevertCfDependentsExample"
REGION="${AWS_REGION:-us-east-1}"
ROUNDS="${ROUNDS:-3}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
DRIFT_LOG=""
REVERT_DIR=""
RETRY_LINE="re-reading the config and retrying"

# We are in the fixture dir, three levels below repo root.
LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup: destroying any leftover stack + state"
  set +eu
  rm -f "${DRIFT_LOG:-}" "${DRIFT_LOG:-}.plain"
  rm -f "${REVERT_DIR:-/nonexistent}"/revert-ids-* "${REVERT_DIR:-/nonexistent}"/fn-code-* 2>/dev/null
  rmdir "${REVERT_DIR:-/nonexistent}" 2>/dev/null
  if [ -x "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" \
      --region "${REGION}" --force >/dev/null 2>&1
  fi
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/rollback-journal.json" >/dev/null 2>&1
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

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  npm install
fi

echo "==> Pre-run cleanup"
cleanup
# Created AFTER the pre-run cleanup above, which removes it (go-to-k/cdkd#6639).
REVERT_DIR="$(mktemp -d)"

run_drift() { # usage: run_drift [extra drift flags...] -> sets DRIFT_RC; output in DRIFT_LOG
  rm -f "${DRIFT_LOG:-}" "${DRIFT_LOG:-}.plain"
  DRIFT_LOG="$(mktemp)"
  set +e
  node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" "$@" \
    >"${DRIFT_LOG}" 2>&1
  DRIFT_RC=$?
  set -e
  # The --verbose revert output carries every DEBUG line; DRIFT_PLAIN is the
  # output without them, i.e. what a run without --verbose prints. It is what
  # is shown here and what the no-replacement check reads (a DEBUG line names
  # Cloud Control's JSON-patch `"op":"replace"`, which is no replacement).
  DRIFT_PLAIN="${DRIFT_LOG}.plain"
  sed $'s/\x1b\\[[0-9;]*m//g' "${DRIFT_LOG}" | grep -vE '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z DEBUG ' \
    >"${DRIFT_PLAIN}" || true
  sed 's/^/    | /' "${DRIFT_PLAIN}"
}
expect_drift_rc() { # usage: expect_drift_rc <want> <phase label>
  if [ "${DRIFT_RC}" != "$1" ]; then
    echo "FAIL: $2: cdkd drift exited ${DRIFT_RC}, want $1" >&2
    sed 's/^/    ! /' "${DRIFT_LOG}" | grep -iE 'error|fail|precondition' | head -40 >&2 || true
    exit 1
  fi
}
# The logical id of the record whose constructPath is <path>.
logical_id_at() { # usage: logical_id_at <constructPath>
  jq -r --arg p "$1" '[.resources | to_entries[] | select(.value.constructPath == $p) | .key] | if length == 1 then .[0] else empty end' \
    <<<"${STATE_JSON}"
}
# Read a CloudFront <kind> config (`get-<kind>-config`), apply a jq filter to
# it, and write it back with the ETag the read returned.
cf_edit() { # usage: cf_edit <kind> <config member> <id> <jq filter>
  local raw etag
  raw="$(aws cloudfront "get-$1-config" --id "$3" --output json)" || return 1
  etag="$(jq -r '.ETag' <<<"${raw}")"
  aws cloudfront "update-$1" --id "$3" --if-match "${etag}" \
    "--$1-config" "$(jq -c ".$2 | $4" <<<"${raw}")" >/dev/null
}
fn_edit() { # usage: fn_edit <function name> <comment> <code>
  local etag
  printf '%s' "$3" >"${REVERT_DIR}/fn-code-oob.js"
  etag="$(aws cloudfront describe-function --name "$1" --stage DEVELOPMENT --query ETag --output text)" || return 1
  etag="$(aws cloudfront update-function --name "$1" --if-match "${etag}" \
    --function-config "Comment=$2,Runtime=cloudfront-js-2.0" \
    --function-code "fileb://${REVERT_DIR}/fn-code-oob.js" --query ETag --output text)" || return 1
  aws cloudfront publish-function --name "$1" --if-match "${etag}" >/dev/null
}
expect_eq() { # usage: expect_eq <got> <want> <what>
  if [ "$1" != "$2" ]; then
    echo "FAIL: $3 is '$1', want '$2'" >&2
    exit 1
  fi
  echo "    ok: $3 = $2"
}

echo "==> Phase 1: deploy"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
DIST_ID="$(logical_id_at "${STACK}/Dist/Resource")"
CACHE_ID="$(logical_id_at "${STACK}/Cache/Resource")"
ORP_ID="$(logical_id_at "${STACK}/Orp/Resource")"
FN_ID="$(logical_id_at "${STACK}/ViewerReq/Resource")"
BUCKET_ID="$(logical_id_at "${STACK}/Origin/Resource")"
if [ -z "${DIST_ID}" ] || [ -z "${CACHE_ID}" ] || [ -z "${ORP_ID}" ] || [ -z "${FN_ID}" ] || [ -z "${BUCKET_ID}" ]; then
  echo "FAIL: Phase 1: the state lacks the distribution, cache policy, origin request policy, function or bucket record" >&2
  exit 1
fi
pid_of() { jq -r --arg id "$1" '.resources[$id].physicalId // empty' <<<"${STATE_JSON}"; }
DIST="$(pid_of "${DIST_ID}")"
CACHE="$(pid_of "${CACHE_ID}")"
ORP="$(pid_of "${ORP_ID}")"
FN_ARN="$(pid_of "${FN_ID}")"
FN="${FN_ARN##*/}"
BUCKET="$(pid_of "${BUCKET_ID}")"
if [ -z "${DIST}" ] || [ -z "${CACHE}" ] || [ -z "${ORP}" ] || [ -z "${FN_ARN}" ] || [ -z "${BUCKET}" ]; then
  echo "FAIL: Phase 1: a distribution, policy, function or bucket record has no physical id" >&2
  exit 1
fi
if [ "$(jq -r --arg id "${DIST_ID}" '.resources[$id].provisionedBy // empty' <<<"${STATE_JSON}")" != "sdk" ]; then
  echo "FAIL: premise: ${DIST_ID} is not SDK provisioned — the fixed provider is not on the path" >&2
  exit 1
fi
FN_CODE_V1="$(aws cloudfront get-function --name "${FN}" --stage LIVE "${REVERT_DIR}/fn-code-v1.js" >/dev/null && cat "${REVERT_DIR}/fn-code-v1.js")"

echo "==> Phase 2: cdkd drift on the fresh stack reports no drift"
run_drift
expect_drift_rc 0 "Phase 2"

RETRY_ROUNDS=0
RETRY_TOTAL=0
for round in $(seq 1 "${ROUNDS}"); do
  echo "==> Round ${round}/${ROUNDS}, phase 3: drift the distribution and all three dependents out of band"
  cf_edit distribution DistributionConfig "${DIST}" '.Comment = "dist OOB" | .PriceClass = "PriceClass_All"'
  cf_edit cache-policy CachePolicyConfig "${CACHE}" '.DefaultTTL = 600'
  cf_edit origin-request-policy OriginRequestPolicyConfig "${ORP}" '.Comment = "orp OOB"'
  fn_edit "${FN}" "fn OOB" 'function handler(event) { var r = event.request; r.headers["x-oob"] = {value: "1"}; return r; }'

  echo "==> Round ${round}, phase 4: cdkd drift reports all four"
  run_drift
  expect_drift_rc 1 "Round ${round} phase 4"
  for id in "${DIST_ID}" "${CACHE_ID}" "${ORP_ID}" "${FN_ID}"; do
    if ! grep -qF "${id} (AWS::CloudFront::" "${DRIFT_LOG}"; then
      echo "FAIL: Round ${round} phase 4: no drift block for ${id} — the report wording drifted" >&2
      exit 1
    fi
  done

  echo "==> Round ${round}, phase 5: cdkd drift --revert -y reverts all four in place"
  revert_identity_snapshot "${REVERT_DIR}/revert-ids-${round}-before" "${STACK}" \
    "${DIST_ID}" "${CACHE_ID}" "${ORP_ID}" "${FN_ID}" || exit 1
  run_drift --revert -y --verbose
  revert_identity_verify "${REVERT_DIR}/revert-ids-${round}-before" "${REVERT_DIR}/revert-ids-${round}-after" 4 "${DRIFT_PLAIN}" || exit 1
  expect_drift_rc 0 "Round ${round} phase 5"
  retries="$(grep -cF "${RETRY_LINE}" "${DRIFT_LOG}" || true)"
  RETRY_TOTAL=$((RETRY_TOTAL + retries))
  [ "${retries}" -gt 0 ] && RETRY_ROUNDS=$((RETRY_ROUNDS + 1))
  echo "    round ${round}: the PreconditionFailed retry fired ${retries} time(s)"
  expect_eq "$(aws cloudfront get-distribution-config --id "${DIST}" --query 'DistributionConfig.Comment' --output text)" "dist v1" "Round ${round}: distribution Comment"
  expect_eq "$(aws cloudfront get-distribution-config --id "${DIST}" --query 'DistributionConfig.PriceClass' --output text)" "PriceClass_100" "Round ${round}: distribution PriceClass"
  expect_eq "$(aws cloudfront get-cache-policy-config --id "${CACHE}" --query 'CachePolicyConfig.DefaultTTL' --output text)" "300" "Round ${round}: cache policy DefaultTTL"
  expect_eq "$(aws cloudfront get-origin-request-policy-config --id "${ORP}" --query 'OriginRequestPolicyConfig.Comment' --output text)" "orp v1" "Round ${round}: origin request policy Comment"
  expect_eq "$(aws cloudfront describe-function --name "${FN}" --stage LIVE --query 'FunctionSummary.FunctionConfig.Comment' --output text)" "fn v1" "Round ${round}: LIVE function Comment"
  aws cloudfront get-function --name "${FN}" --stage LIVE "${REVERT_DIR}/fn-code-live.js" >/dev/null
  expect_eq "$(cat "${REVERT_DIR}/fn-code-live.js")" "${FN_CODE_V1}" "Round ${round}: LIVE function code"

  echo "==> Round ${round}, phase 6: cdkd drift is clean again"
  run_drift
  expect_drift_rc 0 "Round ${round} phase 6"
done
echo "    the PreconditionFailed retry fired in ${RETRY_ROUNDS} of ${ROUNDS} round(s), ${RETRY_TOTAL} time(s) in all"

echo "==> Phase 7: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "distribution ${DIST} leaked" aws cloudfront get-distribution --id "${DIST}"
assert_gone "cache policy ${CACHE} leaked" aws cloudfront get-cache-policy --id "${CACHE}"
assert_gone "origin request policy ${ORP} leaked" aws cloudfront get-origin-request-policy --id "${ORP}"
assert_gone "function ${FN} leaked" aws cloudfront describe-function --name "${FN}"
assert_gone "bucket ${BUCKET} leaked" aws s3api head-bucket --bucket "${BUCKET}"
assert_gone "state ${STATE_KEY} leaked" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

trap - EXIT INT TERM
rm -f "${DRIFT_LOG:-}" "${DRIFT_LOG:-}.plain"
rm -f "${REVERT_DIR}"/revert-ids-* "${REVERT_DIR}"/fn-code-* 2>/dev/null || true
rmdir "${REVERT_DIR}" 2>/dev/null || true
echo "PASS: drift-revert-cloudfront-dependents"
