#!/usr/bin/env bash
# Each delete must be refused: instances and ProtectConfig by an out-of-band dependent, the ASG by
# its own protection, since the deny role blocks cdkd's flip.

set -euo pipefail

# The `aws` first-arg guard stops a shell "command not found" from matching the not-found pattern
# and passing silently.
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

STACK="CdkdRemoveProtectionCompensationExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
PC_TYPE="AWS::SMSVOICE::ProtectConfiguration"
DESTROY_LOG="compensation-destroy.log"
CS_NAME="cdkd-rp-comp-$(date +%s)-$$"
DENY_ROLE="cdkd-rp-comp-asg-deny-$(date +%s)-$$"
DENY_POLICY_NAME="cdkd-rp-comp-asg-deny"
# Must match the fixture stack's literal launch template name.
LT_NAME="cdkd-rp-comp-asg-lt"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

# Sweep by LITERAL tag/prefix only, so an empty variable cannot widen it.
detach_dependents() {
  (
    set +eu
    ids="$(aws ec2 describe-instances --region "${REGION}" \
      --filters 'Name=tag:cdkd-integ,Values=rp-compensation' \
        'Name=instance-state-name,Values=pending,running,stopping,stopped' \
      --query 'Reservations[].Instances[].InstanceId' --output text 2>/dev/null)"
    for iid in ${ids}; do
      [ "${iid}" = "None" ] && continue
      aws ec2 modify-instance-attribute --region "${REGION}" --instance-id "${iid}" \
        --no-disable-api-stop >/dev/null 2>&1
    done
  )
  (
    set +eu
    rows="$(aws pinpoint-sms-voice-v2 describe-configuration-sets --region "${REGION}" \
      --query "ConfigurationSets[?starts_with(ConfigurationSetName, 'cdkd-rp-comp-')].[ConfigurationSetName,ProtectConfigurationId]" \
      --output text 2>/dev/null)"
    printf '%s\n' "${rows}" | while read -r cs pid; do
      [ -z "${cs}" ] && continue
      if [ -n "${pid}" ] && [ "${pid}" != "None" ]; then
        aws pinpoint-sms-voice-v2 disassociate-protect-configuration --region "${REGION}" \
          --protect-configuration-id "${pid}" --configuration-set-name "${cs}" >/dev/null 2>&1
      fi
      if aws pinpoint-sms-voice-v2 delete-configuration-set --region "${REGION}" \
        --configuration-set-name "${cs}" >/dev/null 2>&1; then
        echo "    deleted configuration set ${cs}"
      else
        echo "    WARN: could not delete configuration set ${cs}; delete it by hand" >&2
      fi
    done
  )
}

delete_deny_roles() {
  (
    set +eu
    roles="$(aws iam list-roles \
      --query "Roles[?starts_with(RoleName, 'cdkd-rp-comp-asg-deny-')].RoleName" --output text 2>/dev/null)"
    for r in ${roles}; do
      [ "${r}" = "None" ] && continue
      aws iam delete-role-policy --role-name "${r}" --policy-name "${DENY_POLICY_NAME}" >/dev/null 2>&1
      if aws iam delete-role --role-name "${r}" >/dev/null 2>&1; then
        echo "    deleted deny role ${r}"
      else
        echo "    WARN: could not delete role ${r}; delete it by hand" >&2
      fi
    done
  )
}

# A failed listing must return non-zero, never an empty list that reads as "no new events".
deployment_event_keys() {
  local listed
  listed="$(aws s3api list-objects-v2 --bucket "${STATE_BUCKET}" \
    --prefix "cdkd/${STACK}/${REGION}/deployments/" --output json)" || return 1
  printf '%s' "${listed}" | jq -r '.Contents // [] | .[].Key | select(endswith(".jsonl"))' | LC_ALL=C sort
}

