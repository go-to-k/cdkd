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
export AWS_PAGER=""

STACK="CdkdSsmDocumentReplace"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
UNNAMED_LOGICAL="DocUnnamed"
NAMED_LOGICAL="DocNamed"
REQUIRES_LOGICAL="DocRequires"
NAMED_DOC="${STACK}-named"
DIFF_LOG="${TMPDIR:-/tmp}/cdkd-6568-diff.$$.log"

CLEANED_UP=0
PRE_RUN=0
cleanup() {
  if [ "${CLEANED_UP:-0}" = "1" ]; then
    return 0
  fi
  CLEANED_UP=1
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  rm -f "${DIFF_LOG}"
  # `state destroy` throws if no state exists; anything but a clean not-found counts as existing.
  STATE_LEFT=0
  if [ -n "${STATE_BUCKET:-}" ]; then
    if STATE_HEAD="$(aws s3api head-object --bucket "${STATE_BUCKET:-}" --key "${STATE_KEY}" 2>&1 >/dev/null)"; then
      STATE_LEFT=1
    elif ! grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<< "${STATE_HEAD}"; then
      STATE_LEFT=1
    fi
  fi
  if [ "${STATE_LEFT}" = "1" ] && [ -f "${LOCAL_DIST}" ] &&
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1; then
    STATE_LEFT=0
  fi
  # Shared account: the pre-run pass only reports tagged documents, since a peer may be running
  # this.
  LEFT_BY_TAG=""
  case "${STACK}" in
    CdkdSsm?*)
      if SWEPT_DOCS="$(aws ssm list-documents --region "${REGION}" \
        --filters "Key=Owner,Values=Self" "Key=tag:cdkd-integ,Values=${STACK}" \
        --query 'DocumentIdentifiers[].Name' --output text 2>&1)"; then
        for name in ${SWEPT_DOCS}; do
          [ "${name}" = "None" ] && continue
          if [ "${PRE_RUN}" = "1" ]; then
            LEFT_BY_TAG="${LEFT_BY_TAG} document:${name}"
          else
            aws ssm delete-document --name "${name}" --region "${REGION}" >/dev/null 2>&1 ||
              echo "WARN: could not delete document ${name}" >&2
          fi
        done
      else
        echo "WARN: could not list documents of ${STACK}: ${SWEPT_DOCS}" >&2
      fi
      ;;
    *)
      echo "WARN: teardown sweep refused: STACK='${STACK}' does not match CdkdSsm?*" >&2
      ;;
  esac
  if [ "${STATE_LEFT}" = "1" ]; then
    echo "WARN: state destroy failed: s3://${STATE_BUCKET:-}/${STATE_KEY} is kept, and documents of ${STACK} may remain" >&2
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET:-}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  set -eu
  if [ -n "${LEFT_BY_TAG}" ]; then
    echo "FAIL: ${STACK} documents exist before this run, possibly a peer's live run:${LEFT_BY_TAG}" >&2
    exit 1
  fi
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then echo "FAIL: STATE_BUCKET required" >&2; exit 1; fi
if [ ! -f "${LOCAL_DIST}" ]; then echo "FAIL: build dist first (vp run build)" >&2; exit 1; fi

echo "==> Installing fixture deps"
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"
PRE_RUN=1
cleanup
PRE_RUN=0
CLEANED_UP=0

read_state() { # $1 = python expression over `s` (the state fetched into STATE_JSON)
  printf '%s' "${STATE_JSON}" | python3 -c "import json, sys; s = json.load(sys.stdin); print($1)"
}
doc_field() { # usage: doc_field <name> <query>; strict, no fallback
  aws ssm describe-document --name "$1" --region "${REGION}" --query "$2" --output text
}
doc_content() { # usage: doc_content <name>; the DEFAULT version's content
  aws ssm get-document --name "$1" --region "${REGION}" --query Content --output text
}
assert_runs() { # usage: assert_runs <name> <expected command marker> <label>
  local body
  body="$(doc_content "$1")" || return 1
  grep -qF "$2" <<<"${body}" ||
    { echo "FAIL: $3: document $1's default version does not run '$2'. Content: ${body}" >&2; exit 1; }
}
assert_clean_diff() { # $1 = phase label; runs under the caller's CDKD_TEST_UPDATE
  node "${LOCAL_DIST}" diff "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" >"${DIFF_LOG}" 2>&1
  if ! grep -qF "No changes detected for stack ${STACK}" "${DIFF_LOG}"; then
    echo "FAIL: diff $1 is not clean. Tail:" >&2
    tail -20 "${DIFF_LOG}" >&2
    exit 1
  fi
}

