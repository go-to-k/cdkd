#!/usr/bin/env bash
# verify.sh — cdkd AWS::IAM::AccessKey SDK provider integ test (issue #1323).
#
# The type is NON_PROVISIONABLE in the CloudFormation registry (no Cloud
# Control handlers) — before the SDK provider, cdkd's pre-flight rejected any
# template declaring it, including the documented CDK CI-credentials pattern
# (iam.AccessKey + piping secretAccessKey into a Secrets Manager secret).
# This test proves the full lifecycle against real AWS:
#
#   Phase 1 (create, `deploy --all`): deploy user + access key + secret AND
#     the consumer stack in ONE run (a cross-stack reader gets the key only in
#     the run that creates it, go-to-k/cdkd#8832); assert the key is Active on
#     AWS, and the Secrets Manager secret holds the key's create-time-only
#     SecretAccessKey (Fn::GetAtt resolved from cached attributes — there is
#     NO read-back API for it).
#   Phase 1a (go-to-k/cdkd#8832): no state object holds a SecretAccessKey:
#     the key records' attribute is exactly `***` with SecretAccessKey in
#     noEchoAttributeNames, and every reader's leaf (the secret's
#     SecretString, the nested parameter, the exported Output) is `***`; the
#     shared exports index holds the export as `***` too. The values compared
#     against are read from AWS, never from state.
#   Phase 1c (issue #7388): `cdkd diff` of a key rotation and of a changed
#     secret value, and `cdkd state show` / `state resources`, print the
#     SecretAccessKey masked (`state show` prints the stored `***`).
#   Phase 1d (issue #7409): a credential leaving its stack through an Output
#     stays masked. A nested child's second key, read by the parent through
#     the child's Output, and the first key exported to a consumer stack
#     (Fn::ImportValue): the parent's and the consumer's `cdkd diff` (text and
#     --json) and the parent's `cdkd state show` (with and without
#     --show-nested) print neither key. The consumer's state holds neither
#     (go-to-k/cdkd#8832). The consumer is destroyed at its end.
#   Phase 1h (go-to-k/cdkd#8832): the consumer deployed again in a LATER run
#     (all its readers are new) gets only the producer's `***`: `cdkd diff`
#     warns and exits 0, `cdkd deploy` refuses before any AWS write
#     (MASKED_CROSS_STACK_VALUE); neither parameter nor the consumer's state
#     exists afterwards.
#   Phase 1e (go-to-k/cdkd#8832): a record in the pre-#8832 shape (plaintext
#     attribute and SecretString, no noEchoAttributeNames), planted with
#     s3api, is masked by a no-change `cdkd deploy`; planted again, by
#     `cdkd scrub`.
#   Phase 1f (go-to-k/cdkd#8832, CDKD_TEST_LATE_READER=true): a NEW parameter
#     reading the existing key's secret. `cdkd diff` warns, `cdkd deploy`
#     refuses before any AWS write (CREATE_ONLY_CREDENTIAL_UNAVAILABLE): the
#     parameter is never created, the key and the secret are untouched.
#   Phase 1g (go-to-k/cdkd#8832, CDKD_TEST_ROTATE=true from here on): the
#     Serial bump creates a new key in the same deploy, WITHOUT
#     --force-stateful-recreation; the deploy succeeds, the secret takes its
#     40-char value, the old key is deleted, state holds no plaintext.
#   Phase 1i (go-to-k/cdkd#8832, CDKD_TEST_SECRET_DESCRIPTION=true): only the
#     secret's Description changes. The deploy succeeds without sending
#     SecretString: the AWSCURRENT VersionId is unchanged and state still
#     holds `***`. A second deploy drops the Description again, same checks.
#   Phase 1j (go-to-k/cdkd#8832, CDKD_TEST_SECRET_JSON=true): the secret's
#     SecretString becomes a JSON object embedding the key (Fn::Join).
#     `cdkd diff` warns, `cdkd deploy` refuses before any AWS write
#     (CREATE_ONLY_CREDENTIAL_UNAVAILABLE); the secret's value and VersionId
#     and the user's keys are unchanged.
#   Phase 2 (update, CDKD_TEST_UPDATE=true): flip Status to Inactive — the
#     only in-place-mutable property; assert the flip landed, the physical id
#     survived, AND the secret value survived while state still holds only the
#     mask (go-to-k/cdkd#8832). The same update moves the user and a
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
#   Phase 2e (go-to-k/cdkd#8832, CDKD_TEST_ROTATE=3 + CDKD_TEST_PATH_ROLLBACK):
#     a second rotation lands, then the refused queue rolls the deploy back.
#     Observational: the deploy fails, no state object holds plaintext (every
#     S3 version of the rollback journal included), and a retry of the
#     rotation (without the queue) succeeds and leaves exactly the keys state
#     records on both users.
#   Phase 2f (go-to-k/cdkd#8841, CDKD_TEST_ROTATE=4 + CDKD_TEST_SECRET_REJECTED):
#     a --no-rollback rotation whose secret update Secrets Manager rejects.
#     The journal records the new key's KMS keyed MAC (never the key); a later
#     `cdkd rollback` (a fresh process) reads
#     the secret, its value MACs unequal (the old key's), so the rotation is
#     reversed: state and IAM hold the Phase 2e key alone and the secret's
#     version is unchanged. The landed case (an update AWS applied, then
#     reported failed) has no real-AWS trigger; unit tests cover it.
#
# Secret hygiene: a key is never printed and never passed on a command line
# (visible in `ps`). Every comparison reads its needles from a mode-600 file
# in a mode-700 work directory (`grep -F -f`).
#   Phase 2b (issue #6750): add a user created out of band to the group, and
#     assert `cdkd destroy` refuses the group naming that user (as
#     CloudFormation's DeleteConflict does) and leaves the membership.
#   Phase 3 (destroy): tear down; assert the keys, both users, the secret,
#     and the state file are gone.
#
# Required env vars:
#   STATE_BUCKET — cdkd state bucket (e.g. cdkd-state-{accountId})
#   AWS_REGION   — defaults to us-east-1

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

# Shared S3 VERSION-sweep helpers (issue #2096). State holds the IAM
# SecretAccessKey only as `***` (go-to-k/cdkd#8832), but Phase 1e PLANTS it in
# plaintext (the pre-#8832 shape), and a regression would write it again. The
# state bucket is VERSIONED, so `aws s3 rm` only writes a delete marker and
# each such version stays readable via GetObjectVersion long after the IAM
# user that owned it was deleted.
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
# The nested child's key is on its own user (IAM allows two keys per user, and
# Phase 1g's rotation needs room for a second one on USER_NAME).
NESTED_USER_NAME="cdkd-iam-access-key-nested-user"
# go-to-k/cdkd#8832: Phase 1f's refused late reader.
LATE_PARAM="/cdkd-iam-access-key/late-reader-8832"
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
  local kid user
  for user in "${USER_NAME}" "${NESTED_USER_NAME}"; do
    for kid in $(aws iam list-access-keys --user-name "${user}" \
      --query 'AccessKeyMetadata[].AccessKeyId' --output text 2>/dev/null); do
      aws iam delete-access-key --user-name "${user}" --access-key-id "${kid}" >/dev/null 2>&1
    done
  done
  aws iam delete-login-profile --user-name "${USER_NAME}" >/dev/null 2>&1
  aws iam delete-user --user-name "${USER_NAME}" >/dev/null 2>&1
  aws iam delete-user --user-name "${NESTED_USER_NAME}" >/dev/null 2>&1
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
  aws ssm delete-parameter --name "${LATE_PARAM}" --region "${REGION}" >/dev/null 2>&1
  rm -f "${CMD_OUT:-}" "${CMD_SHOWN:-}"
  [ -n "${WORK_7538:-}" ] && rm -rf "${WORK_7538}"
  # Phase 1e's planted (plaintext) state body lives here.
  [ -n "${WORK_8832:-}" ] && rm -rf "${WORK_8832}"
  # The needle files: every key this run met, in plaintext.
  [ -n "${NEEDLE_DIR:-}" ] && rm -rf "${NEEDLE_DIR}"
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

