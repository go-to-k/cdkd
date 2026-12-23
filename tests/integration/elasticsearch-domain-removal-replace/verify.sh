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
CONSUMER="CdkdEsRemovalReplaceConsumer"
LOGICAL_ID="Domain"
P_FLAG="/cdkd-integ/es-removal-replace/flag"
P_IMPORTED="/cdkd-integ/es-removal-replace/domain-arn"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
CONSUMER_STATE_KEY="cdkd/${CONSUMER}/${REGION}/state.json"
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
    # The consumer first: it imports the domain's export.
    for s in "${CONSUMER}" "${STACK}"; do
      node "${LOCAL_DIST}" state destroy "${s}" --region "${REGION}" --state-bucket "${STATE_BUCKET:-}" --yes >/dev/null 2>&1
    done
    for p in "${P_IMPORTED}" "${P_FLAG}"; do
      aws ssm delete-parameter --name "${p}" --region "${REGION}" >/dev/null 2>&1
    done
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
for key in "${STATE_KEY}" "${CONSUMER_STATE_KEY}"; do
  if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${key}"; then
    echo "FAIL: state exists at ${key}, or its absence could not be proven — check it first." >&2
    exit 1
  fi
done
for p in "${P_FLAG}" "${P_IMPORTED}"; do
  assert_gone "parameter ${p} exists before the run — check it first" aws ssm get-parameter --name "${p}" --region "${REGION}"
done

domain_name() { # the domain the state records
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" \
    | jq -r --arg id "${LOGICAL_ID}" '.resources[$id].physicalId // ""'
}
enabled() { # usage: enabled <domain name> <property>
  aws es describe-elasticsearch-domain --domain-name "$1" --region "${REGION}" \
    --query "DomainStatus.$2.Enabled" --output text
}
created_at() { # usage: created_at <domain name> — epoch of the domain's creation
  aws es describe-elasticsearch-domain-config --domain-name "$1" --region "${REGION}" \
    --query 'DomainConfig.ElasticsearchVersion.Status.CreationDate' --output text
}
param() { # usage: param <name> <Value|Version>
  aws ssm get-parameter --name "$1" --region "${REGION}" --query "Parameter.$2" --output text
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
CDKD_TEST_FLAG_VALUE=false run_deploy ""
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

echo "==> Step 1a (#8964): a second stack imports the domain's ARN"
node "${LOCAL_DIST}" deploy "${CONSUMER}" --exclusively --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes > "${DEPLOY_LOG}" 2>&1 \
  || { echo "FAIL: the consumer deploy failed" >&2; tail -40 "${DEPLOY_LOG}" >&2; exit 1; }
CREATED="$(created_at "${OLD_DOMAIN}")"
[ -n "${CREATED}" ] && [ "${CREATED}" != "None" ] || { echo "FAIL: no creation date for ${OLD_DOMAIN}" >&2; exit 1; }
CREATED_AGAIN="$(created_at "${OLD_DOMAIN}")"
[ "${CREATED_AGAIN}" = "${CREATED}" ] || { echo "FAIL: the creation date of ${OLD_DOMAIN} is not stable: ${CREATED}, then ${CREATED_AGAIN}" >&2; exit 1; }
IMPORTED="$(param "${P_IMPORTED}" Value)"
case "${IMPORTED}" in
  arn:*":domain/${OLD_DOMAIN}") ;;
  *) echo "FAIL: the consumer did not import the ARN of ${OLD_DOMAIN}" >&2; exit 1 ;;
esac
assert_domain_kept() { # usage: assert_domain_kept <what happened>
  local created
  [ "$(domain_name)" = "${OLD_DOMAIN}" ] || { echo "FAIL: $1 changed the recorded domain" >&2; exit 1; }
  created="$(created_at "${OLD_DOMAIN}")"
  if [ "${created}" != "${CREATED}" ]; then
    echo "FAIL: $1 re-created ${OLD_DOMAIN}: creation date ${created}, was ${CREATED}" >&2
    tail -40 "${DEPLOY_LOG}" >&2
    exit 1
  fi
  [ "$(enabled "${OLD_DOMAIN}" EncryptionAtRestOptions)" = "True" ] || { echo "FAIL: $1 left ${OLD_DOMAIN} without encryption at rest" >&2; exit 1; }
  [ "$(param "${P_IMPORTED}" Value)" = "${IMPORTED}" ] || { echo "FAIL: $1 changed the consumer's value" >&2; exit 1; }
}

