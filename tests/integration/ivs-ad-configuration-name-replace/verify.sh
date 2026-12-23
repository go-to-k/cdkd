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

STACK="CdkdIvsAdConfigurationNameReplaceExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
CDKD_TEST_RUN_ID="$(od -An -N6 -tx1 /dev/urandom | tr -d ' \n')"
export CDKD_TEST_RUN_ID
LOCAL_DIST="${PWD}/../../../dist/cli.js"
LOG="$(mktemp -t ivs-ad.XXXXXX)"
SEEN=""

[ -n "${STATE_BUCKET:-}" ] || { echo "FAIL: STATE_BUCKET env var is required" >&2; exit 1; }
[ -f "${LOCAL_DIST}" ] || { echo "FAIL: build dist first (vp run build)" >&2; exit 1; }

echo "==> Installing fixture deps"
[ -d node_modules ] || npm install

# Before the trap: a cleanup must not destroy a stack another run left.
assert_gone "state exists at ${STATE_KEY} before the run, check it first" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

stack_ads() { # the ad configurations on this run's MediaTailor configuration, recorded or not
  local found
  found="$(aws ivs list-ad-configurations --region "${REGION}" --output json)" || return 1
  jq -r --arg name "/${STACK}-${CDKD_TEST_RUN_ID}" \
    '[.adConfigurations[] | select(any(.mediaTailorPlaybackConfigurations[]?; .playbackConfigurationArn | endswith($name))) | .arn] | join(" ")' <<<"${found}"
}

