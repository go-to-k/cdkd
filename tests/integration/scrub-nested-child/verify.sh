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

# Forced secret deletion is async: poll rather than probe once.
assert_gone_eventually() { # usage: assert_gone_eventually <timeout_s> "<desc>" aws <service> <verb> [args...]
  local timeout="$1" desc="$2"
  shift 2
  local waited=0
  while :; do
    if gone_probe "$@"; then
      return 0
    fi
    if [ "${waited}" -ge "${timeout}" ]; then
      echo "FAIL: ${desc} (still present after ${timeout}s of polling)" >&2
      exit 1
    fi
    sleep 3
    waited=$(( waited + 3 ))
  done
}

cd "$(dirname "$0")"

export AWS_PAGER=""

. ../s3-versions.sh

STACK="CdkdScrubNestedChildVerify"
CHILD_STACK="${STACK}~Child"
REGION="${AWS_REGION:-us-east-1}"
PARENT_KEY="cdkd/${STACK}/${REGION}/state.json"
CHILD_KEY="cdkd/${CHILD_STACK}/${REGION}/state.json"
PARENT_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
CHILD_PREFIX="$(s3_stack_prefix "${CHILD_STACK}" "${REGION}")"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)

STAGE_VALUE_4479="cdkd-4479-stage-live"
export STAGE_VALUE_4479

SECRET_NAME="cdkd-scrub-nested-child-${ACCOUNT_ID}"
SECRET_EXPR="{{resolve:secretsmanager:${SECRET_NAME}:SecretString:password::}}"
API_EXPR="{{resolve:secretsmanager:${SECRET_NAME}:SecretString:api::}}"
CHILD_PARAM_NAME="cdkd-scrub-nested-child-pw-${ACCOUNT_ID}"

PW_VALUE="cdkd-scrub-nested-$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"
export PW_VALUE
API_VALUE="cdkd-scrub-nested-api-$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"
export API_VALUE
CDKD_PSEUDO_TOKEN="cdkd-scrub-pseudo-$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"
export CDKD_PSEUDO_TOKEN

# Needles go via a 0600 file, never argv; written lazily as WORK_DIR is re-created after pre-run
# cleanup.
holds_plaintext() {
  local needles="${WORK_DIR}/needles"
  if [ ! -f "${needles}" ]; then
    ( umask 077 && printf '%s\n%s\n' "${PW_VALUE}" "${API_VALUE}" > "${needles}" ) \
      || { echo "FAIL: could not write the needles file ${needles}" >&2; exit 1; }
  fi
  grep -qFf "${needles}" -- "$1"
}

strip_ansi() { sed -e $'s/\033\\[[0-9;]*m//g'; }

# Not piped into strip_ansi inside `$( )`: that would lose the exit status.
run_cdkd() {
  local name="$1"
  shift
  CDKD_RC=0
  node "${LOCAL_DIST}" "$@" > "${WORK_DIR}/${name}.log" 2>&1 || CDKD_RC=$?
  strip_ansi < "${WORK_DIR}/${name}.log" > "${WORK_DIR}/${name}.txt"
}

WORK_DIR="$(mktemp -d)"

assert_no_plaintext_in() { # usage: assert_no_plaintext_in "<what>" "<text>"
  if [[ "$2" == *"${PW_VALUE}"* || "$2" == *"${API_VALUE}"* ]]; then
    echo "FAIL: $1 carries the secret plaintext" >&2
    exit 1
  fi
}

# Return 1 on any failed read so 0 never means unknown. Page-safe: project rows, never `length()`.
count_plaintext_versions() { # usage: count_plaintext_versions <prefix>
  local prefix="$1" rows key vid n=0 body
  rows="$(aws s3api list-object-versions --bucket "${STATE_BUCKET}" --prefix "${prefix}" \
    --region "${REGION}" --query '(Versions || `[]`)[].[Key,VersionId]' --output text)" || return 1
  body="${WORK_DIR}/version-body"
  while IFS=$'\t' read -r key vid || [ -n "${key}" ]; do
    [ -n "${key}" ] || continue
    aws s3api get-object --bucket "${STATE_BUCKET}" --key "${key}" --version-id "${vid}" \
      --region "${REGION}" "${body}" >/dev/null || return 1
    if holds_plaintext "${body}"; then
      n=$(( n + 1 ))
    fi
  done <<EOF
${rows}
EOF
  rm -f "${body}"
  printf '%s\n' "${n}"
}

