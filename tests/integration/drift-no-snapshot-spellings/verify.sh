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

. ../s3-versions.sh

STACK="CdkdDriftNoSnapshotSpellings"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
WORK_DIR=""

# Each is changed out of band in Phase 3, and nothing else may drift there.
CHANGED="Addresses AliasBuild BackupPlan Bucket Build EventDestination Job KeyAlias Parameters PatchBaseline PolicyVault ResourceServer ServerlessApp TargetGroup User WebAcl"

run_drift() { # usage: run_drift <json file>
  local rc
  set +e
  node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
    --json >"$1" 2>"$1.err"
  rc=$?
  set -e
  echo "${rc}"
}

assert_clean() { # usage: assert_clean "<phase>" <json file>
  local rc drifted compared
  rc="$(run_drift "$2")"
  drifted="$(jq -r '[.[] | .drifted[]? | .logicalId as $id | .changes[]? | "\($id).\(.path)"] | join(", ")' "$2")" || {
    echo "FAIL: $1: drift --json is not readable (rc ${rc})" >&2
    cat "$2" "$2.err" >&2
    exit 1
  }
  if [ "${rc}" != "0" ] || [ -n "${drifted}" ]; then
    echo "FAIL: $1: drift exited ${rc} with [${drifted}] on untouched resources" >&2
    jq -c '.[] | .drifted[]? | .logicalId as $id | .changes[]? | {id: $id} + .' "$2" >&2
    cat "$2.err" >&2
    exit 1
  fi
  compared="$(jq '[.[] | .clean[]?] | length' "$2")"
  if [ "${compared}" -lt 90 ]; then
    echo "FAIL: $1: only ${compared} resources were compared" >&2
    exit 1
  fi
  echo "    drift exit 0, ${compared} resources compared and clean"
}

