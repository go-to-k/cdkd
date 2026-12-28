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

REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"
STACK="CdkdTagsPropagationExample"

REPO_ROOT="$(git rev-parse --show-toplevel)"
TEST_DIR="${REPO_ROOT}/tests/integration/tags-propagation"
CLI="node ${REPO_ROOT}/dist/cli.js"

ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
CALLER_USERID="$(aws sts get-caller-identity --query UserId --output text)"
STATE_BUCKET="${STATE_BUCKET:-cdkd-state-${ACCOUNT_ID}}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
echo "[verify] region=${REGION} stack=${STACK} state-bucket=${STATE_BUCKET}"

# Tag keys and values must match bin/app.ts exactly.
EXPECTED_KEYS=("CdkdTagOwner" "CdkdTagEnv" "CdkdTagCostCenter" "CdkdStackTag")
EXPECTED_VALS=("cdkd-integ" "test" "cc-1234" "from-stackprops")

ROLE="${STACK}-TagRequired"
POLICY_NAME="require-request-tag"
ROLE_CREATED=""
# Set a probe's flag only if its create was ALLOWED; cleanup deletes only flagged ones, never a
# concurrent run's resources.
PROBE_PARAM="/${STACK}/tag-required-probe"
PROBE_ROLE="${STACK}-tag-required-probe"
PROBE_STREAM="${STACK}-tag-required-probe"
PROBE_PARAM_CREATED=""
PROBE_ROLE_CREATED=""
PROBE_STREAM_CREATED=""

delete_role() { ( # usage: delete_role  (best-effort)
  set +eu
  aws iam delete-role-policy --role-name "${ROLE}" --policy-name "${POLICY_NAME}" >/dev/null 2>&1
  aws iam delete-role --role-name "${ROLE}" >/dev/null 2>&1
  true
); }

assert_new_types_gone() { # usage: assert_new_types_gone <state.json text> <phase label>
  local state="$1" label="$2" t id probe gone
  for t in 'AWS::Kinesis::Stream' 'AWS::EC2::VPC' 'AWS::EC2::Subnet' 'AWS::EC2::InternetGateway' \
           'AWS::EC2::RouteTable' 'AWS::EC2::NetworkAcl' 'AWS::EC2::SecurityGroup'; do
    id="$(echo "${state}" | jq -r --arg t "${t}" \
      '[.resources | to_entries[] | select(.value.resourceType == $t) | .value.physicalId] | first // ""')"
    if [ -z "${id}" ]; then
      echo "[verify] FAIL: ${label}: no ${t} recorded to check for leftovers" >&2
      exit 1
    fi
    case "${t}" in
      AWS::Kinesis::Stream) probe=(aws kinesis describe-stream-summary --stream-name "${id}") ;;
      AWS::EC2::VPC) probe=(aws ec2 describe-vpcs --vpc-ids "${id}") ;;
      AWS::EC2::Subnet) probe=(aws ec2 describe-subnets --subnet-ids "${id}") ;;
      AWS::EC2::InternetGateway) probe=(aws ec2 describe-internet-gateways --internet-gateway-ids "${id}") ;;
      AWS::EC2::RouteTable) probe=(aws ec2 describe-route-tables --route-table-ids "${id}") ;;
      AWS::EC2::NetworkAcl) probe=(aws ec2 describe-network-acls --network-acl-ids "${id}") ;;
      AWS::EC2::SecurityGroup) probe=(aws ec2 describe-security-groups --group-ids "${id}") ;;
    esac
    gone=""
    for _ in $(seq 1 24); do
      if gone_probe "${probe[@]}" --region "${REGION}"; then gone=1; break; fi
      sleep 5
    done
    if [ -z "${gone}" ]; then
      echo "[verify] FAIL: ${label}: ${t} ${id} still exists 2 minutes after the destroy" >&2
      exit 1
    fi
  done
  echo "[verify]   ok: ${label}: the stream and the six EC2 resources are gone"
}

echo "[verify] step 1: install + build cdkd"
(cd "${REPO_ROOT}" && pnpm install)
(cd "${REPO_ROOT}" && vp run build)

cd "${TEST_DIR}"
if [ ! -d node_modules ]; then
  pnpm install --ignore-workspace --prefer-offline
fi

# Check before arming the trap: an existing role may be a concurrent run's, whose stack the trap
# must not destroy.
if ! gone_probe aws iam get-role --role-name "${ROLE}"; then
  echo "[verify] FAIL: precondition -- role ${ROLE} already exists (left by an earlier run, or a concurrent one); delete it first (nothing of this run to clean up)" >&2
  exit 1
fi

