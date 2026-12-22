#!/usr/bin/env bash
set -euo pipefail

# gone_probe treats only not-found as gone; the `aws` guard stops a shell "command not found" from
# passing as gone.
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
assert_gone_eventually() { # usage: assert_gone_eventually "<desc>" aws iam get-policy ...
  local desc="$1"; shift
  for _ in $(seq 1 30); do
    if gone_probe "$@"; then
      return 0
    fi
    sleep 5
  done
  echo "FAIL: ${desc} (still present after 30 probes over ~150s)" >&2
  exit 1
}
present_eventually() { # usage: present_eventually aws iam get-policy ...  (0 = present)
  for _ in $(seq 1 12); do
    if ! gone_probe "$@"; then
      return 0
    fi
    sleep 5
  done
  return 1
}

REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"
STACK="CdkdReplacedDeleteFailedRollback"

REPO_ROOT="$(git rev-parse --show-toplevel)"
TEST_DIR="${REPO_ROOT}/tests/integration/replaced-delete-failed-rollback"
CLI="node ${REPO_ROOT}/dist/cli.js"

# Source before the `cd` below, so the first `cleanup` already has these helpers.
. "${REPO_ROOT}/tests/integration/s3-versions.sh"

ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
CALLER_USERID="$(aws sts get-caller-identity --query UserId --output text)"
STATE_BUCKET="${STATE_BUCKET:-cdkd-state-${ACCOUNT_ID}}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
JOURNAL_KEY="cdkd/${STACK}/${REGION}/rollback-journal.json"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"

# Must match the names in the fixture stack.
POLICY_ARN_PREFIX="arn:aws:iam::${ACCOUNT_ID}:policy/"
TARGET_A="${POLICY_ARN_PREFIX}cdkd-rdfr-target-a"
TARGET_B="${POLICY_ARN_PREFIX}cdkd-rdfr-target-b"
BREAKER="${POLICY_ARN_PREFIX}cdkd-rdfr-breaker"
ALL_POLICIES=("${TARGET_A}" "${TARGET_B}" "${BREAKER}")
HOLDER="cdkd-rdfr-holder"
# Must match the certificate domain the stack derives from its name.
CERT_DOMAIN="cdkd-rdfr-$(printf '%s' "${STACK}" | tr '[:upper:]' '[:lower:]').example.test"
CERT_STATUSES=(PENDING_VALIDATION ISSUED INACTIVE EXPIRED VALIDATION_TIMED_OUT REVOKED FAILED)

DENY_ROLE="${STACK}-no-delete"
DENY_POLICY_NAME="refuse-old-delete"
DENY_ROLE_CREATED=""
# Armed only after preconditions pass, so cleanup never deletes another run's policies or stack.
CLEANUP_ARMED=""
LOG_DIR="$(mktemp -d)"

echo "[verify] region=${REGION} stack=${STACK} state-bucket=${STATE_BUCKET}"

delete_policy_by_arn() { ( # usage: delete_policy_by_arn <arn>  (best-effort; versions first)
  set +eu
  for v in $(aws iam list-policy-versions --policy-arn "$1" --query 'Versions[?!IsDefaultVersion].VersionId' --output text 2>/dev/null); do
    aws iam delete-policy-version --policy-arn "$1" --version-id "${v}" >/dev/null 2>&1
  done
  aws iam delete-policy --policy-arn "$1" >/dev/null 2>&1
  true
); }
cert_arns() { # usage: cert_arns  (fails on a failed listing)
  local out
  out="$(aws acm list-certificates --certificate-statuses "${CERT_STATUSES[@]}" \
    --query "CertificateSummaryList[?DomainName=='${CERT_DOMAIN}'].CertificateArn" \
    --output text)" || return 1
  printf '%s\n' "${out}" | tr '\t' '\n' | grep -v '^None$' | grep -v '^$' || true
}
delete_certs() { ( # usage: delete_certs  (best-effort)
  set +eu
  for a in $(cert_arns 2>/dev/null); do
    aws acm delete-certificate --certificate-arn "${a}" >/dev/null 2>&1
  done
  true
); }
delete_holder_role() { ( # usage: delete_holder_role  (best-effort; detaches first)
  set +eu
  for a in $(aws iam list-attached-role-policies --role-name "${HOLDER}" --query 'AttachedPolicies[].PolicyArn' --output text 2>/dev/null); do
    aws iam detach-role-policy --role-name "${HOLDER}" --policy-arn "${a}" >/dev/null 2>&1
  done
  aws iam delete-role --role-name "${HOLDER}" >/dev/null 2>&1
  true
); }
policy_roles() { # usage: policy_roles <arn>  (fails on a failed listing)
  local out
  out="$(aws iam list-entities-for-policy --policy-arn "$1" --entity-filter Role \
    --query 'PolicyRoles[].RoleName' --output text)" || return 1
  printf '%s\n' "${out}" | tr '\t' '\n' | grep -v '^None$' | grep -v '^$' | sort || true
}
roles_eventually() { # usage: roles_eventually <arn> <expected>  (0 = matched)
  ROLES_SEEN=""
  for _ in $(seq 1 12); do
    ROLES_SEEN="$(policy_roles "$1")" \
      || { echo "[verify] FAIL: could not list the roles ${1} is attached to" >&2; exit 1; }
    [ "${ROLES_SEEN}" = "$2" ] && return 0
    sleep 5
  done
  return 1
}
delete_deny_role() { ( # usage: delete_deny_role
  set +eu
  aws iam delete-role-policy --role-name "${DENY_ROLE}" --policy-name "${DENY_POLICY_NAME}" >/dev/null 2>&1
  aws iam delete-role --role-name "${DENY_ROLE}" >/dev/null 2>&1
  true
); }