# Every SecretAccessKey this run has met. State holds only `***`
# (go-to-k/cdkd#8832), so the values come from AWS: the secret's current and
# previous versions (a rotation or a rollback moves the other one to
# AWSPREVIOUS) and the nested parameter, plus every value read earlier in the
# run (KNOWN_SECRETS: a rotated-away key's secret is in AWS no more). A missing
# resource (or secret stage) reads as none, any other read failure FAILs the
# run.
#
# A key is never a command-line argument (`ps` shows argv): refresh_needles
# writes the needles, one per line, to a mode-600 file in a mode-700 directory,
# and every comparison is `grep -F -f "${NEEDLE_FILE}"`. A line shorter than 20
# characters (the CLI's `None`, an empty line) is no needle: a key is 40.
NEEDLE_DIR=$(mktemp -d)
chmod 700 "${NEEDLE_DIR}"
NEEDLE_FILE="${NEEDLE_DIR}/keys"
# Phase 1b / 2c: the generated login password, the same way.
LOGIN_NEEDLE_FILE="${NEEDLE_DIR}/login-password"
KNOWN_SECRETS=""
remember_secret() { # usage: remember_secret <value>
  if [ -n "$1" ]; then
    KNOWN_SECRETS="${KNOWN_SECRETS}$1"$'\n'
  fi
}
read_needle() { # usage: read_needle aws <service> <read-verb> [args...]
  local out
  if out="$("$@" 2>&1)"; then
    printf '%s\n' "${out}"
    return 0
  fi
  grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${out}" && return 0
  echo "FAIL: could not read a key to compare against ($2 $3): ${out}" >&2
  exit 1
}
key_needles() {
  local stage
  for stage in AWSCURRENT AWSPREVIOUS; do
    read_needle aws secretsmanager get-secret-value --secret-id "${SECRET_NAME}" --version-stage "${stage}" \
      --region "${REGION}" --query 'SecretString' --output text
  done
  read_needle aws ssm get-parameter --name "${NESTED_PARAM}" --region "${REGION}" \
    --query 'Parameter.Value' --output text
  printf '%s' "${KNOWN_SECRETS}"
}
# Rewrites ${NEEDLE_FILE} from key_needles. Exits the run when the keys cannot
# be read; returns 1 when there is none to compare against (a vacuous check),
# which refresh_needles_strict turns into a failure.
refresh_needles() { # usage: refresh_needles <label>
  local raw
  raw=$(key_needles) || { echo "FAIL: $1: could not collect the keys to compare against (output withheld)" >&2; exit 1; }
  (umask 077 && awk 'length($0) >= 20' <<<"${raw}" >"${NEEDLE_FILE}")
  [ -s "${NEEDLE_FILE}" ]
}
refresh_needles_strict() { # usage: refresh_needles_strict <label>
  refresh_needles "$1" || { echo "FAIL: $1: no key to compare against (the check would be vacuous)" >&2; exit 1; }
}
# Whether <file> (or stdin, `-`) holds any needle. Never prints a match.
holds_key() { # usage: holds_key <file>|-
  grep -qF -f "${NEEDLE_FILE}" -- "$1"
}
# go-to-k/cdkd#8832: no state object of this fixture may hold a key. Reads each
# named object (it must exist) and compares it to every needle; nothing read
# is printed.
assert_state_keyless() { # usage: assert_state_keyless <label> <state key>...
  local label="$1" key body
  shift
  refresh_needles_strict "${label}"
  for key in "$@"; do
    body=$(aws s3 cp "s3://${STATE_BUCKET}/${key}" -) ||
      { echo "FAIL: ${label}: could not read s3://${STATE_BUCKET}/${key}" >&2; exit 1; }
    [ -n "${body}" ] || { echo "FAIL: ${label}: s3://${STATE_BUCKET}/${key} is empty" >&2; exit 1; }
    if holds_key - <<<"${body}"; then
      echo "FAIL: ${label}: s3://${STATE_BUCKET}/${key} holds a SecretAccessKey in plaintext (value withheld; go-to-k/cdkd#8832)" >&2
      exit 1
    fi
  done
}
# go-to-k/cdkd#8832: the stored shape. Each check is a jq boolean, so no value
# is printed. <checks> is a jq expression over the state body yielding true.
assert_state_shape() { # usage: assert_state_shape <label> <state key> <jq boolean>
  local got
  got=$(aws s3 cp "s3://${STATE_BUCKET}/$2" - | jq -r "$3") ||
    { echo "FAIL: $1: could not read or evaluate s3://${STATE_BUCKET}/$2" >&2; exit 1; }
  [ "${got}" = "true" ] || { echo "FAIL: $1 (got ${got}; values withheld)" >&2; exit 1; }
}
# The parent's masked shape: the key's attribute, its NoEcho name, the
# secret's SecretString, the nested parameter's Value and the exported Output.
PARENT_MASKED='.resources.CiKey.attributes.SecretAccessKey == "***"
  and ((.resources.CiKey.noEchoAttributeNames // []) | index("SecretAccessKey") != null)
  and .resources.CiSecret.properties.SecretString == "***"
  and .resources.NestedKeyParam.properties.Value == "***"
  and .outputs.KeySecretExport == "***"'
CHILD_MASKED='.resources.NestedKey.attributes.SecretAccessKey == "***"
  and ((.resources.NestedKey.noEchoAttributeNames // []) | index("SecretAccessKey") != null)'
# go-to-k/cdkd#8832: the shared exports index stores the exported key as `***`
# (other stacks' entries are not judged; assert_state_keyless covers the body).
INDEX_MASKED=".exports[\"${KEY_EXPORT_NAME}\"].value == \"***\""
# Print a captured command's output only after asserting it holds no
# SecretAccessKey (refresh_needles). A deploy
# prints the stack's Outputs, and KeySecretExport is the key (#7409): the
# template outputs it on purpose and the AWS CDK CLI prints it the same way, so
# that one row is dropped (not judged, not printed) and every other line is.
CMD_OUT=$(mktemp)
CMD_SHOWN=$(mktemp)
print_if_keyless() { # usage: print_if_keyless <label> <file>; returns 1 (output withheld) when no key can be read
  if ! refresh_needles "$1"; then
    echo "FAIL: $1: no key could be read from AWS to check the output against (output withheld)" >&2
    return 1
  fi
  grep -vF '.KeySecretExport = ' "$2" >"${CMD_SHOWN}" || true
  # The exclusion covers that one row only: a second matching line would be
  # an unchecked copy.
  if [ "$(grep -cF '.KeySecretExport = ' "$2" || true)" -gt 1 ]; then
    echo "FAIL: $1 printed more than one KeySecretExport line (output withheld)" >&2
    exit 1
  fi
  if holds_key "${CMD_SHOWN}"; then
    echo "FAIL: $1 printed a SecretAccessKey in clear text (output withheld)" >&2
    exit 1
  fi
  cat "${CMD_SHOWN}"
}
run_guarded() { # usage: run_guarded <label> <command...>; output printed only once checked
  local label="$1" rc=0
  shift
  "$@" >"${CMD_OUT}" 2>&1 || rc=$?
  print_if_keyless "${label}" "${CMD_OUT}" || { echo "FAIL: ${label} exited ${rc}" >&2; exit 1; }
  if [ "${rc}" -ne 0 ]; then
    echo "FAIL: ${label} exited ${rc}" >&2
    exit 1
  fi
}

# --- Phase 1: create -------------------------------------------------------
# Every mode this fixture's stacks read, unset: each deploy below names the
# ones it sets.
NO_MODES=(env -u CDKD_TEST_UPDATE -u CDKD_TEST_REMOVAL -u CDKD_TEST_PATH_ROLLBACK -u CDKD_TEST_ROTATE
  -u CDKD_TEST_LATE_READER -u CDKD_TEST_SECRET_SUFFIX -u CDKD_TEST_CONSUMER_SUFFIX
  -u CDKD_TEST_SECRET_DESCRIPTION -u CDKD_TEST_SECRET_JSON -u CDKD_TEST_SECRET_REJECTED)

# --verbose (issue #7831): the consumer's Fn::Join over the imported key prints
# a `Resolved Fn::Join` line, which run_guarded checks holds no key. Two shapes:
# `prefix` reads the key from the exports index's credential marker and masks
# only the key (`prefix-7831-***`); `whole` is the run that creates the key,
# where the consumer recovers the masked output in memory (go-to-k/cdkd#8832)
# and the whole joined value is a needle (`Resolved Fn::Join: ***`). The
# sentinel is the `Resolved Fn::Join` line itself, so a reworded or absent line
# fails rather than passing vacuously; a prefixed line must always be masked.
assert_join_masked() { # usage: assert_join_masked <prefix|whole> <label>
  grep -qF 'Resolved Fn::Join' "${CMD_SHOWN}" ||
    { echo "FAIL: $2 printed no Resolved Fn::Join line (sentinel)" >&2; exit 1; }
  if grep -F 'prefix-7831-' "${CMD_SHOWN}" | grep -vqF 'prefix-7831-***'; then
    echo "FAIL: a line of $2 prints the Fn::Join prefix without the masked key" >&2
    exit 1
  fi
  case "$1" in
    prefix)
      grep -qF 'prefix-7831-***' "${CMD_SHOWN}" ||
        { echo "FAIL: $2 printed no prefix-7831-*** line" >&2; exit 1; } ;;
    whole)
      grep -qE 'Resolved Fn::Join: (prefix-7831-)?\*\*\*$' "${CMD_SHOWN}" ||
        { echo "FAIL: $2 printed no masked Fn::Join line" >&2; exit 1; } ;;
    *) echo "FAIL: assert_join_masked: unknown shape $1" >&2; exit 1 ;;
  esac
}

# --- Phase 1: create -------------------------------------------------------
# go-to-k/cdkd#8832: the consumer stack (#7409) reads the key's secret through
# Fn::ImportValue, and a cross-stack reader gets the value only in the run that
# creates the key. So both stacks deploy in ONE run (`--all`); a later run
# deploying a new consumer alone is refused (Phase 1h).
echo "==> Phase 1: deploy --all (user + access key + secret holding SecretAccessKey, and the consumer stack)"
run_guarded "Phase 1 deploy --all" "${NO_MODES[@]}" node "${LOCAL_DIST}" deploy --all \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes --verbose
# The consumer's create, in the same run as the producer's.
assert_join_masked whole "the consumer's create deploy (--all --verbose)"
aws s3api head-object --bucket "${STATE_BUCKET}" --key "cdkd/${CONSUMER}/${REGION}/state.json" >/dev/null ||
  { echo "FAIL: Phase 1: --all did not deploy ${CONSUMER} (no state at cdkd/${CONSUMER}/${REGION}/state.json)" >&2; exit 1; }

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
# secret via Fn::GetAtt (resolved in the create deploy itself — IAM never
# returns the secret again after CreateAccessKey, and state keeps only `***`).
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
remember_secret "${SECRET_VALUE_1}"
echo "    OK: secret holds a resolved 40-char SecretAccessKey"
# Issue #7409: the nested child's key, read by the parent through the child's
# Output into an SSM parameter.
NESTED_SECRET=$(aws ssm get-parameter --name "${NESTED_PARAM}" --region "${REGION}" \
  --query 'Parameter.Value' --output text)
if ! grep -qE '^[A-Za-z0-9/+=]{40}$' <<<"${NESTED_SECRET}" || [ "${NESTED_SECRET}" = "${SECRET_VALUE_1}" ]; then
  echo "FAIL: ${NESTED_PARAM} does not hold the nested child's own 40-char SecretAccessKey (length: ${#NESTED_SECRET})" >&2
  exit 1
fi
remember_secret "${NESTED_SECRET}"
echo "    OK: the parent's SSM parameter holds the nested child's SecretAccessKey"

# --- Phase 1a: state holds no SecretAccessKey (go-to-k/cdkd#8832) -----------
# The create deploy handed the real keys to every reader in AWS (asserted
# above); state must keep only the mask, at the key records and at every leaf
# read from them.
echo "==> Phase 1a: state holds every SecretAccessKey only as *** (go-to-k/cdkd#8832)"
assert_state_keyless "Phase 1a" "${STATE_KEY}" "${CHILD_STATE_KEY}" "${INDEX_KEY}"
assert_state_shape "Phase 1a: the parent's key, secret, nested parameter or exported Output is not stored as ***" \
  "${STATE_KEY}" "${PARENT_MASKED}"
assert_state_shape "Phase 1a: the nested child's key is not stored as ***" "${CHILD_STATE_KEY}" "${CHILD_MASKED}"
assert_state_shape "Phase 1a: the exports index entry ${KEY_EXPORT_NAME} is not stored as ***" \
  "${INDEX_KEY}" "${INDEX_MASKED}"
echo "    OK: parent and nested child state and the exports index hold the keys only as ***, with SecretAccessKey named NoEcho"

# --- Phase 1c: diff and state print no credential attribute (#7388) --------
# A property reading the key's SecretAccessKey through Fn::GetAtt printed the
# live secret in `cdkd diff` (old side from state, new side resolved from the
# recorded attribute) and in `cdkd state show` / `state resources`. Each output
# must carry the change (sentinel: the SecretString row) and no secret.
echo "==> Phase 1c: cdkd diff / state output must not print the SecretAccessKey"
assert_no_key() { # usage: assert_no_key <label> <file> <rc>
  # Every key met so far, the nested child's (issue #7409) included.
  refresh_needles_strict "$1"
  if holds_key "$2"; then
    echo "FAIL: $1 printed a SecretAccessKey in clear text (output withheld)" >&2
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
# go-to-k/cdkd#8832: state holds `***`, which `state show` prints as stored
# (it printed `****<last4>` while state held the key).
grep -qE '^ +SecretAccessKey: "?\*\*\*"?$' "${DIFF_OUT}" || { echo "FAIL: cdkd state show does not render the SecretAccessKey as the stored ***" >&2; exit 1; }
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
# The consumer's create ran in Phase 1 (`deploy --all`), beside the producer's.
# go-to-k/cdkd#8832: the exports index holds the exported key as `***`, which
# leaves the #7831 credential marker nothing to mask, so the marker is not
# asserted. Only the comparison is printed, never the value.
INDEX_VALUE_MASKED=$(aws s3 cp "s3://${STATE_BUCKET}/${INDEX_KEY}" - |
  jq -r --arg n "${KEY_EXPORT_NAME}" '(.exports[$n].value // "absent") == "***"') || exit 1
if [ "${INDEX_VALUE_MASKED}" != "true" ]; then
  echo "FAIL: the exports index entry ${KEY_EXPORT_NAME} does not hold the key as ***" >&2
  exit 1
fi
# A no-change re-deploy resolves the Fn::Join only in its comparison pass,
# which reads `***` from the index: the line shows the mask, never the key.
run_guarded "Phase 1d consumer no-change deploy" "${NO_MODES[@]}" \
  node "${LOCAL_DIST}" deploy "${CONSUMER}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --verbose
assert_join_masked prefix "the consumer's no-change deploy --verbose"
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
# go-to-k/cdkd#8832: the consumer's records read the exported key; both store
# `***`, the Fn::Join leaf whole.
assert_state_keyless "Phase 1d" "cdkd/${CONSUMER}/${REGION}/state.json"
assert_state_shape "Phase 1d: the consumer's ImportedKeyParam / ImportedJoinParam Value is not stored as ***" \
  "cdkd/${CONSUMER}/${REGION}/state.json" \
  '.resources.ImportedKeyParam.properties.Value == "***" and .resources.ImportedJoinParam.properties.Value == "***"'
aws s3api head-object --bucket "${STATE_BUCKET}" --key "${CHILD_STATE_KEY}" >/dev/null ||
  { echo "FAIL: no nested child state at s3://${STATE_BUCKET}/${CHILD_STATE_KEY} (premise)" >&2; exit 1; }
# The row's Output carrying the child's key persists as the mask (#8832: the
# child holds the key only as `***`, so there is no plaintext to name in
# secretNamedAttributes; the attribute itself is masked).
MARKED=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - |
  jq -r '[.resources.NestedKeyChild.attributes // {} | to_entries[] | select((.key | startswith("Outputs.")) and (.key | endswith("SecretAccessKey")))] | (length == 1 and all(.value == "***"))') || exit 1
if [ "${MARKED}" != "true" ]; then
  echo "FAIL: the NestedKeyChild row's credential-carrying Outputs attribute is not exactly one masked value (got ${MARKED:-nothing})" >&2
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
  # go-to-k/cdkd#8832: the parameter's Value is stored, and printed, as `***`.
  grep -qE '^ +Value: "?\*\*\*"?$' "${DIFF_OUT}" ||
    { echo "FAIL: cdkd state show ${nested:-(parent only)} does not render the nested key's Value as the stored ***" >&2; cat "${DIFF_OUT}" >&2; exit 1; }
done
run_guarded "Phase 1d consumer destroy" node "${LOCAL_DIST}" destroy "${CONSUMER}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "parameter ${IMPORTED_PARAM} still exists after the consumer's destroy" \
  aws ssm get-parameter --name "${IMPORTED_PARAM}" --region "${REGION}"
assert_gone "parameter ${JOIN_PARAM} still exists after the consumer's destroy" \
  aws ssm get-parameter --name "${JOIN_PARAM}" --region "${REGION}"
rm -f "${DIFF_OUT}"
echo "    OK: parent and consumer diffs (text and --json) and state show print neither key"

# A refusal's parsed markers: its head, the reader's line and the remedy, each a
# fixed string, matched with the ANSI colours stripped. The sentinel is an ERE
# naming the reader and what it reads, independent of the wording around them,
# so a reword fails loudly instead of reading as "not refused".
assert_refusal() { # usage: assert_refusal <label> <head> <line> <remedy> <sentinel ERE>; reads ${CMD_SHOWN}
  local plain
  plain=$(sed $'s/\x1b\\[[0-9;]*m//g' "${CMD_SHOWN}")
  if grep -qF -- "$2" <<<"${plain}" && grep -qF -- "$3" <<<"${plain}" && grep -qF -- "$4" <<<"${plain}"; then
    return 0
  fi
  if grep -qE -- "$5" <<<"${plain}"; then
    echo "FAIL: $1 names the reader and what it reads on one line but not in the expected refusal wording (sentinel: the wording drifted)" >&2
  else
    echo "FAIL: $1 printed no refusal matching: $3" >&2
  fi
  exit 1
}
# The plan-time refusal heads (src/deployment/create-only-credential-reads.ts).
CRED_HEAD="Cannot create, replace or update a resource that needs a credential AWS returns only when it is created:"
XSTACK_HEAD="Cannot create or update a resource that reads a value another stack's state holds only as ***:"

# --- Phase 1h: a new cross-stack reader in a later run is refused ----------
# go-to-k/cdkd#8832: the consumer is gone (Phase 1d's destroy), so deploying it
# again creates every reader anew, in a run that does not create the key: the
# producer's state and the exports index hold only `***`. The plan refuses
# before any AWS write (MASKED_CROSS_STACK_VALUE), `cdkd diff` warns with the
# same text and exits 0, and nothing of the consumer is created.
echo "==> Phase 1h: a new consumer of the masked export in a later run is refused (go-to-k/cdkd#8832)"
XSTACK_LINE="- ImportedKeyParam reads Fn::ImportValue '${KEY_EXPORT_NAME}'"
XSTACK_REMEDY="change its Serial property and deploy both stacks together"
XSTACK_SENTINEL="ImportedKeyParam.*${KEY_EXPORT_NAME}"
rc=0
"${NO_MODES[@]}" node "${LOCAL_DIST}" diff "${CONSUMER}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" >"${CMD_OUT}" 2>&1 || rc=$?
print_if_keyless "Phase 1h diff" "${CMD_OUT}"
[ "${rc}" -eq 0 ] || { echo "FAIL: Phase 1h: cdkd diff ${CONSUMER} exited ${rc}; the refusal is a warning there" >&2; exit 1; }
assert_refusal "Phase 1h: cdkd diff" "${XSTACK_HEAD}" "${XSTACK_LINE}" "${XSTACK_REMEDY}" "${XSTACK_SENTINEL}"
rc=0
"${NO_MODES[@]}" node "${LOCAL_DIST}" deploy "${CONSUMER}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${CMD_OUT}" 2>&1 || rc=$?
print_if_keyless "Phase 1h deploy" "${CMD_OUT}"
[ "${rc}" -ne 0 ] || { echo "FAIL: Phase 1h: the later-run deploy of a new consumer of the masked export succeeded" >&2; exit 1; }
assert_refusal "Phase 1h: cdkd deploy" "${XSTACK_HEAD}" "${XSTACK_LINE}" "${XSTACK_REMEDY}" "${XSTACK_SENTINEL}"
assert_gone "Phase 1h: ${IMPORTED_PARAM} exists after the refused deploy (the refusal must precede any AWS write)" \
  aws ssm get-parameter --name "${IMPORTED_PARAM}" --region "${REGION}"
assert_gone "Phase 1h: ${JOIN_PARAM} exists after the refused deploy (the refusal must precede any AWS write)" \
  aws ssm get-parameter --name "${JOIN_PARAM}" --region "${REGION}"
assert_gone "Phase 1h: the refused deploy wrote ${CONSUMER}'s state" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "cdkd/${CONSUMER}/${REGION}/state.json"
assert_state_keyless "Phase 1h" "${STATE_KEY}" "${CHILD_STATE_KEY}" "${INDEX_KEY}"
assert_state_shape "Phase 1h: the exports index entry ${KEY_EXPORT_NAME} is not stored as ***" \
  "${INDEX_KEY}" "${INDEX_MASKED}"
echo "    OK: diff warned, deploy refused before any write; neither parameter nor the consumer's state exists"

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
# Compared from a mode-600 file, never as an argument (`ps` shows argv).
(umask 077 && printf '%s\n' "${LOGIN_PW}" >"${LOGIN_NEEDLE_FILE}")
if grep -qF -f "${LOGIN_NEEDLE_FILE}" <<<"${STATE}"; then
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
  if grep -qF -f "${LOGIN_NEEDLE_FILE}" -- "${DRIFT_OUT}"; then
    echo "FAIL: cdkd drift printed the login password (output withheld)" >&2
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

# --- Phase 1e: a pre-#8832 record is masked by deploy and by scrub ---------
# A record an older cdkd wrote holds the key in plaintext and names no NoEcho
# attribute. The next deploy (even a no-change one) and `cdkd scrub` must mask
# it: the type alone declares the attribute (go-to-k/cdkd#8832).
echo "==> Phase 1e: a record holding the key in plaintext (pre-#8832 shape) is masked by deploy and by scrub"
WORK_8832=$(mktemp -d)
chmod 700 "${WORK_8832}"
# Rewrites the parent's state.json to the older shape: the key's attribute and
# the secret's SecretString hold the real key, and neither record names it
# NoEcho (the key's noEchoAttributeNames; the secret's NoEcho leaf positions,
# value MACs and mask fingerprints, whichever exist). Everything else is kept.
# The value reaches jq through a mode-600 file (`--rawfile`), never argv or the
# environment, and the value file and the planted body are deleted at once. The S3 versions each put leaves are under
# STATE_PREFIX, so cleanup's noncurrent sweep and the success path's `all`
# sweep purge them.
plant_pre_8832_record() {
  local src="${WORK_8832}/state.json" dst="${WORK_8832}/planted.json" val="${WORK_8832}/value"
  aws s3api get-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" "${src}" >/dev/null
  (umask 077 && printf '%s' "${SECRET_VALUE_1}" >"${val}")
  jq --rawfile plant "${val}" '
    .resources.CiKey.attributes.SecretAccessKey = $plant
    | del(.resources.CiKey.noEchoAttributeNames)
    | .resources.CiSecret.properties.SecretString = $plant
    | del(.resources.CiSecret.noEchoLeaves, .resources.CiSecret.noEchoExactEchoLeaves,
          .resources.CiSecret.noEchoValueMacs,
          .resources.CiSecret.maskedPropertyFingerprints.SecretString,
          .resources.CiSecret.maskedPropertyInputFingerprints.SecretString)' "${src}" >"${dst}"
  aws s3api put-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" --body "${dst}" \
    --content-type application/json >/dev/null
  rm -f "${src}" "${dst}" "${val}"
  assert_state_shape "Phase 1e premise: the planted record does not hold the key in plaintext" "${STATE_KEY}" \
    '(.resources.CiKey.attributes.SecretAccessKey | length) == 40
      and (.resources.CiKey | has("noEchoAttributeNames") | not)
      and .resources.CiSecret.properties.SecretString == .resources.CiKey.attributes.SecretAccessKey'
}
plant_pre_8832_record
run_guarded "Phase 1e no-change deploy" "${NO_MODES[@]}" node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_state_keyless "Phase 1e (after the no-change deploy)" "${STATE_KEY}" "${CHILD_STATE_KEY}"
assert_state_shape "Phase 1e: the no-change deploy did not mask the pre-#8832 record" "${STATE_KEY}" "${PARENT_MASKED}"
echo "    OK: a no-change deploy masked the planted record"
plant_pre_8832_record
run_guarded "Phase 1e scrub" "${NO_MODES[@]}" node "${LOCAL_DIST}" scrub "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}"
assert_state_keyless "Phase 1e (after cdkd scrub)" "${STATE_KEY}" "${CHILD_STATE_KEY}"
assert_state_shape "Phase 1e: cdkd scrub did not mask the pre-#8832 record" "${STATE_KEY}" "${PARENT_MASKED}"
rm -rf "${WORK_8832}"
echo "    OK: cdkd scrub masked the planted record"

# --- Phase 1f: a reader added after the key's create deploy is refused -----
# State holds only `***`, so a NEW resource reading the key's secret cannot be
# resolved: the plan refuses before any AWS write and `cdkd diff` warns with
# the same text (go-to-k/cdkd#8832), asserted by assert_refusal.
echo "==> Phase 1f: a new reader of the existing key (CDKD_TEST_LATE_READER=true) is refused (go-to-k/cdkd#8832)"
LATE_LINE="- LateReaderParam reads CiKey.SecretAccessKey (AWS::IAM::AccessKey)"
assert_late_refusal() { # usage: assert_late_refusal <label>; reads ${CMD_SHOWN}
  assert_refusal "$1" "${CRED_HEAD}" "${LATE_LINE}" 'change its Serial property' 'LateReaderParam.*CiKey'
}
rc=0
"${NO_MODES[@]}" CDKD_TEST_LATE_READER=true node "${LOCAL_DIST}" diff "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" >"${CMD_OUT}" 2>&1 || rc=$?
print_if_keyless "Phase 1f diff" "${CMD_OUT}"
[ "${rc}" -eq 0 ] || { echo "FAIL: Phase 1f: cdkd diff exited ${rc}; the refusal is a warning there" >&2; exit 1; }
assert_late_refusal "Phase 1f: cdkd diff"
rc=0
"${NO_MODES[@]}" CDKD_TEST_LATE_READER=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${CMD_OUT}" 2>&1 || rc=$?
print_if_keyless "Phase 1f deploy" "${CMD_OUT}"
[ "${rc}" -ne 0 ] || { echo "FAIL: Phase 1f: the deploy adding a late reader of the key succeeded" >&2; exit 1; }
assert_late_refusal "Phase 1f: cdkd deploy"
assert_gone "Phase 1f: ${LATE_PARAM} exists after the refused deploy (the refusal must precede any AWS write)" \
  aws ssm get-parameter --name "${LATE_PARAM}" --region "${REGION}"
KEYS=$(list_keys)
[ "$(printf '%s\n' "${KEYS}" | awk 'NF' | wc -l | tr -d ' ')" = "1" ] && grep -q "${KEY_ID_1}[[:space:]]*Active" <<<"${KEYS}" ||
  { echo "FAIL: Phase 1f: the refused deploy changed ${USER_NAME}'s keys (got: ${KEYS}; want ${KEY_ID_1} Active alone)" >&2; exit 1; }
SECRET_1F=$(aws secretsmanager get-secret-value --secret-id "${SECRET_NAME}" \
  --region "${REGION}" --query 'SecretString' --output text)
[ "${SECRET_1F}" = "${SECRET_VALUE_1}" ] ||
  { echo "FAIL: Phase 1f: the refused deploy changed the secret's value (values withheld)" >&2; exit 1; }
unset SECRET_1F
assert_state_keyless "Phase 1f" "${STATE_KEY}" "${CHILD_STATE_KEY}"
echo "    OK: diff warned, deploy refused before any write; the parameter does not exist, key and secret unchanged"

# --- Phase 1g: rotation (go-to-k/cdkd#8832) --------------------------------
# A Serial bump is the remedy the refusal names: the new key is created in the
# same deploy, so its readers take the new secret, and the old key is deleted.
# The rotation needs no --force-stateful-recreation: a Serial bump of an
# access key is the documented remedy, and run_guarded fails the run on a
# non-zero exit. Every later deploy keeps CDKD_TEST_ROTATE (dropping it would
# bump the Serial back and rotate again).
echo "==> Phase 1g: rotate the key (CDKD_TEST_ROTATE=true, Serial 2, no --force-stateful-recreation)"
run_guarded "Phase 1g deploy" "${NO_MODES[@]}" CDKD_TEST_ROTATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
KEY_ID_ROT=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '.resources.CiKey.physicalId // ""')
if [ -z "${KEY_ID_ROT}" ] || [ "${KEY_ID_ROT}" = "${KEY_ID_1}" ]; then
  echo "FAIL: Phase 1g: state records CiKey as '${KEY_ID_ROT}' after the rotation, expected a new id (old: ${KEY_ID_1})" >&2
  exit 1