cleanup() {
  rc=$?
  if [ "${rc}" -ne 0 ]; then
    echo "[verify] FAIL (exit ${rc}) — attempting destroy to clean up"
    ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force || true
  fi
  if [ -n "${PROBE_PARAM_CREATED}" ]; then
    aws ssm delete-parameter --name "${PROBE_PARAM}" --region "${REGION}" >/dev/null 2>&1 || true
  fi
  if [ -n "${PROBE_ROLE_CREATED}" ]; then
    aws iam delete-role --role-name "${PROBE_ROLE}" >/dev/null 2>&1 || true
  fi
  if [ -n "${PROBE_STREAM_CREATED}" ]; then
    aws kinesis delete-stream --stream-name "${PROBE_STREAM}" --region "${REGION}" >/dev/null 2>&1 || true
  fi
  if [ -n "${ROLE_CREATED}" ]; then
    delete_role
    if ! ( gone_probe aws iam get-role --role-name "${ROLE}" ); then
      echo "[verify] WARN: role ${ROLE} could not be confirmed deleted; delete it by hand: aws iam delete-role-policy --role-name ${ROLE} --policy-name ${POLICY_NAME}; aws iam delete-role --role-name ${ROLE}" >&2
    fi
  fi
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

echo "[verify] step 1b: a role that may not create the go-to-k/cdkd#4971 types without the CdkdTagOwner request tag"
TRUST="$(node -e 'process.stdout.write(JSON.stringify({Version:"2012-10-17",Statement:[{Effect:"Allow",Principal:{AWS:`arn:aws:iam::${process.argv[1]}:root`},Action:"sts:AssumeRole",Condition:{StringEquals:{"aws:userid":process.argv[2]}}}]}))' "${ACCOUNT_ID}" "${CALLER_USERID}")"
# Each EC2 deny names only the created type: the parent VPC is authorized too and carries no
# request tag.
ROLE_POLICY="$(node -e '
const cond = { Null: { "aws:RequestTag/CdkdTagOwner": "true" } };
const st = [
  { Effect: "Allow", Action: "*", Resource: "*" },
  { Effect: "Deny", Action: ["iam:CreateRole", "ssm:PutParameter", "kinesis:CreateStream"], Resource: "*", Condition: cond },
  ...[["CreateVpc", "vpc"], ["CreateSubnet", "subnet"], ["CreateInternetGateway", "internet-gateway"],
      ["CreateRouteTable", "route-table"], ["CreateNetworkAcl", "network-acl"],
      ["CreateSecurityGroup", "security-group"]]
    .map(([a, t]) => ({ Effect: "Deny", Action: `ec2:${a}`, Resource: `arn:aws:ec2:*:*:${t}/*`, Condition: cond })),
];
process.stdout.write(JSON.stringify({ Version: "2012-10-17", Statement: st }));')"
aws iam create-role --role-name "${ROLE}" --assume-role-policy-document "${TRUST}" \
  --tags Key=cdkd-integ,Value=tags-propagation >/dev/null
ROLE_CREATED=1
aws iam put-role-policy --role-name "${ROLE}" --policy-name "${POLICY_NAME}" \
  --policy-document "${ROLE_POLICY}"
ROLE_CREDS=""
for _ in $(seq 1 24); do
  if ROLE_CREDS="$(aws sts assume-role --role-arn "arn:aws:iam::${ACCOUNT_ID}:role/${ROLE}" \
    --role-session-name cdkd-tags-propagation --duration-seconds 3600 \
    --query 'Credentials.[AccessKeyId,SecretAccessKey,SessionToken]' --output text 2>/dev/null)"; then
    break
  fi
  ROLE_CREDS=""
  sleep 5
done
if [ -z "${ROLE_CREDS}" ]; then
  echo "[verify] FAIL: precondition -- could not assume ${ROLE} within 2 minutes" >&2
  exit 1
fi
# Not a here-string: bash 3.2 backs it with a temp file, and these are live credentials.
read -r ROLE_AK ROLE_SK ROLE_ST < <(printf '%s\n' "${ROLE_CREDS}")
unset ROLE_CREDS
# A profile would win over the key variables; export in a subshell so keys never appear in argv.
as_role() {
  (
    unset AWS_PROFILE AWS_DEFAULT_PROFILE
    export AWS_ACCESS_KEY_ID="${ROLE_AK}" AWS_SECRET_ACCESS_KEY="${ROLE_SK}" AWS_SESSION_TOKEN="${ROLE_ST}"
    exec "$@"
  )
}
ROLE_ARN=""
for _ in $(seq 1 24); do
  if ROLE_ARN="$(as_role aws sts get-caller-identity --query Arn --output text 2>/dev/null)"; then
    break
  fi
  ROLE_ARN=""
  sleep 5
done
case "${ROLE_ARN}" in
  *":assumed-role/${ROLE}/"*) ;;
  *)
    echo "[verify] FAIL: precondition -- the role's commands run as '${ROLE_ARN:-<none>}', not ${ROLE}" >&2
    exit 1
    ;;
esac
# vpc-00000000 passes parameter validation, so the dry run reaches the authorization check.
DUMMY_VPC="vpc-00000000"
NOOP_TRUST='{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"lambda.amazonaws.com"},"Action":"sts:AssumeRole"}]}'
probe_deny() { # usage: probe_deny <label> <created-flag var or -> <aws args...>  (exits on any outcome but an explicit deny)
  local label="$1" flag="$2" out=""
  shift 2
  for _ in $(seq 1 24); do
    if out="$(as_role "$@" 2>&1)"; then
      [ "${flag}" = "-" ] || printf -v "${flag}" '%s' 1
      echo "[verify] FAIL: precondition -- ${ROLE} was ALLOWED an untagged ${label} (its deny must refuse it)" >&2
      exit 1
    elif grep -qi 'explicit deny' <<<"${out}"; then
      return 0
    fi
    sleep 5
  done
  echo "[verify] FAIL: precondition -- ${ROLE}'s request-tag deny on ${label} never bound within 2 minutes (last answer: ${out})" >&2
  exit 1
}
probe_deny "ssm put-parameter" PROBE_PARAM_CREATED aws ssm put-parameter --name "${PROBE_PARAM}" --value probe --type String --region "${REGION}"
probe_deny "iam create-role" PROBE_ROLE_CREATED aws iam create-role --role-name "${PROBE_ROLE}" --assume-role-policy-document "${NOOP_TRUST}"
probe_deny "kinesis create-stream" PROBE_STREAM_CREATED aws kinesis create-stream --stream-name "${PROBE_STREAM}" \
  --stream-mode-details StreamMode=ON_DEMAND --region "${REGION}"