cleanup() {
  rc=$?
  set +eu
  rm -rf "${LOG_DIR}"
  if [ -n "${DENY_ROLE_CREATED}" ]; then
    delete_deny_role
    for _ in $(seq 1 12); do
      if ( gone_probe aws iam get-role --role-name "${DENY_ROLE}" ); then break; fi
      sleep 5
    done
    if ! ( gone_probe aws iam get-role --role-name "${DENY_ROLE}" ); then
      echo "[verify] WARN: role ${DENY_ROLE} could not be confirmed deleted; delete it by hand" >&2
    fi
  fi
  if [ "${rc}" -ne 0 ] && [ -n "${CLEANUP_ARMED}" ]; then
    echo "[verify] FAIL (exit ${rc}) -- attempting cleanup"
    # Delete by ARN first: state may not record every policy; destroy then removes the rest and
    # the journal.
    for a in "${ALL_POLICIES[@]}"; do
      ( set +eu; for r in $(aws iam list-entities-for-policy --policy-arn "${a}" --entity-filter Role --query 'PolicyRoles[].RoleName' --output text 2>/dev/null); do
          aws iam detach-role-policy --role-name "${r}" --policy-arn "${a}" >/dev/null 2>&1
        done; true )
      delete_policy_by_arn "${a}"
    done
    delete_certs
    (cd "${TEST_DIR}" && env -u TARGET_SUFFIX -u BREAK -u CERT_MODE ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force)
    delete_certs
    delete_holder_role
    ( gone_probe aws iam get-role --role-name "${HOLDER}" ) \
      || echo "[verify] WARN: role ${HOLDER} could not be confirmed deleted; delete it by hand" >&2
    [ -z "$(cert_arns 2>/dev/null)" ] \
      || echo "[verify] WARN: ACM certificates for ${CERT_DOMAIN} may remain; delete them by hand" >&2
    for a in "${ALL_POLICIES[@]}"; do
      for _ in $(seq 1 12); do
        if ( gone_probe aws iam get-policy --policy-arn "${a}" ); then break; fi
        sleep 5
      done
      ( gone_probe aws iam get-policy --policy-arn "${a}" ) \
        || echo "[verify] WARN: managed policy ${a} could not be confirmed deleted; delete it by hand" >&2
    done
  elif [ "${rc}" -ne 0 ]; then
    echo "[verify] FAIL (exit ${rc}) before the preconditions passed -- nothing of this run to clean up"
  fi
  # NONCURRENT only: after a failure a live state.json may be the only record of what still
  # stands.
  if [ -n "${CLEANUP_ARMED}" ]; then
    s3_purge_prefix_versions "${STATE_BUCKET:-}" "${STATE_PREFIX:-}" noncurrent
  fi
  exit "${rc}"
}
trap cleanup EXIT
trap 'trap - EXIT; (exit 130); cleanup; exit 130' INT
trap 'trap - EXIT; (exit 143); cleanup; exit 143' TERM

echo "[verify] step 0: install + build cdkd, install fixture deps"
(cd "${REPO_ROOT}" && pnpm install)
(cd "${REPO_ROOT}" && vp run build)
cd "${TEST_DIR}"
if [ ! -d node_modules ]; then
  npm install
fi

for key in "${STATE_KEY}" "${JOURNAL_KEY}"; do
  if HEAD_PRE="$(aws s3api head-object --bucket "${STATE_BUCKET}" --key "${key}" 2>&1)"; then
    echo "[verify] FAIL: ${key} already exists (left by an earlier run); destroy the stack, or delete what the journal records and then the journal, first" >&2
    exit 1
  elif ! grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${HEAD_PRE}"; then
    echo "[verify] FAIL: pre-probe of ${key} undetermined: ${HEAD_PRE}" >&2
    exit 1
  fi
done
for a in "${ALL_POLICIES[@]}"; do
  assert_gone "precondition: managed policy ${a} already exists (left by an earlier run); delete it first" \
    aws iam get-policy --policy-arn "${a}"
done
assert_gone "precondition: role ${DENY_ROLE} already exists (left by an earlier run); delete it first" \
  aws iam get-role --role-name "${DENY_ROLE}"
assert_gone "precondition: role ${HOLDER} already exists (left by an earlier run); delete it first" \
  aws iam get-role --role-name "${HOLDER}"
PRE_CERTS="$(cert_arns)"
if [ -n "${PRE_CERTS}" ]; then
  echo "[verify] FAIL: precondition -- ACM certificates for ${CERT_DOMAIN} already exist (left by an earlier run); delete them first: ${PRE_CERTS}" >&2
  exit 1
fi
CLEANUP_ARMED=1