cleanup() {
  (
    set +eu
    echo "==> Cleanup: dropping leftover state + AWS resources"
    if [ -f "${LOCAL_DIST}" ]; then
      node "${LOCAL_DIST}" destroy "${STACK}" \
        --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --force >/dev/null 2>&1
      node "${LOCAL_DIST}" state destroy "${CHILD_STACK}" \
        --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
      node "${LOCAL_DIST}" state destroy "${STACK}" \
        --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
    fi
    aws ssm delete-parameter --name "${CHILD_PARAM_NAME}" --region "${REGION}" >/dev/null 2>&1
    aws secretsmanager delete-secret --secret-id "${SECRET_NAME}" \
      --force-delete-without-recovery --region "${REGION}" >/dev/null 2>&1
    if [ -n "${STATE_BUCKET:-}" ]; then
      # Noncurrent only: on failure traps the live state.json may be the only record of standing
      # resources.
      s3_purge_prefix_versions "${STATE_BUCKET}" "${PARENT_PREFIX:-}" noncurrent
      s3_purge_prefix_versions "${STATE_BUCKET}" "${CHILD_PREFIX:-}" noncurrent
    fi
    rm -rf "${WORK_DIR:-/nonexistent-cdkd-scrub-nested}"
  )
}

# Signal traps must exit: a bash handler otherwise resumes the interrupted phase and may exit 0.
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET env var is required" >&2
  exit 1
fi
if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: local binary not built at ${LOCAL_DIST} - run 'vp run build' from repo root first" >&2
  exit 1
fi

echo "=== cdkd scrub over a nested-stack child record (#2252) ==="
echo "Stack:        ${STACK}"
echo "Child stack:  ${CHILD_STACK}"
echo "Region:       ${REGION}"
echo "State bucket: ${STATE_BUCKET}"

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  pnpm install --ignore-workspace --prefer-offline
fi

echo "==> Pre-run cleanup"
cleanup
WORK_DIR="$(mktemp -d)"

# Secret deletion is async: wait, or re-creating the name fails "already scheduled for deletion".
assert_gone_eventually 60 "leftover secret ${SECRET_NAME} from an earlier run" \
  aws secretsmanager describe-secret --secret-id "${SECRET_NAME}" --region "${REGION}"

echo "==> Creating the secret out of band"
SECRET_FILE="${WORK_DIR}/secret.json"
( umask 077 && jq -n '{password: env.PW_VALUE, api: env.API_VALUE, stage: env.STAGE_VALUE_4479}' > "${SECRET_FILE}" )
aws secretsmanager create-secret --name "${SECRET_NAME}" \
  --secret-string "file://${SECRET_FILE}" \
  --region "${REGION}" >/dev/null
rm -f "${SECRET_FILE}"

echo "==> Phase 1: deploy"
run_cdkd deploy deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
DEPLOY_RC=${CDKD_RC}
DEPLOY_OUT="$(cat "${WORK_DIR}/deploy.txt")"
assert_no_plaintext_in "phase 1 deploy output" "${DEPLOY_OUT}"
if [ "${DEPLOY_RC}" -ne 0 ]; then
  echo "FAIL: phase 1 deploy exited ${DEPLOY_RC}" >&2
  printf '%s\n' "${DEPLOY_OUT}" | tail -40 >&2
  exit 1
fi

aws s3api get-object --bucket "${STATE_BUCKET}" --key "${CHILD_KEY}" --region "${REGION}" \
  "${WORK_DIR}/child-deployed.json" >/dev/null
for path in '.resources.PwParam.properties.Value' '.outputs.PwOut'; do
  got="$(jq -r "${path}" "${WORK_DIR}/child-deployed.json")"
  if [ "${got}" != "${SECRET_EXPR}" ]; then
    echo "FAIL: premise: child ${path} after deploy is not the secret expression" >&2
    exit 1
  fi
