#!/usr/bin/env bash
# verify.sh — cdkd AWS::IAM::AccessKey SDK provider integ test (issue #1323).
#
# The type is NON_PROVISIONABLE in the CloudFormation registry (no Cloud
# Control handlers) — before the SDK provider, cdkd's pre-flight rejected any
# template declaring it, including the documented CDK CI-credentials pattern
# (iam.AccessKey + piping secretAccessKey into a Secrets Manager secret).
# This test proves the full lifecycle against real AWS:
#
#   Phase 1 (create): deploy user + access key + secret; assert the key is
#     Active on AWS, and the Secrets Manager secret holds the key's
#     create-time-only SecretAccessKey (Fn::GetAtt resolved from cached
#     attributes — there is NO read-back API for it).
#   Phase 1c (issue #7388): `cdkd diff` of a key rotation and of a changed
#     secret value, and `cdkd state show` / `state resources`, print the
#     SecretAccessKey masked.
#   Phase 1d (issue #7409): a credential leaving its stack through an Output
#     stays masked. A nested child's second key, read by the parent through
#     the child's Output, and the first key exported to a consumer stack
#     (Fn::ImportValue): the parent's and the consumer's `cdkd diff` (text and
#     --json) and the parent's `cdkd state show` (with and without
#     --show-nested) print neither key. The consumer is destroyed at its end.
#   Phase 2 (update, CDKD_TEST_UPDATE=true): flip Status to Inactive — the
#     only in-place-mutable property; assert the flip landed, the physical id
#     survived, AND the secret value survived (the provider must not wipe the
#     create-time attributes on update). The same update moves the user and a
#     group from `/` to `/cdkd-moved/` (#3723): IAM must hold the new path and
#     state the ARN read after the move.
#   Phase 2c (go-to-k/cdkd#7538, CDKD_TEST_REMOVAL=true): `Path` removed from
#     the user and the group (asserted ABSENT in the synthesized template
#     first) beside a companion change on each; assert the companions landed,
#     both stay at `/cdkd-moved/` with the same UserId / GroupId (as
#     CloudFormation keeps them), and drift reports neither. Pre-fix cdkd
#     moved both back to `/`. The same phase drops the user's
#     LoginProfile.PasswordResetRequired (Phase 2 set it true; asserted absent
#     in the synth): IAM must still read true (go-to-k/cdkd#7898; pre-fix cdkd
#     sent false).
#   Phase 2d (CDKD_TEST_PATH_ROLLBACK=true): both declared at `/cdkd-rollback/`
#     beside a queue SQS refuses, so the deploy rolls back; assert both are
#     back at `/cdkd-moved/`, put back from the restored record's observed
#     snapshot (the record names no Path). Pre-fix cdkd sent `/`.
#   Phase 2b (issue #6750): add a user created out of band to the group, and
#     assert `cdkd destroy` refuses the group naming that user (as
#     CloudFormation's DeleteConflict does) and leaves the membership.
#   Phase 3 (destroy): tear down; assert the key, user, secret, and state
#     file are gone.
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

# Shared S3 VERSION-sweep helpers (issue #2096). This fixture asserts that the
# create-time IAM SecretAccessKey is CACHED in state `attributes` -- so a real,
# usable AWS credential is in every state.json this fixture writes, by design.
# The state bucket is VERSIONED, so `aws s3 rm` only writes a delete marker and
# each of those credentials stays readable via GetObjectVersion long after the
# IAM user that owned it was deleted.
. ../s3-versions.sh

STACK="CdkdIamAccessKeyExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
# Everything this stack owns in the bucket: state.json, lock.json,
# rollback-journal.json and deployments/**.
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
# Issue #7409: the nested child (a SIBLING prefix of the parent's) and the
# consumer stack hold the keys too, and the shared exports index holds the
# exported SecretAccessKey RESOLVED: KEY-scoped and `noncurrent` only, since
# other stacks share that key (.claude/rules/testing.md).
CHILD_STACK="${STACK}~NestedKeyChild"
CHILD_STATE_KEY="cdkd/${CHILD_STACK}/${REGION}/state.json"
CHILD_PREFIX="$(s3_stack_prefix "${CHILD_STACK}" "${REGION}")"
CONSUMER="CdkdIamAccessKeyConsumer"
CONSUMER_PREFIX="$(s3_stack_prefix "${CONSUMER}" "${REGION}")"
INDEX_KEY="cdkd/_index/${REGION}/exports.json"
NESTED_PARAM="/cdkd-iam-access-key/nested-key-7409"
IMPORTED_PARAM="/cdkd-iam-access-key/imported-key-7409"
# Issue #7831: the consumer's Fn::Join over the imported key.
JOIN_PARAM="/cdkd-iam-access-key/imported-join-7831"
# The producer's exported key (lib/iam-access-key-stack.ts `KEY_SECRET_EXPORT`).
KEY_EXPORT_NAME="CdkdIamAccessKeySecretExport-7409"

USER_NAME="cdkd-iam-access-key-user"
GROUP_NAME="cdkd-iam-access-key-group"
# Issue #6750: the out-of-stack user Phase 2b adds to the group.
OOB_USER="cdkd-iam-access-key-oob-6750"
MOVED_PATH="/cdkd-moved/"
SECRET_NAME="cdkd-iam-access-key-secret"
LOGIN_SECRET_NAME="cdkd-iam-access-key-login-password"

# Resolve the built CLI path without a `cd` into dist/ that fails cryptically
# (aborting under `set -e`) when dist/ is unbuilt -- the friendly guard below
# reports it instead. We are in the fixture dir, three levels below repo root.
LOCAL_DIST="${PWD}/../../../dist/cli.js"