# A profile would override the key variables in the SDK chain; export in a subshell keeps keys out
# of argv.
as_deny_role() {
  (
    # CDKD_ROLE_ARN would make the deploy AssumeRole, which this role denies.
    unset AWS_PROFILE AWS_DEFAULT_PROFILE CDKD_ROLE_ARN
    export AWS_ACCESS_KEY_ID="${DENY_AK}" AWS_SECRET_ACCESS_KEY="${DENY_SK}" AWS_SESSION_TOKEN="${DENY_ST}"
    exec "$@"
  )
}
make_deny_role() { # usage: make_deny_role <policy-json>
  aws iam create-role --role-name "${DENY_ROLE}" --assume-role-policy-document "${TRUST}" \
    --tags Key=cdkd-integ,Value=replaced-delete-failed-rollback >/dev/null
  DENY_ROLE_CREATED=1
  aws iam put-role-policy --role-name "${DENY_ROLE}" --policy-name "${DENY_POLICY_NAME}" \
    --policy-document "$1"
  DENY_CREDS=""
  assume_err=""
  for _ in $(seq 1 24); do
    # Only stderr goes to the log; stdout holds credentials and must stay in the variable.
    if DENY_CREDS="$(aws sts assume-role --role-arn "arn:aws:iam::${ACCOUNT_ID}:role/${DENY_ROLE}" \
      --role-session-name cdkd-replaced-delete-failed-rollback \
      --query 'Credentials.[AccessKeyId,SecretAccessKey,SessionToken]' --output text 2>"${LOG_DIR}/assume-err")"; then
      break
    fi
    DENY_CREDS=""
    assume_err="$(tail -3 "${LOG_DIR}/assume-err" 2>/dev/null || true)"
    sleep 5
  done
  if [ -z "${DENY_CREDS}" ]; then
    echo "[verify] FAIL: precondition -- could not assume ${DENY_ROLE} within 2 minutes (last answer: ${assume_err:-<none>})" >&2
    exit 1
  fi
  # Not a here-string: bash 3.2 backs it with a temp file, and these are live credentials.
  read -r DENY_AK DENY_SK DENY_ST < <(printf '%s\n' "${DENY_CREDS}")
  unset DENY_CREDS
  DENY_ARN=""
  deny_id_err=""
  for _ in $(seq 1 24); do
    if DENY_ARN="$(as_deny_role aws sts get-caller-identity --query Arn --output text 2>"${LOG_DIR}/id-err")"; then
      break
    fi
    DENY_ARN=""
    deny_id_err="$(cat "${LOG_DIR}/id-err" 2>/dev/null || true)"
    sleep 5
  done
  if [ -z "${DENY_ARN}" ]; then
    echo "[verify] FAIL: precondition -- STS never accepted ${DENY_ROLE}'s credentials within 2 minutes (last answer: ${deny_id_err})" >&2
    exit 1
  fi
  case "${DENY_ARN}" in
    *":assumed-role/${DENY_ROLE}/"*) ;;
    *)
      echo "[verify] FAIL: precondition -- the role's commands run as '${DENY_ARN}', not ${DENY_ROLE}" >&2
      exit 1
      ;;
  esac
}

echo "[verify] step 1: baseline deploy (Target = cdkd-rdfr-target-a)"
env -u TARGET_SUFFIX -u BREAK -u CERT_MODE ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}"
if ! present_eventually aws iam get-policy --policy-arn "${TARGET_A}"; then
  echo "[verify] FAIL: ${TARGET_A} does not read back after step 1" >&2
  exit 1
fi
STATE_1_ID="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '.resources.Target.physicalId // "<absent>"')"
if [ "${STATE_1_ID}" != "${TARGET_A}" ]; then
  echo "[verify] FAIL: state's Target is '${STATE_1_ID}' after step 1 (expected ${TARGET_A})" >&2
  exit 1
fi
STATE_1_LEAVES="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -c '[.resources.Target.noEchoLeaves // [] | .[] | select(. == ["Description"])] | length')"
if [ "${STATE_1_LEAVES}" != "1" ]; then
  echo "[verify] FAIL: precondition -- state's Target does not name Description in noEchoLeaves after step 1, so step 2 would not exercise the NoEcho record's deferral (go-to-k/cdkd#6445)" >&2
  exit 1
fi
if ! roles_eventually "${TARGET_A}" "${HOLDER}"; then
  echo "[verify] FAIL: ${TARGET_A} is not attached to exactly ${HOLDER} after step 1 (attached: '${ROLES_SEEN}')" >&2
  exit 1
fi

echo "[verify] step 2: a role that may not delete ${TARGET_A} nor create ${BREAKER}"
TRUST="$(node -e 'process.stdout.write(JSON.stringify({Version:"2012-10-17",Statement:[{Effect:"Allow",Principal:{AWS:`arn:aws:iam::${process.argv[1]}:root`},Action:"sts:AssumeRole",Condition:{StringEquals:{"aws:userid":process.argv[2]}}}]}))' "${ACCOUNT_ID}" "${CALLER_USERID}")"
# Keep least-privilege: no credential, PassRole or other role/user write; role read is needed to
# confirm the attach.
DENY_POLICY="$(node -e 'const [bucket,stack,acct]=process.argv.slice(1);const p=`arn:aws:iam::${acct}:policy/`;process.stdout.write(JSON.stringify({Version:"2012-10-17",Statement:[{Effect:"Allow",Action:["s3:ListBucket","s3:ListBucketVersions","s3:GetBucketLocation","s3:GetReplicationConfiguration"],Resource:`arn:aws:s3:::${bucket}`},{Effect:"Allow",Action:["s3:GetObject","s3:PutObject","s3:DeleteObject","s3:DeleteObjectVersion"],Resource:`arn:aws:s3:::${bucket}/cdkd/${stack}/*`},{Effect:"Allow",Action:["iam:CreatePolicy","iam:TagPolicy","iam:GetPolicy","iam:GetPolicyVersion","iam:ListPolicyVersions","iam:ListPolicyTags","iam:ListEntitiesForPolicy","iam:DeletePolicy","iam:DeletePolicyVersion"],Resource:`${p}cdkd-rdfr-*`},{Effect:"Allow",Action:["iam:AttachRolePolicy","iam:DetachRolePolicy"],Resource:`arn:aws:iam::${acct}:role/cdkd-rdfr-holder`,Condition:{ArnLike:{"iam:PolicyARN":`${p}cdkd-rdfr-*`}}},{Effect:"Allow",Action:"iam:GetRole",Resource:`arn:aws:iam::${acct}:role/cdkd-rdfr-holder`},{Effect:"Allow",Action:["ssm:GetParameter","ssm:GetParameters"],Resource:`arn:aws:ssm:*:${acct}:parameter/cdk-bootstrap/*`},{Effect:"Allow",Action:["kms:Decrypt","kms:GenerateDataKey"],Resource:`arn:aws:kms:*:${acct}:key/*`,Condition:{StringLike:{"kms:ViaService":"s3.*.amazonaws.com"}}},{Effect:"Allow",Action:["cloudformation:Describe*","cloudformation:List*","iam:ListPolicies","sts:GetCallerIdentity"],Resource:"*"},{Effect:"Deny",Action:["iam:DeletePolicy","iam:DeletePolicyVersion"],Resource:`${p}cdkd-rdfr-target-a`},{Effect:"Deny",Action:"iam:CreatePolicy",Resource:`${p}cdkd-rdfr-breaker`},{Effect:"Deny",Action:["iam:PassRole","sts:AssumeRole"],Resource:"*"}]}))' "${STATE_BUCKET}" "${STACK}" "${ACCOUNT_ID}")"
make_deny_role "${DENY_POLICY}"
# Wait for the EXPLICIT deny (implicit until the policy binds), so an inline delete cannot remove
# the old policy.
DENY_PROBE=""
for _ in $(seq 1 24); do
  if DENY_PROBE="$(as_deny_role aws iam delete-policy --policy-arn "${TARGET_A}" 2>&1)"; then
    echo "[verify] FAIL: precondition -- ${DENY_ROLE} DELETED ${TARGET_A} (its policy must refuse that DeletePolicy)" >&2
    exit 1
  elif grep -qi 'explicit deny' <<<"${DENY_PROBE}"; then
    break
  fi
  sleep 5
