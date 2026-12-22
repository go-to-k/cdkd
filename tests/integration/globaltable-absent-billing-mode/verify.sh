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

STACK="CdkdGlobalTableAbsentBillingMode"
REGION="${AWS_REGION:-us-east-1}"
SCALED="${STACK}-Scaled-${REGION}"
ONDEMAND="${STACK}-OnDemand-${REGION}"
BARE="${STACK}-Bare-${REGION}"
REPLICATED="${STACK}-Replicated-${REGION}"
REPLICA_REGION="us-west-2"
[ "${REGION}" != "${REPLICA_REGION}" ] || REPLICA_REGION="us-east-1"
export CDKD_TEST_REPLICA_REGION="${REPLICA_REGION}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first" >&2; exit 1; }
LOG_DIR="$(mktemp -d)"
DENY_ROLE="${STACK}-no-deregister"
DENY_ROLE_CREATED=""

# DynamoDB refuses to delete a table that is UPDATING, as an exit during a mode switch leaves it.
delete_table() { # usage: delete_table <table> [region]
  local out region="${2:-${REGION}}"
  for _ in $(seq 1 40); do
    out="$(aws dynamodb delete-table --table-name "$1" --region "${region}" 2>&1)" && return 0
    grep -q ResourceNotFoundException <<<"${out}" && return 0
    grep -q ResourceInUseException <<<"${out}" || break
    sleep 15
  done
  echo "WARN: cleanup could not delete table $1 in ${region}; delete it by hand: ${out}" >&2
}
# A target outlives its table, and a table of the same name inherits it.
targets_of() { # usage: targets_of <table> <region> -> "<resource-id> <dimension>" lines
  aws application-autoscaling describe-scalable-targets --service-namespace dynamodb --region "$2" \
    --resource-ids "table/$1" "table/$1/index/gsi" \
    --query 'ScalableTargets[].[ResourceId, ScalableDimension]' --output text
}
drop_targets() { # usage: drop_targets <table> <region>
  local id dimension listed
  listed="$(targets_of "$1" "$2" 2>&1)" || { echo "WARN: cleanup could not list the targets of $1 in $2: ${listed}" >&2; return 0; }
  printf '%s\n' "${listed}" | while read -r id dimension; do
    [ -n "${dimension}" ] || continue
    aws application-autoscaling deregister-scalable-target --service-namespace dynamodb \
      --resource-id "${id}" --scalable-dimension "${dimension}" --region "$2" >/dev/null 2>&1 ||
      echo "WARN: cleanup could not deregister ${id} ${dimension} in $2" >&2
  done
}
delete_deny_role() { ( # usage: delete_deny_role
  set +e
  aws iam delete-role-policy --role-name "${DENY_ROLE}" --policy-name "${DENY_ROLE}" >/dev/null 2>&1
  aws iam delete-role --role-name "${DENY_ROLE}" >/dev/null 2>&1
  return 0
); }
cleanup() {
  echo "==> Cleanup"
  set +eu
  [ -z "${DENY_ROLE_CREATED}" ] || delete_deny_role
  [ -x "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  # The source region's table cannot go before its replica.
  delete_table "${REPLICATED}" "${REPLICA_REGION}"
  aws dynamodb wait table-not-exists --table-name "${REPLICATED}" --region "${REPLICA_REGION}" >/dev/null 2>&1
  for t in "${SCALED}" "${ONDEMAND}" "${BARE}" "${REPLICATED}"; do
    delete_table "${t}"
    drop_targets "${t}" "${REGION}"
  done
  drop_targets "${REPLICATED}" "${REPLICA_REGION}"
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"; cleanup
for t in "${SCALED}" "${ONDEMAND}" "${BARE}" "${REPLICATED}"; do
  aws dynamodb wait table-not-exists --table-name "${t}" --region "${REGION}"
done

# A PROVISIONED table may report no BillingModeSummary, so an absent one reads PROVISIONED.
capacity_of() { # usage: capacity_of <table> -> "<mode> <read> <write>"
  local out
  out="$(aws dynamodb describe-table --table-name "$1" --region "${REGION}" \
    --query '[Table.BillingModeSummary.BillingMode, Table.ProvisionedThroughput.ReadCapacityUnits, Table.ProvisionedThroughput.WriteCapacityUnits]' \
    --output text)" || return 1
  printf '%s' "${out}" | awk '{ m = ($1 == "None" ? "PROVISIONED" : $1); print m, $2, $3 }'
}
target_of() { # usage: target_of <table>[/index/<index>] [region] [Write|Read] -> "<min> <max>" of its scalable target
  local out scope=table
  [[ "$1" != */index/* ]] || scope=index
  out="$(aws application-autoscaling describe-scalable-targets --service-namespace dynamodb \
    --resource-ids "table/$1" --scalable-dimension "dynamodb:${scope}:${3:-Write}CapacityUnits" \
    --region "${2:-${REGION}}" --query 'ScalableTargets[0].[MinCapacity, MaxCapacity]' --output text)" || return 1
  printf '%s' "${out}" | tr -s '[:space:]' ' '
}
# Auto Scaling raises the live write capacity to a new minimum shortly after the call returns.
assert_capacity() { # usage: assert_capacity <phase> <table> "<mode> <read> <write>" ["<other accepted reading>"]
  local got=""
  for _ in $(seq 1 12); do
    got="$(capacity_of "$2")" || { echo "FAIL: $1: describe-table $2 failed" >&2; exit 1; }
    if [ "${got}" = "$3" ] || { [ -n "${4:-}" ] && [ "${got}" = "$4" ]; }; then
      echo "    OK: $1: $2 reads '${got}'"
      return 0
    fi
    sleep 10
  done
  echo "FAIL: $1: $2 reads '${got}', expected '$3'${4:+ or '$4'} (mode, read, write)" >&2
  exit 1
}
# The listing lags a register or deregister by several seconds.
assert_target() { # usage: assert_target <phase> <table> "<min> <max>" [region] [Write|Read]
  local got=""
  for _ in $(seq 1 12); do
    got="$(target_of "$2" "${4:-}" "${5:-}")" || { echo "FAIL: $1: describe-scalable-targets $2 failed" >&2; exit 1; }
    [ "${got}" = "$3" ] && return 0
    sleep 5
  done
  echo "FAIL: $1: $2's ${5:-Write} target in ${4:-${REGION}} reads '${got}', expected '$3'" >&2
  exit 1
}
assert_no_targets() { # usage: assert_no_targets <phase> <table> <region>
  local got=""
  for _ in $(seq 1 12); do
    got="$(targets_of "$2" "$3")" || { echo "FAIL: $1: describe-scalable-targets $2 in $3 failed" >&2; exit 1; }
    [ -z "${got}" ] && return 0
    sleep 5
  done
  echo "FAIL: $1: $2 still has scalable targets in $3: ${got}" >&2
  exit 1
}
assert_log() { # usage: assert_log <phase> <log> <needle>
  grep -qF -- "$3" "$2" || { tail -40 "$2" >&2; echo "FAIL: $1: the output does not say '$3'" >&2; exit 1; }
}

assert_switched() { # usage: assert_switched <phase> [replica index read, for a phase long after the switch]
  local r resource index_capacity replica_read want
  # Auto Scaling takes an idle table from its seed (4) to its minimum (3) about 15 minutes after
  # the switch, so the phases long after it accept both.
  assert_capacity "$1" "${REPLICATED}" "PROVISIONED 7 4" "${2:+PROVISIONED 7 3}"
  # DynamoDB registers targets up to 40000 of its own when it switches a replicated table.
  for r in "${REGION}" "${REPLICA_REGION}"; do
    for resource in "${REPLICATED}" "${REPLICATED}/index/gsi"; do
      assert_target "$1" "${resource}" "3 6" "${r}"
      assert_target "$1" "${resource}" "None" "${r}" Read
    done
    index_capacity="$(aws dynamodb describe-table --table-name "${REPLICATED}" --region "${r}" \
      --query 'Table.GlobalSecondaryIndexes[0].ProvisionedThroughput.[ReadCapacityUnits, WriteCapacityUnits]' \
      --output text | tr -s '[:space:]' ' ')" || return 1
    want="5 4"
    [ "${r}" = "${REGION}" ] || want="${2:-5} 4"
    # A new index starts at its write minimum, not at the seed.
    [ -z "${2:-}" ] || want="${want% *} 3"
    [ "${index_capacity% }" = "${want}" ] || { echo "FAIL: $1: the index in ${r} reads '${index_capacity}', expected '${want}'" >&2; exit 1; }
  done
  replica_read="$(aws dynamodb describe-table --table-name "${REPLICATED}" --region "${REPLICA_REGION}" \
    --query Table.ProvisionedThroughput.ReadCapacityUnits --output text)" || return 1
  [ "${replica_read}" = "9" ] || { echo "FAIL: $1: ${REPLICA_REGION} reads ${replica_read}, expected 9" >&2; exit 1; }
}

echo "==> Phase 1: a template with no BillingMode deploys PROVISIONED with its capacity"
SYNTH_DIR="${LOG_DIR}/synth"
node "${LOCAL_DIST}" synth --region "${REGION}" --output "${SYNTH_DIR}" >/dev/null
HAS_MODE="$(jq -c '.Resources.ScaledTable.Properties | has("BillingMode")' "${SYNTH_DIR}/${STACK}.template.json")"
[ "${HAS_MODE}" = "false" ] || { echo "FAIL: Phase 1 premise: ScaledTable declares BillingMode (${HAS_MODE})" >&2; exit 1; }
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_capacity "Phase 1" "${SCALED}" "PROVISIONED 7 3"
assert_target "Phase 1" "${SCALED}" "3 6"
assert_capacity "Phase 1" "${ONDEMAND}" "PAY_PER_REQUEST 0 0"
DRIFT_RC=0
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" >"${LOG_DIR}/drift.log" 2>&1 || DRIFT_RC=$?
[ "${DRIFT_RC}" -eq 0 ] || { cat "${LOG_DIR}/drift.log" >&2; echo "FAIL: Phase 1: drift exited ${DRIFT_RC}, expected 0" >&2; exit 1; }

echo "==> Phase 2: a changed MinCapacity is applied"
CDKD_TEST_UPDATE=min4 node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_capacity "Phase 2" "${SCALED}" "PROVISIONED 7 4"
assert_target "Phase 2" "${SCALED}" "4 6"

echo "==> Phase 3: a new table with no BillingMode and no capacity is refused"
if CDKD_TEST_UPDATE=min4,bare node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${LOG_DIR}/phase3.log" 2>&1; then
  tail -40 "${LOG_DIR}/phase3.log" >&2
  echo "FAIL: Phase 3: the deploy succeeded, expected a refusal" >&2
  exit 1
fi
assert_log "Phase 3" "${LOG_DIR}/phase3.log" "no BillingMode is declared, which means PROVISIONED"
assert_log "Phase 3" "${LOG_DIR}/phase3.log" "declare BillingMode: PAY_PER_REQUEST for an on-demand table"
assert_gone "table ${BARE} exists after a refused create" aws dynamodb describe-table --table-name "${BARE}" --region "${REGION}"
echo "    OK: Phase 3: refused before CreateTable"

echo "==> Phase 4: put ${SCALED} on demand out of band, as an older cdkd created it"
aws application-autoscaling deregister-scalable-target --service-namespace dynamodb \
  --resource-id "table/${SCALED}" --scalable-dimension dynamodb:table:WriteCapacityUnits --region "${REGION}" >/dev/null
aws dynamodb update-table --table-name "${SCALED}" --billing-mode PAY_PER_REQUEST --region "${REGION}" >/dev/null
aws dynamodb wait table-exists --table-name "${SCALED}" --region "${REGION}"
assert_capacity "Phase 4 premise" "${SCALED}" "PAY_PER_REQUEST 0 0"
echo "==> Phase 4a: an unrelated change keeps the mode and says the capacity is not in effect"
CDKD_TEST_UPDATE=min4,tag node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${LOG_DIR}/phase4a.log" 2>&1 ||
  { tail -40 "${LOG_DIR}/phase4a.log" >&2; echo "FAIL: Phase 4a: the deploy failed" >&2; exit 1; }
assert_log "Phase 4a" "${LOG_DIR}/phase4a.log" "so that capacity is not in effect"
assert_capacity "Phase 4a" "${SCALED}" "PAY_PER_REQUEST 0 0"
assert_target "Phase 4a" "${SCALED}" "None"
SCALED_ARN="$(aws dynamodb describe-table --table-name "${SCALED}" --region "${REGION}" --query Table.TableArn --output text)"
TAG="$(aws dynamodb list-tags-of-resource --resource-arn "${SCALED_ARN}" --region "${REGION}" \
  --query "Tags[?Key=='cdkd-8877'].Value | [0]" --output text)"
[ "${TAG}" = "b" ] || { echo "FAIL: Phase 4a: the tag reads '${TAG}', expected 'b'" >&2; exit 1; }
echo "==> Phase 4b: a changed capacity is refused, as CloudFormation refuses it"
if CDKD_TEST_UPDATE=min5,tag node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${LOG_DIR}/phase4b.log" 2>&1; then
  tail -40 "${LOG_DIR}/phase4b.log" >&2
  echo "FAIL: Phase 4b: the deploy succeeded, expected a refusal" >&2
  exit 1
fi
assert_log "Phase 4b" "${LOG_DIR}/phase4b.log" "Declare BillingMode: PROVISIONED to switch it and apply the capacity"
assert_capacity "Phase 4b" "${SCALED}" "PAY_PER_REQUEST 0 0"

echo "==> Phase 5: declaring PROVISIONED switches it and applies the capacity"
CDKD_TEST_UPDATE=min5,tag,declare node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_capacity "Phase 5" "${SCALED}" "PROVISIONED 7 5"
assert_target "Phase 5" "${SCALED}" "5 6"

echo "==> Phase 6: removing a declared PAY_PER_REQUEST switches to PROVISIONED at the seed, as CloudFormation does"
CDKD_TEST_UPDATE=min5,tag,declare,remove-mode node "${LOCAL_DIST}" synth --region "${REGION}" --output "${SYNTH_DIR}" >/dev/null
HAS_MODE="$(jq -c '.Resources.OnDemandTable.Properties | has("BillingMode")' "${SYNTH_DIR}/${STACK}.template.json")"
[ "${HAS_MODE}" = "false" ] || { echo "FAIL: Phase 6 premise: OnDemandTable declares BillingMode (${HAS_MODE})" >&2; exit 1; }
CDKD_TEST_UPDATE=min5,tag,declare,remove-mode node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_capacity "Phase 6" "${ONDEMAND}" "PROVISIONED 7 4"
assert_target "Phase 6" "${ONDEMAND}" "3 6"

echo "==> Phase 7: a replicated switch applies the capacity the record already declares"
CDKD_TEST_UPDATE=min5,tag,declare,remove-mode,replicated node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_capacity "Phase 7 premise" "${REPLICATED}" "PAY_PER_REQUEST 0 0"
CDKD_TEST_UPDATE=min5,tag,declare,remove-mode,replicated,switch node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_switched "Phase 7"
echo "==> Phase 7a: a changed MaxCapacity reaches both regions"
CDKD_TEST_UPDATE=min5,tag,declare,remove-mode,replicated,switch,max8 node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
for r in "${REGION}" "${REPLICA_REGION}"; do
  assert_target "Phase 7a" "${REPLICATED}" "3 8" "${r}"
  assert_target "Phase 7a" "${REPLICATED}/index/gsi" "3 8" "${r}"
done
# A read target made by hand on a fixed read is the user's; every other one is cdkd's or DynamoDB's.
HAND_TARGET="table/${REPLICATED}"$'\t'"dynamodb:table:ReadCapacityUnits"
aws application-autoscaling register-scalable-target --service-namespace dynamodb --region "${REGION}" \
  --resource-id "table/${REPLICATED}" --scalable-dimension dynamodb:table:ReadCapacityUnits \
  --min-capacity 7 --max-capacity 50 >/dev/null
assert_target "Phase 7b premise" "${REPLICATED}" "7 50" "${REGION}" Read
echo "==> Phase 7b: a switch back to on demand leaves only the hand-made target"
CDKD_TEST_UPDATE=min5,tag,declare,remove-mode,replicated,max8 node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_capacity "Phase 7b" "${REPLICATED}" "PAY_PER_REQUEST 0 0"
assert_no_targets "Phase 7b" "${REPLICATED}" "${REPLICA_REGION}"
for _ in $(seq 1 12); do
  LEFT="$(targets_of "${REPLICATED}" "${REGION}")" || { echo "FAIL: Phase 7b: describe-scalable-targets ${REPLICATED} failed" >&2; exit 1; }
  [ "${LEFT}" != "${HAND_TARGET}" ] || break
  sleep 5
done
[ "${LEFT}" = "${HAND_TARGET}" ] || { echo "FAIL: Phase 7b: ${REGION} holds '${LEFT}', expected only the hand-made read target" >&2; exit 1; }
aws application-autoscaling deregister-scalable-target --service-namespace dynamodb --region "${REGION}" \
  --resource-id "table/${REPLICATED}" --scalable-dimension dynamodb:table:ReadCapacityUnits >/dev/null
echo "==> Phase 7c: the second region is removed"
CDKD_TEST_UPDATE=min5,tag,declare,remove-mode,replicated,one-region node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
aws dynamodb wait table-not-exists --table-name "${REPLICATED}" --region "${REPLICA_REGION}"
assert_gone "Phase 7c: the replica of ${REPLICATED} remains" aws dynamodb describe-table --table-name "${REPLICATED}" --region "${REPLICA_REGION}"
for r in "${REGION}" "${REPLICA_REGION}"; do
  assert_no_targets "Phase 7c" "${REPLICATED}" "${r}"
done
echo "==> Phase 7d: one deploy switches the table and adds its first other region"
CDKD_TEST_UPDATE=min5,tag,declare,remove-mode,replicated,switch node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
assert_switched "Phase 7d"

deploy_modes() { # CDKD_TEST_UPDATE comes from the call, spelled out so the mode lint can read it
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
}
echo "==> Phase 7e: a scaling target AWS refuses to remove is removed by the next deploy"
ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
CALLER_USERID="$(aws sts get-caller-identity --query UserId --output text)"
TRUST="$(node -e 'process.stdout.write(JSON.stringify({Version:"2012-10-17",Statement:[{Effect:"Allow",Principal:{AWS:`arn:aws:iam::${process.argv[1]}:root`},Action:"sts:AssumeRole",Condition:{StringEquals:{"aws:userid":process.argv[2]}}}]}))' "${ACCOUNT_ID}" "${CALLER_USERID}")"
DENY_POLICY="$(node -e 'const [bucket,stack,acct]=process.argv.slice(1);process.stdout.write(JSON.stringify({Version:"2012-10-17",Statement:[{Effect:"Allow",Action:["s3:ListBucket","s3:ListBucketVersions","s3:GetBucketLocation","s3:GetReplicationConfiguration"],Resource:`arn:aws:s3:::${bucket}`},{Effect:"Allow",Action:["s3:GetObject","s3:PutObject","s3:DeleteObject","s3:DeleteObjectVersion"],Resource:`arn:aws:s3:::${bucket}/cdkd/${stack}/*`},{Effect:"Allow",Action:"dynamodb:*",Resource:`arn:aws:dynamodb:*:${acct}:table/${stack}-*`},{Effect:"Allow",Action:["ssm:GetParameter","ssm:GetParameters"],Resource:`arn:aws:ssm:*:${acct}:parameter/cdk-bootstrap/*`},{Effect:"Allow",Action:["kms:Decrypt","kms:GenerateDataKey"],Resource:`arn:aws:kms:*:${acct}:key/*`,Condition:{StringLike:{"kms:ViaService":"s3.*.amazonaws.com"}}},{Effect:"Allow",Action:["application-autoscaling:*","cloudwatch:PutMetricAlarm","cloudwatch:DescribeAlarms","cloudwatch:DeleteAlarms","cloudformation:Describe*","cloudformation:List*","sts:GetCallerIdentity"],Resource:"*"},{Effect:"Deny",Action:"application-autoscaling:DeregisterScalableTarget",Resource:"*"}]}))' "${STATE_BUCKET}" "${STACK}" "${ACCOUNT_ID}")"
assert_gone "Phase 7e premise: role ${DENY_ROLE} already exists (left by an earlier run); delete it first" \
  aws iam get-role --role-name "${DENY_ROLE}"
aws iam create-role --role-name "${DENY_ROLE}" --assume-role-policy-document "${TRUST}" >/dev/null
DENY_ROLE_CREATED=1
aws iam put-role-policy --role-name "${DENY_ROLE}" --policy-name "${DENY_ROLE}" --policy-document "${DENY_POLICY}"
assume_deny_role() { # usage: assume_deny_role <phase>
  DENY_CREDS=""
  for _ in $(seq 1 24); do
    DENY_CREDS="$(aws sts assume-role --role-arn "arn:aws:iam::${ACCOUNT_ID}:role/${DENY_ROLE}" \
      --role-session-name cdkd-integ --query 'Credentials.[AccessKeyId,SecretAccessKey,SessionToken]' \
      --output text 2>/dev/null)" && break
    DENY_CREDS=""
    sleep 5
  done
  [ -n "${DENY_CREDS}" ] || { echo "FAIL: $1 premise: could not assume ${DENY_ROLE} within 2 minutes" >&2; exit 1; }
  read -r DENY_AK DENY_SK DENY_ST < <(printf '%s\n' "${DENY_CREDS}")
  unset DENY_CREDS
}
assume_deny_role "Phase 7e"
as_deny_role() { (
  unset AWS_PROFILE AWS_DEFAULT_PROFILE
  export AWS_ACCESS_KEY_ID="${DENY_AK}" AWS_SECRET_ACCESS_KEY="${DENY_SK}" AWS_SESSION_TOKEN="${DENY_ST}"
  "$@"
); }
# Before the policy propagates every call is refused, so wait for the explicit deny and an allow.
DENY_READY=""
for _ in $(seq 1 24); do
  DENY_PROBE="$(as_deny_role aws application-autoscaling deregister-scalable-target --service-namespace dynamodb \
    --resource-id "table/${STACK}-none" --scalable-dimension dynamodb:table:ReadCapacityUnits --region "${REGION}" 2>&1 || true)"
  if grep -qi 'explicit deny' <<<"${DENY_PROBE}" &&
    as_deny_role aws dynamodb describe-table --table-name "${REPLICATED}" --region "${REGION}" >/dev/null 2>&1; then
    DENY_READY=1
    break
  fi
  sleep 5
done
[ -n "${DENY_READY}" ] || { echo "FAIL: Phase 7e premise: the policy of ${DENY_ROLE} never bound (last answer: ${DENY_PROBE})" >&2; exit 1; }
CDKD_TEST_UPDATE=min5,tag,declare,remove-mode,replicated,switch,no-index as_deny_role deploy_modes >"${LOG_DIR}/phase7e.log" 2>&1 ||
  { tail -40 "${LOG_DIR}/phase7e.log" >&2; echo "FAIL: Phase 7e: the deploy failed" >&2; exit 1; }
for r in "${REGION}" "${REPLICA_REGION}"; do
  assert_target "Phase 7e: the refused deploy" "${REPLICATED}/index/gsi" "3 6" "${r}"
done
CDKD_TEST_UPDATE=min5,tag,declare,remove-mode,replicated,switch,no-index deploy_modes
for r in "${REGION}" "${REPLICA_REGION}"; do
  assert_target "Phase 7e: the next deploy" "${REPLICATED}/index/gsi" "None" "${r}"
  assert_target "Phase 7e: the next deploy" "${REPLICATED}" "3 6" "${r}"
done
echo "==> Phase 7f: an index is added to a replicated table, with its own read in the other region"
CDKD_TEST_UPDATE=min5,tag,declare,remove-mode,replicated,switch,index-read6 deploy_modes
assert_switched "Phase 7f" 6
echo "==> Phase 7g: a replica deleted by hand is taken out of the template"
aws dynamodb update-table --table-name "${REPLICATED}" --region "${REGION}" \
  --replica-updates "Delete={RegionName=${REPLICA_REGION}}" >/dev/null
aws dynamodb wait table-not-exists --table-name "${REPLICATED}" --region "${REPLICA_REGION}"
CDKD_TEST_UPDATE=min5,tag,declare,remove-mode,replicated,switch,no-index,one-region deploy_modes >"${LOG_DIR}/phase7g.log" 2>&1 ||
  { tail -40 "${LOG_DIR}/phase7g.log" >&2; echo "FAIL: Phase 7g: the deploy failed" >&2; exit 1; }
assert_log "Phase 7g" "${LOG_DIR}/phase7g.log" "has no replica to delete"
# Like CloudFormation, cdkd leaves the targets of a replica somebody else deleted.
drop_targets "${REPLICATED}" "${REPLICA_REGION}"
assert_no_targets "Phase 7g" "${REPLICATED}" "${REPLICA_REGION}"
echo "==> Phase 7h: one deploy adds the region and an index with its own read there"
CDKD_TEST_UPDATE=min5,tag,declare,remove-mode,replicated,switch,index-read6 deploy_modes
assert_switched "Phase 7h" 6
echo "==> Phase 7i: AWS refuses to remove the targets of an index, and the next command is the destroy"
assume_deny_role "Phase 7i"
CDKD_TEST_UPDATE=min5,tag,declare,remove-mode,replicated,switch,no-index as_deny_role deploy_modes >"${LOG_DIR}/phase7i.log" 2>&1 ||
  { tail -40 "${LOG_DIR}/phase7i.log" >&2; echo "FAIL: Phase 7i: the deploy failed" >&2; exit 1; }
delete_deny_role
for _ in $(seq 1 12); do
  if gone_probe aws iam get-role --role-name "${DENY_ROLE}"; then break; fi
  sleep 5
done
assert_gone "Phase 7i: role ${DENY_ROLE} remains" aws iam get-role --role-name "${DENY_ROLE}"
DENY_ROLE_CREATED=""
for r in "${REGION}" "${REPLICA_REGION}"; do
  assert_target "Phase 7i: the refused deploy" "${REPLICATED}/index/gsi" "3 6" "${r}"
done
# A destroy finds the targets of an index the table still has without the record.
INDEXES="$(aws dynamodb describe-table --table-name "${REPLICATED}" --region "${REGION}" \
  --query 'length(Table.GlobalSecondaryIndexes || `[]`)' --output text)"
[ "${INDEXES}" = "0" ] || { echo "FAIL: Phase 7i premise: ${REPLICATED} still has ${INDEXES} index(es)" >&2; exit 1; }

echo "==> Phase 8: destroy"
CDKD_TEST_UPDATE=min5,tag,declare,remove-mode,replicated,switch,no-index node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
aws dynamodb wait table-not-exists --table-name "${REPLICATED}" --region "${REPLICA_REGION}"
assert_gone "replica of ${REPLICATED} remains" aws dynamodb describe-table --table-name "${REPLICATED}" --region "${REPLICA_REGION}"
for t in "${SCALED}" "${ONDEMAND}" "${REPLICATED}"; do
  aws dynamodb wait table-not-exists --table-name "${t}" --region "${REGION}"
  assert_gone "table ${t} remains" aws dynamodb describe-table --table-name "${t}" --region "${REGION}"
  for r in "${REGION}" "${REPLICA_REGION}"; do
    assert_no_targets "Phase 8" "${t}" "${r}"
  done
done
assert_gone "state remains" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
trap - EXIT INT TERM
rm -rf "${LOG_DIR}"
echo ""
echo "[verify] PASS — a GlobalTable with no BillingMode is PROVISIONED"
