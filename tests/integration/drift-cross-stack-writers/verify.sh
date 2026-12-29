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
PROD="CdkdDriftCrossStackWritersProd"
CONS="CdkdDriftCrossStackWritersCons"
QUEUE="CdkdDriftCrossStackWritersQueue"
REGION="${AWS_REGION:-us-east-1}"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
PROD_PREFIX="$(s3_stack_prefix "${PROD}" "${REGION}")"
CONS_PREFIX="$(s3_stack_prefix "${CONS}" "${REGION}")"
QUEUE_PREFIX="$(s3_stack_prefix "${QUEUE}" "${REGION}")"
ROGUE_POLICY="cdkd-integ-8605-rogue"
RULE_SECRET=""
RULE_CIDR=""
CLEANED_UP=0
cleanup() {
  [ "${CLEANED_UP}" = 1 ] && return 0
  CLEANED_UP=1
  (
    set +eu
    if [ -f "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
      if [ -n "${ROLE:-}" ]; then
        aws iam delete-role-policy --role-name "${ROLE}" --policy-name "${ROGUE_POLICY}" >/dev/null 2>&1
      fi
      CDKD_TEST_UPDATE=prod,cons,secret,prod2 node "${LOCAL_DIST}" destroy "${CONS}" "${PROD}" "${QUEUE}" \
        --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --force
      for s in "${CONS}" "${PROD}" "${QUEUE}"; do
        node "${LOCAL_DIST}" state destroy "${s}" \
          --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes
        s3_purge_prefix_versions "${STATE_BUCKET}" "$(s3_stack_prefix "${s}" "${REGION}")" noncurrent || true
      done
    fi
    if [ -n "${RULE_SECRET:-}" ]; then
      aws secretsmanager delete-secret --secret-id "${RULE_SECRET}" --region "${REGION}" \
        --force-delete-without-recovery >/dev/null 2>&1
    fi
    :
  )
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -n "${STATE_BUCKET:-}" ] || { echo "FAIL: STATE_BUCKET is required" >&2; exit 1; }
[ -f "${LOCAL_DIST}" ] || { echo "FAIL: run vp run build first" >&2; exit 1; }
if [ ! -d node_modules ]; then pnpm install --ignore-workspace --prefer-offline; fi

cdkd() { node "${LOCAL_DIST}" "$@" --state-bucket "${STATE_BUCKET}" --region "${REGION}"; }
state_json() { # stack
  aws s3 cp "s3://${STATE_BUCKET}/cdkd/$1/${REGION}/state.json" - --region "${REGION}" --only-show-errors
}
physical_id() { # stack construct-path
  state_json "$1" | jq -r --arg p "$1/$2" \
    '[.resources[] | select(.constructPath == $p) | .physicalId] | if length == 1 then .[0] else error("no single record for " + $p) end'
}
drifted_ids() { # stack
  local report rc=0
  report=$(cdkd drift "$1" --json) || rc=$?
  case "${rc}" in 0|1) ;; *) echo "FAIL: cdkd drift $1 exited ${rc}: ${report}" >&2; exit 1 ;; esac
  jq -r --arg stack "$1" '
    [.[] | select(.stack == $stack)] as $r |
    if ($r | length) != 1 then error("no single report for the stack") else
    ([$r[0].drifted[].logicalId] | sort | join(",")) + "|" +
    (($r[0].notCompared | length) + ($r[0].notSupported | length) | tostring) end
  ' <<<"${report}" || { echo "FAIL: unreadable drift report: ${report}" >&2; exit 1; }
}
expect_drift() { # stack, expected drifted_ids line, label
  local got
  got=$(drifted_ids "$1")
  [ "${got}" = "$2" ] || { echo "FAIL: $3: drift reported '${got}', expected '$2'" >&2; exit 1; }
  echo "    OK: $3"
}
ingress_ports() { # sorted inbound ports of the producer group
  aws ec2 describe-security-group-rules --region "${REGION}" --filters "Name=group-id,Values=${SG}" \
    --output json | jq -r '[.SecurityGroupRules[] | select(.IsEgress | not) | .FromPort] | sort | map(tostring) | join(",")'
}
inline_policies() { # sorted inline policy names of the producer role
  aws iam list-role-policies --role-name "${ROLE}" --output json | jq -r '.PolicyNames | sort | join(",")'
}
attached_names() {
  aws iam list-attached-role-policies --role-name "${ROLE}" --output json \
    | jq -r '[.AttachedPolicies[].PolicyArn] | sort | join(",")'
}
assert_no_value() { # label, text; never prints the value
  if grep -qF -- "${RULE_CIDR}" <<<"$2" || grep -qF -- "${RULE_CIDR%/32}" <<<"$2"; then
    echo "FAIL: $1 holds the secret address of the consumer's rule (#8941)" >&2
    exit 1
  fi
}
assert_versions_hold_no_value() { # label, prefix; scans every object version, never prints the value
  local rows key vid body scanned=0
  if ! rows="$(aws s3api list-object-versions --bucket "${STATE_BUCKET}" --prefix "$2" \
      --query 'Versions[].[Key,VersionId]' --output text)"; then
    echo "FAIL: $1: could not list the object versions under $2" >&2
    exit 1
  fi
  while IFS=$'\t' read -r key vid || [ -n "${key}" ]; do
    if [ -z "${key}" ] || [ -z "${vid}" ] || [ "${vid}" = "None" ]; then continue; fi
    if ! body="$(aws s3api get-object --bucket "${STATE_BUCKET}" --key "${key}" \
        --version-id "${vid}" /dev/stdout < /dev/null 2>/dev/null)"; then
      echo "FAIL: $1: could not read version ${vid} of ${key}" >&2
      exit 1
    fi
    assert_no_value "$1: version ${vid} of ${key}" "${body}"
    scanned=$((scanned + 1))
  done <<<"${rows}"
  [ "${scanned}" -gt 0 ] || { echo "FAIL: $1: no object version under $2" >&2; exit 1; }
  echo "    OK: $1: none of ${scanned} object versions holds the secret address"
}
run_withheld() { # label, cdkd args...; sets OUT, and prints it only with the value withheld
  local label="$1" rc=0
  shift
  OUT=$(cdkd "$@" 2>&1) || rc=$?
  sed "s|${RULE_CIDR%/32}|<withheld>|g" <<<"${OUT}"
  assert_no_value "the output of ${label}" "${OUT}"
  [ "${rc}" = 0 ] || { echo "FAIL: ${label} exited ${rc}" >&2; exit 1; }
}
consumer_actions() { # the consumer's inline policy document's actions, sorted
  aws iam get-role-policy --role-name "${ROLE}" --policy-name "${CONS_POLICY}" --output json \
    | jq -r '[.PolicyDocument.Statement[].Action] | flatten | sort | join(",")'
}

