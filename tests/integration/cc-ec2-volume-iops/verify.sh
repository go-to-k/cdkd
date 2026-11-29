#!/usr/bin/env bash
# verify.sh — cdkd integ for go-to-k/cdkd#7237.
#
# An `AWS::EC2::Volume` is Cloud Control-routed, and Cloud Control applies
# cdkd's update patch on top of its read model. That model holds the `Iops`
# AWS computed (gp2 baseline 100, gp3 3000) and a gp3 volume's default
# `Throughput` (125), which the template never declared; `ModifyVolume`
# refuses either beside gp2 ("The parameter iops is not supported for gp2
# volumes"), so every update of a CDK-default (gp2) volume failed, a resize
# included, and so did a type change. CloudFormation applies the same updates.
#
# Phases:
#   1. Deploy v1. Premise: every volume record is Cloud Control provisioned,
#      and the read models hold the undeclared Iops / Throughput.
#   2. `cdkd drift` exits 0.
#   3. Out of band: Gp2's AutoEnableIO on, Gp2Oob's type gp2 -> gp3.
#   4. `cdkd drift` exits 1 naming both.
#   5. `cdkd drift --revert -y` exits 0: Gp2's AutoEnableIO is off again and
#      Gp2Oob is gp2 again (the revert's desired bag carries the read-back
#      Iops 100, which ModifyVolume refuses beside gp2).
#   6. `cdkd drift` exits 0.
#   7. Deploy v2 (one change per volume, see the stack) exits 0, and each
#      volume holds what the template asks plus what AWS computes: an omitted
#      gp3 Iops keeps 3000, a declared io1 Iops is applied.
#   8. `cdkd drift` exits 0.
#   9. Destroy + gone-probes.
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

STACK="CdkdCcEc2VolumeIopsExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
DRIFT_LOG=""
export AWS_CLI_AUTO_PROMPT=off AWS_PAGER=

# We are in the fixture dir, three levels below repo root.
LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup: destroying any leftover stack + state"
  set +eu
  rm -f "${DRIFT_LOG:-}"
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

run_drift() { # usage: run_drift [extra drift flags...] -> sets DRIFT_RC; output in DRIFT_LOG
  rm -f "${DRIFT_LOG:-}"
  DRIFT_LOG="$(mktemp)"
  set +e
  node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" "$@" \
    >"${DRIFT_LOG}" 2>&1
  DRIFT_RC=$?
  set -e
  sed 's/^/    | /' "${DRIFT_LOG}"
}
expect_drift_rc() { # usage: expect_drift_rc <want> <phase label>
  if [ "${DRIFT_RC}" != "$1" ]; then
    echo "FAIL: $2: cdkd drift exited ${DRIFT_RC}, want $1" >&2
    exit 1
  fi
}
NAMES="Gp2 Gp2Aio Gp2Oob Gp3 Io1 Gp2ToGp3 Gp3ToGp2"
# Per-volume values live in LID_<name> / VOL_<name> (bash 3.2 has no maps).
lid() { local v="LID_$1"; printf '%s' "${!v}"; }
vol() { local v="VOL_$1"; printf '%s' "${!v}"; }
# The live volume as "<type> <size> <iops> <throughput> <autoEnableIO>".
volume() { # usage: volume <name>
  local v
  v="$(aws ec2 describe-volumes --region "${REGION}" --volume-ids "$(vol "$1")" \
    --query 'Volumes[0].[VolumeType,Size,Iops,Throughput]' --output text)" || return 1
  printf '%s %s\n' "$(tr '\t' ' ' <<<"${v}")" "$(aws ec2 describe-volume-attribute --region "${REGION}" \
    --volume-id "$(vol "$1")" --attribute autoEnableIO --query AutoEnableIO.Value --output text)"
}
expect_volume() { # usage: expect_volume <name> "<type> <size> <iops> <throughput> <autoEnableIO>" <phase label>
  local got
  got="$(volume "$1")" || return 1
  if [ "${got}" != "$2" ]; then
    echo "FAIL: $3: live ${1} ($(vol "$1")) is '${got}', want '$2'" >&2
    exit 1
  fi
  echo "    ok: $3: ${1} ${got}"
}
# Wait until the volume's last modification left `modifying` (a volume in it
# refuses the next ModifyVolume); a volume never modified has no record.
settle() { # usage: settle <name>
  local state="" out i
  for i in $(seq 1 60); do
    if ! out="$(aws ec2 describe-volumes-modifications --region "${REGION}" --volume-ids "$(vol "$1")" \
      --query 'VolumesModifications[0].ModificationState' --output text 2>&1)"; then
      grep -qF 'InvalidVolumeModification.NotFound' <<<"${out}" && return 0
      echo "FAIL: describe-volumes-modifications for ${1}: ${out}" >&2
      exit 1
    fi
    state="${out}"
    [ "${state}" != "modifying" ] && return 0
    sleep 5
  done
  echo "FAIL: ${1} ($(vol "$1")) still modifying after 300 s" >&2
  exit 1
}

