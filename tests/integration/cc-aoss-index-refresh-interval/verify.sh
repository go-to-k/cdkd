#!/usr/bin/env bash
# verify.sh — cdkd Cloud Control update of an OpenSearch Serverless index whose
# Settings declare RefreshInterval, a write-only member (go-to-k/cdkd#8485).
#
# Before the fix every Cloud Control update re-sent the unchanged Settings and
# the index API refused it ("Update to setting [index.refresh_interval] is not
# supported"), so no update of such an index could succeed.
#
# Phases:
#   1. Deploy the collection (with its encryption, network and data access
#      policies) and the index i8485 (RefreshInterval 10s, mapping f1). Assert
#      the index reads back with f1.
#   2. Re-deploy with CDKD_TEST_UPDATE=true (adds mapping field f2 only). The
#      deploy must succeed and the index read back with f2.
#   3. Destroy; assert the collection, the three policies and the state file
#      are gone.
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

STACK="CdkdCcAossIndexRefreshIntervalExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
COLLECTION="cdkd-aoss-8485"
LOCAL_DIST="$(cd ../../../dist && pwd)/cli.js"

# The index handler calls the collection with the caller's credentials, so the
# data access policy names the deploying principal (an assumed role's ROLE arn).
CALLER="$(aws sts get-caller-identity --query Arn --output text)"
case "${CALLER}" in
  arn:aws:sts::*:assumed-role/*)
    role="${CALLER#*:assumed-role/}"; role="${role%%/*}"
    # The role ARN with its path (an SSO role sits under aws-reserved/...).
    CALLER="$(aws iam get-role --role-name "${role}" --query Role.Arn --output text)" ;;
esac
export CDKD_TEST_PRINCIPAL="${CALLER}"

collection_count() { # strict: the number of collections named COLLECTION (any status)
  local out
  out=$(aws opensearchserverless batch-get-collection --names "${COLLECTION}" --region "${REGION}" \
    --query 'length(collectionDetails)' --output text) || return 1
  printf '%s\n' "${out}"
}
index_fields() { # the index's mapping field names, sorted, space-separated
  local endpoint="$1" out
  out=$(aws cloudcontrol get-resource --type-name AWS::OpenSearchServerless::Index \
    --identifier "i8485|${endpoint}" --region "${REGION}" \
    --query 'ResourceDescription.Properties' --output text) || return 1
  jq -r '(.Mappings.Properties // {}) | keys | join(" ")' <<<"${out}"
}

cleanup() {
  echo "==> Cleanup"
  set +eu
  [ -f "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  CID=$(aws opensearchserverless batch-get-collection --names "${COLLECTION}" --region "${REGION}" \
    --query 'collectionDetails[0].id' --output text 2>/dev/null)
  case "${CID}" in
    ''|None) ;;
    *) aws opensearchserverless delete-collection --id "${CID}" --region "${REGION}" >/dev/null 2>&1 ;;
  esac
  # The encryption policy cannot go while a collection still uses it: wait
  # for the collection to be gone first (up to 10 minutes).
  GONE=false
  for _ in $(seq 1 60); do
    [ "$(collection_count 2>/dev/null)" = "0" ] && { GONE=true; break; }
    sleep 10
  done
  if [ "${GONE}" != true ]; then
    echo "WARNING: collection ${COLLECTION} still exists after 10 minutes; policies ${COLLECTION}-enc, ${COLLECTION}-net and ${COLLECTION}-data may be left behind" >&2
  fi
  aws opensearchserverless delete-security-policy --name "${COLLECTION}-enc" --type encryption --region "${REGION}" >/dev/null 2>&1
  aws opensearchserverless delete-security-policy --name "${COLLECTION}-net" --type network --region "${REGION}" >/dev/null 2>&1
  aws opensearchserverless delete-access-policy --name "${COLLECTION}-data" --type data --region "${REGION}" >/dev/null 2>&1
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
  fi
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first" >&2; exit 1; }
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"; cleanup

# --- Phase 1: deploy --------------------------------------------------------
echo "==> Phase 1: deploy the collection and index i8485 (RefreshInterval 10s, field f1)"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
ENDPOINT="$(aws opensearchserverless batch-get-collection --names "${COLLECTION}" --region "${REGION}" \
  --query 'collectionDetails[0].collectionEndpoint' --output text)"
case "${ENDPOINT}" in
  https://*) ;;
  *) echo "FAIL: Phase 1: no endpoint for collection ${COLLECTION} (got '${ENDPOINT}')" >&2; exit 1 ;;
esac
P1_FIELDS="$(index_fields "${ENDPOINT}")" || { echo "FAIL: Phase 1: could not read index i8485" >&2; exit 1; }
[ "${P1_FIELDS}" = "f1" ] || { echo "FAIL: Phase 1: index i8485 fields are '${P1_FIELDS}', expected 'f1'" >&2; exit 1; }
[ "$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '.resources.Index.provisionedBy')" = "cc-api" ] ||
  { echo "FAIL: #8485 premise: the index is not on the Cloud Control route" >&2; exit 1; }
echo "    OK: index i8485 holds f1 on the Cloud Control route"

# --- Phase 2: a Mappings-only update ----------------------------------------
echo "==> Phase 2: add mapping field f2 only (RefreshInterval unchanged)"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes ||
  { echo "FAIL [#8485]: the index's Mappings-only update failed (the unchanged RefreshInterval was re-sent and refused)" >&2; exit 1; }
P2_FIELDS="$(index_fields "${ENDPOINT}")" || { echo "FAIL: Phase 2: could not read index i8485" >&2; exit 1; }
[ "${P2_FIELDS}" = "f1 f2" ] || { echo "FAIL: Phase 2: index i8485 fields are '${P2_FIELDS}', expected 'f1 f2'" >&2; exit 1; }
echo "    OK: f2 reached the index"

# --- Phase 3: destroy -------------------------------------------------------
echo "==> Phase 3: destroy"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
LEFT=""
for _ in $(seq 1 40); do
  LEFT="$(collection_count)" || { echo "FAIL: could not list collections after destroy" >&2; exit 1; }
  [ "${LEFT}" = "0" ] && break
  sleep 15
done
[ "${LEFT}" = "0" ] || { echo "FAIL: collection ${COLLECTION} still exists 10 min after destroy" >&2; exit 1; }
assert_gone "encryption policy still exists after destroy" aws opensearchserverless get-security-policy --name "${COLLECTION}-enc" --type encryption --region "${REGION}"
assert_gone "network policy still exists after destroy" aws opensearchserverless get-security-policy --name "${COLLECTION}-net" --type network --region "${REGION}"
assert_gone "data access policy still exists after destroy" aws opensearchserverless get-access-policy --name "${COLLECTION}-data" --type data --region "${REGION}"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: collection, policies and state gone"
trap - EXIT INT TERM

echo "[verify] PASS — an OpenSearch Serverless index declaring RefreshInterval takes a Mappings-only update on the Cloud Control route (#8485)"
