#!/usr/bin/env bash
# Compare a seed-only repository input, a DNS comment and a versioned trust store bundle (#8310).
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
# shellcheck source=../s3-versions.sh
source ../s3-versions.sh
BASE="CdkdCcWriteOnlyReappliedInputsExample"
REGION="${AWS_REGION:-us-east-1}"
LOCAL_DIST="$(cd ../../../dist && pwd)/cli.js"
: "${STATE_BUCKET:?Set STATE_BUCKET to the integration state bucket}"
RUN="$(node -p "require('node:crypto').randomBytes(8).toString('hex')")"
export CDKD_INTEG_RUN_ID="${RUN}"
STACK="${BASE}-${RUN}"
NAME="cdkd-in-${RUN}"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
STATE_KEY="${STATE_PREFIX}state.json"
LOCK_KEY="${STATE_PREFIX}lock.json"
# Only public test certificates and a text file go under this run's private seed prefix.
INPUTS="cdkd/${STACK}-inputs/${REGION}/"
export CDKD_TEST_INPUT_NAME="${NAME}" CDKD_TEST_INPUT_BUCKET="${STATE_BUCKET}" CDKD_TEST_INPUT_PREFIX="${INPUTS}"
echo "==> Testing ${NAME} with state prefix ${STATE_PREFIX} and inputs ${INPUTS}"

assert_empty() {
  assert_gone "state still present" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
  assert_gone "lock still present" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${LOCK_KEY}"
  assert_gone "repository still present" aws codecommit get-repository --region "${REGION}" --repository-name "${NAME}"
  aws elbv2 describe-trust-stores --region "${REGION}" --output json |
    jq -e --arg name "${NAME}" 'all(.TrustStores[]; .Name != $name)'
  aws route53 list-hosted-zones-by-name --dns-name "${NAME}.invalid." --output json |
    jq -e --arg zone "${NAME}.invalid." 'all(.HostedZones[]; .Name != $zone)'
}

# Only the random, run-specific inputs. These can exist before the first deploy.
purge_inputs() {
  s3_purge_prefix_versions "${STATE_BUCKET}" "${INPUTS}" all
}

cleanup() {
  trap - EXIT INT TERM
  set +eu
  rm -rf "${WORK_DIR:?}"
  local destroy_rc=0
  if [ "${STACK_PHASE}" != before ]; then
    if ! (gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${LOCK_KEY}"); then
      echo "WARN: lock present or unreadable, preserving ${STATE_PREFIX} and ${INPUTS}" >&2
      return
    fi
    if [ "${STACK_PHASE}" = active ]; then
      # Only start recovery for this run's own regional state. The probes
      # below distinguish a missing state from a failed read before any purge.
      if aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" >/dev/null 2>&1; then
        node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --stack-region "${REGION}" --yes
        destroy_rc=$?
      else
        destroy_rc=1
      fi
    fi
    # Even a successful destroy must leave no current state or lock.
    if ! (gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}") ||
       ! (gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${LOCK_KEY}"); then
      echo "WARN: state or lock present or unreadable, preserving ${STATE_PREFIX} and ${INPUTS}" >&2
      return
    fi
    # A failed first deploy can leave history but no current state. Preserve
    # any remaining rollback journal when state destroy did not complete.
    if [ "${destroy_rc}" -eq 0 ] || (gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_PREFIX}rollback-journal.json"); then
      s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all
    else
      echo "WARN: destroy failed and rollback journal present or unreadable, preserving ${STATE_PREFIX} and ${INPUTS}" >&2
      return
    fi
  fi
  purge_inputs
}

deploy() {
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes "$@"
}

inspect() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - |
    jq -e --argjson seed "$1" '.resources | select(
        (.Record.properties | has("Comment")) == $seed and
        (.Repository.properties | has("Code")) == $seed and
        (.Store.properties | has("CaCertificatesBundleS3ObjectVersion")) == $seed and
        all((.Record, .Repository, .Store); .provisionedBy == "cc-api")) |
      {record:.Record.physicalId, repository:.Repository.physicalId, store:.Store.physicalId,
       zone:.Zone.physicalId, network:.Network.physicalId} | select(all(.[]; type == "string" and length > 0))'
}