probe_deny "ec2 create-vpc" - aws ec2 create-vpc --dry-run --cidr-block 10.98.0.0/16 --region "${REGION}"
probe_deny "ec2 create-subnet" - aws ec2 create-subnet --dry-run --vpc-id "${DUMMY_VPC}" \
  --cidr-block 10.98.1.0/24 --region "${REGION}"
probe_deny "ec2 create-internet-gateway" - aws ec2 create-internet-gateway --dry-run --region "${REGION}"
probe_deny "ec2 create-route-table" - aws ec2 create-route-table --dry-run --vpc-id "${DUMMY_VPC}" --region "${REGION}"
probe_deny "ec2 create-network-acl" - aws ec2 create-network-acl --dry-run --vpc-id "${DUMMY_VPC}" --region "${REGION}"
probe_deny "ec2 create-security-group" - aws ec2 create-security-group --dry-run --vpc-id "${DUMMY_VPC}" \
  --group-name tag-required-probe --description probe --region "${REGION}"

echo "[verify] step 2: cdkd deploy as ${ROLE} (a wrong-Tags-shape crash, or a create sent without its tags, fails here)"
if ! as_role node "${REPO_ROOT}/dist/cli.js" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --verbose; then
  echo "[verify] FAIL: the deploy as ${ROLE} failed -- if the output above shows an explicit deny on a create, that create was sent without its tags (go-to-k/cdkd#4971)" >&2
  exit 1
fi

echo "[verify] step 3: read state.json + assert routing split (16 sdk + 1 cc-api)"
STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
if [ -z "${STATE}" ]; then
  echo "[verify] FAIL: no state at s3://${STATE_BUCKET}/${STATE_KEY} after deploy" >&2
  exit 1
fi

physid_for_type() {
  echo "${STATE}" | jq -r --arg t "$1" \
    '[.resources | to_entries[] | select(.value.resourceType == $t) | .value.physicalId] | first // ""'
}
provisioned_for_type() {
  echo "${STATE}" | jq -r --arg t "$1" \
    '[.resources | to_entries[] | select(.value.resourceType == $t) | .value.provisionedBy // "sdk"] | first // ""'
}

WG_ROUTE="$(provisioned_for_type 'AWS::Athena::WorkGroup')"
if [ "${WG_ROUTE}" != "cc-api" ]; then
  echo "[verify] FAIL: Athena WorkGroup provisionedBy='${WG_ROUTE}', expected 'cc-api' (the CC-API tag-propagation path was not exercised)" >&2
  echo "${STATE}" | jq '.resources | to_entries[] | {type: .value.resourceType, by: .value.provisionedBy}'
  exit 1
fi
echo "[verify]   ok: Athena WorkGroup routed via cc-api"
for T in 'AWS::S3::Bucket' 'AWS::SNS::Topic' 'AWS::SQS::Queue' 'AWS::SSM::Parameter' \
         'AWS::IAM::Role' 'AWS::Logs::LogGroup' 'AWS::Lambda::Function' 'AWS::DynamoDB::Table' \
         'AWS::DynamoDB::GlobalTable' 'AWS::Kinesis::Stream' 'AWS::EC2::VPC' 'AWS::EC2::Subnet' 'AWS::EC2::InternetGateway' \
         'AWS::EC2::RouteTable' 'AWS::EC2::NetworkAcl' 'AWS::EC2::SecurityGroup'; do
  R="$(provisioned_for_type "${T}")"
  if [ -z "${R}" ]; then
    echo "[verify] FAIL: no ${T} in state (the fixture's resource of that type was not deployed)" >&2
    exit 1
  fi
  if [ "${R}" = "cc-api" ]; then
    echo "[verify] FAIL: ${T} provisionedBy='cc-api', expected 'sdk' (SDK tag path not exercised for this type)" >&2
    exit 1
  fi
done
echo "[verify]   ok: 16 SDK-path types routed via sdk"

assert_all_tags() {
  local label="$1"
  local aws_pairs="$2"
  local i key val got
  for i in "${!EXPECTED_KEYS[@]}"; do
    key="${EXPECTED_KEYS[$i]}"
    val="${EXPECTED_VALS[$i]}"
    got="$(printf '%s\n' "${aws_pairs}" | awk -F'\t' -v k="${key}" '$1==k {print $2; found=1} END{if(!found) exit 0}')"
    if [ -z "${got}" ]; then
      echo "[verify] FAIL: ${label}: stack-level tag '${key}' is MISSING on AWS — this type DROPPED a propagated tag" >&2
      echo "[verify]   AWS-side tags were:" >&2
      printf '%s\n' "${aws_pairs}" >&2
      exit 1
    fi
    if [ "${got}" != "${val}" ]; then
      echo "[verify] FAIL: ${label}: tag '${key}' has value '${got}' on AWS, expected '${val}'" >&2
      exit 1
    fi
  done
  echo "[verify]   ok: ${label} carries all ${#EXPECTED_KEYS[@]} stack-level tags"
}

tag_value() {
  printf '%s\n' "$1" | awk -F'\t' -v k="$2" '$1==k {print $2}'
}
# An empty expected value means the tag must be absent.
expect_tag() {
  local got
  got="$(tag_value "$2" "$3")"
  if [ "${got}" != "$4" ]; then
    echo "[verify] FAIL: $1: tag '$3' is '${got:-<absent>}' on AWS, expected '${4:-<absent>}' (go-to-k/cdkd#6871)" >&2
    printf '%s\n' "$2" >&2
    exit 1
  fi
  echo "[verify]   ok: $1: $3=${4:-<absent>}"
}

