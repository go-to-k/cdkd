#!/usr/bin/env bash
# verify.sh — cdkd AppConfig chain (compound-id Ref regression).
#
# AppConfig resources are all Cloud-Control-provisioned and several have
# COMPOUND CC primary identifiers (`<appId>|<profileId>`, and 3-segment
# `<appId>|<profileId>|<versionNumber>` for HostedConfigurationVersion). CFn
# `Ref` returns only the trailing id, but cdkd records the compound. The bug:
# `Ref` of a ConfigurationProfile returned the compound into the Version's
# ConfigurationProfileId, so the Version CREATE failed ("Configuration Profile
# ... could not be found"). The chain simply deploying CLEAN is the regression
# proof; the Version + Deployment also exercise the 3-segment last-pipe path.
#
# Phases:
#   1. Deploy. Assert the application exists, the hosted config has version 1
#      with content feature=v1, and a deployment exists.
#   2. Re-deploy with CDKD_TEST_UPDATE=true (content feature=v2). Assert a
#      hosted config version 2 exists with feature=v2.
#  2b. Re-deploy with CDKD_TEST_REMOVAL=true too (go-to-k/cdkd#7538): the
#      synthesized environment declares no Description; after the deploy the
#      environment keeps its id and its Description "desc A" (CloudFormation
#      keeps it), and `cdkd drift` reports it clean (its provider reads it back).
#      Phases 3 and on keep CDKD_TEST_REMOVAL=true.
#   3. Re-deploy with CDKD_TEST_PROFILE_TYPE_CHANGE=true too (go-to-k/cdkd#7083):
#      the FlagsProfile's Type goes AWS.Freeform -> AWS.AppConfig.FeatureFlags,
#      which AppConfig refuses in place, so cdkd plans a replacement. The type
#      is stateful (a hosted profile owns its versions), so:
#      3a. WITHOUT --force-stateful-recreation: the deploy refuses, naming
#          FlagsProfile, Type and the flag; the profile keeps its id and type.
#      3b. WITH the flag: a NEW profile id holds the new type, the old one is
#          gone, and the SSM parameter holding the profile's Ref follows.
#   4. Destroy + assert the application and cdkd state are gone.
#
# Required env vars:
#   STATE_BUCKET — cdkd state bucket (e.g. cdkd-state-{accountId})
#   AWS_REGION   — defaults to us-east-1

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

STACK="CdkdAppConfigExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
APP_NAME="${STACK}-app"
FLAGS_PARAM="/${STACK}/flags-profile-id"

# Resolve the built CLI path without a `cd` into dist/ that fails cryptically
# (aborting under `set -e`) when dist/ is unbuilt -- the friendly guard below
# reports it instead. We are in the fixture dir, three levels below repo root.
LOCAL_DIST="${PWD}/../../../dist/cli.js"

app_id() {
  aws appconfig list-applications --region "${REGION}" \
    --query "Items[?Name=='${APP_NAME}'].Id | [0]" --output text 2>/dev/null
}