fi
SECRET_VALUE_ROT=$(aws secretsmanager get-secret-value --secret-id "${SECRET_NAME}" \
  --region "${REGION}" --query 'SecretString' --output text)
remember_secret "${SECRET_VALUE_ROT}"
if ! grep -qE '^[A-Za-z0-9/+=]{40}$' <<<"${SECRET_VALUE_ROT}"; then
  echo "FAIL: Phase 1g: the secret is not a 40-char key after the rotation (length: ${#SECRET_VALUE_ROT})" >&2
  exit 1
fi
[ "${SECRET_VALUE_ROT}" != "${SECRET_VALUE_1}" ] ||
  { echo "FAIL: Phase 1g: the secret still holds the rotated-away key's secret (value withheld)" >&2; exit 1; }
# The old key's delete runs in the deploy's cleanup pass; IAM's listing may lag.
for _ in $(seq 1 12); do
  KEYS=$(list_keys)
  grep -qF "${KEY_ID_1}" <<<"${KEYS}" || break
  sleep 5
done
if grep -qF "${KEY_ID_1}" <<<"${KEYS}"; then
  echo "FAIL: Phase 1g: the rotated-away key ${KEY_ID_1} still exists 60s after the rotation (got: ${KEYS})" >&2
  exit 1
fi
grep -q "${KEY_ID_ROT}[[:space:]]*Active" <<<"${KEYS}" ||
  { echo "FAIL: Phase 1g: the new key ${KEY_ID_ROT} is not Active on ${USER_NAME} (got: ${KEYS})" >&2; exit 1; }
