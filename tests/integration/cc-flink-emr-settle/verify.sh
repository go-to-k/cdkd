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

export AWS_PAGER="" AWS_CLI_AUTO_PROMPT=off
cd "$(dirname "$0")"

STACK="CdkdCcFlinkEmrSettleExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="$(cd ../../../dist && pwd)/cli.js"
if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET env var is required" >&2
  exit 1
fi
[ -f "${LOCAL_DIST}" ] || { echo "FAIL: build cdkd first: vp run build" >&2; exit 1; }

cleanup() {
  echo "==> Cleanup (errors tolerated)"
  set +eu
  node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1
  aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -d node_modules ] || npm install
fail() { echo "FAIL: $1" >&2; [ -z "${2:-}" ] || printf "%s\n" "$2" >&2; exit 1; }
cdkd() { node "${LOCAL_DIST}" "$@" --state-bucket "${STATE_BUCKET:-}" 2>&1; }
state_json() { aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}"; }
id_of() { state_json | jq -r --arg t "$1" '[.resources[] | select(.resourceType == $t) | .physicalId][]'; }

# Flink wants a zip holding a JAR; the application is never started.
mkdir -p code
python3 - <<'PY'
import zipfile
with zipfile.ZipFile('code/app.jar', 'w') as jar:
    jar.writestr(zipfile.ZipInfo('META-INF/MANIFEST.MF'), 'Manifest-Version: 1.0\nMain-Class: Main\n')
PY
deploy() { CDKD_TEST_PHASE="$1" node "${LOCAL_DIST}" deploy "${STACK}" --yes --state-bucket "${STATE_BUCKET:-}" 2>&1; }
unsettled() { state_json | jq -r '[.resources[] | (.unsettledProperties // [])[]] | join(",")'; }
drift_clean() { # usage: drift_clean "<when>"
  local out
  out="$(cdkd drift "${STACK}")" || fail "$1: drift is not clean" "${out}"
}
no_changes() { # usage: no_changes <phase> "<when>" -- an unchanged deploy sends nothing
  local out
  out="$(deploy "$1")" || fail "$2: the unchanged deploy failed" "${out}"
  grep -qE 'No changes' <<<"${out}" || fail "$2: the unchanged deploy still has changes" "${out}"
}

echo "==> Phase 1: deploy"
OUT="$(deploy base)" || fail "deploy" "${OUT}"
APP="$(id_of AWS::KinesisAnalyticsV2::Application)"
EMR="$(id_of AWS::EMRServerless::Application)"
DISK="$(aws emr-serverless get-application --application-id "${EMR}" --region "${REGION}" --query 'application.initialCapacity.Driver.workerConfiguration.disk' --output text)"
[ "${DISK}" = "20 GB" ] || fail "premise: EMR no longer fills Disk in, got '${DISK}'"
drift_clean "after the deploy"

echo "==> Phase 2: a failed deploy rolls InitialCapacity back, and it settles (#9303)"
if OUT="$(deploy broken)"; then fail "premise: the broken deploy succeeded" "${OUT}"; fi
grep -q 'Emr restored successfully' <<<"${OUT}" || fail "the rollback did not restore the EMR application" "${OUT}"
grep -q 'does not yet show the requested InitialCapacity' <<<"${OUT}" && fail "the rollback left InitialCapacity unsettled (#9303)" "${OUT}"
LEFT="$(unsettled)" || fail "could not read the state"
[ -z "${LEFT}" ] || fail "state still marks ${LEFT} unsettled (#9303)"
drift_clean "after the rollback (#9303)"
no_changes base "after the rollback (#9303)"

echo "==> Phase 3: drift --revert of a Flink application with DEFAULT blocks (#9304)"
VERSION="$(aws kinesisanalyticsv2 describe-application --application-name "${APP}" --region "${REGION}" --query 'ApplicationDetail.ApplicationVersionId' --output text)"
aws kinesisanalyticsv2 update-application --application-name "${APP}" --region "${REGION}" --current-application-version-id "${VERSION}" \
  --application-configuration-update 'ApplicationSnapshotConfigurationUpdate={SnapshotsEnabledUpdate=true}' >/dev/null
flink() { aws kinesisanalyticsv2 describe-application --application-name "${APP}" --region "${REGION}" --query "ApplicationDetail.ApplicationConfigurationDescription.$1" --output text; }
[ "$(flink ApplicationSnapshotConfigurationDescription.SnapshotsEnabled)" = True ] || fail "premise: the hand change did not land"
OUT="$(cdkd drift "${STACK}")" && fail "drift missed the hand change" "${OUT}"
OUT="$(cdkd drift "${STACK}" --revert --yes)" || fail "the revert failed (#9304)" "${OUT}"
[ "$(flink ApplicationSnapshotConfigurationDescription.SnapshotsEnabled)" = False ] || fail "the revert did not reach AWS (#9304)" "${OUT}"
[ "$(flink FlinkApplicationConfigurationDescription.CheckpointConfigurationDescription.ConfigurationType)" = DEFAULT ] || fail "the revert changed the checkpoint block"
[ "$(flink FlinkApplicationConfigurationDescription.ParallelismConfigurationDescription.Parallelism)" = 2 ] || fail "the revert lost the CUSTOM parallelism"
drift_clean "after the revert (#9304)"

echo "==> Phase 4: a changed description is reported once and settles (#9302)"
OUT="$(deploy described)" || fail "the description deploy failed" "${OUT}"
grep -q 'AWS cannot change ApplicationDescription' <<<"${OUT}" || fail "the deploy did not say AWS keeps the description (#9302)" "${OUT}"
LEFT="$(unsettled)" || fail "could not read the state"
[ -z "${LEFT}" ] || fail "state still marks ${LEFT} unsettled (#9302)"
no_changes described "after the description change (#9302)"
OUT="$(cdkd drift "${STACK}")" || fail "drift after the description change must compare with the value AWS kept (#9302)" "${OUT}"

echo "==> Phase 5: destroy"
OUT="$(cdkd destroy "${STACK}" --force)" || fail "destroy" "${OUT}"
assert_gone "the Flink application still exists after destroy" aws kinesisanalyticsv2 describe-application --application-name "${APP}" --region "${REGION}"
EMR_STATE="$(aws emr-serverless list-applications --region "${REGION}" --query "applications[?id=='${EMR}' && state!='TERMINATED'].id" --output text)"
[ -z "${EMR_STATE}" ] || fail "the EMR application still exists after destroy"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

echo "[verify] PASS — Flink and EMR Serverless updates settle, and the Flink revert applies"
