#!/usr/bin/env bash
set -euo pipefail
# The `aws` first-arg guard stops a forgotten assert_gone description passing as "gone" via
# "command not found".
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
STACK="CdkdDriftRevertStorageLensExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
RUN_ID="$(date +%s)-$$"
export CDKD_INTEG_RUN_ID="${RUN_ID}"
# Must match LENS_ID_PREFIX in lib/drift-revert-storage-lens-stack.ts, plus the run id.
LENS_ID="cdkd-integ-sl-${RUN_ID}"
CLEANED_UP=0
ACCOUNT=""
CONFIG_FILE=""
cleanup() {
  [ "${CLEANED_UP}" = 1 ] && return 0
  CLEANED_UP=1
  (
    set +eu
    if [ -f "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
      node "${LOCAL_DIST}" state destroy "${STACK}" \
        --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes
    fi
    [ -n "${CONFIG_FILE}" ] && rm -f "${CONFIG_FILE}"
    # Also delete a configuration that a failed create left out of state.
    if [ -n "${ACCOUNT}" ]; then
      aws s3control delete-storage-lens-configuration --account-id "${ACCOUNT}" \
        --config-id "${LENS_ID}" --region "${REGION}" 2>/dev/null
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
ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
state_json() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" --only-show-errors
}
lens_config() {
  aws s3control get-storage-lens-configuration --account-id "${ACCOUNT}" --config-id "${LENS_ID}" \
    --region "${REGION}" --output json | jq -c '.StorageLensConfiguration'
}
drift_line() {
  local report rc=0
  report=$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json) || rc=$?
  jq -r --arg stack "${STACK}" --arg lens "${LENS}" --arg rc "${rc}" '
    [.[] | select(.stack == $stack)] as $r |
    if ($r | length) != 1 then error("no single report for the stack") else
    ([$r[0].drifted[].logicalId] | sort | join(",")) + "|" +
    (if ([$r[0].clean[] | select(.logicalId == $lens)] | length) == 1 then "1" else "0" end) + "|" + $rc end
  ' <<<"${report}" || { echo "FAIL: unreadable drift report: ${report}" >&2; exit 1; }
}
expect_clean() { # label: no drift, the lens compared and clean, exit 0
  local got
  got=$(drift_line)
  [ "${got}" = "|1|0" ] || { echo "FAIL: $1: drift reported '${got}', expected '|1|0' (drifted|lens clean|rc)" >&2; exit 1; }
  echo "    OK: $1"
}
expect_lens_drift() { # label: the lens alone drifted
  local got
  got=$(drift_line)
  [ "${got%%|*}" = "${LENS}" ] || { echo "FAIL: $1: drift reported '${got}', expected the lens ${LENS} drifted" >&2; exit 1; }
  echo "    OK: $1"
}

cleanup
CLEANED_UP=0

echo "==> Deploy the bucket and the Storage Lens configuration ${LENS_ID}"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
LENS=$(state_json | jq -r --arg p "${STACK}/Lens" '.resources | to_entries[] | select(.value.constructPath == $p) | .key')
[ -n "${LENS}" ] || { echo "FAIL: no Lens record in state" >&2; exit 1; }
[ "$(state_json | jq -r --arg id "${LENS}" '.resources[$id].provisionedBy')" = "cc-api" ] ||
  { echo "FAIL: Lens is not Cloud Control-routed; this fixture measures the Cloud Control revert" >&2; exit 1; }
REGIONS=$(state_json | jq -c --arg id "${LENS}" '.resources[$id].observedProperties.StorageLensConfiguration.Include.Regions')
[ "${REGIONS}" = "[]" ] ||
  { echo "FAIL: the recorded read model's Include.Regions is '${REGIONS}', not []; the #8190 arm exercises nothing" >&2; exit 1; }
[ "$(lens_config | jq -r '.IsEnabled')" = true ] || { echo "FAIL: deployed configuration is not enabled" >&2; exit 1; }
expect_clean "drift clean after deploy"

echo "==> Disable the configuration out of band: drift reports it, drift --revert re-enables it (#8190)"
CONFIG_FILE=$(mktemp)
# S3 Control refuses an empty Include.Regions; never send one.
lens_config | jq '.IsEnabled = false | del(.StorageLensArn) | if .Include.Regions == [] then del(.Include.Regions) else . end' >"${CONFIG_FILE}"
aws s3control put-storage-lens-configuration --account-id "${ACCOUNT}" --config-id "${LENS_ID}" \
  --region "${REGION}" --storage-lens-configuration "file://${CONFIG_FILE}"
rm -f "${CONFIG_FILE}"
[ "$(lens_config | jq -r '.IsEnabled')" = false ] || { echo "FAIL: the out-of-band disable did not land" >&2; exit 1; }
expect_lens_drift "drift reports the disabled configuration"
if ! node "${LOCAL_DIST}" drift "${STACK}" --revert --yes --state-bucket "${STATE_BUCKET}" --region "${REGION}"; then
  echo "FAIL: drift --revert failed (#8190: the read model's undeclared Include.Regions: [] sent back)" >&2
  exit 1
fi
[ "$(lens_config | jq -r '.IsEnabled')" = true ] || { echo "FAIL: drift --revert left '$(lens_config)'" >&2; exit 1; }
echo "    OK: drift --revert re-enabled the configuration"
expect_clean "drift clean after --revert"

echo "==> Destroy and verify the configuration, the bucket and the state are gone"
BUCKET=$(state_json | jq -r '.resources | to_entries[] | select(.value.resourceType == "AWS::S3::Bucket") | .value.physicalId')
[ -n "${BUCKET}" ] || { echo "FAIL: no Bucket record in state" >&2; exit 1; }
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --force
assert_gone "Storage Lens configuration ${LENS_ID} still exists" \
  aws s3control get-storage-lens-configuration --account-id "${ACCOUNT}" --config-id "${LENS_ID}" --region "${REGION}"
assert_gone "bucket ${BUCKET} still exists" aws s3api head-bucket --bucket "${BUCKET}"
assert_gone "state still exists" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
CLEANED_UP=1
trap - EXIT INT TERM
echo "[verify] PASS: a Storage Lens configuration disabled out of band was reported and reverted without the read model's empty Include.Regions, clean destroy (#8190)"