assert_state_keyless "Phase 1g" "${STATE_KEY}" "${CHILD_STATE_KEY}" "${INDEX_KEY}"
assert_state_shape "Phase 1g: the rotated key, or a reader of it, is not stored as ***" "${STATE_KEY}" "${PARENT_MASKED}"
assert_state_shape "Phase 1g: the exports index entry ${KEY_EXPORT_NAME} is not stored as *** after the rotation" \
  "${INDEX_KEY}" "${INDEX_MASKED}"
echo "    OK: rotated ${KEY_ID_1} -> ${KEY_ID_ROT}; the secret took the new 40-char key, the old key is gone, state holds no plaintext"

# The secret's AWSCURRENT version id, from describe-secret (no value is read).
# A deploy that sends SecretString makes a new version; one that does not
# leaves it.
secret_current_version() {
  aws secretsmanager describe-secret --secret-id "${SECRET_NAME}" --region "${REGION}" --output json |
    jq -r '[.VersionIdsToStages | to_entries[] | select(.value | index("AWSCURRENT")) | .key] | first // ""'
}
# The checks after a deploy that must leave the secret's value alone.
assert_secret_unchanged() { # usage: assert_secret_unchanged <label> <version id before>
  local now value
  now=$(secret_current_version) || return 1
  [ -n "${now}" ] && [ "${now}" = "$2" ] ||
    { echo "FAIL: $1: the secret's AWSCURRENT version moved (${2} -> ${now:-none}), so SecretString was sent" >&2; exit 1; }
  value=$(aws secretsmanager get-secret-value --secret-id "${SECRET_NAME}" \
    --region "${REGION}" --query 'SecretString' --output text) || return 1
  [ "${value}" = "${SECRET_VALUE_ROT}" ] ||
    { echo "FAIL: $1: the secret's value changed (values withheld)" >&2; exit 1; }
}
VERSION_ROT=$(secret_current_version)
[ -n "${VERSION_ROT}" ] || { echo "FAIL: the secret has no AWSCURRENT version after the rotation (premise)" >&2; exit 1; }

