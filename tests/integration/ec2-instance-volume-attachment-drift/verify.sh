#!/usr/bin/env bash
# verify.sh — cdkd integ for go-to-k/cdkd#6384.
#
# An AWS::EC2::VolumeAttachment attaches its volume after the instance
# settles, and DescribeInstances lists it under the instance's
# BlockDeviceMappings. Before the fix `cdkd drift` reported on a fresh stack
#   ~ Plain... (AWS::EC2::Instance)  BlockDeviceMappings: [/dev/xvda] -> [/dev/xvda, /dev/sdf]
# and `cdkd drift --revert -y` printed "reverted" while changing nothing.
#
# Phases:
#   1. Deploy two instances (`Plain` declares no BlockDeviceMappings,
#      `Declared` declares its root device), each with a VolumeAttachment on
#      /dev/sdf; assert both volumes are attached. A third, `Suppressed`,
#      declares only a NoDevice /dev/sdb (#8438).
#   2. `cdkd drift` exits 0 and compares every resource.
#   3. Flip DeleteOnTermination on the Declared root device OUT OF BAND.
#   4. `cdkd drift` exits 1, reports the Declared instance's
#      BlockDeviceMappings with /dev/xvda and never /dev/sdf, and nothing on
#      the Plain instance (a declared list is still compared).
#   5. `cdkd drift --revert -y` restores DeleteOnTermination=true and leaves
#      /dev/sdf attached; `cdkd drift` exits 0 again.
#   5a. `Reordered` lists /dev/sdb (DeleteOnTermination false) before the
#      root (true), each declaring only a size, a type and the flag; its
#      baseline takes that template list. Flip both out of band: `cdkd drift
#      --revert -y` clears /dev/sdb back to false, pairing the read by device
#      and comparing it as drift does (go-to-k/cdkd#8452), and sets the root
#      back to true: the volume the drift read found is still there and the
#      instance reports the recorded image (go-to-k/cdkd#8463). Again with the
#      record's ImageId removed: the root's true is withheld with a warning.
#   5b. Drop the Declared and Suppressed records' read-back baselines: their
#      templates suppress /dev/sdb (NoDevice, never listed by
#      DescribeInstances); drift never compares that device, and Suppressed,
#      which declares nothing else, reports no BlockDeviceMappings drift
#      (go-to-k/cdkd#8438). Declared and SizeOnly (`ebs(8)` root, `ebs(1)`
#      /dev/sdc) report none either: the volumes' undeclared members are
#      completed with the launch's values (go-to-k/cdkd#8444).
#   5c. Flip SizeOnly's undeclared /dev/sdc DeleteOnTermination out of band:
#      drift still reports the mapping (the read's `false` is not the launch
#      value, and nothing inferred reaches the baseline a revert sends);
#      restore it (#8444).
#   6. Destroy; assert instances, volumes and the state file are gone.
#
#   7. In us-east-1, check two Cloud Control omissions on fresh EC2 resources.
#   7a. `Armed`, a Cloud Control instance declaring its root true and /dev/sdb
#      false: flip both out of band; `cdkd drift --revert -y` sets them back
#      on the volumes the drift read found; with the record's ImageId removed,
#      the root's flag is left out of the list (Cloud Control writes every
#      listed flag), so the root stays false while /dev/sdb is cleared, and
#      the revert exits 2 (go-to-k/cdkd#8477).
#   7c. `Tagged` (Cloud Control) attaches the stack's `Extra` volume through
#      `Volumes`, then the list is removed: the deploy succeeds, /dev/sdf is
#      detached and the root stays (go-to-k/cdkd#8705). Then an instance
#      type the x86 image cannot run: AWS refuses it after the handler stopped
#      Tagged, and cdkd starts it again (go-to-k/cdkd#8707).
#
# Required env vars:
#   STATE_BUCKET — cdkd state bucket (e.g. cdkd-state-{accountId})
#   AWS_REGION   — defaults to us-east-1

set -euo pipefail

export AWS_PAGER=""
export AWS_CLI_AUTO_PROMPT=off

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

STACK="CdkdEc2InstanceVolumeAttachmentDrift"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
REVERT_DIR=""
# "<instance> <device> <volume>" for each volume a phase may leave with
# DeleteOnTermination false (#8444, #8452): `cleanup` arms it, only while
# that volume is still the one at the device, and deletes it if it outlives
# its instance anyway.
ARM_ON_EXIT=()

volume_at() { # usage: volume_at <instance> <device>
  aws ec2 describe-instances --region "${REGION}" --instance-ids "$1" \
    --query "Reservations[0].Instances[0].BlockDeviceMappings[?DeviceName=='$2'].Ebs.VolumeId | [0]" --output text
}
register_arm() { # usage: register_arm <instance> <device>
  local vol
  vol="$(volume_at "$1" "$2")"
  case "${vol}" in vol-*) ARM_ON_EXIT+=("$1 $2 ${vol}") ;; *) echo "FAIL: no volume at $1 $2" >&2; exit 1 ;; esac
}
arm_if_same() { # usage: arm_if_same <instance> <device> <volume> — arms only that volume
  [ "$(volume_at "$1" "$2" 2>/dev/null)" = "$3" ] || return 1
  aws ec2 modify-instance-attribute --region "${REGION}" --instance-id "$1" \
    --block-device-mappings "[{\"DeviceName\":\"$2\",\"Ebs\":{\"DeleteOnTermination\":true}}]" >/dev/null
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  local vol entry
  for entry in "${ARM_ON_EXIT[@]}"; do
    # shellcheck disable=SC2086 # three words by construction
    arm_if_same ${entry} 2>/dev/null
  done
  rm -f "${REVERT_DIR:-/nonexistent}"/revert-ids-* "${REVERT_DIR:-/nonexistent}"/revert.log "${REVERT_DIR:-/nonexistent}"/deploy-7c.log 2>/dev/null
  rmdir "${REVERT_DIR:-/nonexistent}" 2>/dev/null
  if [ -x "${LOCAL_DIST}" ] || [ -f "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --force >/dev/null 2>&1
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  # A flip the arming above could not undo leaves its volume behind the
  # terminated instance: delete it once it detaches. A volume still attached
  # to an instance the destroy left running is left alone.
  local owner state probe
  for entry in "${ARM_ON_EXIT[@]}"; do
    read -r owner _ vol <<<"${entry}"
    state="$(aws ec2 describe-instances --region "${REGION}" --instance-ids "${owner}" \
      --query 'Reservations[0].Instances[0].State.Name' --output text 2>/dev/null)"
    case "${state}" in
      shutting-down | terminated) ;;
      *)
        echo "LEFTOVER?: ${vol} stays attached to ${owner} (${state:-unreadable}); check it by hand" >&2
        continue
        ;;
    esac
    if ! aws ec2 wait instance-terminated --region "${REGION}" --instance-ids "${owner}" >/dev/null 2>&1; then
      echo "LEFTOVER?: ${owner} did not terminate; ${vol} not deleted" >&2
      continue
    fi
    # Gone with its instance (armed) is the usual end: nothing to delete. Any
    # other failed read is reported, never taken as gone.
    if ! probe="$(aws ec2 describe-volumes --region "${REGION}" --volume-ids "${vol}" 2>&1)"; then
      grep -q 'InvalidVolume.NotFound' <<<"${probe}" || echo "LEFTOVER?: could not read ${vol}: ${probe}" >&2
      continue
    fi
    aws ec2 wait volume-available --region "${REGION}" --volume-ids "${vol}" >/dev/null 2>&1 &&
      aws ec2 delete-volume --region "${REGION}" --volume-id "${vol}" >/dev/null 2>&1 ||
      echo "LEFTOVER: could not delete ${vol} after ${owner} terminated" >&2
  done
  if [ -n "${STATE_BUCKET:-}" ]; then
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
# Created AFTER the pre-run cleanup above, which removes it (go-to-k/cdkd#6639).
REVERT_DIR="$(mktemp -d)"