# The user's access-key listing (strict capture — a probe failure aborts the
# run under `set -e` rather than reading as empty).
list_keys() {
  aws iam list-access-keys --user-name "${USER_NAME}" \
    --query 'AccessKeyMetadata[].[AccessKeyId,Status]' --output text
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  rm -f "${DRIFT_OUT:-}"
  # First: a user still in the group refuses its destroy (#6750).
  aws iam remove-user-from-group --group-name "${GROUP_NAME}" --user-name "${OOB_USER}" >/dev/null 2>&1
  aws iam delete-user --user-name "${OOB_USER}" >/dev/null 2>&1
  if [ -x "${LOCAL_DIST}" ]; then
    # The consumer first: its import holds the parent's export (#7409).
    node "${LOCAL_DIST}" state destroy "${CONSUMER}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
    # The `aws s3 rm` above only wrote DELETE MARKERS, leaving the cached
    # SecretAccessKey readable in every prior version. Purge them
    # NONCURRENT-only here: this function also runs from the pre-run sweep and
    # from the failure/INT/TERM traps, where a live state.json may still be the
    # only record of resources that are standing. The success path does the
    # full sweep and asserts the count is zero.
    s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX:-}" noncurrent || true
    s3_purge_prefix_versions "${STATE_BUCKET}" "${CHILD_PREFIX:-}" noncurrent || true
    s3_purge_prefix_versions "${STATE_BUCKET}" "${CONSUMER_PREFIX:-}" noncurrent || true
    s3_purge_key_versions "${STATE_BUCKET}" "${INDEX_KEY:-}" noncurrent || true
  fi
  # Direct sweep in case state-based teardown could not run: every access key
  # on the fixture user, then the user, then the secret (force, no recovery
  # window — a scheduled deletion would block the next run's same-name create).
  local kid
  for kid in $(aws iam list-access-keys --user-name "${USER_NAME}" \
    --query 'AccessKeyMetadata[].AccessKeyId' --output text 2>/dev/null); do
    aws iam delete-access-key --user-name "${USER_NAME}" --access-key-id "${kid}" >/dev/null 2>&1
  done
  aws iam delete-login-profile --user-name "${USER_NAME}" >/dev/null 2>&1
  aws iam delete-user --user-name "${USER_NAME}" >/dev/null 2>&1
  # go-to-k/cdkd#7538: Phase 2c's inline policy refuses DeleteGroup.
  aws iam delete-group-policy --group-name "${GROUP_NAME}" --policy-name cdkd-7538-companion >/dev/null 2>&1
  aws iam delete-group --group-name "${GROUP_NAME}" >/dev/null 2>&1
  aws secretsmanager delete-secret --secret-id "${SECRET_NAME}" \
    --force-delete-without-recovery --region "${REGION}" >/dev/null 2>&1
  aws secretsmanager delete-secret --secret-id "${LOGIN_SECRET_NAME}" \
    --force-delete-without-recovery --region "${REGION}" >/dev/null 2>&1
  aws ssm delete-parameter --name "${NESTED_PARAM}" --region "${REGION}" >/dev/null 2>&1
  aws ssm delete-parameter --name "${IMPORTED_PARAM}" --region "${REGION}" >/dev/null 2>&1
  aws ssm delete-parameter --name "${JOIN_PARAM}" --region "${REGION}" >/dev/null 2>&1
  rm -f "${CMD_OUT:-}" "${CMD_SHOWN:-}"
  [ -n "${WORK_7538:-}" ] && rm -rf "${WORK_7538}"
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

# Issue #7409: every SecretAccessKey this fixture's state records (the parent's
# and the nested child's), read from state, one per line. A missing state file
# reads as none.
state_key_needles() {
  local key
  for key in "${STATE_KEY}" "${CHILD_STATE_KEY}"; do
    aws s3 cp "s3://${STATE_BUCKET}/${key}" - 2>/dev/null |
      jq -r '.resources[]? | select(.resourceType == "AWS::IAM::AccessKey") | .attributes.SecretAccessKey // empty' 2>/dev/null || true
  done
}
# Print a captured command's output only after asserting it holds no
# SecretAccessKey: the ones read so far plus every one state records. A deploy
# prints the stack's Outputs, and KeySecretExport is the key (#7409): the
# template outputs it on purpose and the AWS CDK CLI prints it the same way, so
# that one row is dropped (not judged, not printed) and every other line is.
CMD_OUT=$(mktemp)
CMD_SHOWN=$(mktemp)
print_if_keyless() { # usage: print_if_keyless <label> <file>
  local needle
  grep -vF '.KeySecretExport = ' "$2" >"${CMD_SHOWN}" || true
  while IFS= read -r needle || [ -n "${needle}" ]; do
    [ -n "${needle}" ] || continue
    if grep -qF -- "${needle}" "${CMD_SHOWN}"; then
      echo "FAIL: $1 printed a SecretAccessKey in clear text (output withheld)" >&2
      exit 1
    fi
  done <<<"$(printf '%s\n%s\n' "${SECRET_VALUE_1:-}" "${NESTED_SECRET:-}"; state_key_needles)"
  cat "${CMD_SHOWN}"
}
run_guarded() { # usage: run_guarded <label> <command...>; output printed only once checked
  local label="$1" rc=0
  shift
  "$@" >"${CMD_OUT}" 2>&1 || rc=$?
  print_if_keyless "${label}" "${CMD_OUT}"
  if [ "${rc}" -ne 0 ]; then
    echo "FAIL: ${label} exited ${rc}" >&2
    exit 1
  fi
}

# --- Phase 1: create -------------------------------------------------------
echo "==> Phase 1: deploy (user + access key + secret holding SecretAccessKey)"
run_guarded "Phase 1 deploy" env -u CDKD_TEST_UPDATE -u CDKD_TEST_CONSUMER_SUFFIX -u CDKD_TEST_REMOVAL -u CDKD_TEST_PATH_ROLLBACK node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
if [ -z "${STATE}" ]; then
  echo "FAIL: no state file at s3://${STATE_BUCKET}/${STATE_KEY} after deploy" >&2
  exit 1
fi

KEY_ID_1=$(printf '%s' "${STATE}" | python3 -c "import json,sys; s=json.load(sys.stdin); [print(r['physicalId']) for r in s['resources'].values() if r['resourceType']=='AWS::IAM::AccessKey']")
if [ -z "${KEY_ID_1}" ]; then
  echo "FAIL: no AWS::IAM::AccessKey resource in state after deploy" >&2
  exit 1
fi

KEYS=$(list_keys)
if ! grep -q "${KEY_ID_1}[[:space:]]*Active" <<<"${KEYS}"; then
  echo "FAIL: access key ${KEY_ID_1} is not Active on AWS after create (got: ${KEYS})" >&2
  exit 1