# --- Phase 1i: only the secret's Description changes (go-to-k/cdkd#8832) ----
# The secret's SecretString is exactly the key's secret, which state holds
# only as `***`; an update that leaves it unchanged goes ahead without sending
# it. Set the Description, then drop it again; each deploy must succeed and
# leave the secret's version and value alone.
echo "==> Phase 1i: change only the secret's Description (CDKD_TEST_SECRET_DESCRIPTION=true)"
run_guarded "Phase 1i deploy (Description set)" "${NO_MODES[@]}" CDKD_TEST_ROTATE=true CDKD_TEST_SECRET_DESCRIPTION=true \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
DESC_1I=$(aws secretsmanager describe-secret --secret-id "${SECRET_NAME}" --region "${REGION}" \
  --query 'Description' --output text)
[ "${DESC_1I}" = "cdkd-8832 description-only update" ] ||
  { echo "FAIL: Phase 1i premise: the Description update did not land (got '${DESC_1I}')" >&2; exit 1; }
assert_secret_unchanged "Phase 1i (Description set)" "${VERSION_ROT}"
assert_state_keyless "Phase 1i (Description set)" "${STATE_KEY}" "${CHILD_STATE_KEY}" "${INDEX_KEY}"
assert_state_shape "Phase 1i: the key, or a reader of it, is not stored as *** after the Description update" \
  "${STATE_KEY}" "${PARENT_MASKED}"
