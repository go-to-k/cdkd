#!/usr/bin/env bash
# An ECR repository creation template's LifecyclePolicy (a JSON string) saved
# out of band with other whitespace and key order reads clean in `cdkd drift`,
# while a changed value is reported and `drift --revert` puts it back
# (go-to-k/cdkd#7496).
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
STACK="CdkdDriftJsonStringContentExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
PREFIX="cdkd-integ-drift-json-string"
CLEANED_UP=0
cleanup() {
  [ "${CLEANED_UP}" = 1 ] && return 0
  CLEANED_UP=1
  (
    set +eu
    if [ -f "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
      node "${LOCAL_DIST}" state destroy "${STACK}" \
        --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes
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
state_json() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" --only-show-errors
}
# The template's live LifecyclePolicy string; an empty listing prints nothing.
live_policy() {
  aws ecr describe-repository-creation-templates --region "${REGION}" --prefixes "${PREFIX}" \
    --output json | jq -r '.repositoryCreationTemplates[] | .lifecyclePolicy'
}
templates_listed() {
  aws ecr describe-repository-creation-templates --region "${REGION}" --prefixes "${PREFIX}" \
    --output json | jq -r '.repositoryCreationTemplates | length'
}
set_policy() { # policy text
  aws ecr update-repository-creation-template --region "${REGION}" --prefix "${PREFIX}" \
    --lifecycle-policy "$1" >/dev/null
}
count_number() { # policy text
  jq -r '.rules[0].selection.countNumber' <<<"$1"
}
# cdkd drift --json: "<drifted logical ids, sorted>|<notCompared count>".
drifted_ids() {
  local report
  report=$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json) || true
  jq -r --arg stack "${STACK}" '
    [.[] | select(.stack == $stack)] as $r |
    if ($r | length) != 1 then error("no single report for the stack") else
    ([$r[0].drifted[].logicalId] | sort | join(",")) + "|" + ($r[0].notCompared | length | tostring) end
  ' <<<"${report}" || { echo "FAIL: unreadable drift report: ${report}" >&2; exit 1; }
}
expect_drift() { # expected drifted_ids line, label
  local got
  got=$(drifted_ids)
  [ "${got}" = "$1" ] || { echo "FAIL: $2: drift reported '${got}', expected '$1'" >&2; exit 1; }
  echo "    OK: $2"
}

cleanup
CLEANED_UP=0

echo "==> Deploy the repository creation template"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
TMPL_ID=$(state_json | jq -r --arg p "${STACK}/Tmpl" '.resources | to_entries[] | select(.value.constructPath == $p) | .key')
[ -n "${TMPL_ID}" ] || { echo "FAIL: no Tmpl record in state" >&2; exit 1; }
[ "$(state_json | jq -r --arg id "${TMPL_ID}" '.resources[$id].provisionedBy')" = "cc-api" ] ||
  { echo "FAIL: Tmpl is not Cloud Control-routed; this fixture measures the CC drift read" >&2; exit 1; }
DEPLOYED=$(live_policy)
[ "$(count_number "${DEPLOYED}")" = 5 ] || { echo "FAIL: deployed LifecyclePolicy is '${DEPLOYED}'" >&2; exit 1; }
expect_drift "|0" "drift clean after deploy"

echo "==> Store the same policy with other whitespace and key order: drift stays clean (#7496)"
REFORMATTED=$(jq --indent 3 -S . <<<"${DEPLOYED}")
set_policy "${REFORMATTED}"
LIVE=$(live_policy)
[ "${LIVE}" != "${DEPLOYED}" ] || { echo "FAIL: the reformatted policy was stored byte-identical; the arm exercises nothing" >&2; exit 1; }
[ "$(jq -cS . <<<"${LIVE}")" = "$(jq -cS . <<<"${DEPLOYED}")" ] || { echo "FAIL: the reformatted policy changed content: ${LIVE}" >&2; exit 1; }
expect_drift "|0" "drift clean with the reformatted policy live"

echo "==> Store a changed policy: drift reports it, drift --revert puts it back"
set_policy "$(jq -c '.rules[0].selection.countNumber = 50' <<<"${DEPLOYED}")"
[ "$(count_number "$(live_policy)")" = 50 ] || { echo "FAIL: the changed policy did not land" >&2; exit 1; }
expect_drift "${TMPL_ID}|0" "drift reports the changed policy"
node "${LOCAL_DIST}" drift "${STACK}" --revert --yes --state-bucket "${STATE_BUCKET}" --region "${REGION}"
[ "$(count_number "$(live_policy)")" = 5 ] || { echo "FAIL: drift --revert left '$(live_policy)'" >&2; exit 1; }
echo "    OK: drift --revert restored countNumber 5"
expect_drift "|0" "drift clean after --revert"

echo "==> Destroy and verify the template and state are gone"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --force
[ "$(templates_listed)" = 0 ] || { echo "FAIL: repository creation template ${PREFIX} still exists" >&2; exit 1; }
assert_gone "state still exists" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
CLEANED_UP=1
trap - EXIT INT TERM
echo "[verify] PASS: a JSON-string LifecyclePolicy reformatted out of band read clean, a changed one was reported and reverted, clean destroy (#7496)"