fi
echo "    OK: access key ${KEY_ID_1} exists and is Active"

# The create-time-only SecretAccessKey must have reached the Secrets Manager
# secret via Fn::GetAtt (resolved from the provider's cached attributes — IAM
# never returns the secret again after CreateAccessKey).
SECRET_VALUE_1=$(aws secretsmanager get-secret-value --secret-id "${SECRET_NAME}" \
  --region "${REGION}" --query 'SecretString' --output text)
if ! grep -qE '^[A-Za-z0-9/+=]{40}$' <<<"${SECRET_VALUE_1}"; then
  echo "FAIL: secret value is not a 40-char IAM secret access key (got length: ${#SECRET_VALUE_1})" >&2
  exit 1
fi
if grep -q 'Fn::GetAtt\|Token' <<<"${SECRET_VALUE_1}"; then
  echo "FAIL: secret value carries an unresolved intrinsic: ${SECRET_VALUE_1}" >&2
  exit 1
fi
echo "    OK: secret holds a resolved 40-char SecretAccessKey"
# Issue #7409: the nested child's key, read by the parent through the child's
# Output into an SSM parameter.
NESTED_SECRET=$(aws ssm get-parameter --name "${NESTED_PARAM}" --region "${REGION}" \
  --query 'Parameter.Value' --output text)
if ! grep -qE '^[A-Za-z0-9/+=]{40}$' <<<"${NESTED_SECRET}" || [ "${NESTED_SECRET}" = "${SECRET_VALUE_1}" ]; then
  echo "FAIL: ${NESTED_PARAM} does not hold the nested child's own 40-char SecretAccessKey (length: ${#NESTED_SECRET})" >&2
  exit 1
fi
echo "    OK: the parent's SSM parameter holds the nested child's SecretAccessKey"

# --- Phase 1c: diff and state print no credential attribute (#7388) --------
# A property reading the key's SecretAccessKey through Fn::GetAtt printed the
# live secret in `cdkd diff` (old side from state, new side resolved from the
# recorded attribute) and in `cdkd state show` / `state resources`. Each output
# must carry the change (sentinel: the SecretString row) and no secret.
echo "==> Phase 1c: cdkd diff / state output must not print the SecretAccessKey"
assert_no_key() { # usage: assert_no_key <label> <file> <rc>
  if grep -qF -- "${SECRET_VALUE_1}" "$2"; then
    echo "FAIL: $1 printed the SecretAccessKey in clear text" >&2
    exit 1
  fi
  # Issue #7409: nor the nested child's key.
  if grep -qF -- "${NESTED_SECRET}" "$2"; then
    echo "FAIL: $1 printed the nested child's SecretAccessKey in clear text" >&2
    exit 1
  fi
  if [ "$3" -ne 0 ]; then
    echo "FAIL: $1 exited $3:" >&2
    cat "$2" >&2
    exit 1
  fi
}
DIFF_OUT=$(mktemp)
for mode in ROTATE SECRET_SUFFIX; do
  for fmt in text json; do
    extra=()
    rc=0
    [ "${fmt}" = json ] && extra=(--json)
    env -u CDKD_TEST_UPDATE "CDKD_TEST_${mode}=true" node "${LOCAL_DIST}" diff "${STACK}" \
      --state-bucket "${STATE_BUCKET}" --region "${REGION}" ${extra[@]+"${extra[@]}"} >"${DIFF_OUT}" 2>&1 || rc=$?
    assert_no_key "cdkd diff (${mode}, ${fmt})" "${DIFF_OUT}" "${rc}"
    grep -q 'SecretString' "${DIFF_OUT}" || { echo "FAIL: cdkd diff (${mode}, ${fmt}) reported no SecretString change" >&2; cat "${DIFF_OUT}" >&2; exit 1; }
  done
done
rc=0
env -u CDKD_TEST_UPDATE CDKD_TEST_SECRET_SUFFIX=true node "${LOCAL_DIST}" diff "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" >"${DIFF_OUT}" 2>&1 || rc=$?
assert_no_key "cdkd diff (SECRET_SUFFIX, text)" "${DIFF_OUT}" "${rc}"
grep -qF 'new: "***-x"' "${DIFF_OUT}" || { echo "FAIL: the suffixed SecretString's new side is not shown as \"***-x\"" >&2; exit 1; }
rc=0
node "${LOCAL_DIST}" state show "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" >"${DIFF_OUT}" 2>&1 || rc=$?
assert_no_key "cdkd state show" "${DIFF_OUT}" "${rc}"
grep -qF "SecretAccessKey: ****${SECRET_VALUE_1: -4}" "${DIFF_OUT}" || { echo "FAIL: cdkd state show does not render the SecretAccessKey masked" >&2; exit 1; }
rc=0
node "${LOCAL_DIST}" state resources "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json >"${DIFF_OUT}" 2>&1 || rc=$?
assert_no_key "cdkd state resources --json" "${DIFF_OUT}" "${rc}"
grep -qF '"SecretAccessKey"' "${DIFF_OUT}" || { echo "FAIL: cdkd state resources --json lists no SecretAccessKey attribute" >&2; exit 1; }
echo "    OK: diff (rotation and suffix, text and --json) and state commands print the key masked"

# --- Phase 1d: a credential passed through an Output stays masked (#7409) ---
# The parent's NestedKeyParam reads the child's SecretAccessKey through
# `Fn::GetAtt [NestedKeyChild, Outputs.<Key>]`, and the consumer's
# ImportedKeyParam reads the parent's exported key through Fn::ImportValue.
# Before #7409 both diffs printed the key on both sides, and `state show`
# printed the parent's row and parameter. CDKD_TEST_CONSUMER_SUFFIX appends
# `-x` to both values (diff only), so each diff carries a Value row whose new
# side is `***-x` (the sentinel).
echo "==> Phase 1d: Output-propagated credentials stay masked (issue #7409)"
# --verbose (issue #7831): the consumer's Fn::Join over the imported key prints
# a `Resolved Fn::Join` line, which run_guarded checks holds no key. The parsed
# marker is `***` after the prefix; the sentinel is the prefix itself, so a
# reworded or absent line fails rather than passing vacuously.
assert_join_masked() { # usage: assert_join_masked <label>
  grep -qF 'prefix-7831-' "${CMD_SHOWN}" ||
    { echo "FAIL: $1 printed no line with the Fn::Join prefix (sentinel)" >&2; exit 1; }
  if grep -vqF 'prefix-7831-***' <<<"$(grep -F 'prefix-7831-' "${CMD_SHOWN}")"; then
    echo "FAIL: a line of $1 prints the Fn::Join prefix without the masked key" >&2
    exit 1
  fi
}
run_guarded "Phase 1d consumer deploy" env -u CDKD_TEST_UPDATE -u CDKD_TEST_CONSUMER_SUFFIX \
  node "${LOCAL_DIST}" deploy "${CONSUMER}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --verbose