echo "==> Phase 1: deploy (an unnamed default-method document + a named NewVersion one)"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")"
UNNAMED_V1="$(read_state "s['resources']['${UNNAMED_LOGICAL}']['physicalId']")"
NAMED_ID="$(read_state "s['resources']['${NAMED_LOGICAL}']['physicalId']")"
UNNAMED_ROUTE="$(read_state "s['resources']['${UNNAMED_LOGICAL}'].get('provisionedBy', '')")"
NAMED_ROUTE="$(read_state "s['resources']['${NAMED_LOGICAL}'].get('provisionedBy', '')")"
REQUIRES_ROUTE="$(read_state "s['resources']['${REQUIRES_LOGICAL}'].get('provisionedBy', '')")"
REQUIRES_SDK="$(read_state "s['resources']['${REQUIRES_LOGICAL}']['physicalId']")"
OUT_UNNAMED="$(read_state "s.get('outputs', {}).get('UnnamedDocumentName', '')")"
OUT_NAMED="$(read_state "s.get('outputs', {}).get('NamedDocumentName', '')")"

[ -n "${UNNAMED_V1}" ] && [ "${UNNAMED_V1}" != "None" ] && [ "${UNNAMED_V1}" != "${NAMED_DOC}" ] ||
  { echo "FAIL: ${UNNAMED_LOGICAL} physicalId '${UNNAMED_V1}' is not a generated document name" >&2; exit 1; }
[ "${NAMED_ID}" = "${NAMED_DOC}" ] ||
  { echo "FAIL: ${NAMED_LOGICAL} physicalId '${NAMED_ID}', expected '${NAMED_DOC}'" >&2; exit 1; }
[ "${UNNAMED_ROUTE}" = "sdk" ] && [ "${NAMED_ROUTE}" = "sdk" ] && [ "${REQUIRES_ROUTE}" = "sdk" ] ||
  { echo "FAIL: provisionedBy unnamed='${UNNAMED_ROUTE}' named='${NAMED_ROUTE}' requires='${REQUIRES_ROUTE}', expected sdk for all three" >&2; exit 1; }
[ "${OUT_UNNAMED}" = "${UNNAMED_V1}" ] && [ "${OUT_NAMED}" = "${NAMED_DOC}" ] ||
  { echo "FAIL: outputs unnamed='${OUT_UNNAMED}' named='${OUT_NAMED}' disagree with state ('${UNNAMED_V1}', '${NAMED_DOC}')" >&2; exit 1; }

for name in "${UNNAMED_V1}" "${NAMED_DOC}"; do
  status="$(doc_field "${name}" Document.Status)"
  [ "${status}" = "Active" ] ||
    { echo "FAIL: document ${name} Status='${status}', expected Active" >&2; exit 1; }
done
assert_runs "${UNNAMED_V1}" "cdkd-unnamed-v1" "phase 1"
assert_runs "${NAMED_DOC}" "cdkd-named-v1" "phase 1"
NAMED_LATEST_V1="$(doc_field "${NAMED_DOC}" Document.LatestVersion)"
echo "    ${UNNAMED_V1} and ${NAMED_DOC} (version ${NAMED_LATEST_V1}) are Active with the v1 command; outputs agree"
REQUIRES_LIVE="$(doc_field "${REQUIRES_SDK}" 'length(Document.Requires || `[]`)')"
[ "${REQUIRES_LIVE}" = "0" ] ||
  { echo "FAIL: ${REQUIRES_SDK} kept ${REQUIRES_LIVE} Requires entries; the #8052 premise (AWS drops them) no longer holds" >&2; exit 1; }
echo "    ${REQUIRES_SDK} is live with Requires dropped by AWS"

