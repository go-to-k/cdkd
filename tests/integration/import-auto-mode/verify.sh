#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

# The root pnpm install skips fixture deps; without them `npx cdk` may run a stale global CLI.
[ -x "${PWD}/node_modules/.bin/cdk" ] || npm install
export PATH="${PWD}/node_modules/.bin:${PATH}"

STACK="CdkdImportAutoModeExample"
REGION="${AWS_REGION:-us-east-1}"
LOCAL_DIST="${PWD}/../../../dist/cli.js"

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET env var is required" >&2
  exit 1
fi
if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: built CLI not found at ${LOCAL_DIST} — run 'vp run build' from the repo root" >&2
  exit 1
fi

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

IMPORT_LOG=""
cleanup() {
  rc=$?
  ( set +eu
    [ -n "${IMPORT_LOG}" ] && rm -f "${IMPORT_LOG}"
    echo "==> Cleanup: dropping cdkd state + the CloudFormation stack"
    node "${LOCAL_DIST}" state orphan "${STACK}" --state-bucket "${STATE_BUCKET}" --yes >/dev/null 2>&1
    npx cdk destroy "${STACK}" --force >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/" --recursive >/dev/null 2>&1
  )
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

echo "==> region=${REGION} stack=${STACK} state-bucket=${STATE_BUCKET}"

echo "==> Pre-flight: no leftovers from an earlier run"
if aws cloudformation describe-stacks --region "${REGION}" --stack-name "${STACK}" >/dev/null 2>&1; then
  echo "FAIL: CloudFormation stack ${STACK} already exists — clean it up first" >&2
  exit 1
fi
echo "==> Pre-flight ok"

echo "==> Phase 1: deploy with UPSTREAM cdk deploy (the adoption scenario)"
npx cdk deploy "${STACK}" --require-approval never
echo "==> Phase 1 ok: cdk deploy exited 0"

echo "==> Phase 2: confirm the premise — CFn-generated name, and NO aws:cdk:path tag"
POLICY_ARN="$(aws cloudformation describe-stack-resources --region "${REGION}" \
  --stack-name "${STACK}" \
  --query 'StackResources[?ResourceType==`AWS::IAM::ManagedPolicy`]|[0].PhysicalResourceId' \
  --output text)"
if [ -z "${POLICY_ARN}" ] || [ "${POLICY_ARN}" = "None" ]; then
  echo "FAIL: could not resolve the policy ARN from the CloudFormation stack" >&2
  exit 1
fi
echo "    policy=${POLICY_ARN}"

# CFn names it `<Stack>-<LogicalId>-<random>`; the id has a hash suffix, so no dash directly
# follows `Policy`.
case "${POLICY_ARN}" in
  *"${STACK}-Policy"*) ;;
  *)
    echo "FAIL: policy name is not CloudFormation-generated (${POLICY_ARN})." >&2
    echo "      This fixture is only meaningful without an explicit physical name." >&2
    exit 1
    ;;
esac

CDK_PATH_TAG="$(aws iam list-policy-tags --policy-arn "${POLICY_ARN}" \
  --query 'Tags[?Key==`aws:cdk:path`].Value' --output text)"
if [ -n "${CDK_PATH_TAG}" ]; then
  echo "FAIL: the policy carries an aws:cdk:path tag (${CDK_PATH_TAG})." >&2
  echo "      AWS is documented to reject aws:-prefixed tags; if this ever" >&2
  echo "      becomes possible the tag walk is viable again and #1128's" >&2
  echo "      CloudFormation lookup should be revisited." >&2
  exit 1
fi
echo "==> Phase 2 ok: CFn-generated name, no aws:cdk:path tag (tag walk cannot match)"

echo "==> Phase 2b: confirm the #1651 premise — CFn's table id is the BARE name"
CFN_TABLE_ID="$(aws cloudformation describe-stack-resources --region "${REGION}" \
  --stack-name "${STACK}" \
  --query 'StackResources[?ResourceType==`AWS::Glue::Table`]|[0].PhysicalResourceId' \
  --output text)"
CFN_DB_ID="$(aws cloudformation describe-stack-resources --region "${REGION}" \
  --stack-name "${STACK}" \
  --query 'StackResources[?ResourceType==`AWS::Glue::Database`]|[0].PhysicalResourceId' \
  --output text)"
for pair in "table:${CFN_TABLE_ID}" "database:${CFN_DB_ID}"; do
  kind="${pair%%:*}"
  value="${pair#*:}"
  if [ -z "${value}" ] || [ "${value}" = "None" ]; then
    echo "FAIL: could not resolve the Glue ${kind} physical id from the CloudFormation stack" >&2
    exit 1
  fi