echo "==> Step 1b (#8964): a flag that settles on off is refused during the deploy, before the domain is touched"
FLAG_V0="$(param "${P_FLAG}" Version)"
CDKD_TEST_FLAG_VALUE=false CDKD_TEST_FLAG_NOTE=touched CDKD_TEST_READ_FLAG=true run_deploy "" --force-stateful-recreation
[ "${RC}" -eq 1 ] || { echo "FAIL: the switch-off of an imported domain exited ${RC}, expected 1" >&2; tail -40 "${DEPLOY_LOG}" >&2; exit 1; }
if ! grep -q "  - ${CONSUMER} (${REGION}): imports export '.*', which this deploy would change" "${DEPLOY_LOG}"; then
  echo "FAIL: the refusal does not name ${CONSUMER}" >&2
  tail -40 "${DEPLOY_LOG}" >&2
  exit 1
fi
# Before the fix the plan refused it, so nothing was updated.
if ! grep -qF "The change was known only while this deploy was updating its resources" "${DEPLOY_LOG}"; then
  echo "FAIL: the refusal did not come from the deploy-time check" >&2
  tail -40 "${DEPLOY_LOG}" >&2
  exit 1
fi
assert_domain_kept "the refused switch-off"
# The refused deploy updated the parameter, and the rollback wrote it back: two versions.
[ "$(param "${P_FLAG}" Version)" = "$((FLAG_V0 + 2))" ] || { echo "FAIL: the flag parameter was not updated and rolled back" >&2; exit 1; }
[ "$(param "${P_FLAG}" Value)" = "false" ] || { echo "FAIL: the flag parameter changed" >&2; exit 1; }
echo "    OK: refused for ${CONSUMER}; ${OLD_DOMAIN} untouched"

echo "==> Step 1c (#8964): the flag goes from false to true in the deploy that starts reading it: no replacement, no refusal"
CDKD_TEST_READ_FLAG=true run_deploy ""
if [ "${RC}" -ne 0 ]; then
  echo "FAIL: the deploy exited ${RC} although the domain stays (pre-fix: refused for the imported export)" >&2
  tail -40 "${DEPLOY_LOG}" >&2
  exit 1
fi
[ "$(jq -c '.Resources.Domain.Properties.EncryptionAtRestOptions' "cdk.out/${STACK}.template.json")" = '{"Enabled":{"Fn::GetAtt":["Flag","Value"]}}' ] \
  || { echo "FAIL: the template does not read the flag from the parameter" >&2; exit 1; }
[ "$(param "${P_FLAG}" Value)" = "true" ] || { echo "FAIL: the flag parameter was not updated" >&2; exit 1; }
if ! grep -qF "Skipping ${LOGICAL_ID}: no actual changes after intrinsic function resolution" "${DEPLOY_LOG}"; then
  echo "FAIL: the domain was not left alone on the resolved value" >&2
  tail -40 "${DEPLOY_LOG}" >&2
  exit 1
fi
assert_domain_kept "the deploy that reads the flag"
echo "    OK: deployed; ${OLD_DOMAIN} and the imported ARN unchanged"

echo "==> Step 1d: destroy the consumer, so the steps below replace a domain nobody imports"
node "${LOCAL_DIST}" destroy "${CONSUMER}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force > "${DEPLOY_LOG}" 2>&1 \
  || { echo "FAIL: the consumer destroy failed" >&2; tail -40 "${DEPLOY_LOG}" >&2; exit 1; }
assert_gone "the consumer's state still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${CONSUMER_STATE_KEY}"
assert_gone "parameter ${P_IMPORTED} survived destroy" aws ssm get-parameter --name "${P_IMPORTED}" --region "${REGION}"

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

echo "==> Step 1e (#8875, #8881): the diff shows each removal and each switch-off as a replacement (no AWS change)"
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
assert_gone "parameter ${P_FLAG} survived destroy" aws ssm get-parameter --name "${P_FLAG}" --region "${REGION}"
for name in ${DOMAINS_SEEN}; do
  LEFT=$(aws es describe-elasticsearch-domain --domain-name "${name}" --region "${REGION}" \
    --query 'DomainStatus.Deleted' --output text 2>&1 || true)
  case "${LEFT}" in
    True|*ResourceNotFound*|*"not found"*) ;;
    *) echo "FAIL: Elasticsearch domain ${name} still exists after destroy (orphan): ${LEFT}" >&2; exit 1 ;;
  esac
done
echo "    OK: 0 orphans (state, parameters and every domain gone or deleting)"

echo ""
echo "==> elasticsearch-domain-removal-replace test passed: the removal and the switch-off replaced the domain, clean destroy 0 orphans"
trap - EXIT INT TERM
