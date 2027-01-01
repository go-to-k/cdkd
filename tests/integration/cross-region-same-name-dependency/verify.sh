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

REGION_A="${AWS_REGION:-us-east-1}"
REGION_B="${SECOND_REGION:-us-west-2}"
if [ "${REGION_A}" = "${REGION_B}" ]; then
  if [ "${REGION_A}" = "us-east-1" ]; then REGION_B="us-west-2"; else REGION_B="us-east-1"; fi
fi
export AWS_REGION="${REGION_A}"
export CDKD_IT_9975_REGION_A="${REGION_A}"
export CDKD_IT_9975_REGION_B="${REGION_B}"

PAIR="CdkdSameName9975Pair"
TWIN="CdkdSameName9975Twin"
READER="CdkdSameName9975Reader"
SECONDARY_PARAM="/cdkd-9975/secondary"
TWIN_PARAM="/cdkd-9975/twin"
READER_PARAM="/cdkd-9975/reader"
EXPORTS_PATH="/cdk/exports/${PAIR}"
LOG_PREFIX="/aws/lambda/${PAIR}-"

LOCAL_DIST="${PWD}/../../../dist/cli.js"
OUT_LOG="${TMPDIR:-/tmp}/cdkd-9975-verify.$$.log"
CLEANED_UP=0

cleanup() {
  if [ "${CLEANED_UP:-0}" = "1" ]; then
    return 0
  fi
  CLEANED_UP=1
  echo "==> Cleanup: dropping leftover state + AWS resources in ${REGION_A} and ${REGION_B}"
  set +eu
  rm -f "${OUT_LOG}"
  for s in "${READER} ${REGION_A}" "${TWIN} ${REGION_A}" "${TWIN} ${REGION_B}" \
    "${PAIR} ${REGION_B}" "${PAIR} ${REGION_A}"; do
    local name="${s% *}" r="${s#* }"
    if [ -f "${LOCAL_DIST}" ]; then
      node "${LOCAL_DIST}" state destroy "${name}" --state-bucket "${STATE_BUCKET:-}" \
        --stack-region "${r}" --region "${r}" --yes >/dev/null 2>&1
    fi
  done
  for r in "${REGION_A}" "${REGION_B}"; do
    # Literal names, or a path and a prefix that only the Pair stacks use.
    aws ssm delete-parameters --region "${r}" \
      --names "${SECONDARY_PARAM}" "${TWIN_PARAM}" "${READER_PARAM}" >/dev/null 2>&1
    case "${EXPORTS_PATH}" in
      /cdk/exports/CdkdSameName9975Pair)
        aws ssm get-parameters-by-path --path "${EXPORTS_PATH}" --recursive --region "${r}" \
          --query 'Parameters[].Name' --output text 2>/dev/null | tr '\t' '\n' | while read -r p; do
            [ -n "${p}" ] && aws ssm delete-parameter --name "${p}" --region "${r}" >/dev/null 2>&1
          done
        ;;
      *) echo "WARN: teardown sweep refused: export path '${EXPORTS_PATH}' is out of scope" >&2 ;;
    esac
    case "${LOG_PREFIX}" in
      /aws/lambda/CdkdSameName9975Pair-)
        aws logs describe-log-groups --log-group-name-prefix "${LOG_PREFIX}" --region "${r}" \
          --query 'logGroups[].logGroupName' --output text 2>/dev/null | tr '\t' '\n' | while read -r lg; do
            [ -n "${lg}" ] && aws logs delete-log-group --log-group-name "${lg}" --region "${r}" >/dev/null 2>&1
          done
        ;;
      *) echo "WARN: teardown sweep refused: log-group prefix '${LOG_PREFIX}' is out of scope" >&2 ;;
    esac
  done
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

echo "[verify] region-a=${REGION_A} region-b=${REGION_B}"

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  npm install
fi

echo "==> Pre-run cleanup"
cleanup
CLEANED_UP=0

cdkd() { # usage: cdkd <args...>; the output is in OUT_LOG
  CDKD_NO_LIVE=1 node "${LOCAL_DIST}" "$@" --state-bucket "${STATE_BUCKET}" 2>&1 | tee "${OUT_LOG}"
}
assert_param() { # usage: assert_param <region> <name> <grep pattern>
  local got=""
  for _ in 1 2 3 4 5 6; do
    if got="$(aws ssm get-parameter --region "$1" --name "$2" --query Parameter.Value --output text 2>&1)" &&
      grep -qE "$3" <<<"${got}"; then
      return 0
    fi
    sleep 5
  done
  echo "FAIL: $2 in $1 is '${got}', expected a match of '$3'" >&2
  exit 1
}
assert_state() { # usage: assert_state <stack> <region>
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "cdkd/$1/$2/state.json" >/dev/null || {
    echo "FAIL: no state record of $1 in $2" >&2
    exit 1
  }
}
assert_no_state() { # usage: assert_no_state <stack> <region>
  assert_gone "a state record of $1 in $2 exists" \
    aws s3api head-object --bucket "${STATE_BUCKET}" --key "cdkd/$1/$2/state.json"
}