done
case "${CFN_TABLE_ID}" in
  *"|"*)
    echo "FAIL: CloudFormation reported a COMPOSITE table id (${CFN_TABLE_ID})." >&2
    echo "      #1651 assumes CFn's id is the bare table name; if that changed," >&2
    echo "      resolveTableIdentity's discriminator must be revisited." >&2
    exit 1
    ;;
esac
if [ "${CFN_TABLE_ID}" != "cdkd_import_auto_mode_table" ]; then
  echo "FAIL: unexpected CFn table id: ${CFN_TABLE_ID}" >&2
  exit 1
fi
echo "    cfn table id=${CFN_TABLE_ID} (bare), database=${CFN_DB_ID}"
echo "==> Phase 2b ok: CFn's table physicalId is the bare name, not cdkd's composite"

echo "==> Phase 3: cdkd import ${STACK} — AUTO mode, no override flags"
# No --resource or --migrate-from-cloudformation: auto mode is under test. `import` takes no
# --region.
IMPORT_LOG="$(mktemp)"  # removed by cleanup() on failure, explicitly at the end on success
AWS_REGION="${REGION}" node "${LOCAL_DIST}" import "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --yes \
  --verbose 2>&1 | tee "${IMPORT_LOG}"

# 3 = policy, database, table. If an importable resource is added, tighten this so it still proves
# the table.
if ! grep -qE "Resolved 3 physical ID\(s\) from CloudFormation stack" "${IMPORT_LOG}"; then
  echo "FAIL: import did not resolve all 3 physical ids from CloudFormation." >&2
  echo "      Without the CFn-derived override for the table, phase 4b passes" >&2
  echo "      via the template fallback and tests nothing (#1651)." >&2
  grep -iE "Resolved .* physical|Summary:" "${IMPORT_LOG}" >&2 || true
  exit 1
fi
if ! grep -qE "3 imported, 0 not found" "${IMPORT_LOG}"; then
  echo "FAIL: import summary is not '3 imported, 0 not found'" >&2
  grep -iE "Summary:" "${IMPORT_LOG}" >&2 || true
  exit 1
fi
echo "==> Phase 3 ok: import exited 0, all 3 ids resolved from CloudFormation"

echo "==> Phase 4: assert the resource was actually adopted"
STATE_JSON="$(AWS_REGION="${REGION}" node "${LOCAL_DIST}" state show "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --json)"
# Look up by type: CDK hashes logical ids.
IMPORTED="$(printf '%s' "${STATE_JSON}" | python3 -c '
import sys, json
res = json.load(sys.stdin)["state"]["resources"]
hits = [r["physicalId"] for r in res.values() if r["resourceType"] == "AWS::IAM::ManagedPolicy"]
if len(hits) != 1:
    sys.exit(f"expected exactly 1 imported ManagedPolicy row, got {len(hits)}: {list(res)}")
print(hits[0])
')"

if [ "${IMPORTED}" != "${POLICY_ARN}" ]; then
  echo "FAIL: state physicalId mismatch" >&2
  echo "      expected: ${POLICY_ARN}" >&2
  echo "      actual:   ${IMPORTED}" >&2
  exit 1
fi
echo "==> Phase 4 ok: Policy adopted as ${IMPORTED}"

echo "==> Phase 4b: assert the Glue table was adopted under cdkd's COMPOSITE id"
GLUE_ROWS="$(printf '%s' "${STATE_JSON}" | python3 -c '
import sys, json
res = json.load(sys.stdin)["state"]["resources"]
want = ["AWS::Glue::Database", "AWS::Glue::Table"]
hits = {}
for row in res.values():
    if row["resourceType"] in want:
        hits.setdefault(row["resourceType"], []).append(row["physicalId"])
for t in want:
    got = hits.get(t, [])
    if len(got) != 1:
        sys.exit(f"expected exactly 1 imported {t} row, got {len(got)}; state rows: {sorted(res)}")
    print(got[0])
')"
IMPORTED_DB="$(printf '%s\n' "${GLUE_ROWS}" | sed -n 1p)"
IMPORTED_TABLE="$(printf '%s\n' "${GLUE_ROWS}" | sed -n 2p)"

if [ "${IMPORTED_DB}" != "${CFN_DB_ID}" ]; then
  echo "FAIL: Glue database physicalId mismatch" >&2
  echo "      expected: ${CFN_DB_ID}" >&2
  echo "      actual:   ${IMPORTED_DB}" >&2
  exit 1
fi

EXPECTED_TABLE_ID="${CFN_DB_ID}|${CFN_TABLE_ID}"
if [ "${IMPORTED_TABLE}" != "${EXPECTED_TABLE_ID}" ]; then
  echo "FAIL: Glue table was not adopted under cdkd's composite physicalId" >&2
  echo "      expected: ${EXPECTED_TABLE_ID}" >&2
  echo "      actual:   ${IMPORTED_TABLE}" >&2
  echo "      (a bare table name here means the id was recorded in" >&2
  echo "       CloudFormation's shape, which the provider cannot split — #1651)" >&2
  exit 1