done
if ! grep -qi 'explicit deny' <<<"${DENY_PROBE}"; then
  echo "[verify] FAIL: precondition -- ${DENY_ROLE}'s explicit deny on DeletePolicy never bound within 2 minutes (last answer: ${DENY_PROBE:-<allowed>})" >&2
  exit 1
fi
ALLOW_PROBE=""
for _ in $(seq 1 24); do
  if ALLOW_PROBE="$(as_deny_role aws iam get-policy --policy-arn "${TARGET_A}" \
    --query 'Policy.Arn' --output text 2>&1)" && [ "${ALLOW_PROBE}" = "${TARGET_A}" ]; then
    break
  fi
  ALLOW_PROBE=""
  sleep 5
done
if [ -z "${ALLOW_PROBE}" ]; then
  echo "[verify] FAIL: precondition -- ${DENY_ROLE} could not GetPolicy ${TARGET_A} within 2 minutes" >&2
  exit 1
fi

echo "[verify] step 2a: replacing deploy as ${DENY_ROLE}: the old policy's delete waits for the cleanup phase, then Breaker fails the deploy"
set +e
as_deny_role env -u CERT_MODE TARGET_SUFFIX=b BREAK=true ${CLI} deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" > "${LOG_DIR}/deploy.log" 2>&1
DEPLOY_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/deploy.log" || true
if [ "${DEPLOY_RC}" -eq 0 ]; then
  echo "[verify] FAIL: the deploy as ${DENY_ROLE} unexpectedly SUCCEEDED (Breaker's create must be refused)" >&2
  exit 1
fi
DEPLOY_FLAT="$(sed 's/\x1b\[[0-9;]*m//g' "${LOG_DIR}/deploy.log" | tr '\n' ' ' | tr -s ' ')"
if ! grep -qF "Failed to create IAM managed policy Breaker: AccessDenied" <<<"${DEPLOY_FLAT}"; then
  echo "[verify] FAIL: precondition -- the deploy did not fail on the role's explicit deny of Breaker's create (output above)" >&2
  exit 1
fi
if ! present_eventually aws iam get-policy --policy-arn "${TARGET_A}"; then
  echo "[verify] FAIL: ${TARGET_A} is gone after step 2a (its delete must wait for the cleanup phase, which a failed deploy never reaches)" >&2
  exit 1
fi
if ! roles_eventually "${TARGET_A}" "${HOLDER}"; then
  echo "[verify] FAIL: ${TARGET_A} is attached to '${ROLES_SEEN}' after step 2a (expected ${HOLDER}): its delete ran inline and stripped it -- go-to-k/cdkd#6445: a record holding a NoEcho value must defer its delete (output above)" >&2
  exit 1
fi
assert_gone_eventually "the replacement's new policy ${TARGET_B} still exists after the rollback re-adopted ${TARGET_A}" \
  aws iam get-policy --policy-arn "${TARGET_B}"
assert_gone "${BREAKER} exists after step 2a (its create must be refused)" \
  aws iam get-policy --policy-arn "${BREAKER}"
if grep -qF "Deleting old Target (${TARGET_A})..." <<<"${DEPLOY_FLAT}"; then
  echo "[verify] FAIL: the deploy deleted the old Target (${TARGET_A}) inline, right after the create -- go-to-k/cdkd#6445: a record holding a NoEcho value must defer its delete (output above)" >&2
  exit 1
fi
if ! grep -qF "Old Target (${TARGET_A}) is deleted after the rest of the deploy succeeds" <<<"${DEPLOY_FLAT}"; then
  echo "[verify] FAIL: the deploy did not report deferring the old Target's delete to the cleanup phase -- the deferral's wording drifted, or the replacement took another route (output above)" >&2
  exit 1
fi
if ! grep -qF "the old resource of Target (${TARGET_A}) was not deleted yet — re-adopting it" <<<"${DEPLOY_FLAT}"; then
  echo "[verify] FAIL: the rollback did not report re-adopting the old Target (${TARGET_A}) whose delete was never sent (output above)" >&2
  exit 1
fi
if grep -qF "Rollback failed for Target" <<<"${DEPLOY_FLAT}"; then
  echo "[verify] FAIL: the rollback of Target failed (output above)" >&2
  exit 1
fi
STATE_2="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
STATE_2_ID="$(printf '%s' "${STATE_2}" | jq -r '.resources.Target.physicalId // "<absent>"')"
if [ "${STATE_2_ID}" != "${TARGET_A}" ]; then
  echo "[verify] FAIL: state's Target is '${STATE_2_ID}' after the rollback (expected the re-adopted ${TARGET_A})" >&2
  exit 1
