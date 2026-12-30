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

STACK="CdkdImmutableTypePlannedReplacementExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
# Must match the ids in lib/.
CONFIG_ID="cdkd-integ-immutable-pc"
GROUP_ID="cdkd-integ-immutable-pg"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
REPLACED_LINE="AWS::MediaPackage::PackagingConfiguration ${STACK}/Config Config will be replaced"

if [ -z "${STATE_BUCKET:-}" ]; then echo "FAIL: STATE_BUCKET env var is required" >&2; exit 1; fi
if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: local binary not built at ${LOCAL_DIST} — run 'vp run build' first" >&2; exit 1
fi

bots() {
  aws lexv2-models list-bots --region "${REGION}" --filters name=BotName,values=cdkd-integ-immutable-bot,operator=EQ \
    --query 'botSummaries[].botId' --output text
}
bot_versions() { # the published versions with their descriptions, DRAFT left out
  aws lexv2-models list-bot-versions --bot-id "$(bots)" --region "${REGION}" \
    --query "botVersionSummaries[?botVersion!='DRAFT'].[botVersion,description]" --output text
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  aws mediapackage-vod delete-packaging-configuration --id "${CONFIG_ID}" --region "${REGION}" >/dev/null 2>&1 || true
  aws mediapackage-vod delete-packaging-group --id "${GROUP_ID}" --region "${REGION}" >/dev/null 2>&1 || true
  local bot
  for bot in $(bots); do
    aws lexv2-models delete-bot --bot-id "${bot}" --skip-resource-in-use-check --region "${REGION}" >/dev/null 2>&1 || true
  done
  aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
  aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

created_at() {
  aws mediapackage-vod describe-packaging-configuration --id "${CONFIG_ID}" --region "${REGION}" \
    --query CreatedAt --output text
}
segment_duration() {
  aws mediapackage-vod describe-packaging-configuration --id "${CONFIG_ID}" --region "${REGION}" \
    --query 'HlsPackage.SegmentDurationSeconds' --output text
}
assert_duration() { # usage: assert_duration <expected> <phase label>
  local now
  now="$(segment_duration)" || { echo "FAIL: $2: could not read ${CONFIG_ID}" >&2; exit 1; }
  if [ "${now}" != "$1" ]; then
    echo "FAIL: $2: SegmentDurationSeconds is ${now}, expected $1" >&2; exit 1
  fi
}
cdkd() { # usage: cdkd <command> [args...]
  local command="$1"
  shift
  node "${LOCAL_DIST}" "${command}" "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" "$@"
}
strip_ansi() { sed $'s/\x1b\\[[0-9;]*m//g'; }
expect_output() { # usage: expect_output <needle> <output> <phase label>
  if ! grep -qF -- "$1" <<<"$2"; then
    echo "FAIL: $3: the output lacks '$1'" >&2
    printf '%s\n' "$2" >&2
    exit 1
  fi
}

echo "==> Precondition: the type still has no update handler, and HlsPackage is not create-only"
TYPE_JSON="$(AWS_RETRY_MODE=adaptive AWS_MAX_ATTEMPTS=10 aws cloudformation describe-type --type RESOURCE \
  --type-name AWS::MediaPackage::PackagingConfiguration --region "${REGION}" --output json)"
node -e '
  const type = JSON.parse(process.argv[1]);
  const createOnly = JSON.parse(type.Schema).createOnlyProperties ?? [];
  if (type.ProvisioningType !== "IMMUTABLE" || createOnly.includes("/properties/HlsPackage")) {
    console.error(`FAIL: premise gone: ${type.ProvisioningType}, create-only ${createOnly}`);
    process.exit(1);
  }
' "${TYPE_JSON}"

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then npm install; fi

echo "==> Pre-run cleanup"
cleanup

echo "==> Phase 1: deploy (SegmentDurationSeconds=6)"
cdkd deploy --yes
assert_duration 6 "Phase 1"
FIRST_CREATED="$(created_at)"

export CDKD_TEST_UPDATE=true

echo "==> Phase 2: cdkd diff --fail-on=destructive lists the replacement"
RC=0
OUT="$(cdkd diff --fail-on=destructive 2>&1)" || RC=$?
OUT="$(strip_ansi <<<"${OUT}")"
if [ "${RC}" -ne 1 ]; then
  echo "FAIL: Phase 2: exit ${RC}, expected 1" >&2; printf '%s\n' "${OUT}" >&2; exit 1
fi
expect_output "${REPLACED_LINE}" "${OUT}" "Phase 2"
expect_output "[requires replacement: AWS cannot update this resource type in place" "${OUT}" "Phase 2"

echo "==> Phase 3: a rule for the changed property lets it through"
cdkd diff --fail-on=destructive --allow-change "${STACK}/Config#HlsPackage" >/dev/null

echo "==> Phase 4: --require-approval=destructive stops before anything changes"
RC=0
OUT="$(cdkd deploy --require-approval=destructive </dev/null 2>&1)" || RC=$?
OUT="$(strip_ansi <<<"${OUT}")"
if [ "${RC}" -eq 0 ]; then
  echo "FAIL: Phase 4: the deploy went through without an approval" >&2; exit 1
fi
expect_output "${REPLACED_LINE}" "${OUT}" "Phase 4"
# Only the question before the deploy says this; one during the deploy does not.
expect_output "but stdin is not interactive" "${OUT}" "Phase 4"
assert_duration 6 "Phase 4"

echo "==> Phase 4b: a type whose delete can lose something is refused before anything changes"
VERSIONS="$(bot_versions)"
grep -q "one" <<<"${VERSIONS}" || { echo "FAIL: Phase 4b: premise: no published bot version (${VERSIONS})" >&2; exit 1; }
RC=0
OUT="$(CDKD_TEST_UPDATE=guarded cdkd deploy --yes 2>&1)" || RC=$?
OUT="$(strip_ansi <<<"${OUT}")"
if [ "${RC}" -eq 0 ]; then
  echo "FAIL: Phase 4b: the stateful guard let the deploy through" >&2; exit 1
fi
expect_output "(AWS::Lex::BotVersion)" "${OUT}" "Phase 4b"
expect_output "cannot be updated in place by the provisioning layer it routes through" "${OUT}" "Phase 4b"
if grep -qF "Failed to update Version" <<<"${OUT}"; then
  echo "FAIL: Phase 4b: refused only after the update was sent" >&2; printf '%s\n' "${OUT}" >&2; exit 1
fi
[ "$(bot_versions)" = "${VERSIONS}" ] || { echo "FAIL: Phase 4b: the bot versions changed: $(bot_versions)" >&2; exit 1; }
assert_duration 6 "Phase 4b"

echo "==> Phase 5: approved by a rule, the deploy replaces it as before"
cdkd deploy --require-approval=destructive \
  --allow-change "${STACK}/Config" </dev/null
assert_duration 4 "Phase 5"
CONFIG_ARN="$(aws mediapackage-vod describe-packaging-configuration --id "${CONFIG_ID}" --region "${REGION}" --query Arn --output text)"
SECOND_CREATED="$(created_at)"
if [ -z "${FIRST_CREATED}" ] || [ "${FIRST_CREATED}" = "None" ] || [ "${SECOND_CREATED}" = "${FIRST_CREATED}" ]; then
  echo "FAIL: Phase 5: the configuration was created at '${FIRST_CREATED}' before and '${SECOND_CREATED}' after, so it was not replaced" >&2; exit 1
fi
READER_NAME="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | node -e '
  let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => console.log(JSON.parse(s).resources.Reader.physicalId));
')"
READER_VALUE="$(aws ssm get-parameter --name "${READER_NAME}" --region "${REGION}" --query Parameter.Value --output text)"
if [ "${READER_VALUE}" != "${CONFIG_ARN}" ]; then
  echo "FAIL: Phase 5: the reader holds ${READER_VALUE}, expected ${CONFIG_ARN}" >&2; exit 1
fi

echo "==> Phase 6: nothing is left to change"
cdkd diff --fail-on=any-change >/dev/null

echo "==> Phase 7: destroy"
cdkd destroy --force
assert_gone "packaging configuration left after destroy" \
  aws mediapackage-vod describe-packaging-configuration --id "${CONFIG_ID}" --region "${REGION}"
assert_gone "packaging group left after destroy" \
  aws mediapackage-vod describe-packaging-group --id "${GROUP_ID}" --region "${REGION}"
[ -z "$(bots)" ] || { echo "FAIL: bot left after destroy: $(bots)" >&2; exit 1; }
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

echo "[verify] PASS — the replacement of a type without an update handler is planned, listed and asked about before the deploy (#9231)"
