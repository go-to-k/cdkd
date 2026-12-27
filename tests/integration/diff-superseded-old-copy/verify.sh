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

STACK="CdkdDiffSupersededOldCopyExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
ROLE_A="cdkd-integ-7235-role-a"
ROLE_B="cdkd-integ-7235-role-b"
DOC_A="cdkd-integ-9511-doc-a"
DOC_B="cdkd-integ-9511-doc-b"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
LOG="${TMPDIR:-/tmp}/cdkd-7235-old-copy.$$.log"

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET must be set" >&2
  exit 1
fi
if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: ${LOCAL_DIST} not found; run 'vp run build' first" >&2
  exit 1
fi
ACCOUNT="$(aws sts get-caller-identity --query Account --output text)"
[ -n "${ACCOUNT}" ] || { echo "FAIL: could not read the account id" >&2; exit 1; }
BUCKET_A="cdkd-integ-9244-${ACCOUNT}-${REGION}-a"
BUCKET_B="cdkd-integ-9244-${ACCOUNT}-${REGION}-b"

cleanup() {
  if [ "${CLEANED_UP:-0}" = "1" ]; then
    return 0
  fi
  CLEANED_UP=1
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  rm -f "${LOG}"
  node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  for r in "${ROLE_A}" "${ROLE_B}"; do
    aws iam delete-role --role-name "${r}" >/dev/null 2>&1 || true
  done
  for d in "${DOC_A}" "${DOC_B}"; do
    aws ssm delete-document --name "${d}" --region "${REGION}" >/dev/null 2>&1 || true
  done
  for b in "${BUCKET_A:-}" "${BUCKET_B:-}"; do
    [ -n "${b}" ] && aws s3api delete-bucket --bucket "${b}" --region "${REGION}" >/dev/null 2>&1 || true
  done
  for k in state.json lock.json rollback-journal.json; do
    aws s3 rm "s3://${STATE_BUCKET:-}/cdkd/${STACK}/${REGION}/${k}" >/dev/null 2>&1 || true
  done
  set -eu
}

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

cleanup
CLEANED_UP=0

role_description() {
  aws iam get-role --role-name "$1" --query 'Role.Description' --output text
}

run_cdkd() {
  RC=0
  node "${LOCAL_DIST}" "$@" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
    </dev/null >"${LOG}" 2>&1 || RC=$?
}

expect_rc() { # usage: expect_rc <code> <what>
  if [ "${RC}" != "$1" ]; then
    echo "FAIL: $2: expected exit $1, got ${RC}" >&2
    cat "${LOG}" >&2
    exit 1
  fi
}

expect_log() { # usage: expect_log <fixed string>
  if ! grep -qF -- "$1" "${LOG}"; then
    echo "FAIL: output lacks: $1" >&2
    cat "${LOG}" >&2
    exit 1
  fi
}

expect_no_log() { # usage: expect_no_log <fixed string>
  if grep -qF -- "$1" "${LOG}"; then
    echo "FAIL: output unexpectedly contains: $1" >&2
    cat "${LOG}" >&2
    exit 1
  fi
}

superseded_rows() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | node -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      const rows = JSON.parse(s).supersededResources ?? [];
      console.log(rows.map((r) => `${r.state.resourceType}:${r.state.physicalId}`).sort().join(","));
    });'
}

superseded_ids() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | node -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      const rows = JSON.parse(s).supersededResources ?? [];
      console.log(rows.map((r) => r.state.physicalId).sort().join(","));
    });'
}

# Deletes a role outside cdkd and makes another one under its name.
take_role_name() { # usage: take_role_name <role name>
  aws iam delete-role --role-name "$1"
  aws iam create-role --role-name "$1" --description "somebody else's" \
    --assume-role-policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"ec2.amazonaws.com"},"Action":"sts:AssumeRole"}]}' \
    >/dev/null
}

expect_strangers_role_left() { # usage: expect_strangers_role_left <role name>
  expect_log "was not deleted: the AWS::IAM::Role now holding that name is not the one cdkd created"
  expect_log "Nothing needs to be done if that AWS::IAM::Role belongs to somebody else"
  expect_no_log "--resource"
  expect_no_log "cdkd import"
  [ "$(role_description "$1")" = "somebody else's" ] || { echo "FAIL: cdkd changed or deleted somebody else's $1" >&2; exit 1; }
}

