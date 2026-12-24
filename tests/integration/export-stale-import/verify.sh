#!/usr/bin/env bash
# go-to-k/cdkd#9202: once a producer leaves cdkd (`cdkd export`, `cdkd state orphan`), its consumer
# reads the export CloudFormation publishes, not the value cdkd recorded before.
set -euo pipefail

export AWS_PAGER=""
export AWS_CLI_AUTO_PROMPT=off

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
assert_gone_eventually() { # usage: assert_gone_eventually "<leak description>" aws <service> <read-verb> [args...]
  local desc="$1"
  shift
  for _ in $(seq 1 12); do
    if gone_probe "$@"; then
      return 0
    fi
    sleep 5
  done
  echo "FAIL: ${desc} (still present after 12 probes over ~60s)" >&2
  exit 1
}

cd "$(dirname "$0")"

REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"
LOCAL_DIST="${PWD}/../../../dist/cli.js"

EXPORTED="CdkdStaleImportExported"
ORPHANED="CdkdStaleImportOrphaned"
OTHER="CdkdStaleImportOther"
CONSUMER="CdkdStaleImportConsumer"
GHOST="CdkdStaleImportGhost"
STUCK="CdkdStaleImportStuck"
LATE="CdkdStaleImportLate"
# A prefix of its own: this run edits the exports index by hand, which every stack of a prefix shares.
STATE_PREFIX="cdkd-integ-stale-import"
INDEX_KEY="${STATE_PREFIX}/_index/${REGION}/exports.json"
TOPIC_PREFIX="cdkd-stale-import"
PARAM_PREFIX="/cdkd/stale-import-integ"
PROTECTED_LOG_GROUP="/cdkd/stale-import-integ/protected"

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET env var is required" >&2
  exit 1
fi
if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: local cdkd binary not built at ${LOCAL_DIST} — run 'vp run build' from repo root first" >&2
  exit 1
fi
ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
STATE_ARGS=(--state-bucket "${STATE_BUCKET}" --state-prefix "${STATE_PREFIX}" --region "${REGION}")

topic_arn() { # usage: topic_arn <exported|orphaned|other|stuck> <v1|v2>
  echo "arn:aws:sns:${REGION}:${ACCOUNT_ID}:${TOPIC_PREFIX}-$1-$2"
}