# On FAIL print only the id and message length: AWS text may name accounts, roles or sessions.
assert_failed_event_redacted() { # usage: assert_failed_event_redacted <logical id> <prefix> [class-only]
  local lid="$1" prefix="$2" class_only="${3:-}" msg events
  # Take the last event's whole message (`-s`), not the last line: messages can be multi-line.
  msg="$(jq -rs --arg l "${lid}" \
    'map(select(.logicalId == $l and .error.message != null)) | last | .error.message // empty' \
    "${DESTROY_LOG}.failed")"
  if [ -z "${msg}" ]; then
    echo "FAIL: Phase 2 persisted no RESOURCE_FAILED event with an error message for ${lid} (the #2319 checks would pass for free)" >&2
    exit 1
  fi
  if ! grep -qF -- "${prefix}: " <<<"${msg}"; then
    echo "FAIL: ${lid}'s RESOURCE_FAILED message does not carry '${prefix}: ' (#2319); ${#msg} chars" >&2
    exit 1
  fi
  if [ -n "${class_only}" ] && ! printf '%s' "${msg}" \
      | grep -qE -- "${prefix}: [A-Za-z0-9.]+\. Re-run with --verbose for AWS's own message\."; then
    echo "FAIL: ${lid}'s RESOURCE_FAILED message is not '${prefix}: <ErrorClass>. Re-run with --verbose for AWS's own message.' (#2319); ${#msg} chars" >&2
    exit 1
  fi
  # Here-string, not a pipe: an early `grep -q` exit can SIGPIPE `jq`, which `pipefail` turns into
  # a false "no".
  events="$(jq -c --arg l "${lid}" 'select(.logicalId == $l)' "${DESTROY_LOG}.failed")"
  if grep -qF -- "${ACCOUNT_ID}" <<<"${events}"; then
    echo "FAIL: ${lid}'s RESOURCE_FAILED event quotes AWS's text, with this account's id (#2319); ${#msg} chars" >&2
    exit 1
  fi
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  delete_deny_roles
  # Dependents FIRST: while attached they refuse the deletes below.
  detach_dependents
  if [ -f "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" \
      --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --remove-protection --yes >/dev/null 2>&1
  fi
  # Auto Scaling groups BEFORE instances: a live group replaces a terminated instance.
  ( set +eu
    names="$(aws autoscaling describe-auto-scaling-groups --region "${REGION}" \
      --filters 'Name=tag:cdkd-integ,Values=rp-compensation-asg' \
      --query 'AutoScalingGroups[].AutoScalingGroupName' --output text 2>/dev/null)"
    for g in ${names}; do
      [ "${g}" = "None" ] && continue
      aws autoscaling update-auto-scaling-group --region "${REGION}" --auto-scaling-group-name "${g}" \
        --deletion-protection none >/dev/null 2>&1
      gids="$(aws autoscaling describe-auto-scaling-groups --region "${REGION}" \
        --auto-scaling-group-names "${g}" --query 'AutoScalingGroups[0].Instances[].InstanceId' \
        --output text 2>/dev/null)"
      for iid in ${gids}; do
        [ "${iid}" = "None" ] && continue
        aws ec2 modify-instance-attribute --region "${REGION}" --instance-id "${iid}" \
          --no-disable-api-termination >/dev/null 2>&1
      done
      if aws autoscaling delete-auto-scaling-group --region "${REGION}" \
        --auto-scaling-group-name "${g}" --force-delete >/dev/null 2>&1; then
        echo "    deleting leftover Auto Scaling group ${g}"
      else
        echo "    WARN: could not delete leftover Auto Scaling group ${g}; delete it by hand" >&2
      fi
    done
  )
  ( set +eu
    ids="$(aws ec2 describe-instances --region "${REGION}" \
      --filters 'Name=tag:cdkd-integ,Values=rp-compensation,rp-compensation-asg' \
        'Name=instance-state-name,Values=pending,running,stopping,stopped' \
      --query 'Reservations[].Instances[].InstanceId' --output text 2>/dev/null)"
    for iid in ${ids}; do
      [ "${iid}" = "None" ] && continue
      # Both protection attributes are eventually consistent, so retry the terminate.
      done_ok=""
      for _ in 1 2 3 4 5 6; do
        aws ec2 modify-instance-attribute --region "${REGION}" --instance-id "${iid}" \
          --no-disable-api-stop >/dev/null 2>&1
        aws ec2 modify-instance-attribute --region "${REGION}" --instance-id "${iid}" \
          --no-disable-api-termination >/dev/null 2>&1
        sleep 5
        if aws ec2 terminate-instances --region "${REGION}" --instance-ids "${iid}" >/dev/null 2>&1; then
          done_ok=1
          break
        fi
      done
      if [ -n "${done_ok}" ]; then
        echo "    terminated leftover instance ${iid}"
      else
        echo "    WARN: could not terminate leftover instance ${iid}; terminate it by hand" >&2
      fi
    done
  )
  ( set +eu
    rows="$(aws pinpoint-sms-voice-v2 describe-protect-configurations --region "${REGION}" \
      --query 'ProtectConfigurations[].[ProtectConfigurationId,ProtectConfigurationArn]' --output text 2>/dev/null)"
    printf '%s\n' "${rows}" | while read -r pid parn; do
      [ -z "${pid}" ] && continue
      tagval="$(aws pinpoint-sms-voice-v2 list-tags-for-resource --resource-arn "${parn}" --region "${REGION}" \
        --query "Tags[?Key=='cdkd-integ'].Value | [0]" --output text 2>/dev/null)"
      [ "${tagval}" = "rp-compensation" ] || continue
      aws pinpoint-sms-voice-v2 update-protect-configuration --protect-configuration-id "${pid}" \
        --no-deletion-protection-enabled --region "${REGION}" >/dev/null 2>&1
      if aws pinpoint-sms-voice-v2 delete-protect-configuration --protect-configuration-id "${pid}" \
        --region "${REGION}" >/dev/null 2>&1; then
        echo "    deleted leftover ProtectConfiguration ${pid}"
      else
        echo "    WARN: could not delete leftover ProtectConfiguration ${pid}; delete it by hand" >&2
      fi
    done
  )
  if aws ec2 delete-launch-template --region "${REGION}" --launch-template-name "${LT_NAME}" >/dev/null 2>&1; then
    echo "    deleted leftover launch template ${LT_NAME}"
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  rm -f "${DESTROY_LOG}" "${DESTROY_LOG}.poll-err" "${DESTROY_LOG}.id-err" \
    "${DESTROY_LOG}.keys" "${DESTROY_LOG}.failed"
  set -eu
}

trap cleanup EXIT
# Drop the EXIT trap first, or the handler's `exit` runs cleanup a second time.
trap 'trap - EXIT; (exit 130); cleanup; exit 130' INT
trap 'trap - EXIT; (exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET env var is required" >&2
  exit 1
fi

if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: local binary not built at ${LOCAL_DIST} — run 'vp run build' from repo root first" >&2
  exit 1
fi

AZS="$(aws ec2 describe-instance-type-offerings --region "${REGION}" --location-type availability-zone \
  --filters Name=instance-type,Values=t3.nano --query 'InstanceTypeOfferings[].Location' --output text)"
CDKD_INTEG_SUBNET_ID=""
for az in ${AZS}; do
  sid="$(aws ec2 describe-subnets --region "${REGION}" \
    --filters Name=default-for-az,Values=true "Name=availability-zone,Values=${az}" \
    --query 'Subnets[0].SubnetId' --output text)"
  if [ -n "${sid}" ] && [ "${sid}" != "None" ]; then
    CDKD_INTEG_SUBNET_ID="${sid}"
    break
  fi
done
if [ -z "${CDKD_INTEG_SUBNET_ID}" ]; then
  echo "FAIL: precondition — no default-VPC subnet in ${REGION} in an AZ offering t3.nano" >&2
  exit 1
fi
export CDKD_INTEG_SUBNET_ID
echo "==> Using default-VPC subnet ${CDKD_INTEG_SUBNET_ID}"

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  npm install
fi

echo "==> Pre-run cleanup"
cleanup

STATE_JSON=""
read_state() {
  STATE_JSON="$(node "${LOCAL_DIST}" state show "${STACK}" --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" --json)"
}
state_field() {
  printf '%s' "${STATE_JSON}" \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const r=JSON.parse(s).state.resources[process.argv[1]];process.stdout.write(r&&r[process.argv[2]]!=null?String(r[process.argv[2]]):"")})' "$1" "$2"
}
instance_state() {
  aws ec2 describe-instances --region "${REGION}" --instance-ids "$1" \
    --query 'Reservations[0].Instances[0].State.Name' --output text
}
instance_attr() {
  local field
  case "$2" in
    disableApiTermination) field="DisableApiTermination" ;;
    disableApiStop) field="DisableApiStop" ;;
    *) echo "FAIL: instance_attr: unknown attribute $2" >&2; exit 1 ;;
  esac
  aws ec2 describe-instance-attribute --region "${REGION}" --instance-id "$1" \
    --attribute "$2" --query "${field}.Value" --output text
}
wait_instance_attr() {
  local v=""
  for _ in $(seq 1 24); do
    v="$(instance_attr "$1" "$2" 2>&1)" || v="<read failed: ${v}>"
    [ "${v}" = "$3" ] && return 0
    sleep 5
  done
  echo "FAIL: $1 $2 still reads '${v}', not $3" >&2
  exit 1
}
pc_guard() {
  aws cloudcontrol get-resource --region "${REGION}" --type-name "${PC_TYPE}" --identifier "$1" \
    --query 'ResourceDescription.Properties' --output text \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const p=JSON.parse(s);process.stdout.write(String(p.DeletionProtectionEnabled))})'
}