fi
echo "==> Phase 4b ok: table adopted as ${IMPORTED_TABLE}, database as ${IMPORTED_DB}"

echo "==> Phase 4c: cdkd import refuses a schema-required property's absence (#7580)"
# `--force` because state exists: without the refusal, this run would rewrite it.
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
ETAG_BEFORE="$(aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" \
  --query ETag --output text)"
REFUSE_LOG="$(mktemp)"
set +e
AWS_REGION="${REGION}" node "${LOCAL_DIST}" import "${STACK}" \
  --state-bucket "${STATE_BUCKET}" -c cdkdImportNoRoles=1 \
  --yes --force >"${REFUSE_LOG}" 2>&1
REFUSE_RC=$?
set -e
if [ "${REFUSE_RC}" -eq 0 ]; then
  echo "FAIL: cdkd import accepted an instance profile without Roles" >&2
  cat "${REFUSE_LOG}" >&2
  rm -f "${REFUSE_LOG}"
  exit 1
fi
if ! grep -qF "(AWS::IAM::InstanceProfile): missing required property Roles" "${REFUSE_LOG}" ||
  ! grep -qF "nothing was imported and cdkd state was not written" "${REFUSE_LOG}"; then
  echo "FAIL: cdkd import failed, but not with the required-property refusal" >&2
  cat "${REFUSE_LOG}" >&2
  rm -f "${REFUSE_LOG}"
  exit 1
fi
rm -f "${REFUSE_LOG}"
ETAG_AFTER="$(aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" \
  --query ETag --output text)"
if [ "${ETAG_AFTER}" != "${ETAG_BEFORE}" ]; then
  echo "FAIL: state.json changed (${ETAG_BEFORE} -> ${ETAG_AFTER}) although the import refused" >&2
  exit 1
fi
echo "==> Phase 4c ok: refused with the required-property message, state.json unchanged"

echo "==> Phase 4d: cdkd import refuses a property the type does not have (#7590)"
REFUSE_LOG="$(mktemp)"
set +e
AWS_REGION="${REGION}" node "${LOCAL_DIST}" import "${STACK}" \
  --state-bucket "${STATE_BUCKET}" -c cdkdImportUndeclaredKey=1 \
  --yes --force >"${REFUSE_LOG}" 2>&1
REFUSE_RC=$?
set -e
if [ "${REFUSE_RC}" -eq 0 ]; then
  echo "FAIL: cdkd import accepted a policy declaring CdkdBogus7590" >&2
  cat "${REFUSE_LOG}" >&2
  rm -f "${REFUSE_LOG}"
  exit 1
fi
if ! grep -qF "(AWS::IAM::ManagedPolicy): property CdkdBogus7590" "${REFUSE_LOG}" ||
  ! grep -qF "so nothing was imported and cdkd state was not written" "${REFUSE_LOG}"; then
  echo "FAIL: cdkd import failed, but not with the undeclared-property refusal" >&2
  cat "${REFUSE_LOG}" >&2
  rm -f "${REFUSE_LOG}"
  exit 1
fi
rm -f "${REFUSE_LOG}"
ETAG_AFTER="$(aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" \
  --query ETag --output text)"
if [ "${ETAG_AFTER}" != "${ETAG_BEFORE}" ]; then
  echo "FAIL: state.json changed (${ETAG_BEFORE} -> ${ETAG_AFTER}) although the import refused" >&2
  exit 1
fi
echo "==> Phase 4d ok: refused with the undeclared-property message, state.json unchanged"

echo "==> Phase 5: cdkd destroy + assert the policy is gone"
AWS_REGION="${REGION}" node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --force

assert_gone "policy ${POLICY_ARN} still exists after destroy" \
  aws iam get-policy --policy-arn "${POLICY_ARN}"

assert_gone "glue table ${CFN_TABLE_ID} still exists after destroy" \
  aws glue get-table --region "${REGION}" \
  --database-name "${CFN_DB_ID}" --name "${CFN_TABLE_ID}"

assert_gone "glue database ${CFN_DB_ID} still exists after destroy" \
  aws glue get-database --region "${REGION}" --name "${CFN_DB_ID}"

assert_gone "state.json still present after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" \
  --key "cdkd/${STACK}/${REGION}/state.json"

npx cdk destroy "${STACK}" --force >/dev/null 2>&1 || true

assert_gone "CloudFormation stack ${STACK} still exists after cdk destroy" \
  aws cloudformation describe-stacks --region "${REGION}" --stack-name "${STACK}"

trap - EXIT INT TERM
# The disarmed trap skips cleanup(), so remove the log here.
rm -f "${IMPORT_LOG}"
echo ""
echo "==> All import-auto-mode checks passed"