cleanup
CLEANED_UP=0

echo "==> Deploy the producer, then the consumer that writes into its role and group"
CDKD_TEST_UPDATE= cdkd deploy "${PROD}" --yes
CDKD_TEST_UPDATE= cdkd deploy "${CONS}" --yes
ROLE=$(physical_id "${PROD}" SharedRole/Resource)
SG=$(physical_id "${PROD}" AppSg/Resource)
CONS_POLICY=$(physical_id "${CONS}" ImportedRole/Policy/Resource)
CONS_MANAGED=$(physical_id "${CONS}" ConsManaged/Resource)
PROD_POLICY=$(physical_id "${PROD}" SharedRole/DefaultPolicy/Resource)
VPC=$(physical_id "${PROD}" Vpc/Resource)
[ "$(ingress_ports)" = "80,443,5432" ] || { echo "FAIL: producer group ingress is '$(ingress_ports)'" >&2; exit 1; }
inline_policies | tr , '\n' | grep -qxF "${CONS_POLICY}" || { echo "FAIL: the consumer's policy is not on the role" >&2; exit 1; }
attached_names | grep -qF "${CONS_MANAGED}" || { echo "FAIL: the consumer's managed policy is not attached" >&2; exit 1; }
expect_drift "${PROD}" "|0" "producer clean right after the consumer's first deploy"