physical_id() { # usage: physical_id <logical id>
  jq -er --arg id "$1" '.resources[$id].physicalId' "${WORK_DIR}/state.json"
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -f "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX:-}" noncurrent || true
  fi
  if [ -n "${WORK_DIR:-}" ]; then rm -rf "${WORK_DIR}"; fi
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

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then npm install; fi

echo "==> Pre-run cleanup"
cleanup
WORK_DIR="$(mktemp -d)"

echo "==> Phase 1: deploy without snapshots"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --no-capture-observed-state --yes
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${WORK_DIR}/state.json" >/dev/null
SNAPSHOTS="$(jq '[.resources[] | select(has("observedProperties"))] | length' "${WORK_DIR}/state.json")"
if [ "${SNAPSHOTS}" != "0" ]; then
  echo "FAIL: Phase 1 premise: ${SNAPSHOTS} records hold a snapshot" >&2
  exit 1
fi

echo "==> Phase 2: drift on an untouched stack reports nothing"
assert_clean "Phase 2" "${WORK_DIR}/drift2.json"

echo "==> Phase 3: change sixteen resources out of band; drift names exactly those"
BUCKET="$(physical_id Bucket)"
KEY_ARN="$(jq -er '.resources.Bucket.properties.BucketEncryption.ServerSideEncryptionConfiguration[0].ServerSideEncryptionByDefault.KMSMasterKeyID' "${WORK_DIR}/state.json")"
aws s3api put-bucket-encryption --region "${REGION}" --bucket "${BUCKET}" \
  --server-side-encryption-configuration "$(jq -nc --arg k "${KEY_ARN}" \
    '{Rules: [{ApplyServerSideEncryptionByDefault: {SSEAlgorithm: "aws:kms", KMSMasterKeyID: $k}, BucketKeyEnabled: true}]}')"
aws codebuild update-project --region "${REGION}" --name "$(physical_id Build)" \
  --encryption-key alias/aws/s3 >/dev/null
aws codebuild batch-get-projects --region "${REGION}" --names "$(physical_id AliasBuild)" \
  --query 'projects[0].environment' --output json >"${WORK_DIR}/environment.json"
jq '.environmentVariables[0].type = "PARAMETER_STORE"' "${WORK_DIR}/environment.json" >"${WORK_DIR}/environment-new.json"
aws codebuild update-project --region "${REGION}" --name "$(physical_id AliasBuild)" \
  --environment "file://${WORK_DIR}/environment-new.json" >/dev/null
USER_NAME="$(physical_id User)"
aws iam delete-login-profile --user-name "${USER_NAME}"
OTHER_KEY="$(jq -er '.resources | to_entries[] | select(.key | startswith("OtherKey")) | .value.physicalId' "${WORK_DIR}/state.json")"
aws kms update-alias --region "${REGION}" --alias-name "alias/${STACK}" --target-key-id "${OTHER_KEY}"
aws elbv2 modify-target-group-attributes --region "${REGION}" \
  --target-group-arn "$(physical_id TargetGroup)" \
  --attributes Key=deregistration_delay.timeout_seconds,Value=9 >/dev/null
POOL_ID="$(jq -er '.resources.ResourceServer.properties.UserPoolId' "${WORK_DIR}/state.json")"
aws cognito-idp update-resource-server --region "${REGION}" --user-pool-id "${POOL_ID}" \
  --identifier rs --name rs --scopes ScopeName=a,ScopeDescription=a ScopeName=w,ScopeDescription=changed \
  ScopeName=m,ScopeDescription=m >/dev/null
TOPIC_ARN="$(jq -er '.resources.EventDestination.properties.EventDestination.SnsDestination.TopicARN' "${WORK_DIR}/state.json")"
aws sesv2 update-configuration-set-event-destination --region "${REGION}" \
  --configuration-set-name "${STACK}" --event-destination-name events \
  --event-destination "$(jq -nc --arg t "${TOPIC_ARN}" \
    '{Enabled: true, MatchingEventTypes: ["SEND", "BOUNCE", "DELIVERY_DELAY"], SnsDestination: {TopicArn: $t}}')"
BASELINE_ID="$(physical_id PatchBaseline)"
aws ssm get-patch-baseline --region "${REGION}" --baseline-id "${BASELINE_ID}" --query ApprovalRules \
  --output json >"${WORK_DIR}/rules.json"
jq '.PatchRules[0].EnableNonSecurity = true' "${WORK_DIR}/rules.json" >"${WORK_DIR}/rules-new.json"
aws ssm update-patch-baseline --region "${REGION}" --baseline-id "${BASELINE_ID}" \
  --approval-rules "file://${WORK_DIR}/rules-new.json" >/dev/null
PLAN_ID="$(aws backup list-backup-plans --region "${REGION}" \
  --query "BackupPlansList[?BackupPlanName=='${STACK}'].BackupPlanId | [0]" --output text)"
aws backup get-backup-plan --region "${REGION}" --backup-plan-id "${PLAN_ID}" --query BackupPlan \
  --output json >"${WORK_DIR}/plan.json"
jq '(.Rules[] | select(.RuleName == "defaults") | .StartWindowMinutes) = 600 | del(.Rules[].RuleId)' \
  "${WORK_DIR}/plan.json" >"${WORK_DIR}/plan-new.json"
aws backup update-backup-plan --region "${REGION}" --backup-plan-id "${PLAN_ID}" \
  --backup-plan "file://${WORK_DIR}/plan-new.json" >/dev/null

PARAMETERS="$(physical_id Parameters)"
aws rds modify-db-parameter-group --region "${REGION}" --db-parameter-group-name "${PARAMETERS}" \
  --parameters ParameterName=rds.force_ssl,ParameterValue=0,ApplyMethod=immediate >/dev/null
IP_SET="$(physical_id Addresses)" # Name|Id|Scope
IFS='|' read -r IP_SET_NAME IP_SET_ID _ <<<"${IP_SET}"
IP_SET_LOCK="$(aws wafv2 get-ip-set --region "${REGION}" --scope REGIONAL --name "${IP_SET_NAME}" \
  --id "${IP_SET_ID}" --query LockToken --output text)"
aws wafv2 update-ip-set --region "${REGION}" --scope REGIONAL --name "${IP_SET_NAME}" --id "${IP_SET_ID}" \
  --lock-token "${IP_SET_LOCK}" --addresses 192.0.2.0/24 198.51.100.0/24 203.0.113.0/24 10.0.0.0/8 >/dev/null
ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
JOB_ARN="arn:aws:glue:${REGION}:${ACCOUNT_ID}:job/$(physical_id Job)"
aws glue tag-resource --region "${REGION}" --resource-arn "${JOB_ARN}" --tags-to-add team=changed

WEB_ACL="$(physical_id WebAcl)" # arn:...:regional/webacl/<name>/<id>
IFS='/' read -r _ _ WEB_ACL_NAME WEB_ACL_ID <<<"${WEB_ACL}"
aws wafv2 get-web-acl --region "${REGION}" --scope REGIONAL --name "${WEB_ACL_NAME}" --id "${WEB_ACL_ID}" \
  --output json >"${WORK_DIR}/acl.json"
FRAGMENT='.Statement.ByteMatchStatement.FieldToMatch.UriFragment.FallbackBehavior'
jq --arg name "${WEB_ACL_NAME}" --arg id "${WEB_ACL_ID}" \
  "{Name: \$name, Id: \$id, Scope: \"REGIONAL\", LockToken, DefaultAction: .WebACL.DefaultAction,
    VisibilityConfig: .WebACL.VisibilityConfig,
    Rules: (.WebACL.Rules | map(if .Name == \"own\" then ${FRAGMENT} = \"NO_MATCH\" else . end))}" \
  "${WORK_DIR}/acl.json" >"${WORK_DIR}/acl-new.json"
aws wafv2 update-web-acl --region "${REGION}" --cli-input-json "file://${WORK_DIR}/acl-new.json" >/dev/null

APP_ID="$(physical_id ServerlessApp)"
aws emr-serverless update-application --region "${REGION}" --application-id "${APP_ID}" \
  --auto-stop-configuration enabled=true,idleTimeoutMinutes=20 >/dev/null

# One more action, and a key the template lacks, in a policy AWS spells its own way.
POLICY_VAULT="$(physical_id PolicyVault)"
aws backup get-backup-vault-access-policy --region "${REGION}" --backup-vault-name "${POLICY_VAULT}" \
  --query Policy --output text >"${WORK_DIR}/vault.json"
aws backup put-backup-vault-access-policy --region "${REGION}" --backup-vault-name "${POLICY_VAULT}" \
  --policy "$(jq -c '.Statement |= ([.] | flatten) | .Statement[0] += {Sid: "addedByHand", Action: ["backup:CopyIntoBackupVault", "backup:DeleteRecoveryPoint"]}' "${WORK_DIR}/vault.json")"

RC="$(run_drift "${WORK_DIR}/drift3.json")"
DRIFTED="$(jq -r '[.[] | .drifted[]? | .logicalId] | sort | join(" ")' "${WORK_DIR}/drift3.json")"
if [ "${RC}" != "1" ] || [ "${DRIFTED}" != "${CHANGED}" ]; then
  echo "FAIL: Phase 3: drift exited ${RC} naming [${DRIFTED}]; expected exit 1 naming [${CHANGED}]" >&2
  cat "${WORK_DIR}/drift3.json.err" >&2
  exit 1
fi
if ! jq -e '[.[].drifted[]? | select(.logicalId == "PolicyVault")] | tostring | contains("addedByHand")' "${WORK_DIR}/drift3.json" >/dev/null; then
  echo "FAIL: Phase 3: drift does not show the Sid put in the vault's policy by hand" >&2
  exit 1
fi
echo "    drift exit 1, exactly the sixteen changed resources"

echo "==> Phase 4: --revert puts all sixteen back"
node "${LOCAL_DIST}" drift "${STACK}" --revert --yes --state-bucket "${STATE_BUCKET}" --region "${REGION}"
WINDOW="$(aws backup get-backup-plan --region "${REGION}" --backup-plan-id "${PLAN_ID}" \
  --query "BackupPlan.Rules[?RuleName=='defaults'].StartWindowMinutes | [0]" --output text)"
DELAY="$(aws elbv2 describe-target-group-attributes --region "${REGION}" \
  --target-group-arn "$(physical_id TargetGroup)" \
  --query "Attributes[?Key=='deregistration_delay.timeout_seconds'].Value | [0]" --output text)"
aws iam get-login-profile --user-name "${USER_NAME}" >/dev/null
FORCE_SSL="$(aws rds describe-db-parameters --region "${REGION}" --db-parameter-group-name "${PARAMETERS}" \
  --output json | jq -r '.Parameters[] | select(.ParameterName == "rds.force_ssl") | .ParameterValue')"
TEAM="$(aws glue get-tags --region "${REGION}" --resource-arn "${JOB_ARN}" --query Tags.team --output text)"
ADDRESSES="$(aws wafv2 get-ip-set --region "${REGION}" --scope REGIONAL --name "${IP_SET_NAME}" \
  --id "${IP_SET_ID}" --query 'length(IPSet.Addresses)' --output text)"
if [ "${FORCE_SSL}" != "1" ] || [ "${TEAM}" != "a" ] || [ "${ADDRESSES}" != "3" ]; then
  echo "FAIL: Phase 4: AWS holds rds.force_ssl '${FORCE_SSL}' (want 1), tag team '${TEAM}' (want a) and ${ADDRESSES} addresses (want 3)" >&2
  exit 1
fi
FALLBACK="$(aws wafv2 get-web-acl --region "${REGION}" --scope REGIONAL --name "${WEB_ACL_NAME}" \
  --id "${WEB_ACL_ID}" --output json | jq -r ".WebACL.Rules[] | select(.Name == \"own\") | ${FRAGMENT}")"
if [ "${FALLBACK}" != "MATCH" ]; then
  echo "FAIL: Phase 4: the web ACL rule falls back to '${FALLBACK}' (want MATCH)" >&2
  exit 1
fi
VARIABLE_TYPE="$(aws codebuild batch-get-projects --region "${REGION}" --names "$(physical_id AliasBuild)" \
  --query 'projects[0].environment.environmentVariables[0].type' --output text)"
if [ "${VARIABLE_TYPE}" != "PLAINTEXT" ]; then
  echo "FAIL: Phase 4: the build variable has type '${VARIABLE_TYPE}' (want PLAINTEXT)" >&2
  exit 1
fi
IDLE="$(aws emr-serverless get-application --region "${REGION}" --application-id "${APP_ID}" \
  --query application.autoStopConfiguration.idleTimeoutMinutes --output text)"
if [ "${IDLE}" != "10" ]; then
  echo "FAIL: Phase 4: the EMR Serverless application stops after '${IDLE}' minutes (want 10)" >&2
  exit 1
fi
if [ "${WINDOW}" != "480" ] || [ "${DELAY}" != "5" ]; then
  echo "FAIL: Phase 4: AWS holds start window '${WINDOW}' (want 480) and delay '${DELAY}' (want 5)" >&2
  exit 1
fi
assert_clean "Phase 4" "${WORK_DIR}/drift4.json"

echo "==> Phase 5: an ordinary deploy records snapshots that hold no false drift"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
SNAPSHOTS="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq '[.resources[] | select(has("observedProperties"))] | length')"
if [ "${SNAPSHOTS}" -lt 90 ]; then
  echo "FAIL: Phase 5 premise: only ${SNAPSHOTS} records hold a snapshot" >&2
  exit 1
fi
assert_clean "Phase 5" "${WORK_DIR}/drift5.json"

# The same rows must not hide a change from a snapshot.
aws glue tag-resource --region "${REGION}" --resource-arn "${JOB_ARN}" --tags-to-add team=changed
SNAPSHOT_RC=0
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json > "${WORK_DIR}/drift5b.json" || SNAPSHOT_RC=$?
SNAPSHOT_DRIFT="$(jq -r '[.[].drifted[] | .logicalId as $id | .changes[] | "\($id).\(.path)"] | join(" ")' "${WORK_DIR}/drift5b.json")"
if [ "${SNAPSHOT_RC}" != "1" ] || [ "${SNAPSHOT_DRIFT}" != "Job.Tags" ]; then
  echo "FAIL: Phase 5: drift exited ${SNAPSHOT_RC} naming [${SNAPSHOT_DRIFT}] (want 1 and [Job.Tags]) against a snapshot" >&2
  exit 1
fi
echo "    a tag changed outside cdkd is reported against a snapshot"

echo "==> Phase 5c: a NoEcho value under another key in AWS is withheld"
SECRET_FN="$(jq -er '.resources.SecretFn.physicalId' "${WORK_DIR}/state.json")"
set_variables() { # usage: set_variables <json object>
  aws lambda update-function-configuration --region "${REGION}" --function-name "${SECRET_FN}" \
    --environment "$(jq -nc --argjson v "$1" '{Variables: $v}')" >/dev/null
  aws lambda wait function-updated-v2 --region "${REGION}" --function-name "${SECRET_FN}"
}
secret_fn_changes() { # usage: secret_fn_changes <json file>
  jq -c '[.[].drifted[] | select(.logicalId == "SecretFn") | .changes[]] | sort_by(.path)' "$1"
}
assert_withheld() { # usage: assert_withheld "<what>" <file>
  if grep -qE 'made-up-token-9228|q7Z' "$2"; then
    echo "FAIL: Phase 5c: $1 shows a NoEcho value" >&2
    exit 1
  fi
}

# Beside values that stand at their keys, an added key is shown as it is.
set_variables '{"TOKEN":"made-up-token-9228","PIN":"q7Z","PLAIN":"as-is","ADDED":"put-by-hand"}'
RC="$(run_drift "${WORK_DIR}/drift5c.json")"
CHANGES="$(secret_fn_changes "${WORK_DIR}/drift5c.json")"
if [ "${RC}" != "1" ] || [ "$(jq -r '[.[] | "\(.path)=\(.awsValue)"] | join(" ")' <<<"${CHANGES}")" != "Environment.Variables.ADDED=put-by-hand" ]; then
  echo "FAIL: Phase 5c: drift exited ${RC} with ${CHANGES} for an added key (want 1 and ADDED in the clear)" >&2
  exit 1
fi

# One value renamed, the other moved into a key name.
set_variables '{"RENAMED":"made-up-token-9228","K_q7Z":"as-is","PLAIN":"as-is"}'
RC="$(run_drift "${WORK_DIR}/drift5d.json")"
secret_fn_changes "${WORK_DIR}/drift5d.json" >"${WORK_DIR}/changes5d.json"
if [ "${RC}" != "1" ] || [ "$(jq 'length' "${WORK_DIR}/changes5d.json")" = "0" ]; then
  echo "FAIL: Phase 5c: drift exited ${RC} and named $(jq 'length' "${WORK_DIR}/changes5d.json") changes of SecretFn (want 1 and at least one)" >&2
  exit 1
fi
if ! jq -e 'any(.[]; .awsValue == "***")' "${WORK_DIR}/changes5d.json" >/dev/null; then
  echo "FAIL: Phase 5c: drift names no withheld value of SecretFn" >&2
  exit 1
fi
assert_withheld "drift --json" "${WORK_DIR}/drift5d.json"
assert_withheld "the log of drift --json" "${WORK_DIR}/drift5d.json.err"
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  >"${WORK_DIR}/plain5d.txt" 2>&1 || true
if ! grep -q 'SecretFn' "${WORK_DIR}/plain5d.txt"; then
  echo "FAIL: Phase 5c: drift did not name SecretFn" >&2
  exit 1
fi
assert_withheld "drift" "${WORK_DIR}/plain5d.txt"
node "${LOCAL_DIST}" drift "${STACK}" --accept --yes --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  >"${WORK_DIR}/accept5d.txt" 2>&1 || true
assert_withheld "drift --accept" "${WORK_DIR}/accept5d.txt"
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq '.resources.SecretFn' >"${WORK_DIR}/accepted5d.json"
assert_withheld "the record after --accept" "${WORK_DIR}/accepted5d.json"
if ! aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -e '.resources.Job.observedProperties.Tags | tostring | contains("changed")' >/dev/null; then
  echo "FAIL: Phase 5c premise: --accept did not save the tag of the job" >&2
  exit 1
fi
RC=0
node "${LOCAL_DIST}" state refresh-observed "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes \
  >"${WORK_DIR}/refresh5d.txt" 2>&1 || RC=$?
if [ "${RC}" != "0" ]; then
  echo "FAIL: Phase 5c: state refresh-observed exited ${RC}" >&2
  tail -20 "${WORK_DIR}/refresh5d.txt" >&2
  exit 1
fi
assert_withheld "state refresh-observed" "${WORK_DIR}/refresh5d.txt"
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq '.resources.SecretFn' >"${WORK_DIR}/refreshed5d.json"
assert_withheld "the record after state refresh-observed" "${WORK_DIR}/refreshed5d.json"

# Neither command recorded the property, so a later edit there is not silent.
set_variables '{"RENAMED":"made-up-token-9228","K_q7Z":"as-is","PLAIN":"as-is","LATER":"put-later"}'
RC="$(run_drift "${WORK_DIR}/drift5e.json")"
CHANGES="$(secret_fn_changes "${WORK_DIR}/drift5e.json")"
if [ "${RC}" != "1" ] || [ "${CHANGES}" = "[]" ]; then
  echo "FAIL: Phase 5c: drift exited ${RC} and named ${CHANGES} after a later edit (want 1 and SecretFn)" >&2
  exit 1
fi
assert_withheld "drift --json after a later edit" "${WORK_DIR}/drift5e.json"
echo "    neither printed nor saved; an ordinary added key is shown"

echo "==> Phase 6: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "load balancer still exists after destroy" aws elbv2 describe-load-balancers --region "${REGION}" --load-balancer-arns "$(physical_id Alb)"
assert_gone "bucket ${BUCKET} still exists after destroy" aws s3api head-bucket --bucket "${BUCKET}"
assert_gone "configuration set still exists after destroy" aws sesv2 get-configuration-set --region "${REGION}" --configuration-set-name "${STACK}"
assert_gone "user pool ${POOL_ID} still exists after destroy" aws cognito-idp describe-user-pool --region "${REGION}" --user-pool-id "${POOL_ID}"
assert_gone "parameter group ${PARAMETERS} still exists after destroy" aws rds describe-db-parameter-groups --region "${REGION}" --db-parameter-group-name "${PARAMETERS}"
assert_gone "IP set ${IP_SET_NAME} still exists after destroy" aws wafv2 get-ip-set --region "${REGION}" --scope REGIONAL --name "${IP_SET_NAME}" --id "${IP_SET_ID}"
assert_gone "web ACL ${WEB_ACL_NAME} still exists after destroy" aws wafv2 get-web-acl --region "${REGION}" --scope REGIONAL --name "${WEB_ACL_NAME}" --id "${WEB_ACL_ID}"
assert_gone "patch baseline ${BASELINE_ID} still exists after destroy" aws ssm get-patch-baseline --region "${REGION}" --baseline-id "${BASELINE_ID}"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    resources and state gone"

trap - EXIT INT TERM
rm -rf "${WORK_DIR}"
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "drift-no-snapshot-spellings state teardown"
echo "[verify] PASS — drift without a snapshot: AWS's spellings and filled members read as no drift, fifteen real changes are named and reverted and a NoEcho value under another key is withheld (issues #8993, #8994, #8997, #9183, #9186, #9228, #9570), all 6 phases passed"
