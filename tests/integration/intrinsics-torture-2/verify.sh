#!/usr/bin/env bash

set -euo pipefail

# gone_probe passes only on a not-found error; the `aws` guard stops a shell "command not found"
# from reading as gone.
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

CDKD="node ../../../dist/cli.js"
AWS_REGION="${AWS_REGION:-us-east-1}"
ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
STATE_BUCKET="${STATE_BUCKET:-cdkd-state-${ACCOUNT_ID}}"
STACK="CdkdIntrinsicsTorture2Example"
STATE_KEY="cdkd/${STACK}/${AWS_REGION}/state.json"
NAME_PREFIX="/cdkd-integ/intrinsics-torture-2"

PASS_COUNT=0
FAIL_COUNT=0

pass() {
  echo "    PASS: $1"
  PASS_COUNT=$((PASS_COUNT + 1))
}
fail() {
  echo "    FAIL: $1"
  FAIL_COUNT=$((FAIL_COUNT + 1))
}

cleanup() {
  local rc=$?
  echo ""
  echo "==> Cleanup (errors during this block are tolerated)"
  ${CDKD} destroy ${STACK} --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" --force >/dev/null 2>&1 || true
  for n in select-getazs select-split select-ref-index select-findinmap-index \
           findinmap-refkey findinmap-default \
           getatt-refattr sub-escape base64-intrinsic nested-if-sub-join \
           cidr-ipv6 cidr-ipv4; do
    aws ssm delete-parameter --region "${AWS_REGION}" --name "${NAME_PREFIX}/${n}" >/dev/null 2>&1 || true
  done
  exit ${rc}
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

triage() {
  echo ""
  echo "==> TRIAGE: deploy failed — dumping cdkd state + synth intrinsic blocks"
  echo "--- cdkd state (if any) ---"
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null || echo "(no state written)"
  echo "--- synth template (intrinsic Values) ---"
  npx cdk synth --app "node bin/app.ts" 2>/dev/null | grep -E "Fn::|Ref:|DefaultValue" || true
}

echo "==> Installing fixture deps"
# Guard on the cdk bin, not the directory: an existing node_modules may lack it.
[ -x "node_modules/.bin/cdk" ] || pnpm install --ignore-workspace --prefer-offline
export PATH="${PWD}/node_modules/.bin:${PATH}"

echo ""
echo "==> Pre-flight: stale state check"
if aws s3 ls "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1; then
  echo "FAIL: stack state already exists at ${STATE_KEY} — clean up first."
  exit 1
fi
echo "    no stale state (the SSM params are managed by the stack)"

echo ""
echo "==> Computing expected concrete values"

EXPECT_SELECT_GETAZS=$(aws ec2 describe-availability-zones \
  --region "${AWS_REGION}" \
  --filters "Name=region-name,Values=${AWS_REGION}" "Name=state,Values=available" \
  --query 'AvailabilityZones[].ZoneName' --output text \
  | tr '\t' '\n' | sort | sed -n '2p')
echo "    select-getazs   -> ${EXPECT_SELECT_GETAZS}"

EXPECT_SELECT_SPLIT="alpha"
echo "    select-split    -> ${EXPECT_SELECT_SPLIT}"

EXPECT_SELECT_REF_INDEX="index-two"
EXPECT_SELECT_FINDINMAP_INDEX="index-one"
echo "    select-ref-index-> ${EXPECT_SELECT_REF_INDEX}"
echo "    select-findinmap-index-> ${EXPECT_SELECT_FINDINMAP_INDEX}"

case "${AWS_REGION}" in
  us-east-1) EXPECT_FINDINMAP_REFKEY="nvirginia-hit" ;;
  ap-northeast-1) EXPECT_FINDINMAP_REFKEY="tokyo-hit" ;;
  *) EXPECT_FINDINMAP_REFKEY="__MISS__" ;;  # no map entry -> would be a real miss
esac
echo "    findinmap-refkey-> ${EXPECT_FINDINMAP_REFKEY}"

EXPECT_FINDINMAP_DEFAULT="fallback-value"
echo "    findinmap-default-> ${EXPECT_FINDINMAP_DEFAULT}"

echo "    getatt-refattr  -> (topic ARN, read from deploy outputs)"

EXPECT_SUB_ESCAPE='before-${NotAVar}-after'
echo "    sub-escape      -> ${EXPECT_SUB_ESCAPE}"

EXPECT_BASE64=$(printf '%s' 'cdkd-base64-source' | base64)
echo "    base64-intrinsic-> ${EXPECT_BASE64}"

EXPECT_NESTED="head-seg-mid-yes"
echo "    nested-if-sub-join-> ${EXPECT_NESTED}"

EXPECT_CIDR_IPV6="2001:db8:0:0:0:0:0:0/64"
echo "    cidr-ipv6       -> ${EXPECT_CIDR_IPV6}"

EXPECT_CIDR_IPV4="10.0.0.32/28"
echo "    cidr-ipv4       -> ${EXPECT_CIDR_IPV4}"

