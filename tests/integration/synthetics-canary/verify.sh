#!/usr/bin/env bash
# verify.sh — cdkd Synthetics Canary (CC-API) integ.
# Regression guard for the failed-create remnant cleanup: the canary create
# materializes the entity before stabilizing it, and the IAM-propagation race
# routinely fails the first attempt — without the cleanup every retry dies
# with AlreadyExists and the ERROR canary orphans. Deploy succeeding at all
# exercises the fix whenever the race fires (it did on both /hunt-bugs runs).
# Phases: deploy -> assert canary -> UPDATE (schedule + script) -> destroy -> orphan sweep.
# The second canary runs syn-nodejs-puppeteer-10.0, whose code is a layer: its
# script change is a whole-object op on Code, which must carry the live
# read-only Code.SourceLocationArn or Cloud Control refuses it (#6553).
# A raced first attempt has already had its code layer published, named
# cwsyn-<name>-<that attempt's canary Id>; the remnant cleanup must delete it
# (#7997). Any cwsyn-* layer whose Id is not a live canary's is that leak.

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

STACK="CdkdSyntheticsCanaryExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
CANARY="cdkd-integ-canary"
# The puppeteer 10.0 canary (#6553); its cwsyn-* names share the CANARY prefix.
LCANARY="cdkd-integ-canary-l10"
BUCKET="$(echo "${STACK}" | tr '[:upper:]' '[:lower:]')-artifacts"
# Resolve the built CLI path without a `cd` into dist/ that fails cryptically
# (aborting under `set -e`) when dist/ is unbuilt -- the friendly guard below
# reports it instead. We are in the fixture dir, three levels below repo root.
LOCAL_DIST="${PWD}/../../../dist/cli.js"

sweep_canary_backend() {
  # Synthetics provisions a backing Lambda (cwsyn-<name>-<uuid>) + log group.
  # The CC delete handler removes them on the happy path; sweep defensively
  # for interrupted runs.
  for fn in $(aws lambda list-functions --region "${REGION}" \
    --query "Functions[?starts_with(FunctionName,'cwsyn-${CANARY}')].FunctionName" --output text 2>/dev/null); do
    aws lambda delete-function --function-name "${fn}" --region "${REGION}" >/dev/null 2>&1 || true
  done
  for lg in $(aws logs describe-log-groups --region "${REGION}" \
    --log-group-name-prefix "/aws/lambda/cwsyn-${CANARY}" \
    --query "logGroups[].logGroupName" --output text 2>/dev/null); do
    aws logs delete-log-group --log-group-name "${lg}" --region "${REGION}" >/dev/null 2>&1 || true
  done
  # A puppeteer <= 10.0 canary's code layer: the delete removes only its
  # latest version, so an UPDATE's earlier versions stay in the account.
  for layer in $(aws lambda list-layers --region "${REGION}" \
    --query "Layers[?starts_with(LayerName,'cwsyn-${CANARY}')].LayerName" --output text 2>/dev/null); do
    for v in $(aws lambda list-layer-versions --layer-name "${layer}" --region "${REGION}" \
      --query "LayerVersions[].Version" --output text 2>/dev/null); do
      aws lambda delete-layer-version --layer-name "${layer}" --version-number "${v}" --region "${REGION}" >/dev/null 2>&1 || true
    done
  done
}

cleanup() {
  echo "==> Cleanup"
  set +eu
  [ -x "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  aws synthetics delete-canary --name "${CANARY}" --region "${REGION}" >/dev/null 2>&1 || true
  aws synthetics delete-canary --name "${LCANARY}" --region "${REGION}" --delete-lambda >/dev/null 2>&1 || true
  aws s3 rb "s3://${BUCKET}" --force >/dev/null 2>&1 || true
  sweep_canary_backend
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

echo "==> Deploy (base: rate(30 minutes))"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

STATE=$(aws synthetics get-canary --name "${CANARY}" --region "${REGION}" \
  --query 'Canary.Status.State' --output text)
if [ "${STATE}" != "READY" ] && [ "${STATE}" != "STOPPED" ]; then
  echo "FAIL: canary state is '${STATE}', expected READY/STOPPED" >&2
  exit 1
fi
EXPR=$(aws synthetics get-canary --name "${CANARY}" --region "${REGION}" \
  --query 'Canary.Schedule.Expression' --output text)
[ "${EXPR}" = "rate(30 minutes)" ] || { echo "FAIL: base schedule is '${EXPR}'" >&2; exit 1; }
echo "    OK: canary reached AWS (State: ${STATE}, Schedule: ${EXPR})"
BASE_LAYER=$(aws synthetics get-canary --name "${LCANARY}" --region "${REGION}" \
  --query 'Canary.Code.SourceLocationArn' --output text)
[ -n "${BASE_LAYER}" ] && [ "${BASE_LAYER}" != "None" ] \
  || { echo "FAIL: the puppeteer 10.0 canary has no Code.SourceLocationArn" >&2; exit 1; }

# #7997: every cwsyn-* layer must belong to a live canary (its Id in the
# name). A layer named after another Id is a failed attempt's, left behind.
CANARY_ID=$(aws synthetics get-canary --name "${CANARY}" --region "${REGION}" --query 'Canary.Id' --output text)
LCANARY_ID=$(aws synthetics get-canary --name "${LCANARY}" --region "${REGION}" --query 'Canary.Id' --output text)
[ -n "${CANARY_ID}" ] && [ -n "${LCANARY_ID}" ] || { echo "FAIL: could not read the canary Ids" >&2; exit 1; }
foreign_layers() {
  local layers
  layers=$(aws lambda list-layers --region "${REGION}" \
    --query "Layers[?starts_with(LayerName,'cwsyn-${CANARY}')].LayerName" --output text) || return 1
  for layer in ${layers}; do
    case "${layer}" in
      "cwsyn-${CANARY}-${CANARY_ID}" | "cwsyn-${LCANARY}-${LCANARY_ID}") ;;
      *) echo "${layer}" ;;
    esac
  done
}
FOREIGN=$(foreign_layers) || { echo "FAIL: could not list the cwsyn-* layers" >&2; exit 1; }
[ -z "${FOREIGN}" ] || { echo "FAIL: a failed attempt's code layer was left behind: ${FOREIGN}" >&2; exit 1; }
echo "    OK: every cwsyn-* layer belongs to a live canary (${CANARY_ID}, ${LCANARY_ID})"