assert_join_masked "the consumer's create deploy --verbose"
# Issue #7831: the producer's deploy marked its exported key in the exports
# index. Only the marker is read (`jq`), never printed: the entry holds the key.
MARKER=$(aws s3 cp "s3://${STATE_BUCKET}/${INDEX_KEY}" - |
  jq -r --arg n "${KEY_EXPORT_NAME}" '.exports[$n].credential // "absent"')
if [ "${MARKER}" != "true" ]; then
  echo "FAIL: the exports index entry ${KEY_EXPORT_NAME} carries credential=${MARKER}, expected true" >&2
  exit 1
fi
# A no-change re-deploy resolves the Fn::Join only in its comparison pass,
# which reads no producer state: the index marker alone masks the line.
run_guarded "Phase 1d consumer no-change deploy" env -u CDKD_TEST_UPDATE -u CDKD_TEST_CONSUMER_SUFFIX \
  node "${LOCAL_DIST}" deploy "${CONSUMER}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --verbose
assert_join_masked "the consumer's no-change deploy --verbose"
IMPORTED_SECRET=$(aws ssm get-parameter --name "${IMPORTED_PARAM}" --region "${REGION}" \
  --query 'Parameter.Value' --output text)
if [ "${IMPORTED_SECRET}" != "${SECRET_VALUE_1}" ]; then
  echo "FAIL: ${IMPORTED_PARAM} does not hold the exported SecretAccessKey (premise; length: ${#IMPORTED_SECRET})" >&2
  exit 1
fi
JOINED_SECRET=$(aws ssm get-parameter --name "${JOIN_PARAM}" --region "${REGION}" \
  --query 'Parameter.Value' --output text)
if [ "${JOINED_SECRET}" != "prefix-7831-${SECRET_VALUE_1}" ]; then
  echo "FAIL: ${JOIN_PARAM} does not hold the prefixed SecretAccessKey (premise; length: ${#JOINED_SECRET})" >&2
  exit 1
fi
unset IMPORTED_SECRET JOINED_SECRET
aws s3api head-object --bucket "${STATE_BUCKET}" --key "${CHILD_STATE_KEY}" >/dev/null ||
  { echo "FAIL: no nested child state at s3://${STATE_BUCKET}/${CHILD_STATE_KEY} (premise)" >&2; exit 1; }
# The deploy marks the row's Output carrying the child's key (names only).
MARKED=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - |
  jq -r '[.resources.NestedKeyChild.secretNamedAttributes[]? | select(startswith("Outputs.") and endswith("SecretAccessKey"))] | length')
if [ "${MARKED}" != "1" ]; then
  echo "FAIL: the NestedKeyChild row names ${MARKED:-no} credential-carrying Outputs in secretNamedAttributes, expected 1" >&2
  exit 1
fi
for stack in "${STACK}" "${CONSUMER}"; do
  for fmt in text json; do
    extra=()
    rc=0
    [ "${fmt}" = json ] && extra=(--json)
    env -u CDKD_TEST_UPDATE CDKD_TEST_CONSUMER_SUFFIX=true node "${LOCAL_DIST}" diff "${stack}" \
      --state-bucket "${STATE_BUCKET}" --region "${REGION}" ${extra[@]+"${extra[@]}"} >"${DIFF_OUT}" 2>&1 || rc=$?
    assert_no_key "cdkd diff ${stack} (${fmt})" "${DIFF_OUT}" "${rc}"
    if ! grep -q 'Value' "${DIFF_OUT}" || ! grep -qF '"***-x"' "${DIFF_OUT}"; then
      echo "FAIL: cdkd diff ${stack} (${fmt}) shows no Value row with the masked new side \"***-x\":" >&2
      cat "${DIFF_OUT}" >&2
      exit 1
    fi
  done
done
for nested in "" --show-nested; do
  extra=()
  rc=0
  [ -n "${nested}" ] && extra=("${nested}")
  node "${LOCAL_DIST}" state show "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
    ${extra[@]+"${extra[@]}"} >"${DIFF_OUT}" 2>&1 || rc=$?
  assert_no_key "cdkd state show ${nested:-(parent only)}" "${DIFF_OUT}" "${rc}"
  grep -qF "****${NESTED_SECRET: -4}" "${DIFF_OUT}" ||
    { echo "FAIL: cdkd state show ${nested:-(parent only)} does not render the nested key's Value masked" >&2; cat "${DIFF_OUT}" >&2; exit 1; }
done
run_guarded "Phase 1d consumer destroy" node "${LOCAL_DIST}" destroy "${CONSUMER}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "parameter ${IMPORTED_PARAM} still exists after the consumer's destroy" \
  aws ssm get-parameter --name "${IMPORTED_PARAM}" --region "${REGION}"
assert_gone "parameter ${JOIN_PARAM} still exists after the consumer's destroy" \
  aws ssm get-parameter --name "${JOIN_PARAM}" --region "${REGION}"
rm -f "${DIFF_OUT}"
echo "    OK: parent and consumer diffs (text and --json) and state show print neither key"

# --- Phase 1b: the login profile's PasswordResetRequired is drift (#6755) ---
# Before go-to-k/cdkd#6755 the user readback never read the login profile, so
# a PasswordResetRequired flipped out of band read as no drift. Flipped on, the
# user must be drifted at LoginProfile.PasswordResetRequired; flipped back by
# hand, clean again. The generated password must appear in no drift output and
# nowhere in state: it is held in a variable and never printed.
echo "==> Phase 1b: flip the login profile's PasswordResetRequired out of band, then drift"
LOGIN_PW=$(aws secretsmanager get-secret-value --secret-id "${LOGIN_SECRET_NAME}" \
  --region "${REGION}" --query 'SecretString' --output text)