echo "[verify] step 4: read live AWS tags per type + assert all ${#EXPECTED_KEYS[@]} stack tags present"

S3_ID="$(physid_for_type 'AWS::S3::Bucket')"
S3_TAGS="$(aws s3api get-bucket-tagging --bucket "${S3_ID}" --region "${REGION}" \
  --query 'TagSet' --output json | jq -r '.[] | "\(.Key)\t\(.Value)"')"
assert_all_tags "S3 Bucket (${S3_ID})" "${S3_TAGS}"

SNS_ARN="$(physid_for_type 'AWS::SNS::Topic')"
SNS_TAGS="$(aws sns list-tags-for-resource --resource-arn "${SNS_ARN}" --region "${REGION}" \
  --query 'Tags' --output json | jq -r '.[] | "\(.Key)\t\(.Value)"')"
assert_all_tags "SNS Topic (${SNS_ARN})" "${SNS_TAGS}"

SQS_URL="$(physid_for_type 'AWS::SQS::Queue')"
SQS_TAGS="$(aws sqs list-queue-tags --queue-url "${SQS_URL}" --region "${REGION}" \
  --query 'Tags' --output json | jq -r 'to_entries[] | "\(.key)\t\(.value)"')"
assert_all_tags "SQS Queue (${SQS_URL})" "${SQS_TAGS}"

SSM_NAME="$(physid_for_type 'AWS::SSM::Parameter')"
SSM_TAGS="$(aws ssm list-tags-for-resource --resource-type Parameter --resource-id "${SSM_NAME}" \
  --region "${REGION}" --query 'TagList' --output json | jq -r '.[] | "\(.Key)\t\(.Value)"')"
assert_all_tags "SSM Parameter (${SSM_NAME})" "${SSM_TAGS}"

IAM_ROLE="$(physid_for_type 'AWS::IAM::Role')"
IAM_TAGS="$(aws iam list-role-tags --role-name "${IAM_ROLE}" \
  --query 'Tags' --output json | jq -r '.[] | "\(.Key)\t\(.Value)"')"
assert_all_tags "IAM Role (${IAM_ROLE})" "${IAM_TAGS}"

LOG_NAME="$(physid_for_type 'AWS::Logs::LogGroup')"
LOG_ARN="arn:aws:logs:${REGION}:${ACCOUNT_ID}:log-group:${LOG_NAME}"
LOG_TAGS="$(aws logs list-tags-for-resource --resource-arn "${LOG_ARN}" --region "${REGION}" \
  --query 'tags' --output json | jq -r 'to_entries[] | "\(.key)\t\(.value)"')"
assert_all_tags "Logs LogGroup (${LOG_NAME})" "${LOG_TAGS}"

FN_NAME="$(physid_for_type 'AWS::Lambda::Function')"
FN_ARN="arn:aws:lambda:${REGION}:${ACCOUNT_ID}:function:${FN_NAME}"
FN_TAGS="$(aws lambda list-tags --resource "${FN_ARN}" --region "${REGION}" \
  --query 'Tags' --output json | jq -r 'to_entries[] | "\(.key)\t\(.value)"')"
assert_all_tags "Lambda Function (${FN_NAME})" "${FN_TAGS}"

DDB_NAME="$(physid_for_type 'AWS::DynamoDB::Table')"
DDB_ARN="arn:aws:dynamodb:${REGION}:${ACCOUNT_ID}:table/${DDB_NAME}"
DDB_TAGS="$(aws dynamodb list-tags-of-resource --resource-arn "${DDB_ARN}" --region "${REGION}" \
  --query 'Tags' --output json | jq -r '.[] | "\(.Key)\t\(.Value)"')"
assert_all_tags "DynamoDB Table (${DDB_NAME})" "${DDB_TAGS}"

GT_NAME="$(physid_for_type 'AWS::DynamoDB::GlobalTable')"
GT_ARN="arn:aws:dynamodb:${REGION}:${ACCOUNT_ID}:table/${GT_NAME}"
GT_TAGS="$(aws dynamodb list-tags-of-resource --resource-arn "${GT_ARN}" --region "${REGION}" \
  --query 'Tags' --output json | jq -r '.[] | "\(.Key)\t\(.Value)"')"
assert_all_tags "DynamoDB GlobalTable replica (${GT_NAME})" "${GT_TAGS}"

KIN_NAME="$(physid_for_type 'AWS::Kinesis::Stream')"
KIN_TAGS="$(aws kinesis list-tags-for-stream --stream-name "${KIN_NAME}" --region "${REGION}" \
  --query 'Tags' --output json | jq -r '.[] | "\(.Key)\t\(.Value)"')"
assert_all_tags "Kinesis Stream (${KIN_NAME})" "${KIN_TAGS}"

for T in 'AWS::EC2::VPC' 'AWS::EC2::Subnet' 'AWS::EC2::InternetGateway' 'AWS::EC2::RouteTable' \
         'AWS::EC2::NetworkAcl' 'AWS::EC2::SecurityGroup'; do
  EC2_ID="$(physid_for_type "${T}")"
  EC2_TAGS="$(aws ec2 describe-tags --filters "Name=resource-id,Values=${EC2_ID}" --region "${REGION}" \
    --query 'Tags' --output json | jq -r '.[] | "\(.Key)\t\(.Value)"')"
  assert_all_tags "${T#AWS::EC2::} (${EC2_ID})" "${EC2_TAGS}"