commit_id() {
  aws codecommit get-branch --region "${REGION}" --repository-name "${NAME}" --branch-name main --output json |
    jq -er '.branch.commitId | select(length > 0)'
}

check_live() {
  aws elbv2 describe-trust-stores --region "${REGION}" --trust-store-arns "${STORE}" --output json |
    jq -e --argjson count "$1" '.TrustStores[0] | .Status == "ACTIVE" and .NumberOfCaCertificates == $count'
  aws route53 list-resource-record-sets --hosted-zone-id "${ZONE}" --output json |
    jq -e --arg name "test.${NAME}.invalid." '[.ResourceRecordSets[] | select(.Type=="A")] ==
       [{Name:$name,Type:"A",TTL:60,ResourceRecords:[{Value:"192.0.2.1"}]}]'
  local actual
  actual="$(commit_id)"
  [ "${actual}" = "${COMMIT}" ] || { echo "FAIL: seed commit changed" >&2; exit 1; }
}

assert_empty
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "state before deploy"
s3_assert_versions_swept "${STATE_BUCKET}" "${INPUTS}" "seed inputs"
STACK_PHASE=before
WORK_DIR="$(mktemp -d)"
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

echo "==> Seed a repository and two versions of a CA bundle"
for i in 1 2; do
  openssl req -x509 -newkey rsa:2048 -nodes -keyout "${WORK_DIR}/${i}.key" -out "${WORK_DIR}/${i}.pem" \
    -days 2 -subj "/CN=${NAME}-${i}" 2>/dev/null
done
printf 'initial commit\n' > "${WORK_DIR}/README"
zip -qj "${WORK_DIR}/seed.zip" "${WORK_DIR}/README"
aws s3api put-object --region "${REGION}" --bucket "${STATE_BUCKET}" --key "${INPUTS}seed.zip" --body "${WORK_DIR}/seed.zip" >/dev/null
CDKD_TEST_CA_VERSION="$(aws s3api put-object --region "${REGION}" --bucket "${STATE_BUCKET}" --key "${INPUTS}ca.pem" --body "${WORK_DIR}/1.pem" --output json |
  jq -er '.VersionId | select(. and . != "null")')"
export CDKD_TEST_CA_VERSION
cat "${WORK_DIR}/1.pem" "${WORK_DIR}/2.pem" > "${WORK_DIR}/both.pem"
aws s3api put-object --region "${REGION}" --bucket "${STATE_BUCKET}" --key "${INPUTS}ca.pem" --body "${WORK_DIR}/both.pem" >/dev/null

echo "==> Create and move both SDK resources to Cloud Control"
unset CDKD_TEST_REMOVAL
STACK_PHASE=active
deploy
deploy --recreate-via-cc-api Record --recreate-via-cc-api Repository --force-stateful-recreation
BEFORE="$(inspect true)"
STORE="$(jq -er .store <<<"${BEFORE}")"
ZONE="$(jq -er .zone <<<"${BEFORE}")"
VPC="$(jq -er .network <<<"${BEFORE}")"
COMMIT="$(commit_id)"
check_live 1

echo "==> Drop the comment, seed code and pinned CA version together"
CDKD_TEST_REMOVAL=true deploy --pin-cc-api Record --pin-cc-api Repository
AFTER="$(inspect false)"
[ "${AFTER}" = "${BEFORE}" ] || { echo "FAIL: physical IDs changed" >&2; exit 1; }
check_live 2

node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
STACK_PHASE=destroyed
assert_gone "private zone still present" aws route53 get-hosted-zone --id "${ZONE}"
assert_gone "VPC still present" aws ec2 describe-vpcs --vpc-ids "${VPC}" --region "${REGION}"
assert_empty
trap - EXIT INT TERM
rm -rf "${WORK_DIR}"
purge_inputs
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all
s3_assert_versions_swept "${STATE_BUCKET}" "${INPUTS}" "seed inputs"
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "state teardown"
echo "PASS: cc-write-only-reapplied-inputs"