fail_a_rename() { # usage: fail_a_rename <modes> <old role name>
  CDKD_TEST_UPDATE="$1,fail" run_cdkd deploy "${STACK}" --no-rollback --yes
  if [ "${RC}" = "0" ]; then
    echo "FAIL: the deploy with the refused queue succeeded ($1)" >&2
    cat "${LOG}" >&2
    exit 1
  fi
  [ "$(superseded_ids)" = "$2" ] || { echo "FAIL: state does not keep $2 as superseded" >&2; exit 1; }
}

echo "==> Phase 1: baseline deploy"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
role_description "${ROLE_A}" >/dev/null

echo "==> Phase 2: a replacement, then a failure, under --no-rollback"
CDKD_TEST_UPDATE=rename,fail run_cdkd deploy "${STACK}" --no-rollback --yes
if [ "${RC}" = "0" ]; then
  echo "FAIL: the deploy with the refused queue succeeded" >&2
  cat "${LOG}" >&2
  exit 1
fi
expect_log "was not deleted: the deploy failed first"
role_description "${ROLE_B}" >/dev/null
role_description "${ROLE_A}" >/dev/null
[ "$(superseded_ids)" = "${ROLE_A}" ] || { echo "FAIL: state does not keep ${ROLE_A} as superseded" >&2; exit 1; }

echo "==> Phase 3: no resource change; the old copy is still a deletion"
CDKD_TEST_UPDATE=rename run_cdkd diff "${STACK}"
expect_rc 0 "plain diff"
expect_log "1 old resource(s) an earlier deploy replaced, to delete: Role"
# Also match the neighbouring summary line, so a reworded line fails here.
expect_log "0 to create, 0 to update, 0 to delete"
CDKD_TEST_UPDATE=rename run_cdkd diff "${STACK}" --fail
expect_rc 1 "diff --fail over an old copy"
CDKD_TEST_UPDATE=rename run_cdkd diff "${STACK}" --fail-on=destructive
expect_rc 1 "diff --fail-on=destructive over an old copy"
expect_log "(the old copy an earlier deploy replaced) will be destroyed"
RC=0
CDKD_TEST_UPDATE=rename node "${LOCAL_DIST}" diff "${STACK}" --json \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" </dev/null >"${LOG}" 2>/dev/null || RC=$?
expect_rc 0 "diff --json"
OLD_COPIES="$(node -e '
  const nodes = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
  console.log(nodes.flatMap((n) => n.destructiveChanges.filter((c) => c.oldCopy === true).map((c) => c.impact)).join(","));
' "${LOG}")"
[ "${OLD_COPIES}" = "WILL_DESTROY" ] || { echo "FAIL: --json old copies: '${OLD_COPIES}'" >&2; exit 1; }
CDKD_TEST_UPDATE=rename run_cdkd deploy "${STACK}" --require-approval=destructive
expect_rc 1 "no-change deploy --require-approval=destructive without a terminal"
expect_log "requires approval (--require-approval=destructive), but stdin is not interactive"
expect_no_log "superseded by an earlier deploy..."
role_description "${ROLE_A}" >/dev/null

echo "==> Phase 4: a change too; refused, then approved"
CDKD_TEST_UPDATE=rename,desc run_cdkd deploy "${STACK}" --require-approval=destructive
expect_rc 1 "deploy --require-approval=destructive without a terminal"
expect_log "Destructive changes:"
expect_log "(the old copy an earlier deploy replaced) will be destroyed"
role_description "${ROLE_A}" >/dev/null
[ "$(role_description "${ROLE_B}")" = "old copy probe" ] || { echo "FAIL: a refused deploy changed ${ROLE_B}" >&2; exit 1; }
CDKD_TEST_UPDATE=rename,desc run_cdkd deploy "${STACK}" --require-approval=destructive --yes
expect_rc 0 "deploy --require-approval=destructive --yes"
# The count is coloured, so the match starts after it.
expect_log " old resource(s) an earlier deploy replaced to delete"
expect_log "to update, "
[ "$(role_description "${ROLE_B}")" = "old copy probe v2" ] || { echo "FAIL: description did not reach AWS" >&2; exit 1; }
assert_gone "old copy ${ROLE_A} survived the approved deploy" \
  aws iam get-role --role-name "${ROLE_A}"