done

WG_NAME="$(physid_for_type 'AWS::Athena::WorkGroup')"
WG_ARN="arn:aws:athena:${REGION}:${ACCOUNT_ID}:workgroup/${WG_NAME}"
WG_TAGS="$(aws athena list-tags-for-resource --resource-arn "${WG_ARN}" --region "${REGION}" \
  --query 'Tags' --output json | jq -r '.[] | "\(.Key)\t\(.Value)"')"
assert_all_tags "Athena WorkGroup [CC-API] (${WG_NAME})" "${WG_TAGS}"

echo "[verify] step 4b: go-to-k/cdkd#6871 -- a resource's own tag wins over a StackProps.tags key, on both tag shapes"
expect_tag "SQS Queue" "${SQS_TAGS}" CdkdTagShared from-resource
expect_tag "SSM Parameter" "${SSM_TAGS}" CdkdTagShared from-resource
expect_tag "SNS Topic" "${SNS_TAGS}" CdkdTagShared from-stack
expect_tag "DynamoDB GlobalTable replica" "${GT_TAGS}" CdkdTagShared from-stack
REC_PARAM_TAG="$(echo "${STATE}" | jq -r \
  '[.resources | to_entries[] | select(.key | startswith("TaggedParameter")) | .value.properties.Tags.CdkdStackTag] | first // ""')"
if [ "${REC_PARAM_TAG}" != "from-stackprops" ]; then
  echo "[verify] FAIL: the SSM Parameter's recorded Tags lack CdkdStackTag (got '${REC_PARAM_TAG}'); the stack tags were not merged before the record (go-to-k/cdkd#6871)" >&2
  exit 1
fi
echo "[verify]   ok: the recorded SSM Parameter Tags carry the stack tag"

echo "[verify] step 5: cdkd drift immediately after deploy (expect exit 0, no #802 tag-order false positive)"
set +e
${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}"
rc=$?
set -e
if [ "${rc}" -ne 0 ]; then
  echo "[verify] FAIL: a clean deploy reported drift (exit ${rc}) — likely a tag-list reorder false positive (#802 canonicalizeTagListsDeep) or a tag-shape readback mismatch" >&2
  exit 1
fi
echo "[verify]   ok: clean deploy is drift-free (no tag-order false positive)"

echo "[verify] step 5b: go-to-k/cdkd#6871 -- a stack-tag-only change updates the resources in place"
SQS_URL_1="${SQS_URL}"
SNS_ARN_1="${SNS_ARN}"
SSM_NAME_1="${SSM_NAME}"
GT_NAME_1="${GT_NAME}"
set +e
CDKD_TEST_STACK_TAGS=2 ${CLI} diff "${STACK}" --state-bucket "${STATE_BUCKET}" --fail >/dev/null
DIFF_RC=$?
set -e
if [ "${DIFF_RC}" -ne 1 ]; then
  echo "[verify] FAIL: cdkd diff --fail exited ${DIFF_RC} for a stack-tag-only change, expected 1 (the preview must show the tag update, go-to-k/cdkd#6871)" >&2
  exit 1
fi
CDKD_TEST_STACK_TAGS=2 ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}"
STATE_5B=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
for PAIR in "TaggedQueue|${SQS_URL_1}" "TaggedTopic|${SNS_ARN_1}" "TaggedParameter|${SSM_NAME_1}" \
            "TaggedGlobalTable|${GT_NAME_1}"; do
  LID="${PAIR%%|*}"
  NOW="$(echo "${STATE_5B}" | jq -r --arg p "${LID}" \
    '[.resources | to_entries[] | select(.key | startswith($p)) | .value.physicalId] | first // ""')"
  if [ "${NOW}" != "${PAIR#*|}" ]; then
    echo "[verify] FAIL: ${LID} was replaced by a stack-tag-only change (${PAIR#*|} -> ${NOW}); CloudFormation updates it in place" >&2
    exit 1
  fi
done
set +e
CDKD_TEST_STACK_TAGS=2 ${CLI} diff "${STACK}" --state-bucket "${STATE_BUCKET}" --fail >/dev/null
DIFF_RC=$?
set -e
if [ "${DIFF_RC}" -ne 0 ]; then
  echo "[verify] FAIL: cdkd diff --fail exited ${DIFF_RC} after the stack-tag update was deployed, expected 0 (go-to-k/cdkd#6871)" >&2
  exit 1
fi
SQS_TAGS_2="$(aws sqs list-queue-tags --queue-url "${SQS_URL_1}" --region "${REGION}" \
  --query 'Tags' --output json | jq -r 'to_entries[] | "\(.key)\t\(.value)"')"
SNS_TAGS_2="$(aws sns list-tags-for-resource --resource-arn "${SNS_ARN_1}" --region "${REGION}" \
  --query 'Tags' --output json | jq -r '.[] | "\(.Key)\t\(.Value)"')"
SSM_TAGS_2="$(aws ssm list-tags-for-resource --resource-type Parameter --resource-id "${SSM_NAME_1}" \
  --region "${REGION}" --query 'TagList' --output json | jq -r '.[] | "\(.Key)\t\(.Value)"')"
expect_tag "SQS Queue (phase 2)" "${SQS_TAGS_2}" CdkdStackTag from-stackprops-2
expect_tag "SNS Topic (phase 2)" "${SNS_TAGS_2}" CdkdStackTag from-stackprops-2
expect_tag "SSM Parameter (phase 2)" "${SSM_TAGS_2}" CdkdStackTag from-stackprops-2
GT_TAGS_2="$(aws dynamodb list-tags-of-resource --resource-arn "${GT_ARN}" --region "${REGION}" \
  --query 'Tags' --output json | jq -r '.[] | "\(.Key)\t\(.Value)"')"
