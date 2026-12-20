#!/usr/bin/env bash
# verify.sh — updates of an OpenSearch domain with serverless vector
# acceleration on (go-to-k/cdkd#8710).
#
# A t3 OpenSearch 3.1 domain declaring AIMLOptions.ServerlessVectorAcceleration
# reads back the S3 vectors engine disabled beside it, and Cloud Control's
# update re-sent that engine on every update, which UpdateDomainConfig refused
# on a non-optimized instance type. Step 2 updates the access policy (an
# update that never mentions AIMLOptions); step 3 drops AIMLOptions (its own
# remove op kept the engine out pre-fix too); step 4 changes the policy with
# AIMLOptions absent. Steps 2 and 4 failed pre-fix ("S3 Vectors Engine
# features are only supported with Opensearch Optimized instance types").
#
# BSD/macOS-portable. NOTE: OpenSearch domain create + delete are SLOW
# (~15-20 min each).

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

STACK="CdkdOpenSearchDomainAiml"
DOMAIN_NAME="cdkd-os-aiml"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
DEPLOY_LOG="$(mktemp -t osaiml-deploy.XXXXXX)"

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
if [ "$(aws opensearch list-domain-names --region "${REGION}" \
  --query "DomainNames[?DomainName=='${DOMAIN_NAME}'] | length(@)" --output text)" != "0" ]; then
  echo "FAIL: OpenSearch domain ${DOMAIN_NAME} already exists (a leftover run), or the listing failed — check and delete it first." >&2
  exit 1
fi

deploy_phase() { # usage: deploy_phase <label> [CDKD_TEST_UPDATE value]
  local label="$1" phase="${2:-}" rc
  echo "==> ${label}"
  set +e
  CDKD_TEST_UPDATE="${phase}" node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --verbose > "${DEPLOY_LOG}" 2>&1
  rc=$?
  set -e
  if [ "${rc}" -ne 0 ]; then
    echo "FAIL: ${label}: deploy exited ${rc}" >&2
    grep -iE "S3 Vectors Engine|failed for|Invalid|ValidationException|NotUpdatable" "${DEPLOY_LOG}" >&2 || true
    tail -60 "${DEPLOY_LOG}" >&2
    exit 1
  fi
  echo "    OK: deploy exited 0"
}
domain_field() { # usage: domain_field <JMESPath under DomainConfig>
  aws opensearch describe-domain-config --domain-name "${DOMAIN_NAME}" --region "${REGION}" \
    --query "DomainConfig.$1" --output text
}

deploy_phase "Step 1: deploy the domain with serverless vector acceleration on (SLOW, ~15-20 min)"
if [ "$(domain_field 'AIMLOptions.Options.ServerlessVectorAcceleration.Enabled')" != "True" ]; then
  echo "FAIL: the domain does not report serverless vector acceleration on" >&2
  exit 1
fi
echo "    OK: serverless vector acceleration is on"

deploy_phase "Step 2 (#8710): update the access policy, an update that never mentions AIMLOptions" policy
case "$(domain_field 'AccessPolicies.Options')" in
  *ESHttpGet*) echo "    OK: the update reached AWS (policy allows es:ESHttpGet)" ;;
  *) echo "FAIL: access policy after the update lacks es:ESHttpGet: $(domain_field 'AccessPolicies.Options')" >&2; exit 1 ;;
esac

deploy_phase "Step 3: drop AIMLOptions from the template (policy unchanged)" no-aiml
if [ "$(domain_field 'AIMLOptions.Options.ServerlessVectorAcceleration.Enabled')" != "True" ]; then
  echo "FAIL: dropping AIMLOptions turned serverless vector acceleration off (CloudFormation keeps it)" >&2
  exit 1
fi
echo "    OK: AWS keeps serverless vector acceleration on"

deploy_phase "Step 4 (#8710): change the policy with AIMLOptions absent from the record" no-aiml-policy
case "$(domain_field 'AccessPolicies.Options')" in
  *ESHttpHead*) echo "    OK: the update reached AWS (policy allows es:ESHttpHead)" ;;
  *) echo "FAIL: access policy after the update lacks es:ESHttpHead: $(domain_field 'AccessPolicies.Options')" >&2; exit 1 ;;
esac

echo "==> Step 5: destroy (SLOW, ~15-20 min)"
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

echo "==> Step 6: assert 0 orphans"
assert_gone "state file still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
DOM_LEFT=$(aws opensearch list-domain-names --region "${REGION}" \
  --query "DomainNames[?DomainName=='${DOMAIN_NAME}'] | length(@)" --output text)
if [ "${DOM_LEFT}" != "0" ]; then
  echo "FAIL: OpenSearch domain ${DOMAIN_NAME} still exists after destroy (orphan)" >&2
  exit 1
fi
echo "    OK: 0 orphans (state + domain gone)"

echo ""
echo "==> opensearch-domain-aiml test passed: updates beside serverless vector acceleration complete, clean destroy 0 orphans"
trap - EXIT INT TERM