done
aws s3api get-object --bucket "${STATE_BUCKET}" --key "${PARENT_KEY}" --region "${REGION}" \
  "${WORK_DIR}/parent-deployed.json" >/dev/null
if [ "$(jq -r '.outputs.ApiOut' "${WORK_DIR}/child-deployed.json")" != "${API_EXPR}" ] \
  || [ "$(jq -r '.resources.Child.attributes["Outputs.ApiOut"]' "${WORK_DIR}/parent-deployed.json")" != "${API_EXPR}" ]; then
  echo "FAIL: premise: the child's ApiOut output and the parent's Outputs.ApiOut attribute are not the expression after deploy" >&2
  exit 1
fi
if holds_plaintext "${WORK_DIR}/parent-deployed.json"; then
  echo "FAIL: premise: the deployed parent record already holds a plaintext" >&2
  exit 1
fi
if holds_plaintext "${WORK_DIR}/child-deployed.json"; then
  echo "FAIL: premise: the deployed child record already holds the plaintext" >&2
  exit 1
fi
LIVE="$(aws ssm get-parameter --name "${CHILD_PARAM_NAME}" --region "${REGION}" \
  --query 'Parameter.Value' --output text)"
if [ "${LIVE}" != "${PW_VALUE}" ]; then
  echo "FAIL: the live child parameter does not hold the resolved secret" >&2
  exit 1
fi
if [ "$(jq -r '.outputs.PseudoOut' "${WORK_DIR}/child-deployed.json")" != '***' ]; then
  echo "FAIL: premise: the child's PseudoOut, which reads a NoEcho parameter, is not stored as *** whole after deploy" >&2
  exit 1
fi
# The child's AWS::StackName as the deploy resolved it: a seed spelling it is the one a partial mask
# would keep in the clear.
CHILD_CFN_NAME="$(jq -r '.outputs.ChildName' "${WORK_DIR}/child-deployed.json")"
if ! [[ "${CHILD_CFN_NAME}" =~ ^[A-Za-z][-A-Za-z0-9]*$ ]]; then
  echo "FAIL: premise: the child's ChildName output is not a CloudFormation stack name (got '${CHILD_CFN_NAME}')" >&2
  exit 1
fi
echo "    OK: child record holds the expression; the live parameter holds the secret"

echo "==> Phase 1b: cdkd diff --recursive --fail over a secret-fed condition (#4479)"
if [ "$(jq -r '.resources.PwParam.properties.Description' "${WORK_DIR}/child-deployed.json")" != "scrub-nested-child live" ] \
  || [ "$(jq -r '.outputs.Size4479' "${WORK_DIR}/child-deployed.json")" != "big-4479" ]; then
  echo "FAIL: premise: the deploy did not take the TRUE branch of IsLive4479 in both slots" >&2
  exit 1
fi
run_cdkd diff-clean diff "${STACK}" --recursive --fail --state-bucket "${STATE_BUCKET}" --region "${REGION}"
DIFF_CLEAN_RC=${CDKD_RC}
DIFF_CLEAN_OUT="$(cat "${WORK_DIR}/diff-clean.txt")"
assert_no_plaintext_in "phase 1b diff output" "${DIFF_CLEAN_OUT}"
if [ "${DIFF_CLEAN_RC}" -ne 0 ]; then
  echo "FAIL: 'cdkd diff --recursive --fail' exited ${DIFF_CLEAN_RC} on the unchanged tree (an Fn::If on IsLive4479 took the FALSE branch?)" >&2
  printf '%s\n' "${DIFF_CLEAN_OUT}" | tail -40 >&2
  exit 1
fi
if [ "$(jq -r '.conditionVerdicts.IsLive4479.verdict' "${WORK_DIR}/child-deployed.json")" != "true" ] \
  || ! jq -e '.conditionVerdicts.IsLive4479.fingerprint | test("^sha256:[0-9a-f]{64}$")' \
    "${WORK_DIR}/child-deployed.json" >/dev/null; then
  echo "FAIL: the child record carries no recorded TRUE verdict for IsLive4479" >&2
  exit 1