expect_tag "DynamoDB GlobalTable replica (phase 2)" "${GT_TAGS_2}" CdkdStackTag from-stackprops-2
expect_tag "SNS Topic (phase 2)" "${SNS_TAGS_2}" CdkdTagShared ""
expect_tag "DynamoDB GlobalTable replica (phase 2)" "${GT_TAGS_2}" CdkdTagShared ""
expect_tag "SQS Queue (phase 2)" "${SQS_TAGS_2}" CdkdTagShared from-resource
expect_tag "SSM Parameter (phase 2)" "${SSM_TAGS_2}" CdkdTagShared from-resource
set +e
${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}"
rc=$?
set -e
if [ "${rc}" -ne 0 ]; then
  echo "[verify] FAIL: the stack-tag update left drift (exit ${rc}) (go-to-k/cdkd#6871)" >&2
  exit 1
fi
echo "[verify]   ok: the stack-tag update is drift-free"

echo "[verify] step 5c: go-to-k/cdkd#6886 -- deploy --tags replaces the stack tags"
# --tags uses a different key so a merge is told apart from the CDK CLI's replacement of stack
# tags.
set +e
CDKD_TEST_STACK_TAGS=2 ${CLI} diff "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --tags CdkdFlagTag=from-flag --fail >/dev/null
DIFF_RC=$?
set -e
if [ "${DIFF_RC}" -ne 1 ]; then
  echo "[verify] FAIL: cdkd diff --tags --fail exited ${DIFF_RC}, expected 1 (the preview must show the --tags change, go-to-k/cdkd#6886)" >&2
  exit 1
fi
CDKD_TEST_STACK_TAGS=2 ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  -t CdkdFlagTag=from-flag
set +e
CDKD_TEST_STACK_TAGS=2 ${CLI} diff "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --tags CdkdFlagTag=from-flag --fail >/dev/null
DIFF_RC=$?
set -e
if [ "${DIFF_RC}" -ne 0 ]; then
  echo "[verify] FAIL: cdkd diff --tags --fail exited ${DIFF_RC} after deploy --tags, expected 0 (go-to-k/cdkd#6886)" >&2
  exit 1
fi
SNS_TAGS_3="$(aws sns list-tags-for-resource --resource-arn "${SNS_ARN_1}" --region "${REGION}" \
  --query 'Tags' --output json | jq -r '.[] | "\(.Key)\t\(.Value)"')"
GT_TAGS_3="$(aws dynamodb list-tags-of-resource --resource-arn "${GT_ARN}" --region "${REGION}" \
  --query 'Tags' --output json | jq -r '.[] | "\(.Key)\t\(.Value)"')"
expect_tag "SNS Topic (--tags)" "${SNS_TAGS_3}" CdkdFlagTag from-flag
expect_tag "DynamoDB GlobalTable replica (--tags)" "${GT_TAGS_3}" CdkdFlagTag from-flag
expect_tag "SNS Topic (--tags)" "${SNS_TAGS_3}" CdkdStackTag ""
expect_tag "DynamoDB GlobalTable replica (--tags)" "${GT_TAGS_3}" CdkdStackTag ""
expect_tag "SNS Topic (--tags)" "${SNS_TAGS_3}" CdkdTagOwner cdkd-integ
set +e
${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}"
rc=$?
set -e
if [ "${rc}" -ne 0 ]; then
  echo "[verify] FAIL: the --tags deploy left drift (exit ${rc}) (go-to-k/cdkd#6886)" >&2
  exit 1
fi
echo "[verify]   ok: the --tags deploy is drift-free"

echo "[verify] step 5d: go-to-k/cdkd#9296 -- a stack tag CloudFormation refuses stops the deploy before any change"
ETAG_BEFORE="$(aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" --query ETag --output text)"
set +e
REFUSED_OUT="$(CDKD_TEST_STACK_TAGS=2 ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --no-rollback -t aws:cdkdbad=1 2>&1)"
REFUSED_RC=$?
set -e
if [ "${REFUSED_RC}" -eq 0 ]; then
  echo "[verify] FAIL: deploy -t aws:cdkdbad=1 exited 0; CloudFormation refuses an aws: stack tag (go-to-k/cdkd#9296)" >&2
  exit 1
fi
# Sentinel: a per-resource failure means the tag reached AWS instead of the pre-flight.
if grep -qE 'Failed to update|not allowed for external use' <<<"${REFUSED_OUT}"; then
  printf '%s\n' "${REFUSED_OUT}" | tail -20 >&2
  echo "[verify] FAIL: the aws: stack tag reached a resource update instead of being refused first (go-to-k/cdkd#9296)" >&2
  exit 1
fi
if ! grep -q 'starts with "aws:"' <<<"${REFUSED_OUT}" || ! grep -q 'Nothing has been published or provisioned' <<<"${REFUSED_OUT}"; then
  printf '%s\n' "${REFUSED_OUT}" | tail -20 >&2
  echo "[verify] FAIL: deploy -t aws:cdkdbad=1 failed without the stack-tag refusal (go-to-k/cdkd#9296)" >&2
  exit 1
fi
ETAG_AFTER="$(aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" --query ETag --output text)"
if [ "${ETAG_BEFORE}" != "${ETAG_AFTER}" ]; then
  echo "[verify] FAIL: the refused deploy rewrote the state record (go-to-k/cdkd#9296)" >&2
  exit 1
