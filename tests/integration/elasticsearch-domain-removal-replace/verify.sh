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

STACK="CdkdEsRemovalReplace"
LOGICAL_ID="Domain"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
DEPLOY_STARTED=""
DEPLOY_LOG="$(mktemp -t esrr-deploy.XXXXXX)"
DOMAINS_SEEN=""

export AWS_RETRY_MODE=adaptive
export AWS_MAX_ATTEMPTS=10

cleanup() {
  local rc=$?
  echo "==> Cleanup (errors tolerated)"
  set +e
  if [ -n "${DEPLOY_STARTED}" ] && [ -x "${LOCAL_DIST}" ]; then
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
if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"; then
  echo "FAIL: state exists at ${STATE_KEY}, or its absence could not be proven — check it first." >&2
  exit 1
fi

domain_name() { # the domain the state records
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" \
    | jq -r --arg id "${LOGICAL_ID}" '.resources[$id].physicalId // ""'
}
enabled() { # usage: enabled <domain name> <property>
  aws es describe-elasticsearch-domain --domain-name "$1" --region "${REGION}" \
    --query "DomainStatus.$2.Enabled" --output text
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

DEPLOY_STARTED=1
echo "==> Step 1: deploy the domain with both encryption settings on (SLOW, ~15-20 min)"
run_deploy ""
if [ "${RC}" -ne 0 ]; then
  echo "FAIL: step 1 deploy exited ${RC}" >&2
  tail -60 "${DEPLOY_LOG}" >&2
  exit 1
fi
OLD_DOMAIN="$(domain_name)"
[ -n "${OLD_DOMAIN}" ] || { echo "FAIL: no domain recorded for ${LOGICAL_ID}" >&2; exit 1; }
DOMAINS_SEEN="${OLD_DOMAIN}"
for property in NodeToNodeEncryptionOptions EncryptionAtRestOptions; do
  [ "$(enabled "${OLD_DOMAIN}" "${property}")" = "True" ] || { echo "FAIL: ${OLD_DOMAIN} has ${property} off" >&2; exit 1; }
done
echo "    OK: ${OLD_DOMAIN} created with both encryption settings on"

assert_diff_replaces() { # usage: assert_diff_replaces <yes|no> <property> <CDKD_TEST_UPDATE value>
  local expected="$1" property="$2" phase="$3" out line actual=no
  if ! out="$(CDKD_TEST_UPDATE="${phase}" node "${LOCAL_DIST}" diff "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1)"; then
    echo "FAIL: cdkd diff failed for '${phase}':" >&2
    echo "${out}" >&2
    exit 1
  fi
  line="$(grep -F "${property}" <<<"${out}" || true)"
  [ -n "${line}" ] || { echo "FAIL: the diff for '${phase}' does not show ${property}:" >&2; echo "${out}" >&2; exit 1; }
  if grep -qF "[requires replacement]" <<<"${line}"; then actual=yes; fi
  if [ "${actual}" != "${expected}" ]; then
    echo "FAIL: '${phase}' previews ${property} with replacement=${actual}, expected ${expected}:" >&2
    echo "${out}" >&2
    exit 1
  fi
}
assert_synthesized() { # usage: assert_synthesized <CDKD_TEST_UPDATE value> <property> <expected JSON>; reads the last synth
  local actual
  actual="$(jq -c --arg id "${LOGICAL_ID}" --arg p "$2" '.Resources[$id].Properties[$p]' "cdk.out/${STACK}.template.json")"
  [ "${actual}" = "$3" ] || { echo "FAIL: '$1' synthesized $2 as ${actual}, expected $3" >&2; exit 1; }
}

echo "==> Step 1b (#8875, #8881): the diff shows each removal and each switch-off as a replacement (no AWS change)"
for property in NodeToNodeEncryptionOptions EncryptionAtRestOptions; do
  assert_diff_replaces yes "${property}" "remove:${property}"
  assert_synthesized "remove:${property}" "${property}" null
  assert_diff_replaces yes "${property}" "off:${property}"
  assert_synthesized "off:${property}" "${property}" '{"Enabled":false}'
done
echo "    OK: both removals and both switch-offs preview as replacements"

echo "==> Step 2 (#8875, #8881): each change is refused as a stateful replacement without the flag"
for phase in remove:NodeToNodeEncryptionOptions remove:EncryptionAtRestOptions off:NodeToNodeEncryptionOptions off:EncryptionAtRestOptions; do
  run_deploy "${phase}"
  if [ "${RC}" -eq 0 ]; then
    echo "FAIL: ${phase} deployed without --force-stateful-recreation (planned in place?)" >&2
    tail -40 "${DEPLOY_LOG}" >&2
    exit 1
  fi
  if ! grep -qF "requires replacement (immutable property changed: ${phase#*:}) but it is a stateful resource" "${DEPLOY_LOG}"; then
    echo "FAIL: ${phase} was not refused as a stateful replacement (pre-fix: NotUpdatable in place)" >&2
    grep -iE "NotUpdatable|failed for|replacement" "${DEPLOY_LOG}" >&2 || true
    exit 1
  fi
  [ "$(domain_name)" = "${OLD_DOMAIN}" ] || { echo "FAIL: the refused deploy (${phase}) changed the recorded domain" >&2; exit 1; }
  echo "    OK: ${phase} refused as a stateful replacement; ${OLD_DOMAIN} untouched"
done

echo "==> Step 3 (#8875, #8881): one replacement with --force-stateful-recreation removes one setting and switches the other off (SLOW, a new domain)"
run_deploy remove:NodeToNodeEncryptionOptions,off:EncryptionAtRestOptions --force-stateful-recreation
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
for property in NodeToNodeEncryptionOptions EncryptionAtRestOptions; do
  [ "$(enabled "${NEW_DOMAIN}" "${property}")" = "False" ] || { echo "FAIL: ${NEW_DOMAIN} still has ${property} on" >&2; exit 1; }
done
OLD_STATE="$(aws es describe-elasticsearch-domain --domain-name "${OLD_DOMAIN}" --region "${REGION}" \
  --query 'DomainStatus.Deleted' --output text 2>&1 || true)"
case "${OLD_STATE}" in
  True|*ResourceNotFound*|*"not found"*) ;;
  *) echo "FAIL: the replaced domain ${OLD_DOMAIN} was not deleted: ${OLD_STATE}" >&2; exit 1 ;;
esac
echo "    OK: replaced by ${NEW_DOMAIN} with both settings off; ${OLD_DOMAIN} deleted"

echo "==> Step 3b (#8881): switching encryption at rest back on previews in place (no AWS change)"
assert_diff_replaces no EncryptionAtRestOptions remove:NodeToNodeEncryptionOptions
echo "    OK: only the switch-off replaces"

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
  LEFT=$(aws es describe-elasticsearch-domain --domain-name "${name}" --region "${REGION}" \
    --query 'DomainStatus.Deleted' --output text 2>&1 || true)
  case "${LEFT}" in
    True|*ResourceNotFound*|*"not found"*) ;;
    *) echo "FAIL: Elasticsearch domain ${name} still exists after destroy (orphan): ${LEFT}" >&2; exit 1 ;;
  esac
done
echo "    OK: 0 orphans (state + every domain gone or deleting)"

echo ""
echo "==> elasticsearch-domain-removal-replace test passed: the removal and the switch-off replaced the domain, clean destroy 0 orphans"
trap - EXIT INT TERM