[ "${#LOGIN_PW}" -eq 32 ] || { echo "FAIL: the generated login password is ${#LOGIN_PW} characters, expected 32" >&2; exit 1; }
if grep -qF -- "${LOGIN_PW}" <<<"${STATE}"; then
  echo "FAIL: the login password is in state.json in plaintext" >&2
  exit 1
fi
USER_ID=$(printf '%s' "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::IAM::User") | .key] | first // ""')
[ -n "${USER_ID}" ] || { echo "FAIL: no AWS::IAM::User in state" >&2; exit 1; }
DRIFT_OUT=$(mktemp)
user_drift() { # usage: user_drift; fills ${DRIFT_OUT}, prints the user's report bucket
  local rc=0
  node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json >"${DRIFT_OUT}" || rc=$?
  case "${rc}" in 0 | 1 | 2) ;; *) echo "FAIL: cdkd drift exited ${rc}" >&2; exit 1 ;; esac
  if grep -qF -- "${LOGIN_PW}" "${DRIFT_OUT}"; then
    echo "FAIL: cdkd drift printed the login password" >&2
    exit 1
  fi
  jq -r --arg id "${USER_ID}" '[.[0] | to_entries[] | select((.value | type) == "array") | .key as $b | .value[]? | objects | select(.logicalId == $id) | $b] | join(",")' "${DRIFT_OUT}"
}
# IAM reads lag its writes: wait until GetLoginProfile shows the flag.
wait_reset_required() { # usage: wait_reset_required <true|false>
  local got="" _i
  for _i in $(seq 1 12); do
    got=$(aws iam get-login-profile --user-name "${USER_NAME}" --query 'LoginProfile.PasswordResetRequired' --output text) || return 1
    # `--output text` renders a boolean as True / False.
    [ "$(tr '[:upper:]' '[:lower:]' <<<"${got}")" = "$1" ] && return 0
    sleep 5
  done
  echo "FAIL: PasswordResetRequired is '${got}' 60s after setting it to $1" >&2
  exit 1
}
BUCKET=$(user_drift)
[ "${BUCKET}" = "clean" ] || { echo "FAIL: ${USER_ID} is '${BUCKET}' right after the deploy, expected clean" >&2; jq '.[0].drifted' "${DRIFT_OUT}" >&2; exit 1; }
if [ "$(printf '%s' "${STATE}" | jq -c --arg id "${USER_ID}" '.resources[$id].observedProperties.LoginProfile // null')" != '{"PasswordResetRequired":false}' ]; then
  echo "FAIL: the deploy-time baseline does not read the login profile back as {PasswordResetRequired: false}" >&2
  exit 1
fi
aws iam update-login-profile --user-name "${USER_NAME}" --password-reset-required
wait_reset_required true || { echo "FAIL: get-login-profile ${USER_NAME} failed while waiting for PasswordResetRequired=true" >&2; exit 1; }
BUCKET=$(user_drift)
if [ "${BUCKET}" != "drifted" ] ||
  ! jq -e --arg id "${USER_ID}" '[.[0].drifted[]? | select(.logicalId == $id) | .changes[]?.path] | index("LoginProfile.PasswordResetRequired") != null' "${DRIFT_OUT}" >/dev/null; then
  echo "FAIL: ${USER_ID} with PasswordResetRequired flipped out of band is '${BUCKET}', expected drifted at LoginProfile.PasswordResetRequired:" >&2
  jq --arg id "${USER_ID}" '.[0].drifted[]? | select(.logicalId == $id)' "${DRIFT_OUT}" >&2
  exit 1
fi
echo "    OK: the flipped PasswordResetRequired is drift at LoginProfile.PasswordResetRequired"
aws iam update-login-profile --user-name "${USER_NAME}" --no-password-reset-required
wait_reset_required false || { echo "FAIL: get-login-profile ${USER_NAME} failed while waiting for PasswordResetRequired=false" >&2; exit 1; }
BUCKET=$(user_drift)
[ "${BUCKET}" = "clean" ] || { echo "FAIL: ${USER_ID} is '${BUCKET}' once PasswordResetRequired is flipped back, expected clean" >&2; exit 1; }
unset LOGIN_PW
rm -f "${DRIFT_OUT}"
echo "    OK: flipped back by hand, the user compares clean again; the password reached no output"

# --- Phase 2: update (Status flip — the only in-place-mutable property) ----
echo "==> Phase 2: update (Status Active -> Inactive)"
run_guarded "Phase 2 deploy" env -u CDKD_TEST_REMOVAL -u CDKD_TEST_PATH_ROLLBACK CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

KEYS=$(list_keys)
if ! grep -q "${KEY_ID_1}[[:space:]]*Inactive" <<<"${KEYS}"; then
  echo "FAIL: access key ${KEY_ID_1} is not Inactive after the Status update (got: ${KEYS})" >&2
  exit 1
fi
echo "    OK: Status flip landed in-place (Inactive)"

# In-place means IN PLACE: the key id must survive the Status update.
KEY_ID_2=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null | python3 -c "import json,sys; s=json.load(sys.stdin); [print(r['physicalId']) for r in s['resources'].values() if r['resourceType']=='AWS::IAM::AccessKey']")
if [ "${KEY_ID_2}" != "${KEY_ID_1}" ]; then
  echo "FAIL: physical id changed across the in-place update (${KEY_ID_1} -> ${KEY_ID_2})" >&2
  exit 1
fi
echo "    OK: physical id stable across the in-place update"

# The create-time secret must SURVIVE the update — the provider omits
# attributes on update precisely so the cached SecretAccessKey is not wiped
# (a partial attribute set would REPLACE the stored attributes).
SECRET_VALUE_2=$(aws secretsmanager get-secret-value --secret-id "${SECRET_NAME}" \
  --region "${REGION}" --query 'SecretString' --output text)