echo "==> UPDATE (schedule -> rate(1 hour); the 10.0 canary's script -> 'ok-v2')"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

EXPR=$(aws synthetics get-canary --name "${CANARY}" --region "${REGION}" \
  --query 'Canary.Schedule.Expression' --output text)
[ "${EXPR}" = "rate(1 hour)" ] || { echo "FAIL: updated schedule is '${EXPR}'" >&2; exit 1; }
echo "    OK: in-place UPDATE reached AWS (Schedule: ${EXPR})"
NEW_LAYER=$(aws synthetics get-canary --name "${LCANARY}" --region "${REGION}" \
  --query 'Canary.Code.SourceLocationArn' --output text)
[ "${NEW_LAYER}" != "${BASE_LAYER}" ] \
  || { echo "FAIL: script change published no new code layer (${NEW_LAYER})" >&2; exit 1; }
LAYER_URL=$(aws lambda get-layer-version-by-arn --arn "${NEW_LAYER}" --region "${REGION}" \
  --query 'Content.Location' --output text)
LAYER_ZIP="$(mktemp -d)/layer.zip"
curl -fsS -o "${LAYER_ZIP}" "${LAYER_URL}"
if ! unzip -p "${LAYER_ZIP}" | grep -q "ok-v2"; then
  rm -rf "$(dirname "${LAYER_ZIP}")"
  echo "FAIL: the canary's new code layer does not carry the updated script" >&2
  exit 1
fi
rm -rf "$(dirname "${LAYER_ZIP}")"
echo "    OK: script UPDATE reached AWS (code layer ${BASE_LAYER##*:} -> ${NEW_LAYER##*:})"

echo "==> Destroy"
DESTROY_LOG="$(mktemp)"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force >"${DESTROY_LOG}" 2>&1 \
  || { cat "${DESTROY_LOG}"; echo "FAIL: destroy failed" >&2; exit 1; }
# go-to-k/cdkd#8232: the delete removes the CURRENT code layer version only;
# the destroy names the earlier one with the command that deletes it.
L10_LAYER="cwsyn-${LCANARY}-${LCANARY_ID}"
L10_LEFT="aws lambda delete-layer-version --layer-name ${L10_LAYER} --version-number ${BASE_LAYER##*:} --region ${REGION}"
grep -qF -- "${L10_LEFT}" "${DESTROY_LOG}" \
  || { cat "${DESTROY_LOG}"; echo "FAIL: #8232: the destroy did not name the kept layer version: ${L10_LEFT}" >&2; exit 1; }
grep -qF -- "--version-number ${NEW_LAYER##*:} " "${DESTROY_LOG}" \
  && { cat "${DESTROY_LOG}"; echo "FAIL: #8232: the destroy named the deleted current layer version" >&2; exit 1; }
# shellcheck disable=SC2086 # cdkd's printed command, unquoted words
${L10_LEFT} >/dev/null
L10_VERSIONS=$(aws lambda list-layer-versions --layer-name "${L10_LAYER}" --region "${REGION}" \
  --query 'length(LayerVersions)' --output text)
[ "${L10_VERSIONS}" = "0" ] || { echo "FAIL: #8232: ${L10_VERSIONS} layer versions remain after the printed delete" >&2; exit 1; }
echo "    OK: destroy named the kept layer version ${BASE_LAYER##*:}; its printed command deleted it (#8232)"

assert_gone "canary still exists after destroy" aws synthetics get-canary --name "${CANARY}" --region "${REGION}"
assert_gone "puppeteer 10.0 canary still exists after destroy" aws synthetics get-canary --name "${LCANARY}" --region "${REGION}"
echo "    OK: canaries gone"
LEFT=$(aws lambda list-functions --region "${REGION}" \
  --query "Functions[?starts_with(FunctionName,'cwsyn-${CANARY}')].FunctionName" --output text)
[ -n "${LEFT}" ] && { echo "FAIL: backing lambda remains: ${LEFT}" >&2; exit 1; }
echo "    OK: no cwsyn-* backing lambda remains"
FOREIGN=$(foreign_layers) || { echo "FAIL: could not list the cwsyn-* layers" >&2; exit 1; }
[ -z "${FOREIGN}" ] || { echo "FAIL: a failed attempt's code layer was left behind: ${FOREIGN}" >&2; exit 1; }
echo "    OK: no cwsyn-* layer of a failed attempt remains"
assert_gone "artifacts bucket remains" aws s3api head-bucket --bucket "${BUCKET}"
echo "    OK: artifacts bucket gone"
assert_gone "state remains" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state gone"
echo ""
echo "==> synthetics-canary test passed"