cleanup() {
  echo "==> Cleanup: consumer, producers in both engines, topics, parameters, state"
  set +e
  local out
  if ! out="$(aws logs put-log-group-deletion-protection --log-group-identifier "${PROTECTED_LOG_GROUP}" \
    --no-deletion-protection-enabled --region "${REGION}" 2>&1)" \
    && ! grep -q ResourceNotFoundException <<<"${out}"; then
    echo "WARN: could not clear the deletion protection of ${PROTECTED_LOG_GROUP}: ${out}" >&2
  fi
  for stack in "${CONSUMER}" "${LATE}" "${STUCK}" "${OTHER}" "${EXPORTED}" "${ORPHANED}"; do
    node "${LOCAL_DIST}" state destroy "${stack}" --state-bucket "${STATE_BUCKET:-}" \
      --state-prefix "${STATE_PREFIX}" --region "${REGION}" --yes >/dev/null 2>&1
  done
  for stack in "${EXPORTED}" "${ORPHANED}"; do
    aws cloudformation delete-stack --stack-name "${stack}" --region "${REGION}" >/dev/null 2>&1
    aws cloudformation wait stack-delete-complete --stack-name "${stack}" --region "${REGION}" >/dev/null 2>&1
  done
  aws logs delete-log-group --log-group-name "${PROTECTED_LOG_GROUP}" --region "${REGION}" >/dev/null 2>&1
  for name in exported orphaned other stuck late; do
    aws sns delete-topic --topic-arn "$(topic_arn "${name}" v1)" --region "${REGION}" >/dev/null 2>&1
    aws sns delete-topic --topic-arn "$(topic_arn "${name}" v2)" --region "${REGION}" >/dev/null 2>&1
    aws ssm delete-parameter --name "${PARAM_PREFIX}/${name}" --region "${REGION}" >/dev/null 2>&1
  done
  aws s3 rm "s3://${STATE_BUCKET}/cdkd-integ-stale-import/" --recursive >/dev/null 2>&1
  rm -rf cdk.out
  set -e
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

index_exports() { # the export names in the index, sorted, on one line
  aws s3 cp "s3://${STATE_BUCKET}/${INDEX_KEY}" - --region "${REGION}" | jq -r '.exports | keys | sort | join(" ")'
}
assert_index() { # usage: assert_index "<when>" "<sorted export names>"
  local got
  got="$(index_exports)" || return 1
  if [ "${got}" != "$2" ]; then
    echo "FAIL: exports index $1 holds '${got}' (want '$2')" >&2
    exit 1
  fi
  echo "    OK: exports index $1 holds '${got}'"
}
assert_param() { # usage: assert_param <exported|orphaned|other> <v1|v2>
  local got want
  want="$(topic_arn "$1" "$2")"
  got="$(aws ssm get-parameter --name "${PARAM_PREFIX}/$1" --region "${REGION}" --query Parameter.Value --output text)" || return 1
  if [ "${got}" != "${want}" ]; then
    echo "FAIL: the consumer's '$1' parameter is '${got}' (want '${want}')" >&2
    exit 1
  fi
  echo "    OK: the consumer's '$1' parameter is ${want}"
}
assert_cfn_export() { # usage: assert_cfn_export <export name> <exported|orphaned>
  local got want
  want="$(topic_arn "$2" v2)"
  got="$(aws cloudformation list-exports --region "${REGION}" --query "Exports[?Name=='$1'].[Value]" --output text)" || return 1
  if [ "${got}" != "${want}" ]; then
    echo "FAIL: CloudFormation export $1 is '${got}' (want '${want}')" >&2
    exit 1
  fi
}

if [ ! -d node_modules ]; then
  echo "==> Installing fixture deps"
  pnpm install --ignore-workspace --prefer-offline
fi

echo "==> Pre-run cleanup"
cleanup

echo "==> Phase 1: cdkd deploys the three producers, then their consumer"
node "${LOCAL_DIST}" deploy "${EXPORTED}" "${ORPHANED}" "${OTHER}" "${STATE_ARGS[@]}" --yes
node "${LOCAL_DIST}" deploy "${CONSUMER}" "${STATE_ARGS[@]}" --yes
assert_param exported v1
assert_param orphaned v1
assert_param other v1
assert_index "after the deploys" "CdkdStaleImportExportedTopic CdkdStaleImportOrphanedTopic CdkdStaleImportOtherTopic"

echo "==> Phase 2: cdkd export hands ${EXPORTED} to CloudFormation"
node "${LOCAL_DIST}" export "${EXPORTED}" "${STATE_ARGS[@]}" --yes
assert_index "after the export" "CdkdStaleImportOrphanedTopic CdkdStaleImportOtherTopic"

echo "==> Phase 3: cdkd state orphan drops the record of ${ORPHANED}"
node "${LOCAL_DIST}" state orphan "${ORPHANED}" "${STATE_ARGS[@]}" --yes
assert_index "after the orphan" "CdkdStaleImportOtherTopic"

echo "==> Phase 4: CloudFormation moves both exports to a new topic"
CDKD_TEST_GENERATION=v2 CDK_OUTDIR=cdk.out/v2 node bin/app.ts
for stack in "${EXPORTED}" "${ORPHANED}"; do
  aws cloudformation deploy --stack-name "${stack}" --region "${REGION}" \
    --template-file "cdk.out/v2/${stack}.template.json"
done
assert_cfn_export CdkdStaleImportExportedTopic exported
assert_cfn_export CdkdStaleImportOrphanedTopic orphaned

echo "==> Phase 5: without the fallback the consumer's deploy fails and keeps the old values"
set +e
OUT="$(node "${LOCAL_DIST}" deploy "${CONSUMER}" "${STATE_ARGS[@]}" -e --no-cfn-fallback --yes 2>&1)"
RC=$?
set -e
if [ "${RC}" -eq 0 ] || ! grep -q "not found in any stack" <<<"${OUT}"; then
  echo "FAIL: deploy --no-cfn-fallback exited ${RC}; wanted a refusal naming the missing export:" >&2
  printf '%s\n' "${OUT}" | tail -30 >&2
  exit 1
fi
echo "    OK: refused, the export is in no cdkd state"
assert_param exported v1

echo "==> Phase 6: diff sees the new values, and deploy applies them"
set +e
OUT="$(node "${LOCAL_DIST}" diff "${CONSUMER}" "${STATE_ARGS[@]}" --fail 2>&1)"
RC=$?
set -e
if [ "${RC}" -ne 1 ] || ! grep -q "${TOPIC_PREFIX}-exported-v2" <<<"${OUT}" || ! grep -q "${TOPIC_PREFIX}-orphaned-v2" <<<"${OUT}"; then
  echo "FAIL: diff --fail exited ${RC}; wanted 1 with both new values:" >&2
  printf '%s\n' "${OUT}" | tail -30 >&2
  exit 1
fi
node "${LOCAL_DIST}" deploy "${CONSUMER}" "${STATE_ARGS[@]}" -e --yes
assert_param exported v2
assert_param orphaned v2
assert_param other v1

echo "==> Phase 7: state orphan drops what an older cdkd left for a stack with no record"
aws s3 cp "s3://${STATE_BUCKET}/${INDEX_KEY}" - --region "${REGION}" \
  | jq --arg s "${GHOST}" --arg r "${REGION}" \
    '.exports.CdkdStaleImportGhostTopic = {value: "gone", producerStack: $s, producerRegion: $r}' \
  | aws s3 cp - "s3://${STATE_BUCKET}/${INDEX_KEY}" --region "${REGION}" --content-type application/json
assert_index "with a planted leftover" "CdkdStaleImportGhostTopic CdkdStaleImportOtherTopic"
set +e
OUT="$(node "${LOCAL_DIST}" state orphan "${GHOST}" "${STATE_ARGS[@]}" --yes 2>&1)"
RC=$?
set -e
if [ "${RC}" -ne 0 ] || ! grep -q "Removed 1 leftover export" <<<"${OUT}"; then
  echo "FAIL: state orphan exited ${RC}; wanted 0 and a line saying it dropped the leftover entry:" >&2
  printf '%s\n' "${OUT}" >&2
  exit 1
fi
assert_index "after the second orphan" "CdkdStaleImportOtherTopic"

echo "==> Phase 8: a destroy that fails part-way leaves no export of a deleted resource"
node "${LOCAL_DIST}" deploy "${STUCK}" "${STATE_ARGS[@]}" --yes
assert_index "after deploying ${STUCK}" "CdkdStaleImportOtherTopic CdkdStaleImportStuckTopic"
set +e
OUT="$(node "${LOCAL_DIST}" destroy "${STUCK}" "${STATE_ARGS[@]}" --force 2>&1)"
RC=$?
set -e
if [ "${RC}" -eq 0 ] || ! grep -qi "protect" <<<"${OUT}"; then
  echo "FAIL: the destroy of ${STUCK} exited ${RC}; wanted a refusal to delete its protected log group:" >&2
  printf '%s\n' "${OUT}" | tail -30 >&2
  exit 1
fi
aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_PREFIX}/${STUCK}/${REGION}/state.json" >/dev/null
assert_gone_eventually "SNS topic of ${STUCK}" \
  aws sns get-topic-attributes --topic-arn "$(topic_arn stuck v1)" --region "${REGION}"