echo "==> Phase 1b: --recreate-via-cc-api ${REQUIRES_LOGICAL} (the record every pre-#8052 document has)"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --recreate-via-cc-api "${REQUIRES_LOGICAL}" --force-stateful-recreation --yes
STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")"
REQUIRES_CC="$(read_state "s['resources']['${REQUIRES_LOGICAL}']['physicalId']")"
REQUIRES_ROUTE="$(read_state "s['resources']['${REQUIRES_LOGICAL}'].get('provisionedBy', '')")"
[ "${REQUIRES_ROUTE}" = "cc-api" ] ||
  { echo "FAIL: ${REQUIRES_LOGICAL} provisionedBy='${REQUIRES_ROUTE}' after --recreate-via-cc-api, expected cc-api" >&2; exit 1; }
[ -n "${REQUIRES_CC}" ] && [ "${REQUIRES_CC}" != "None" ] && [ "${REQUIRES_CC}" != "${REQUIRES_SDK}" ] ||
  { echo "FAIL: ${REQUIRES_LOGICAL} was not recreated (physicalId '${REQUIRES_SDK}' -> '${REQUIRES_CC}')" >&2; exit 1; }
[ "$(doc_field "${REQUIRES_CC}" Document.Status)" = "Active" ] ||
  { echo "FAIL: ${REQUIRES_CC} is not Active after the Cloud Control create" >&2; exit 1; }
echo "    ${REQUIRES_LOGICAL} is on Cloud Control as ${REQUIRES_CC}"

echo "==> Phase 2: diff (expect no changes)"
# Empty, not `env -u` (a function call cannot take it); the stack updates only on exactly `true`.
CDKD_TEST_UPDATE= assert_clean_diff "after the create"
echo "    diff reports no changes"

echo "==> Phase 3: diff under the update (v1 -> v2)"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" diff "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" >"${DIFF_LOG}" 2>&1 || true
DIFF_PLAIN="$(sed 's/\x1b\[[0-9;]*m//g' "${DIFF_LOG}")"
content_line() { # usage: content_line <logicalId>
  awk -v id="$1" '
    /\[[~+-]\] / { cur = index($0, "] " id " (") > 0; next }
    cur && /^ *- Content:/ { print; exit }
  ' <<<"${DIFF_PLAIN}"
}
UNNAMED_LINE="$(content_line "${UNNAMED_LOGICAL}")"
NAMED_LINE="$(content_line "${NAMED_LOGICAL}")"
if [ -z "${UNNAMED_LINE}" ] || [ -z "${NAMED_LINE}" ]; then
  echo "FAIL [phase 3]: cdkd diff does not show both Content changes. Output:" >&2
  printf '%s\n' "${DIFF_PLAIN}" | tail -40 >&2
  exit 1
fi
grep -qF "[requires replacement]" <<<"${UNNAMED_LINE}" ||
  { echo "FAIL [phase 3]: ${UNNAMED_LOGICAL}'s Content change is not marked [requires replacement] (go-to-k/cdkd#6568): ${UNNAMED_LINE}" >&2; exit 1; }
if grep -qF "replacement" <<<"${NAMED_LINE}"; then
  echo "FAIL [phase 3]: ${NAMED_LOGICAL} (updateMethod NewVersion) is marked for replacement: ${NAMED_LINE}" >&2
  exit 1
fi
echo "    diff marks ${UNNAMED_LOGICAL} Content [requires replacement], ${NAMED_LOGICAL} Content in place"

echo "==> Phase 4: update (both commands v1 -> v2)"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force-stateful-recreation --yes

STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")"
UNNAMED_V2="$(read_state "s['resources']['${UNNAMED_LOGICAL}']['physicalId']")"
NAMED_ID_AFTER="$(read_state "s['resources']['${NAMED_LOGICAL}']['physicalId']")"
OUT_UNNAMED_AFTER="$(read_state "s.get('outputs', {}).get('UnnamedDocumentName', '')")"

[ -n "${UNNAMED_V2}" ] && [ "${UNNAMED_V2}" != "None" ] && [ "${UNNAMED_V2}" != "${UNNAMED_V1}" ] ||
  { echo "FAIL: ${UNNAMED_LOGICAL} was not replaced (physicalId '${UNNAMED_V1}' -> '${UNNAMED_V2}')" >&2; exit 1; }
[ "${OUT_UNNAMED_AFTER}" = "${UNNAMED_V2}" ] ||
  { echo "FAIL: output UnnamedDocumentName '${OUT_UNNAMED_AFTER}' != the replacement '${UNNAMED_V2}'" >&2; exit 1; }