cleanup() {
  local rc=$?
  echo "==> Cleanup (errors tolerated)"
  set +e
  node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --stack-region "${REGION}" --region "${REGION}" --yes >/dev/null 2>&1 \
    || echo "WARN: state destroy of ${STACK} failed in the cleanup; check ${REGION} for leftovers" >&2
  local unrecorded
  unrecorded="$(stack_ads)" || echo "WARN: could not list the ad configurations in ${REGION}; check for leftovers" >&2
  for arn in ${SEEN} ${unrecorded}; do
    aws ivs delete-ad-configuration --arn "${arn}" --region "${REGION}" >/dev/null 2>&1
  done
  rm -f "${LOG}"
  set -e
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

physical_id() { # usage: physical_id <logical id>
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" \
    | jq -r --arg id "$1" '.resources[$id].physicalId // ""'
}
ad_name() { # usage: ad_name <arn>
  aws ivs get-ad-configuration --arn "$1" --region "${REGION}" --output json | jq -r '.adConfiguration.name // ""'
}
fail_with_log() {
  echo "FAIL: $1" >&2
  tail -60 "${LOG}" >&2
  exit 1
}
run_deploy() { # usage: run_deploy <phase>; sets RC and ARN
  set +e
  CDKD_TEST_PHASE="$1" node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes --verbose > "${LOG}" 2>&1
  RC=$?
  set -e
  ARN="$(physical_id Ad)" || fail_with_log "no state after the '$1' deploy, which exited ${RC}"
  SEEN="${SEEN} ${ARN}"
}
assert_only_ad() { # usage: assert_only_ad <what> <expected ARN, or empty>; also sees an unrecorded copy
  local found
  found="$(stack_ads)" || return 1
  [ "${found}" = "$2" ] || fail_with_log "$1: the ad configurations are '${found}', expected '$2'"
}
deploy_ok() { # usage: deploy_ok <phase>
  run_deploy "$1"
  [ "${RC}" -eq 0 ] || fail_with_log "the '$1' deploy exited ${RC}"
}
assert_ad() { # usage: assert_ad <what> <expected name>; the parameter must hold the recorded ARN
  local name reader_id reader
  name="$(ad_name "${ARN}")"
  [ "${name}" = "$2" ] || fail_with_log "$1: ${ARN} is named '${name}', expected '$2'"
  reader_id="$(physical_id Reader)"
  reader="$(aws ssm get-parameter --name "${reader_id}" --region "${REGION}" --query Parameter.Value --output text)" || return 1
  [ "${reader}" = "${ARN}" ] || fail_with_log "$1: the parameter holds ${reader}, expected ${ARN}"
}
assert_diff_replaces() { # usage: assert_diff_replaces <yes|no> <phase>
  local out line actual=no
  out="$(CDKD_TEST_PHASE="$2" node "${LOCAL_DIST}" diff "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" 2>&1)" \
    || { echo "FAIL: cdkd diff failed for '$2': ${out}" >&2; exit 1; }
  line="$(sed -n '/ Ad (AWS::IVS::AdConfiguration)/,/^  \[/p' <<<"${out}" | grep -E '^ +- Name:' || true)"
  [ -n "${line}" ] || { echo "FAIL: the diff for '$2' does not show Name: ${out}" >&2; exit 1; }
  if grep -qF '[requires replacement]' <<<"${line}"; then actual=yes; fi
  [ "${actual}" = "$1" ] || { echo "FAIL: '$2' previews Name with replacement=${actual}, expected $1: ${out}" >&2; exit 1; }
}

echo "==> Step 1: deploy a named ad configuration"
deploy_ok base
ONE="${ARN}"
assert_ad "step 1" cdkd-integ-ad-one

echo "==> Step 2: a rename is in place"
assert_diff_replaces no rename
deploy_ok rename
[ "${ARN}" = "${ONE}" ] || fail_with_log "the rename replaced ${ONE} with ${ARN}"
assert_ad "step 2" cdkd-integ-ad-two

echo "==> Step 3 (#9004): a deploy that removes the name and then fails is rolled back"
assert_diff_replaces yes removed-fail
[ "$(jq -r '.Resources.Ad.Properties | has("Name")' "cdk.out/${STACK}.template.json")" = false ] \
  || { echo "FAIL: the template still declares Name" >&2; exit 1; }
run_deploy removed-fail
[ "${RC}" -ne 0 ] || fail_with_log "the deploy with the refused parameter succeeded"
grep -qF 'Failed to create Refused' "${LOG}" || fail_with_log "the deploy did not fail on the refused parameter"
grep -qF 'Replacing Ad (' "${LOG}" || fail_with_log "the failed deploy did not replace the ad configuration"
[ "${ARN}" = "${ONE}" ] || fail_with_log "the rollback did not return to ${ONE}: ${ARN}"
assert_ad "step 3" cdkd-integ-ad-two
assert_only_ad "step 3" "${ONE}"
BEFORE="${ARN}"

echo "==> Step 4 (#9004): removing the name replaces the ad configuration"
deploy_ok removed
[ "${ARN}" != "${BEFORE}" ] || fail_with_log "the removal kept ${BEFORE}"
assert_ad "step 4" ""
assert_only_ad "step 4" "${ARN}"
assert_gone "the replaced ${BEFORE} still exists" aws ivs get-ad-configuration --arn "${BEFORE}" --region "${REGION}"

echo "==> Step 5: adding a name is in place, emptying it replaces"
BEFORE="${ARN}"
assert_diff_replaces no base
deploy_ok base
[ "${ARN}" = "${BEFORE}" ] || fail_with_log "adding a name replaced ${BEFORE}"
assert_ad "step 5, added" cdkd-integ-ad-one
assert_diff_replaces yes emptied
[ "$(jq -r '.Resources.Ad.Properties.Name == ""' "cdk.out/${STACK}.template.json")" = true ] \
  || { echo "FAIL: the template does not declare an empty Name" >&2; exit 1; }
deploy_ok emptied
[ "${ARN}" != "${BEFORE}" ] || fail_with_log "emptying the name kept ${BEFORE}"
assert_ad "step 5, emptied" ""
assert_gone "the replaced ${BEFORE} still exists" aws ivs get-ad-configuration --arn "${BEFORE}" --region "${REGION}"

echo "==> Step 6: destroy"
assert_only_ad "step 5" "${ARN}"
READER="$(physical_id Reader)"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --force > "${LOG}" 2>&1 \
  || fail_with_log "destroy failed"
assert_only_ad "after destroy" ""
for arn in ${SEEN}; do
  assert_gone "${arn} still exists after destroy" aws ivs get-ad-configuration --arn "${arn}" --region "${REGION}"
done
assert_gone "parameter ${READER} still exists after destroy" aws ssm get-parameter --name "${READER}" --region "${REGION}"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

echo "[verify] PASS - removing or emptying an ad configuration's Name replaces it, a rename does not (#9004)"
trap - EXIT INT TERM
rm -f "${LOG}"