echo "==> The consumer's custom resource set two queue attributes; --revert of the queue's stack keeps them (#9522, #9523)"
QURL=$(physical_id "${QUEUE}" SharedQueue/Resource)
queue_attrs() {
  aws sqs get-queue-attributes --region "${REGION}" --queue-url "${QURL}" --attribute-names All --output json \
    | jq -r '.Attributes | [.VisibilityTimeout, .ReceiveMessageWaitTimeSeconds, (.RedriveAllowPolicy // "none")] | join("|")'
}
WRITTEN='10|{"redrivePermission":"denyAll"}'
[ "$(queue_attrs)" = "30|${WRITTEN}" ] || { echo "FAIL: the custom resource did not set the queue attributes: $(queue_attrs)" >&2; exit 1; }
aws sqs set-queue-attributes --region "${REGION}" --queue-url "${QURL}" --attributes VisibilityTimeout=45
PLAIN_URL=$(physical_id "${QUEUE}" PlainQueue/Resource)
redrive_allow() { # queue url
  aws sqs get-queue-attributes --region "${REGION}" --queue-url "$1" --attribute-names All --output json \
    | jq -r '.Attributes.RedriveAllowPolicy // "none"'
}
state_json "${CONS}" | jq -e --arg n "${PLAIN_URL##*/}-archive" '[.resources[].properties | tostring | contains($n)] | any' >/dev/null ||
  { echo "FAIL: no consumer record holds the longer name ${PLAIN_URL##*/}-archive" >&2; exit 1; }
aws sqs set-queue-attributes --region "${REGION}" --queue-url "${PLAIN_URL}" \
  --attributes '{"RedriveAllowPolicy":"{\"redrivePermission\":\"denyAll\"}"}'
[ "$(redrive_allow "${PLAIN_URL}")" != "none" ] || { echo "FAIL: the plain queue's out-of-band change did not land" >&2; exit 1; }
[ "$(queue_attrs)" = "45|${WRITTEN}" ] || { echo "FAIL: the out-of-band change did not land: $(queue_attrs)" >&2; exit 1; }
REVERT_RC=0
REVERT_OUT=$(cdkd drift "${QUEUE}" --revert --yes 2>&1) || REVERT_RC=$?
printf '%s\n' "${REVERT_OUT}"
[ "${REVERT_RC}" = 2 ] || { echo "FAIL: drift --revert of the queue exited ${REVERT_RC}, expected 2 (refused)" >&2; exit 1; }
grep -qF 'may manage ReceiveMessageWaitTimeSeconds, RedriveAllowPolicy, which' <<<"${REVERT_OUT}" ||
  { echo "FAIL: the refusal does not name both attributes the custom resource wrote" >&2; exit 1; }
[ "$(queue_attrs)" = "45|${WRITTEN}" ] ||
  { echo "FAIL: after the refused --revert the queue holds $(queue_attrs), expected 45|${WRITTEN}" >&2; exit 1; }
[ "$(redrive_allow "${PLAIN_URL}")" = "none" ] ||
  { echo "FAIL: --revert left the plain queue's RedriveAllowPolicy, which no custom resource names (#9569)" >&2; exit 1; }
echo "    OK: --revert reset the queue whose name another stack holds only inside a longer one"
echo "    OK: --revert refused the queue and left both attributes the consumer's custom resource wrote"