assert_runs "${UNNAMED_V2}" "cdkd-unnamed-v2" "phase 4"
assert_gone "the replaced document ${UNNAMED_V1} still exists after the update" \
  aws ssm describe-document --name "${UNNAMED_V1}" --region "${REGION}"
echo "    ${UNNAMED_LOGICAL} replaced: ${UNNAMED_V1} -> ${UNNAMED_V2} (v2), old one deleted"

[ "${NAMED_ID_AFTER}" = "${NAMED_DOC}" ] ||
  { echo "FAIL: ${NAMED_LOGICAL} physicalId changed across the update ('${NAMED_DOC}' -> '${NAMED_ID_AFTER}')" >&2; exit 1; }
NAMED_LATEST_V2="$(doc_field "${NAMED_DOC}" Document.LatestVersion)"
NAMED_DEFAULT_V2="$(doc_field "${NAMED_DOC}" Document.DefaultVersion)"
[ "${NAMED_LATEST_V2}" = "$((NAMED_LATEST_V1 + 1))" ] ||
  { echo "FAIL: ${NAMED_DOC} latest version '${NAMED_LATEST_V2}', expected $((NAMED_LATEST_V1 + 1)) (one new version)" >&2; exit 1; }
[ "${NAMED_DEFAULT_V2}" = "${NAMED_LATEST_V2}" ] ||
  { echo "FAIL: ${NAMED_DOC} default version '${NAMED_DEFAULT_V2}' is not the new version '${NAMED_LATEST_V2}'" >&2; exit 1; }
assert_runs "${NAMED_DOC}" "cdkd-named-v2" "phase 4"
echo "    ${NAMED_DOC} updated in place: version ${NAMED_LATEST_V1} -> ${NAMED_LATEST_V2} (default, v2)"

REQUIRES_AFTER="$(read_state "s['resources']['${REQUIRES_LOGICAL}']['physicalId']")"
REQUIRES_ROUTE="$(read_state "s['resources']['${REQUIRES_LOGICAL}'].get('provisionedBy', '')")"
[ "${REQUIRES_AFTER}" = "${REQUIRES_CC}" ] ||
  { echo "FAIL: ${REQUIRES_LOGICAL} physicalId changed across the flip ('${REQUIRES_CC}' -> '${REQUIRES_AFTER}'); the sticky exemption claims parity" >&2; exit 1; }
[ "${REQUIRES_ROUTE}" = "sdk" ] ||
  { echo "FAIL: ${REQUIRES_LOGICAL} provisionedBy='${REQUIRES_ROUTE}' after the update, expected sdk (STICKY_CC_MIGRATION_EXEMPT)" >&2; exit 1; }
REQUIRES_TAG="$(aws ssm list-tags-for-resource --resource-type Document --resource-id "${REQUIRES_CC}" --region "${REGION}" \
  --query "TagList[?Key=='cdkd-8052'].Value | [0]" --output text)"
[ "${REQUIRES_TAG}" = "v2" ] ||
  { echo "FAIL: ${REQUIRES_CC} tag cdkd-8052='${REQUIRES_TAG}', expected v2 (go-to-k/cdkd#8052)" >&2; exit 1; }
echo "    ${REQUIRES_LOGICAL} flipped to the SDK route as ${REQUIRES_CC} and carries the v2 tag"

CDKD_TEST_UPDATE=true assert_clean_diff "after the update"
echo "    diff under the update mode reports no changes"

echo "==> Phase 4b: remove VersionName and TargetType alone (go-to-k/cdkd#8952)"
named_live() {
  aws ssm describe-document --name "${NAMED_DOC}" --region "${REGION}" \
    --query 'join(`|`, [Document.LatestVersion, Document.DefaultVersion, Document.VersionName || `none`, Document.TargetType])' --output text
}
WANT_NAMED="${NAMED_LATEST_V2}|${NAMED_LATEST_V2}|release-v2|/AWS::SSM::ManagedInstance"
[ "$(named_live)" = "${WANT_NAMED}" ] ||
  { echo "FAIL: ${NAMED_DOC} reads '$(named_live)' before the removal, expected '${WANT_NAMED}'" >&2; exit 1; }
