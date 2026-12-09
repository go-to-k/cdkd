#!/usr/bin/env bash
# verify.sh — a template key the type does not have is REFUSED before anything
# is written, as CloudFormation refuses it at change-set creation (issue 7573).
#
# Before 7573 such a key ("unrecognized": absent from cdkd's CFn schema
# snapshot) routed the resource through Cloud Control, which rejected it only
# mid-deploy (issue 3713), and a key the SDK provider writes anyway
# (`AWS::IAM::ManagedPolicy` `Tags`) was applied. Now the deploy pre-flight
# refuses it, after confirming the type's LIVE registry schema lacks it too.
# What stays accepted: a READ-ONLY key (CloudFormation ignores one), and a key
# named in `--prefer-sdk-route` that the provider does not write (dropped with
# a warn, as before). A key the provider WRITES is refused whatever the flag.
#
# Phases (CDKD_TEST_UPDATE tokens are cumulative; see lib/ for the template):
#   1 base            -- deploy; the record is on the SDK route.
#   2 typo            -- ADD CdkdIntegUnknownKey + a DisplayName change, NO flag.
#                        THE ARM: the deploy must FAIL with the pre-flight
#                        refusal naming the key, announce no Cloud Control
#                        route, and leave the record and the live topic
#                        untouched.
#   3 prefer-sdk      -- the same template WITH --prefer-sdk-route for the key:
#                        stays on the SDK route and applies DisplayName.
#   3b mptags         -- PLUS a managed policy declaring Tags, the flag naming
#                        BOTH keys: refused naming the policy's Tags only (the
#                        provider writes Tags, so the flag cannot exempt it);
#                        no policy, no record.
#   4 unchanged-key   -- another DisplayName change, key unchanged, NO flag:
#                        refused too -- a recorded key is still one
#                        CloudFormation refuses. 4b: the same WITH the flag
#                        deploys.
#   5 read-only       -- ADD a TopicArn override (the topic's own ARN) + a
#                        DisplayName change, with the flag: stays on SDK, warns
#                        "is read-only".
#   6 fresh-create    -- ADD a second topic carrying the typo key, NO flag:
#                        refused naming both topics; the second topic must not
#                        exist, have no state record, and the first topic must
#                        be intact.
#   6b ignored-key    -- ADD a log group carrying the typo key, with the topic's
#                        flag: AWS::Logs::LogGroup is a type CloudFormation
#                        IGNORES such a key on (issue 7587), so the deploy
#                        succeeds on the SDK route (Cloud Control would refuse
#                        the key), warns the key will NOT reach AWS, and the
#                        live log group does not carry it.
#   6c cc-create      -- ADD a second log group carrying the typo key AND a
#                        ResourcePolicyDocument (SDK-unwired, so it routes
#                        through Cloud Control for that reason; issue 7594):
#                        the deploy succeeds with a cc-api record, warns the
#                        key will NOT reach AWS, and the live model lacks it.
#                        Before 7594 Cloud Control refused the key.
#   6d cc-noop        -- the same template again: no changes.
#   6e cc-update      -- the key changes to v2 beside a retention change: the
#                        Cloud Control update applies the retention only.
#   6f cc-remove      -- the key is removed beside another retention change:
#                        never patched, so the update succeeds.
#   7 destroy         -- both topics, both log groups and the state object gone.
#
# Required env vars:
#   STATE_BUCKET — cdkd state bucket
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

# A paged `aws` read blocks forever under a non-interactive runner.
export AWS_PAGER=""

STACK="CdkdUnrecognizedKeyAutorouteExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
TOPIC_NAME="${STACK}-topic"
FRESH_NAME="${STACK}-fresh"
LG_NAME="${STACK}-lg"
CC_LG_NAME="${STACK}-lg-cc"
LG_TYPE="AWS::Logs::LogGroup"
UNKNOWN_KEY="CdkdIntegUnknownKey"
TOPIC_TYPE="AWS::SNS::Topic"
POLICY_TYPE="AWS::IAM::ManagedPolicy"
POLICY_NAME="${STACK}-tagged"
PREFER_TOPIC="${TOPIC_TYPE}:${UNKNOWN_KEY}"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
REPO_ROOT="${PWD}/../../.."
# Resolved from the synth template, never hard-coded: a guessed key would make
# every state assertion read `null` and pass vacuously.
LOGICAL_ID=""
FRESH_LOGICAL_ID=""
LG_LOGICAL_ID=""
CC_LG_LOGICAL_ID=""
POLICY_LOGICAL_ID=""
# Set once the caller identity is known; cleanup skips the by-name deletes
# while they are empty.
TOPIC_ARN=""
FRESH_ARN=""
POLICY_ARN=""

cleanup() {
  echo "==> Cleanup"
  set +eu
  [ -f "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  # Best effort, by deterministic name: a rejected CREATE should leave nothing,
  # and a leaked topic is what this sweep exists to catch.
  [ -n "${TOPIC_ARN}" ] && aws sns delete-topic --topic-arn "${TOPIC_ARN}" --region "${REGION}" >/dev/null 2>&1
  [ -n "${FRESH_ARN}" ] && aws sns delete-topic --topic-arn "${FRESH_ARN}" --region "${REGION}" >/dev/null 2>&1
  [ -n "${POLICY_ARN}" ] && aws iam delete-policy --policy-arn "${POLICY_ARN}" >/dev/null 2>&1
  aws logs delete-log-group --log-group-name "${LG_NAME}" --region "${REGION}" >/dev/null 2>&1
  aws logs delete-log-group --log-group-name "${CC_LG_NAME}" --region "${REGION}" >/dev/null 2>&1
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/rollback-journal.json" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first" >&2; exit 1; }
command -v jq >/dev/null || { echo "FAIL: jq required" >&2; exit 1; }

# state_json: the whole state document. Strict: a read failure aborts.
state_json() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}"
}