[ -z "$(superseded_ids)" ] || { echo "FAIL: state still keeps a superseded entry" >&2; exit 1; }

echo "==> Phase 4b: reverting a failed rename asks for the old copy's name (#8751)"
CDKD_TEST_UPDATE=desc,fail run_cdkd deploy "${STACK}" --no-rollback --yes
if [ "${RC}" = "0" ]; then
  echo "FAIL: the rename-back deploy with the refused queue succeeded" >&2
  cat "${LOG}" >&2
  exit 1
fi
expect_log "was not deleted: the deploy failed first"
[ "$(superseded_ids)" = "${ROLE_B}" ] || { echo "FAIL: state does not keep ${ROLE_B} as superseded" >&2; exit 1; }
CDKD_TEST_UPDATE=rename,desc run_cdkd diff "${STACK}"
expect_rc 0 "diff of the reverted rename"
expect_log "1 old resource(s) an earlier deploy replaced, to delete: Role"
expect_no_log "is replaced under a name an old copy of it"
CDKD_TEST_UPDATE=rename,desc run_cdkd deploy "${STACK}" --yes
if [ "${RC}" = "0" ]; then
  echo "FAIL: the deploy reverting the rename onto the old copy's name succeeded" >&2
  cat "${LOG}" >&2
  exit 1
fi
expect_log "This stack's state keeps an old copy of this resource under that name"
expect_log "The holder is this stack's own old copy of Role"
expect_no_log "delete the resource holding it if it is yours"
expect_no_log "AWS may hold part of its update"
role_description "${ROLE_A}" >/dev/null
role_description "${ROLE_B}" >/dev/null
[ "$(superseded_ids)" = "${ROLE_B}" ] || { echo "FAIL: the refused deploy changed supersededResources" >&2; exit 1; }
run_cdkd rollback "${STACK}" --yes
expect_rc 0 "cdkd rollback after the refused revert"
role_description "${ROLE_B}" >/dev/null
assert_gone "new copy ${ROLE_A} survived the rollback" \
  aws iam get-role --role-name "${ROLE_A}"
[ -z "$(superseded_ids)" ] || { echo "FAIL: state still keeps a superseded entry after the rollback" >&2; exit 1; }
CDKD_TEST_UPDATE=rename,desc run_cdkd diff "${STACK}" --fail
expect_rc 0 "diff --fail after the rollback"

echo "==> Phase 4c: somebody else's role holds the old copy's name; the deploy stops tracking the old copy (#8977)"
fail_a_rename desc "${ROLE_B}"
take_role_name "${ROLE_B}"
CDKD_TEST_UPDATE=desc run_cdkd deploy "${STACK}" --yes
expect_rc 0 "deploy over an old copy whose name somebody else holds"
expect_strangers_role_left "${ROLE_B}"
[ -z "$(superseded_ids)" ] || { echo "FAIL: state still keeps the old copy whose name is taken" >&2; exit 1; }
[ "$(role_description "${ROLE_A}")" = "old copy probe v2" ] || { echo "FAIL: the live ${ROLE_A} changed" >&2; exit 1; }
aws iam delete-role --role-name "${ROLE_B}"

echo "==> Phase 4d: a renamed bucket whose policy records the old name stays tracked (#9244)"
CDKD_TEST_UPDATE=desc,bucket run_cdkd deploy "${STACK}" --yes
expect_rc 0 "deploy of the bucket with a policy"
aws s3api head-bucket --bucket "${BUCKET_A}" --region "${REGION}" >/dev/null
CDKD_TEST_UPDATE=desc,bucket,bucketb,fail run_cdkd deploy "${STACK}" --no-rollback --force-stateful-recreation --yes
if [ "${RC}" = "0" ]; then
  echo "FAIL: the bucket rename with the refused queue succeeded" >&2
  cat "${LOG}" >&2
  exit 1
fi
aws s3api head-bucket --bucket "${BUCKET_A}" --region "${REGION}" >/dev/null
aws s3api head-bucket --bucket "${BUCKET_B}" --region "${REGION}" >/dev/null
ROWS_4D="$(superseded_rows)"
case ",${ROWS_4D}," in
  *",AWS::S3::Bucket:${BUCKET_A},"*) ;;
  *) echo "FAIL: state does not keep the old bucket ${BUCKET_A} as superseded (rows: ${ROWS_4D})" >&2; cat "${LOG}" >&2; exit 1 ;;