echo "==> Phase 1: deploy (every guard ON from creation)"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

read_state
SDK_ID="$(state_field SdkInstance physicalId)"
CC_ID="$(state_field CcInstance physicalId)"
PC_ID="$(state_field ProtectConfig physicalId)"
ASG_NAME="$(state_field ProtectedAsg physicalId)"
if [ -z "${SDK_ID}" ] || [ -z "${CC_ID}" ] || [ -z "${PC_ID}" ] || [ -z "${ASG_NAME}" ]; then
  echo "FAIL: missing physicalId in state (sdk='${SDK_ID}' cc='${CC_ID}' pc='${PC_ID}' asg='${ASG_NAME}')" >&2
  exit 1
fi
echo "    sdkInstance=${SDK_ID} ccInstance=${CC_ID} protectConfig=${PC_ID} asg=${ASG_NAME}"

SDK_ROUTE="$(state_field SdkInstance provisionedBy)"
CC_ROUTE="$(state_field CcInstance provisionedBy)"
PC_ROUTE="$(state_field ProtectConfig provisionedBy)"
if [ "${SDK_ROUTE}" = "cc-api" ]; then
  echo "FAIL: SdkInstance was provisioned via Cloud Control; an SDK-unwired property crept in" >&2
  exit 1
fi
if [ "${CC_ROUTE}" != "cc-api" ] || [ "${PC_ROUTE}" != "cc-api" ]; then
  echo "FAIL: expected CcInstance and ProtectConfig provisionedBy=cc-api (got '${CC_ROUTE}' / '${PC_ROUTE}')" >&2
  exit 1