CDKD_TEST_UPDATE=true CDKD_TEST_VERSION_REMOVAL=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${DIFF_LOG}" 2>&1 ||
  { tail -40 "${DIFF_LOG}" >&2; echo "FAIL: the removal failed; CloudFormation completes it" >&2; exit 1; }
grep -qE "the removal of .*VersionName.* changed nothing" "${DIFF_LOG}" ||
  { tail -40 "${DIFF_LOG}" >&2; echo "FAIL: the removal was not reported as kept" >&2; exit 1; }
[ "$(named_live)" = "${WANT_NAMED}" ] ||
  { echo "FAIL: ${NAMED_DOC} reads '$(named_live)' after the removal, expected '${WANT_NAMED}'" >&2; exit 1; }
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" |
  jq -e --arg id "${NAMED_LOGICAL}" '.resources[$id].properties | (has("VersionName") or has("TargetType")) | not' >/dev/null ||
  { echo "FAIL: the record of ${NAMED_LOGICAL} still names a removed property" >&2; exit 1; }
echo "    the removal completed, no version was made, the live document keeps both values"

echo "==> Phase 4c: declare both again (what a rollback of 4b sends)"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
[ "$(named_live)" = "${WANT_NAMED}" ] ||
  { echo "FAIL: ${NAMED_DOC} reads '$(named_live)' after declaring both again, expected '${WANT_NAMED}'" >&2; exit 1; }
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" |
  jq -e --arg id "${NAMED_LOGICAL}" '.resources[$id].properties | has("VersionName") and has("TargetType")' >/dev/null ||
  { echo "FAIL: the record of ${NAMED_LOGICAL} does not name both properties again" >&2; exit 1; }
echo "    nothing to change: the live document already holds both"

echo "==> Phase 4d: a failed deploy of release-v3 rolls back to release-v2 (go-to-k/cdkd#8987)"
NAMED_LATEST_V3="$((NAMED_LATEST_V2 + 1))"
if CDKD_TEST_UPDATE=true CDKD_TEST_NAMED_VERSION=v3 CDKD_TEST_FAIL=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${DIFF_LOG}" 2>&1; then
  tail -40 "${DIFF_LOG}" >&2
  echo "FAIL: the deploy with the failing queue succeeded" >&2
  exit 1
fi
if grep -qF "DuplicateDocumentVersionName" "${DIFF_LOG}"; then
  tail -40 "${DIFF_LOG}" >&2
  echo "FAIL: the rollback of ${NAMED_LOGICAL} was refused: release-v2 is already used by its version ${NAMED_LATEST_V2}" >&2
  exit 1
fi
FAIL_PLAIN="$(sed 's/\x1b\[[0-9;]*m//g' "${DIFF_LOG}")"
for want in "${NAMED_LOGICAL} \(AWS::SSM::Document\).*updated" \
  "Failed to create SQS queue FailingQueue" \
  "Rollback: ${NAMED_LOGICAL} restored successfully"; do
  grep -qE "${want}" <<<"${FAIL_PLAIN}" ||
    { tail -40 "${DIFF_LOG}" >&2; echo "FAIL: the failed deploy did not print '${want}'" >&2; exit 1; }
done
WANT_ROLLED_BACK="${NAMED_LATEST_V3}|${NAMED_LATEST_V2}|release-v2|/AWS::SSM::ManagedInstance"
[ "$(named_live)" = "${WANT_ROLLED_BACK}" ] ||
  { tail -40 "${DIFF_LOG}" >&2; echo "FAIL: ${NAMED_DOC} reads '$(named_live)' after the rollback, expected '${WANT_ROLLED_BACK}' (version ${NAMED_LATEST_V3} made, then version ${NAMED_LATEST_V2} the default again)" >&2; exit 1; }
assert_runs "${NAMED_DOC}" "cdkd-named-v2" "phase 4d"
CDKD_TEST_UPDATE=true assert_clean_diff "after the rollback"
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" >"${DIFF_LOG}" 2>&1 ||
  { tail -40 "${DIFF_LOG}" >&2; echo "FAIL: drift after the rollback did not exit 0" >&2; exit 1; }
