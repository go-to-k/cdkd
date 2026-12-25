#!/usr/bin/env bash
# go-to-k/cdkd#9335: a deploy that changes a role's managed or inline policies, or a security
# group's ingress rules, leaves entries added outside cdkd in place (it applies only the template
# difference). Its capture must not record the list as unshown, so `drift --revert` removes them.
set -euo pipefail

REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"
STACK="CdkdDriftUntouchedListEntries"

REPO_ROOT="$(git rev-parse --show-toplevel)"
TEST_DIR="${REPO_ROOT}/tests/integration/drift-revert-untouched-list-entries"
CLI="node ${REPO_ROOT}/dist/cli.js"
DRIFT_OUT="$(mktemp -t cdkd-untouched-lists)"
OOB_POLICY_ARN="arn:aws:iam::aws:policy/ReadOnlyAccess"
export AWS_CLI_AUTO_PROMPT=off AWS_PAGER=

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

ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
STATE_BUCKET="${STATE_BUCKET:-cdkd-state-${ACCOUNT_ID}}"
echo "[verify] region=${REGION} stack=${STACK} state-bucket=${STATE_BUCKET}"

echo "[verify] step 1: install + build cdkd"
(cd "${REPO_ROOT}" && pnpm install)
(cd "${REPO_ROOT}" && vp run build)

cd "${TEST_DIR}"
if [ ! -d node_modules ]; then
  vp install
fi

. ../cr-log-groups.sh
. ../revert-identity.sh
REVERT_WORK=""

state_json() {
  ${CLI} state show "${STACK}" --state-bucket "${STATE_BUCKET}" --json
}

lid_of() { # usage: lid_of <type> <logical-id prefix>
  state_json \
    | node -e 'let b="";process.stdin.on("data",c=>b+=c).on("end",()=>{const r=(JSON.parse(b).state??JSON.parse(b)).resources;const ids=Object.keys(r).filter(k=>k.startsWith(process.argv[2])&&r[k].resourceType===process.argv[1]);if(ids.length!==1)throw new Error(`expected one ${process.argv[1]} ${process.argv[2]}, found ${ids.length}`);process.stdout.write(ids[0]);})' "$1" "$2"
}

record_field() { # usage: record_field <logical id> <jq path under the record>
  local json
  json="$(state_json)" || return 1
  jq -c --arg id "$1" "(.state // .).resources[\$id]$2" <<<"${json}"
}