fi
echo "    routes: SdkInstance=sdk CcInstance=cc-api ProtectConfig=cc-api"

for iid in "${SDK_ID}" "${CC_ID}"; do
  g="$(instance_attr "${iid}" disableApiTermination)"
  if [ "${g}" != "True" ]; then
    echo "FAIL: precondition — ${iid} DisableApiTermination is '${g}', not True" >&2
    exit 1
  fi
done
g="$(pc_guard "${PC_ID}")"
if [ "${g}" != "true" ]; then
  echo "FAIL: precondition — ${PC_ID} DeletionProtectionEnabled is '${g}', not true" >&2
  exit 1
fi

ASG_IID=""
asg_poll_err=""
for _ in $(seq 1 60); do
  if ASG_IID="$(aws autoscaling describe-auto-scaling-groups --region "${REGION}" \
    --auto-scaling-group-names "${ASG_NAME}" --query 'AutoScalingGroups[0].Instances[0].InstanceId' \
    --output text 2>"${DESTROY_LOG}.poll-err")"; then
    asg_poll_err=""
    if [ -n "${ASG_IID}" ] && [ "${ASG_IID}" != "None" ]; then
      break
    fi
  else
    asg_poll_err="$(cat "${DESTROY_LOG}.poll-err")"
  fi
  ASG_IID=""
  sleep 5
done
rm -f "${DESTROY_LOG}.poll-err"
if [ -z "${ASG_IID}" ]; then
  echo "FAIL: precondition — ${ASG_NAME} launched no instance within 5 minutes${asg_poll_err:+ (last describe failure: ${asg_poll_err})}" >&2
  exit 1