grep "no drift detected" "${DIFF_LOG}" | grep -qvF "NOTHING was" ||
  { tail -40 "${DIFF_LOG}" >&2; echo "FAIL: drift after the rollback is not clean" >&2; exit 1; }
echo "    version ${NAMED_LATEST_V2} is the default again, no version was made for the rollback; diff and drift are clean"

echo "==> Phase 4e: other content under the used release-v2 is refused by name"
if CDKD_TEST_UPDATE=true CDKD_TEST_NAMED_CONTENT=v4 node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${DIFF_LOG}" 2>&1; then
  tail -40 "${DIFF_LOG}" >&2
  echo "FAIL: the deploy of other content under release-v2 succeeded" >&2
  exit 1
fi
grep -qF "VersionName release-v2 is already used by version ${NAMED_LATEST_V2}" "${DIFF_LOG}" ||
  { tail -40 "${DIFF_LOG}" >&2; echo "FAIL: the refusal does not name the version that has release-v2" >&2; exit 1; }
[ "$(named_live)" = "${WANT_ROLLED_BACK}" ] ||
  { echo "FAIL: ${NAMED_DOC} reads '$(named_live)' after the refusal, expected '${WANT_ROLLED_BACK}'" >&2; exit 1; }
echo "    refused, and the live document is unchanged"

echo "==> Phase 4f: drift --revert after the default version moved outside cdkd, Content declared as a string"
CDKD_TEST_UPDATE=true CDKD_TEST_NAMED_VERSION=v5 CDKD_TEST_NAMED_STRING=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
NAMED_LATEST_V5="$((NAMED_LATEST_V3 + 1))"
WANT_V5="${NAMED_LATEST_V5}|${NAMED_LATEST_V5}|release-v5|/AWS::SSM::ManagedInstance"
[ "$(named_live)" = "${WANT_V5}" ] ||
  { echo "FAIL: ${NAMED_DOC} reads '$(named_live)' after the release-v5 deploy, expected '${WANT_V5}'" >&2; exit 1; }
aws ssm update-document-default-version --name "${NAMED_DOC}" --document-version "${NAMED_LATEST_V2}" --region "${REGION}" >/dev/null
assert_runs "${NAMED_DOC}" "cdkd-named-v2" "phase 4f, after the move"
DRIFT_RC=0
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" >"${DIFF_LOG}" 2>&1 || DRIFT_RC=$?
[ "${DRIFT_RC}" = "1" ] && grep -qF "${NAMED_LOGICAL}" "${DIFF_LOG}" ||
  { tail -40 "${DIFF_LOG}" >&2; echo "FAIL: drift exited ${DRIFT_RC} after the move, expected 1 naming ${NAMED_LOGICAL}" >&2; exit 1; }
node "${LOCAL_DIST}" drift "${STACK}" --revert --yes --state-bucket "${STATE_BUCKET}" --region "${REGION}" >"${DIFF_LOG}" 2>&1 ||
  { tail -40 "${DIFF_LOG}" >&2; echo "FAIL: drift --revert failed" >&2; exit 1; }
[ "$(named_live)" = "${WANT_V5}" ] ||
  { tail -40 "${DIFF_LOG}" >&2; echo "FAIL: ${NAMED_DOC} reads '$(named_live)' after the revert, expected '${WANT_V5}'" >&2; exit 1; }
assert_runs "${NAMED_DOC}" "cdkd-named-v5" "phase 4f"
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" >"${DIFF_LOG}" 2>&1 ||
  { tail -40 "${DIFF_LOG}" >&2; echo "FAIL: drift after the revert did not exit 0" >&2; exit 1; }
echo "    version ${NAMED_LATEST_V5} is the default again, no version was made; drift is clean"

echo "==> Phase 4g: --revert-failed after AWS refused new Content (go-to-k/cdkd#9683)"
# No VersionName, and a tag that lands before the refusal: with a name the revert finds the version
# by it, and where nothing landed cdkd sees that AWS holds none of the update.
CDKD_TEST_UPDATE=true CDKD_TEST_VERSION_REMOVAL=true CDKD_TEST_NAMED_CONTENT=v6 node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
NAMED_LATEST_V6="$((NAMED_LATEST_V5 + 1))"
WANT_V6="${NAMED_LATEST_V6}|${NAMED_LATEST_V6}|none|/AWS::SSM::ManagedInstance"
[ "$(named_live)" = "${WANT_V6}" ] ||
  { echo "FAIL: ${NAMED_DOC} reads '$(named_live)' after the v6 deploy, expected '${WANT_V6}'" >&2; exit 1; }