echo "==> Phase 1: deploy v1"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
for n in ${NAMES}; do
  printf -v "LID_${n}" '%s' "$(jq -r --arg p "${STACK}/${n}/Resource" \
    '[.resources | to_entries[] | select(.value.constructPath == $p) | .key] | if length == 1 then .[0] else empty end' \
    <<<"${STATE_JSON}")"
  if [ -z "$(lid "$n")" ]; then
    echo "FAIL: Phase 1: the state lacks the ${n} record" >&2
    exit 1
  fi
  if [ "$(jq -r --arg id "$(lid "$n")" '.resources[$id].provisionedBy // empty' <<<"${STATE_JSON}")" != "cc-api" ]; then
    echo "FAIL: premise: ${n} is not Cloud Control provisioned" >&2
    exit 1
  fi
  printf -v "VOL_${n}" '%s' "$(jq -r --arg id "$(lid "$n")" '.resources[$id].physicalId' <<<"${STATE_JSON}")"
done
# Premise: the read models hold the values the template never declared.
read_model() { # usage: read_model <name> <jq filter>
  aws cloudcontrol get-resource --region "${REGION}" --type-name AWS::EC2::Volume \
    --identifier "$(vol "$1")" --query ResourceDescription.Properties --output text | jq -c "$2"
}
GOT="$(read_model Gp2 '[.VolumeType,.Iops]')"
if [ "${GOT}" != '["gp2",100]' ]; then
  echo "FAIL: premise: Gp2's read model [VolumeType,Iops] is ${GOT}, want [\"gp2\",100]" >&2
  exit 1
fi
GOT="$(read_model Gp3ToGp2 '[.VolumeType,.Iops,.Throughput]')"
if [ "${GOT}" != '["gp3",3000,125]' ]; then
  echo "FAIL: premise: Gp3ToGp2's read model [VolumeType,Iops,Throughput] is ${GOT}, want [\"gp3\",3000,125]" >&2
  exit 1
fi
expect_volume Gp2 "gp2 1 100 None False" "Phase 1"
expect_volume Gp3 "gp3 8 3000 125 False" "Phase 1"
expect_volume Io1 "io1 4 100 None False" "Phase 1"

echo "==> Phase 2: cdkd drift on the fresh stack reports no drift"
run_drift
expect_drift_rc 0 "Phase 2"

echo "==> Phase 3: Gp2's AutoEnableIO on and Gp2Oob's type gp3, out of band"
aws ec2 modify-volume-attribute --region "${REGION}" --volume-id "$(vol Gp2)" --auto-enable-io Value=true
aws ec2 modify-volume --region "${REGION}" --volume-id "$(vol Gp2Oob)" --volume-type gp3 >/dev/null
settle Gp2Oob
expect_volume Gp2 "gp2 1 100 None True" "Phase 3"
expect_volume Gp2Oob "gp3 1 3000 125 False" "Phase 3"

echo "==> Phase 4: cdkd drift reports both"
run_drift
expect_drift_rc 1 "Phase 4"
for n in Gp2 Gp2Oob; do
  if ! grep -qF "$(lid "$n") (AWS::EC2::Volume)" "${DRIFT_LOG}"; then
    echo "FAIL: Phase 4: no drift block for ${n} ($(lid "$n")) — the report wording drifted" >&2
    exit 1
  fi
done

echo "==> Phase 5: cdkd drift --revert -y reverts both"
run_drift --revert -y
expect_drift_rc 0 "Phase 5"
settle Gp2Oob
expect_volume Gp2 "gp2 1 100 None False" "Phase 5"
expect_volume Gp2Oob "gp2 1 100 None False" "Phase 5"

echo "==> Phase 6: cdkd drift is clean again"
run_drift
expect_drift_rc 0 "Phase 6"

echo "==> Phase 7: deploy v2 (one change per volume)"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
for n in Gp2 Gp3 Io1 Gp2ToGp3 Gp3ToGp2; do settle "$n"; done
expect_volume Gp2 "gp2 2 100 None False" "Phase 7"
expect_volume Gp2Aio "gp2 1 100 None True" "Phase 7"
# An omitted gp3 Iops / Throughput keeps AWS's values.
expect_volume Gp3 "gp3 9 3000 125 False" "Phase 7"
expect_volume Io1 "io1 4 200 None False" "Phase 7"
expect_volume Gp2ToGp3 "gp3 1 3000 125 False" "Phase 7"
expect_volume Gp3ToGp2 "gp2 1 100 None False" "Phase 7"

echo "==> Phase 8: cdkd drift after the update is clean"
run_drift
expect_drift_rc 0 "Phase 8"

echo "==> Phase 9: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
for n in ${NAMES}; do
  assert_gone "volume ${n} ($(vol "$n")) leaked" aws ec2 describe-volumes --region "${REGION}" --volume-ids "$(vol "$n")"
done
assert_gone "state ${STATE_KEY} leaked" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

trap - EXIT INT TERM
rm -f "${DRIFT_LOG:-}"
echo "PASS: cc-ec2-volume-iops"