# --- Phase 1: deploy ---------------------------------------------------------
echo "==> Phase 1: deploy the instances; Plain and Declared each with a sibling VolumeAttachment"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")"
output_of() { # usage: output_of <OutputKey>
  local v
  v="$(node -e 'const s=JSON.parse(process.argv[1]); const v=(s.outputs||{})[process.argv[2]]; if (typeof v !== "string" || v === "") process.exit(1); process.stdout.write(v);' "${STATE_JSON}" "$1")" || {
    echo "FAIL: state output $1 missing" >&2
    exit 1
  }
  printf '%s' "${v}"
}
PLAIN_ID="$(output_of PlainInstanceId)"
DECLARED_ID="$(output_of DeclaredInstanceId)"
PLAIN_VOL="$(output_of PlainVolumeId)"
DECLARED_VOL="$(output_of DeclaredVolumeId)"
REORDERED_ID="$(output_of ReorderedInstanceId)"
# The volume Reordered launched at /dev/sdb: Phase 5a registers this one only.
SDB_VOL="$(volume_at "${REORDERED_ID}" /dev/sdb)"
case "${SDB_VOL}" in vol-*) ;; *) echo "FAIL: no volume at Reordered's /dev/sdb" >&2; exit 1 ;; esac

for pair in "${PLAIN_ID}:${PLAIN_VOL}" "${DECLARED_ID}:${DECLARED_VOL}"; do
  iid="${pair%%:*}"
  vol="${pair##*:}"
  attached="$(aws ec2 describe-volumes --region "${REGION}" --volume-ids "${vol}" \
    --query 'Volumes[0].Attachments[0].[InstanceId,Device,State]' --output text)"
  if [ "${attached}" != "${iid}	/dev/sdf	attached" ]; then
    echo "FAIL: ${vol} is not attached to ${iid} on /dev/sdf: ${attached}" >&2
    exit 1
  fi
done
echo "    both volumes attached on /dev/sdf"

# cdkd colours its report; compare against the plain text.
strip_ansi() { sed $'s/\x1b\\[[0-9;]*m//g'; }

# Rewrite the state file through a jq filter. Nothing is uploaded unless the
# read and the filter both succeeded with a non-empty result.
rewrite_state() { # usage: rewrite_state <jq args...>
  local before after
  before="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" --only-show-errors)" \
    || { echo "FAIL: could not read ${STATE_KEY}" >&2; exit 1; }
  after="$(jq "$@" <<<"${before}")" && [ -n "${after}" ] \
    || { echo "FAIL: could not rewrite ${STATE_KEY}" >&2; exit 1; }
  printf '%s\n' "${after}" | aws s3 cp - "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}" --only-show-errors
}

drift_clean() { # usage: drift_clean <phase label>
  local out rc=0
  out="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1)" || rc=$?
  out="$(printf '%s\n' "${out}" | strip_ansi)"
  if [ "${rc}" -ne 0 ]; then
    printf '%s\n' "${out}" >&2
    echo "FAIL: #6384 ($1): cdkd drift exited ${rc} on a stack with no out-of-band change" >&2
    exit 1
  fi
  # The fully-compared clean row only: a `⚠ ... no drift detected, but ...`
  # row means something went uncompared and the check is vacuous.
  if ! grep -qE "✓ ${STACK} \(${REGION}\): no drift detected \([0-9]+ resources checked, 0 unsupported\)" <<<"${out}"; then
    printf '%s\n' "${out}" >&2
    echo "FAIL: ($1) cdkd drift printed no fully-compared clean row (wording changed, or a resource went unsupported?)" >&2
    exit 1
  fi
}

# --- Phase 2: drift on the untouched stack -----------------------------------
echo "==> Phase 2: cdkd drift reports no drift on the untouched stack (#6384)"
drift_clean "Phase 2"
echo "    no drift: the attached /dev/sdf is not read as either instance's BlockDeviceMappings"

# --- Phase 3: out-of-band change on the DECLARED device ----------------------
echo "==> Phase 3: flip DeleteOnTermination on the Declared root device out of band"
register_arm "${DECLARED_ID}" /dev/xvda
aws ec2 modify-instance-attribute --region "${REGION}" --instance-id "${DECLARED_ID}" \
  --block-device-mappings '[{"DeviceName":"/dev/xvda","Ebs":{"DeleteOnTermination":false}}]'
root_dot() {
  aws ec2 describe-instances --region "${REGION}" --instance-ids "${DECLARED_ID}" \
    --query "Reservations[0].Instances[0].BlockDeviceMappings[?DeviceName=='/dev/xvda'].Ebs.DeleteOnTermination | [0]" \
    --output text
}
if [ "$(root_dot)" != "False" ]; then
  echo "FAIL: the out-of-band DeleteOnTermination flip did not land: $(root_dot)" >&2
  exit 1
fi

# --- Phase 4: drift reports the declared device only -------------------------
echo "==> Phase 4: cdkd drift reports the Declared root device, never /dev/sdf"
DRIFT_RC=0
DRIFT_OUT="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1)" || DRIFT_RC=$?
DRIFT_OUT="$(printf '%s\n' "${DRIFT_OUT}" | strip_ansi)"
if [ "${DRIFT_RC}" -ne 1 ]; then
  printf '%s\n' "${DRIFT_OUT}" >&2
  echo "FAIL: cdkd drift exited ${DRIFT_RC}, expected 1 after the out-of-band change" >&2
  exit 1
fi
if ! grep -qE "drift detected on 1 resource$" <<<"${DRIFT_OUT}"; then
  printf '%s\n' "${DRIFT_OUT}" >&2
  echo "FAIL: expected drift on exactly 1 resource (the Declared instance)" >&2
  exit 1
fi
if ! grep -qE '~ Declared[A-Z0-9]+ \(AWS::EC2::Instance\)' <<<"${DRIFT_OUT}"; then
  printf '%s\n' "${DRIFT_OUT}" >&2
  echo "FAIL: the Declared instance was not reported as drifted" >&2
  exit 1
fi
if ! grep -q 'BlockDeviceMappings' <<<"${DRIFT_OUT}" || ! grep -q '/dev/xvda' <<<"${DRIFT_OUT}"; then
  printf '%s\n' "${DRIFT_OUT}" >&2
  echo "FAIL: the drift did not name BlockDeviceMappings /dev/xvda" >&2
  exit 1
fi
if grep -q '/dev/sdf' <<<"${DRIFT_OUT}"; then
  printf '%s\n' "${DRIFT_OUT}" >&2
  echo "FAIL: #6384: drift reported the sibling-attached /dev/sdf" >&2
  exit 1
fi
echo "    drift names the declared root device only"

# --- Phase 5: revert ---------------------------------------------------------
echo "==> Phase 5: cdkd drift --revert restores the root device, keeps /dev/sdf"
# The Declared instance (an L2: Declared<hash>) is the drifted resource; its
# sibling-attached volume must come through the revert untouched too.
DECLARED_LID="$(jq -r --arg id "${DECLARED_ID}" '[.resources | to_entries[] | select(.value.resourceType == "AWS::EC2::Instance" and .value.physicalId == $id) | .key] | if length == 1 then .[0] else "" end' <<<"${STATE_JSON}")"
if [ -z "${DECLARED_LID}" ]; then
  echo "FAIL: no single AWS::EC2::Instance state record for ${DECLARED_ID}" >&2
  exit 1