fi
if [ "$(printf '%s' "${STATE_2}" | jq '(.supersededResources // []) | length')" != "0" ]; then
  echo "[verify] FAIL: state still lists a superseded resource after the rollback re-adopted ${TARGET_A}" >&2
  exit 1
fi
if [ "$(printf '%s' "${STATE_2}" | jq '.resources | has("Breaker")')" != "false" ]; then
  echo "[verify] FAIL: state records Breaker after the rollback" >&2
  exit 1
fi
if grep -qF "RdfrNoEchoTargetNote7c1e" <<<"${STATE_2}"; then
  echo "[verify] FAIL: state holds Target's NoEcho Description in plaintext after step 2a" >&2
  exit 1
fi
JOURNAL_LEFT="$(aws s3 cp "s3://${STATE_BUCKET}/${JOURNAL_KEY}" -)" \
  || { echo "[verify] FAIL: could not read the journal ${JOURNAL_KEY} after the rollback" >&2; exit 1; }
JOURNAL_SHAPE="$(printf '%s' "${JOURNAL_LEFT}" | jq -c '[([.segments[]?.operations[]?] | length), [.segments[]?.failedOperations[]?.logicalId]]')"
if [ "${JOURNAL_SHAPE}" != '[0,["Breaker"]]' ]; then
  echo "[verify] FAIL: the journal after the clean rollback is ${JOURNAL_SHAPE} (expected [0,[\"Breaker\"]]: no completed operation left, only the failed Breaker)" >&2
  exit 1
fi
echo "[verify] step 2a ok: the rollback re-adopted ${TARGET_A}, still on ${HOLDER}, and deleted ${TARGET_B} (deploy rc=${DEPLOY_RC})"

echo "[verify] step 2b: the same deploy with --no-rollback: the old policy stays in state as superseded"
set +e
as_deny_role env -u CERT_MODE TARGET_SUFFIX=b BREAK=true ${CLI} deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --no-rollback > "${LOG_DIR}/deploy-nr.log" 2>&1
DEPLOY_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/deploy-nr.log" || true
# The role stays flagged until confirmed gone, so cleanup can retry the delete.
unset DENY_AK DENY_SK DENY_ST
delete_deny_role
for _ in $(seq 1 12); do
  if gone_probe aws iam get-role --role-name "${DENY_ROLE}"; then break; fi
  sleep 5
done
assert_gone "role ${DENY_ROLE} still exists a minute after its delete" aws iam get-role --role-name "${DENY_ROLE}"
DENY_ROLE_CREATED=""
if [ "${DEPLOY_RC}" -eq 0 ]; then
  echo "[verify] FAIL: the --no-rollback deploy as ${DENY_ROLE} unexpectedly SUCCEEDED (Breaker's create must be refused)" >&2
  exit 1
fi
NR_FLAT="$(sed 's/\x1b\[[0-9;]*m//g' "${LOG_DIR}/deploy-nr.log" | tr '\n' ' ' | tr -s ' ')"
if ! grep -qF "Failed to create IAM managed policy Breaker: AccessDenied" <<<"${NR_FLAT}"; then
  echo "[verify] FAIL: precondition -- the --no-rollback deploy did not fail on the role's explicit deny of Breaker's create (output above)" >&2
  exit 1
fi
if ! roles_eventually "${TARGET_A}" "${HOLDER}"; then
  echo "[verify] FAIL: ${TARGET_A} is attached to '${ROLES_SEEN}' after step 2b (expected ${HOLDER}: its delete is never sent by a failed deploy)" >&2
  exit 1
fi
if ! present_eventually aws iam get-policy --policy-arn "${TARGET_B}"; then
  echo "[verify] FAIL: the replacement's new policy ${TARGET_B} is gone after the --no-rollback deploy" >&2
  exit 1
fi
STATE_2B="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
if [ "$(printf '%s' "${STATE_2B}" | jq -r '.resources.Target.physicalId // "<absent>"')" != "${TARGET_B}" ]; then
  echo "[verify] FAIL: state's Target is not ${TARGET_B} after the --no-rollback deploy" >&2
  exit 1
fi
SUPERSEDED_2B="$(printf '%s' "${STATE_2B}" | jq -c '[(.supersededResources // [])[] | select(.logicalId == "Target") | [.state.physicalId, ([.state.noEchoLeaves // [] | .[] | select(. == ["Description"])] | length)]]')"
if [ "${SUPERSEDED_2B}" != "[[\"${TARGET_A}\",1]]" ]; then
  echo "[verify] FAIL: state's supersededResources is '${SUPERSEDED_2B}' after the --no-rollback deploy (expected the old Target ${TARGET_A}, its NoEcho Description position kept) -- go-to-k/cdkd#6445" >&2
  exit 1
fi
if [ "$(printf '%s' "${STATE_2B}" | jq -r '[(.supersededResources // [])[] | select(.logicalId == "Target") | .state.properties.Description][0] // "<absent>"')" != "***" ]; then
  echo "[verify] FAIL: the superseded old Target's Description is not the '***' mask after step 2b" >&2
  exit 1
fi
if grep -qF "RdfrNoEchoTargetNote7c1e" <<<"${STATE_2B}"; then
  echo "[verify] FAIL: state holds Target's NoEcho Description in plaintext after step 2b" >&2
  exit 1
fi
if ! grep -qF "Old Target (${TARGET_A}) was not deleted: the deploy failed first. A rollback of the deploy adopts it again; otherwise cdkd keeps it in state, and the next deploy deletes it" <<<"${NR_FLAT}"; then
  echo "[verify] FAIL: the --no-rollback deploy did not say the old Target stays in state for the next deploy (output above)" >&2
  exit 1
fi
NR_JOURNAL_TARGET="$(aws s3 cp "s3://${STATE_BUCKET}/${JOURNAL_KEY}" - | jq -c '[.segments[-1].operations[]? | select(.logicalId == "Target") | .oldResourceMaySurvive]')" \
  || { echo "[verify] FAIL: could not read the journal ${JOURNAL_KEY} after the --no-rollback deploy" >&2; exit 1; }