run_guarded "Phase 1i deploy (Description dropped)" "${NO_MODES[@]}" CDKD_TEST_ROTATE=true \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_secret_unchanged "Phase 1i (Description dropped)" "${VERSION_ROT}"
assert_state_keyless "Phase 1i (Description dropped)" "${STATE_KEY}" "${CHILD_STATE_KEY}" "${INDEX_KEY}"
assert_state_shape "Phase 1i: the key, or a reader of it, is not stored as *** after the Description removal" \
  "${STATE_KEY}" "${PARENT_MASKED}"
echo "    OK: Description-only updates deployed without sending SecretString; version and value unchanged, state masked"

# --- Phase 1j: a SecretString embedding the key is refused (go-to-k/cdkd#8832)
# A JSON SecretString built around the key (Fn::Join) is a change to the
# secret-bearing property: cdkd would have to send the key, and holds only
# `***`. The plan refuses before any AWS write
# (CREATE_ONLY_CREDENTIAL_UNAVAILABLE); `cdkd diff` warns and exits 0.
echo "==> Phase 1j: a JSON SecretString embedding the key (CDKD_TEST_SECRET_JSON=true) is refused"
JSON_LINE="- CiSecret reads CiKey.SecretAccessKey (AWS::IAM::AccessKey)"
rc=0
"${NO_MODES[@]}" CDKD_TEST_ROTATE=true CDKD_TEST_SECRET_JSON=true node "${LOCAL_DIST}" diff "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" >"${CMD_OUT}" 2>&1 || rc=$?
print_if_keyless "Phase 1j diff" "${CMD_OUT}"
[ "${rc}" -eq 0 ] || { echo "FAIL: Phase 1j: cdkd diff exited ${rc}; the refusal is a warning there" >&2; exit 1; }
assert_refusal "Phase 1j: cdkd diff" "${CRED_HEAD}" "${JSON_LINE}" 'change its Serial property' 'CiSecret.*CiKey'
rc=0
"${NO_MODES[@]}" CDKD_TEST_ROTATE=true CDKD_TEST_SECRET_JSON=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${CMD_OUT}" 2>&1 || rc=$?
print_if_keyless "Phase 1j deploy" "${CMD_OUT}"
[ "${rc}" -ne 0 ] || { echo "FAIL: Phase 1j: the deploy embedding the key in a JSON SecretString succeeded" >&2; exit 1; }
assert_refusal "Phase 1j: cdkd deploy" "${CRED_HEAD}" "${JSON_LINE}" 'change its Serial property' 'CiSecret.*CiKey'
assert_secret_unchanged "Phase 1j" "${VERSION_ROT}"
KEYS=$(list_keys)
[ "$(printf '%s\n' "${KEYS}" | awk 'NF' | wc -l | tr -d ' ')" = "1" ] && grep -q "${KEY_ID_ROT}[[:space:]]*Active" <<<"${KEYS}" ||
  { echo "FAIL: Phase 1j: the refused deploy changed ${USER_NAME}'s keys (got: ${KEYS}; want ${KEY_ID_ROT} Active alone)" >&2; exit 1; }
assert_state_keyless "Phase 1j" "${STATE_KEY}" "${CHILD_STATE_KEY}" "${INDEX_KEY}"
assert_state_shape "Phase 1j: the key, or a reader of it, is not stored as *** after the refused deploy" \
  "${STATE_KEY}" "${PARENT_MASKED}"
echo "    OK: diff warned, deploy refused before any write; the secret's version and value and the keys are unchanged"

# --- Phase 2: update (Status flip — the only in-place-mutable property) ----
echo "==> Phase 2: update (Status Active -> Inactive)"
run_guarded "Phase 2 deploy" "${NO_MODES[@]}" CDKD_TEST_UPDATE=true CDKD_TEST_ROTATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

KEYS=$(list_keys)
if ! grep -q "${KEY_ID_ROT}[[:space:]]*Inactive" <<<"${KEYS}"; then
  echo "FAIL: access key ${KEY_ID_ROT} is not Inactive after the Status update (got: ${KEYS})" >&2
  exit 1
fi
echo "    OK: Status flip landed in-place (Inactive)"

# In-place means IN PLACE: the key id must survive the Status update.
KEY_ID_2=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '.resources.CiKey.physicalId // ""')
if [ "${KEY_ID_2}" != "${KEY_ID_ROT}" ]; then
  echo "FAIL: physical id changed across the in-place update (${KEY_ID_ROT} -> ${KEY_ID_2})" >&2
  exit 1
fi
echo "    OK: physical id stable across the in-place update"

# The secret must SURVIVE the update: the key's update reads no new secret,
# and the secret (its reader) is unchanged, so nothing may rewrite it. State
# keeps holding only the mask (go-to-k/cdkd#8832; it held the key until then).
SECRET_VALUE_2=$(aws secretsmanager get-secret-value --secret-id "${SECRET_NAME}" \
  --region "${REGION}" --query 'SecretString' --output text)
if [ "${SECRET_VALUE_2}" != "${SECRET_VALUE_ROT}" ]; then
  echo "FAIL: secret value changed across the Status update (values withheld)" >&2
  exit 1
fi
assert_state_keyless "Phase 2" "${STATE_KEY}" "${CHILD_STATE_KEY}"
assert_state_shape "Phase 2: the key, or a reader of it, is not stored as *** after the update" "${STATE_KEY}" "${PARENT_MASKED}"
echo "    OK: the secret survived the update, and state still holds the key only as ***"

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
"${NO_MODES[@]}" CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true CDKD_TEST_ROTATE=true node "${LOCAL_DIST}" synth --region "${REGION}" \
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
run_guarded "Phase 2c deploy" "${NO_MODES[@]}" CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true CDKD_TEST_ROTATE=true \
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
(umask 077 && printf '%s\n' "${LOGIN_PW_2C}" >"${LOGIN_NEEDLE_FILE}")
if grep -qF -f "${LOGIN_NEEDLE_FILE}" -- "${DRIFT_7538}"; then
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
"${NO_MODES[@]}" CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true CDKD_TEST_PATH_ROLLBACK=true CDKD_TEST_ROTATE=true \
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