fi
wait_instance_attr "${ASG_IID}" disableApiTermination True
ASG_DP="$(aws autoscaling describe-auto-scaling-groups --region "${REGION}" \
  --auto-scaling-group-names "${ASG_NAME}" --query 'AutoScalingGroups[0].DeletionProtection' --output text)"
if [ "${ASG_DP}" != "prevent-all-deletion" ]; then
  echo "FAIL: precondition — ${ASG_NAME} DeletionProtection is '${ASG_DP}', not prevent-all-deletion" >&2
  exit 1
fi
echo "    asgInstance=${ASG_IID}"
echo "    every guard is ON"

echo "==> Phase 1b: attach the out-of-band dependents"
for iid in "${SDK_ID}" "${CC_ID}"; do
  aws ec2 modify-instance-attribute --region "${REGION}" --instance-id "${iid}" --disable-api-stop
  wait_instance_attr "${iid}" disableApiStop True
done
echo "    stop protection ON for both instances"
aws pinpoint-sms-voice-v2 create-configuration-set --region "${REGION}" \
  --configuration-set-name "${CS_NAME}" --tags Key=cdkd-integ,Value=rp-compensation >/dev/null
aws pinpoint-sms-voice-v2 associate-protect-configuration --region "${REGION}" \
  --protect-configuration-id "${PC_ID}" --configuration-set-name "${CS_NAME}" >/dev/null
ASSOCIATED_PC="$(aws pinpoint-sms-voice-v2 describe-configuration-sets --region "${REGION}" \
  --configuration-set-names "${CS_NAME}" --query 'ConfigurationSets[0].ProtectConfigurationId' --output text)"
if [ "${ASSOCIATED_PC}" != "${PC_ID}" ]; then
  echo "FAIL: precondition — configuration set ${CS_NAME} reads protect configuration '${ASSOCIATED_PC}', not ${PC_ID}; the association that must refuse the delete is not in place" >&2
  exit 1
fi
echo "    configuration set ${CS_NAME} associated with ${PC_ID}"

echo "==> Phase 1c: a role that may not call UpdateAutoScalingGroup on ${ASG_NAME}"
ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
CALLER_USERID="$(aws sts get-caller-identity --query UserId --output text)"
ASG_ARN="$(aws autoscaling describe-auto-scaling-groups --region "${REGION}" \
  --auto-scaling-group-names "${ASG_NAME}" --query 'AutoScalingGroups[0].AutoScalingGroupARN' --output text)"
if [ -z "${ACCOUNT_ID}" ] || [ -z "${CALLER_USERID}" ] || [ -z "${ASG_ARN}" ] || [ "${ASG_ARN}" = "None" ]; then
  echo "FAIL: precondition — account '${ACCOUNT_ID}', caller '${CALLER_USERID}' or group ARN '${ASG_ARN}' is empty" >&2
  exit 1
fi
TRUST="$(node -e 'process.stdout.write(JSON.stringify({Version:"2012-10-17",Statement:[{Effect:"Allow",Principal:{AWS:`arn:aws:iam::${process.argv[1]}:root`},Action:"sts:AssumeRole",Condition:{StringEquals:{"aws:userid":process.argv[2]}}}]}))' "${ACCOUNT_ID}" "${CALLER_USERID}")"
# Never `Allow *`: the caller can assume this role, which could then hand it more than the caller
# has (IAM included).
DENY_POLICY="$(node -e 'const [arn,bucket]=process.argv.slice(1);process.stdout.write(JSON.stringify({Version:"2012-10-17",Statement:[{Effect:"Allow",Action:"s3:*",Resource:[`arn:aws:s3:::${bucket}`,`arn:aws:s3:::${bucket}/*`]},{Effect:"Allow",Action:["ec2:*","autoscaling:*","cloudformation:*","sms-voice:*","ssm:GetParameter","ssm:GetParameters","kms:Decrypt","kms:GenerateDataKey","sts:GetCallerIdentity"],Resource:"*"},{Effect:"Deny",Action:"autoscaling:UpdateAutoScalingGroup",Resource:arn}]}))' "${ASG_ARN}" "${STATE_BUCKET}")"
aws iam create-role --role-name "${DENY_ROLE}" --assume-role-policy-document "${TRUST}" \
  --tags Key=cdkd-integ,Value=rp-compensation-asg >/dev/null