if [ "${NR_JOURNAL_TARGET}" != '["deferred"]' ]; then
  echo "[verify] FAIL: the --no-rollback deploy's journal segment does not hold Target's replacement as deferred (got ${NR_JOURNAL_TARGET})" >&2
  exit 1
fi
echo "[verify] step 2b: delete ${TARGET_A} out of band, then cdkd rollback: it finds the old policy gone and must not re-create it from a masked NoEcho baseline"
( set +eu; aws iam detach-role-policy --role-name "${HOLDER}" --policy-arn "${TARGET_A}" >/dev/null 2>&1; true )
delete_policy_by_arn "${TARGET_A}"
assert_gone_eventually "${TARGET_A} still exists after its delete by hand" \
  aws iam get-policy --policy-arn "${TARGET_A}"
# A stale IAM read would re-adopt the deleted policy and consume the journal: require 5
# consecutive gone probes.
GONE_STREAK=0
for _ in $(seq 1 40); do
  if gone_probe aws iam get-policy --policy-arn "${TARGET_A}"; then
    GONE_STREAK=$((GONE_STREAK + 1))
    [ "${GONE_STREAK}" -ge 5 ] && break
  else
    GONE_STREAK=0
  fi
  sleep 5
done
if [ "${GONE_STREAK}" -lt 5 ]; then
  echo "[verify] FAIL: ${TARGET_A} did not read gone on five consecutive probes after its delete by hand" >&2
  exit 1
fi
set +e
env -u TARGET_SUFFIX -u BREAK -u CERT_MODE ${CLI} rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --force \
  > "${LOG_DIR}/rollback.log" 2>&1
RB_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/rollback.log" || true
if [ "${RB_RC}" -eq 0 ]; then
  echo "[verify] FAIL: cdkd rollback SUCCEEDED, but Target's baseline holds its NoEcho Description only as the mask, so re-creating the old policy must be refused (output above)" >&2
  exit 1
fi
assert_gone "cdkd rollback re-created ${TARGET_A} although its baseline holds the NoEcho Description only as the mask" \
  aws iam get-policy --policy-arn "${TARGET_A}"
if ! present_eventually aws iam get-policy --policy-arn "${TARGET_B}"; then
  echo "[verify] FAIL: the replacement's new policy ${TARGET_B} is gone after the refused cdkd rollback (the refusal must send nothing)" >&2
  exit 1
fi
if ! roles_eventually "${TARGET_B}" "${HOLDER}"; then
  echo "[verify] FAIL: ${TARGET_B} is attached to '${ROLES_SEEN}' after the refused cdkd rollback (expected ${HOLDER})" >&2
  exit 1
fi
STATE_2C_ID="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '.resources.Target.physicalId // "<absent>"')"
if [ "${STATE_2C_ID}" != "${TARGET_B}" ]; then
  echo "[verify] FAIL: state's Target is '${STATE_2C_ID}' after the refused cdkd rollback (expected ${TARGET_B})" >&2
  exit 1
fi
if gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"; then
  echo "[verify] FAIL: the refused cdkd rollback dropped the journal ${JOURNAL_KEY}" >&2
  exit 1
fi
RB_PLAIN="$(sed 's/\x1b\[[0-9;]*m//g' "${LOG_DIR}/rollback.log")"
if ! grep -qF "Rollback: the old resource of Target (${TARGET_A}) is gone — re-creating it" <<<"${RB_PLAIN}"; then
  echo "[verify] FAIL: cdkd rollback did not report reading the old Target (${TARGET_A}) as gone before the re-create (output above)" >&2
  exit 1
fi
# Capture first: a `grep | grep -q` pipe can SIGPIPE under pipefail.
RB_REFUSAL="$(grep -F "Cannot re-create Target while reversing its replacement" <<<"${RB_PLAIN}" || true)"
if ! grep -qF "holds a NoEcho value only as the redaction mask" <<<"${RB_REFUSAL}"; then
  if grep -qF "holds a NoEcho value only as the redaction mask" <<<"${RB_PLAIN}"; then
    echo "[verify] FAIL: cdkd rollback refused on the NoEcho mask, but not in the 'Cannot re-create Target while reversing its replacement' words -- the refusal's wording drifted (output above)" >&2
  else
    echo "[verify] FAIL: cdkd rollback did not refuse to re-create Target from a baseline holding its NoEcho value only as the mask (output above)" >&2
  fi
  exit 1
fi
echo "[verify] step 2 ok: the automatic rollback re-adopted the deferred ${TARGET_A}; under --no-rollback it stayed in state as superseded, and once deleted by hand, cdkd rollback found it gone and refused to re-create it from a masked NoEcho baseline, sending nothing (deploy rc=${DEPLOY_RC}, rollback rc=${RB_RC})"

echo "[verify] step 3: destroy"
env -u TARGET_SUFFIX -u BREAK -u CERT_MODE ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force
for a in "${ALL_POLICIES[@]}"; do
  assert_gone_eventually "managed policy ${a} still exists after destroy" \
    aws iam get-policy --policy-arn "${a}"
done
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
assert_gone "rollback journal ${JOURNAL_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"
assert_gone "role ${DENY_ROLE} still exists after the run" \
  aws iam get-role --role-name "${DENY_ROLE}"
assert_gone_eventually "role ${HOLDER} still exists after destroy" \
  aws iam get-role --role-name "${HOLDER}"

echo "[verify] step 4: baseline deploy with Cert (a DNS-validated ACM certificate)"
env -u TARGET_SUFFIX -u BREAK CERT_MODE=dns CDKD_NO_WAIT=true ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}"
CERT_OLD="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '.resources.Cert.physicalId // "<absent>"')"
case "${CERT_OLD}" in
  arn:aws:acm:*) ;;
  *)
    echo "[verify] FAIL: state's Cert is '${CERT_OLD}' after step 4 (expected an ACM certificate ARN)" >&2
    exit 1
    ;;