# --- Phase 2e: a rotation the same deploy then rolls back (go-to-k/cdkd#8832)
# CDKD_TEST_ROTATE=3 bumps the Serial again, beside Phase 2d's refused queue,
# which now waits for the secret: the forward deploy creates a third key and
# writes its secret to the secret before the queue fails.
#
# The rollback refuses the secret's revert (ROLLBACK_CREDENTIAL_UNRESTORABLE):
# its baseline holds the old key's secret only as `***`, and the new key it
# now holds is kept for it. This phase asserts that refusal, that no state
# object holds a key, and that a retry of the rotation (without the queue)
# succeeds and leaves exactly the keys state records on both users (no orphan
# from the rolled-back half).
echo "==> Phase 2e: rotate again (CDKD_TEST_ROTATE=3) beside the refused queue; observe the rollback"
DEPLOY_2E_RC=0
"${NO_MODES[@]}" CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true CDKD_TEST_PATH_ROLLBACK=true CDKD_TEST_ROTATE=3 \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes \
  >"${CMD_OUT}" 2>&1 || DEPLOY_2E_RC=$?
# The forward deploy wrote a new key's secret: AWSCURRENT or AWSPREVIOUS now
# holds it (a revert would move it to AWSPREVIOUS). key_needles reads both, so
# the output check below covers it.
print_if_keyless "Phase 2e deploy" "${CMD_OUT}"
[ "${DEPLOY_2E_RC}" -ne 0 ] ||
  { echo "FAIL: Phase 2e: the deploy beside the refused DoomedQueue succeeded" >&2; exit 1; }
grep -iE "DoomedQueue.*(fail|error)|(fail|error).*DoomedQueue" "${CMD_SHOWN}" >/dev/null ||
  { echo "FAIL: Phase 2e: no failure line names DoomedQueue" >&2; exit 1; }
# The secret's revert refuses: its baseline holds the old key's secret only
# as `***`, and the new key it now holds is kept for it (go-to-k/cdkd#8832).
# Sentinel: the refusal's remedy, independent of the parsed phrase.
if ! grep -F "may now hold a secret minted by the new copy" "${CMD_SHOWN}" >/dev/null; then
  if grep -F "which finishes the rotation" "${CMD_SHOWN}" >/dev/null; then
    echo "FAIL: Phase 2e: the rotation refusal's remedy printed without its cause (wording drift?)" >&2
  else
    echo "FAIL: Phase 2e: the rollback did not refuse to revert the secret over the rotated key" >&2
  fi
  exit 1
fi
# ... and the new key it kept is the one state records, alive in IAM.
KEY_ID_2E=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '.resources.CiKey.physicalId // ""') || exit 1
if [ -z "${KEY_ID_2E}" ] || [ "${KEY_ID_2E}" = "${KEY_ID_ROT}" ]; then
  echo "FAIL: Phase 2e: state records CiKey as '${KEY_ID_2E}' after the refused rollback, expected the new key (old: ${KEY_ID_ROT})" >&2
  exit 1
fi
KEYS=$(list_keys)
grep -q "^${KEY_ID_2E}[[:space:]]" <<<"${KEYS}" ||
  { echo "FAIL: Phase 2e: the kept key ${KEY_ID_2E} is not on ${USER_NAME} (got: ${KEYS})" >&2; exit 1; }
# Premise: the rotation landed before the failure. One of the secret's two
# stages holds a 40-char value that is neither key met so far (after Phase 1g
# AWSPREVIOUS holds Phase 1's, so excluding only Phase 1g's would pass
# vacuously). Values are only compared.
ROTATED_2E=0
for stage in AWSCURRENT AWSPREVIOUS; do
  V_2E=$(aws secretsmanager get-secret-value --secret-id "${SECRET_NAME}" --version-stage "${stage}" \
    --region "${REGION}" --query 'SecretString' --output text)
  remember_secret "${V_2E}"
  if grep -qE '^[A-Za-z0-9/+=]{40}$' <<<"${V_2E}" && [ "${V_2E}" != "${SECRET_VALUE_ROT}" ] &&
    [ "${V_2E}" != "${SECRET_VALUE_1}" ]; then
    ROTATED_2E=1
  fi
done
unset V_2E
[ "${ROTATED_2E}" = "1" ] ||
  { echo "FAIL: Phase 2e premise: the secret never took a new key before the failure (the rotation did not land)" >&2; exit 1; }
assert_state_keyless "Phase 2e (after the rollback)" "${STATE_KEY}" "${CHILD_STATE_KEY}" "${INDEX_KEY}"
# The rollback journal: the deploy writes it before the automatic rollback
# (Phase 2d's deploy did too), and a later success deletes it, leaving every
# version readable in the versioned bucket. So every VERSION is checked, not
# only a current object that may already be gone; at least one must exist.
JOURNAL_KEY="${STATE_PREFIX}rollback-journal.json"
assert_journal_keyless() { # usage: assert_journal_keyless <label> [none-ok]
  local ids id n=0 copy="${NEEDLE_DIR}/journal.json"
  refresh_needles_strict "$1"
  ids=$(aws s3api list-object-versions --bucket "${STATE_BUCKET}" --prefix "${JOURNAL_KEY}" --output json |
    jq -r --arg k "${JOURNAL_KEY}" '.Versions[]? | select(.Key == $k) | .VersionId') ||
    { echo "FAIL: $1: could not list the versions of s3://${STATE_BUCKET}/${JOURNAL_KEY}" >&2; exit 1; }
  while IFS= read -r id; do
    [ -n "${id}" ] || continue
    # Copied into the mode-700 needle directory, deleted right after the check.
    (umask 077 && aws s3api get-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}" \
      --version-id "${id}" "${copy}" >/dev/null) ||
      { echo "FAIL: $1: could not read version ${id} of s3://${STATE_BUCKET}/${JOURNAL_KEY}" >&2; exit 1; }
    if holds_key "${copy}"; then
      rm -f "${copy}"
      echo "FAIL: $1: version ${id} of s3://${STATE_BUCKET}/${JOURNAL_KEY} holds a SecretAccessKey in plaintext (value withheld; go-to-k/cdkd#8832)" >&2
      exit 1
    fi
    rm -f "${copy}"
    n=$((n + 1))
  done <<<"${ids}"
  # A successful deploy deletes the journal with its versions: after the
  # retry none may remain.
  [ "${n}" -gt 0 ] || [ "${2:-}" = "none-ok" ] ||
    { echo "FAIL: $1: no version of s3://${STATE_BUCKET}/${JOURNAL_KEY} exists, though a failed deploy wrote one (premise)" >&2; exit 1; }
  echo "    OK: $1: ${n} version(s) of the rollback journal hold no key"
}
assert_journal_keyless "Phase 2e (the rollback journal)"
echo "    OK: the rotated deploy failed on DoomedQueue; no state object holds a key"

echo "==> Phase 2e: retry the rotation without the queue"
run_guarded "Phase 2e retry deploy" "${NO_MODES[@]}" CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true CDKD_TEST_ROTATE=3 \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
remember_secret "$(aws secretsmanager get-secret-value --secret-id "${SECRET_NAME}" \
  --region "${REGION}" --query 'SecretString' --output text)"
assert_state_keyless "Phase 2e (after the retry)" "${STATE_KEY}" "${CHILD_STATE_KEY}" "${INDEX_KEY}"
assert_journal_keyless "Phase 2e (the rollback journal, after the retry)" none-ok
assert_state_shape "Phase 2e: the key, or a reader of it, is not stored as *** after the retry" "${STATE_KEY}" "${PARENT_MASKED}"
# Exactly the recorded keys exist, per user: no orphan of the rolled-back half
# and no recorded key missing. IAM's listing may lag a delete.
keys_match_state() { # usage: keys_match_state <user> <state key> <logical id>
  local want got _i
  want=$(aws s3 cp "s3://${STATE_BUCKET}/$2" - | jq -r --arg id "$3" '.resources[$id].physicalId // ""') || return 1
  [ -n "${want}" ] || { echo "FAIL: Phase 2e: $2 records no $3" >&2; exit 1; }
  for _i in $(seq 1 12); do
    got=$(aws iam list-access-keys --user-name "$1" --query 'AccessKeyMetadata[].AccessKeyId' --output text) || return 1
    [ "${got}" = "${want}" ] && return 0
    sleep 5
  done
  echo "FAIL: Phase 2e: $1 holds access keys '${got}', state records '${want}' alone (an orphan or a missing key)" >&2
  exit 1
}
keys_match_state "${USER_NAME}" "${STATE_KEY}" CiKey ||
  { echo "FAIL: Phase 2e: could not read ${USER_NAME}'s keys or the parent state" >&2; exit 1; }