if [ "${SECRET_VALUE_2}" != "${SECRET_VALUE_1}" ]; then
  echo "FAIL: secret value changed across the Status update — the cached SecretAccessKey was not preserved" >&2
  exit 1
fi
CACHED_SECRET=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null | python3 -c "import json,sys; s=json.load(sys.stdin); [print(r['attributes'].get('SecretAccessKey','')) for r in s['resources'].values() if r['resourceType']=='AWS::IAM::AccessKey']")
if [ "${CACHED_SECRET}" != "${SECRET_VALUE_1}" ]; then
  echo "FAIL: state attributes no longer carry the create-time SecretAccessKey after update" >&2
  exit 1
fi
echo "    OK: create-time SecretAccessKey survived the update (secret + state attributes)"

# #3723: Path is mutable in place, and cdkd used to send nothing for it on
# update. The deploy succeeded either way, so only IAM's own Path tells.
USER_PATH=$(aws iam get-user --user-name "${USER_NAME}" --query 'User.Path' --output text)
GROUP_PATH=$(aws iam get-group --group-name "${GROUP_NAME}" --query 'Group.Path' --output text)
if [ "${USER_PATH}" != "${MOVED_PATH}" ] || [ "${GROUP_PATH}" != "${MOVED_PATH}" ]; then
  echo "FAIL: the Path update did not reach IAM (user: ${USER_PATH}, group: ${GROUP_PATH}; want ${MOVED_PATH})" >&2
  exit 1
fi
# The ARN embeds the path, so the recorded one must be the moved principal's.
STATE_ARNS=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null | python3 -c "import json,sys; s=json.load(sys.stdin); [print(r.get('attributes',{}).get('Arn','')) for r in s['resources'].values() if r['resourceType'] in ('AWS::IAM::User','AWS::IAM::Group')]")
for want in "user${MOVED_PATH}${USER_NAME}" "group${MOVED_PATH}${GROUP_NAME}"; do
  if ! grep -qF ":${want}" <<<"${STATE_ARNS}"; then
    echo "FAIL: state records no ARN ending in ${want} after the Path update (got: ${STATE_ARNS})" >&2
    exit 1
  fi
done
echo "    OK: user and group moved to ${MOVED_PATH} in place, and state records their new ARNs"

# go-to-k/cdkd#7898 premise: the update turned the forced reset on.
RESET_2=$(aws iam get-login-profile --user-name "${USER_NAME}" --query 'LoginProfile.PasswordResetRequired' --output text)
[ "$(tr '[:upper:]' '[:lower:]' <<<"${RESET_2}")" = "true" ] ||
  { echo "FAIL: Phase 2 premise: PasswordResetRequired is '${RESET_2}' after the update declared true (go-to-k/cdkd#7898)" >&2; exit 1; }
echo "    OK: the update set PasswordResetRequired to true"

# --- Phase 2c: Path removed, both stay (go-to-k/cdkd#7538) -----------------
# CloudFormation updates a user / group whose template drops Path in place and
# keeps the live path (real CloudFormation A/B). Pre-fix cdkd sent NewPath "/".
WORK_7538=$(mktemp -d)
principal_paths() { # usage: principal_paths; prints "<user path> <group path>"
  printf '%s %s\n' \
    "$(aws iam get-user --user-name "${USER_NAME}" --query 'User.Path' --output text)" \
    "$(aws iam get-group --group-name "${GROUP_NAME}" --query 'Group.Path' --output text)"
}
principal_ids() { # usage: principal_ids; prints "<UserId> <GroupId>"
  printf '%s %s\n' \
    "$(aws iam get-user --user-name "${USER_NAME}" --query 'User.UserId' --output text)" \
    "$(aws iam get-group --group-name "${GROUP_NAME}" --query 'Group.GroupId' --output text)"
}
IDS_2=$(principal_ids)

echo "==> Phase 2c: synth the removal template and assert Path is ABSENT"
CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true node "${LOCAL_DIST}" synth --region "${REGION}" \
  --output "${WORK_7538}/synth" >/dev/null
HAS_PATH=$(jq -c '[.Resources[] | select(.Type == "AWS::IAM::User" or .Type == "AWS::IAM::Group")
  | .Properties | has("Path")]' "${WORK_7538}/synth/${STACK}.template.json")
[ "${HAS_PATH}" = "[false,false]" ] ||
  { echo "FAIL: Phase 2c premise: the removal template still declares Path (user, group: ${HAS_PATH})" >&2; exit 1; }
# go-to-k/cdkd#7898: the profile stays, its PasswordResetRequired is gone.
HAS_RESET=$(jq -c '[.Resources[] | select(.Type == "AWS::IAM::User") | .Properties.LoginProfile
  | [has("Password"), has("PasswordResetRequired")]] | first' "${WORK_7538}/synth/${STACK}.template.json")
[ "${HAS_RESET}" = "[true,false]" ] ||
  { echo "FAIL: Phase 2c premise: the removal template's LoginProfile is not {Password} alone ([Password, PasswordResetRequired]: ${HAS_RESET})" >&2; exit 1; }

echo "==> Phase 2c: re-deploy with Path removed from the user and the group"
run_guarded "Phase 2c deploy" env -u CDKD_TEST_PATH_ROLLBACK CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
# The companions prove both updates ran.
TAG_2C=$(aws iam list-user-tags --user-name "${USER_NAME}" --query "Tags[?Key=='cdkd-7538'].Value" --output text)
[ "${TAG_2C}" = "removal" ] ||
  { echo "FAIL: Phase 2c premise: the user's companion tag did not land (got '${TAG_2C}'), so its update never ran" >&2; exit 1; }
POLICIES_2C=$(aws iam list-group-policies --group-name "${GROUP_NAME}" --query 'PolicyNames' --output text)
grep -qxF cdkd-7538-companion <<<"$(tr '\t' '\n' <<<"${POLICIES_2C}")" ||
  { echo "FAIL: Phase 2c premise: the group's companion policy did not land (got '${POLICIES_2C}'), so its update never ran" >&2; exit 1; }