fi
for edit in literal swap; do
  CDKD_4479_EDIT="${edit}" run_cdkd "diff-${edit}" diff "${STACK}" --recursive --fail \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}"
  edit_rc=${CDKD_RC}
  edit_out="$(cat "${WORK_DIR}/diff-${edit}.txt")"
  assert_no_plaintext_in "phase 1b ${edit} diff output" "${edit_out}"
  if [ "${edit_rc}" -ne 1 ] \
    || ! grep -qF 'scrub-nested-child other' <<<"${edit_out}"; then
    echo "FAIL: 'cdkd diff --recursive --fail' with CDKD_4479_EDIT=${edit} exited ${edit_rc} or did not show the Description moving to 'scrub-nested-child other'" >&2
    printf '%s\n' "${edit_out}" | tail -40 >&2
    exit 1
  fi
done
# The condition reads a secret-fed parameter, so the diff names the output and no branch.
if ! grep -qF '[~] Size4479' "${WORK_DIR}/diff-literal.txt"; then
  echo "FAIL: the literal edit did not report the Size4479 output as changing" >&2
  exit 1
fi
if grep -qF 'small-4479' "${WORK_DIR}/diff-swap.txt"; then
  echo "FAIL: the swap diff took the FALSE branch of the Size4479 output" >&2
  exit 1
fi
echo "    OK: unchanged tree diffs clean; a condition edit and a branch swap are reported"

echo "==> Phase 2: seeding the child record as a pre-#1903 binary wrote it"
jq '.resources.PwParam.properties.Value = env.PW_VALUE | .outputs.PwOut = env.PW_VALUE' \
  "${WORK_DIR}/child-deployed.json" > "${WORK_DIR}/child-seeded.json"
aws s3api put-object --bucket "${STATE_BUCKET}" --key "${CHILD_KEY}" --region "${REGION}" \
  --body "${WORK_DIR}/child-seeded.json" >/dev/null
aws s3api get-object --bucket "${STATE_BUCKET}" --key "${CHILD_KEY}" --region "${REGION}" \
  "${WORK_DIR}/child-seeded-readback.json" >/dev/null
SEEDED_HITS="$(jq -r '[.resources.PwParam.properties.Value, .outputs.PwOut] | map(select(. == env.PW_VALUE)) | length' \
  "${WORK_DIR}/child-seeded-readback.json")"
if [ "${SEEDED_HITS}" -ne 2 ]; then
  echo "FAIL: premise: the seeded child record does not hold the plaintext in both positions" >&2
  exit 1
fi
echo "    OK: the child record now holds the plaintext in the resource and the output"

jq '.resources.Child.attributes["Outputs.ApiOut"] = env.API_VALUE' \
  "${WORK_DIR}/parent-deployed.json" > "${WORK_DIR}/parent-seeded.json"
aws s3api put-object --bucket "${STATE_BUCKET}" --key "${PARENT_KEY}" --region "${REGION}" \
  --body "${WORK_DIR}/parent-seeded.json" >/dev/null
aws s3api get-object --bucket "${STATE_BUCKET}" --key "${PARENT_KEY}" --region "${REGION}" \
  "${WORK_DIR}/parent-seeded-readback.json" >/dev/null
if [ "$(jq -r '.resources.Child.attributes["Outputs.ApiOut"] == env.API_VALUE' "${WORK_DIR}/parent-seeded-readback.json")" != "true" ]; then
  echo "FAIL: premise: the seeded parent record does not hold the child output's plaintext" >&2
  exit 1
fi
echo "    OK: the parent row's Outputs.ApiOut attribute now holds the child's own plaintext"