keys_match_state "${NESTED_USER_NAME}" "${CHILD_STATE_KEY}" NestedKey ||
  { echo "FAIL: Phase 2e: could not read ${NESTED_USER_NAME}'s keys or the child state" >&2; exit 1; }
SECRET_2E=$(aws secretsmanager get-secret-value --secret-id "${SECRET_NAME}" \
  --region "${REGION}" --query 'SecretString' --output text)
grep -qE '^[A-Za-z0-9/+=]{40}$' <<<"${SECRET_2E}" ||
  { echo "FAIL: Phase 2e: the secret is not a 40-char key after the retry (length: ${#SECRET_2E})" >&2; exit 1; }
unset SECRET_2E
echo "    OK: the retry succeeded; each user holds exactly the key its state records, state holds no plaintext"

# --- Phase 2f: a rotation whose secret update is rejected (go-to-k/cdkd#8841)
echo "==> Phase 2f: rotate (CDKD_TEST_ROTATE=4) with the secret's update rejected; the rollback reverses the key"
KEY_ID_2F_BEFORE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '.resources.CiKey.physicalId // ""') || exit 1
[ -n "${KEY_ID_2F_BEFORE}" ] || { echo "FAIL: Phase 2f premise: state records no CiKey" >&2; exit 1; }
VERSION_2F_BEFORE=$(secret_current_version) || exit 1
[ -n "${VERSION_2F_BEFORE}" ] || { echo "FAIL: Phase 2f premise: the secret has no AWSCURRENT version" >&2; exit 1; }
DEPLOY_2F_RC=0
"${NO_MODES[@]}" CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true CDKD_TEST_ROTATE=4 CDKD_TEST_SECRET_REJECTED=true \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --no-rollback \
  >"${CMD_OUT}" 2>&1 || DEPLOY_2F_RC=$?
print_if_keyless "Phase 2f deploy" "${CMD_OUT}"
[ "${DEPLOY_2F_RC}" -ne 0 ] ||
  { echo "FAIL: Phase 2f: the deploy with a 2049-character secret Description succeeded" >&2; exit 1; }
grep -iE "CiSecret.*(fail|error)|(fail|error).*CiSecret" "${CMD_SHOWN}" >/dev/null ||
  { echo "FAIL: Phase 2f: no failure line names CiSecret" >&2; exit 1; }
# The rollback runs in a fresh process: only the persisted journal can carry the MAC.
assert_journal_keyless "Phase 2f (the rollback journal, before the rollback)"
# The journal recorded the rotated key's MAC: some version carries one, in
# the KMS keyed MAC format and nothing else. Only its shape is checked.
mac_versions_2f=0
while IFS= read -r id; do
  [ -n "${id}" ] || continue
  (umask 077 && aws s3api get-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}" \
    --version-id "${id}" "${NEEDLE_DIR}/journal-2f.json" >/dev/null) ||
    { echo "FAIL: Phase 2f: could not read version ${id} of the rollback journal" >&2; exit 1; }
  # Only this phase's segment: CiKey rotated off the key before it, CiSecret's failed op reading it.
  macs=$(jq -r --arg before "${KEY_ID_2F_BEFORE}" '[(.segments? // [.])[]?
    | select(any(.failedOperations[]?; .logicalId == "CiSecret" and any(.credentialReads[]?; .producer == "CiKey")))
    | .operations[]? | select(.logicalId == "CiKey" and .previousState?.physicalId? == $before)
    | .newCredentialMacs?.SecretAccessKey? // empty] | .[]' \
    "${NEEDLE_DIR}/journal-2f.json") || { rm -f "${NEEDLE_DIR}/journal-2f.json"; exit 1; }
  rm -f "${NEEDLE_DIR}/journal-2f.json"
  [ -n "${macs}" ] || continue
  while IFS= read -r mac || [ -n "${mac}" ]; do
    grep -qE '^kms-hmac-sha256:arn:aws:kms:[^:]+:[0-9]{12}:key/[0-9a-f-]+:[A-Za-z0-9+/]+=*$' <<<"${mac}" ||
      { echo "FAIL: Phase 2f: the journal's CiKey newCredentialMacs entry is not a KMS keyed MAC (value withheld)" >&2; exit 1; }
  done <<<"${macs}"
  mac_versions_2f=$((mac_versions_2f + 1))
done < <(aws s3api list-object-versions --bucket "${STATE_BUCKET}" --prefix "${JOURNAL_KEY}" --output json |
  jq -r --arg k "${JOURNAL_KEY}" '.Versions[]? | select(.Key == $k) | .VersionId')
[ "${mac_versions_2f}" -gt 0 ] ||
  { echo "FAIL: Phase 2f: no rollback journal version records the rotated key's newCredentialMacs" >&2; exit 1; }
"${NO_MODES[@]}" node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force \
  >"${CMD_OUT}" 2>&1 || ROLLBACK_2F_RC=$?
print_if_keyless "Phase 2f rollback" "${CMD_OUT}"
# A non-zero exit is allowed: the rejected secret's failed update stays for --revert-failed.
echo "    Phase 2f rollback exit code: ${ROLLBACK_2F_RC:-0}"
# The compare ran and proved a difference: its own line names both ids.
grep -F "Rollback: CiSecret does not hold the new credential of CiKey (checked against its keyed MAC)" "${CMD_SHOWN}" >/dev/null ||
  { echo "FAIL: Phase 2f: no line shows the rollback compared CiSecret against CiKey's MAC" >&2; exit 1; }
# Neither keep reason may print: "already holds" is a false MAC match, "may
# already hold" a read that failed (the GetSecretValue arm did not run).
if grep -F "already hold" "${CMD_SHOWN}" >/dev/null; then
  echo "FAIL: Phase 2f: the rollback kept the new key for the rejected secret (expected an unequal MAC)" >&2
  exit 1
fi
KEY_ID_2F=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '.resources.CiKey.physicalId // ""') || exit 1
[ "${KEY_ID_2F}" = "${KEY_ID_2F_BEFORE}" ] ||
  { echo "FAIL: Phase 2f: state records CiKey as '${KEY_ID_2F}' after the rollback, expected '${KEY_ID_2F_BEFORE}'" >&2; exit 1; }
keys_match_state "${USER_NAME}" "${STATE_KEY}" CiKey ||
  { echo "FAIL: Phase 2f: could not read ${USER_NAME}'s keys or the parent state" >&2; exit 1; }
NOW_2F=$(secret_current_version) || exit 1
[ "${NOW_2F}" = "${VERSION_2F_BEFORE}" ] ||
  { echo "FAIL: Phase 2f: the secret's AWSCURRENT version moved (${VERSION_2F_BEFORE} -> ${NOW_2F:-none}) though its update was rejected" >&2; exit 1; }
assert_state_keyless "Phase 2f (after the rollback)" "${STATE_KEY}" "${CHILD_STATE_KEY}" "${INDEX_KEY}"
assert_journal_keyless "Phase 2f (the rollback journal, after the rollback)" none-ok
echo "    OK: the journal held the MAC and no key; a fresh rollback MACed the rejected secret unequal and reversed the rotation"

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
assert_gone "nested child's user ${NESTED_USER_NAME} still exists after destroy" \
  aws iam get-user --user-name "${NESTED_USER_NAME}"
echo "    OK: the nested child's user (and its access key) are gone"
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
echo "==> iam-access-key test passed (one-run create + masked state and index + late-reader and cross-stack refusals + rotation + Description-only update + JSON SecretString refusal + in-place Status and Path update + secret preservation + clean destroy + zero surviving state versions)"