PATHS_2C=$(principal_paths)
if [ "${PATHS_2C}" != "${MOVED_PATH} ${MOVED_PATH}" ]; then
  echo "FAIL: Phase 2c: removing Path moved the principals (user, group: ${PATHS_2C}); CloudFormation keeps ${MOVED_PATH} (go-to-k/cdkd#7538)" >&2
  exit 1
fi
[ "$(principal_ids)" = "${IDS_2}" ] ||
  { echo "FAIL: Phase 2c: the user or group was replaced (ids ${IDS_2} -> $(principal_ids)), expected an in-place update" >&2; exit 1; }
# go-to-k/cdkd#7898: CloudFormation keeps the forced reset when the member is
# removed; pre-fix cdkd sent PasswordResetRequired=false and lifted it.
RESET_2C=$(aws iam get-login-profile --user-name "${USER_NAME}" --query 'LoginProfile.PasswordResetRequired' --output text)
[ "$(tr '[:upper:]' '[:lower:]' <<<"${RESET_2C}")" = "true" ] ||
  { echo "FAIL: Phase 2c: removing PasswordResetRequired lifted the forced reset (got '${RESET_2C}'); CloudFormation keeps true (go-to-k/cdkd#7898)" >&2; exit 1; }
echo "    OK: PasswordResetRequired removed from the template, the forced reset stays"
# No phantom drift: the record names no Path, and its snapshot holds the live one.
DRIFT_7538="${WORK_7538}/drift.json"
DRIFT_RC=0
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json >"${DRIFT_7538}" || DRIFT_RC=$?
case "${DRIFT_RC}" in 0 | 1 | 2) ;; *) echo "FAIL: Phase 2c: cdkd drift exited ${DRIFT_RC}" >&2; exit 1 ;; esac
# The drift output is printed on a failure below: refuse first if it holds the
# login password (as user_drift does in Phase 1b).
LOGIN_PW_2C=$(aws secretsmanager get-secret-value --secret-id "${LOGIN_SECRET_NAME}" \
  --region "${REGION}" --query 'SecretString' --output text)
[ -n "${LOGIN_PW_2C}" ] || { echo "FAIL: Phase 2c: could not read the login password to guard the drift output" >&2; exit 1; }
if grep -qF -- "${LOGIN_PW_2C}" "${DRIFT_7538}"; then
  echo "FAIL: Phase 2c: cdkd drift printed the login password (output withheld)" >&2
  exit 1
fi
unset LOGIN_PW_2C
STATE_2C=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
for type in AWS::IAM::User AWS::IAM::Group; do
  ID_2C=$(printf '%s' "${STATE_2C}" | jq -r --arg t "${type}" '[.resources | to_entries[] | select(.value.resourceType == $t) | .key] | first // ""')
  [ -n "${ID_2C}" ] || { echo "FAIL: Phase 2c: no ${type} in state" >&2; exit 1; }
  BUCKET_2C=$(jq -r --arg id "${ID_2C}" '[.[0] | to_entries[] | select((.value | type) == "array") | .key as $b | .value[]? | objects | select(.logicalId == $id) | $b] | join(",")' "${DRIFT_7538}")
  [ "${BUCKET_2C}" = "clean" ] ||
    { echo "FAIL: Phase 2c: ${type} ${ID_2C} is '${BUCKET_2C}' in drift after the Path removal, expected clean:" >&2
      jq --arg id "${ID_2C}" '.[0].drifted[]? | select(.logicalId == $id) | .changes' "${DRIFT_7538}" >&2; exit 1; }
done
echo "    OK: Path removed from the template, user and group stay at ${MOVED_PATH} in place, no drift"

# --- Phase 2d: a rollback puts the observed Path back ------------------------
echo "==> Phase 2d: deploy /cdkd-rollback/ beside a refused queue; the rollback must restore ${MOVED_PATH}"
DEPLOY_2D_RC=0
env CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true CDKD_TEST_PATH_ROLLBACK=true \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --verbose \
  >"${CMD_OUT}" 2>&1 || DEPLOY_2D_RC=$?
cp "${CMD_OUT}" "${WORK_7538}/deploy2d.log"
print_if_keyless "Phase 2d deploy" "${CMD_OUT}"
DEPLOY_2D_LOG="${WORK_7538}/deploy2d.log"
[ "${DEPLOY_2D_RC}" -ne 0 ] ||
  { echo "FAIL: Phase 2d: the deploy beside the refused DoomedQueue succeeded" >&2; exit 1; }
grep -iE "DoomedQueue.*(fail|error)|(fail|error).*DoomedQueue" "${DEPLOY_2D_LOG}" >/dev/null ||
  { echo "FAIL: Phase 2d: no failure line names DoomedQueue" >&2; exit 1; }
grep -qiF "rollback completed" "${DEPLOY_2D_LOG}" ||
  { echo "FAIL: Phase 2d: the failed deploy did not report a completed rollback" >&2; exit 1; }
if grep -qiE "Rollback completed with [0-9]+ failed|Rollback failed" "${DEPLOY_2D_LOG}"; then
  echo "FAIL: Phase 2d: the rollback reported failed operations" >&2; exit 1
fi
# The premise: the forward deploy moved both before the queue failed.
for principal in "user ${USER_NAME}" "group ${GROUP_NAME}"; do
  grep -qF "Moved ${principal} to path /cdkd-rollback/" "${DEPLOY_2D_LOG}" ||
    { echo "FAIL: Phase 2d premise: the forward deploy never moved ${principal} to /cdkd-rollback/" >&2; exit 1; }
done
if grep -qF "recorded no usable pre-deploy reading" "${DEPLOY_2D_LOG}"; then
  echo "FAIL: Phase 2d: the rollback found no observed snapshot to restore Path from" >&2; exit 1
fi
PATHS_2D=$(principal_paths)
if [ "${PATHS_2D}" != "${MOVED_PATH} ${MOVED_PATH}" ]; then
  echo "FAIL: Phase 2d: after the rollback the principals are at (user, group) ${PATHS_2D}, expected ${MOVED_PATH} back (go-to-k/cdkd#7538)" >&2
  exit 1
fi
[ "$(principal_ids)" = "${IDS_2}" ] ||
  { echo "FAIL: Phase 2d: the user or group was replaced across the rollback" >&2; exit 1; }
echo "    OK: the rollback put both back at ${MOVED_PATH} from the observed snapshot"

