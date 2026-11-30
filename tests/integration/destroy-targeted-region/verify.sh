#!/usr/bin/env bash
# verify.sh — cdkd destroy acts only in the region it targets (go-to-k/cdkd#7430).
#
# Before the fix, a stack name with state in exactly one region was destroyed
# THERE, whatever the app's env.region or a named --region said. The same app
# deployed per region then lost its live stack in one region to a destroy aimed
# at a region it was never deployed to; CloudFormation finds no stack there and
# does nothing.
#
# Stacks: CdkdDtrPinned (env.region from CDKD_DTR_REGION, default us-east-1)
#         and CdkdDtrAgnostic (env-agnostic). Each holds one SSM parameter.
#
# Phase 1: deploy both to us-east-1; premise: both parameters and both
#          us-east-1 state records exist.
# Phase 2: destroy CdkdDtrPinned from the app pinned to us-west-2: exit 0, the
#          skip warning names us-west-2 and the app's env.region, and the
#          us-east-1 parameter and state record are untouched.
# Phase 3: destroy CdkdDtrAgnostic --region us-west-2: same, naming the
#          region you named.
# Phase 4: destroy both from us-east-1: parameters and state records gone.
# Pre-fix red lines: "phase 2: the us-east-1 parameter of CdkdDtrPinned was
# deleted" and the phase 3 twin.
#
# Required env: STATE_BUCKET.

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

LOCAL_DIST="${PWD}/../../../dist/cli.js"
PINNED="CdkdDtrPinned"
AGNOSTIC="CdkdDtrAgnostic"
EAST="us-east-1"
WEST="us-west-2"
PARAM_PREFIX="/cdkd/destroy-targeted-region"