esac
expect_log "cdkd keeps it in state, and the next deploy deletes it"
expect_no_log "otherwise it is no longer tracked in state"
CDKD_TEST_UPDATE=desc,bucket,bucketb run_cdkd deploy "${STACK}" --yes
expect_rc 0 "deploy fixing the failure forward"
expect_log "superseded by an earlier deploy..."
assert_gone "old bucket ${BUCKET_A} survived the deploy that fixed the failure forward" \
  aws s3api head-bucket --bucket "${BUCKET_A}" --region "${REGION}"
aws s3api head-bucket --bucket "${BUCKET_B}" --region "${REGION}" >/dev/null
[ -z "$(superseded_ids)" ] || { echo "FAIL: state still keeps a superseded entry after the fix-forward deploy" >&2; exit 1; }
CDKD_TEST_UPDATE=desc run_cdkd deploy "${STACK}" --yes
expect_rc 0 "deploy removing the bucket"
assert_gone "bucket ${BUCKET_B} survived its removal from the template" \
  aws s3api head-bucket --bucket "${BUCKET_B}" --region "${REGION}"

echo "==> Phase 4e: reverting a failed rename of a type outside the adoption name table (#9511)"
CDKD_TEST_UPDATE=desc,doc run_cdkd deploy "${STACK}" --yes
expect_rc 0 "deploy of the document"
CDKD_TEST_UPDATE=desc,doc,docb,fail run_cdkd deploy "${STACK}" --no-rollback --force-stateful-recreation --yes
if [ "${RC}" = "0" ]; then
  echo "FAIL: the document rename with the refused queue succeeded" >&2
  cat "${LOG}" >&2
  exit 1
fi
[ "$(superseded_ids)" = "${DOC_A}" ] || { echo "FAIL: state does not keep ${DOC_A} as superseded" >&2; cat "${LOG}" >&2; exit 1; }
CDKD_TEST_UPDATE=desc,doc run_cdkd deploy "${STACK}" --force-stateful-recreation --yes
if [ "${RC}" = "0" ]; then
  echo "FAIL: the deploy putting ${DOC_A} back over the kept old copy succeeded" >&2
  cat "${LOG}" >&2
  exit 1
fi
expect_log "This stack's state keeps an old copy of Document"
expect_log "cdkd rollback ${STACK}"
expect_no_log "if it is yours"
aws ssm describe-document --name "${DOC_A}" --region "${REGION}" >/dev/null
run_cdkd rollback "${STACK}" --yes
expect_rc 0 "cdkd rollback after the refused document revert"
aws ssm describe-document --name "${DOC_A}" --region "${REGION}" >/dev/null
assert_gone "new document ${DOC_B} survived the rollback" \
  aws ssm describe-document --name "${DOC_B}" --region "${REGION}"
CDKD_TEST_UPDATE=desc run_cdkd deploy "${STACK}" --yes
expect_rc 0 "deploy removing the document"
assert_gone "document ${DOC_A} survived its removal from the template" \
  aws ssm describe-document --name "${DOC_A}" --region "${REGION}"

echo "==> Phase 5: destroy, with the old copy's name held by somebody else (#8977)"
fail_a_rename rename,desc "${ROLE_A}"
take_role_name "${ROLE_A}"
export CDKD_TEST_UPDATE=rename,desc
RC=0
node "${LOCAL_DIST}" destroy "${STACK}" --force --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  </dev/null >"${LOG}" 2>&1 || RC=$?
expect_rc 0 "destroy over an old copy whose name somebody else holds"
expect_strangers_role_left "${ROLE_A}"
assert_gone "role ${ROLE_B} still exists after destroy" \
  aws iam get-role --role-name "${ROLE_B}"
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
aws iam delete-role --role-name "${ROLE_A}"
assert_gone "role ${ROLE_A} still exists after the test deleted it" \
  aws iam get-role --role-name "${ROLE_A}"

trap - EXIT INT TERM
rm -f "${LOG}"
echo "[verify] PASS — diff and --require-approval count a superseded old copy; a taken name is left alone; a renamed bucket's old copy stays tracked"