# --- Phase 2b: an out-of-stack member refuses the destroy (#6750) ---------
# CloudFormation's delete handler holds no iam:RemoveUserFromGroup, so
# DeleteGroup answers DeleteConflict while a user is still in the group. Before
# #6750 cdkd removed the user from the group and the destroy succeeded.
echo "==> Phase 2b: destroy refuses a group an out-of-stack user is in (issue #6750)"
aws iam create-user --user-name "${OOB_USER}" >/dev/null
aws iam add-user-to-group --group-name "${GROUP_NAME}" --user-name "${OOB_USER}"
# IAM is eventually consistent: wait until the group lists the user, so the
# destroy below meets the membership.
for _ in $(seq 1 15); do
  OOB_LISTED="$(aws iam get-group --group-name "${GROUP_NAME}" \
    --query "length(Users[?UserName=='${OOB_USER}'])" --output text)"
  [ "${OOB_LISTED}" = "1" ] && break
  sleep 2
done
[ "${OOB_LISTED}" = "1" ] || { echo "FAIL: ${GROUP_NAME} never listed ${OOB_USER} (premise)" >&2; exit 1; }
set +e
REFUSE_2B_LOG="$(node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force 2>&1)"
refuse_2b_rc=$?
set -e
REFUSE_2B_PLAIN="$(printf '%s' "${REFUSE_2B_LOG}" | sed $'s/\x1b\\[[0-9;]*m//g')"
if [ "${refuse_2b_rc}" -eq 0 ]; then
  echo "FAIL: destroy succeeded although the out-of-stack user ${OOB_USER} was in ${GROUP_NAME} (issue #6750)" >&2
  exit 1
fi
NEEDLE_2B="group ${GROUP_NAME} still has user(s) ${OOB_USER}, whose membership this destroy did not remove"
if ! grep -qF -- "${NEEDLE_2B}" <<<"${REFUSE_2B_PLAIN}"; then
  echo "FAIL: the refused destroy does not name the out-of-stack user (expected: ${NEEDLE_2B})" >&2
  printf '%s\n' "${REFUSE_2B_PLAIN}" >&2
  exit 1
fi
OOB_MEMBER="$(aws iam get-group --group-name "${GROUP_NAME}" \
  --query "length(Users[?UserName=='${OOB_USER}'])" --output text)"
if [ "${OOB_MEMBER}" != "1" ]; then
  echo "FAIL: the refused destroy removed ${OOB_USER} from ${GROUP_NAME} (member count ${OOB_MEMBER}, expected 1; issue #6750)" >&2
  exit 1
fi
echo "    OK: destroy refused, naming ${OOB_USER}, which is still in the group"
aws iam remove-user-from-group --group-name "${GROUP_NAME}" --user-name "${OOB_USER}"
aws iam delete-user --user-name "${OOB_USER}"

# --- Phase 3: destroy ------------------------------------------------------
echo "==> Phase 3: destroy"
run_guarded "Phase 3 destroy" node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force

assert_gone "user ${USER_NAME} still exists after destroy (key deletion must precede user deletion)" \
  aws iam get-user --user-name "${USER_NAME}"
echo "    OK: user (and its access key) are gone"
assert_gone "group ${GROUP_NAME} still exists after destroy" \
  aws iam get-group --group-name "${GROUP_NAME}"
echo "    OK: group is gone"

# DeleteSecret with ForceDeleteWithoutRecovery is ASYNC: DescribeSecret can
# still return the record (with DeletionDate) for a short window after the
# delete succeeded, so a single immediate probe false-FAILs the leak check
# (observed live 2026-07-31: the probe raced a destroy that had completed
# with 0 errors, and the secret 404'd seconds later). Poll bounded; every
# probe still goes through gone_probe so a throttle / auth error hard-fails
# instead of reading as "gone".
SECRET_GONE=0
for _ in $(seq 1 12); do
  if gone_probe aws secretsmanager describe-secret --secret-id "${SECRET_NAME}" --region "${REGION}"; then
    SECRET_GONE=1
    break
  fi
  sleep 5
done
if [ "${SECRET_GONE}" != "1" ]; then
  echo "FAIL: secret ${SECRET_NAME} still exists 60s after destroy" >&2
  exit 1
fi
echo "    OK: secret is gone"

assert_gone "state file s3://${STATE_BUCKET}/${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state file is gone"
assert_gone "nested child state file s3://${STATE_BUCKET}/${CHILD_STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${CHILD_STATE_KEY}"
assert_gone "parameter ${NESTED_PARAM} still exists after destroy" \
  aws ssm get-parameter --name "${NESTED_PARAM}" --region "${REGION}"
echo "    OK: nested child state and the parent's parameter are gone"

# --- Teardown + VERSION sweep, ON THE SUCCESS PATH -------------------------
# head-object above only looks at the CURRENT object. The bucket is VERSIONED
# (issue #2096), so without this the cached SecretAccessKey survives the run in
# every prior version. The sweep runs HERE, on the normal path, and not only in
# `cleanup` -- a trap-only sweep never runs on a fixture that disarms its trap
# -- and it ASSERTS zero rather than assuming it worked.
echo "==> Final teardown + state-version sweep"
cleanup
trap - EXIT INT TERM
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
s3_purge_prefix_versions "${STATE_BUCKET}" "${CHILD_PREFIX}" all || true
s3_purge_prefix_versions "${STATE_BUCKET}" "${CONSUMER_PREFIX}" all || true
s3_purge_key_versions "${STATE_BUCKET}" "${INDEX_KEY}" noncurrent || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "iam-access-key state teardown"
s3_assert_versions_swept "${STATE_BUCKET}" "${CHILD_PREFIX}" "iam-access-key nested child state teardown"
s3_assert_versions_swept "${STATE_BUCKET}" "${CONSUMER_PREFIX}" "iam-access-key consumer state teardown"
s3_assert_key_versions_swept "${STATE_BUCKET}" "${INDEX_KEY}" noncurrent \
  "iam-access-key exports index (the exported SecretAccessKey)"

echo ""
echo "==> iam-access-key test passed (create + in-place Status and Path update + secret preservation + clean destroy + zero surviving state versions)"