echo "==> Phase 3: cdkd scrub --dry-run --fail must exit 1 over the child"
run_cdkd scrub-dry scrub "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --dry-run --fail
DRY_RC=${CDKD_RC}
DRY_OUT="$(cat "${WORK_DIR}/scrub-dry.txt")"
assert_no_plaintext_in "cdkd scrub --dry-run output" "${DRY_OUT}"
DRY_LINE="$(printf '%s\n' "${DRY_OUT}" | grep -F "resource record(s) in ${CHILD_STACK}" || true)"
if [ "${DRY_RC}" -eq 0 ]; then
  echo "FAIL: --dry-run --fail exited 0 over a child record holding plaintext -- the #2252 false green" >&2
  printf '%s\n' "${DRY_OUT}" | tail -20 >&2
  exit 1
fi
if [ "${DRY_RC}" -ne 1 ]; then
  echo "FAIL: --dry-run --fail exited ${DRY_RC}, expected 1 (found plaintext)" >&2
  printf '%s\n' "${DRY_OUT}" | tail -20 >&2
  exit 1
fi
if [ -z "${DRY_LINE}" ] || ! grep -qF 'Would scrub' <<<"${DRY_LINE}"; then
  echo "FAIL: --dry-run --fail exited 1 but printed no 'Would scrub ... in ${CHILD_STACK}' line (wording drift?)" >&2
  printf '%s\n' "${DRY_OUT}" | tail -20 >&2
  exit 1
fi
aws s3api get-object --bucket "${STATE_BUCKET}" --key "${CHILD_KEY}" --region "${REGION}" \
  "${WORK_DIR}/child-after-dry.json" >/dev/null
if ! cmp -s "${WORK_DIR}/child-after-dry.json" "${WORK_DIR}/child-seeded-readback.json"; then
  echo "FAIL: --dry-run changed the child record" >&2
  exit 1
fi
if ! grep -qF "Would scrub 1 nested-stack output attribute(s) in ${STACK}" <<<"${DRY_OUT}"; then
  echo "FAIL: --dry-run printed no 'Would scrub 1 nested-stack output attribute(s) in ${STACK}' line (#3961)" >&2
  printf '%s\n' "${DRY_OUT}" | tail -20 >&2
  exit 1
fi
aws s3api get-object --bucket "${STATE_BUCKET}" --key "${PARENT_KEY}" --region "${REGION}" \
  "${WORK_DIR}/parent-after-dry.json" >/dev/null
if ! cmp -s "${WORK_DIR}/parent-after-dry.json" "${WORK_DIR}/parent-seeded-readback.json"; then
  echo "FAIL: --dry-run changed the parent record" >&2
  exit 1
fi
echo "    OK: the gate names the child and the parent attribute and exits 1; nothing was written"

echo "==> Phase 4: cdkd scrub ${STACK} rewrites the child record"
run_cdkd scrub scrub "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}"
SCRUB_RC=${CDKD_RC}
SCRUB_OUT="$(cat "${WORK_DIR}/scrub.txt")"
assert_no_plaintext_in "cdkd scrub output" "${SCRUB_OUT}"
if [ "${SCRUB_RC}" -ne 0 ]; then
  echo "FAIL: cdkd scrub exited ${SCRUB_RC}" >&2
  printf '%s\n' "${SCRUB_OUT}" | tail -20 >&2
  exit 1
fi
if ! grep -qF "Scrubbed 2 resource record(s) in ${CHILD_STACK}" <<<"${SCRUB_OUT}"; then
  echo "FAIL: cdkd scrub printed no 'Scrubbed 2 resource record(s) in ${CHILD_STACK}' line" >&2
  printf '%s\n' "${SCRUB_OUT}" | tail -20 >&2
  exit 1
fi
aws s3api get-object --bucket "${STATE_BUCKET}" --key "${CHILD_KEY}" --region "${REGION}" \
  "${WORK_DIR}/child-scrubbed.json" >/dev/null
for path in '.resources.PwParam.properties.Value' '.outputs.PwOut'; do
  got="$(jq -r "${path}" "${WORK_DIR}/child-scrubbed.json")"
  if [ "${got}" != "${SECRET_EXPR}" ]; then
    echo "FAIL: child ${path} after scrub is not the secret expression" >&2
    exit 1
  fi
done
if holds_plaintext "${WORK_DIR}/child-scrubbed.json"; then
  echo "FAIL: the CURRENT child state.json still holds the plaintext after scrub" >&2
  exit 1