aws iam put-role-policy --role-name "${DENY_ROLE}" --policy-name "${DENY_POLICY_NAME}" \
  --policy-document "${DENY_POLICY}"
DENY_CREDS=""
for _ in $(seq 1 24); do
  if DENY_CREDS="$(aws sts assume-role --role-arn "arn:aws:iam::${ACCOUNT_ID}:role/${DENY_ROLE}" \
    --role-session-name cdkd-rp-comp-asg \
    --query 'Credentials.[AccessKeyId,SecretAccessKey,SessionToken]' --output text 2>/dev/null)"; then
    break
  fi
  DENY_CREDS=""
  sleep 5
done
if [ -z "${DENY_CREDS}" ]; then
  echo "FAIL: precondition — could not assume ${DENY_ROLE} within 2 minutes" >&2
  exit 1
fi
# Not a here-string: bash 3.2 backs it with a temp file, and these are live credentials.
read -r DENY_AK DENY_SK DENY_ST < <(printf '%s\n' "${DENY_CREDS}")
unset DENY_CREDS
# A profile in the environment would win over the key variables in the SDK credential chain, so
# drop it.
as_deny_role() {
  env -u AWS_PROFILE -u AWS_DEFAULT_PROFILE \
    AWS_ACCESS_KEY_ID="${DENY_AK}" AWS_SECRET_ACCESS_KEY="${DENY_SK}" AWS_SESSION_TOKEN="${DENY_ST}" "$@"
}
# Credentials for a seconds-old role can be refused (`InvalidClientTokenId`), so poll.
DENY_ARN=""
deny_id_err=""
for _ in $(seq 1 24); do
  if DENY_ARN="$(as_deny_role aws sts get-caller-identity --query Arn --output text 2>"${DESTROY_LOG}.id-err")"; then
    break
  fi
  DENY_ARN=""
  deny_id_err="$(cat "${DESTROY_LOG}.id-err" 2>/dev/null || true)"
  sleep 5
done
rm -f "${DESTROY_LOG}.id-err"
if [ -z "${DENY_ARN}" ]; then
  echo "FAIL: precondition — STS never accepted ${DENY_ROLE}'s credentials within 2 minutes (last answer: ${deny_id_err})" >&2
  exit 1
fi
case "${DENY_ARN}" in
  *":assumed-role/${DENY_ROLE}/"*) ;;
  *)
    echo "FAIL: precondition — the deny-role commands run as '${DENY_ARN}', not ${DENY_ROLE}" >&2
    exit 1
    ;;
esac
# Need two EXPLICIT denies in a row (IAM is eventually consistent; implicit denies don't count)
# and the allow in force too.
denied=0
ready=0
probe_out=""
for _ in $(seq 1 36); do
  if probe_out="$(as_deny_role aws autoscaling update-auto-scaling-group --region "${REGION}" \
    --auto-scaling-group-name "${ASG_NAME}" --deletion-protection prevent-all-deletion 2>&1)"; then
    denied=0
  elif grep -qi 'explicit deny' <<<"${probe_out}"; then
    denied=$((denied + 1))
    if [ "${denied}" -ge 2 ] && as_deny_role aws s3api head-object --bucket "${STATE_BUCKET}" \
      --key "${STATE_KEY}" >/dev/null 2>&1; then
      ready=1
      break
    fi
  else
    denied=0
  fi
  sleep 5
done
if [ "${ready}" -ne 1 ]; then
  echo "FAIL: precondition — after 3 minutes ${DENY_ROLE} is not both explicitly denied UpdateAutoScalingGroup (${denied} consecutive) and able to read the state file (last update answer: ${probe_out})" >&2
  exit 1
fi
echo "    ${DENY_ROLE} is denied UpdateAutoScalingGroup on ${ASG_NAME}"

echo "==> Phase 2: destroy --remove-protection as ${DENY_ROLE}, against out-of-band dependents (expect non-zero)"
if ! deployment_event_keys > "${DESTROY_LOG}.keys"; then
  echo "FAIL: could not list s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/deployments/ before Phase 2's destroy" >&2
  exit 1