# record <logical-id> <jq-expression-over-the-resource-object>
record() {
  local json
  json=$(state_json) || { echo "FAIL: state.json unreadable at ${STATE_KEY}" >&2; exit 1; }
  printf '%s' "${json}" | jq -e --arg k "$1" '.resources | has($k)' >/dev/null || {
    echo "FAIL: no state resource ${1}" >&2; exit 1; }
  printf '%s' "${json}" | jq -r --arg k "$1" ".resources[\$k] | $2"
}

# The live DisplayName, read from AWS rather than from cdkd's state record.
live_display_name() {
  aws sns get-topic-attributes --topic-arn "${TOPIC_ARN}" --region "${REGION}" \
    --query 'Attributes.DisplayName' --output text
}

# Colour codes can sit inside a logger line, so every grep reads plain text.
strip_ansi() { sed $'s/\033\[[0-9;]*m//g'; }

# deploy_ok <label> <deploy command...> -- runs the command, prints cdkd's
# output (ANSI-stripped) on stdout for the caller to inspect, and fails the run
# on a non-zero exit. The command is spelled out at each call site, so every
# CDKD_TEST_UPDATE mode list is a literal the mode-gating lint can read.
deploy_ok() {
  local label="$1" out
  shift
  if ! out=$("$@" 2>&1); then
    printf '%s\n' "${out}" >&2
    echo "FAIL (${label}): the deploy exited non-zero" >&2
    exit 1
  fi
  printf '%s\n' "${out}" >&2
  printf '%s' "${out}" | strip_ansi
}

# deploy_fails <label> <deploy command...> -- the inverse: a zero exit fails
# the run.
deploy_fails() {
  local label="$1" out
  shift
  if out=$("$@" 2>&1); then
    printf '%s\n' "${out}" >&2
    echo "FAIL (${label}): the deploy SUCCEEDED; the pre-flight was expected to refuse the undeclared key" >&2
    exit 1
  fi
  printf '%s\n' "${out}" >&2
  printf '%s' "${out}" | strip_ansi
}

# assert_refused <label> <plain-output> <logical-id> <type> <key>
#
# SENTINEL: the parsed marker is the per-resource line naming the logical id,
# the type and the key; the independent marker is the refusal's header. A
# header without the line means another resource (or key) was refused; the
# line without the header is a wording drift. Both hard-fail with the output
# already printed above. No "routing via Cloud Control API" line may appear:
# the refusal must come BEFORE the routing report.
assert_refused() {
  local label="$1" plain="$2" lid="$3" type="$4" key="$5"
  grep -qF "The following resources declare a property their type does not have" <<<"${plain}" || {
    echo "FAIL (${label}): no pre-flight undeclared-property refusal in the output; the deploy failed for another reason" >&2; exit 1; }
  grep -qE -e "- ${lid} \(${type}\): propert(y|ies) (.*, )?${key}(,|$)" <<<"${plain}" || {
    echo "FAIL (${label}): the refusal does not name ${lid} (${type}) ${key}" >&2; exit 1; }
  grep -qF "CloudFormation refuses the same template" <<<"${plain}" || {
    echo "FAIL (${label}): the refusal does not say CloudFormation refuses the same template (wording drift?)" >&2; exit 1; }
  if grep -qF "routing via Cloud Control API" <<<"${plain}"; then
    echo "FAIL (${label}): a Cloud Control routing line was printed; the refusal must precede routing" >&2; exit 1
  fi
  echo "    OK (${label}): refused before routing, naming ${lid} ${key}"
}

# assert_not_routed <label> <plain-output> -- the topic stayed on the SDK route.
# No phase routes any more (7573 refuses what used to route), so this absence
# has no positive sibling: the record's `provisionedBy` read beside each call
# is what proves the route.
assert_not_routed() {
  if grep -qF "${LOGICAL_ID} (${TOPIC_TYPE}): routing via Cloud Control API" <<<"$2"; then
    echo "FAIL ($1): cdkd announced a Cloud Control route for ${LOGICAL_ID}; this phase must stay on the SDK route" >&2
    exit 1
  fi
}

# assert_warn <label> <plain-output> <phrase> -- the SDK-route drop warn for
# the topic carries <phrase>.
#
# SENTINEL: the parsed marker is <phrase>; the independent marker is the warn's
# "will NOT reach AWS" clause on a line naming the topic. The drop warn present
# without the phrase is a wording drift (or the wrong bucket named), not an
# absent condition, and fails as such.
assert_warn() {
  local label="$1" plain="$2" phrase="$3" warn
  warn=$(grep -F "${LOGICAL_ID} (${TOPIC_TYPE}):" <<<"${plain}" | grep -F 'will NOT reach AWS' || true)
  [ -n "${warn}" ] || {
    echo "FAIL (${label}): no SDK-route drop warn for ${LOGICAL_ID}; the unrecognized key was not reported at all" >&2; exit 1; }
  grep -qF "${phrase}" <<<"${warn}" || {
    echo "FAIL (${label}): the drop warn for ${LOGICAL_ID} does not carry '${phrase}' (wording drift, or the wrong reason named): ${warn}" >&2; exit 1; }
  echo "    OK (${label}): warn carries '${phrase}'"
}