fi
if ! grep -qF "Scrubbed 1 nested-stack output attribute(s) in ${STACK}" <<<"${SCRUB_OUT}"; then
  echo "FAIL: cdkd scrub printed no 'Scrubbed 1 nested-stack output attribute(s) in ${STACK}' line (#3961)" >&2
  printf '%s\n' "${SCRUB_OUT}" | tail -20 >&2
  exit 1
fi
aws s3api get-object --bucket "${STATE_BUCKET}" --key "${PARENT_KEY}" --region "${REGION}" \
  "${WORK_DIR}/parent-scrubbed.json" >/dev/null
if [ "$(jq -r '.resources.Child.attributes["Outputs.ApiOut"]' "${WORK_DIR}/parent-scrubbed.json")" != "${API_EXPR}" ]; then
  echo "FAIL: the parent's Outputs.ApiOut attribute is not the child output's expression after scrub (#3961)" >&2
  exit 1
fi
if holds_plaintext "${WORK_DIR}/parent-scrubbed.json"; then
  echo "FAIL: the CURRENT parent state.json still holds a plaintext after scrub (#3961)" >&2
  exit 1
fi
LIVE="$(aws ssm get-parameter --name "${CHILD_PARAM_NAME}" --region "${REGION}" \
  --query 'Parameter.Value' --output text)"
if [ "${LIVE}" != "${PW_VALUE}" ]; then
  echo "FAIL: cdkd scrub changed the live child parameter" >&2
  exit 1
fi
echo "    OK: the current child record holds the expression and no plaintext"

echo "==> Phase 5: scrub purged the pre-scrub versions of the keys it rewrote"
if ! VERSIONING="$(aws s3api get-bucket-versioning --bucket "${STATE_BUCKET}" \
  --region "${REGION}" --query 'Status' --output text)"; then
  echo "FAIL: could not read the state bucket's versioning status" >&2
  exit 1
fi
if [ "${VERSIONING}" != "Enabled" ]; then
  echo "FAIL: premise: the state bucket is not versioned (Status=${VERSIONING}) -- the purge is unobservable" >&2
  exit 1
fi
if grep -qF "Could not purge noncurrent versions" <<<"${SCRUB_OUT}"; then
  echo "FAIL: cdkd scrub warned that it could not purge -- the assertions below would fail for a grant, not the code" >&2
  printf '%s\n' "${SCRUB_OUT}" | tail -20 >&2
  exit 1
fi
if ! grep -qF "were purged, unless a warning above says otherwise" <<<"${SCRUB_OUT}"; then
  echo "FAIL: cdkd scrub's summary does not claim the purge of the rewritten state.json's earlier versions" >&2
  printf '%s\n' "${SCRUB_OUT}" | tail -20 >&2
  exit 1
fi
for key in "${CHILD_KEY}" "${PARENT_KEY}"; do
  if ! SURVIVING="$(count_plaintext_versions "${key}")"; then
    echo "FAIL: could not read the versions of ${key}" >&2
    exit 1
  fi
  if [ "${SURVIVING}" -ne 0 ]; then
    echo "FAIL: ${SURVIVING} version(s) of ${key} still hold the seeded plaintext after cdkd scrub -- the purge did not run" >&2
    exit 1
  fi
done
for prefix in "${CHILD_PREFIX}" "${PARENT_PREFIX}"; do
  if ! LEFT="$(count_plaintext_versions "${prefix}")"; then
    echo "FAIL: could not read the versions under ${prefix}" >&2
    exit 1
  fi
  if [ "${LEFT}" -ne 0 ]; then
    echo "FAIL: ${LEFT} surviving version(s) under ${prefix} still hold the plaintext" >&2
    exit 1
  fi
done
echo "    OK: no version of either record, nor under either stack's prefix, holds the plaintext"

echo "==> Phase 5b: cdkd scrub stores a child output embedding a NoEcho parameter as the deploy does (#9366)"
aws s3api get-object --bucket "${STATE_BUCKET}" --key "${CHILD_KEY}" --region "${REGION}" \
  "${WORK_DIR}/child-before-pseudo.json" >/dev/null