fi
set +e
as_deny_role node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --force --remove-protection > "${DESTROY_LOG}" 2>&1
rc=$?
set -e
# ConsoleLogger colours even without a TTY; strip ANSI before grepping.
LOG="$(sed $'s/\x1b\\[[0-9;]*m//g' "${DESTROY_LOG}")"

if [ "${rc}" -eq 0 ]; then
  echo "FAIL: the compensation destroy succeeded; an out-of-band dependent did not hold a delete back" >&2
  tail -40 "${DESTROY_LOG}" >&2
  exit 1
fi
echo "    destroy exited ${rc} as expected"

if ! NEW_EVENT_KEYS="$(deployment_event_keys | LC_ALL=C comm -13 "${DESTROY_LOG}.keys" -)"; then
  echo "FAIL: could not list s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/deployments/ after Phase 2's destroy" >&2
  exit 1
fi
: > "${DESTROY_LOG}.failed"
while IFS= read -r event_key || [ -n "${event_key}" ]; do
  [ -n "${event_key}" ] || continue
  aws s3 cp "s3://${STATE_BUCKET}/${event_key}" - --quiet \
    | jq -c 'select(.eventType == "RESOURCE_FAILED" and (.logicalId == "SdkInstance" or .logicalId == "ProtectedAsg"))' \
    >> "${DESTROY_LOG}.failed"
done <<< "${NEW_EVENT_KEYS}"
assert_failed_event_redacted SdkInstance "Failed to terminate EC2 Instance SdkInstance" class-only
assert_failed_event_redacted ProtectedAsg "Failed to delete AutoScalingGroup ProtectedAsg"
rm -f "${DESTROY_LOG}.failed" "${DESTROY_LOG}.keys"
echo "    the SdkInstance and ProtectedAsg RESOURCE_FAILED events carry no account id"

for iid in "${SDK_ID}" "${CC_ID}" "${ASG_IID}"; do
  st="$(instance_state "${iid}")"
  case "${st}" in
    pending|running|stopping|stopped) ;;
    *)
      echo "FAIL: ${iid} is '${st}': the terminate went through despite stop protection / the group's deletion protection" >&2
      exit 1
      ;;
  esac
done
ASG_LEFT="$(aws autoscaling describe-auto-scaling-groups --region "${REGION}" \
  --auto-scaling-group-names "${ASG_NAME}" --query 'length(AutoScalingGroups)' --output text)"
if [ "${ASG_LEFT}" != "1" ]; then
  echo "FAIL: Auto Scaling group ${ASG_NAME} was deleted despite its deletion protection (the deny on its flip did not hold)" >&2
  exit 1
fi
if gone_probe aws cloudcontrol get-resource --region "${REGION}" --type-name "${PC_TYPE}" --identifier "${PC_ID}"; then
  echo "FAIL: ProtectConfiguration ${PC_ID} was deleted despite its associated configuration set" >&2
  exit 1
fi
echo "    all four resources are still live"

assert_compensated() { # usage: assert_compensated <lead> <full needle> <failure marker>
  local lead="$1" needle="$2" failure="$3"
  if ! grep -qF -- "${failure}" <<<"${LOG}"; then
    echo "FAIL: the destroy output lacks '${failure}' -- the delete did not fail the way this arm needs" >&2
    tail -40 <<<"${LOG}" >&2
    exit 1
  fi
  if grep -qF -- "${needle}" <<<"${LOG}"; then
    return 0
  fi
  # No `-q` on the second grep: an early exit can SIGPIPE the first, which `pipefail` turns into a
  # false "no".
  if grep -F -- "${lead}" <<<"${LOG}" | grep -F -- "cannot tell whether AWS had started deleting" >/dev/null; then
    echo "FAIL: cdkd STOOD DOWN for '${lead}' (it judged the delete may already be running), so this run never reached a plain refusal:" >&2
    grep -F -- "${lead}" <<<"${LOG}" >&2
    exit 1
  fi
  if grep -qF -- "${lead}" <<<"${LOG}"; then
    echo "FAIL: a compensation line for '${lead}' is present but does not read '${needle}' -- wording drift or a failed re-enable:" >&2
    grep -F -- "${lead}" <<<"${LOG}" >&2
    exit 1
  fi
  echo "FAIL: no compensation line for '${lead}': the guard cdkd turned off was not put back (issue #2204)" >&2
  grep -iE 'protection|refus|fail' <<<"${LOG}" | tail -20 >&2
  exit 1
}
assert_compensated \
  "EC2 Instance SdkInstance: " \
  "EC2 Instance SdkInstance: the delete failed after --remove-protection had turned DisableApiTermination off, so it was re-enabled on ${SDK_ID}." \
  "Failed to terminate EC2 Instance SdkInstance"