fi
revert_identity_snapshot "${REVERT_DIR}/revert-ids-before" "${STACK}" "${DECLARED_LID}" DeclaredVolume || exit 1
REVERT_RC=0
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --revert --yes 2>&1 | tee "${REVERT_DIR}/revert.log" || REVERT_RC=$?
revert_identity_verify "${REVERT_DIR}/revert-ids-before" "${REVERT_DIR}/revert-ids-after" 2 "${REVERT_DIR}/revert.log" || exit 1
[ "${REVERT_RC}" -eq 0 ] || { echo "FAIL: Phase 5: drift --revert exited ${REVERT_RC}, expected 0" >&2; exit 1; }
if [ "$(root_dot)" != "True" ]; then
  echo "FAIL: drift --revert did not restore DeleteOnTermination=true: $(root_dot)" >&2
  exit 1
fi
attached="$(aws ec2 describe-volumes --region "${REGION}" --volume-ids "${DECLARED_VOL}" \
  --query 'Volumes[0].Attachments[0].State' --output text)"
if [ "${attached}" != "attached" ]; then
  echo "FAIL: drift --revert detached ${DECLARED_VOL}: ${attached}" >&2
  exit 1
fi
drift_clean "Phase 5"
echo "    reverted; drift clean again"

# --- Phase 5a: DeleteOnTermination revert, devices out of order (#8452) -----
echo "==> Phase 5a: drift --revert clears Reordered's /dev/sdb DeleteOnTermination and sets the root's back on a proven volume"
REORDERED_LID="$(jq -r --arg id "${REORDERED_ID}" '[.resources | to_entries[] | select(.value.resourceType == "AWS::EC2::Instance" and .value.physicalId == $id) | .key] | if length == 1 then .[0] else "" end' <<<"${STATE_JSON}")"
[ -n "${REORDERED_LID}" ] || { echo "FAIL: no single AWS::EC2::Instance state record for ${REORDERED_ID}" >&2; exit 1; }
# A deploy declaring /dev/sdb's DeleteOnTermination false (it launched
# true): a flag-only change, applied in place. From here `cleanup` arms the
# volume, only while it is still at /dev/sdb, and deletes it if it outlives
# the instance.
[ "$(volume_at "${REORDERED_ID}" /dev/sdb)" = "${SDB_VOL}" ] \
  || { echo "FAIL: Reordered's /dev/sdb is no longer ${SDB_VOL}" >&2; exit 1; }
ARM_ON_EXIT+=("${REORDERED_ID} /dev/sdb ${SDB_VOL}")
CDKD_TEST_REORDERED_SDB_DOT=false node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")"
[ "$(output_of ReorderedInstanceId)" = "${REORDERED_ID}" ] \
  || { echo "FAIL: premise (#8452): the DeleteOnTermination-only deploy replaced Reordered" >&2; exit 1; }
reordered_dot() { # usage: reordered_dot <device>
  aws ec2 describe-instances --region "${REGION}" --instance-ids "${REORDERED_ID}" \
    --query "Reservations[0].Instances[0].BlockDeviceMappings[?DeviceName=='$1'].Ebs.DeleteOnTermination | [0]" \
    --output text
}
register_arm "${REORDERED_ID}" /dev/xvda
REORDERED_ROOT_VOL="$(volume_at "${REORDERED_ID}" /dev/xvda)"
# The baseline's mappings become the template's (sparse, /dev/sdb first);
# every other property keeps its read-back baseline, so this record's
# BlockDeviceMappings is the only drift the revert below acts on.
rewrite_state --arg r "${REORDERED_LID}" '.resources[$r].observedProperties.BlockDeviceMappings = .resources[$r].properties.BlockDeviceMappings'
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" --only-show-errors |
  jq -e --arg r "${REORDERED_LID}" '.resources[$r].observedProperties.BlockDeviceMappings
    | map(.DeviceName) == ["/dev/sdb", "/dev/xvda"]
      and map(.Ebs | keys) == [["DeleteOnTermination", "VolumeSize", "VolumeType"], ["DeleteOnTermination", "VolumeSize", "VolumeType"]]
      and map(.Ebs.DeleteOnTermination) == [false, true]' >/dev/null \
  || { echo "FAIL: premise (#8452): Reordered's baseline does not hold the template's sparse /dev/sdb-first list" >&2; exit 1; }
READ_ORDER="$(aws ec2 describe-instances --region "${REGION}" --instance-ids "${REORDERED_ID}" \
  --query 'Reservations[0].Instances[0].BlockDeviceMappings[].DeviceName' --output text)"
if [ "${READ_ORDER}" != "/dev/xvda	/dev/sdb" ]; then
  echo "NOTE: #8452: DescribeInstances lists Reordered's devices as '${READ_ORDER}', not root first: this run proves the declared-members comparison, not the device pairing"
fi
drift_clean "Phase 5a premise"
[ "$(reordered_dot /dev/sdb)" = "False" ] && [ "$(reordered_dot /dev/xvda)" = "True" ] \
  || { echo "FAIL: premise (#8452): Reordered does not hold /dev/sdb false and the root true after the deploy" >&2; exit 1; }
# Flip /dev/sdb to true and the root to false out of band, then revert.
# `$1` names the arm; with "proven" the record names the launched image, so
# the root (the volume the drift read found, still there at the write) is set
# back to true (go-to-k/cdkd#8463); with "unproven" the record names no image
# and the root's true is withheld.
reordered_revert() { # usage: reordered_revert proven|unproven
  aws ec2 modify-instance-attribute --region "${REGION}" --instance-id "${REORDERED_ID}" \
    --block-device-mappings '[{"DeviceName":"/dev/sdb","Ebs":{"DeleteOnTermination":true}}]'
  aws ec2 modify-instance-attribute --region "${REGION}" --instance-id "${REORDERED_ID}" \
    --block-device-mappings '[{"DeviceName":"/dev/xvda","Ebs":{"DeleteOnTermination":false}}]'
  [ "$(reordered_dot /dev/sdb)" = "True" ] && [ "$(reordered_dot /dev/xvda)" = "False" ] \
    || { echo "FAIL: the out-of-band Reordered flips did not land ($1)" >&2; exit 1; }
  local drift_rc=0 drift_out
  drift_out="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1)" || drift_rc=$?
  drift_out="$(printf '%s\n' "${drift_out}" | strip_ansi)"
  if [ "${drift_rc}" -ne 1 ] || ! grep -qE "drift detected on 1 resource$" <<<"${drift_out}" \
    || ! grep -qE "~ ${REORDERED_LID} \(AWS::EC2::Instance\)" <<<"${drift_out}"; then
    printf '%s\n' "${drift_out}" >&2
    echo "FAIL: Phase 5a ($1): drift (rc ${drift_rc}) does not report exactly the Reordered instance" >&2
    exit 1
  fi
  revert_identity_snapshot "${REVERT_DIR}/revert-ids-5a-$1-before" "${STACK}" "${REORDERED_LID}" || exit 1
  REVERT_RC=0
  node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --revert --yes 2>&1 | tee "${REVERT_DIR}/revert.log" || REVERT_RC=$?
  revert_identity_verify "${REVERT_DIR}/revert-ids-5a-$1-before" "${REVERT_DIR}/revert-ids-5a-$1-after" 1 "${REVERT_DIR}/revert.log" || exit 1
  if [ "$(reordered_dot /dev/sdb)" != "False" ]; then
    echo "FAIL: #8452: drift --revert did not clear Reordered's /dev/sdb DeleteOnTermination back to false (rc ${REVERT_RC}, $1): $(reordered_dot /dev/sdb)" >&2
    exit 1
  fi
}

# Proven: the root the drift read found is armed again; nothing is withheld.
reordered_revert proven
if [ "$(reordered_dot /dev/xvda)" != "True" ]; then
  echo "FAIL: #8463: drift --revert did not set Reordered's root DeleteOnTermination back to true on the volume the drift read found (rc ${REVERT_RC}): $(reordered_dot /dev/xvda)" >&2
  exit 1