echo ""
echo "==> Step 1: Deploy stack"
set +e
${CDKD} deploy ${STACK} --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}"
DEPLOY_RC=$?
set -e
if [[ ${DEPLOY_RC} -ne 0 ]]; then
  triage
  echo ""
  echo "==> Deploy FAILED (rc=${DEPLOY_RC}). This likely surfaced a real intrinsic-resolution bug."
  echo "==> intrinsics-torture-2 result: FAIL (deploy)"
  exit 1
fi

echo ""
echo "==> Step 2: Read each SSM parameter back and assert"

getp() {
  aws ssm get-parameter --region "${AWS_REGION}" --name "${NAME_PREFIX}/$1" \
    --query 'Parameter.Value' --output text 2>/dev/null
}

assert_eq() {
  if [[ "$3" == "$2" ]]; then
    pass "$1 = '$3'"
  else
    fail "$1: expected '$2' but got '$3'"
  fi
}

EXPECT_GETATT=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);process.stdout.write((j.outputs&&j.outputs.TopicArn)||"")}catch(e){process.stdout.write("")}})')
if [[ -z "${EXPECT_GETATT}" ]]; then
  EXPECT_GETATT="(unresolved-topic-arn)"
fi

assert_eq "Fn::Select[1, Fn::GetAZs('')]"            "${EXPECT_SELECT_GETAZS}"  "$(getp select-getazs)"
assert_eq "Fn::Select[0, Fn::Split(',', Ref)]"       "${EXPECT_SELECT_SPLIT}"   "$(getp select-split)"
assert_eq "Fn::Select[{Ref: Number param}, list]"   "${EXPECT_SELECT_REF_INDEX}" "$(getp select-ref-index)"
assert_eq "Fn::Select[{Fn::FindInMap}, list]"       "${EXPECT_SELECT_FINDINMAP_INDEX}" "$(getp select-findinmap-index)"
if [[ "${EXPECT_FINDINMAP_REFKEY}" != "__MISS__" ]]; then
  assert_eq "Fn::FindInMap[Map, {Ref: AWS::Region}, k]" "${EXPECT_FINDINMAP_REFKEY}" "$(getp findinmap-refkey)"
else
  echo "    SKIP: findinmap-refkey (region ${AWS_REGION} not in RegionMap — run in us-east-1)"
fi
assert_eq "Fn::FindInMap[...4th-arg DefaultValue]"   "${EXPECT_FINDINMAP_DEFAULT}" "$(getp findinmap-default)"
assert_eq "Fn::GetAtt[Topic, {Ref: AttrNameParam}]"  "${EXPECT_GETATT}"         "$(getp getatt-refattr)"
assert_eq "Fn::Sub '\${!Literal}' escape"            "${EXPECT_SUB_ESCAPE}"     "$(getp sub-escape)"
assert_eq "Fn::Base64 of {Ref: ...}"                 "${EXPECT_BASE64}"         "$(getp base64-intrinsic)"
assert_eq "Fn::Join[If[Sub]] triple-nest"            "${EXPECT_NESTED}"         "$(getp nested-if-sub-join)"
assert_eq "Fn::Cidr IPv6 Select[0]"                  "${EXPECT_CIDR_IPV6}"      "$(getp cidr-ipv6)"
assert_eq "Fn::Cidr IPv4 (cidrBits=4) Select[2]"     "${EXPECT_CIDR_IPV4}"      "$(getp cidr-ipv4)"

echo ""
echo "==> Step 3: cdkd destroy ${STACK} --force"
${CDKD} destroy ${STACK} --region "${AWS_REGION}" --state-bucket "${STATE_BUCKET}" --force

echo ""
echo "==> Step 3a: Verify cdkd state cleared"
if gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"; then
  pass "cdkd state cleared"
else
  fail "cdkd state still exists at ${STATE_KEY} after destroy"
fi

echo ""
echo "==> Step 3b: Verify SSM parameters gone"
STILL_THERE=0
for n in select-getazs select-split select-ref-index select-findinmap-index \
         findinmap-default getatt-refattr \
         sub-escape base64-intrinsic nested-if-sub-join cidr-ipv6 cidr-ipv4; do
  if ! gone_probe aws ssm get-parameter --region "${AWS_REGION}" --name "${NAME_PREFIX}/${n}"; then
    fail "SSM parameter ${n} survived destroy (orphan)"
    STILL_THERE=$((STILL_THERE + 1))
  fi
done
if [[ ${STILL_THERE} -eq 0 ]]; then
  pass "all SSM parameters deleted (no orphans)"
fi

echo ""
echo "==> Summary: ${PASS_COUNT} passed, ${FAIL_COUNT} failed"
if [[ ${FAIL_COUNT} -ne 0 ]]; then
  echo "==> intrinsics-torture-2 result: FAIL"
  exit 1
fi
echo "==> All ${PASS_COUNT} checks passed"
echo "==> intrinsics-torture-2 result: PASS"
trap - EXIT INT TERM