echo "==> Phase 1: deploy Secondary and Reader; each brings the stack it depends on"
cdkd deploy Secondary Reader --yes
assert_param "${REGION_B}" "${SECONDARY_PARAM}" "^arn:[a-z-]+:sns:${REGION_A}:"
assert_param "${REGION_B}" "${TWIN_PARAM}" '^twin-b$'
assert_param "${REGION_A}" "${READER_PARAM}" '^reader$'
exports_in() { # usage: exports_in <region>
  aws ssm get-parameters-by-path --path "${EXPORTS_PATH}" --recursive --region "$1" --query 'Parameters[].Name' --output text
}
[ -n "$(exports_in "${REGION_B}")" ] || { echo "FAIL: no cross-region export parameter under ${EXPORTS_PATH} in ${REGION_B}" >&2; exit 1; }
assert_state "${PAIR}" "${REGION_A}"
assert_state "${TWIN}" "${REGION_B}"
assert_no_state "${TWIN}" "${REGION_A}"
echo "    Primary and TwinB deployed, TwinA (Reader's own Region) left alone"

echo "==> Phase 2: destroy TwinA; Reader does not depend on it"
cdkd deploy TwinA --yes
assert_param "${REGION_A}" "${TWIN_PARAM}" '^twin-a$'
cdkd destroy TwinA --force
if grep -qF 'Also destroying' "${OUT_LOG}"; then
  echo "FAIL: destroying TwinA took another stack with it" >&2
  exit 1
fi
assert_no_state "${TWIN}" "${REGION_A}"
assert_param "${REGION_A}" "${READER_PARAM}" '^reader$'
assert_state "${READER}" "${REGION_A}"
assert_state "${TWIN}" "${REGION_B}"
echo "    Reader and TwinB are untouched"

echo "==> Phase 3: destroy TwinB; Reader depends on it and goes first"
cdkd destroy TwinB --force
FIRST="$(grep -F 'Preparing to destroy stack:' "${OUT_LOG}" | head -1)"
grep -qF "${READER}" <<<"${FIRST}" || { echo "FAIL: Reader was not destroyed first: ${FIRST}" >&2; exit 1; }
if ! grep -F 'Also destroying 1 stack(s)' "${OUT_LOG}" | grep -qF "${READER}"; then
  echo "FAIL: destroying TwinB did not name Reader as a dependent stack" >&2
  exit 1
fi
assert_no_state "${READER}" "${REGION_A}"
assert_no_state "${TWIN}" "${REGION_B}"

echo "==> Phase 4: destroy Primary; Secondary shares its name, depends on it and goes first"
cdkd destroy Primary --force
if ! grep -F 'Also destroying 1 stack(s)' "${OUT_LOG}" | grep -qF 'Secondary'; then
  echo "FAIL: destroying Primary did not name Secondary as a dependent stack" >&2
  exit 1
fi
ORDER="$(grep -F 'Preparing to destroy stack:' "${OUT_LOG}" | grep -oE 'Primary|Secondary' | tr '\n' ' ')"
if [ "${ORDER}" != "Secondary Primary " ]; then
  echo "FAIL: the stacks were destroyed in the order '${ORDER}', expected 'Secondary Primary '" >&2
  exit 1
fi
assert_no_state "${PAIR}" "${REGION_A}"
assert_no_state "${PAIR}" "${REGION_B}"

for r in "${REGION_A}" "${REGION_B}"; do
  for name in "${SECONDARY_PARAM}" "${TWIN_PARAM}" "${READER_PARAM}"; do
    assert_gone "parameter ${name} still exists in ${r} after destroy" \
      aws ssm get-parameter --region "${r}" --name "${name}"
  done
done

for r in "${REGION_A}" "${REGION_B}"; do
  EXPORTS="$(exports_in "${r}")"
  [ -z "${EXPORTS}" ] || { echo "FAIL: export parameters remain in ${r}: ${EXPORTS}" >&2; exit 1; }
done

# The last destroy's Lambda log groups can appear after their function is gone.
cleanup
trap - EXIT INT TERM
rm -f "${OUT_LOG}"
echo "[verify] PASS — cross-region-same-name-dependency: a dependency on a stack whose stackName another Region shares was deployed, kept and destroyed as the stack it names"