fi
[ "$(volume_at "${REORDERED_ID}" /dev/xvda)" = "${REORDERED_ROOT_VOL}" ] \
  || { echo "FAIL: #8463: Reordered's root is no longer the volume registered before the revert" >&2; exit 1; }
if [ "${REVERT_RC}" -ne 0 ] || strip_ansi <"${REVERT_DIR}/revert.log" | grep -qF "was not set to true on"; then
  echo "FAIL: #8463: drift --revert exited ${REVERT_RC} or withheld a DeleteOnTermination it could prove (expected 0, nothing withheld)" >&2
  exit 1
fi
drift_clean "Phase 5a proven"

# Unproven: the record names no image the instance was launched from (a
# template declaring only a LaunchTemplate, with no deploy-time read), so the
# root's true is withheld while /dev/sdb's false still goes out.
IMAGE_SAVED="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" --only-show-errors |
  jq -c --arg r "${REORDERED_LID}" '{p: .resources[$r].properties.ImageId, o: .resources[$r].observedProperties.ImageId}')"
jq -e '(.p | type) == "string" and (.o | type) == "string"' <<<"${IMAGE_SAVED}" >/dev/null \
  || { echo "FAIL: premise (#8463): Reordered's record holds no template and read ImageId to remove: ${IMAGE_SAVED}" >&2; exit 1; }
rewrite_state --arg r "${REORDERED_LID}" 'del(.resources[$r].properties.ImageId, .resources[$r].observedProperties.ImageId)'
reordered_revert unproven
if [ "$(reordered_dot /dev/xvda)" != "False" ]; then
  echo "FAIL: #8463: drift --revert set the root's DeleteOnTermination true with no recorded image to prove the volume" >&2
  exit 1
fi
if ! strip_ansi <"${REVERT_DIR}/revert.log" | grep -qF "was not set to true on /dev/xvda: the record names no image the instance was launched from"; then
  echo "FAIL: #8463: drift --revert withheld the root's DeleteOnTermination without its warning" >&2
  exit 1
fi
# The withheld root keeps the resource differing: a partial revert (exit 2),
# its verification naming the mappings as withheld by cdkd, not as an update
# AWS failed to apply.
if [ "${REVERT_RC}" -ne 2 ] || ! strip_ansi <"${REVERT_DIR}/revert.log" \
  | grep -qE "${REORDERED_LID} \(AWS::EC2::Instance\): not reverted — cdkd withheld it: .*not set to true on /dev/xvda.*still differs from cdkd state at .*BlockDeviceMappings"; then
  echo "FAIL: #8463: drift --revert exited ${REVERT_RC}, expected 2 with Reordered's BlockDeviceMappings reported as withheld by cdkd" >&2
  exit 1
fi
if strip_ansi <"${REVERT_DIR}/revert.log" | grep -qF "${REORDERED_LID} (AWS::EC2::Instance): not applied by AWS"; then
  echo "FAIL: #8452: drift --revert blamed AWS for the root's DeleteOnTermination cdkd withheld" >&2
  exit 1
fi
rewrite_state --arg r "${REORDERED_LID}" --argjson s "${IMAGE_SAVED}" \
  '.resources[$r].properties.ImageId = $s.p | .resources[$r].observedProperties.ImageId = $s.o'
aws ec2 modify-instance-attribute --region "${REGION}" --instance-id "${REORDERED_ID}" \
  --block-device-mappings '[{"DeviceName":"/dev/xvda","Ebs":{"DeleteOnTermination":true}}]'
[ "$(reordered_dot /dev/xvda)" = "True" ] || { echo "FAIL: could not restore Reordered's root DeleteOnTermination=true" >&2; exit 1; }
drift_clean "Phase 5a"
echo "    cleared the declared false of a device listed out of order; set the proven true back, withheld the unproven one; drift clean again"

# --- Phase 5b: template baselines with a suppressed /dev/sdb (#8438) --------
echo "==> Phase 5b: template baselines declaring NoDevice /dev/sdb (#8438)"
# A record with no read-back baseline (an older cdkd's, or an import that
# recorded none) is compared against its template. `Declared` also declares
# its root volume, `SizeOnly` only the sizes of its two volumes: their
# undeclared volume members (Iops, Throughput, Encrypted, SnapshotId, and for
# SizeOnly VolumeType and DeleteOnTermination) are no drift (#8444).
# `Suppressed` declares nothing else, so its mappings compare clean.
instance_lid() { # usage: instance_lid <instance id> — its single state record's logical id
  jq -r --arg id "$1" '[.resources | to_entries[] | select(.value.resourceType == "AWS::EC2::Instance" and .value.physicalId == $id) | .key] | if length == 1 then .[0] else "" end' <<<"${STATE_JSON}"
}
SUPPRESSED_ID="$(output_of SuppressedInstanceId)"
SUPPRESSED_LID="$(instance_lid "${SUPPRESSED_ID}")"
[ -n "${SUPPRESSED_LID}" ] || { echo "FAIL: no single AWS::EC2::Instance state record for ${SUPPRESSED_ID}" >&2; exit 1; }
SIZEONLY_ID="$(output_of SizeOnlyInstanceId)"
SIZEONLY_LID="$(instance_lid "${SIZEONLY_ID}")"
[ -n "${SIZEONLY_LID}" ] || { echo "FAIL: no single AWS::EC2::Instance state record for ${SIZEONLY_ID}" >&2; exit 1; }
rewrite_state --arg d "${DECLARED_LID}" --arg s "${SUPPRESSED_LID}" --arg z "${SIZEONLY_LID}" \
  'del(.resources[$d].observedProperties) | del(.resources[$s].observedProperties) | del(.resources[$z].observedProperties)'
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" --only-show-errors |
  jq -e --arg d "${DECLARED_LID}" --arg s "${SUPPRESSED_LID}" --arg z "${SIZEONLY_LID}" '([.resources[$d], .resources[$s]]
    | all((has("observedProperties") | not)
      and (.properties.BlockDeviceMappings | map(select(.DeviceName == "/dev/sdb" and has("NoDevice") and (has("Ebs") | not))) | length == 1))
    and (.[1].properties.BlockDeviceMappings | length == 1))
    and (.resources[$z] | (has("observedProperties") | not)
      and ([.properties.BlockDeviceMappings[] | .Ebs | keys] == [["VolumeSize"], ["VolumeSize"]]))' >/dev/null \
  || { echo "FAIL: premise (#8438/#8444): a record keeps a read-back baseline, or its template does not declare the mappings this arm expects" >&2; exit 1; }
BDM_DRIFT_RC=0
BDM_DRIFT_JSON="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json)" || BDM_DRIFT_RC=$?
# Exit 1 is drift on another template-baseline property; 2+ is a failed run.
[ "${BDM_DRIFT_RC}" -le 1 ] || { echo "FAIL: Phase 5b: cdkd drift --json exited ${BDM_DRIFT_RC}" >&2; exit 1; }
# Sentinel: the report lists both instances as compared (clean or drifted).
jq -e --arg stack "${STACK}" --arg d "${DECLARED_LID}" --arg s "${SUPPRESSED_LID}" \
  --arg z "${SIZEONLY_LID}" \
  '[.[] | select(.stack == $stack) | (.clean[]?, .drifted[]?) | select(.logicalId == $d or .logicalId == $s or .logicalId == $z)] | length == 3' \
  <<<"${BDM_DRIFT_JSON}" >/dev/null \
  || { echo "FAIL: Phase 5b: the drift report does not list the three instances as compared" >&2; exit 1; }