assert_index "after the failed destroy" "CdkdStaleImportOtherTopic"
set +e
OUT="$(node "${LOCAL_DIST}" deploy "${LATE}" "${STATE_ARGS[@]}" -e --yes 2>&1)"
RC=$?
set -e
if [ "${RC}" -eq 0 ] || ! grep -q "not found in any stack" <<<"${OUT}"; then
  echo "FAIL: a new consumer of a deleted topic exited ${RC}; wanted a refusal naming the missing export:" >&2
  printf '%s\n' "${OUT}" | tail -30 >&2
  exit 1
fi
if ! gone_probe aws ssm get-parameter --name "${PARAM_PREFIX}/late" --region "${REGION}"; then
  echo "FAIL: the new consumer was deployed with the ARN of a deleted topic" >&2
  exit 1
fi
node "${LOCAL_DIST}" destroy "${STUCK}" "${STATE_ARGS[@]}" --remove-protection --force
assert_gone_eventually "log group ${PROTECTED_LOG_GROUP} leaked" \
  aws logs list-tags-for-resource --region "${REGION}" \
  --resource-arn "arn:aws:logs:${REGION}:${ACCOUNT_ID}:log-group:${PROTECTED_LOG_GROUP}"

echo "==> Phase 9: destroy, and the last producer's entry goes too"
node "${LOCAL_DIST}" destroy "${CONSUMER}" "${STATE_ARGS[@]}" --force
node "${LOCAL_DIST}" destroy "${OTHER}" "${STATE_ARGS[@]}" --force
assert_index "after the destroys" ""
for stack in "${EXPORTED}" "${ORPHANED}"; do
  aws cloudformation delete-stack --stack-name "${stack}" --region "${REGION}"
  aws cloudformation wait stack-delete-complete --stack-name "${stack}" --region "${REGION}"
done
# `state orphan` left this one in AWS on purpose.
aws sns delete-topic --topic-arn "$(topic_arn orphaned v1)" --region "${REGION}"
for name in exported orphaned other; do
  assert_gone_eventually "SSM parameter ${PARAM_PREFIX}/${name} leaked" \
    aws ssm get-parameter --name "${PARAM_PREFIX}/${name}" --region "${REGION}"
  for generation in v1 v2; do
    assert_gone_eventually "SNS topic ${name} ${generation} leaked" \
      aws sns get-topic-attributes --topic-arn "$(topic_arn "${name}" "${generation}")" --region "${REGION}"
  done
done

cleanup
trap - EXIT INT TERM
echo "PASS: export-stale-import"