echo "==> Re-deploy the producer (its baselines now hold the consumer's members), then change the consumer"
CDKD_TEST_UPDATE=prod cdkd deploy "${PROD}" --yes
expect_drift "${PROD}" "|0" "producer clean after its baselines absorbed the consumer's members"
CDKD_TEST_UPDATE=prod,cons cdkd deploy "${CONS}" --yes
[ "$(ingress_ports)" = "443,8080" ] || { echo "FAIL: after the consumer dropped its CIDR rule, ingress is '$(ingress_ports)'" >&2; exit 1; }
consumer_actions | grep -q 'sqs:SendMessage' || { echo "FAIL: the consumer's new grant did not land: $(consumer_actions)" >&2; exit 1; }
expect_drift "${PROD}" "|0" "producer clean after the consumer re-wrote its grant and dropped its rule"

echo "==> Add a rule and an inline policy out of band; --revert removes only those"
aws ec2 authorize-security-group-ingress --region "${REGION}" --group-id "${SG}" \
  --ip-permissions 'IpProtocol=tcp,FromPort=22,ToPort=22,IpRanges=[{CidrIp=0.0.0.0/0,Description=out-of-band}]' >/dev/null
aws iam put-role-policy --role-name "${ROLE}" --policy-name "${ROGUE_POLICY}" \
  --policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Action":"s3:ListAllMyBuckets","Resource":"*"}]}'
ROLE_ID=$(state_json "${PROD}" | jq -r '.resources | to_entries[] | select(.value.constructPath == "'"${PROD}"'/SharedRole/Resource") | .key')
SG_ID=$(state_json "${PROD}" | jq -r '.resources | to_entries[] | select(.value.constructPath == "'"${PROD}"'/AppSg/Resource") | .key')
expect_drift "${PROD}" "$(printf '%s\n' "${ROLE_ID}" "${SG_ID}" | sort | paste -sd, -)|0" "drift names the role and the group"
CDKD_TEST_UPDATE=prod,cons cdkd drift "${PROD}" --revert --yes
[ "$(ingress_ports)" = "443,8080" ] || { echo "FAIL: after --revert, ingress is '$(ingress_ports)' (expected 443,8080: no 22, no 5432)" >&2; exit 1; }
echo "    OK: the out-of-band rule was revoked, the consumer's rule kept, its dropped rule not re-authorized"
[ "$(inline_policies)" = "$(printf '%s\n' "${CONS_POLICY}" "${PROD_POLICY}" | sort | paste -sd, -)" ] ||
  { echo "FAIL: after --revert, the role's inline policies are '$(inline_policies)'" >&2; exit 1; }
consumer_actions | grep -q 'sqs:SendMessage' || { echo "FAIL: --revert rewrote the consumer's policy: $(consumer_actions)" >&2; exit 1; }
attached_names | grep -qF "${CONS_MANAGED}" || { echo "FAIL: --revert detached the consumer's managed policy" >&2; exit 1; }
echo "    OK: the out-of-band policy was deleted; the consumer's policy and attachment are untouched"
expect_drift "${PROD}" "|0" "producer clean after --revert"
expect_drift "${CONS}" "|0" "consumer clean after the producer's --revert"

echo "==> The consumer writes a rule with a secret address; the producer's update must not store it (#8941)"
RULE_CIDR="10.$((RANDOM % 200 + 20)).$((RANDOM % 150 + 100)).$((RANDOM % 150 + 100))/32"
RULE_SECRET="cdkd-drift-cross-stack-writers-$$-${RANDOM}"
aws secretsmanager create-secret --name "${RULE_SECRET}" --region "${REGION}" \
  --secret-string "${RULE_CIDR}" >/dev/null