cleanup() {
  echo "==> Cleanup"
  set +eu
  local s
  for s in "${PINNED}" "${AGNOSTIC}"; do
    [ -x "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" state destroy "${s}" --state-bucket "${STATE_BUCKET:-}" --region "${EAST}" --yes >/dev/null 2>&1
  done
  for n in pinned agnostic; do
    aws ssm delete-parameter --name "${PARAM_PREFIX}/${n}" --region "${EAST}" >/dev/null 2>&1 || true
    aws ssm delete-parameter --name "${PARAM_PREFIX}/${n}" --region "${WEST}" >/dev/null 2>&1 || true
  done
  if [ -n "${STATE_BUCKET:-}" ]; then
    for s in "${PINNED}" "${AGNOSTIC}"; do
      for r in "${EAST}" "${WEST}"; do
        aws s3 rm "s3://${STATE_BUCKET}/cdkd/${s}/${r}/state.json" >/dev/null 2>&1 || true
        aws s3 rm "s3://${STATE_BUCKET}/cdkd/${s}/${r}/lock.json" >/dev/null 2>&1 || true
        aws s3 rm "s3://${STATE_BUCKET}/cdkd/${s}/${r}/rollback-journal.json" >/dev/null 2>&1 || true
      done
    done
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

param_value() { # usage: param_value <name>
  aws ssm get-parameter --name "${PARAM_PREFIX}/$1" --region "${EAST}" --query Parameter.Value --output text
}
state_exists() { # usage: state_exists <stack> -- rc 0 present, 1 absent (gone_probe exits on any other failure)
  ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "cdkd/$1/${EAST}/state.json"
}
# A skipped destroy: exit 0, the warning naming the targeted region and why it
# was targeted, and the us-east-1 deployment untouched.
assert_skipped() { # usage: assert_skipped <phase> <stack> <param> <basis> <log>
  local phase="$1" stack="$2" param="$3" basis="$4" log="$5" value
  # A read failure is its own verdict, never "the parameter was deleted".
  value="$(param_value "${param}" 2>&1)" || {
    if grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${value}"; then
      value=""
    else
      echo "FAIL: ${phase}: reading ${stack}'s parameter failed: ${value}" >&2
      exit 1
    fi
  }
  if [ "${value}" != "deployed-by-${stack}" ]; then
    echo "FAIL: ${phase}: the us-east-1 parameter of ${stack} was deleted" >&2
    exit 1
  fi
  state_exists "${stack}" || { echo "FAIL: ${phase}: the us-east-1 state record of ${stack} was deleted" >&2; exit 1; }
  # Sentinel: the warning's second sentence, independent of the parsed head.
  local sentinel='another deployment this run does not target'
  local head="No state found for stack ${stack} in ${WEST} (${basis}), skipping"
  if ! grep -qF "${head}" <<<"${log}"; then
    if grep -qF "${sentinel}" <<<"${log}"; then
      echo "FAIL: ${phase}: the skip warning's wording drifted (sentinel present, head missing)" >&2
    else
      echo "FAIL: ${phase}: no skip warning for ${stack} in ${WEST}" >&2
    fi
    echo "${log}" >&2
    exit 1
  fi
  grep -qF "Its name has state in ${EAST}, ${sentinel}" <<<"${log}" \
    || { echo "FAIL: ${phase}: the warning does not name ${EAST}" >&2; echo "${log}" >&2; exit 1; }
}

echo "==> Phase 1: deploy both stacks to ${EAST}"
CDKD_DTR_REGION="${EAST}" node "${LOCAL_DIST}" deploy "${PINNED}" --state-bucket "${STATE_BUCKET}"
node "${LOCAL_DIST}" deploy "${AGNOSTIC}" --state-bucket "${STATE_BUCKET}" --region "${EAST}"
for pair in "${PINNED}:pinned" "${AGNOSTIC}:agnostic"; do
  s="${pair%%:*}"
  v="$(param_value "${pair##*:}")" || { echo "FAIL: phase 1: reading ${s}'s parameter failed" >&2; exit 1; }
  [ "${v}" = "deployed-by-${s}" ] || { echo "FAIL: phase 1: ${s}'s parameter is not deployed" >&2; exit 1; }
  state_exists "${s}" || { echo "FAIL: phase 1: no ${EAST} state record for ${s}" >&2; exit 1; }
done

echo "==> Phase 2: destroy ${PINNED} from the app pinned to ${WEST}"
LOG="$(CDKD_DTR_REGION="${WEST}" node "${LOCAL_DIST}" destroy "${PINNED}" -e --state-bucket "${STATE_BUCKET}" --force 2>&1)" \
  || { echo "FAIL: phase 2: destroy exited non-zero" >&2; echo "${LOG}" >&2; exit 1; }
assert_skipped "phase 2" "${PINNED}" pinned "the app's env.region" "${LOG}"

echo "==> Phase 3: destroy ${AGNOSTIC} with --region ${WEST}"
LOG="$(CDKD_DTR_REGION="${EAST}" node "${LOCAL_DIST}" destroy "${AGNOSTIC}" -e --state-bucket "${STATE_BUCKET}" --region "${WEST}" --force 2>&1)" \
  || { echo "FAIL: phase 3: destroy exited non-zero" >&2; echo "${LOG}" >&2; exit 1; }
assert_skipped "phase 3" "${AGNOSTIC}" agnostic "the region you named" "${LOG}"

echo "==> Phase 4: destroy both from ${EAST}"
CDKD_DTR_REGION="${EAST}" node "${LOCAL_DIST}" destroy "${PINNED}" -e --state-bucket "${STATE_BUCKET}" --force
CDKD_DTR_REGION="${EAST}" node "${LOCAL_DIST}" destroy "${AGNOSTIC}" -e --state-bucket "${STATE_BUCKET}" --region "${EAST}" --force
for pair in "${PINNED}:pinned" "${AGNOSTIC}:agnostic"; do
  s="${pair%%:*}"
  assert_gone "phase 4: ${s}'s parameter survived its destroy" \
    aws ssm get-parameter --name "${PARAM_PREFIX}/${pair##*:}" --region "${EAST}"
  if state_exists "${s}"; then
    echo "FAIL: phase 4: ${s}'s ${EAST} state record survived its destroy" >&2
    exit 1
  fi
done

trap - EXIT INT TERM
echo "PASS: destroy-targeted-region"