PSEUDO_PLAIN="${ACCOUNT_ID}:${CHILD_CFN_NAME}:${CDKD_PSEUDO_TOKEN}"
export PSEUDO_PLAIN
jq '.outputs.PseudoOut = env.PSEUDO_PLAIN' "${WORK_DIR}/child-before-pseudo.json" \
  > "${WORK_DIR}/child-pseudo-seeded.json"
aws s3api put-object --bucket "${STATE_BUCKET}" --key "${CHILD_KEY}" --region "${REGION}" \
  --body "${WORK_DIR}/child-pseudo-seeded.json" >/dev/null
run_cdkd scrub-pseudo scrub "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}"
if [ "${CDKD_RC}" -ne 0 ]; then
  echo "FAIL: cdkd scrub over the seeded PseudoOut exited ${CDKD_RC}" >&2
  tail -20 "${WORK_DIR}/scrub-pseudo.txt" >&2
  exit 1
fi
aws s3api get-object --bucket "${STATE_BUCKET}" --key "${CHILD_KEY}" --region "${REGION}" \
  "${WORK_DIR}/child-pseudo-scrubbed.json" >/dev/null
PSEUDO_SCRUBBED="$(jq -r '.outputs.PseudoOut' "${WORK_DIR}/child-pseudo-scrubbed.json")"
if [ "${PSEUDO_SCRUBBED}" != '***' ]; then
  echo "FAIL: cdkd scrub stored PseudoOut as '${PSEUDO_SCRUBBED//${CDKD_PSEUDO_TOKEN}/<token>}', not the deploy's '***'" >&2
  exit 1
fi
echo "    OK: scrub stored the seeded PseudoOut exactly as the deploy did"

echo "==> Phase 6:cdkd scrub --dry-run --fail exits 0 over the repaired child and parent"
run_cdkd scrub-clean scrub "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --dry-run --fail
CLEAN_RC=${CDKD_RC}
CLEAN_OUT="$(cat "${WORK_DIR}/scrub-clean.txt")"
assert_no_plaintext_in "second cdkd scrub --dry-run output" "${CLEAN_OUT}"
if [ "${CLEAN_RC}" -ne 0 ]; then
  echo "FAIL: --dry-run --fail exited ${CLEAN_RC} over a repaired child" >&2
  printf '%s\n' "${CLEAN_OUT}" | tail -20 >&2
  exit 1
fi
if ! grep -qF "No plaintext secrets found in ${CHILD_STACK}" <<<"${CLEAN_OUT}"; then
  echo "FAIL: the clean run printed no 'No plaintext secrets found in ${CHILD_STACK}' line -- was the child visited?" >&2
  printf '%s\n' "${CLEAN_OUT}" | tail -20 >&2
  exit 1
fi
echo "    OK: the child is visited and reported clean"

echo "==> Phase 6b: a superseded plaintext survives a plain scrub and is purged by --purge-history"
aws s3api put-object --bucket "${STATE_BUCKET}" --key "${CHILD_KEY}" --region "${REGION}" \
  --body "${WORK_DIR}/child-seeded.json" >/dev/null
aws s3api put-object --bucket "${STATE_BUCKET}" --key "${CHILD_KEY}" --region "${REGION}" \
  --body "${WORK_DIR}/child-scrubbed.json" >/dev/null
if ! HELD="$(count_plaintext_versions "${CHILD_KEY}")"; then
  echo "FAIL: could not read the versions of ${CHILD_KEY}" >&2
  exit 1
fi
if [ "${HELD}" -lt 1 ]; then
  echo "FAIL: premise: no version of ${CHILD_KEY} holds the re-seeded plaintext" >&2
  exit 1
fi

run_cdkd purge-dry scrub "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --dry-run --purge-history
if [ "${CDKD_RC}" -eq 0 ]; then
  echo "FAIL: cdkd scrub --dry-run --purge-history exited 0; it must be refused" >&2
  exit 1