fi
SNS_TAGS_4="$(aws sns list-tags-for-resource --resource-arn "${SNS_ARN_1}" --region "${REGION}" \
  --query 'Tags' --output json | jq -r '.[] | "\(.Key)\t\(.Value)"')"
expect_tag "SNS Topic (refused aws: tag)" "${SNS_TAGS_4}" CdkdFlagTag from-flag
expect_tag "SNS Topic (refused aws: tag)" "${SNS_TAGS_4}" aws:cdkdbad ""
echo "[verify]   ok: the aws: stack tag was refused before any change"

echo "[verify] step 5e: go-to-k/cdkd#9603 -- a failed DescribeType lookup tags every resource as a live one does"
UNREACHABLE_CFN="http://127.0.0.1:9"
if AWS_ENDPOINT_URL_CLOUDFORMATION="${UNREACHABLE_CFN}" aws cloudformation describe-type --type RESOURCE \
    --type-name AWS::APS::Workspace --region "${REGION}" --query TypeName --output text >/dev/null 2>&1; then
  echo "[verify] FAIL: precondition -- DescribeType succeeded through ${UNREACHABLE_CFN}: the override is not honored" >&2
  exit 1
fi
CDKD_TEST_LOOKUP_ARM=1 CDKD_TEST_STACK_TAGS=2 ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}"
LOOKUP_STATE="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")"
ZONE_ID="$(jq -er '.resources.TaggedZone.physicalId' <<<"${LOOKUP_STATE}")"
WORKSPACE_ARN="$(jq -er '.resources.TaggedWorkspace.attributes.Arn // .resources.TaggedWorkspace.physicalId' <<<"${LOOKUP_STATE}")"
WORKSPACE_ID="${WORKSPACE_ARN##*/}"
expect_lookup_tags() { # usage: expect_lookup_tags <label> <CdkdStackTag value> <CdkdTagShared value>
  local zone workspace
  zone="$(aws route53 list-tags-for-resource --resource-type hostedzone --resource-id "${ZONE_ID##*/}" \
    --query 'ResourceTagSet.Tags' --output json | jq -r '.[] | "\(.Key)\t\(.Value)"')" || return 1
  workspace="$(aws amp list-tags-for-resource --resource-arn "${WORKSPACE_ARN}" --region "${REGION}" \
    --query 'tags' --output json | jq -r 'to_entries[] | "\(.key)\t\(.value)"')" || return 1
  expect_tag "Route 53 hosted zone ($1)" "${zone}" CdkdStackTag "$2"
  expect_tag "Route 53 hosted zone ($1)" "${zone}" CdkdTagShared "$3"
  expect_tag "Route 53 hosted zone ($1)" "${zone}" CdkdTagOwner cdkd-integ
  expect_tag "APS workspace ($1)" "${workspace}" CdkdStackTag "$2"
  expect_tag "APS workspace ($1)" "${workspace}" CdkdTagShared "$3"
  expect_tag "APS workspace ($1)" "${workspace}" CdkdTagOwner cdkd-integ
}
expect_lookup_tags "live lookup" from-stackprops-2 ""
set +e
LOOKUP_OUT="$(CDKD_TEST_LOOKUP_ARM=1 AWS_ENDPOINT_URL_CLOUDFORMATION="${UNREACHABLE_CFN}" \
  ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" 2>&1)"
LOOKUP_RC=$?
set -e
if [ "${LOOKUP_RC}" -ne 0 ]; then
  printf '%s\n' "${LOOKUP_OUT}" | tail -40 >&2
  echo "[verify] FAIL: the deploy with DescribeType failing exited ${LOOKUP_RC} (go-to-k/cdkd#9603)" >&2
  exit 1
fi
if ! grep -qF 'Failed to resolve create-only properties for AWS::APS::Workspace' <<<"${LOOKUP_OUT}"; then
  printf '%s\n' "${LOOKUP_OUT}" | tail -40 >&2
  echo "[verify] FAIL: precondition -- the DescribeType lookup of AWS::APS::Workspace did not fail" >&2
  exit 1
fi
if grep -qF 'Stack tags were not applied' <<<"${LOOKUP_OUT}"; then
  grep -F 'Stack tags were not applied' <<<"${LOOKUP_OUT}" >&2
  echo "[verify] FAIL: a failed lookup left stack tags off (go-to-k/cdkd#9603)" >&2
  exit 1
fi
expect_lookup_tags "failed lookup" from-stackprops from-stack
set +e
CDKD_TEST_LOOKUP_ARM=1 ${CLI} diff "${STACK}" --state-bucket "${STATE_BUCKET}" --fail >/dev/null
DIFF_RC=$?
set -e
if [ "${DIFF_RC}" -ne 0 ]; then
  echo "[verify] FAIL: cdkd diff --fail exited ${DIFF_RC} with live lookups after the failed-lookup deploy, expected 0 (go-to-k/cdkd#9603)" >&2
  exit 1
fi
echo "[verify]   ok: the failed-lookup deploy changed the stack tags as a live one does"