bdm_changes() { # usage: bdm_changes <logical id> — that record's BlockDeviceMappings changes, as JSON
  jq -c --arg stack "${STACK}" --arg id "$1" \
    '[.[] | select(.stack == $stack) | .drifted[] | select(.logicalId == $id) | .changes[] | select(.path | startswith("BlockDeviceMappings"))]' \
    <<<"${BDM_DRIFT_JSON}"
}
SUPPRESSED_BDM="$(bdm_changes "${SUPPRESSED_LID}")" || { echo "FAIL: Phase 5b: unreadable drift --json report" >&2; exit 1; }
[ "${SUPPRESSED_BDM}" = "[]" ] || { echo "FAIL: #8438: drift reports the template-baseline Suppressed instance's mappings: ${SUPPRESSED_BDM}" >&2; exit 1; }
DECLARED_BDM="$(bdm_changes "${DECLARED_LID}")" || { echo "FAIL: Phase 5b: unreadable drift --json report" >&2; exit 1; }
if jq -e 'any(.[]; [.stateValue, .awsValue] | tostring | contains("/dev/sdb"))' <<<"${DECLARED_BDM}" >/dev/null; then
  echo "FAIL: #8438: drift compares the Declared instance's suppressed /dev/sdb: ${DECLARED_BDM}" >&2
  exit 1
fi
[ "${DECLARED_BDM}" = "[]" ] || { echo "FAIL: #8444: drift reports the template-baseline Declared instance's root volume: ${DECLARED_BDM}" >&2; exit 1; }
SIZEONLY_BDM="$(bdm_changes "${SIZEONLY_LID}")" || { echo "FAIL: Phase 5b: unreadable drift --json report" >&2; exit 1; }
[ "${SIZEONLY_BDM}" = "[]" ] || { echo "FAIL: #8444: drift reports the template-baseline SizeOnly instance's undeclared volume members: ${SIZEONLY_BDM}" >&2; exit 1; }
echo "    the template baselines' NoDevice /dev/sdb and undeclared volume members are no drift"

# --- Phase 5c: an out-of-band change to an undeclared member (#8444) ---------
echo "==> Phase 5c: flip SizeOnly's undeclared /dev/sdc DeleteOnTermination out of band"
sdc_dot() {
  aws ec2 describe-instances --region "${REGION}" --instance-ids "${SIZEONLY_ID}" \
    --query "Reservations[0].Instances[0].BlockDeviceMappings[?DeviceName=='/dev/sdc'].Ebs.DeleteOnTermination | [0]" \
    --output text
}
[ "$(sdc_dot)" = "True" ] || { echo "FAIL: premise (#8444): /dev/sdc did not launch with DeleteOnTermination=true: $(sdc_dot)" >&2; exit 1; }
SIZEONLY_VOLS="$(aws ec2 describe-instances --region "${REGION}" --instance-ids "${SIZEONLY_ID}" \
  --query 'Reservations[0].Instances[0].BlockDeviceMappings[].Ebs.VolumeId' --output text)"
register_arm "${SIZEONLY_ID}" /dev/sdc
aws ec2 modify-instance-attribute --region "${REGION}" --instance-id "${SIZEONLY_ID}" \
  --block-device-mappings '[{"DeviceName":"/dev/sdc","Ebs":{"DeleteOnTermination":false}}]'
[ "$(sdc_dot)" = "False" ] || { echo "FAIL: the out-of-band /dev/sdc flip did not land: $(sdc_dot)" >&2; exit 1; }
BDM_DRIFT_RC=0
BDM_DRIFT_JSON="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json)" || BDM_DRIFT_RC=$?
# Restore BEFORE asserting: a volume left false outlives the instance's destroy.
aws ec2 modify-instance-attribute --region "${REGION}" --instance-id "${SIZEONLY_ID}" \
  --block-device-mappings '[{"DeviceName":"/dev/sdc","Ebs":{"DeleteOnTermination":true}}]'
[ "$(sdc_dot)" = "True" ] || { echo "FAIL: could not restore /dev/sdc DeleteOnTermination=true: $(sdc_dot)" >&2; exit 1; }
[ "${BDM_DRIFT_RC}" -eq 1 ] || { echo "FAIL: Phase 5c: cdkd drift --json exited ${BDM_DRIFT_RC}, expected 1" >&2; exit 1; }
SIZEONLY_BDM="$(bdm_changes "${SIZEONLY_LID}")" || { echo "FAIL: Phase 5c: unreadable drift --json report" >&2; exit 1; }
# The baseline side is the template (`VolumeSize` only); the AWS side drops
# every member the template leaves to AWS at its launch value, and keeps the
# flipped `false`, so the two differ in DeleteOnTermination only.
jq -e 'length == 1 and (.[0] | [.stateValue, .awsValue] | map([.[] | select(.DeviceName == "/dev/sdc") | .Ebs]))
    as [[$b], [$a]] | ($b | has("DeleteOnTermination") | not) and $a.DeleteOnTermination == false
    and ($a | del(.DeleteOnTermination)) == $b' \
  <<<"${SIZEONLY_BDM}" >/dev/null \
  || { echo "FAIL: #8444: drift does not report SizeOnly's /dev/sdc as differing in DeleteOnTermination only: ${SIZEONLY_BDM}" >&2; exit 1; }
echo "    an out-of-band change to an undeclared member is still drift"

# --- Phase 6: destroy --------------------------------------------------------
echo "==> Phase 6: destroy"
# Reordered's /dev/sdb is declared false: arm it, the volume launched there
# only, so it goes with the instance.
arm_if_same "${REORDERED_ID}" /dev/sdb "${SDB_VOL}" \
  || { echo "FAIL: Reordered's /dev/sdb is no longer ${SDB_VOL}; not arming another volume" >&2; exit 1; }
[ "$(reordered_dot /dev/sdb)" = "True" ] || { echo "FAIL: could not arm Reordered's /dev/sdb before the destroy" >&2; exit 1; }
REORDERED_VOLS="$(aws ec2 describe-instances --region "${REGION}" --instance-ids "${REORDERED_ID}" \
  --query 'Reservations[0].Instances[0].BlockDeviceMappings[].Ebs.VolumeId' --output text)"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

for iid in "${PLAIN_ID}" "${DECLARED_ID}" "${SUPPRESSED_ID}" "${SIZEONLY_ID}" "${REORDERED_ID}"; do
  st="$(aws ec2 describe-instances --region "${REGION}" --instance-ids "${iid}" \
    --query 'Reservations[0].Instances[0].State.Name' --output text)"
  case "${st}" in
    shutting-down | terminated) ;;
    *)
      echo "FAIL: instance ${iid} is ${st} after destroy" >&2
      exit 1
      ;;
  esac
done
assert_gone "volume ${PLAIN_VOL} still exists after destroy" aws ec2 describe-volumes --region "${REGION}" --volume-ids "${PLAIN_VOL}"
assert_gone "volume ${DECLARED_VOL} still exists after destroy" aws ec2 describe-volumes --region "${REGION}" --volume-ids "${DECLARED_VOL}"
# go-to-k/cdkd#8444: Phase 5c flipped /dev/sdc's DeleteOnTermination and put it back.
read -r -a sizeonly_vols <<<"${SIZEONLY_VOLS}"
aws ec2 wait instance-terminated --region "${REGION}" --instance-ids "${SIZEONLY_ID}"
for vol in "${sizeonly_vols[@]}"; do
  aws ec2 wait volume-deleted --region "${REGION}" --volume-ids "${vol}" ||
    { echo "FAIL: SizeOnly's volume ${vol} outlived the instance" >&2; exit 1; }
done
# go-to-k/cdkd#8452: /dev/sdb was armed above; every Reordered volume goes with the instance.
read -r -a reordered_vols <<<"${REORDERED_VOLS}"
aws ec2 wait instance-terminated --region "${REGION}" --instance-ids "${REORDERED_ID}"
for vol in "${reordered_vols[@]}"; do
  aws ec2 wait volume-deleted --region "${REGION}" --volume-ids "${vol}" ||
    { echo "FAIL: Reordered's volume ${vol} outlived the instance" >&2; exit 1; }