esac
STEP4_CERTS=""
for _ in $(seq 1 12); do
  STEP4_CERTS="$(cert_arns)"
  [ "${STEP4_CERTS}" = "${CERT_OLD}" ] && break
  sleep 5
done
if [ "${STEP4_CERTS}" != "${CERT_OLD}" ]; then
  echo "[verify] FAIL: the certificates for ${CERT_DOMAIN} after step 4 are '${STEP4_CERTS}' (expected only ${CERT_OLD})" >&2
  exit 1
fi

echo "[verify] step 5: a role that may not delete ${CERT_OLD} nor create ${BREAKER}"
DENY_POLICY="$(node -e 'const [bucket,stack,acct,cert]=process.argv.slice(1);const p=`arn:aws:iam::${acct}:policy/`;process.stdout.write(JSON.stringify({Version:"2012-10-17",Statement:[{Effect:"Allow",Action:["s3:ListBucket","s3:ListBucketVersions","s3:GetBucketLocation","s3:GetReplicationConfiguration"],Resource:`arn:aws:s3:::${bucket}`},{Effect:"Allow",Action:["s3:GetObject","s3:PutObject","s3:DeleteObject","s3:DeleteObjectVersion"],Resource:`arn:aws:s3:::${bucket}/cdkd/${stack}/*`},{Effect:"Allow",Action:["iam:CreatePolicy","iam:TagPolicy","iam:GetPolicy","iam:GetPolicyVersion","iam:ListPolicyVersions","iam:ListPolicyTags","iam:ListEntitiesForPolicy","iam:DeletePolicy","iam:DeletePolicyVersion"],Resource:`${p}cdkd-rdfr-*`},{Effect:"Allow",Action:["acm:RequestCertificate","acm:DescribeCertificate","acm:GetCertificate","acm:ListCertificates","acm:ListTagsForCertificate"],Resource:"*"},{Effect:"Allow",Action:"acm:AddTagsToCertificate",Resource:"*",Condition:{StringEquals:{"aws:RequestTag/cdkd-integ":"rdfr"}}},{Effect:"Allow",Action:"acm:DeleteCertificate",Resource:"*",Condition:{StringEquals:{"aws:ResourceTag/cdkd-integ":"rdfr"}}},{Effect:"Allow",Action:["ssm:GetParameter","ssm:GetParameters"],Resource:`arn:aws:ssm:*:${acct}:parameter/cdk-bootstrap/*`},{Effect:"Allow",Action:["kms:Decrypt","kms:GenerateDataKey"],Resource:`arn:aws:kms:*:${acct}:key/*`,Condition:{StringLike:{"kms:ViaService":"s3.*.amazonaws.com"}}},{Effect:"Allow",Action:["cloudformation:Describe*","cloudformation:List*","iam:ListPolicies","sts:GetCallerIdentity"],Resource:"*"},{Effect:"Deny",Action:"acm:DeleteCertificate",Resource:cert},{Effect:"Deny",Action:"iam:CreatePolicy",Resource:`${p}cdkd-rdfr-breaker`},{Effect:"Deny",Action:["iam:PassRole","sts:AssumeRole"],Resource:"*"}]}))' "${STATE_BUCKET}" "${STACK}" "${ACCOUNT_ID}" "${CERT_OLD}")"
make_deny_role "${DENY_POLICY}"
# Wait for the EXPLICIT deny to bind, so neither this probe nor an early delete can remove the old
# certificate.
DENY_PROBE=""
for _ in $(seq 1 24); do
  if DENY_PROBE="$(as_deny_role aws acm delete-certificate --certificate-arn "${CERT_OLD}" 2>&1)"; then
    echo "[verify] FAIL: precondition -- ${DENY_ROLE} DELETED ${CERT_OLD} (its policy must refuse that DeleteCertificate)" >&2
    exit 1
  elif grep -qi 'explicit deny' <<<"${DENY_PROBE}"; then
    break
  fi
  sleep 5
done
if ! grep -qi 'explicit deny' <<<"${DENY_PROBE}"; then
  echo "[verify] FAIL: precondition -- ${DENY_ROLE}'s explicit deny on DeleteCertificate never bound within 2 minutes (last answer: ${DENY_PROBE:-<allowed>})" >&2
  exit 1
fi
ALLOW_PROBE=""
for _ in $(seq 1 24); do
  if ALLOW_PROBE="$(as_deny_role aws acm describe-certificate --certificate-arn "${CERT_OLD}" \
    --query 'Certificate.CertificateArn' --output text 2>&1)" && [ "${ALLOW_PROBE}" = "${CERT_OLD}" ]; then
    break
  fi
  ALLOW_PROBE=""
  sleep 5
done
if [ -z "${ALLOW_PROBE}" ]; then
  echo "[verify] FAIL: precondition -- ${DENY_ROLE} could not DescribeCertificate ${CERT_OLD} within 2 minutes" >&2
  exit 1
fi

echo "[verify] step 5: ValidationMethod change as ${DENY_ROLE}: the engine replaces the certificate, defers the old one's delete, then Breaker fails the deploy"
set +e
as_deny_role env -u TARGET_SUFFIX CERT_MODE=email BREAK=true CDKD_NO_WAIT=true ${CLI} deploy --force-stateful-recreation "${STACK}" \
  --state-bucket "${STATE_BUCKET}" > "${LOG_DIR}/deploy-cert.log" 2>&1
DEPLOY_RC=$?
set -e
sed 's/^/  /' "${LOG_DIR}/deploy-cert.log" || true
unset DENY_AK DENY_SK DENY_ST
delete_deny_role
for _ in $(seq 1 12); do
  if gone_probe aws iam get-role --role-name "${DENY_ROLE}"; then break; fi
  sleep 5