attached_policies() {
  local out
  out="$(aws iam list-attached-role-policies --role-name "${ROLE_NAME}" \
    --query "join(' ', sort(AttachedPolicies[].PolicyName || \`[]\`))" --output text)" || return 1
  printf '%s' "${out}"
}

inline_policies() {
  local out
  out="$(aws iam list-role-policies --role-name "${ROLE_NAME}" \
    --query "join(' ', sort(PolicyNames || \`[]\`))" --output text)" || return 1
  printf '%s' "${out}"
}

ingress_ports() {
  local out
  out="$(aws ec2 describe-security-groups --group-ids "${SG_ID}" \
    --query "join(' ', sort(SecurityGroups[0].IpPermissions[].to_string(FromPort) || \`[]\`))" \
    --output text)" || return 1
  printf '%s' "${out}"
}

cleanup() {
  rc=$?
  rm -f "${DRIFT_OUT}"
  if [ -n "${REVERT_WORK:-}" ]; then
    rm -f "${REVERT_WORK}/revert-ids-before" "${REVERT_WORK}/revert-ids-after"
    rmdir "${REVERT_WORK}" 2>/dev/null
  fi
  if [ "${rc}" -ne 0 ]; then
    echo "[verify] FAIL (exit ${rc}) — attempting destroy to clean up"
    if [ -n "${ROLE_NAME:-}" ]; then
      # Out-of-band additions block the role's delete.
      aws iam detach-role-policy --role-name "${ROLE_NAME}" --policy-arn "${OOB_POLICY_ARN}" 2>/dev/null || true
      aws iam delete-role-policy --role-name "${ROLE_NAME}" --policy-name oob 2>/dev/null || true
    fi
    ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force || true
  fi
  sweep_stack_lambda_log_groups "${STACK}" "${REGION}"
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

echo "[verify] step 2: cdkd deploy"
${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}"

LID_ROLE="$(lid_of AWS::IAM::Role ListRole)" || exit 1
LID_SG="$(lid_of AWS::EC2::SecurityGroup ListSg)" || exit 1
ROLE_NAME="$(record_field "${LID_ROLE}" .physicalId | jq -r .)" || exit 1
SG_ID="$(record_field "${LID_SG}" .physicalId | jq -r .)" || exit 1
case "${ROLE_NAME}" in "" | null) echo "[verify] FAIL: no physical id for ${LID_ROLE}"; exit 1 ;; esac
case "${SG_ID}" in sg-*) ;; *) echo "[verify] FAIL: no group id for ${LID_SG} (got '${SG_ID}')"; exit 1 ;; esac

set +e
${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}"
rc=$?
set -e
[ "${rc}" -eq 0 ] || { echo "[verify] FAIL: a clean deploy reported drift (exit ${rc})"; exit 1; }

echo "[verify] step 3: add a managed policy, an inline policy and an ingress rule outside cdkd"
aws iam attach-role-policy --role-name "${ROLE_NAME}" --policy-arn "${OOB_POLICY_ARN}"
aws iam put-role-policy --role-name "${ROLE_NAME}" --policy-name oob \
  --policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Action":"sns:ListTopics","Resource":"*"}]}'
aws ec2 authorize-security-group-ingress --group-id "${SG_ID}" --protocol tcp --port 3306 \
  --cidr 10.91.0.0/16 >/dev/null

echo "[verify] step 4: a deploy that changes all three lists"
CDKD_TEST_UPDATE=shrink ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}"
[ "$(attached_policies)" = "AWSLambdaBasicExecutionRole ReadOnlyAccess" ] ||
  { echo "[verify] FAIL: premise: managed policies after the deploy are '$(attached_policies)'"; exit 1; }
[ "$(inline_policies)" = "added declared oob" ] ||
  { echo "[verify] FAIL: premise: inline policies after the deploy are '$(inline_policies)'"; exit 1; }
[ "$(ingress_ports)" = "3306 443" ] ||
  { echo "[verify] FAIL: premise: ingress ports after the deploy are '$(ingress_ports)'"; exit 1; }
ROLE_UNSHOWN="$(record_field "${LID_ROLE}" '.sentUnshownKeys // []')" || exit 1
SG_UNSHOWN="$(record_field "${LID_SG}" '.sentUnshownKeys // []')" || exit 1
echo "[verify] sentUnshownKeys: role=${ROLE_UNSHOWN} sg=${SG_UNSHOWN}"
for key in ManagedPolicyArns Policies; do
  if jq -e --arg k "${key}" 'index($k) != null' <<<"${ROLE_UNSHOWN}" >/dev/null; then
    echo "[verify] FAIL: the capture recorded the role's ${key} as unshown, though the read showed every entry the deploy sent (#9335)"
    exit 1
  fi
done
if jq -e 'index("SecurityGroupIngress") != null' <<<"${SG_UNSHOWN}" >/dev/null; then
  echo "[verify] FAIL: the capture recorded SecurityGroupIngress as unshown, though the read showed every rule the deploy sent (#9335)"
  exit 1
fi

echo "[verify] step 5: cdkd drift reports the three additions (expect exit 1)"
set +e
${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}" >"${DRIFT_OUT}" 2>&1
rc=$?
set -e
cat "${DRIFT_OUT}"
[ "${rc}" -eq 1 ] || { echo "[verify] FAIL: expected drift exit 1, got ${rc}"; exit 1; }
for needle in 'policy/ReadOnlyAccess' '"PolicyName":"oob"' '"FromPort":3306'; do
  grep -qF "${needle}" "${DRIFT_OUT}" || { echo "[verify] FAIL: the report does not name ${needle}"; exit 1; }
done

echo "[verify] step 6: cdkd drift --revert -y removes them (expect exit 0)"
REVERT_WORK="$(mktemp -d)"
revert_identity_snapshot "${REVERT_WORK}/revert-ids-before" "${STACK}" "${LID_ROLE}" "${LID_SG}" || exit 1
set +e
${CLI} drift "${STACK}" --revert -y --state-bucket "${STATE_BUCKET}" >"${DRIFT_OUT}" 2>&1
REVERT_RC=$?
set -e
cat "${DRIFT_OUT}"
revert_identity_verify "${REVERT_WORK}/revert-ids-before" "${REVERT_WORK}/revert-ids-after" 2 "${DRIFT_OUT}" || exit 1
if grep -qF 'did not show what it left' "${DRIFT_OUT}"; then
  echo "[verify] FAIL: the revert refused a list the last deploy's read showed (#9335)"
  exit 1
fi
[ "${REVERT_RC}" -eq 0 ] || { echo "[verify] FAIL: drift --revert -y exited ${REVERT_RC}, expected 0"; exit 1; }
[ "$(attached_policies)" = "AWSLambdaBasicExecutionRole" ] ||
  { echo "[verify] FAIL: managed policies after the revert are '$(attached_policies)'"; exit 1; }
[ "$(inline_policies)" = "added declared" ] ||
  { echo "[verify] FAIL: inline policies after the revert are '$(inline_policies)'"; exit 1; }
[ "$(ingress_ports)" = "443" ] ||
  { echo "[verify] FAIL: ingress ports after the revert are '$(ingress_ports)'"; exit 1; }

echo "[verify] step 7: cdkd drift again (expect exit 0)"
set +e
${CLI} drift "${STACK}" --state-bucket "${STATE_BUCKET}"
rc=$?
set -e
[ "${rc}" -eq 0 ] || { echo "[verify] FAIL: drift remained after --revert (exit ${rc})"; exit 1; }

echo "[verify] step 8: cdkd destroy --force"
CDKD_TEST_UPDATE=shrink ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force

trap - EXIT INT TERM
assert_gone "role ${ROLE_NAME} still exists after destroy" aws iam get-role --role-name "${ROLE_NAME}"
assert_gone "security group ${SG_ID} still exists after destroy" aws ec2 describe-security-groups --group-ids "${SG_ID}"
sweep_stack_lambda_log_groups "${STACK}" "${REGION}"
echo "[verify] PASS"