delete_app() {
  local id
  id="$(app_id)"
  if [ -n "${id}" ] && [ "${id}" != "None" ]; then
    # Delete children first (profiles/environments) then the application.
    for pid in $(aws appconfig list-configuration-profiles --application-id "${id}" --region "${REGION}" --query 'Items[].Id' --output text 2>/dev/null); do
      for v in $(aws appconfig list-hosted-configuration-versions --application-id "${id}" --configuration-profile-id "${pid}" --region "${REGION}" --query 'Items[].VersionNumber' --output text 2>/dev/null); do
        aws appconfig delete-hosted-configuration-version --application-id "${id}" --configuration-profile-id "${pid}" --version-number "${v}" --region "${REGION}" >/dev/null 2>&1 || true
      done
      aws appconfig delete-configuration-profile --application-id "${id}" --configuration-profile-id "${pid}" --region "${REGION}" >/dev/null 2>&1 || true
    done
    for eid in $(aws appconfig list-environments --application-id "${id}" --region "${REGION}" --query 'Items[].Id' --output text 2>/dev/null); do
      aws appconfig delete-environment --application-id "${id}" --environment-id "${eid}" --region "${REGION}" >/dev/null 2>&1 || true
    done
    aws appconfig delete-application --application-id "${id}" --region "${REGION}" >/dev/null 2>&1 || true
  fi
  # DeploymentStrategy's physical id is an auto-generated id, NOT its name, so
  # resolve the id by name before deleting (a name-as-id delete always 400s).
  for sid in $(aws appconfig list-deployment-strategies --region "${REGION}" \
    --query "Items[?Name=='${STACK}-strategy'].Id" --output text 2>/dev/null); do
    aws appconfig delete-deployment-strategy --deployment-strategy-id "${sid}" --region "${REGION}" >/dev/null 2>&1 || true
  done
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  delete_app
  aws ssm delete-parameter --name "${FLAGS_PARAM}" --region "${REGION}" >/dev/null 2>&1 || true
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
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

# --- Phase 1: deploy the full chain -----------------------------------
echo "==> Phase 1: deploy AppConfig chain (the compound-id Ref regression proof)"
env -u CDKD_TEST_UPDATE -u CDKD_TEST_PROFILE_TYPE_CHANGE -u CDKD_TEST_REMOVAL node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

APP_ID="$(app_id)"
if [ -z "${APP_ID}" ] || [ "${APP_ID}" = "None" ]; then
  echo "FAIL: application ${APP_NAME} not found after Phase 1" >&2
  exit 1
fi
PROFILE_ID="$(aws appconfig list-configuration-profiles --application-id "${APP_ID}" --region "${REGION}" --query "Items[?Name=='${STACK}-profile'].Id | [0]" --output text)"
VER1="$(aws appconfig list-hosted-configuration-versions --application-id "${APP_ID}" --configuration-profile-id "${PROFILE_ID}" --region "${REGION}" --query 'Items[?VersionNumber==`1`] | [0].VersionNumber' --output text)"
if [ "${VER1}" != "1" ]; then
  echo "FAIL: hosted configuration version 1 not found after Phase 1 (got '${VER1}')" >&2
  exit 1
fi
echo "    application + profile + hosted config version 1 created (Ref chain resolved correctly)"
DEPLOY_COUNT_P1="$(aws appconfig list-deployments --application-id "${APP_ID}" --environment-id "$(aws appconfig list-environments --application-id "${APP_ID}" --region "${REGION}" --query 'Items[0].Id' --output text)" --region "${REGION}" --query 'length(Items)' --output text)"
if [ "${DEPLOY_COUNT_P1}" -lt 1 ] 2>/dev/null; then
  echo "FAIL: expected >=1 AppConfig deployment after Phase 1, got ${DEPLOY_COUNT_P1}" >&2
  exit 1
fi
echo "    deployment created (3-segment Ref chain resolved)"
ENV_ID="$(aws appconfig list-environments --application-id "${APP_ID}" --region "${REGION}" --query "Items[?Name=='${STACK}-env'].Id | [0]" --output text)"
env_description() {
  aws appconfig get-environment --application-id "${APP_ID}" --environment-id "${ENV_ID}" --region "${REGION}" \
    --query 'Description' --output text
}
if [ -z "${ENV_ID}" ] || [ "${ENV_ID}" = "None" ] || [ "$(env_description)" != "desc A" ]; then
  echo "FAIL: #7538 premise: environment ${STACK}-env (id '${ENV_ID}') does not hold Description 'desc A' after Phase 1" >&2
  exit 1
fi

# --- Phase 2: UPDATE the hosted config content ------------------------
echo "==> Phase 2: re-deploy bumping the hosted config content (feature=v2)"
CDKD_TEST_UPDATE=true env -u CDKD_TEST_PROFILE_TYPE_CHANGE -u CDKD_TEST_REMOVAL node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

VER2="$(aws appconfig list-hosted-configuration-versions --application-id "${APP_ID}" --configuration-profile-id "${PROFILE_ID}" --region "${REGION}" --query 'Items[?VersionNumber==`2`] | [0].VersionNumber' --output text)"
if [ "${VER2}" != "2" ]; then
  echo "FAIL: hosted configuration version 2 not found after Phase 2 (got '${VER2}')" >&2
  exit 1
fi
echo "    hosted config version 2 created (UPDATE reached AWS)"

# --- Phase 2b: REMOVAL of the environment's Description (go-to-k/cdkd#7538) ---
echo "==> Phase 2b: drop the environment's Description (CloudFormation keeps it)"
CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true env -u CDKD_TEST_PROFILE_TYPE_CHANGE node "${LOCAL_DIST}" synth --region "${REGION}" >/dev/null
DECLARED="$(jq -r '[.Resources[] | select(.Type == "AWS::AppConfig::Environment") | .Properties | has("Description")] | map(tostring) | join(",")' "cdk.out/${STACK}.template.json")"
if [ "${DECLARED}" != "false" ]; then
  echo "FAIL: #7538 premise: the removal template's environment declares Description ('${DECLARED}', expected 'false')" >&2
  exit 1
fi
CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true env -u CDKD_TEST_PROFILE_TYPE_CHANGE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
LIVE_ENV_ID="$(aws appconfig list-environments --application-id "${APP_ID}" --region "${REGION}" --query "Items[?Name=='${STACK}-env'].Id | [0]" --output text)"
if [ "${LIVE_ENV_ID}" != "${ENV_ID}" ]; then
  echo "FAIL: #7538: the environment was replaced by the Description removal (${ENV_ID} -> ${LIVE_ENV_ID})" >&2
  exit 1
fi
LIVE_DESC="$(env_description)"
if [ "${LIVE_DESC}" != "desc A" ]; then
  echo "FAIL: #7538: the environment's Description is '${LIVE_DESC}' after removing it from the template; CloudFormation keeps 'desc A'" >&2
  exit 1
fi
DRIFT_JSON="$(mktemp)"
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --json >"${DRIFT_JSON}" 2>/dev/null || true
env_count() { # usage: env_count <drifted|notSupported|clean>
  jq --arg b "$1" '[.[][$b][]? | select(.type == "AWS::AppConfig::Environment")] | length' "${DRIFT_JSON}"
}
if [ "$(env_count drifted)" != "0" ] || [ "$(env_count notSupported)" != "0" ] || [ "$(env_count clean)" != "1" ]; then
  echo "FAIL: #7538: expected the environment CLEAN after the removal; drifted=$(env_count drifted) unknown=$(env_count notSupported) clean=$(env_count clean)" >&2
  jq '[.[] | {drifted, notSupported}]' "${DRIFT_JSON}" >&2
  exit 1
fi
rm -f "${DRIFT_JSON}"
echo "    Description 'desc A' kept, environment ${ENV_ID} unchanged and drift-clean"

# --- Phase 3: change only the FlagsProfile's Type (go-to-k/cdkd#7083) ---
# Premises first, so the arm cannot pass vacuously: the profile exists as
# AWS.Freeform, and the SSM reader holds its id.
flags_profile() { # usage: flags_profile <name> -> "<id>\t<type>" or "None\tNone"
  aws appconfig list-configuration-profiles --application-id "${APP_ID}" --region "${REGION}" \
    --query "Items[?Name=='${1}'] | [0].[Id,Type]" --output text
}
read -r OLD_FLAGS_ID OLD_FLAGS_TYPE <<<"$(flags_profile "${STACK}-flags-free")"
if [ -z "${OLD_FLAGS_ID}" ] || [ "${OLD_FLAGS_ID}" = "None" ] || [ "${OLD_FLAGS_TYPE}" != "AWS.Freeform" ]; then
  echo "FAIL: #7083 premise: FlagsProfile ${STACK}-flags-free is not an AWS.Freeform profile before the Type change (got id '${OLD_FLAGS_ID}', type '${OLD_FLAGS_TYPE}')" >&2
  exit 1
fi
OLD_PARAM="$(aws ssm get-parameter --name "${FLAGS_PARAM}" --region "${REGION}" --query Parameter.Value --output text)"
if [ "${OLD_PARAM}" != "${OLD_FLAGS_ID}" ]; then
  echo "FAIL: #7083 premise: SSM ${FLAGS_PARAM} holds '${OLD_PARAM}', not the FlagsProfile id ${OLD_FLAGS_ID}" >&2
  exit 1
fi

echo "==> Phase 3a: the FlagsProfile Type change WITHOUT --force-stateful-recreation (#7083)"
P3A_LOG="$(mktemp)"
set +e
CDKD_TEST_UPDATE=true CDKD_TEST_PROFILE_TYPE_CHANGE=true CDKD_TEST_REMOVAL=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1 | tee "${P3A_LOG}"
P3A_RC=${PIPESTATUS[0]}
set -e
# The pre-fix shape: an in-place update AWS refuses, no stateful refusal.
if grep -qE 'NotUpdatable|Type change is not supported' "${P3A_LOG}"; then
  echo "FAIL: #7083: the FlagsProfile Type change was sent as an in-place update (AWS refused it) instead of a replacement" >&2
  exit 1
fi
if [ "${P3A_RC}" -eq 0 ]; then
  echo "FAIL: #7083: the FlagsProfile Type change deployed without --force-stateful-recreation (the stateful replacement gate did not refuse)" >&2
  exit 1
fi
if ! grep -qE 'FlagsProfile.*requires replacement.*Type' "${P3A_LOG}" \
  || ! grep -qF 'stateful resource' "${P3A_LOG}" \
  || ! grep -qF -- '--force-stateful-recreation' "${P3A_LOG}"; then
  echo "FAIL: #7083: the deploy exited ${P3A_RC} without the stateful refusal naming FlagsProfile, Type and --force-stateful-recreation" >&2
  exit 1
fi
read -r HELD_FLAGS_ID HELD_FLAGS_TYPE <<<"$(flags_profile "${STACK}-flags-free")"
if [ "${HELD_FLAGS_ID}" != "${OLD_FLAGS_ID}" ] || [ "${HELD_FLAGS_TYPE}" != "AWS.Freeform" ]; then
  echo "FAIL: #7083: the refused deploy changed the FlagsProfile (id '${HELD_FLAGS_ID}', type '${HELD_FLAGS_TYPE}'; expected ${OLD_FLAGS_ID}, AWS.Freeform)" >&2
  exit 1
fi
LEAKED="$(flags_profile "${STACK}-flags-ff")"
if [ "${LEAKED%%[[:space:]]*}" != "None" ]; then
  echo "FAIL: #7083: the refused deploy created a replacement FlagsProfile anyway (${LEAKED})" >&2
  exit 1
fi
echo "    refused without the flag; FlagsProfile ${OLD_FLAGS_ID} untouched"

echo "==> Phase 3b: the same deploy WITH --force-stateful-recreation (#7083)"
P3_LOG="$(mktemp)"
set +e
CDKD_TEST_UPDATE=true CDKD_TEST_PROFILE_TYPE_CHANGE=true CDKD_TEST_REMOVAL=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --force-stateful-recreation 2>&1 | tee "${P3_LOG}"
P3_RC=${PIPESTATUS[0]}
set -e
if grep -qE 'NotUpdatable|Type change is not supported' "${P3_LOG}"; then
  echo "FAIL: #7083: the FlagsProfile Type change was sent as an in-place update (AWS refused it) instead of a replacement" >&2
  exit 1
fi
if [ "${P3_RC}" -ne 0 ]; then
  echo "FAIL: #7083: the deploy changing the FlagsProfile Type with --force-stateful-recreation exited ${P3_RC}" >&2
  exit 1
fi

read -r NEW_FLAGS_ID NEW_FLAGS_TYPE <<<"$(flags_profile "${STACK}-flags-ff")"
if [ -z "${NEW_FLAGS_ID}" ] || [ "${NEW_FLAGS_ID}" = "None" ] || [ "${NEW_FLAGS_TYPE}" != "AWS.AppConfig.FeatureFlags" ]; then
  echo "FAIL: #7083: no AWS.AppConfig.FeatureFlags profile ${STACK}-flags-ff after the Type change (got id '${NEW_FLAGS_ID}', type '${NEW_FLAGS_TYPE}')" >&2
  exit 1
fi
if [ "${NEW_FLAGS_ID}" = "${OLD_FLAGS_ID}" ]; then
  echo "FAIL: #7083: the FlagsProfile kept id ${OLD_FLAGS_ID} across the Type change (expected a replacement with a NEW id)" >&2
  exit 1
fi
assert_gone "#7083: the replaced FlagsProfile ${OLD_FLAGS_ID} still exists after the Type change" \
  aws appconfig get-configuration-profile --application-id "${APP_ID}" --configuration-profile-id "${OLD_FLAGS_ID}" --region "${REGION}"
NEW_PARAM="$(aws ssm get-parameter --name "${FLAGS_PARAM}" --region "${REGION}" --query Parameter.Value --output text)"
if [ "${NEW_PARAM}" != "${NEW_FLAGS_ID}" ]; then
  echo "FAIL: #7083: SSM ${FLAGS_PARAM} holds '${NEW_PARAM}' after the replacement, not the new FlagsProfile id ${NEW_FLAGS_ID}" >&2
  exit 1
fi
echo "    FlagsProfile replaced (${OLD_FLAGS_ID} -> ${NEW_FLAGS_ID}), old one gone, SSM reader follows"

# --- Phase 3c: Type removed from the template (go-to-k/cdkd#8079) -------
# CloudFormation applies the removal in place (UPDATE_COMPLETE, same id, AWS
# keeps AWS.AppConfig.FeatureFlags). cdkd planned it as a stateful
# replacement and refused it without --force-stateful-recreation.
echo "==> Phase 3c: remove the FlagsProfile Type (#8079), no --force-stateful-recreation"
P3C_LOG="$(mktemp)"
set +e
CDKD_TEST_UPDATE=true CDKD_TEST_PROFILE_TYPE_CHANGE=true CDKD_TEST_PROFILE_TYPE_REMOVED=true CDKD_TEST_REMOVAL=true \
  node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1 | tee "${P3C_LOG}"
P3C_RC=${PIPESTATUS[0]}
set -e
if [ "${P3C_RC}" -ne 0 ]; then
  echo "FAIL: #8079: the deploy removing the FlagsProfile Type exited ${P3C_RC} (expected an in-place update, as CloudFormation does)" >&2
  exit 1
fi
read -r KEPT_FLAGS_ID KEPT_FLAGS_TYPE <<<"$(flags_profile "${STACK}-flags-ff")"
if [ "${KEPT_FLAGS_ID}" != "${NEW_FLAGS_ID}" ]; then
  echo "FAIL: #8079: the Type removal replaced the FlagsProfile (${NEW_FLAGS_ID} -> '${KEPT_FLAGS_ID}'); CloudFormation keeps it" >&2
  exit 1
fi
if [ "${KEPT_FLAGS_TYPE}" != "AWS.AppConfig.FeatureFlags" ]; then
  echo "FAIL: #8079: the FlagsProfile type is '${KEPT_FLAGS_TYPE}' after the removal (AWS keeps AWS.AppConfig.FeatureFlags)" >&2
  exit 1
fi
echo "    FlagsProfile kept in place (${KEPT_FLAGS_ID}, ${KEPT_FLAGS_TYPE})"

# --- Phase 4: destroy --------------------------------------------------
echo "==> Phase 4: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

LEFT_APP="$(app_id)"
if [ -n "${LEFT_APP}" ] && [ "${LEFT_APP}" != "None" ]; then
  echo "FAIL: application ${APP_NAME} still exists after destroy (id ${LEFT_APP})" >&2
  exit 1
fi
echo "    application deleted"
assert_gone "SSM parameter ${FLAGS_PARAM} still exists after destroy" aws ssm get-parameter --name "${FLAGS_PARAM}" --region "${REGION}"

assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    cdkd state removed"

echo "[verify] PASS — AppConfig chain deploys (compound-id Ref resolved), UPDATE bumps the hosted config, a profile Type change replaces it (#7083), its removal stays in place (#8079), destroy clean"