echo "[verify] step 6: cdkd destroy --force"
${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force
assert_gone "the hosted zone ${ZONE_ID} still exists after the destroy" aws route53 get-hosted-zone --id "${ZONE_ID}"
WORKSPACE_GONE=""
for _ in $(seq 1 24); do
  if gone_probe aws amp describe-workspace --workspace-id "${WORKSPACE_ID}" --region "${REGION}"; then
    WORKSPACE_GONE=1
    break
  fi
  sleep 5
done
if [ -z "${WORKSPACE_GONE}" ]; then
  echo "[verify] FAIL: APS workspace ${WORKSPACE_ID} still exists 2 minutes after the destroy" >&2
  exit 1
fi
assert_new_types_gone "${STATE}" "step 6"

echo "[verify] step 7: redeploy as ${ROLE} with ec2:CreateTags explicitly denied (each EC2 create re-sent untagged)"
ROLE_POLICY_NO_TAGS="$(node -e '
const st = [
  { Effect: "Allow", Action: "*", Resource: "*" },
  { Effect: "Deny", Action: "ec2:CreateTags", Resource: "*" },
];
process.stdout.write(JSON.stringify({ Version: "2012-10-17", Statement: st }));')"
aws iam put-role-policy --role-name "${ROLE}" --policy-name "${POLICY_NAME}" \
  --policy-document "${ROLE_POLICY_NO_TAGS}"
# A dry-run CreateTags on a fake id cannot show the deny: EC2 checks that the resource exists
# first.
TAGS_DENY_BOUND=""
for _ in $(seq 1 24); do
  TAG_PROBE="$(as_role aws ec2 create-vpc --dry-run --cidr-block 10.98.0.0/16 \
    --tag-specifications 'ResourceType=vpc,Tags=[{Key=probe,Value=1}]' --region "${REGION}" 2>&1 || true)"
  REQ_PROBE="$(as_role aws ec2 create-vpc --dry-run --cidr-block 10.98.0.0/16 \
    --region "${REGION}" 2>&1 || true)"
  if grep -qF 'ec2:CreateTags' <<<"${TAG_PROBE}" \
    && grep -qi 'explicit deny' <<<"${TAG_PROBE}" \
    && grep -qF 'DryRunOperation' <<<"${REQ_PROBE}"; then
    TAGS_DENY_BOUND=1
    break
  fi
  sleep 5
done
if [ -z "${TAGS_DENY_BOUND}" ]; then
  echo "[verify] FAIL: precondition -- ${ROLE}'s ec2:CreateTags deny never bound within 2 minutes (tagged CreateVpc: ${TAG_PROBE}; untagged CreateVpc: ${REQ_PROBE})" >&2
  exit 1
fi
NO_TAGS_LOG="$(mktemp)"
set +e
as_role node "${REPO_ROOT}/dist/cli.js" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --verbose \
  > "${NO_TAGS_LOG}" 2>&1
NO_TAGS_RC=$?
set -e
NO_TAGS_FLAT="$(sed 's/\x1b\[[0-9;]*m//g' "${NO_TAGS_LOG}" | tr '\n' ' ' | tr -s ' ')"
rm -f "${NO_TAGS_LOG}"
if [ "${NO_TAGS_RC}" -ne 0 ]; then
  printf '%s\n' "${NO_TAGS_FLAT}" | tail -c 4000 >&2
  echo "[verify] FAIL: the deploy as ${ROLE} without ec2:CreateTags exited ${NO_TAGS_RC}; a role that could create the EC2 resources untagged before go-to-k/cdkd#4971 must still deploy" >&2
  exit 1
fi
for LID in TaggedVpc TaggedSubnet TaggedInternetGateway TaggedRouteTable TaggedNetworkAcl TaggedSecurityGroup; do
  if ! grep -qF "Create of ${LID} with tags was denied ec2:CreateTags" <<<"${NO_TAGS_FLAT}"; then
    echo "[verify] FAIL: ${LID}'s tagged create was not re-sent untagged after its ec2:CreateTags denial (go-to-k/cdkd#4971)" >&2
    exit 1
  fi
  if ! grep -qF "Failed to apply tags to ${LID}" <<<"${NO_TAGS_FLAT}"; then
    echo "[verify] FAIL: ${LID} was not tagged by the follow-up CreateTags (expected its denial warning)" >&2
    exit 1
  fi
done
STATE_7=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
for T in 'AWS::EC2::VPC' 'AWS::EC2::Subnet' 'AWS::EC2::InternetGateway' 'AWS::EC2::RouteTable' \
         'AWS::EC2::NetworkAcl' 'AWS::EC2::SecurityGroup'; do
  EC2_ID="$(echo "${STATE_7}" | jq -r --arg t "${T}" \
    '[.resources | to_entries[] | select(.value.resourceType == $t) | .value.physicalId] | first // ""')"
  if [ -z "${EC2_ID}" ]; then
    echo "[verify] FAIL: no ${T} in state after the step-7 deploy" >&2
    exit 1
  fi
  OWNER="$(aws ec2 describe-tags --filters "Name=resource-id,Values=${EC2_ID}" "Name=key,Values=CdkdTagOwner" \
    --region "${REGION}" --query 'length(Tags)' --output text)"
  if [ "${OWNER}" != "0" ]; then
    echo "[verify] FAIL: ${T} (${EC2_ID}) carries CdkdTagOwner although ec2:CreateTags was denied -- the deny did not bind" >&2
    exit 1
  fi
done
echo "[verify]   ok: each EC2 create was re-sent untagged and the deploy succeeded"

echo "[verify] step 8: cdkd destroy --force"
${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force
assert_new_types_gone "${STATE_7}" "step 8"

trap - EXIT INT TERM
delete_role
if ! ( gone_probe aws iam get-role --role-name "${ROLE}" ); then
  echo "[verify] FAIL: role ${ROLE} could not be confirmed deleted; delete it by hand: aws iam delete-role-policy --role-name ${ROLE} --policy-name ${POLICY_NAME}; aws iam delete-role --role-name ${ROLE}" >&2
  exit 1
fi
echo "[verify] PASS"
