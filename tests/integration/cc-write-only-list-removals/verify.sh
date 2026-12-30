#!/usr/bin/env bash
# Run in a Region other than us-west-2 and us-east-2: the key is replicated to both.

set -euo pipefail
cd "$(dirname "$0")"

STACK="CdkdCcWriteOnlyListRemovalsExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
NAME="cdkd-integ-9761"
SET="${NAME}-set"
LOG="${TMPDIR:-/tmp}/${NAME}-deploy.log"
WARNING="entries were taken out of"
LOCAL_DIST="${PWD}/../../../dist/cli.js"

[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first" >&2; exit 1; }
case "${REGION}" in us-west-2 | us-east-2) echo "FAIL: run it outside ${REGION}" >&2; exit 1 ;; esac
ACCOUNT="$(aws sts get-caller-identity --query Account --output text)"

fail() { echo "FAIL: $*" >&2; exit 1; }
instances() { # Regions that hold a stack of the set, or "gone"
  local out
  if out="$(aws cloudformation list-stack-instances --stack-set-name "${SET}" --region "${REGION}" \
    --query 'Summaries[].Region' --output text 2>&1)"; then
    tr '\t' '\n' <<<"${out}" | sort | xargs
  elif grep -q "StackSetNotFoundException" <<<"${out}"; then
    echo gone
  else
    echo "unreadable: ${out}"
  fi
}
shared() { # names of the prefix lists the share holds
  local share arns
  share="$(aws ram get-resource-shares --resource-owner SELF --name "${NAME}-share" --region "${REGION}" \
    --query "resourceShares[?status=='ACTIVE']|[0].resourceShareArn" --output text)" || return 1
  if [ -z "${share}" ] || [ "${share}" = "None" ]; then echo "no active share"; return 0; fi
  arns="$(aws ram get-resource-share-associations --association-type RESOURCE --resource-share-arns "${share}" \
    --region "${REGION}" --query "resourceShareAssociations[?status!='DISASSOCIATED'].associatedEntity" --output text)" || return 1
  if [ -z "${arns}" ]; then echo none; return 0; fi
  aws ec2 describe-managed-prefix-lists --region "${REGION}" --filters "Name=prefix-list-name,Values=${NAME}-*" \
    --query 'PrefixLists[].[PrefixListArn,PrefixListName]' --output text |
    while read -r arn name; do if grep -q "${arn}" <<<"${arns}"; then echo "${name}"; fi; done | sort | xargs
}
key_of_state() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '.resources.Key.physicalId'
}
replicas() {
  aws payment-cryptography get-key --key-identifier "$1" --region "${REGION}" \
    --query 'Key.ReplicationStatus' --output json | jq -r '(. // {}) | keys | join(" ")'
}
auto_branches() { # the variables and patterns the Amplify app gives new branches, or "gone"
  local out
  out="$(aws amplify list-apps --region "${REGION}" --query "apps[?name=='${NAME}-app']" --output json)" || return 1
  jq -r 'if length == 0 then "gone" else .[0] |
    ((.autoBranchCreationConfig.environmentVariables // {} | keys) + (.autoBranchCreationPatterns // []) | sort | join(" ")) end' <<<"${out}"
}
expect() { # usage: expect <what> <actual> <expected>
  [ "$2" = "$3" ] || fail "$1: got '$2', expected '$3'"
  echo "    OK: $1: '$2'"
}

cleanup() {
  echo "==> Cleanup"
  set +eu
  [ -f "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  local left op
  left="$(aws cloudformation list-stack-instances --stack-set-name "${SET}" --region "${REGION}" --query 'Summaries[].Region' --output text 2>/dev/null)"
  if [ -n "${left}" ]; then
    # shellcheck disable=SC2086 # one word per Region
    op="$(aws cloudformation delete-stack-instances --stack-set-name "${SET}" --accounts "${ACCOUNT}" --regions ${left} --no-retain-stacks --region "${REGION}" --query OperationId --output text)"
    for _ in $(seq 1 30); do
      [ "$(aws cloudformation describe-stack-set-operation --stack-set-name "${SET}" --operation-id "${op}" --region "${REGION}" --query StackSetOperation.Status --output text)" = "RUNNING" ] || break
      sleep 5
    done
    aws cloudformation delete-stack-set --stack-set-name "${SET}" --region "${REGION}"
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  aws s3 rm "s3://${STATE_BUCKET:-}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"; cleanup

deploy() { # usage: deploy <phase>
  echo "==> Deploy (${1})"
  CDKD_TEST_PHASE="$1" node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1 | tee "${LOG}"
}

deploy full # the roles and the stack set in one deploy
KEY="$(key_of_state)"
expect "stack set Regions" "$(instances)" "$(printf '%s\n' "${REGION}" us-west-2 | sort | xargs)"
expect "shared lists" "$(shared)" "${NAME}-one ${NAME}-two"
expect "key replicas" "$(replicas "${KEY}")" "us-east-2 us-west-2"

expect "auto branch settings" "$(auto_branches)" "ONE TWO one/* two/*"

echo "==> Revert a change by hand"
OP="$(aws cloudformation update-stack-set --stack-set-name "${SET}" --use-previous-template --description "by hand" \
  --administration-role-arn "$(aws cloudformation describe-stack-set --stack-set-name "${SET}" --region "${REGION}" --query StackSet.AdministrationRoleARN --output text)" \
  --execution-role-name "${NAME}-exec" --region "${REGION}" --query OperationId --output text)"
for _ in $(seq 1 40); do
  [ "$(aws cloudformation describe-stack-set-operation --stack-set-name "${SET}" --operation-id "${OP}" --region "${REGION}" --query StackSetOperation.Status --output text)" = "RUNNING" ] || break
  sleep 3
done
expect "the description set by hand" "$(aws cloudformation describe-stack-set --stack-set-name "${SET}" --region "${REGION}" --query StackSet.Description --output text)" "by hand"
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --stack-region "${REGION}" --revert --yes
expect "the reverted description" "$(aws cloudformation describe-stack-set --stack-set-name "${SET}" --region "${REGION}" --query StackSet.Description --output text)" "from the template"
expect "stack set Regions after the revert" "$(instances)" "$(printf '%s\n' "${REGION}" us-west-2 | sort | xargs)"

deploy shrunk
grep -qF "${WARNING}" ../../../dist/*.js || fail "cdkd words the warning differently now: update WARNING"
if grep -qF "${WARNING}" "${LOG}"; then fail "cdkd warned about a list with a verdict"; fi
expect "auto branch settings after one left each list" "$(auto_branches)" "ONE one/*"
expect "the same key" "$(key_of_state)" "${KEY}"
expect "stack set Regions after one left the list" "$(instances)" "${REGION}"
expect "shared lists after one left the list" "$(shared)" "${NAME}-one"
expect "key replicas after one left the list" "$(replicas "${KEY}")" "us-east-2"

deploy dropped
expect "the removed stack set" "$(instances)" "gone"
expect "shared lists after the whole list left" "$(shared)" "none"

deploy again # RAM refuses to associate a prefix list with a live share outside an Organization
expect "stack set Regions after it came back" "$(instances)" "${REGION}"

echo "==> Destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
expect "the Amplify app after destroy" "$(auto_branches)" "gone"
expect "the stack set after destroy" "$(instances)" "gone"
[ "$(aws payment-cryptography get-key --key-identifier "${KEY}" --region "${REGION}" --query Key.KeyState --output text)" = "DELETE_PENDING" ] ||
  fail "the key is not pending deletion"
[ -z "$(aws ec2 describe-managed-prefix-lists --region "${REGION}" --filters "Name=prefix-list-name,Values=${NAME}-*" --query "PrefixLists[?State!='delete-complete'&&State!='delete-in-progress'].PrefixListId" --output text)" ] ||
  fail "a prefix list is left"
if aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" >/dev/null 2>&1; then fail "the state is left"; fi
echo ""
echo "[verify] PASS — cc-write-only-list-removals: entries left RAM, the payment key and the stack set; the stack set was created with its roles and deleted with its instances (#9761, #9762, #9763); a shorter nested list replaced the stored one (#9774)"