export CDKD_TEST_RULE_SECRET="${RULE_SECRET}"
export CDKD_TEST_UPDATE=prod,cons,secret
run_withheld "the consumer's deploy" deploy "${CONS}" --yes
[ "$(ingress_ports)" = "443,8080,8443" ] || { echo "FAIL: the secret rule did not land: ingress is '$(ingress_ports)'" >&2; exit 1; }
export CDKD_TEST_UPDATE=prod,cons,secret,prod2
run_withheld "the producer's deploy" deploy "${PROD}" --yes
[ "$(ingress_ports)" = "443,8081,8443" ] || { echo "FAIL: after the producer's update, ingress is '$(ingress_ports)'" >&2; exit 1; }
PROD_STATE=$(state_json "${PROD}")
assert_no_value "the producer's state" "${PROD_STATE}"
OBSERVED_PORTS=$(jq -r --arg id "${SG_ID}" \
  '.resources[$id].observedProperties.SecurityGroupIngress | map(.FromPort) | sort | map(tostring) | join(",")' <<<"${PROD_STATE}")
grep -q 8081 <<<"${OBSERVED_PORTS}" ||
  { echo "FAIL: the producer's update captured no new baseline: its ports are '${OBSERVED_PORTS}'" >&2; exit 1; }
if grep -q 8443 <<<"${OBSERVED_PORTS}"; then
  echo "FAIL: the producer's baseline holds the consumer's secret rule: its ports are '${OBSERVED_PORTS}'" >&2
  exit 1
fi
echo "    OK: the producer's new baseline (${OBSERVED_PORTS}) leaves out the consumer's secret rule"
run_withheld "the producer's drift" drift "${PROD}"
expect_drift "${PROD}" "|0" "producer clean beside the consumer's secret rule"

assert_versions_hold_no_value "the producer's state and journals before the destroy" "${PROD_PREFIX}"
assert_versions_hold_no_value "the consumer's state and journals before the destroy" "${CONS_PREFIX}"

echo "==> Destroy both stacks and verify the role, group and state are gone"
CDKD_TEST_UPDATE=prod,cons,secret,prod2 cdkd destroy "${CONS}" "${PROD}" "${QUEUE}" --force
assert_gone "queue ${QURL} still exists" aws sqs get-queue-attributes --region "${REGION}" --queue-url "${QURL}"
assert_gone "role ${ROLE} still exists" aws iam get-role --role-name "${ROLE}"
assert_gone "group ${SG} still exists" aws ec2 describe-security-groups --region "${REGION}" --group-ids "${SG}"
assert_gone "VPC ${VPC} still exists" aws ec2 describe-vpcs --region "${REGION}" --vpc-ids "${VPC}"
for s in "${CONS}" "${PROD}" "${QUEUE}"; do
  assert_gone "state of ${s} still exists" aws s3api head-object --bucket "${STATE_BUCKET}" --key "cdkd/${s}/${REGION}/state.json"
done
assert_versions_hold_no_value "the producer's state and journals after the destroy" "${PROD_PREFIX}"
assert_versions_hold_no_value "the consumer's state and journals after the destroy" "${CONS_PREFIX}"
aws secretsmanager delete-secret --secret-id "${RULE_SECRET}" --region "${REGION}" --force-delete-without-recovery >/dev/null
CLEANED_UP=1
trap - EXIT INT TERM
s3_purge_prefix_versions "${STATE_BUCKET}" "${PROD_PREFIX}" all || true
s3_purge_prefix_versions "${STATE_BUCKET}" "${CONS_PREFIX}" all || true
s3_purge_prefix_versions "${STATE_BUCKET}" "${QUEUE_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${PROD_PREFIX}" "producer state teardown"
s3_assert_versions_swept "${STATE_BUCKET}" "${CONS_PREFIX}" "consumer state teardown"
s3_assert_versions_swept "${STATE_BUCKET}" "${QUEUE_PREFIX}" "queue state teardown"
echo "[verify] PASS: another stack's IAM policy, managed policy attachment and security-group rules were neither reported nor removed by the producer's drift --revert, and its secret rule address was not stored by the producer's deploy (#8941), a queue attribute another stack's custom resource set was not reverted (#9522, #9523) while a queue named only inside a longer name was (#9569), clean destroy (#8605)"