done
assert_gone "role ${DENY_ROLE} still exists a minute after its delete" aws iam get-role --role-name "${DENY_ROLE}"
DENY_ROLE_CREATED=""
if [ "${DEPLOY_RC}" -eq 0 ]; then
  echo "[verify] FAIL: the deploy as ${DENY_ROLE} unexpectedly SUCCEEDED (Breaker's create must be refused)" >&2
  exit 1
fi
DEPLOY_FLAT="$(sed 's/\x1b\[[0-9;]*m//g' "${LOG_DIR}/deploy-cert.log" | tr '\n' ' ' | tr -s ' ')"
if ! grep -qF "Replacing Cert (AWS::CertificateManager::Certificate) - immutable properties changed: ValidationMethod" <<<"${DEPLOY_FLAT}"; then
  echo "[verify] FAIL: precondition -- the deploy did not report the engine's ValidationMethod replacement of Cert (go-to-k/cdkd#6515; output above)" >&2
  exit 1
fi
if grep -qF "Failed to delete old ACM certificate" <<<"${DEPLOY_FLAT}" \
  || grep -qF "Could not delete old Cert" <<<"${DEPLOY_FLAT}"; then
  echo "[verify] FAIL: the deploy sent the old certificate's delete before the cleanup phase (the role's deny refused it) -- its delete must wait for the cleanup phase (go-to-k/cdkd#6374; output above)" >&2
  exit 1
fi
if ! grep -qF "Old Cert (${CERT_OLD}) is deleted after the rest of the deploy succeeds" <<<"${DEPLOY_FLAT}"; then
  echo "[verify] FAIL: the deploy did not report deferring the old certificate's delete to the cleanup phase -- the deferral's wording drifted, or the replacement took another route (output above)" >&2
  exit 1
fi
if ! grep -qF "Failed to create IAM managed policy Breaker" <<<"${DEPLOY_FLAT}"; then
  echo "[verify] FAIL: precondition -- the deploy did not fail on Breaker's create (output above)" >&2
  exit 1
fi
if ! grep -qF "the old resource of Cert (${CERT_OLD}) was not deleted yet — re-adopting it" <<<"${DEPLOY_FLAT}"; then
  echo "[verify] FAIL: the rollback did not report re-adopting the old certificate (${CERT_OLD}) whose delete was never sent (output above)" >&2
  exit 1
fi
if grep -qF "Rollback failed for Cert" <<<"${DEPLOY_FLAT}"; then
  echo "[verify] FAIL: the rollback of Cert failed (output above)" >&2
  exit 1
fi
STEP5_CERTS=""
for _ in $(seq 1 12); do
  STEP5_CERTS="$(cert_arns)"
  [ "${STEP5_CERTS}" = "${CERT_OLD}" ] && break
  sleep 5
done
if [ "${STEP5_CERTS}" != "${CERT_OLD}" ]; then
  echo "[verify] FAIL: the certificates for ${CERT_DOMAIN} after step 5 are '${STEP5_CERTS}' (expected only the re-adopted ${CERT_OLD}: no copy of it, and the replacement deleted)" >&2
  exit 1
fi
STATE_5="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"
STATE_5_ID="$(printf '%s' "${STATE_5}" | jq -r '.resources.Cert.physicalId // "<absent>"')"
if [ "${STATE_5_ID}" != "${CERT_OLD}" ]; then
  echo "[verify] FAIL: state's Cert is '${STATE_5_ID}' after the rollback (expected the re-adopted ${CERT_OLD})" >&2
  exit 1
fi
if [ "$(printf '%s' "${STATE_5}" | jq '(.supersededResources // []) | length')" != "0" ]; then
  echo "[verify] FAIL: state still lists a superseded resource after the rollback re-adopted ${CERT_OLD}" >&2
  exit 1
fi
echo "[verify] step 5 ok: the rollback re-adopted ${CERT_OLD} instead of requesting a copy, and deleted the replacement (deploy rc=${DEPLOY_RC})"

echo "[verify] step 6: destroy"
env -u TARGET_SUFFIX -u BREAK CERT_MODE=email ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force
for a in "${ALL_POLICIES[@]}"; do
  assert_gone_eventually "managed policy ${a} still exists after destroy" \
    aws iam get-policy --policy-arn "${a}"
done
assert_gone_eventually "certificate ${CERT_OLD} still exists after destroy" \
  aws acm describe-certificate --certificate-arn "${CERT_OLD}"
LEFT_CERTS="$(cert_arns)"
if [ -n "${LEFT_CERTS}" ]; then
  echo "[verify] FAIL: certificates for ${CERT_DOMAIN} remain after destroy: ${LEFT_CERTS}" >&2
  exit 1
fi
assert_gone "state file ${STATE_KEY} still exists after step 6's destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
assert_gone "rollback journal ${JOURNAL_KEY} still exists after step 6's destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"
assert_gone "role ${DENY_ROLE} still exists after the run" \
  aws iam get-role --role-name "${DENY_ROLE}"
assert_gone_eventually "role ${HOLDER} still exists after destroy" \
  aws iam get-role --role-name "${HOLDER}"

trap - EXIT INT TERM
rm -rf "${LOG_DIR}"
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "replaced-delete-failed-rollback state teardown"

echo "[verify] PASS -- a replaced policy holding a NoEcho value waited for the cleanup phase and the rollback re-adopted it whole (go-to-k/cdkd#6445); under --no-rollback it stayed in state, and cdkd rollback read it as gone once deleted by hand (go-to-k/cdkd#2631) and refused to re-create it from a masked NoEcho baseline; and the rollback re-adopted an engine-replaced certificate whose delete waited for the cleanup phase (go-to-k/cdkd#6515, #6374)"