done
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

# Multi-AZ EBS availability is regional. Look up the zone names in this account.
if [ "${REGION}" = us-east-1 ]; then
  echo "==> Phase 7: omit EC2 creation settings on Cloud Control (#8310)"
  zone_name() {
    aws ec2 describe-availability-zones --region "${REGION}" --zone-ids "$1" \
      --query 'AvailabilityZones[0].ZoneName' --output text
  }
  CDKD_TEST_PRIMARY_AZ="$(zone_name use1-az1)"
  CDKD_TEST_STANDBY_AZ="$(zone_name use1-az2)"
  CDKD_TEST_AMI="$(aws ssm get-parameter --region "${REGION}" \
    --name /aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64 \
    --query 'Parameter.Value' --output text)"
  export CDKD_TEST_PRIMARY_AZ CDKD_TEST_STANDBY_AZ CDKD_TEST_AMI
  deploy_phase() {
    local phase="$1"
    shift
    CDKD_TEST_EC2_OMIT="${phase}" node "${LOCAL_DIST}" deploy "${STACK}" \
      --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes "$@"
    STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")"
  }
  assert_ec2_state() {
    jq -e --arg iid "${INSTANCE}" --arg vol "${VOLUME}" --argjson tags "$1" --argjson multi "$2" '
      .resources |
      (.Tagged | .provisionedBy == "cc-api" and .physicalId == $iid and
        ((.properties | has("PropagateTagsToVolumeOnCreation")) == $tags)) and
      (.Replicated | .provisionedBy == "cc-api" and .physicalId == $vol and
        ((.properties | has("MultiAvailabilityZoneConfiguration")) == $multi))
    ' <<<"${STATE_JSON}" || { echo "FAIL: unexpected EC2 route, identity or properties (#8310)" >&2; exit 1; }
  }
  # A second, readable change proves the handler ran on each removal.
  check_phase_tags() {
    aws ec2 describe-tags --region "${REGION}" --output json --filters \
      "Name=resource-id,Values=${INSTANCE},${VOLUME}" "Name=key,Values=Phase" |
      jq -e --arg iid "${INSTANCE}" --arg vol "${VOLUME}" --arg it "$1" --arg vt "$2" '
        (.Tags | map({key: .ResourceId, value: .Value}) | from_entries) == {($iid): $it, ($vol): $vt}'
  }
  root_volume() {
    aws ec2 describe-volumes --output json --region "${REGION}" \
      --filters "Name=attachment.instance-id,Values=${INSTANCE}" "Name=tag:Name,Values=${STACK}" |
      jq -er '.Volumes | select(length == 1) | .[0].VolumeId'
  }
  check_standby() {
    aws cloudcontrol get-resource --output json --region "${REGION}" --type-name AWS::EC2::Volume \
      --identifier "${VOLUME}" | jq -e --arg zone "${CDKD_TEST_STANDBY_AZ}" --argjson gib "$1" '
        .ResourceDescription.Properties | fromjson | select((.Size | tonumber) == $gib) | .MultiAvailabilityZoneConfiguration |
        .ConfigurationType == "multi-az-1" and [.StandbyAvailabilityZones[].AvailabilityZone] == [$zone]'
  }

  deploy_phase seed
  SEED_INSTANCE="$(jq -er '.resources.Tagged.physicalId' <<<"${STATE_JSON}")"
  SEED_ARMED="$(jq -er '.resources.Armed.physicalId' <<<"${STATE_JSON}")"
  # Armed's /dev/sdb is declared false: arm the seed copy's (that volume only)
  # so the recreate below deletes it with the instance; `cleanup` too.
  register_arm "${SEED_ARMED}" /dev/sdb
  SEED_ARMED_SDB="$(volume_at "${SEED_ARMED}" /dev/sdb)"
  arm_if_same "${SEED_ARMED}" /dev/sdb "${SEED_ARMED_SDB}" \
    || { echo "FAIL: could not arm the seed Armed's /dev/sdb before the recreate" >&2; exit 1; }
  deploy_phase seed --recreate-via-cc-api Tagged --recreate-via-cc-api Armed --force-stateful-recreation
  INSTANCE="$(jq -er '.resources.Tagged.physicalId' <<<"${STATE_JSON}")"
  VOLUME="$(jq -er '.resources.Replicated.physicalId' <<<"${STATE_JSON}")"
  ARMED="$(jq -er '.resources.Armed.physicalId' <<<"${STATE_JSON}")"
  # Armed's /dev/sdb is declared false: `cleanup` arms it (that volume only).
  register_arm "${ARMED}" /dev/sdb
  [ "${INSTANCE}" != "${SEED_INSTANCE}" ] || { echo "FAIL: Tagged was not recreated" >&2; exit 1; }
  [ "${ARMED}" != "${SEED_ARMED}" ] || { echo "FAIL: Armed was not recreated" >&2; exit 1; }
  aws ec2 wait instance-terminated --region "${REGION}" --instance-ids "${SEED_INSTANCE}" "${SEED_ARMED}"
  aws ec2 wait volume-deleted --region "${REGION}" --volume-ids "${SEED_ARMED_SDB}" \
    || { echo "FAIL: the seed Armed's /dev/sdb outlived its instance" >&2; exit 1; }
  assert_ec2_state true true
  check_phase_tags seed seed
  ROOT="$(root_volume)"
  check_standby 2

  deploy_phase tags --pin-cc-api Tagged --pin-cc-api Armed
  assert_ec2_state false true
  check_phase_tags tags seed
  [ "$(root_volume)" = "${ROOT}" ] || { echo "FAIL: EC2 root volume or Name tag changed" >&2; exit 1; }
  deploy_phase volume --pin-cc-api Tagged --pin-cc-api Armed
  assert_ec2_state false false
  check_phase_tags tags seed
  check_standby 3
  drift_clean "Phase 7"

  # --- Phase 7a: Cloud Control DeleteOnTermination revert (#8477) -----------
  echo "==> Phase 7a: drift --revert of a Cloud Control instance arms only the volume the drift read found"
  jq -e '.resources.Armed.provisionedBy == "cc-api"' <<<"${STATE_JSON}" >/dev/null \
    || { echo "FAIL: premise (#8477): Armed is not on the Cloud Control route" >&2; exit 1; }
  armed_dot() { # usage: armed_dot <device> — the live flag
    aws ec2 describe-instances --region "${REGION}" --instance-ids "${ARMED}" \
      --query "Reservations[0].Instances[0].BlockDeviceMappings[?DeviceName=='$1'].Ebs.DeleteOnTermination | [0]" \
      --output text
  }
  # Cloud Control's GetResource lags ModifyInstanceAttribute by minutes
  # (measured): wait until its model shows the flags drift is to compare.
  wait_cc_flags() { # usage: wait_cc_flags <root true|false> <sdb true|false>
    local i model
    for i in $(seq 1 60); do
      # A failed read returns non-zero, which `set -e` turns into a failed run.
      model="$(aws cloudcontrol get-resource --region "${REGION}" --type-name AWS::EC2::Instance --identifier "${ARMED}" --query ResourceDescription.Properties --output text)" || return 1
      if jq -e --argjson r "$1" --argjson s "$2" '.BlockDeviceMappings
          | (map(select(.DeviceName == "/dev/xvda"))[0].Ebs.DeleteOnTermination == $r)
            and (map(select(.DeviceName == "/dev/sdb"))[0].Ebs.DeleteOnTermination == $s)' <<<"${model}" >/dev/null; then
        return 0
      fi
      sleep 15
    done
    echo "FAIL: Cloud Control never read Armed's root $1 and /dev/sdb $2" >&2
    exit 1
  }
  ARMED_LID=Armed
  ARMED_ROOT_VOL="$(volume_at "${ARMED}" /dev/xvda)"
  ARMED_SDB_VOL="$(volume_at "${ARMED}" /dev/sdb)"
  register_arm "${ARMED}" /dev/xvda
  [ "$(armed_dot /dev/xvda)" = "True" ] && [ "$(armed_dot /dev/sdb)" = "False" ] \
    || { echo "FAIL: premise (#8477): Armed does not hold its root true and /dev/sdb false" >&2; exit 1; }
  wait_cc_flags true false
  drift_clean "Phase 7a premise"
  # Flip the root to false and /dev/sdb to true out of band, wait for Cloud
  # Control to read it, then revert. `$1` names the arm.
  armed_revert() { # usage: armed_revert proven|unproven
    aws ec2 modify-instance-attribute --region "${REGION}" --instance-id "${ARMED}" \
      --block-device-mappings '[{"DeviceName":"/dev/xvda","Ebs":{"DeleteOnTermination":false}},{"DeviceName":"/dev/sdb","Ebs":{"DeleteOnTermination":true}}]'
    wait_cc_flags false true
    local drift_rc=0 drift_out
    drift_out="$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1)" || drift_rc=$?
    drift_out="$(printf '%s\n' "${drift_out}" | strip_ansi)"
    if [ "${drift_rc}" -ne 1 ] || ! grep -qE "drift detected on 1 resource$" <<<"${drift_out}" \
      || ! grep -qE "~ ${ARMED_LID} \(AWS::EC2::Instance\)" <<<"${drift_out}"; then
      printf '%s\n' "${drift_out}" >&2
      echo "FAIL: Phase 7a ($1): drift (rc ${drift_rc}) does not report exactly the Armed instance" >&2
      exit 1
    fi
    revert_identity_snapshot "${REVERT_DIR}/revert-ids-7a-$1-before" "${STACK}" "${ARMED_LID}" || exit 1
    REVERT_RC=0
    node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --revert --yes 2>&1 | tee "${REVERT_DIR}/revert.log" || REVERT_RC=$?
    revert_identity_verify "${REVERT_DIR}/revert-ids-7a-$1-before" "${REVERT_DIR}/revert-ids-7a-$1-after" 1 "${REVERT_DIR}/revert.log" || exit 1
    [ "$(volume_at "${ARMED}" /dev/xvda)" = "${ARMED_ROOT_VOL}" ] && [ "$(volume_at "${ARMED}" /dev/sdb)" = "${ARMED_SDB_VOL}" ] \
      || { echo "FAIL: #8477: Armed's volumes changed during the revert ($1)" >&2; exit 1; }
  }

  # Proven: the volumes the drift read found are still there; the handler
  # writes the whole list (root true, /dev/sdb false).
  armed_revert proven
  if [ "$(armed_dot /dev/xvda)" != "True" ] || [ "$(armed_dot /dev/sdb)" != "False" ]; then
    echo "FAIL: #8477: drift --revert did not set Armed's root back to true and /dev/sdb to false on the proven volumes (rc ${REVERT_RC}): root $(armed_dot /dev/xvda), sdb $(armed_dot /dev/sdb)" >&2
    exit 1
  fi
  if [ "${REVERT_RC}" -ne 0 ] || strip_ansi <"${REVERT_DIR}/revert.log" | grep -qF "was not set to true on"; then
    echo "FAIL: #8477: drift --revert exited ${REVERT_RC} or withheld a DeleteOnTermination it could prove (expected 0, nothing withheld)" >&2
    exit 1
  fi
  wait_cc_flags true false
  drift_clean "Phase 7a proven"

  # Unproven: the record names no image the instance was launched from, so
  # the list goes out with no flag on the root (Cloud Control writes every
  # listed device's flag, none where the list declares none) while /dev/sdb's
  # false still goes out, as on the SDK route (Phase 5a).
  ARMED_IMAGE="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" --only-show-errors |
    jq -c '{p: .resources.Armed.properties.ImageId, o: .resources.Armed.observedProperties.ImageId}')"
  jq -e '(.p | type) == "string" and (.o | type) == "string"' <<<"${ARMED_IMAGE}" >/dev/null \
    || { echo "FAIL: premise (#8477): Armed's record holds no template and read ImageId to remove: ${ARMED_IMAGE}" >&2; exit 1; }
  rewrite_state 'del(.resources.Armed.properties.ImageId, .resources.Armed.observedProperties.ImageId)'
  armed_revert unproven
  if [ "$(armed_dot /dev/xvda)" != "False" ]; then
    echo "FAIL: #8477: drift --revert set Armed's root DeleteOnTermination true with no recorded image to prove the volume" >&2
    exit 1
  fi
  if [ "$(armed_dot /dev/sdb)" != "False" ]; then
    echo "FAIL: #8477: drift --revert did not clear Armed's /dev/sdb beside the withheld root" >&2
    exit 1
  fi
  if [ "${REVERT_RC}" -ne 2 ] || ! strip_ansi <"${REVERT_DIR}/revert.log" \
    | grep -qE "${ARMED_LID} \(AWS::EC2::Instance\): not reverted — cdkd withheld it: .*not set to true on /dev/xvda: the record names no image the instance was launched from.*Cloud Control re-sends the whole list.*still differs from cdkd state at .*BlockDeviceMappings"; then
    echo "FAIL: #8477: drift --revert exited ${REVERT_RC}, expected 2 with Armed's BlockDeviceMappings reported as withheld by cdkd" >&2
    exit 1
  fi
  rewrite_state --argjson s "${ARMED_IMAGE}" \
    '.resources.Armed.properties.ImageId = $s.p | .resources.Armed.observedProperties.ImageId = $s.o'
  aws ec2 modify-instance-attribute --region "${REGION}" --instance-id "${ARMED}" \
    --block-device-mappings '[{"DeviceName":"/dev/xvda","Ebs":{"DeleteOnTermination":true}},{"DeviceName":"/dev/sdb","Ebs":{"DeleteOnTermination":false}}]'
  wait_cc_flags true false
  drift_clean "Phase 7a"
  echo "    set the proven root back through Cloud Control; left the unproven root's flag out and cleared /dev/sdb; drift clean again"

  # --- Phase 7b: deploys of a Cloud Control instance (#8482, #8484) --------
  echo "==> Phase 7b: a deploy writes only the DeleteOnTermination the template changed"
  # The user keeps the root volume: clear its flag out of band, and wait
  # until Cloud Control reads it (the handler compares the list with its read).
  aws ec2 modify-instance-attribute --region "${REGION}" --instance-id "${ARMED}" \
    --block-device-mappings '[{"DeviceName":"/dev/xvda","Ebs":{"DeleteOnTermination":false}}]'
  wait_cc_flags false false
  # #8482: a Tags-only deploy leaves the cleared root alone (CloudFormation sends no list).
  CDKD_TEST_ARMED_TAG=7b deploy_phase volume --pin-cc-api Tagged --pin-cc-api Armed
  [ "$(aws ec2 describe-tags --region "${REGION}" --filters "Name=resource-id,Values=${ARMED}" "Name=key,Values=Phase" --query 'Tags[0].Value' --output text)" = "7b" ] \
    || { echo "FAIL: premise (#8482): the Tags-only deploy did not tag Armed" >&2; exit 1; }
  [ "$(armed_dot /dev/xvda)" = "False" ] \
    || { echo "FAIL: #8482: a Tags-only deploy set Armed's cleared root DeleteOnTermination back to $(armed_dot /dev/xvda)" >&2; exit 1; }
  # #8484: a DeleteOnTermination-only deploy (/dev/sdb false -> true) applies
  # in place, on the same volumes, and still leaves the cleared root alone.
  CDKD_TEST_ARMED_TAG=7b CDKD_TEST_ARMED_SDB_DOT=true deploy_phase volume --pin-cc-api Tagged --pin-cc-api Armed
  [ "$(jq -er '.resources.Armed.physicalId' <<<"${STATE_JSON}")" = "${ARMED}" ] \
    || { echo "FAIL: #8484: the DeleteOnTermination-only deploy replaced Armed" >&2; exit 1; }
  [ "$(volume_at "${ARMED}" /dev/xvda)" = "${ARMED_ROOT_VOL}" ] && [ "$(volume_at "${ARMED}" /dev/sdb)" = "${ARMED_SDB_VOL}" ] \
    || { echo "FAIL: #8484: Armed's volumes changed during the DeleteOnTermination-only deploy" >&2; exit 1; }
  [ "$(armed_dot /dev/sdb)" = "True" ] \
    || { echo "FAIL: #8484: the DeleteOnTermination-only deploy did not set Armed's /dev/sdb to true" >&2; exit 1; }
  [ "$(armed_dot /dev/xvda)" = "False" ] \
    || { echo "FAIL: #8484: the DeleteOnTermination-only deploy re-armed Armed's cleared root" >&2; exit 1; }
  # Each deploy records what AWS holds after it (the cleared root), so the
  # stack reads clean once Cloud Control catches up.
  wait_cc_flags false true
  drift_clean "Phase 7b"
  # The template declares the root true: set it back (same volume) so it goes
  # with the instance. That is an out-of-band change, so no drift check follows.
  arm_if_same "${ARMED}" /dev/xvda "${ARMED_ROOT_VOL}" \
    || { echo "FAIL: Armed's root is no longer ${ARMED_ROOT_VOL}; not arming another volume" >&2; exit 1; }
  echo "    a Tags-only deploy kept the cleared root; a DeleteOnTermination-only deploy set /dev/sdb in place without re-arming it"

  # --- Phase 7c: Cloud Control instance Volumes (#8705), a refused stop (#8707) --
  echo "==> Phase 7c: a Volumes change keeps the root attached; a refused stopping update starts the instance again"
  # A failing deploy must not stop the script (set -e) before its assertion,
  # so each run's rc is read here rather than through deploy_phase.
  DEPLOY_7C_LOG="${REVERT_DIR}/deploy-7c.log"
  deploy_7c() {
    CDKD_TEST_EC2_OMIT=volume CDKD_TEST_ARMED_TAG=7b CDKD_TEST_ARMED_SDB_DOT=true \
      node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
      --yes --pin-cc-api Tagged --pin-cc-api Armed >"${DEPLOY_7C_LOG}" 2>&1
  }
  tagged_state() {
    aws ec2 describe-instances --region "${REGION}" --instance-ids "${INSTANCE}" \
      --query 'Reservations[0].Instances[0].State.Name' --output text
  }
  if ! CDKD_TEST_TAGGED_VOLUMES=attach deploy_7c; then
    cat "${DEPLOY_7C_LOG}" >&2
    # Measured: the handler detached the read's root the sent list lacked.
    echo "FAIL: #8705: adding Volumes to Tagged failed (the root volume was sent for detaching)" >&2
    exit 1
  fi
  STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")"
  EXTRA="$(jq -er '.resources.Extra.physicalId' <<<"${STATE_JSON}")"
  jq -e --arg iid "${INSTANCE}" '.resources.Tagged | .provisionedBy == "cc-api" and .physicalId == $iid' \
    <<<"${STATE_JSON}" >/dev/null || { echo "FAIL: premise (#8705): Tagged is not the Cloud Control instance" >&2; exit 1; }
  [ "$(volume_at "${INSTANCE}" /dev/sdf)" = "${EXTRA}" ] \
    || { echo "FAIL: premise (#8705): Extra ${EXTRA} is not attached to Tagged at /dev/sdf" >&2; exit 1; }
  # #8705: Cloud Control reads the root under Volumes too; the removal kept it.
  if ! CDKD_TEST_TAGGED_VOLUMES=detach deploy_7c; then
    cat "${DEPLOY_7C_LOG}" >&2
    echo "FAIL: #8705: removing Tagged's Volumes failed (the root volume was sent for detaching)" >&2
    exit 1
  fi
  aws ec2 wait volume-available --region "${REGION}" --volume-ids "${EXTRA}" \
    || { echo "FAIL: #8705: Extra ${EXTRA} was not detached" >&2; exit 1; }
  [ "$(root_volume)" = "${ROOT}" ] && [ "$(volume_at "${INSTANCE}" /dev/xvda)" = "${ROOT}" ] \
    || { echo "FAIL: #8705: Tagged's root volume ${ROOT} is no longer attached at /dev/xvda" >&2; exit 1; }
  echo "    removing Volumes detached Extra and kept the root"

  # #8707: the handler stops Tagged to change its type, and AWS refuses an
  # Arm type for the x86 image; the instance must be running afterwards.
  [ "$(tagged_state)" = "running" ] || { echo "FAIL: premise (#8707): Tagged is not running" >&2; exit 1; }
  if CDKD_TEST_TAGGED_VOLUMES=detach CDKD_TEST_TAGGED_TYPE=t4g.micro deploy_7c; then
    echo "FAIL: premise (#8707): the t4g.micro type change on an x86 image was not refused" >&2
    exit 1
  fi
  grep -q "Failed to update Tagged" "${DEPLOY_7C_LOG}" \
    || { cat "${DEPLOY_7C_LOG}" >&2; echo "FAIL: premise (#8707): the deploy failed elsewhere than Tagged's update" >&2; exit 1; }
  TAGGED_STATE="$(tagged_state)"
  for _ in 1 2 3 4 5 6 7 8 9 10 11 12; do
    [ "${TAGGED_STATE}" = "pending" ] || break
    sleep 5
    TAGGED_STATE="$(tagged_state)"
  done
  if [ "${TAGGED_STATE}" != "running" ]; then
    cat "${DEPLOY_7C_LOG}" >&2
    echo "FAIL: #8707: the refused update left Tagged ${TAGGED_STATE}; CloudFormation's rollback ends it running" >&2
    aws ec2 start-instances --region "${REGION}" --instance-ids "${INSTANCE}" >/dev/null 2>&1
    exit 1
  fi
  grep -q "cdkd started it again" "${DEPLOY_7C_LOG}" \
    || { cat "${DEPLOY_7C_LOG}" >&2; echo "FAIL: premise (#8707): Tagged runs, but the update never stopped it (no restart line)" >&2; exit 1; }
  echo "    the refused type change left Tagged running"

  # /dev/sdb is armed: confirm it is still the volume launched there, so only it goes with the instance.
  arm_if_same "${ARMED}" /dev/sdb "${ARMED_SDB_VOL}" \
    || { echo "FAIL: Armed's /dev/sdb is no longer ${ARMED_SDB_VOL}; not arming another volume" >&2; exit 1; }
  node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
  aws ec2 wait instance-terminated --region "${REGION}" --instance-ids "${INSTANCE}" "${ARMED}"
  for vol in "${ROOT}" "${VOLUME}" "${ARMED_ROOT_VOL}" "${ARMED_SDB_VOL}" "${EXTRA}"; do
    aws ec2 wait volume-deleted --region "${REGION}" --volume-ids "${vol}"
    assert_gone "volume ${vol} still exists" aws ec2 describe-volumes --region "${REGION}" --volume-ids "${vol}"
  done
  assert_gone "state file still exists" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
else
  echo "SKIP: Phase 7 requires the us-east-1 Multi-AZ EBS pair (#8310)"
fi

rm -f "${REVERT_DIR}"/revert-ids-* "${REVERT_DIR}"/revert.log "${REVERT_DIR}"/deploy-7c.log
rmdir "${REVERT_DIR}"
trap - EXIT INT TERM
echo "PASS: ec2-instance-volume-attachment-drift"