assert_compensated \
  "EC2 Instance CcInstance: " \
  "EC2 Instance CcInstance: the delete failed after --remove-protection had turned DisableApiTermination off, so it was re-enabled on ${CC_ID}." \
  "DELETE failed for CcInstance"
assert_compensated \
  "${PC_TYPE} ProtectConfig: " \
  "${PC_TYPE} ProtectConfig: the delete failed after --remove-protection had turned DeletionProtectionEnabled off, so it was re-enabled on ${PC_ID}." \
  "DELETE failed for ProtectConfig"
assert_compensated \
  "EC2 Instance launched by AutoScalingGroup ProtectedAsg: " \
  "EC2 Instance launched by AutoScalingGroup ProtectedAsg: the delete failed after --remove-protection had turned DisableApiTermination off, so it was re-enabled on ${ASG_IID}." \
  "Failed to delete AutoScalingGroup ProtectedAsg"
echo "    cdkd re-enabled every guard it had turned off"

for iid in "${SDK_ID}" "${CC_ID}" "${ASG_IID}"; do
  wait_instance_attr "${iid}" disableApiTermination True
done
g="$(pc_guard "${PC_ID}")"
if [ "${g}" != "true" ]; then
  echo "FAIL: ${PC_ID} DeletionProtectionEnabled is '${g}' after the failed destroy, not true" >&2
  exit 1
fi
echo "    every guard reads ON"
aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" >/dev/null
echo "    cdkd state retained after the failed destroy"

echo "==> Phase 3: delete the deny role, detach the dependents, then destroy --remove-protection (expect exit 0)"
delete_deny_roles
detach_dependents
for iid in "${SDK_ID}" "${CC_ID}"; do
  wait_instance_attr "${iid}" disableApiStop False
done
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --force --remove-protection

for iid in "${SDK_ID}" "${CC_ID}" "${ASG_IID}"; do
  if gone_probe aws ec2 describe-instances --region "${REGION}" --instance-ids "${iid}"; then
    st="terminated"
  else
    st="$(instance_state "${iid}")"
  fi
  case "${st}" in
    shutting-down|terminated) echo "    ${iid}: ${st}" ;;
    *)
      echo "FAIL: ${iid} is '${st}' after the destroy, not terminating" >&2
      exit 1
      ;;
  esac
done
ASG_LEFT="$(aws autoscaling describe-auto-scaling-groups --region "${REGION}" \
  --auto-scaling-group-names "${ASG_NAME}" --query 'length(AutoScalingGroups)' --output text)"
if [ "${ASG_LEFT}" != "0" ]; then
  echo "FAIL: Auto Scaling group ${ASG_NAME} still exists after destroy" >&2
  exit 1
fi
assert_gone "deny role ${DENY_ROLE} still exists after phase 3's delete" \
  aws iam get-role --role-name "${DENY_ROLE}"
assert_gone "launch template ${LT_NAME} still exists after destroy" \
  aws ec2 describe-launch-templates --region "${REGION}" --launch-template-names "${LT_NAME}"
assert_gone "ProtectConfiguration ${PC_ID} still exists after destroy" \
  aws cloudcontrol get-resource --region "${REGION}" --type-name "${PC_TYPE}" --identifier "${PC_ID}"
assert_gone "configuration set ${CS_NAME} still exists after detach" \
  aws pinpoint-sms-voice-v2 describe-configuration-sets --region "${REGION}" --configuration-set-names "${CS_NAME}"
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    every resource, the configuration set, the deny role and the state file are gone"

trap - EXIT INT TERM
rm -f "${DESTROY_LOG}"
echo "[verify] PASS — --remove-protection compensation (EC2 SDK route, EC2 Cloud Control route, Cloud Control registry type, Auto Scaling group instance), all 3 phases passed"
