#!/usr/bin/env bash
# verify.sh — removing NodeToNodeEncryptionOptions replaces an OpenSearch
# domain, as CloudFormation does (go-to-k/cdkd#8709).
#
# Pre-fix cdkd planned the removal in place, Cloud Control refused it
# (NotUpdatable), and every later deploy failed the same way. Step 2 asserts
# the removal is planned as a replacement (refused without
# --force-stateful-recreation, the domain untouched); step 3 replaces it with
# the flag and asserts a NEW domain with node-to-node encryption off and the
# old one deleted.
#
# BSD/macOS-portable. NOTE: OpenSearch domain create + delete are SLOW
# (~15-20 min each); the replacement creates a second domain.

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

STACK="CdkdOsRemovalReplace"
LOGICAL_ID="Domain66AC69E0"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
DEPLOY_LOG="$(mktemp -t osrr-deploy.XXXXXX)"
DOMAINS_SEEN=""

export AWS_RETRY_MODE=adaptive
export AWS_MAX_ATTEMPTS=10

cleanup() {
  local rc=$?
  echo "==> Cleanup (errors tolerated)"
  set +e
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --region "${REGION}" --state-bucket "${STATE_BUCKET:-}" --yes >/dev/null 2>&1
  fi
  rm -f "${DEPLOY_LOG}" 2>/dev/null || true
  set -e
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then echo "FAIL: STATE_BUCKET required" >&2; exit 1; fi
if [ ! -f "${LOCAL_DIST}" ]; then echo "FAIL: build dist first (vp run build)" >&2; exit 1; fi

echo "==> Installing fixture deps"
[ -d node_modules ] || pnpm install --ignore-workspace --prefer-offline

echo "==> Pre-flight orphan scan"
if aws s3 ls "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1; then
  echo "FAIL: state already exists at ${STATE_KEY} — clean up first." >&2
  exit 1
fi

domain_name() { # the domain the state records
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" \
    | jq -r --arg id "${LOGICAL_ID}" '.resources[$id].physicalId // ""'
}
n2n_enabled() { # usage: n2n_enabled <domain name>
  aws opensearch describe-domain --domain-name "$1" --region "${REGION}" \
    --query 'DomainStatus.NodeToNodeEncryptionOptions.Enabled' --output text
}
run_deploy() { # usage: run_deploy <CDKD_TEST_UPDATE value> [extra flags...]; sets RC
  local phase="$1"
  shift
  set +e
  CDKD_TEST_UPDATE="${phase}" node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --verbose "$@" > "${DEPLOY_LOG}" 2>&1
  RC=$?
  set -e
}

echo "==> Step 1: deploy the domain with node-to-node encryption on (SLOW, ~15-20 min)"
run_deploy ""
if [ "${RC}" -ne 0 ]; then
  echo "FAIL: step 1 deploy exited ${RC}" >&2
  tail -60 "${DEPLOY_LOG}" >&2
  exit 1
fi
OLD_DOMAIN="$(domain_name)"
[ -n "${OLD_DOMAIN}" ] || { echo "FAIL: no domain recorded for ${LOGICAL_ID}" >&2; exit 1; }
DOMAINS_SEEN="${OLD_DOMAIN}"
[ "$(n2n_enabled "${OLD_DOMAIN}")" = "True" ] || { echo "FAIL: ${OLD_DOMAIN} lacks node-to-node encryption" >&2; exit 1; }
echo "    OK: ${OLD_DOMAIN} created with node-to-node encryption on"

echo "==> Step 2 (#8709): removing NodeToNodeEncryptionOptions is planned as a replacement"
run_deploy no-n2n
if [ "${RC}" -eq 0 ]; then
  echo "FAIL: the removal deployed without --force-stateful-recreation (planned in place?)" >&2
  tail -40 "${DEPLOY_LOG}" >&2
  exit 1
fi
if ! grep -qF "but it is a stateful resource" "${DEPLOY_LOG}"; then
  echo "FAIL: the removal was not refused as a stateful replacement (pre-fix: NotUpdatable in place)" >&2
  grep -iE "NotUpdatable|failed for|replacement" "${DEPLOY_LOG}" >&2 || true
  exit 1
fi
[ "$(domain_name)" = "${OLD_DOMAIN}" ] || { echo "FAIL: the refused deploy changed the recorded domain" >&2; exit 1; }
echo "    OK: refused as a stateful replacement; ${OLD_DOMAIN} untouched"

echo "==> Step 3 (#8709): the replacement with --force-stateful-recreation (SLOW, a new domain)"
run_deploy no-n2n --force-stateful-recreation
if [ "${RC}" -ne 0 ]; then
  echo "FAIL: the replacement deploy exited ${RC}" >&2
  grep -iE "NotUpdatable|failed for|Invalid" "${DEPLOY_LOG}" >&2 || true
  tail -60 "${DEPLOY_LOG}" >&2
  exit 1
fi
NEW_DOMAIN="$(domain_name)"
DOMAINS_SEEN="${DOMAINS_SEEN} ${NEW_DOMAIN}"
if [ -z "${NEW_DOMAIN}" ] || [ "${NEW_DOMAIN}" = "${OLD_DOMAIN}" ]; then
  echo "FAIL: the domain was not replaced (recorded: '${NEW_DOMAIN}', before: ${OLD_DOMAIN})" >&2
  exit 1
fi
[ "$(n2n_enabled "${NEW_DOMAIN}")" = "False" ] || { echo "FAIL: ${NEW_DOMAIN} still has node-to-node encryption on" >&2; exit 1; }
# The old domain is deleted (AWS may still report it as deleting).
OLD_STATE="$(aws opensearch describe-domain --domain-name "${OLD_DOMAIN}" --region "${REGION}" \
  --query 'DomainStatus.Deleted' --output text 2>&1 || true)"
case "${OLD_STATE}" in
  True|*ResourceNotFound*|*"not found"*) ;;
  *) echo "FAIL: the replaced domain ${OLD_DOMAIN} was not deleted: ${OLD_STATE}" >&2; exit 1 ;;
esac
echo "    OK: replaced by ${NEW_DOMAIN} with node-to-node encryption off; ${OLD_DOMAIN} deleted"

echo "==> Step 4: destroy (SLOW, ~15-20 min)"
set +e
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force --verbose > "${DEPLOY_LOG}" 2>&1
DESTROY_RC=$?
set -e
if [ "${DESTROY_RC}" -ne 0 ]; then
  echo "FAIL: destroy exited ${DESTROY_RC}" >&2
  tail -60 "${DEPLOY_LOG}" >&2
  exit 1
fi
echo "    OK: destroy exited 0"

echo "==> Step 5: assert 0 orphans"
assert_gone "state file still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
for name in ${DOMAINS_SEEN}; do
  LEFT=$(aws opensearch describe-domain --domain-name "${name}" --region "${REGION}" \
    --query 'DomainStatus.Deleted' --output text 2>&1 || true)
  case "${LEFT}" in
    True|*ResourceNotFound*|*"not found"*) ;;
    *) echo "FAIL: OpenSearch domain ${name} still exists after destroy (orphan): ${LEFT}" >&2; exit 1 ;;
  esac
done
echo "    OK: 0 orphans (state + every domain gone or deleting)"

echo ""
echo "==> opensearch-domain-removal-replace test passed: the removal replaced the domain, clean destroy 0 orphans"
trap - EXIT INT TERM