if CDKD_TEST_UPDATE=true CDKD_TEST_VERSION_REMOVAL=true CDKD_TEST_NAMED_CONTENT=v7 CDKD_TEST_NAMED_REFUSED=true \
  node "${LOCAL_DIST}" deploy "${STACK}" --no-rollback --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes \
  >"${DIFF_LOG}" 2>&1; then
  tail -40 "${DIFF_LOG}" >&2
  echo "FAIL: the deploy of Content with no such action succeeded" >&2
  exit 1
fi
grep -qF "InvalidDocumentContent" "${DIFF_LOG}" ||
  { tail -40 "${DIFF_LOG}" >&2; echo "FAIL: premise: AWS did not refuse the Content with InvalidDocumentContent" >&2; exit 1; }
aws ssm list-tags-for-resource --resource-type Document --resource-id "${NAMED_DOC}" --region "${REGION}" \
  --query 'TagList[].Key' --output text | grep -w "cdkd-9683" >/dev/null ||
  { echo "FAIL: premise: the tag of the refused update did not land" >&2; exit 1; }
node "${LOCAL_DIST}" rollback "${STACK}" --force --revert-failed \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" >"${DIFF_LOG}" 2>&1 ||
  { tail -40 "${DIFF_LOG}" >&2; echo "FAIL: rollback --revert-failed failed on a document the refused update never changed" >&2; exit 1; }
grep -qF "${NAMED_LOGICAL} reverted successfully" "${DIFF_LOG}" ||
  { tail -40 "${DIFF_LOG}" >&2; echo "FAIL: the rollback did not say it reverted ${NAMED_LOGICAL}" >&2; exit 1; }
[ "$(named_live)" = "${WANT_V6}" ] ||
  { tail -40 "${DIFF_LOG}" >&2; echo "FAIL: ${NAMED_DOC} reads '$(named_live)' after the revert, expected '${WANT_V6}'" >&2; exit 1; }
assert_runs "${NAMED_DOC}" "cdkd-named-v6" "phase 4g"
TAGS_9683="$(aws ssm list-tags-for-resource --resource-type Document --resource-id "${NAMED_DOC}" --region "${REGION}" \
  --query 'TagList[].Key' --output text)"
grep -qw "cdkd-integ" <<<"${TAGS_9683}" ||
  { echo "FAIL: ${NAMED_DOC} has the tags '${TAGS_9683}' after the revert, expected cdkd-integ" >&2; exit 1; }
if grep -qw "cdkd-9683" <<<"${TAGS_9683}"; then
  echo "FAIL: ${NAMED_DOC} still has the tag of the refused update" >&2
  exit 1
fi
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" >"${DIFF_LOG}" 2>&1 ||
  { tail -40 "${DIFF_LOG}" >&2; echo "FAIL: drift after the revert did not exit 0" >&2; exit 1; }
echo "    the refused update is reverted, version ${NAMED_LATEST_V6} is still the default; drift is clean"

echo "==> Phase 5: destroy"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

assert_gone "document ${UNNAMED_V2} still exists after destroy" \
  aws ssm describe-document --name "${UNNAMED_V2}" --region "${REGION}"
assert_gone "document ${NAMED_DOC} still exists after destroy" \
  aws ssm describe-document --name "${NAMED_DOC}" --region "${REGION}"
assert_gone "document ${REQUIRES_CC} still exists after destroy" \
  aws ssm describe-document --name "${REQUIRES_CC}" --region "${REGION}"
assert_gone "the recreated-away document ${REQUIRES_SDK} still exists" \
  aws ssm describe-document --name "${REQUIRES_SDK}" --region "${REGION}"
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

cleanup
trap - EXIT INT TERM
echo "[verify] PASS — a default-method SSM document was replaced on a Content change, a NewVersion one gained a version in place, a Cloud Control document declaring Requires flipped to the SDK route and took a tag update, a removal of VersionName and TargetType alone kept both, a rollback made the version that already had its VersionName the default again and so did a drift --revert, a refused Content update was reverted, destroy left nothing"