# Step 0: the premises the fixture rests on, read from the generated coverage
# table before any AWS call. If one dies, every arm below tests something else.
echo "==> Step 0: premise guard"
if ! (cd "${REPO_ROOT}" && KEY="${UNKNOWN_KEY}" TYPE="${TOPIC_TYPE}" node --input-type=module -e "
const mod = await import('./src/provisioning/property-coverage.generated.ts');
const table = Object.values(mod).find((v) => v instanceof Map);
const cov = table && table.get(process.env.TYPE);
const fail = (m) => { console.error(m); process.exit(1); };
if (!cov) fail('no coverage entry for ' + process.env.TYPE);
if (cov.handled.has(process.env.KEY) || cov.sdkUnwired.has(process.env.KEY)) fail(process.env.KEY + ' is in the schema snapshot');
if (!cov.readOnly.has('TopicArn')) fail('TopicArn is not read-only');
const und = await import('./src/provisioning/undeclared-properties-measured.ts');
const gen = await import('./src/provisioning/top-level-required.generated.ts');
if (!und.CFN_ENFORCED_UNDECLARED_TYPES.has(process.env.TYPE)) fail(process.env.TYPE + ' is not an enforced type');
if ((gen.TOP_LEVEL_PROPERTIES.get(process.env.TYPE) ?? []).includes(process.env.KEY)) fail(process.env.KEY + ' is declared');
const mp = 'AWS::IAM::ManagedPolicy';
if (!und.CFN_ENFORCED_UNDECLARED_TYPES.has(mp)) fail(mp + ' is not an enforced type');
if ((gen.TOP_LEVEL_PROPERTIES.get(mp) ?? []).includes('Tags')) fail(mp + ' declares Tags');
if (!table.get(mp)?.handled.has('Tags')) fail(mp + ' provider no longer writes Tags');
const lg = 'AWS::Logs::LogGroup';
const lgCov = table.get(lg);
if (!und.CFN_IGNORED_UNDECLARED_TYPES.has(lg)) fail(lg + ' is not a CloudFormation-ignoring type');
if (!lgCov || lgCov.ccRouteUnavailable) fail(lg + ' has no routable coverage entry');
if (lgCov.handled.has(process.env.KEY) || lgCov.sdkUnwired.has(process.env.KEY)) fail(process.env.KEY + ' is in the ' + lg + ' snapshot');
if (!lgCov.sdkUnwired.has('ResourcePolicyDocument')) fail(lg + ' ResourcePolicyDocument is no longer SDK-unwired; phase 6c would not route through Cloud Control');
"); then
  echo "FAIL: a premise of this fixture no longer holds (see above) -- do NOT debug the deploy" >&2
  exit 1
fi
echo "    OK: ${UNKNOWN_KEY} is undeclared on an enforced type, TopicArn is read-only, ManagedPolicy Tags is written but undeclared"

[ -x node_modules/.bin/cdk ] || npm install

CALLER_ARN=$(aws sts get-caller-identity --query Arn --output text)
ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
PARTITION=$(printf '%s' "${CALLER_ARN}" | cut -d: -f2)
[ -n "${ACCOUNT_ID}" ] && [ -n "${PARTITION}" ] || { echo "FAIL: could not resolve the caller account / partition" >&2; exit 1; }
TOPIC_ARN="arn:${PARTITION}:sns:${REGION}:${ACCOUNT_ID}:${TOPIC_NAME}"
FRESH_ARN="arn:${PARTITION}:sns:${REGION}:${ACCOUNT_ID}:${FRESH_NAME}"
POLICY_ARN="arn:${PARTITION}:iam::${ACCOUNT_ID}:policy/${POLICY_NAME}"

echo "==> Pre-run cleanup"; cleanup

# synth_modes <modes> -- synthesizes into cdk.out/ and fails loudly.
TEMPLATE="cdk.out/${STACK}.template.json"
synth_modes() {
  local out
  if ! out=$(env CDKD_TEST_UPDATE="$1" node "${LOCAL_DIST}" synth --region "${REGION}" 2>&1); then
    printf '%s\n' "${out}" >&2
    echo "FAIL: synth failed for modes '$1'" >&2
    exit 1
  fi
  [ -f "${TEMPLATE}" ] || { echo "FAIL: no synth template at ${TEMPLATE}" >&2; exit 1; }
}
# tprop <logical-id> <property> -- a property's JSON, `null` when absent.
tprop() { jq -c --arg k "$1" --arg p "$2" '.Resources[$k].Properties[$p]' "${TEMPLATE}"; }

echo "==> Template premises per mode"
synth_modes ""
LOGICAL_ID=$(jq -r --arg n "${TOPIC_NAME}" '.Resources | to_entries[] | select(.value.Type == "AWS::SNS::Topic" and .value.Properties.TopicName == $n) | .key' "${TEMPLATE}")
[ -n "${LOGICAL_ID}" ] || { echo "FAIL: no ${TOPIC_TYPE} named ${TOPIC_NAME} in ${TEMPLATE}" >&2; exit 1; }
[ "$(tprop "${LOGICAL_ID}" "${UNKNOWN_KEY}")" = "null" ] || { echo "FAIL: the BASE template already carries ${UNKNOWN_KEY}" >&2; exit 1; }
synth_modes "typo"
[ "$(tprop "${LOGICAL_ID}" "${UNKNOWN_KEY}")" = '"v1"' ] || { echo "FAIL: the typo template does not carry ${UNKNOWN_KEY}=v1; addPropertyOverride did not land" >&2; exit 1; }
synth_modes "typo,mptags"
POLICY_LOGICAL_ID=$(jq -r --arg n "${POLICY_NAME}" '.Resources | to_entries[] | select(.value.Type == "AWS::IAM::ManagedPolicy" and .value.Properties.ManagedPolicyName == $n) | .key' "${TEMPLATE}")
[ -n "${POLICY_LOGICAL_ID}" ] || { echo "FAIL: the mptags template has no ${POLICY_TYPE} named ${POLICY_NAME}" >&2; exit 1; }
[ "$(tprop "${POLICY_LOGICAL_ID}" Tags)" != "null" ] || { echo "FAIL: the mptags policy does not carry Tags; addPropertyOverride did not land" >&2; exit 1; }
synth_modes "typo,display3,readonly"
[ "$(tprop "${LOGICAL_ID}" TopicArn)" != "null" ] || { echo "FAIL: the readonly template does not carry TopicArn" >&2; exit 1; }
[ "$(tprop "${LOGICAL_ID}" "${UNKNOWN_KEY}")" = '"v1"' ] || { echo "FAIL: the readonly template changed ${UNKNOWN_KEY}; phase 5 would route on it" >&2; exit 1; }
synth_modes "typo,display3,readonly,fresh"
FRESH_LOGICAL_ID=$(jq -r --arg n "${FRESH_NAME}" '.Resources | to_entries[] | select(.value.Type == "AWS::SNS::Topic" and .value.Properties.TopicName == $n) | .key' "${TEMPLATE}")
[ -n "${FRESH_LOGICAL_ID}" ] || { echo "FAIL: the fresh template has no ${TOPIC_TYPE} named ${FRESH_NAME}" >&2; exit 1; }
[ "$(tprop "${FRESH_LOGICAL_ID}" "${UNKNOWN_KEY}")" = '"v1"' ] || { echo "FAIL: the fresh topic does not carry ${UNKNOWN_KEY}" >&2; exit 1; }
synth_modes "typo,display3,readonly,loggroup"
LG_LOGICAL_ID=$(jq -r --arg n "${LG_NAME}" '.Resources | to_entries[] | select(.value.Type == "AWS::Logs::LogGroup" and .value.Properties.LogGroupName == $n) | .key' "${TEMPLATE}")
[ -n "${LG_LOGICAL_ID}" ] || { echo "FAIL: the loggroup template has no ${LG_TYPE} named ${LG_NAME}" >&2; exit 1; }
[ "$(tprop "${LG_LOGICAL_ID}" "${UNKNOWN_KEY}")" = '"v1"' ] || { echo "FAIL: the log group does not carry ${UNKNOWN_KEY}" >&2; exit 1; }
# Issue 7958: three more CloudFormation-ignoring types, each carrying the key.
IGNORED_TYPES="AWS::WAFv2::WebACL AWS::Route53::HostedZone AWS::EC2::SecurityGroupIngress"
IGNORED_IDS=""
for t in ${IGNORED_TYPES}; do
  id=$(jq -r --arg t "${t}" '[.Resources | to_entries[] | select(.value.Type == $t) | .key] | if length == 1 then .[0] else "" end' "${TEMPLATE}")
  [ -n "${id}" ] || { echo "FAIL: the loggroup template has no single ${t}" >&2; exit 1; }
  [ "$(tprop "${id}" "${UNKNOWN_KEY}")" = '"v1"' ] || { echo "FAIL: ${id} (${t}) does not carry ${UNKNOWN_KEY}" >&2; exit 1; }
  IGNORED_IDS="${IGNORED_IDS} ${id}=${t}"
done
synth_modes "typo,display3,readonly,loggroup,cclg"
CC_LG_LOGICAL_ID=$(jq -r --arg n "${CC_LG_NAME}" '.Resources | to_entries[] | select(.value.Type == "AWS::Logs::LogGroup" and .value.Properties.LogGroupName == $n) | .key' "${TEMPLATE}")
[ -n "${CC_LG_LOGICAL_ID}" ] || { echo "FAIL: the cclg template has no ${LG_TYPE} named ${CC_LG_NAME}" >&2; exit 1; }
[ "$(tprop "${CC_LG_LOGICAL_ID}" "${UNKNOWN_KEY}")" = '"v1"' ] || { echo "FAIL: the cclg log group does not carry ${UNKNOWN_KEY}=v1" >&2; exit 1; }
[ "$(tprop "${CC_LG_LOGICAL_ID}" ResourcePolicyDocument)" != "null" ] || { echo "FAIL: the cclg log group does not carry ResourcePolicyDocument" >&2; exit 1; }
synth_modes "typo,display3,readonly,loggroup,cclg,cclg2"
[ "$(tprop "${CC_LG_LOGICAL_ID}" "${UNKNOWN_KEY}")" = '"v2"' ] || { echo "FAIL: the cclg2 log group does not carry ${UNKNOWN_KEY}=v2" >&2; exit 1; }
[ "$(tprop "${CC_LG_LOGICAL_ID}" RetentionInDays)" = "3" ] || { echo "FAIL: the cclg2 log group retention is not 3" >&2; exit 1; }
synth_modes "typo,display3,readonly,loggroup,cclg,cclg2,cclg3"
[ "$(tprop "${CC_LG_LOGICAL_ID}" "${UNKNOWN_KEY}")" = "null" ] || { echo "FAIL: the cclg3 log group still carries ${UNKNOWN_KEY}" >&2; exit 1; }
[ "$(tprop "${CC_LG_LOGICAL_ID}" RetentionInDays)" = "5" ] || { echo "FAIL: the cclg3 log group retention is not 5" >&2; exit 1; }
[ "$(tprop "${CC_LG_LOGICAL_ID}" ResourcePolicyDocument)" != "null" ] || { echo "FAIL: the cclg3 log group dropped ResourcePolicyDocument" >&2; exit 1; }
echo "    OK: resources ${LOGICAL_ID} / ${FRESH_LOGICAL_ID} / ${POLICY_LOGICAL_ID} / ${LG_LOGICAL_ID} / ${CC_LG_LOGICAL_ID}; each mode differs as the phases need"

echo "==> Phase 1: base deploy (SDK route)"
deploy_ok "phase 1" env -u CDKD_TEST_UPDATE \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >/dev/null
LAYER1=$(record "${LOGICAL_ID}" '.provisionedBy')
[ "${LAYER1}" = "sdk" ] || { echo "FAIL: the base deploy recorded provisionedBy=${LAYER1}, expected sdk" >&2; exit 1; }
PHYS1=$(record "${LOGICAL_ID}" '.physicalId')
[ "${PHYS1}" = "${TOPIC_ARN}" ] || { echo "FAIL: physicalId ${PHYS1}, expected the TopicArn ${TOPIC_ARN}" >&2; exit 1; }
DN1=$(live_display_name)
[ "${DN1}" = "cdkd-integ-v1" ] || { echo "FAIL: live DisplayName ${DN1}, expected cdkd-integ-v1" >&2; exit 1; }
echo "    OK: on the SDK route, ${PHYS1}"

echo "==> Phase 2: THE ARM -- an undeclared key on an existing SDK resource, NO flag"
PLAIN2=$(deploy_fails "phase 2" env CDKD_TEST_UPDATE=typo \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes)
assert_refused "phase 2" "${PLAIN2}" "${LOGICAL_ID}" "${TOPIC_TYPE}" "${UNKNOWN_KEY}"
LAYER2=$(record "${LOGICAL_ID}" '.provisionedBy')
[ "${LAYER2}" = "sdk" ] || { echo "FAIL: the refused deploy moved the record to provisionedBy=${LAYER2}; it must leave it untouched" >&2; exit 1; }
PHYS2=$(record "${LOGICAL_ID}" '.physicalId')
[ "${PHYS2}" = "${PHYS1}" ] || { echo "FAIL: physicalId changed across the refused deploy (${PHYS1} -> ${PHYS2})" >&2; exit 1; }
RECKEY2=$(record "${LOGICAL_ID}" ".properties.${UNKNOWN_KEY} // \"ABSENT\"")
[ "${RECKEY2}" = "ABSENT" ] || { echo "FAIL: the refused deploy recorded ${UNKNOWN_KEY}=${RECKEY2}" >&2; exit 1; }
DN2=$(live_display_name)
[ "${DN2}" = "cdkd-integ-v1" ] || { echo "FAIL: live DisplayName ${DN2} after the refused deploy, expected it unchanged (cdkd-integ-v1)" >&2; exit 1; }
echo "    OK: record still sdk, id unchanged, nothing applied"

echo "==> Phase 3: --prefer-sdk-route keeps the key on the SDK route"
PLAIN3=$(deploy_ok "phase 3" env CDKD_TEST_UPDATE=typo \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes \
  --prefer-sdk-route "AWS::SNS::Topic:CdkdIntegUnknownKey")
assert_not_routed "phase 3" "${PLAIN3}"
LAYER3=$(record "${LOGICAL_ID}" '.provisionedBy')
[ "${LAYER3}" = "sdk" ] || { echo "FAIL: --prefer-sdk-route did not keep the record on sdk (provisionedBy=${LAYER3})" >&2; exit 1; }
DN3=$(live_display_name)
[ "${DN3}" = "cdkd-integ-v2" ] || { echo "FAIL: live DisplayName ${DN3}, expected cdkd-integ-v2; the SDK-route update did not land" >&2; exit 1; }
RECKEY3=$(record "${LOGICAL_ID}" ".properties.${UNKNOWN_KEY} // \"ABSENT\"")
[ "${RECKEY3}" = "v1" ] || { echo "FAIL: the record does not carry ${UNKNOWN_KEY}=v1 (got ${RECKEY3}); phase 4's recorded-key premise is missing" >&2; exit 1; }
echo "    OK: stayed on sdk, DisplayName applied, record carries the key"

echo "==> Phase 3b: a key the provider WRITES (ManagedPolicy Tags) is refused even when flagged"
PLAIN3B=$(deploy_fails "phase 3b" env CDKD_TEST_UPDATE=typo,mptags \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes \
  --prefer-sdk-route "AWS::SNS::Topic:CdkdIntegUnknownKey,AWS::IAM::ManagedPolicy:Tags")
assert_refused "phase 3b" "${PLAIN3B}" "${POLICY_LOGICAL_ID}" "${POLICY_TYPE}" "Tags"
if grep -qE -e "- ${LOGICAL_ID} \(" <<<"${PLAIN3B}"; then
  echo "FAIL (phase 3b): the refusal names ${LOGICAL_ID}, whose key --prefer-sdk-route exempts" >&2; exit 1
fi
assert_gone "the refused deploy created policy ${POLICY_NAME}" \
  aws iam get-policy --policy-arn "${POLICY_ARN}"
HAS_POLICY=$(state_json | jq -r --arg k "${POLICY_LOGICAL_ID}" '.resources | has($k)')
[ "${HAS_POLICY}" = "false" ] || { echo "FAIL: the state holds a record for ${POLICY_LOGICAL_ID} after the refusal" >&2; exit 1; }
echo "    OK: Tags refused despite the flag, the topic's flagged key not named, no policy"

echo "==> Phase 4: a recorded undeclared key, an unrelated change, NO flag -- still refused"
PLAIN4=$(deploy_fails "phase 4" env CDKD_TEST_UPDATE=typo,display3 \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes)
assert_refused "phase 4" "${PLAIN4}" "${LOGICAL_ID}" "${TOPIC_TYPE}" "${UNKNOWN_KEY}"
DN4=$(live_display_name)
[ "${DN4}" = "cdkd-integ-v2" ] || { echo "FAIL: live DisplayName ${DN4} after the refused deploy, expected cdkd-integ-v2" >&2; exit 1; }
echo "    OK: refused, nothing applied"

echo "==> Phase 4b: the same WITH the flag deploys on the SDK route"
PLAIN4B=$(deploy_ok "phase 4b" env CDKD_TEST_UPDATE=typo,display3 \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes \
  --prefer-sdk-route "${PREFER_TOPIC}")
assert_not_routed "phase 4b" "${PLAIN4B}"
LAYER4=$(record "${LOGICAL_ID}" '.provisionedBy')
[ "${LAYER4}" = "sdk" ] || { echo "FAIL: phase 4b moved the record to provisionedBy=${LAYER4}" >&2; exit 1; }
PHYS4=$(record "${LOGICAL_ID}" '.physicalId')
[ "${PHYS4}" = "${PHYS1}" ] || { echo "FAIL: physicalId changed (${PHYS1} -> ${PHYS4})" >&2; exit 1; }
DN4B=$(live_display_name)
[ "${DN4B}" = "cdkd-integ-v3" ] || { echo "FAIL: live DisplayName ${DN4B}, expected cdkd-integ-v3" >&2; exit 1; }
echo "    OK: stayed on sdk, DisplayName applied"

echo "==> Phase 5: a read-only key is accepted and stays on the SDK route"
PLAIN5=$(deploy_ok "phase 5" env CDKD_TEST_UPDATE=typo,display3,readonly \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes \
  --prefer-sdk-route "${PREFER_TOPIC}")
assert_not_routed "phase 5" "${PLAIN5}"
assert_warn "phase 5" "${PLAIN5}" "TopicArn is read-only"
LAYER5=$(record "${LOGICAL_ID}" '.provisionedBy')
[ "${LAYER5}" = "sdk" ] || { echo "FAIL: a read-only key moved the record to provisionedBy=${LAYER5}" >&2; exit 1; }
PHYS5=$(record "${LOGICAL_ID}" '.physicalId')
[ "${PHYS5}" = "${PHYS1}" ] || { echo "FAIL: physicalId changed (${PHYS1} -> ${PHYS5})" >&2; exit 1; }
DN5=$(live_display_name)
[ "${DN5}" = "cdkd-integ-v4" ] || { echo "FAIL: live DisplayName ${DN5}, expected cdkd-integ-v4" >&2; exit 1; }
echo "    OK: stayed on sdk, same topic, DisplayName applied"

echo "==> Phase 6: a fresh CREATE carrying the typo key, NO flag"
PLAIN6=$(deploy_fails "phase 6" env CDKD_TEST_UPDATE=typo,display3,readonly,fresh \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes)
assert_refused "phase 6" "${PLAIN6}" "${FRESH_LOGICAL_ID}" "${TOPIC_TYPE}" "${UNKNOWN_KEY}"
assert_refused "phase 6" "${PLAIN6}" "${LOGICAL_ID}" "${TOPIC_TYPE}" "${UNKNOWN_KEY}"
assert_gone "the refused CREATE left topic ${FRESH_NAME} behind" \
  aws sns get-topic-attributes --topic-arn "${FRESH_ARN}" --region "${REGION}"
HAS_FRESH=$(state_json | jq -r --arg k "${FRESH_LOGICAL_ID}" '.resources | has($k)')
[ "${HAS_FRESH}" = "false" ] || { echo "FAIL: the state holds a record for ${FRESH_LOGICAL_ID} after the refusal" >&2; exit 1; }
LAYER6=$(record "${LOGICAL_ID}" '.provisionedBy')
[ "${LAYER6}" = "sdk" ] || { echo "FAIL: the failed deploy moved ${LOGICAL_ID} to provisionedBy=${LAYER6}" >&2; exit 1; }
DN6=$(live_display_name)
[ "${DN6}" = "cdkd-integ-v4" ] || { echo "FAIL: the first topic changed (DisplayName ${DN6}, expected cdkd-integ-v4)" >&2; exit 1; }
echo "    OK: nothing created, no record, first topic intact"

echo "==> Phase 6b: a key CloudFormation IGNORES (LogGroup) deploys on the SDK route (issue 7587)"
PLAIN6B=$(deploy_ok "phase 6b" env CDKD_TEST_UPDATE=typo,display3,readonly,loggroup \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes \
  --prefer-sdk-route "${PREFER_TOPIC}")
if grep -qF "${LG_LOGICAL_ID} (${LG_TYPE}): routing via Cloud Control API" <<<"${PLAIN6B}"; then
  echo "FAIL (phase 6b): cdkd announced a Cloud Control route for ${LG_LOGICAL_ID}" >&2; exit 1
fi
LGWARN=$(grep -F "${LG_LOGICAL_ID} (${LG_TYPE}):" <<<"${PLAIN6B}" | grep -F 'will NOT reach AWS' || true)
[ -n "${LGWARN}" ] || { echo "FAIL (phase 6b): no 'will NOT reach AWS' warn for ${LG_LOGICAL_ID}" >&2; exit 1; }
grep -qF "nor this type's live CloudFormation registry schema" <<<"${LGWARN}" || {
  echo "FAIL (phase 6b): the warn for ${LG_LOGICAL_ID} does not name the live registry schema check (wording drift, or the wrong bucket): ${LGWARN}" >&2; exit 1; }
LGLAYER=$(record "${LG_LOGICAL_ID}" '.provisionedBy')
[ "${LGLAYER}" = "sdk" ] || { echo "FAIL (phase 6b): the log group recorded provisionedBy=${LGLAYER}, expected sdk" >&2; exit 1; }
LGRET=$(aws logs describe-log-groups --log-group-name-prefix "${LG_NAME}" --region "${REGION}" \
  --query "logGroups[?logGroupName=='${LG_NAME}'].retentionInDays | [0]" --output text)
[ "${LGRET}" = "1" ] || { echo "FAIL (phase 6b): live log group ${LG_NAME} missing or retention ${LGRET}, expected 1" >&2; exit 1; }
LGMODEL=$(aws cloudcontrol get-resource --type-name "${LG_TYPE}" --identifier "${LG_NAME}" --region "${REGION}" \
  --query 'ResourceDescription.Properties' --output text)
[ -n "${LGMODEL}" ] || { echo "FAIL (phase 6b): could not read the live log group model" >&2; exit 1; }
if grep -qF "${UNKNOWN_KEY}" <<<"${LGMODEL}"; then
  echo "FAIL (phase 6b): the live log group carries ${UNKNOWN_KEY}: ${LGMODEL}" >&2; exit 1
fi
for pair in ${IGNORED_IDS}; do
  id="${pair%%=*}"; t="${pair#*=}"
  if grep -qF "${id} (${t}): routing via Cloud Control API" <<<"${PLAIN6B}"; then
    echo "FAIL (phase 6b): cdkd announced a Cloud Control route for ${id} (${t})" >&2; exit 1
  fi
  W=$(grep -F "${id} (${t}):" <<<"${PLAIN6B}" | grep -F 'will NOT reach AWS' || true)
  [ -n "${W}" ] || { echo "FAIL (phase 6b): no 'will NOT reach AWS' warn for ${id} (${t})" >&2; exit 1; }
  grep -qF "nor this type's live CloudFormation registry schema" <<<"${W}" || {
    echo "FAIL (phase 6b): the warn for ${id} does not name the live registry schema check: ${W}" >&2; exit 1; }
  L=$(record "${id}" '.provisionedBy')
  [ "${L}" = "sdk" ] || { echo "FAIL (phase 6b): ${id} (${t}) recorded provisionedBy=${L}, expected sdk" >&2; exit 1; }
done
echo "    OK: deployed on sdk, warned, key absent live (log group); WebACL / HostedZone / SecurityGroupIngress on sdk and warned (7958)"

# cc_lg_model -- the second log group's live Cloud Control model (JSON text).
cc_lg_model() {
  aws cloudcontrol get-resource --type-name "${LG_TYPE}" --identifier "${CC_LG_NAME}" --region "${REGION}" \
    --query 'ResourceDescription.Properties' --output text
}

# assert_cc_lg <label> <expected-retention> -- the Cloud Control log group is on
# a cc-api record, AWS holds the expected retention and its resource policy, and
# the live model lacks the typo key.
assert_cc_lg() {
  local label="$1" want="$2" layer model
  layer=$(record "${CC_LG_LOGICAL_ID}" '.provisionedBy')
  [ "${layer}" = "cc-api" ] || { echo "FAIL (${label}): ${CC_LG_LOGICAL_ID} recorded provisionedBy=${layer}, expected cc-api (ResourcePolicyDocument no longer routes it?)" >&2; exit 1; }
  model=$(cc_lg_model)
  [ -n "${model}" ] || { echo "FAIL (${label}): could not read the live model of ${CC_LG_NAME}" >&2; exit 1; }
  [ "$(jq -r '.RetentionInDays' <<<"${model}")" = "${want}" ] || {
    echo "FAIL (${label}): live retention of ${CC_LG_NAME} is not ${want}: ${model}" >&2; exit 1; }
  [ "$(jq -r '.ResourcePolicyDocument // "ABSENT"' <<<"${model}")" != "ABSENT" ] || {
    echo "FAIL (${label}): the live model of ${CC_LG_NAME} has no ResourcePolicyDocument: ${model}" >&2; exit 1; }
  if grep -qF "${UNKNOWN_KEY}" <<<"${model}"; then
    echo "FAIL (${label}): the live model of ${CC_LG_NAME} carries ${UNKNOWN_KEY}: ${model}" >&2; exit 1
  fi
}

# assert_cc_warn <label> <plain-output> -- the Cloud Control drop warn names the
# second log group. SENTINEL: the parsed marker is the "will NOT reach AWS"
# line naming it; the independent marker is the Cloud Control clause.
assert_cc_warn() {
  local warn
  warn=$(grep -F "${CC_LG_LOGICAL_ID} (${LG_TYPE}):" <<<"$2" | grep -F 'will NOT reach AWS' || true)
  [ -n "${warn}" ] || { echo "FAIL ($1): no 'will NOT reach AWS' warn for ${CC_LG_LOGICAL_ID}" >&2; exit 1; }
  grep -qF "out of what it sends Cloud Control" <<<"${warn}" || {
    echo "FAIL ($1): the warn for ${CC_LG_LOGICAL_ID} does not say the key is left out of the Cloud Control call (wording drift?): ${warn}" >&2; exit 1; }
}

echo "==> Phase 6c: THE 7594 ARM -- a CloudFormation-ignored key on a log group Cloud Control creates"
PLAIN6C=$(deploy_ok "phase 6c" env CDKD_TEST_UPDATE=typo,display3,readonly,loggroup,cclg \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes \
  --prefer-sdk-route "${PREFER_TOPIC}")
assert_cc_warn "phase 6c" "${PLAIN6C}"
assert_cc_lg "phase 6c" "1"
CCKEY=$(record "${CC_LG_LOGICAL_ID}" ".properties.${UNKNOWN_KEY} // \"ABSENT\"")
[ "${CCKEY}" = "v1" ] || { echo "FAIL (phase 6c): the record does not keep the template's ${UNKNOWN_KEY}=v1 (got ${CCKEY}); the next deploy would diff it" >&2; exit 1; }
echo "    OK: created through Cloud Control, warned, key absent live, record keeps it"

echo "==> Phase 6d: the same template again -- no changes"
PLAIN6D=$(deploy_ok "phase 6d" env CDKD_TEST_UPDATE=typo,display3,readonly,loggroup,cclg \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes \
  --prefer-sdk-route "${PREFER_TOPIC}")
# Sentinel: the deploy summary line must be present, so a reworded no-change
# message fails loudly instead of reading as "changes were planned".
grep -qF "Stack: ${STACK}" <<<"${PLAIN6D}" || {
  echo "FAIL (phase 6d): no deploy summary for ${STACK}; the output format changed" >&2; exit 1; }
grep -qF "No changes detected. Stack is up to date." <<<"${PLAIN6D}" || {
  echo "FAIL (phase 6d): the unchanged redeploy planned changes; the record and the template disagree" >&2; exit 1; }
echo "    OK: no changes"

echo "==> Phase 6e: the key changes beside a retention change -- a Cloud Control UPDATE"
PLAIN6E=$(deploy_ok "phase 6e" env CDKD_TEST_UPDATE=typo,display3,readonly,loggroup,cclg,cclg2 \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes \
  --prefer-sdk-route "${PREFER_TOPIC}")
assert_cc_warn "phase 6e" "${PLAIN6E}"
assert_cc_lg "phase 6e" "3"
CCKEY=$(record "${CC_LG_LOGICAL_ID}" ".properties.${UNKNOWN_KEY} // \"ABSENT\"")
[ "${CCKEY}" = "v2" ] || { echo "FAIL (phase 6e): the record does not carry ${UNKNOWN_KEY}=v2 (got ${CCKEY})" >&2; exit 1; }
echo "    OK: retention applied, key never sent"

echo "==> Phase 6f: the key is removed beside a retention change"
deploy_ok "phase 6f" env CDKD_TEST_UPDATE=typo,display3,readonly,loggroup,cclg,cclg2,cclg3 \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes \
  --prefer-sdk-route "${PREFER_TOPIC}" >/dev/null
assert_cc_lg "phase 6f" "5"
CCKEY=$(record "${CC_LG_LOGICAL_ID}" ".properties.${UNKNOWN_KEY} // \"ABSENT\"")
[ "${CCKEY}" = "ABSENT" ] || { echo "FAIL (phase 6f): the record still carries ${UNKNOWN_KEY}=${CCKEY}" >&2; exit 1; }
echo "    OK: retention applied, removal never patched"

echo "==> Phase 7: destroy + gone-probes"
env CDKD_TEST_UPDATE=typo,display3,readonly,loggroup,cclg,cclg2,cclg3 \
  node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_gone "topic ${TOPIC_NAME} still exists after destroy" \
  aws sns get-topic-attributes --topic-arn "${TOPIC_ARN}" --region "${REGION}"
assert_gone "topic ${FRESH_NAME} exists after destroy" \
  aws sns get-topic-attributes --topic-arn "${FRESH_ARN}" --region "${REGION}"
assert_gone "policy ${POLICY_NAME} exists after destroy" \
  aws iam get-policy --policy-arn "${POLICY_ARN}"
LGLEFT=$(aws logs describe-log-groups --log-group-name-prefix "${LG_NAME}" --region "${REGION}" \
  --query "length(logGroups[?logGroupName=='${LG_NAME}'])" --output text)
[ "${LGLEFT}" = "0" ] || { echo "FAIL: log group ${LG_NAME} still exists after destroy" >&2; exit 1; }
CCLEFT=$(aws logs describe-log-groups --log-group-name-prefix "${CC_LG_NAME}" --region "${REGION}" \
  --query "length(logGroups[?logGroupName=='${CC_LG_NAME}'])" --output text)
[ "${CCLEFT}" = "0" ] || { echo "FAIL: log group ${CC_LG_NAME} still exists after destroy" >&2; exit 1; }
ZONE_NAME="$(printf '%s' "${STACK}" | tr '[:upper:]' '[:lower:]').cdkd-integ-probe.com."
ZLEFT=$(aws route53 list-hosted-zones-by-name --dns-name "${ZONE_NAME}" \
  --query "length(HostedZones[?Name=='${ZONE_NAME}'])" --output text)
[ "${ZLEFT}" = "0" ] || { echo "FAIL: hosted zone ${ZONE_NAME} still exists after destroy" >&2; exit 1; }
ALEFT=$(aws wafv2 list-web-acls --scope REGIONAL --region "${REGION}" \
  --query "length(WebACLs[?Name=='${STACK}-acl'])" --output text)
[ "${ALEFT}" = "0" ] || { echo "FAIL: web ACL ${STACK}-acl still exists after destroy" >&2; exit 1; }
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: destroyed clean"

trap - EXIT INT TERM
echo "[verify] PASS — unrecognized-key-autoroute (undeclared keys refused pre-flight; read-only, flagged unwritten and CloudFormation-ignored keys stay on SDK; a Cloud Control-routed log group leaves an ignored key unsent)"
