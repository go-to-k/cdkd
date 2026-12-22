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

STACK="CdkdCcRemovalEndStatesExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -n "${STATE_BUCKET:-}" ] && [ -f "${LOCAL_DIST}" ] && ! (gone_probe aws s3api head-object --bucket "${STATE_BUCKET:-}" --key "${STATE_KEY}" --region "${REGION}"); then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1 ||
      echo "WARN: state destroy of ${STACK} failed; check for a leftover stream ${STREAM:-}, document ${DOC:-} and attachment ${ATTACHMENT:-}" >&2
  fi
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET env var is required" >&2; exit 1
fi
if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: local binary not built at ${LOCAL_DIST} — run 'vp run build' from repo root first" >&2; exit 1
fi
if [ ! -d node_modules ]; then npm install; fi

echo "==> Pre-run cleanup"
cleanup

# Without the pin a deploy returns the document and the stream to their SDK providers.
PIN=(--pin-cc-api Doc --pin-cc-api Stream)

state() { aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}"; }
deploy() { # usage: deploy <phase> [args...]
  local phase="$1"; shift
  RES_PHASE="${phase}" node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes "$@"
}
versions() { # -> "<version>=<name> ..." oldest first
  aws ssm list-document-versions --name "${DOC}" --region "${REGION}" --output json \
    | jq -r '[.DocumentVersions[] | "\(.DocumentVersion)=\(.VersionName // "-")"] | sort | join(" ")'
}
default_version() {
  aws ssm describe-document --name "${DOC}" --region "${REGION}" --query Document.DefaultVersion --output text
}
doc_tag() {
  aws ssm list-tags-for-resource --resource-type Document --resource-id "${DOC}" --region "${REGION}" \
    --output json | jq -r '.TagList[] | select(.Key == "phase") | .Value'
}
stream_mode() {
  aws kinesis describe-stream-summary --stream-name "${STREAM}" --region "${REGION}" \
    --query StreamDescriptionSummary.StreamModeDetails.StreamMode --output text
}
attachment() { # -> "<name> <tags as JSON>"; Global Accelerator answers in us-west-2 only
  local name tags
  name="$(aws globalaccelerator describe-cross-account-attachment --attachment-arn "${ATTACHMENT}" \
    --region us-west-2 --query CrossAccountAttachment.Name --output text)" || return 1
  tags="$(aws globalaccelerator list-tags-for-resource --resource-arn "${ATTACHMENT}" --region us-west-2 \
    --output json | jq -cS '[.Tags[] | select(.Key | startswith("aws:") | not) | {(.Key): .Value}] | add // {}')" || return 1
  echo "${name} ${tags}"
}
expect() { # usage: expect "<what>" <actual> <expected>
  [ "$2" = "$3" ] || { echo "FAIL: $1 is '$2', expected '$3'" >&2; exit 1; }
  echo "    OK: $1 is '$2'"
}

echo "==> Phase 1: deploy a named YAML document, an on-demand stream and an attachment, then move the first two to Cloud Control"
deploy 1
deploy 1 --recreate-via-cc-api Doc --recreate-via-cc-api Stream --force-stateful-recreation
BEFORE="$(state)"
DOC="$(jq -er '.resources.Doc.physicalId' <<<"${BEFORE}")"
STREAM="$(jq -er '.resources.Stream.physicalId' <<<"${BEFORE}")"
ATTACHMENT="$(jq -er '.resources.Attachment.physicalId' <<<"${BEFORE}")"
expect "the route" "$(jq -r '[.resources.Doc, .resources.Stream, .resources.Attachment] | map(.provisionedBy) | unique | join(",")' <<<"${BEFORE}")" "cc-api"
expect "the version list" "$(versions)" "1=first"
expect "the stream mode" "$(stream_mode)" "ON_DEMAND"
expect "the attachment" "$(attachment)" 'cdkd-cc-removal-one {"a":"1","gone":"x"}'

echo "==> Phase 2: remove VersionName beside a tag change (the name and version stay)"
deploy 2 "${PIN[@]}"
expect "the version list" "$(versions)" "1=first"
expect "the document tag" "$(doc_tag)" "b"
expect "the attachment (one tag removed)" "$(attachment)" 'cdkd-cc-removal-one {"a":"1"}'