fi
if ! grep -qF -- "cannot be used with option '--dry-run'" "${WORK_DIR}/purge-dry.txt"; then
  echo "FAIL: cdkd scrub --dry-run --purge-history failed, but not with the option-conflict refusal" >&2
  tail -5 "${WORK_DIR}/purge-dry.txt" >&2
  exit 1
fi
assert_no_plaintext_in "cdkd scrub --dry-run --purge-history output" "$(cat "${WORK_DIR}/purge-dry.txt")"

run_cdkd plain-rerun scrub "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}"
PLAIN_OUT="$(cat "${WORK_DIR}/plain-rerun.txt")"
assert_no_plaintext_in "cdkd scrub (plain re-run) output" "${PLAIN_OUT}"
if [ "${CDKD_RC}" -ne 0 ]; then
  echo "FAIL: the plain cdkd scrub re-run exited ${CDKD_RC}" >&2
  printf '%s\n' "${PLAIN_OUT}" | tail -20 >&2
  exit 1
fi
if ! KEPT="$(count_plaintext_versions "${CHILD_KEY}")"; then
  echo "FAIL: could not read the versions of ${CHILD_KEY}" >&2
  exit 1
fi
if [ "${KEPT}" -lt "${HELD}" ]; then
  echo "FAIL: a plaintext version of ${CHILD_KEY} was purged by --dry-run or a plain scrub -- the recovery history must be kept without --purge-history" >&2
  exit 1
fi

run_cdkd purge-history scrub "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --purge-history
PURGE_OUT="$(cat "${WORK_DIR}/purge-history.txt")"
assert_no_plaintext_in "cdkd scrub --purge-history output" "${PURGE_OUT}"
if [ "${CDKD_RC}" -ne 0 ]; then
  echo "FAIL: cdkd scrub --purge-history exited ${CDKD_RC}" >&2
  printf '%s\n' "${PURGE_OUT}" | tail -20 >&2
  exit 1
fi
if ! grep -qF -- "--purge-history: on a VERSIONED state bucket, the earlier state.json versions of" <<<"${PURGE_OUT}"; then
  echo "FAIL: cdkd scrub --purge-history printed no purge line" >&2
  printf '%s\n' "${PURGE_OUT}" | tail -20 >&2
  exit 1
fi
for prefix in "${CHILD_PREFIX}" "${PARENT_PREFIX}"; do
  if ! LEFT="$(count_plaintext_versions "${prefix}")"; then
    echo "FAIL: could not read the versions under ${prefix}" >&2
    exit 1
  fi
  if [ "${LEFT}" -ne 0 ]; then
    echo "FAIL: ${LEFT} version(s) under ${prefix} still hold the plaintext after --purge-history" >&2
    exit 1
  fi
done
echo "    OK: kept by a plain scrub and by --dry-run, purged by --purge-history"

echo "==> Phase 7: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "child parameter ${CHILD_PARAM_NAME} still exists after destroy" \
  aws ssm get-parameter --name "${CHILD_PARAM_NAME}" --region "${REGION}"
assert_gone "state file ${CHILD_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${CHILD_KEY}" --region "${REGION}"
assert_gone "state file ${PARENT_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${PARENT_KEY}" --region "${REGION}"

trap - EXIT INT TERM

aws secretsmanager delete-secret --secret-id "${SECRET_NAME}" \
  --force-delete-without-recovery --region "${REGION}" >/dev/null
assert_gone_eventually 60 "out-of-band secret '${SECRET_NAME}' still exists after its force-delete" \
  aws secretsmanager describe-secret --secret-id "${SECRET_NAME}" --region "${REGION}"

s3_purge_prefix_versions "${STATE_BUCKET}" "${PARENT_PREFIX}" all || true
s3_purge_prefix_versions "${STATE_BUCKET}" "${CHILD_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${PARENT_PREFIX}" "scrub-nested-child parent state teardown"
s3_assert_versions_swept "${STATE_BUCKET}" "${CHILD_PREFIX}" "scrub-nested-child child state teardown"
rm -rf "${WORK_DIR}"

echo "[verify] PASS — cdkd scrub repaired a seeded pre-#1903 nested child record through its parent (#2252) and the parent row's child-sourced output attribute (#3961)"