echo "==> Phase 3: change the content (a new default version without a name)"
deploy 3 "${PIN[@]}"
expect "the version list" "$(versions)" "1=first 2=-"
expect "the default version" "$(default_version)" "2"
expect "the route after the pinned deploys" "$(state | jq -r '[.resources.Doc, .resources.Stream] | map(.provisionedBy) | unique | join(",")')" "cc-api"
expect "the attachment (name, value and new tag together)" "$(attachment)" 'cdkd-cc-removal-two {"a":"2","new":"1"}'

echo "==> Phase 3b: a refused tag call, then rollback --revert-failed (another owner's tag stays)"
aws globalaccelerator tag-resource --resource-arn "${ATTACHMENT}" --tags Key=owner,Value=external --region us-west-2
RC=0
OUT="$(RES_REFUSED_TAG=1 deploy 3 "${PIN[@]}" --no-rollback 2>&1)" || RC=$?
[ "${RC}" != 0 ] || { echo "${OUT}"; echo "FAIL: the deploy with a tag AWS refuses succeeded" >&2; exit 1; }
expect "the attachment (name changed, tags refused)" "$(attachment)" 'cdkd-cc-removal-refused {"a":"2","new":"1","owner":"external"}'
OUT="$(node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --revert-failed --force 2>&1)" || { echo "${OUT}"; echo "FAIL: the rollback failed" >&2; exit 1; }
echo "${OUT}"
grep -qF "asked for a tag with the key owner, but" <<<"${OUT}" || { echo "FAIL: the rollback does not name the tag it left" >&2; exit 1; }
expect "the attachment (rolled back)" "$(attachment)" 'cdkd-cc-removal-two {"a":"2","new":"1","owner":"external"}'

echo "==> Phase 4: remove StreamModeDetails without a ShardCount (refused before any AWS call)"
RECORDED="$(state | jq -S '.resources')"
RC=0
OUT="$(deploy 4 "${PIN[@]}" 2>&1)" || RC=$?
if [ "${RC}" = 0 ] || ! grep -qF 'ShardCount is expected when StreamMode=PROVISIONED' <<<"${OUT}"; then
  echo "${OUT}"; echo "FAIL: the deploy did not refuse the StreamModeDetails removal (rc=${RC})" >&2; exit 1
fi
expect "the stream mode" "$(stream_mode)" "ON_DEMAND"
[ "$(state | jq -S '.resources')" = "${RECORDED}" ] || { echo "FAIL: the refusal changed the record" >&2; exit 1; }

echo "==> Phase 5: the same removal with ShardCount declared"
deploy 5 "${PIN[@]}"
expect "the stream mode" "$(stream_mode)" "PROVISIONED"
expect "the stream" "$(state | jq -r '.resources.Stream.physicalId')" "${STREAM}"
expect "the attachment (its own Tags removed)" "$(attachment)" 'cdkd-cc-removal-two {"owner":"external"}'
expect "the attachment ARN" "$(state | jq -r '.resources.Attachment.physicalId')" "${ATTACHMENT}"

echo "==> Destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
# SSM answers InvalidDocument here; its message says "does not exist".
assert_gone "document ${DOC} still exists after destroy" aws ssm describe-document --name "${DOC}" --region "${REGION}"
for _ in $(seq 1 24); do
  gone_probe aws kinesis describe-stream-summary --stream-name "${STREAM}" --region "${REGION}" && break
  sleep 5
done
assert_gone "stream ${STREAM} still exists after destroy" aws kinesis describe-stream-summary --stream-name "${STREAM}" --region "${REGION}"
assert_gone "attachment ${ATTACHMENT} still exists after destroy" aws globalaccelerator describe-cross-account-attachment --attachment-arn "${ATTACHMENT}" --region us-west-2
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

trap - EXIT INT TERM
echo "[verify] PASS — removals end where CloudFormation ends (SSM document name, Kinesis stream mode, Global Accelerator tags)"
