#!/usr/bin/env bash
#
# End-to-end real-AWS validation for `cdkd export` (cdkd → CloudFormation).
#
# Variants:
#   default          (no flag) — full 2-phase IMPORT+UPDATE flow
#   dry-run          — `cdkd export --dry-run` prints plan, no AWS write
#   cfn-stack-name   — `--cfn-stack-name <name>` exports under a non-default
#                      CFn stack name (cdkd stack name != CFn stack name)
#   parameter-override — `--parameter Key=Value` overrides the user-declared
#                      `Environment` CfnParameter; new CFn stack should
#                      carry the overridden value as a tag.
#
# Default flow (no variant):
#   1. install + build cdkd (root) + install fixture deps
#   2. cdkd deploy CdkdExportExample
#   3. cdkd export CdkdExportExample --include-non-importable --yes
#   4. Verify CFn stack exists / has every imported type / has the CR
#   5. Verify cdkd state for the stack is GONE
#   6. aws cloudformation delete-stack → wait for delete-complete, then sweep
#      the BucketDeployment handler's log group its late log delivery
#      re-creates, and assert none is left
#   7. cdkd deploy + export CdkdExportNoPhase2 (nothing for phase 2 to
#      create): its CFn stack holds the template's Outputs and export
#      (go-to-k/cdkd#7436), then delete-stack
#   9. twice, cdkd deploy + export CdkdExportInterrupt, sending the export
#      SIGINT right after its inline policy's pre-delete (9a) and once its
#      phase-2 UPDATE is executed (9b): it exits 130 with the role holding the
#      policy again (go-to-k/cdkd#7451); then orphan its record, delete the
#      policy and delete-stack
#      Then (9c) SIGINT while its phase-1 IMPORT change set is created: it
#      exits 130 with no CloudFormation stack, no lock and the record kept
#      (go-to-k/cdkd#7486); then cdkd destroy
#
# Auto-resolves AWS account ID + state bucket. Run from anywhere.
set -euo pipefail

# --- issue #1097 pattern 2: strict gone-probe helpers -----------------------
# A destroy/leak assertion must distinguish "not found" from any other probe
# failure (throttle, auth, network); a blind `if aws ...; then` reads ANY
# failure as "gone" and silently passes the leak check.
# gone_probe returns 0 when the probe fails with a not-found error (resource
# confirmed gone), 1 when the probe succeeds (resource still exists), and
# hard-FAILs the run on any other probe failure (undetermined result).
# The first-arg guard catches a forgotten assert_gone description: without it,
# `assert_gone aws ...` would exec `lambda get-function ...` and the shell's
# "command not found" error would match the signature -- a silent pass.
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
# ---------------------------------------------------------------------------

# A BucketDeployment's destination bucket carries CDK's
# `aws-cdk:cr-owned:<prefix>:<id>` tag, and the handler's Delete skips its
# `s3 rm` on an owned bucket, so the deployed `site/` object outlives the
# custom resource and the bucket's own delete then fails BucketNotEmpty. That
# is CDK + CloudFormation behaviour (a `cdk destroy` fails the same way), not
# cdkd's: empty the fixture bucket before every stack teardown.
empty_fixture_bucket() {
  local name="cdkd-export-test-${CDKD_TEST_EXPORT_BUCKET_ID}" owned
  owned="$(aws s3api list-buckets --prefix "${name}" --region "${REGION}" --query "Buckets[?Name=='${name}'].Name" --output text)" || return 1
  [ -n "${owned}" ] || return 0
  [ "${owned}" = "${name}" ] || return 1
  aws s3 rm "s3://${name}" --recursive --region "${REGION}" >/dev/null
}

# The BucketDeployment handler's own log group (`SiteHandlerLogs`, DESTROY)
# goes with the stack, but the handler's late log delivery from its Delete
# invocation re-creates it right after, so every teardown sweeps it by its
# exact prefix. Prints each group it deleted, one per line.
sweep_site_handler_logs() {
  case "${SITE_LOG_PREFIX:-}" in
    /cdkd/CdkdExport?*) ;;
    *)
      echo "[verify] teardown sweep refused: log-group prefix '${SITE_LOG_PREFIX:-}' is outside /cdkd/CdkdExport*" >&2
      return 1
      ;;
  esac
  local names name
  names="$(aws logs describe-log-groups --log-group-name-prefix "${SITE_LOG_PREFIX}" --region "${REGION}" \
    --query 'logGroups[].logGroupName' --output text)" || return 1
  for name in ${names}; do
    [ "${name}" = None ] && continue
    aws logs delete-log-group --log-group-name "${name}" --region "${REGION}" || return 1
    echo "${name}"
  done
}

# After a stack teardown: sweep over three 15 s waits (the late delivery's
# window), then prove each swept group and the whole prefix are gone.
assert_site_handler_logs_swept() {
  local round deleted swept="" remaining name
  for round in 1 2 3; do
    sleep 15
    if ! deleted="$(sweep_site_handler_logs)"; then
      echo "[verify] FAIL: could not sweep the ${SITE_LOG_PREFIX}* log groups (round ${round})"
      exit 1
    fi
    swept="${swept} ${deleted}"
  done
  for name in ${swept}; do
    assert_gone "log group ${name} still exists after the teardown sweep" \
      aws logs describe-log-streams --log-group-name "${name}" --limit 1 --region "${REGION}"
  done
  if ! remaining="$(aws logs describe-log-groups --log-group-name-prefix "${SITE_LOG_PREFIX}" --region "${REGION}" \
    --query 'logGroups[].logGroupName' --output text)"; then
    echo "[verify] FAIL: could not list the ${SITE_LOG_PREFIX}* log groups (probe failed, result undetermined)"
    exit 1
  fi
  if [ -n "${remaining}" ] && [ "${remaining}" != None ]; then
    echo "[verify] FAIL: log group(s) leaked after the teardown: ${remaining}"
    exit 1
  fi
  echo "[verify] no ${SITE_LOG_PREFIX}* log group left (swept:${swept:- none})"
}

# go-to-k/cdkd#7436: the CloudFormation stack's output keys equal the
# synthesized template's, so phase 1's stripped Outputs came back.
# usage: assert_cfn_outputs_match_template <cfn-stack> <template-file>
assert_cfn_outputs_match_template() {
  local cfn="$1" tpl="$2" got want
  if [ ! -f "${tpl}" ]; then
    echo "[verify] FAIL: synthesized template ${tpl} is missing"
    exit 1
  fi
  if ! want="$(python3 -c 'import json, sys; print(" ".join(sorted(json.load(open(sys.argv[1])).get("Outputs", {}))))' "${tpl}")"; then
    echo "[verify] FAIL: could not read the Outputs of ${tpl}"
    exit 1
  fi
  if [ -z "${want}" ]; then
    echo "[verify] FAIL: ${tpl} declares no Outputs (the assertion's premise)"
    exit 1
  fi
  if ! got="$(aws cloudformation describe-stacks --stack-name "${cfn}" --region "${REGION}" \
    --query 'sort(Stacks[0].Outputs[].OutputKey || `[]`)' --output text)"; then
    echo "[verify] FAIL: could not read the outputs of ${cfn} (probe failed, result undetermined)"
    exit 1
  fi
  got="$(printf '%s' "${got}" | tr -s '\t ' '  ')"
  if [ "${got}" != "${want}" ]; then
    echo "[verify] FAIL: CFn stack ${cfn} outputs are '${got}', the template declares '${want}' (go-to-k/cdkd#7436)"
    exit 1
  fi
  echo "[verify]   ${cfn} outputs: ${got}"
}

# --- issue #1771: composite-id identifier assertions ------------------------
# A splitter regression must fail on the RESOLVED IDENTIFIER, not on the exit
# code. The pre-fix binary aborts the whole command ("resource type uses a
# composite primary identifier ... add an entry to COMPOSITE_ID_SPLITTERS"), so
# a check that only greps for an error string would also pass against a binary
# that resolved the identifier to something CloudFormation rejects — which is
# exactly what the pre-#1771 `AWS::EC2::VPCGatewayAttachment` entry did
# (`AttachmentType=InternetGateway`; CFn answers `Invalid Attachment Type`).

# assert_plan_identifier <log-file> <label> <extended-regex>
# Matches a line of `cdkd export`'s printed import plan, whose shape is
# `  <logicalId> (<Type>) <- <Field>=<value>, <Field>=<value>`.
assert_plan_identifier() {
  local log="$1" label="$2" pattern="$3"
  if ! grep -qE "${pattern}" "${log}"; then
    echo "[verify] FAIL: import plan did not resolve the ${label} identifier"
    echo "[verify] (expected a plan line matching /${pattern}/ in ${log})"
    echo "[verify] plan lines seen:"
    grep -F '(AWS::' "${log}" | sed 's/^/  /'
    exit 1
  fi
  echo "[verify]   ${label} identifier resolved"
}

# assert_composite_id_plan <log-file>
# The issue #1771 / #1691 identifier assertions, applied to whichever arm's
# export log is passed in. Called by BOTH the `default` and `dry-run` variants:
# `/run-integ export` runs the DEFAULT variant only, so keeping these in the
# dry-run arm alone would leave the assertions that anchor the whole
# composite-id correction unexecuted by the skill meant to gate it. The plan is
# printed by `printPlan` on the shared path (before the dry-run branch), so both
# arms carry the same lines.
#
# Each assertion pins the resolved identifier VALUE, so it fails on both ways a
# splitter can be wrong: absent (no plan line at all, because a missing entry
# aborts the whole command) and present-but-wrong (`AttachmentType=InternetGateway`,
# which CFn rejects at changeset-create with `Invalid Attachment Type`).
assert_composite_id_plan() {
  local log="$1"
  assert_plan_identifier "${log}" 'AWS::EC2::Route' \
    '\(AWS::EC2::Route\).*RouteTableId=rtb-[0-9a-f]+, CidrBlock=0\.0\.0\.0/0'
  assert_plan_identifier "${log}" 'AWS::EC2::EIP' \
    '\(AWS::EC2::EIP\).*PublicIp=[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+, AllocationId=eipalloc-[0-9a-f]+'
  assert_plan_identifier "${log}" 'AWS::EC2::VPCGatewayAttachment' \
    '\(AWS::EC2::VPCGatewayAttachment\).*AttachmentType=IGW, VpcId=vpc-[0-9a-f]+'
  assert_plan_identifier "${log}" 'AWS::Lambda::EventInvokeConfig' \
    '\(AWS::Lambda::EventInvokeConfig\).*FunctionName=cdkd-export-test-[a-z0-9]+, Qualifier="\$LATEST"'
  # Issue #1761 — a DIFFERENT family from the four above: not a splitter but a
  # COMPOSITE_PHYSICAL_ID_IDENTIFIERS resolution, whose value comes from the
  # recorded `Id` attribute rather than from any segment of cdkd's physical id.
  # `Id=sgr-…` is therefore the whole point: a plan line reading
  # `Id=sg-…|tcp|443|443` is the pre-#1659 defect, and no plan line at all is
  # the pre-#1761 refusal.
  assert_plan_identifier "${log}" 'AWS::EC2::SecurityGroupIngress' \
    '\(AWS::EC2::SecurityGroupIngress\).*Id=sgr-[0-9a-f]+'
  # Issue #1772: the HttpApi's `$default` stage is a phase-1 IMPORT row (its
  # `[ApiId, StageName]` splitter), not a pre-delete + re-CREATE row.
  assert_plan_identifier "${log}" 'AWS::ApiGatewayV2::Stage' \
    '\(AWS::ApiGatewayV2::Stage\) ← ApiId=[a-z0-9]+, StageName="\$default"'
  # Issues #3414 / #8816: the API by the recorded `Arn` (its physical id is the
  # bare apiId), the key by its composite `[ApiId, ApiKeyId]`. The key id IS the
  # credential, so the plan prints it masked to its last four characters.
  assert_plan_identifier "${log}" 'AWS::AppSync::GraphQLApi' \
    '\(AWS::AppSync::GraphQLApi\).*Arn=arn:aws:appsync:[a-z0-9-]+:[0-9]+:apis/[a-z0-9]+'
  assert_plan_identifier "${log}" 'AWS::AppSync::ApiKey' \
    '\(AWS::AppSync::ApiKey\).*ApiId=[a-z0-9]+, ApiKeyId="\*\*\*\*[a-z0-9]{4}"'
  if grep -qE 'da2-[a-z0-9]{8,}' "${log}"; then
    echo "[verify] FAIL: the export log carries an unmasked AppSync API key"
    exit 1
  fi
  # The pre-delete listing's row shape is `<id> (<Type>) — physicalId: <id>`.
  # Sentinel: the fixture's IAM::Policy IS such a row, so a reworded row
  # cannot turn the absence check below into a silent pass.
  if ! grep -qF '(AWS::IAM::Policy) — physicalId:' "${log}"; then
    echo "[verify] FAIL: no pre-delete row for the AWS::IAM::Policy (row wording changed?)"
    exit 1
  fi
  if grep -qF '(AWS::ApiGatewayV2::Stage) — physicalId:' "${log}"; then
    echo "[verify] FAIL: the plan still lists AWS::ApiGatewayV2::Stage for pre-delete + re-CREATE"
    exit 1
  fi
}

# stage_created_date <apiId>
# The HttpApi `$default` stage's CreatedDate. A pre-delete + re-CREATE mints a
# new stage, so an unchanged value across the export proves it was imported in
# place (issue #1772). Returns non-zero when the read fails; callers also
# require an ISO timestamp, since a null field prints `None` under text output.
stage_created_date() {
  aws apigatewayv2 get-stage --api-id "$1" --stage-name '$default' --region "${REGION}" \
    --query CreatedDate --output text
}

# assert_cfn_physical_id <logicalId> <anchored-ERE>
# CloudFormation's own recorded PhysicalResourceId after IMPORT — proves WHICH
# AWS resource each identifier map adopted, not merely that the stack finished.
#
# An ANCHORED extended regex, not a glob. A glob cannot express "and nothing
# else follows" without care: `[0-9]*.[0-9]*.[0-9]*.[0-9]*` matched the bare IP
# this asserts AND the `<ip>|eipalloc-…` composite it is meant to exclude,
# because the trailing `*` eats the separator and everything after it. `^…$`
# EREs make each shape exact, and match `assert_plan_identifier`, which already
# uses `grep -E` — one regex dialect in this file instead of two.
assert_cfn_physical_id() {
  local logical="$1" pattern="$2" pid
  # Two distinct not-matching outcomes, kept distinguishable on purpose:
  #   - the CLI FAILS (auth / throttle / stack gone). errexit does not propagate
  #     out of a command substitution, so it is turned into an explicit failure
  #     here — with its own message, because blaming the splitter for a probe
  #     that never ran is the #1097 "undetermined result read as a verdict" trap.
  #   - the CLI SUCCEEDS with empty output (the query matched no resource, i.e.
  #     the logical id is absent from the stack). That IS a splitter/plan
  #     verdict, so it falls through to the pattern check below and fails there.
  if ! pid="$(aws cloudformation list-stack-resources --stack-name "${CFN_STACK}" --region "${REGION}" \
    --query "StackResourceSummaries[?LogicalResourceId=='${logical}'].PhysicalResourceId" \
    --output text)"; then
    echo "[verify] FAIL: could not read PhysicalResourceId for ${logical} (probe failed, result undetermined)"
    exit 1
  fi
  if [[ "${pid}" =~ ${pattern} ]]; then
    echo "[verify]   ${logical} -> ${pid}"
  else
    echo "[verify] FAIL: ${logical} PhysicalResourceId '${pid}' does not match /${pattern}/"
    echo "[verify] (the composite-id splitter adopted the wrong resource, or none)"
    exit 1
  fi
}
# ---------------------------------------------------------------------------

VARIANT="${VARIANT:-default}"

REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"
# Keep the physical name across all syntheses in this run. A name deleted
# by a previous run can still return OperationAborted on CreateBucket.
CDKD_TEST_EXPORT_BUCKET_ID="$(node -p 'require("node:crypto").randomBytes(12).toString("hex")')"
[[ "${CDKD_TEST_EXPORT_BUCKET_ID}" =~ ^[0-9a-f]{24}$ ]] || {
    echo "[verify] Failed to generate a 24-character hexadecimal bucket suffix" >&2
    exit 1
}
export CDKD_TEST_EXPORT_BUCKET_ID
echo "[verify] bucket=cdkd-export-test-${CDKD_TEST_EXPORT_BUCKET_ID}"
STACK="CdkdExportExample"
SITE_LOG_PREFIX="/cdkd/${STACK}-SiteHandlerLogs"
# go-to-k/cdkd#7436: the default variant's second stack, with nothing for
# phase 2 to create. Its CFn stack name is its cdkd name.
NOPHASE2_STACK="CdkdExportNoPhase2"
# go-to-k/cdkd#7451: the default variant's third stack, whose export is
# interrupted; names fixed in lib/interrupt-stack.ts.
INTERRUPT_STACK="CdkdExportInterrupt"
INTERRUPT_ROLE="cdkd-integ-export-interrupt-role"
INTERRUPT_POLICY="cdkd-integ-export-interrupt-policy"

# CFn stack name defaults to the cdkd stack name; the cfn-stack-name
# variant overrides it.
case "${VARIANT}" in
  cfn-stack-name)
    CFN_STACK="CdkdExportExampleCfnRenamed"
    ;;
  *)
    CFN_STACK="${STACK}"
    ;;
esac

REPO_ROOT="$(git rev-parse --show-toplevel)"
TEST_DIR="${REPO_ROOT}/tests/integration/export"
CLI="node ${REPO_ROOT}/dist/cli.js"

ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
STATE_BUCKET="${STATE_BUCKET:-cdkd-state-${ACCOUNT_ID}}"
echo "[verify] variant=${VARIANT} region=${REGION} stack=${STACK} cfn-stack=${CFN_STACK} state-bucket=${STATE_BUCKET}"

echo "[verify] step 1: install + build cdkd"
(cd "${REPO_ROOT}" && pnpm install)
(cd "${REPO_ROOT}" && vp run build)

cd "${TEST_DIR}"
# The versioned state bucket keeps every prior `state.json` readable, so the
# run sweeps the stack prefix's object versions (cleanup purges noncurrent, the
# success path sweeps everything and asserts zero). The AppSync API key
# (issues #3414, #8816) records a secret. Sourced before the trap is installed
# so `cleanup` can call it.
. ../s3-versions.sh
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
NOPHASE2_STATE_PREFIX="$(s3_stack_prefix "${NOPHASE2_STACK}" "${REGION}")"
INTERRUPT_STATE_PREFIX="$(s3_stack_prefix "${INTERRUPT_STACK}" "${REGION}")"
# Vendored cdk CLI (issue 1485): the guard installs when node_modules is
# absent OR pre-exists without the cdk bin (stale checkout from before
# aws-cdk was pinned), and the PATH prepend guarantees `npx cdk` resolves
# the fixture-local CLI rather than a possibly stale global one.
[ -x "${TEST_DIR}/node_modules/.bin/cdk" ] || vp install
export PATH="${TEST_DIR}/node_modules/.bin:${PATH}"

cleanup() {
  rc=$?
  if [ "${rc}" -ne 0 ]; then
    echo "[verify] FAIL (exit ${rc}) — attempting cleanup"
    # If the CFn stack exists (export succeeded into CFn), delete via CFn.
    if aws cloudformation describe-stacks --stack-name "${CFN_STACK}" --region "${REGION}" >/dev/null 2>&1; then
      echo "[verify] cleanup: aws cloudformation delete-stack ${CFN_STACK}"
      empty_fixture_bucket || true
      aws cloudformation delete-stack --stack-name "${CFN_STACK}" --region "${REGION}" || true
      aws cloudformation wait stack-delete-complete --stack-name "${CFN_STACK}" --region "${REGION}" || true
    fi
    # In every failure mode try cdkd destroy too — handles dry-run (state
    # never deleted), partial failures (state preserved), and the
    # variant where export ran against a different CFn name.
    if aws s3api head-object --bucket "${STATE_BUCKET}" --key "cdkd/${STACK}/${REGION}/state.json" --region "${REGION}" >/dev/null 2>&1; then
      echo "[verify] cleanup: cdkd destroy ${STACK}"
      empty_fixture_bucket || true
      ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force || true
    fi
    # go-to-k/cdkd#7436's second stack, by either route as above.
    if aws cloudformation describe-stacks --stack-name "${NOPHASE2_STACK}" --region "${REGION}" >/dev/null 2>&1; then
      echo "[verify] cleanup: aws cloudformation delete-stack ${NOPHASE2_STACK}"
      aws cloudformation delete-stack --stack-name "${NOPHASE2_STACK}" --region "${REGION}" || true
      aws cloudformation wait stack-delete-complete --stack-name "${NOPHASE2_STACK}" --region "${REGION}" || true
    fi
    if aws s3api head-object --bucket "${STATE_BUCKET}" --key "cdkd/${NOPHASE2_STACK}/${REGION}/state.json" --region "${REGION}" >/dev/null 2>&1; then
      echo "[verify] cleanup: cdkd destroy ${NOPHASE2_STACK}"
      ${CLI} destroy "${NOPHASE2_STACK}" --state-bucket "${STATE_BUCKET}" --force || true
    fi
    # go-to-k/cdkd#7451's third stack: a still-running interrupted export
    # first, then the put-back policy (CloudFormation does not own it, and the
    # role's delete refuses while it is attached), then both routes as above.
    if [ -n "${INTERRUPT_PID:-}" ] && kill -0 "${INTERRUPT_PID}" 2>/dev/null; then
      kill -KILL "${INTERRUPT_PID}" 2>/dev/null || true
    fi
    aws iam delete-role-policy --role-name "${INTERRUPT_ROLE}" --policy-name "${INTERRUPT_POLICY}" >/dev/null 2>&1 || true
    if aws cloudformation describe-stacks --stack-name "${INTERRUPT_STACK}" --region "${REGION}" >/dev/null 2>&1; then
      echo "[verify] cleanup: aws cloudformation delete-stack ${INTERRUPT_STACK}"
      aws cloudformation delete-stack --stack-name "${INTERRUPT_STACK}" --region "${REGION}" || true
      aws cloudformation wait stack-delete-complete --stack-name "${INTERRUPT_STACK}" --region "${REGION}" || true
    fi
    if aws s3api head-object --bucket "${STATE_BUCKET}" --key "cdkd/${INTERRUPT_STACK}/${REGION}/state.json" --region "${REGION}" >/dev/null 2>&1; then
      echo "[verify] cleanup: cdkd destroy ${INTERRUPT_STACK}"
      ${CLI} destroy "${INTERRUPT_STACK}" --state-bucket "${STATE_BUCKET}" --force || true
    fi
    # The handler's late log delivery re-creates its log group after the
    # teardown: wait out that window once, then sweep.
    sleep 15
    sweep_site_handler_logs >/dev/null || true
  fi
  # The state bucket is versioned, so every `state.json` write leaves a
  # readable prior version behind, and the AppSync API key's record holds the
  # key (see the note at the helper's `source`). Purge the NONCURRENT versions from every exit path —
  # AFTER the failure-arm
  # destroy above, whose state deletion is what makes the last `state.json`
  # noncurrent (a purge placed before it would leave exactly that version).
  # The success path below does the full sweep plus the zero-assertion
  # (docs/integ-fixture-conventions.md).
  s3_purge_prefix_versions "${STATE_BUCKET:-}" "${STATE_PREFIX:-}" noncurrent || true
  s3_purge_prefix_versions "${STATE_BUCKET:-}" "${NOPHASE2_STATE_PREFIX:-}" noncurrent || true
  s3_purge_prefix_versions "${STATE_BUCKET:-}" "${INTERRUPT_STATE_PREFIX:-}" noncurrent || true
  exit "${rc}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

echo "[verify] step 2: cdkd deploy"
${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --verbose

# Per-variant export command + post-export assertions.
case "${VARIANT}" in
  dry-run)
    echo "[verify] step 3: cdkd export --dry-run (no AWS write expected)"
    ${CLI} export "${STACK}" \
      --state-bucket "${STATE_BUCKET}" \
      --include-non-importable \
      --dry-run \
      -y \
      --verbose 2>&1 | tee /tmp/verify-dry-run.log
    # The dry-run output should mention the import plan; assert at least one
    # of the imported types is in the printed plan.
    if ! grep -qE 'Bucket|Topic|Lambda|IAM' /tmp/verify-dry-run.log; then
      echo "[verify] FAIL: dry-run output does not mention any imported resource type"
      exit 1
    fi
    # Regression guard for the splitter-coverage class of bugs. The fixture
    # now contains composite-id resources (HttpApi: Integration / Route /
    # Lambda::Permission / Stage) and an IMPORT-unsupported resource
    # (IAM::Policy), so the dry-run plan output should NOT contain any
    # "blocks migration" or "composite primary identifier" message.
    if grep -qE 'block migration|composite primary identifier' /tmp/verify-dry-run.log; then
      echo "[verify] FAIL: dry-run reports unresolved composite-id resources"
      echo "[verify] (composite-id splitters in src/cli/commands/export/composite-id-splitters.ts are missing entries)"
      exit 1
    fi
    # Issue #1771 — SAME helper the default arm calls. Two copies of the same
    # four regexes would drift, and a fifth registered type added to the helper
    # would silently never reach this arm.
    echo "[verify] step 3a: composite-id identifiers resolved in the plan (issue #1771)"
    assert_composite_id_plan /tmp/verify-dry-run.log
    echo "[verify] step 3a ok"

    # Assert the dry-run plan announces the IAM::Policy pre-delete + re-CREATE
    # path. Without this output, the plan-printer integration for
    # recreateBeforePhase2 silently regressed.
    if ! grep -q 'IMPORT-unsupported resource' /tmp/verify-dry-run.log; then
      echo "[verify] FAIL: dry-run plan does not mention IMPORT-unsupported resources"
      echo "[verify] (IAM::Policy pre-delete + re-CREATE announcement missed)"
      exit 1
    fi
    # AWS::IAM::Policy must surface in recreate (CFn schema reports no
    # read/list handler, so it's IMPORT-unsupported).
    # Fixture has an inline iam.Policy attached to the CR role. Catches the
    # bug from real-AWS dogfooding on 2026-05-12 where IAM::Policy was
    # erroneously sent to phase-1 IMPORT and would have been rejected.
    if ! grep -q 'AWS::IAM::Policy.*recreate\|AWS::IAM::Policy.*physicalId' /tmp/verify-dry-run.log; then
      # Fallback regex: the plan output for recreateBeforePhase2 entries
      # has the shape `  <logicalId> (AWS::IAM::Policy) — physicalId: <id>`.
      if ! grep -q 'AWS::IAM::Policy' /tmp/verify-dry-run.log; then
        echo "[verify] FAIL: dry-run plan does not mention AWS::IAM::Policy at all"
        exit 1
      fi
      # AWS::IAM::Policy is in the plan SOMEWHERE — ensure it's in the
      # recreate-before-phase-2 section, not phase-1 imports.
      if grep -E 'Import plan for CloudFormation stack' -A 200 /tmp/verify-dry-run.log \
         | grep -B 1 '(AWS::IAM::Policy)' \
         | grep -q '←'; then
        echo "[verify] FAIL: AWS::IAM::Policy is in phase-1 imports — should be in recreate"
        echo "[verify] (IAM::Policy must be in IMPORT_UNSUPPORTED_RECREATABLE_TYPES)"
        exit 1
      fi
    fi

    # Regression guard for the dry-run permissiveness fix: dry-run without
    # --include-non-importable should NOT hard-error. The user's first
    # interaction with cdkd export is typically `cdkd export <stack> --dry-run`
    # (per the cdk-sample/cdkd-export.md guide) — if cdkd aborts before
    # printing the plan, the dry-run flag's purpose (preview without side
    # effects) is defeated. Instead it should print the full plan + WARN
    # that --include-non-importable is needed for the real run.
    echo "[verify] step 3b: cdkd export --dry-run WITHOUT --include-non-importable"
    ${CLI} export "${STACK}" \
      --state-bucket "${STATE_BUCKET}" \
      --dry-run \
      -y \
      --verbose 2>&1 | tee /tmp/verify-dry-run-no-flag.log
    if [ "${PIPESTATUS[0]}" -ne 0 ]; then
      echo "[verify] FAIL: dry-run without --include-non-importable exited non-zero"
      echo "[verify] (dry-run must be permissive — see fix/export-dry-run-permissive)"
      exit 1
    fi
    if ! grep -qE 'non-importable resource.+detected' /tmp/verify-dry-run-no-flag.log; then
      echo "[verify] FAIL: dry-run without --include-non-importable did not warn about Custom Resources"
      exit 1
    fi
    if ! grep -q 'A real run (without --dry-run) would require --include-non-importable' /tmp/verify-dry-run-no-flag.log; then
      echo "[verify] FAIL: dry-run did not surface the real-run hint about --include-non-importable"
      exit 1
    fi
    echo "[verify] step 3b ok: dry-run is permissive + emits the real-run hint"

    echo "[verify] step 4: verify CFn stack does NOT exist (dry-run)"
    assert_gone "dry-run created a CFn stack — should not happen" aws cloudformation describe-stacks --stack-name "${CFN_STACK}" --region "${REGION}"
    echo "[verify] step 4 ok: no CFn stack"
    echo "[verify] step 5: verify cdkd state still exists (dry-run preserves state)"
    if ! aws s3api head-object --bucket "${STATE_BUCKET}" --key "cdkd/${STACK}/${REGION}/state.json" --region "${REGION}" >/dev/null 2>&1; then
      echo "[verify] FAIL: dry-run deleted cdkd state — should preserve"
      exit 1
    fi
    echo "[verify] step 5 ok: cdkd state preserved"
    echo "[verify] step 6: cdkd destroy cleanup"
    empty_fixture_bucket
    ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force
    assert_site_handler_logs_swept
    echo "[verify] step 6 ok"
    ;;

  cfn-stack-name)
    echo "[verify] step 3: cdkd export --cfn-stack-name ${CFN_STACK} --tags ... -y"
    # go-to-k/cdkd#6909: --tags replaces the manifest stack tags, as for deploy.
    ${CLI} export "${STACK}" \
      --cfn-stack-name "${CFN_STACK}" \
      --state-bucket "${STATE_BUCKET}" \
      --include-non-importable \
      --tags cdkd-integ-stack-tag=export-6909-flag \
      -y \
      --verbose
    echo "[verify] step 4: verify CFn stack ${CFN_STACK} (NOT ${STACK}) exists"
    STATUS="$(aws cloudformation describe-stacks --stack-name "${CFN_STACK}" --region "${REGION}" \
      --query 'Stacks[0].StackStatus' --output text)"
    echo "[verify] CFn stack status: ${STATUS}"
    case "${STATUS}" in
      UPDATE_COMPLETE|IMPORT_COMPLETE) echo "[verify] step 4 ok" ;;
      *) echo "[verify] FAIL: expected UPDATE_COMPLETE / IMPORT_COMPLETE, got ${STATUS}"; exit 1 ;;
    esac
    FLAG_TAG="$(aws cloudformation describe-stacks --stack-name "${CFN_STACK}" --region "${REGION}" \
      --query "Stacks[0].Tags[?Key=='cdkd-integ-stack-tag'].Value | [0]" --output text)"
    if [ "${FLAG_TAG}" != "export-6909-flag" ]; then
      echo "[verify] FAIL: --tags did not reach the CFn stack: cdkd-integ-stack-tag is '${FLAG_TAG}'"
      exit 1
    fi
    echo "[verify] step 4a ok: the --tags override is the CFn stack's tag"
    # Default-name CFn stack must NOT exist (renamed-only assertion).
    assert_gone "default-name CFn stack '${STACK}' should not exist (--cfn-stack-name redirects)" aws cloudformation describe-stacks --stack-name "${STACK}" --region "${REGION}"
    echo "[verify] step 4b: cdkd state cleared"
    assert_gone "cdkd state still present" aws s3api head-object --bucket "${STATE_BUCKET}" --key "cdkd/${STACK}/${REGION}/state.json" --region "${REGION}"
    echo "[verify] step 4b ok"
    echo "[verify] step 5: delete-stack ${CFN_STACK}"
    empty_fixture_bucket
    aws cloudformation delete-stack --stack-name "${CFN_STACK}" --region "${REGION}"
    aws cloudformation wait stack-delete-complete --stack-name "${CFN_STACK}" --region "${REGION}"
    assert_site_handler_logs_swept
    echo "[verify] step 5 ok"
    ;;

  parameter-override)
    echo "[verify] step 3: cdkd export --parameter Environment=prod -y"
    ${CLI} export "${STACK}" \
      --parameter Environment=prod \
      --state-bucket "${STATE_BUCKET}" \
      --include-non-importable \
      -y \
      --verbose
    echo "[verify] step 4: verify CFn stack with overridden parameter"
    STATUS="$(aws cloudformation describe-stacks --stack-name "${CFN_STACK}" --region "${REGION}" \
      --query 'Stacks[0].StackStatus' --output text)"
    if [[ "${STATUS}" != "UPDATE_COMPLETE" && "${STATUS}" != "IMPORT_COMPLETE" ]]; then
      echo "[verify] FAIL: status ${STATUS}"
      exit 1
    fi
    # Verify the override is recorded in CFn stack Parameters.
    PARAM_VALUE="$(aws cloudformation describe-stacks --stack-name "${CFN_STACK}" --region "${REGION}" \
      --query "Stacks[0].Parameters[?ParameterKey=='Environment'].ParameterValue" --output text)"
    echo "[verify] CFn Environment parameter value: ${PARAM_VALUE}"
    if [ "${PARAM_VALUE}" != "prod" ]; then
      echo "[verify] FAIL: expected Environment=prod, got '${PARAM_VALUE}'"
      exit 1
    fi
    echo "[verify] step 4 ok"
    echo "[verify] step 5: delete-stack"
    empty_fixture_bucket
    aws cloudformation delete-stack --stack-name "${CFN_STACK}" --region "${REGION}"
    aws cloudformation wait stack-delete-complete --stack-name "${CFN_STACK}" --region "${REGION}"
    assert_site_handler_logs_swept
    echo "[verify] step 5 ok"
    ;;

  default|"")
    # Issue #1772: read the `$default` stage's CreatedDate BEFORE the export,
    # so step 4d can tell an in-place IMPORT from a delete + re-CREATE.
    echo "[verify] step 2b: record the HttpApi \$default stage's CreatedDate"
    # The API id comes from THIS run's cdkd state record, so a leftover API
    # from an earlier run cannot be picked up or make the lookup ambiguous.
    if ! STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/state.json" - --region "${REGION}")"; then
      echo "[verify] FAIL: could not read the cdkd state record (probe failed, result undetermined)"
      exit 1
    fi
    if ! API_ID="$(printf '%s' "${STATE_JSON}" | python3 -c '
import json, sys
rs = json.load(sys.stdin).get("resources", {})
print(" ".join(r["physicalId"] for r in rs.values() if r.get("resourceType") == "AWS::ApiGatewayV2::Api"))
')"; then
      echo "[verify] FAIL: could not parse the cdkd state record"
      exit 1
    fi
    if ! [[ "${API_ID}" =~ ^[a-z0-9]+$ ]]; then
      echo "[verify] FAIL: expected exactly one AWS::ApiGatewayV2::Api in cdkd state, got '${API_ID}'"
      exit 1
    fi
    if ! STAGE_CREATED_BEFORE="$(stage_created_date "${API_ID}")" \
      || ! [[ "${STAGE_CREATED_BEFORE}" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T ]]; then
      echo "[verify] FAIL: could not read a CreatedDate for the \$default stage of ${API_ID} before the export (got '${STAGE_CREATED_BEFORE:-}')"
      exit 1
    fi
    echo "[verify] step 2b ok: ${API_ID} \$default created ${STAGE_CREATED_BEFORE}"

    # go-to-k/cdkd#7435: remove the object the deploy's BucketDeployment put, so
    # step 4e's object check can pass only if phase 2's re-created
    # Custom::CDKBucketDeployment copied it again from the published asset.
    echo "[verify] step 2c: remove site/index.html so the export's phase 2 must deploy it again"
    if ! SITE_BUCKET_BEFORE="$(printf '%s' "${STATE_JSON}" | python3 -c '
import json, sys
rs = json.load(sys.stdin).get("resources", {})
print(" ".join(r["physicalId"] for k, r in rs.items() if k.startswith("Bucket") and r.get("resourceType") == "AWS::S3::Bucket"))
')"; then
      echo "[verify] FAIL: could not parse the cdkd state record"
      exit 1
    fi
    if ! [[ "${SITE_BUCKET_BEFORE}" =~ ^cdkd-export-test-[a-z0-9-]+$ ]]; then
      echo "[verify] FAIL: expected exactly one fixture bucket in cdkd state, got '${SITE_BUCKET_BEFORE}'"
      exit 1
    fi
    if ! aws s3api delete-object --bucket "${SITE_BUCKET_BEFORE}" --key site/index.html --region "${REGION}" >/dev/null; then
      echo "[verify] FAIL: could not delete s3://${SITE_BUCKET_BEFORE}/site/index.html before the export"
      exit 1
    fi
    if ! gone_probe aws s3api head-object --bucket "${SITE_BUCKET_BEFORE}" --key site/index.html --region "${REGION}"; then
      echo "[verify] FAIL: site/index.html still present after its delete"
      exit 1
    fi
    echo "[verify] step 2c ok"

    echo "[verify] step 3: cdkd export --include-non-importable -y (expect exit 0)"
    # tee'd so step 3a can assert the printed import plan. `printPlan` runs on
    # the shared path (before the dry-run branch), so the default variant sees
    # the same lines the dry-run variant does — which is what keeps the issue
    # #1771 identifier assertions inside the variant `/run-integ export` runs.
    ${CLI} export "${STACK}" \
      --state-bucket "${STATE_BUCKET}" \
      --include-non-importable \
      -y \
      --verbose 2>&1 | tee /tmp/verify-export.log
    if [ "${PIPESTATUS[0]}" -ne 0 ]; then
      echo "[verify] FAIL: cdkd export exited non-zero"
      exit 1
    fi

    echo "[verify] step 3a: composite-id identifiers resolved in the plan (issue #1771)"
    assert_composite_id_plan /tmp/verify-export.log
    echo "[verify] step 3a ok"

    echo "[verify] step 4: verify CFn stack exists"
    STATUS="$(aws cloudformation describe-stacks --stack-name "${CFN_STACK}" --region "${REGION}" \
      --query 'Stacks[0].StackStatus' --output text)"
    echo "[verify] CFn stack status: ${STATUS}"
    case "${STATUS}" in
      UPDATE_COMPLETE|IMPORT_COMPLETE) echo "[verify] step 4 ok" ;;
      *) echo "[verify] FAIL: expected UPDATE_COMPLETE / IMPORT_COMPLETE, got ${STATUS}"; exit 1 ;;
    esac

    echo "[verify] step 4a: the CFn stack holds the stack tag, set after phase 2 (go-to-k/cdkd#6887)"
    STACK_TAG="$(aws cloudformation describe-stacks --stack-name "${CFN_STACK}" --region "${REGION}" \
      --query "Stacks[0].Tags[?Key=='cdkd-integ-stack-tag'].Value | [0]" --output text)"
    if [ "${STACK_TAG}" != "export-6887" ]; then
      echo "[verify] FAIL: stack tag cdkd-integ-stack-tag is '${STACK_TAG}', expected 'export-6887'"
      exit 1
    fi
    if grep -q "were not set" /tmp/verify-export.log; then
      echo "[verify] FAIL: the export warned that the stack tags were not set"
      exit 1
    fi
    echo "[verify] step 4a ok"

    echo "[verify] step 4b: verify imported resource types present"
    RESOURCES="$(aws cloudformation list-stack-resources --stack-name "${CFN_STACK}" --region "${REGION}" \
      --query 'StackResourceSummaries[].ResourceType' --output text)"
    echo "[verify] CFn resources: ${RESOURCES}"
    # Single-key imports (phase 1). The EC2 networking trio rides in with the
    # AWS::EC2::Route the #1771 splitter unblocked — a route needs a route table
    # and a gateway to point at.
    for needed in 'AWS::S3::Bucket' 'AWS::SNS::Topic' 'AWS::Lambda::Function' 'AWS::IAM::Role' \
                  'AWS::EC2::VPC' 'AWS::EC2::InternetGateway' 'AWS::EC2::RouteTable'; do
      if ! grep -q "${needed}" <<<"${RESOURCES}"; then
        echo "[verify] FAIL: ${needed} not found in CFn stack"
        exit 1
      fi
    done
    # Composite-id imports (phase 1) — covers ApiGwV2 Api + Integration + Route
    # + Lambda::Permission, exercising COMPOSITE_ID_SPLITTERS end-to-end.
    # + the four issue #1771 / #1691 EC2 & Lambda composite types.
    for needed in 'AWS::ApiGatewayV2::Api' 'AWS::ApiGatewayV2::Integration' 'AWS::ApiGatewayV2::Route' 'AWS::Lambda::Permission' \
                  'AWS::EC2::Route' 'AWS::EC2::EIP' 'AWS::EC2::VPCGatewayAttachment' 'AWS::Lambda::EventInvokeConfig' \
                  'AWS::AppSync::GraphQLApi' 'AWS::AppSync::ApiKey'; do
      if ! grep -q "${needed}" <<<"${RESOURCES}"; then
        echo "[verify] FAIL: ${needed} not found in CFn stack (composite-id splitter regression)"
        exit 1
      fi
    done
    # IMPORT-unsupported re-CREATE (phase 2): AWS::IAM::Policy is
    # pre-deleted between phases, then CFn UPDATE re-CREATEs it fresh.
    # Closes cdkd issue #307 + the IAM::Policy case.
    if ! grep -q 'AWS::IAM::Policy' <<<"${RESOURCES}"; then
      echo "[verify] FAIL: AWS::IAM::Policy not found in CFn stack (pre-delete + phase-2 CREATE missed)"
      exit 1
    fi
    # Issue #1772: the stage is a phase-1 IMPORT now; step 4d proves in place.
    if ! grep -q 'AWS::ApiGatewayV2::Stage' <<<"${RESOURCES}"; then
      echo "[verify] FAIL: AWS::ApiGatewayV2::Stage not found in CFn stack (phase-1 IMPORT missed)"
      exit 1
    fi
    # Phase-2 Custom Resources arrive in the second changeset. CDK emits two
    # distinct CFn resource types depending on whether the user passed
    # `resourceType: 'Custom::Foo'` to `new CustomResource(...)`: the typed
    # form `Custom::*` or the untyped default `AWS::CloudFormation::CustomResource`.
    # The integ fixture uses the untyped form, but accept either so the
    # check is robust to future fixture tweaks.
    if ! grep -qE '(Custom::|AWS::CloudFormation::CustomResource)' <<<"${RESOURCES}"; then
      echo "[verify] FAIL: no Custom Resource in CFn stack (phase 2 missed)"
      exit 1
    fi
    echo "[verify] step 4b ok"

    # Issue #1771: presence of the TYPE only proves the row reached the plan.
    # These assert WHICH AWS resource CloudFormation actually adopted, by
    # reading back the PhysicalResourceId CFn recorded for each imported
    # composite-id resource. A splitter that produced a syntactically valid but
    # wrong identifier map would either fail the IMPORT outright (the
    # pre-#1691/#1771 VPCGatewayAttachment case) or adopt something else.
    # Each glob below is the shape CloudFormation ITSELF reported for that
    # logical id after a real IMPORT — measured us-east-1, 2026-08-13, by
    # importing exactly these types and reading `list-stack-resources`:
    #
    #   DefaultRoute              rtb-071ff76572290e4b3|0.0.0.0/0
    #   Eip                       52.2.164.223
    #   IgwAttachment             vpc-0e95e6982a8cc3a74|IGW
    #   HandlerEventInvokeConfig  <function-name>|$LATEST
    #
    # Do NOT "correct" these from the identifier maps in export.ts — a CFn
    # PhysicalResourceId is a THIRD string, distinct from both the Cloud Control
    # identifier and cdkd's own physicalId, and for the attachment the two even
    # disagree on ORDER: CC's identifier is `IGW|vpc-…` (AttachmentType first,
    # the primaryIdentifier order the splitter builds) while CFn reports
    # `vpc-…|IGW` (VpcId first). The EIP is the other trap — CFn reports the
    # bare public IP, not the `<publicIp>|<allocationId>` composite cdkd stores.
    # The order is load-bearing, which is why each pattern is anchored: `^…$`
    # rejects a composite that merely STARTS with the right shape.
    echo "[verify] step 4b2: CFn adopted the right resource per composite id (issue #1771)"
    assert_cfn_physical_id 'DefaultRoute' '^rtb-[0-9a-f]+\|0\.0\.0\.0/0$'
    assert_cfn_physical_id 'Eip' '^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$'
    assert_cfn_physical_id 'IgwAttachment' '^vpc-[0-9a-f]+\|IGW$'
    assert_cfn_physical_id 'HandlerEventInvokeConfig' '^cdkd-export-test-[a-z0-9]+\|\$LATEST$'
    # Issue #1761. Measured the same way as the four above rather than derived:
    # a throwaway CloudFormation stack carrying a standalone ingress rule
    # (us-east-1, 2026-08-14) reported PhysicalResourceId `sgr-02345615af6d2db0d`
    # — the BARE rule id, with `Ref` and `Fn::GetAtt .Id` returning that same
    # value. So this is the one type in this block where CFn's third string
    # agrees with the identifier. Anchored all the same: `^…$` rejects cdkd's
    # `sg-…|tcp|443|443` composite, which an unanchored pattern would match
    # nothing of, and rejects an `sgr-…|…` hybrid, which it would.
    assert_cfn_physical_id 'SgIngress' '^sgr-[0-9a-f]+$'
    # issue #1788: an AWS::EC2::VPCCidrBlock used to abort this whole command
    # for want of a COMPOSITE_ID_SPLITTERS entry, so the fixture could not
    # carry one at all. Reaching this assertion at all is the end-to-end proof
    # that the splitter registered; the pattern additionally pins that CFn
    # adopted the association id itself (not the VPC id - both start 'vpc-').
    assert_cfn_physical_id 'Ipv6Cidr' '^vpc-cidr-assoc-[0-9a-f]+$'
    # The IPv6 route arm the VPCCidrBlock unblocks: same splitter as its IPv4
    # sibling above, second destination shape.
    assert_cfn_physical_id 'DefaultRouteV6' '^rtb-[0-9a-f]+\|::/0$'
    echo "[verify] step 4b2 ok"

    # go-to-k/cdkd#7445: the Worker's DEPLOYED_BUCKET reads the
    # BucketDeployment's custom resource, which the phase-1 IMPORT template
    # leaves out. Phase 1 must write the recorded value in its place (the
    # export prints the position), phase 2 must restore the intrinsic, and
    # the live variable must still name the bucket. Before the fix, step 3's
    # export failed at CreateChangeSet ("Unresolved resource dependencies").
    echo "[verify] step 4f: phase 1 wrote the recorded value for the Worker's DEPLOYED_BUCKET (go-to-k/cdkd#7445)"
    if ! grep -q "Phase 1 writes the value cdkd state records in place of" /tmp/verify-export.log; then
      echo "[verify] FAIL: the export printed no phase-1 substitution header"
      exit 1
    fi
    if ! grep -qE "Worker[A-Za-z0-9]*: Environment\.Variables\.DEPLOYED_BUCKET \(reads Site[A-Za-z0-9]*\." /tmp/verify-export.log; then
      echo "[verify] FAIL: the substitution header printed, but no row for the Worker's DEPLOYED_BUCKET (row wording changed?)"
      exit 1
    fi
    CFN_TEMPLATE_JSON="$(aws cloudformation get-template --stack-name "${CFN_STACK}" --region "${REGION}" \
      --template-stage Original --output json)"
    if ! WORKER_FROM_TEMPLATE="$(printf '%s' "${CFN_TEMPLATE_JSON}" | python3 -c '
import json, sys
body = json.load(sys.stdin)["TemplateBody"]
if isinstance(body, str):
    body = json.loads(body)
hits = [
    (lid, r["Properties"]["Environment"]["Variables"]["DEPLOYED_BUCKET"])
    for lid, r in body["Resources"].items()
    if r.get("Type") == "AWS::Lambda::Function"
    and "DEPLOYED_BUCKET" in r.get("Properties", {}).get("Environment", {}).get("Variables", {})
]
if len(hits) != 1:
    sys.exit("expected exactly one function with DEPLOYED_BUCKET, got %d" % len(hits))
lid, value = hits[0]
if not isinstance(value, dict):
    sys.exit("DEPLOYED_BUCKET in the CloudFormation template is the literal %r, not the intrinsic" % value)
print(lid)
')"; then
      echo "[verify] FAIL: phase 2 did not restore the Worker's DEPLOYED_BUCKET intrinsic"
      exit 1
    fi
    WORKER_FN="$(aws cloudformation describe-stack-resource --stack-name "${CFN_STACK}" --region "${REGION}" \
      --logical-resource-id "${WORKER_FROM_TEMPLATE}" \
      --query 'StackResourceDetail.PhysicalResourceId' --output text)"
    LIVE_BUCKET="$(aws lambda get-function-configuration --function-name "${WORKER_FN}" --region "${REGION}" \
      --query 'Environment.Variables.DEPLOYED_BUCKET' --output text)"
    if [ "${LIVE_BUCKET}" != "${SITE_BUCKET_BEFORE}" ]; then
      echo "[verify] FAIL: live DEPLOYED_BUCKET is '${LIVE_BUCKET}', expected '${SITE_BUCKET_BEFORE}'"
      exit 1
    fi
    echo "[verify] step 4f ok"

    # Regression guard: phase-2 UPDATE must NOT have caused silent
    # REPLACEMENT of any phase-1-imported resource. The bug discovered
    # via cdk-sample dogfooding 2026-05-12: cdkd export's phase-2 used
    # the raw synth template (no overlay) → CFn saw "Name property
    # removed" between phase-1 (overlayed) and phase-2 (raw) → silently
    # REPLACEd 24 imported resources during UPDATE_COMPLETE_CLEANUP_IN_PROGRESS.
    # Fix: applyImportOverlayForPhase2 keeps the overlay in phase-2's
    # template. To assert the fix held, walk stack events and confirm
    # no DELETE_COMPLETE events occurred during the phase-2 cleanup window
    # for any resource that was supposed to be imported (= NOT phase2Creates
    # and NOT recreateBeforePhase2).
    echo "[verify] step 4c: assert no silent REPLACE during phase-2 cleanup"
    REPLACE_VICTIMS=$(aws cloudformation describe-stack-events \
      --stack-name "${CFN_STACK}" --region "${REGION}" --max-items 200 --output json 2>&1 |
      python3 -c "
import json, sys
events = json.load(sys.stdin).get('StackEvents', [])
# Resources that legitimately get phase-2 DELETE: only the
# recreate-before-phase-2 targets (IAM::Policy). They're
# pre-deleted by cdkd BEFORE the UPDATE changeset runs, so they
# do NOT appear as DELETE_COMPLETE in stack events (cdkd deleted
# them via SDK, not via CFn changeset).
#
# Any phase-1-imported resource appearing as DELETE_COMPLETE
# in the UPDATE_COMPLETE_CLEANUP_IN_PROGRESS window is a REPLACE
# victim (the silent-replace bug).
deleted = set()
for ev in events:
    if ev.get('ResourceStatus') == 'DELETE_COMPLETE' and ev['LogicalResourceId'] != '${CFN_STACK}':
        deleted.add(ev['LogicalResourceId'])
for lid in sorted(deleted):
    print(lid)
")
    if [ -n "${REPLACE_VICTIMS}" ]; then
      echo "[verify] FAIL: phase-2 UPDATE silently REPLACED imported resources:"
      echo "${REPLACE_VICTIMS}" | sed 's/^/  - /'
      echo "[verify] (the applyImportOverlayForPhase2 fix regressed — phase-2 sees Name property removal)"
      exit 1
    fi
    echo "[verify] step 4c ok: no silent REPLACE happened"

    # Issue #1772: the `$default` stage CloudFormation now manages is the SAME
    # stage cdkd deployed. A pre-delete + phase-2 re-CREATE (the pre-#1772
    # path) mints a new one with a later CreatedDate — the ~10s window in
    # which the HttpApi served no stage at all.
    echo "[verify] step 4d: the \$default stage was imported in place, not re-created"
    if ! STAGE_CREATED_AFTER="$(stage_created_date "${API_ID}")" \
      || ! [[ "${STAGE_CREATED_AFTER}" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T ]]; then
      echo "[verify] FAIL: could not read a CreatedDate for the \$default stage of ${API_ID} after the export (got '${STAGE_CREATED_AFTER:-}')"
      exit 1
    fi
    if [ "${STAGE_CREATED_AFTER}" != "${STAGE_CREATED_BEFORE}" ]; then
      echo "[verify] FAIL: \$default stage CreatedDate changed across the export" \
        "(${STAGE_CREATED_BEFORE} -> ${STAGE_CREATED_AFTER}): it was deleted and re-created"
      exit 1
    fi
    # Sentinel: the IAM::Policy pre-delete prints the same line shape.
    if ! grep -qE 'Pre-deleting AWS resource for .*\(AWS::IAM::Policy\)' /tmp/verify-export.log; then
      echo "[verify] FAIL: no pre-delete line for the AWS::IAM::Policy (log wording changed?)"
      exit 1
    fi
    if grep -qE 'Pre-deleting AWS resource for .*\(AWS::ApiGatewayV2::Stage\)' /tmp/verify-export.log; then
      echo "[verify] FAIL: the export log shows a pre-delete of the AWS::ApiGatewayV2::Stage"
      exit 1
    fi
    echo "[verify] step 4d ok: CreatedDate unchanged (${STAGE_CREATED_AFTER})"

    # go-to-k/cdkd#7434 / #7435: the granted Worker function's role holds its
    # inline policy again (phase 2 re-CREATEd it after the pre-delete), and the
    # BucketDeployment's object exists (phase 2's Custom::CDKBucketDeployment
    # copied the asset from the location the template names, which the export
    # published to first). Before #7434 the export refused at phase 1 on the
    # Worker's DependsOn; before #7435 phase 2 failed on the asset copy and left
    # the role with no inline policy at all.
    echo "[verify] step 4e: the Worker role's inline policy and the deployed object exist (go-to-k/cdkd#7434, #7435)"
    if ! OUTPUTS_JSON="$(aws cloudformation describe-stacks --stack-name "${CFN_STACK}" --region "${REGION}" \
      --query 'Stacks[0].Outputs' --output json)"; then
      echo "[verify] FAIL: could not read the CFn stack outputs (probe failed, result undetermined)"
      exit 1
    fi
    WORKER_ROLE="$(node -e 'const o=JSON.parse(process.argv[1])||[];const r=o.find((x)=>x.OutputKey==="WorkerRoleName");process.stdout.write(r?r.OutputValue:"")' "${OUTPUTS_JSON}")"
    SITE_BUCKET="$(node -e 'const o=JSON.parse(process.argv[1])||[];const r=o.find((x)=>x.OutputKey==="BucketName");process.stdout.write(r?r.OutputValue:"")' "${OUTPUTS_JSON}")"
    if [ -z "${WORKER_ROLE}" ] || [ -z "${SITE_BUCKET}" ]; then
      echo "[verify] FAIL: the CFn stack outputs lack WorkerRoleName / BucketName (got '${WORKER_ROLE}' / '${SITE_BUCKET}')"
      exit 1
    fi
    if ! WORKER_POLICIES="$(aws iam list-role-policies --role-name "${WORKER_ROLE}" --query 'PolicyNames' --output text)"; then
      echo "[verify] FAIL: could not list ${WORKER_ROLE}'s inline policies (probe failed, result undetermined)"
      exit 1
    fi
    if ! [[ " ${WORKER_POLICIES} " =~ [[:space:]]WorkerServiceRoleDefaultPolicy[A-Za-z0-9]*[[:space:]] ]]; then
      echo "[verify] FAIL: role ${WORKER_ROLE} lacks its WorkerServiceRoleDefaultPolicy* inline policy after the export (holds: '${WORKER_POLICIES}') (go-to-k/cdkd#7435)"
      exit 1
    fi
    if gone_probe aws s3api head-object --bucket "${SITE_BUCKET}" --key site/index.html --region "${REGION}"; then
      echo "[verify] FAIL: s3://${SITE_BUCKET}/site/index.html is missing after the export: phase 2 did not deploy it (go-to-k/cdkd#7435)"
      exit 1
    fi
    # Sentinel: the export announced the asset publish (its wording is what this greps).
    if ! grep -qE "Publishing [0-9]+ asset\(s\) of 'CdkdExportExample' to the locations its template references" /tmp/verify-export.log; then
      echo "[verify] FAIL: the export log does not show the asset publish before phase 1 (log wording changed?)"
      exit 1
    fi
    echo "[verify] step 4e ok: ${WORKER_ROLE} holds ${WORKER_POLICIES}; site/index.html deployed"

    echo "[verify] step 4g: the CFn stack's outputs are the template's (go-to-k/cdkd#7436)"
    assert_cfn_outputs_match_template "${CFN_STACK}" "${TEST_DIR}/cdk.out/${STACK}.template.json"
    echo "[verify] step 4g ok"

    echo "[verify] step 5: verify cdkd state is GONE"
    STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
    assert_gone "cdkd state still present at s3://${STATE_BUCKET}/${STATE_KEY}" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" --region "${REGION}"
    echo "[verify] step 5 ok: cdkd state cleared"

    # Issue #319: post-export `cdk diff` must be clean against the
    # CFn-managed stack. Pre-#319 the overlay baked cdkd-prefixed
    # auto-gen names into the CFn template (Topic's TopicName) AND
    # overwrote composite-id intrinsics with their resolved literal
    # (Integration / Route / Permission's ApiId / FunctionName) → cdk
    # diff proposed REPLACE on every auto-named resource AND every
    # composite-id sub-resource. Post-#319 the overlay is conditional
    # (only fires on literal-string mismatch) → diff is clean.
    # Runs from TEST_DIR (already cd'd at line 54) which has aws-cdk
    # installed via `vp install`.
    echo "[verify] step 5b: post-export 'cdk diff' must show no REPLACEMENT (issue #319 guard)"
    set +e
    CDK_DIFF_OUT=$(npx cdk diff "${STACK}" --region "${REGION}" 2>&1)
    CDK_DIFF_RC=$?
    set -e
    # Sanity check: cdk diff itself must have produced output naming the
    # target stack — otherwise an unrelated failure (missing creds /
    # region mismatch / stack not found) would yield an empty stdout and
    # the regression greps below would silently pass on nothing.
    if ! grep -q "Stack ${STACK}" <<<"${CDK_DIFF_OUT}"; then
      echo "[verify] FAIL: 'cdk diff' did not produce a 'Stack ${STACK}' header (rc=${CDK_DIFF_RC})"
      echo "${CDK_DIFF_OUT}" | sed 's/^/  /'
      exit 1
    fi
    # Search for "requires replacement" — CDK CLI emits this marker on
    # every property change that would force a REPLACE. Pre-#319 every
    # auto-named resource showed `(requires replacement)` lines.
    if grep -q 'requires replacement' <<<"${CDK_DIFF_OUT}"; then
      echo "[verify] FAIL: post-export 'cdk diff' proposes REPLACEMENT (issue #319 regression):"
      echo "${CDK_DIFF_OUT}" | grep -B1 'requires replacement' | sed 's/^/  /'
      exit 1
    fi
    # Also check for "may be replaced" (Lambda::Permission marker for
    # intrinsic-vs-literal FunctionName mismatch) — pre-#319 composite
    # sub-resources surfaced as `may be replaced` because CDK's diff
    # cannot resolve `Fn::GetAtt` confidently across the literal vs
    # intrinsic shape mismatch.
    if grep -q 'may be replaced' <<<"${CDK_DIFF_OUT}"; then
      echo "[verify] FAIL: post-export 'cdk diff' proposes possible REPLACEMENT (issue #319 regression):"
      echo "${CDK_DIFF_OUT}" | grep -B1 'may be replaced' | sed 's/^/  /'
      exit 1
    fi
    echo "[verify] step 5b ok: post-export cdk diff is clean (no replacement proposed)"

    echo "[verify] step 6: aws cloudformation delete-stack (clean up CFn-managed resources)"
    empty_fixture_bucket
    aws cloudformation delete-stack --stack-name "${CFN_STACK}" --region "${REGION}"
    aws cloudformation wait stack-delete-complete --stack-name "${CFN_STACK}" --region "${REGION}"
    assert_site_handler_logs_swept
    echo "[verify] step 6 ok: CFn stack deleted"

    # go-to-k/cdkd#7436: a stack with nothing for phase 2 to create still ends
    # with its Outputs and exports in CloudFormation. Phase 1's IMPORT refuses
    # Outputs; before the fix only a phase 2 with resources to create put them
    # back, so this stack's CFn outputs were null.
    echo "[verify] step 7: cdkd deploy + export ${NOPHASE2_STACK} (nothing for phase 2 to create)"
    ${CLI} deploy "${NOPHASE2_STACK}" --state-bucket "${STATE_BUCKET}" --verbose
    NOPHASE2_LOG="$(mktemp)"
    if ! ${CLI} export "${NOPHASE2_STACK}" \
      --state-bucket "${STATE_BUCKET}" \
      -y \
      --verbose 2>&1 | tee "${NOPHASE2_LOG}"; then
      echo "[verify] FAIL: cdkd export ${NOPHASE2_STACK} exited non-zero"
      exit 1
    fi
    # Premise: nothing for phase 2 to create (no CREATE / re-CREATE plan line).
    if grep -qE 'Phase 2 will (also re-)?CREATE' "${NOPHASE2_LOG}"; then
      echo "[verify] FAIL: ${NOPHASE2_STACK} has phase-2 resources; the arm's premise is gone"
      exit 1
    fi
    assert_cfn_outputs_match_template "${NOPHASE2_STACK}" "${TEST_DIR}/cdk.out/${NOPHASE2_STACK}.template.json"
    if ! EXPORT_NAME="$(aws cloudformation describe-stacks --stack-name "${NOPHASE2_STACK}" --region "${REGION}" \
      --query "Stacks[0].Outputs[?OutputKey=='QueueName'].ExportName | [0]" --output text)"; then
      echo "[verify] FAIL: could not read ${NOPHASE2_STACK}'s outputs (probe failed, result undetermined)"
      exit 1
    fi
    if [ "${EXPORT_NAME}" != "${NOPHASE2_STACK}-QueueName" ]; then
      echo "[verify] FAIL: output QueueName exports '${EXPORT_NAME}', expected '${NOPHASE2_STACK}-QueueName'"
      exit 1
    fi
    # Sentinel for the premise grep above: phase 2 ran with nothing to create.
    if ! grep -qF "✓ Phase 2: the stack's Outputs and the rest of the synthesized template applied." "${NOPHASE2_LOG}"; then
      echo "[verify] FAIL: the export log has no phase-2 line for a stack with nothing to create (log wording changed?)"
      exit 1
    fi
    assert_gone "cdkd state for ${NOPHASE2_STACK} still present" aws s3api head-object --bucket "${STATE_BUCKET}" \
      --key "cdkd/${NOPHASE2_STACK}/${REGION}/state.json" --region "${REGION}"
    # The doc's claim: phase 2 takes the injected DeletionPolicy back out, so
    # `cdk diff` after the export lists nothing (pre-fix: Outputs, metadata).
    set +e
    NOPHASE2_DIFF="$(npx cdk diff "${NOPHASE2_STACK}" --region "${REGION}" 2>&1)"
    NOPHASE2_DIFF_RC=$?
    set -e
    if ! grep -q "Stack ${NOPHASE2_STACK}" <<<"${NOPHASE2_DIFF}"; then
      echo "[verify] FAIL: 'cdk diff' did not produce a 'Stack ${NOPHASE2_STACK}' header (rc=${NOPHASE2_DIFF_RC})"
      echo "${NOPHASE2_DIFF}" | sed 's/^/  /'
      exit 1
    fi
    if ! grep -q 'There were no differences' <<<"${NOPHASE2_DIFF}"; then
      echo "[verify] FAIL: 'cdk diff' after the export of ${NOPHASE2_STACK} lists differences:"
      echo "${NOPHASE2_DIFF}" | sed 's/^/  /'
      exit 1
    fi
    if ! NOPHASE2_QUEUE="$(aws cloudformation describe-stack-resources --stack-name "${NOPHASE2_STACK}" --region "${REGION}" \
      --query "StackResources[?ResourceType=='AWS::SQS::Queue'].PhysicalResourceId | [0]" --output text)" \
      || ! [[ "${NOPHASE2_QUEUE}" =~ ^https://sqs\. ]]; then
      echo "[verify] FAIL: could not read ${NOPHASE2_STACK}'s queue URL (got '${NOPHASE2_QUEUE:-}')"
      exit 1
    fi
    rm -f "${NOPHASE2_LOG}"
    echo "[verify] step 7 ok: outputs and export restored without phase-2 resources"
    echo "[verify] step 8: delete-stack ${NOPHASE2_STACK}"
    aws cloudformation delete-stack --stack-name "${NOPHASE2_STACK}" --region "${REGION}"
    aws cloudformation wait stack-delete-complete --stack-name "${NOPHASE2_STACK}" --region "${REGION}"
    # SQS can take up to 60 s to drop a deleted queue: poll before failing.
    for attempt in $(seq 1 18); do
      if gone_probe aws sqs get-queue-attributes --queue-url "${NOPHASE2_QUEUE}" --attribute-names QueueArn --region "${REGION}"; then
        break
      fi
      if [ "${attempt}" -eq 18 ]; then
        echo "[verify] FAIL: queue ${NOPHASE2_QUEUE} still exists 90 s after the delete-stack"
        exit 1
      fi
      sleep 5
    done
    echo "[verify] step 8 ok"

    # go-to-k/cdkd#7451: an interrupt between the inline policy's pre-delete
    # and the end of phase 2 leaves the role holding the policy when cdkd
    # exits: cdkd's put-back, or phase 2's own CREATE. Each arm sends SIGINT
    # once the export logs its trigger line, so the policy IS deleted when the
    # signal lands (before the fix Node died there, the role left without it):
    #   9a. right after the delete: the change set is stopped or the UPDATE runs
    #   9b. once the UPDATE is executed: cdkd stops waiting, does not cancel,
    #       and waits for the stack to settle before it decides
    interrupted_export_arm() {
      local label="$1" trigger="$2" sentinel="$3"
      echo "[verify] step ${label}: cdkd deploy + export of ${INTERRUPT_STACK}, SIGINT after '${trigger}'"
      ${CLI} deploy "${INTERRUPT_STACK}" --state-bucket "${STATE_BUCKET}" --verbose
      local log
      log="$(mktemp)"
      ${CLI} export "${INTERRUPT_STACK}" --state-bucket "${STATE_BUCKET}" -y --verbose \
        >"${log}" 2>&1 </dev/null &
      INTERRUPT_PID=$!
      local sent="" rc
      for _ in $(seq 1 1500); do
        if grep -qF "${trigger}" "${log}"; then
          kill -INT "${INTERRUPT_PID}"
          sent=1
          break
        fi
        kill -0 "${INTERRUPT_PID}" 2>/dev/null || break
        sleep 0.2
      done
      set +e
      wait "${INTERRUPT_PID}"
      rc=$?
      set -e
      INTERRUPT_PID=""
      sed 's/^/  | /' "${log}"
      if [ -z "${sent}" ]; then
        echo "[verify] FAIL: the export never logged '${trigger}' (premise gone, or log wording changed)"
        exit 1
      fi
      if [ "${rc}" -ne 130 ]; then
        echo "[verify] FAIL: the interrupted export exited ${rc}, expected 130"
        exit 1
      fi
      # The fixed binary says it stopped on the interrupt, with its recovery
      # (sentinel for the wording the outcome greps below read).
      if ! grep -qiF "interrupted" "${log}" || ! grep -qF "cdkd state orphan ${INTERRUPT_STACK}" "${log}"; then
        echo "[verify] FAIL: the export printed no interrupt message with its recovery"
        exit 1
      fi
      if [ -n "${sentinel}" ] && ! grep -qF "${sentinel}" "${log}"; then
        echo "[verify] FAIL: the export did not log '${sentinel}'"
        exit 1
      fi
      # The discriminating read: the role holds the policy again. IAM reads
      # are eventually consistent, so a miss is re-read before it fails.
      local held=""
      for _ in $(seq 1 6); do
        if aws iam get-role-policy --role-name "${INTERRUPT_ROLE}" --policy-name "${INTERRUPT_POLICY}" \
          --query PolicyName --output text >/dev/null; then
          held=1
          break
        fi
        sleep 5
      done
      if [ -z "${held}" ]; then
        echo "[verify] FAIL: ${INTERRUPT_ROLE} lacks ${INTERRUPT_POLICY} after the interrupted export"
        exit 1
      fi
      local put_back=""
      if grep -qF "UPDATE_COMPLETE: phase 2 completed" "${log}"; then
        echo "[verify] NOTE: phase 2 completed and re-created the policy"
      elif grep -qF "cdkd put back the 1 inline policy attachment(s)" "${log}"; then
        echo "[verify] NOTE: cdkd put the policy back"
        put_back=1
      else
        echo "[verify] FAIL: the log says neither that phase 2 completed nor that cdkd put the policy back"
        exit 1
      fi
      rm -f "${log}"
      echo "[verify] step ${label} ok: the interrupted export left the role with its policy"
      echo "[verify] step ${label} teardown: orphan ${INTERRUPT_STACK}'s record, then delete the stack"
      ${CLI} state orphan "${INTERRUPT_STACK}" --stack-region "${REGION}" --state-bucket "${STATE_BUCKET}" -f
      # A put-back policy is no CloudFormation resource, and the role's delete
      # refuses while it is attached.
      if [ -n "${put_back}" ]; then
        aws iam delete-role-policy --role-name "${INTERRUPT_ROLE}" --policy-name "${INTERRUPT_POLICY}"
      fi
      aws cloudformation delete-stack --stack-name "${INTERRUPT_STACK}" --region "${REGION}"
      aws cloudformation wait stack-delete-complete --stack-name "${INTERRUPT_STACK}" --region "${REGION}"
      assert_gone "role ${INTERRUPT_ROLE} still present" aws iam get-role --role-name "${INTERRUPT_ROLE}"
      assert_gone "cdkd state for ${INTERRUPT_STACK} still present" aws s3api head-object --bucket "${STATE_BUCKET}" \
        --key "cdkd/${INTERRUPT_STACK}/${REGION}/state.json" --region "${REGION}"
    }
    interrupted_export_arm 9a "✓ deleted ${INTERRUPT_POLICY}" ""
    interrupted_export_arm 9b "Executing UPDATE changeset..." "Waiting for CloudFormation to finish with '${INTERRUPT_STACK}'"

    # go-to-k/cdkd#7486: an interrupt during phase 1. SIGINT once the export
    # logs its IMPORT change set's creation: the change set's create-wait polls
    # for 2 s at least, so the signal lands before cdkd decides to execute it.
    # cdkd deletes it unexecuted with the REVIEW_IN_PROGRESS stack it made,
    # releases the lock and keeps the record (before the fix Node died there:
    # the lock held for 30 minutes, the empty stack refusing a re-run).
    echo "[verify] step 9c: cdkd deploy + export of ${INTERRUPT_STACK}, SIGINT during phase 1"
    ${CLI} deploy "${INTERRUPT_STACK}" --state-bucket "${STATE_BUCKET}" --verbose
    log9c="$(mktemp)"
    ${CLI} export "${INTERRUPT_STACK}" --state-bucket "${STATE_BUCKET}" -y --verbose \
      >"${log9c}" 2>&1 </dev/null &
    INTERRUPT_PID=$!
    sent9c=""
    for _ in $(seq 1 1500); do
      if grep -qF "Creating IMPORT changeset" "${log9c}"; then
        kill -INT "${INTERRUPT_PID}"
        sent9c=1
        break
      fi
      kill -0 "${INTERRUPT_PID}" 2>/dev/null || break
      sleep 0.2
    done
    set +e
    wait "${INTERRUPT_PID}"
    rc9c=$?
    set -e
    INTERRUPT_PID=""
    sed 's/^/  | /' "${log9c}"
    if [ -z "${sent9c}" ]; then
      echo "[verify] FAIL: the export never logged 'Creating IMPORT changeset'"
      exit 1
    fi
    if [ "${rc9c}" -ne 130 ]; then
      echo "[verify] FAIL: the export interrupted in phase 1 exited ${rc9c}, expected 130"
      exit 1
    fi
    # Sentinel and verdict: the interrupt message, and that the change set went.
    if ! grep -qF "Interrupted before the phase-1 IMPORT change set was executed" "${log9c}"; then
      echo "[verify] FAIL: the export printed no phase-1 interrupt message"
      exit 1
    fi
    if ! grep -qF "cdkd deleted the unexecuted change set" "${log9c}"; then
      echo "[verify] FAIL: the export did not delete its unexecuted IMPORT change set"
      exit 1
    fi
    rm -f "${log9c}"
    aws cloudformation wait stack-delete-complete --stack-name "${INTERRUPT_STACK}" --region "${REGION}"
    assert_gone "CloudFormation stack ${INTERRUPT_STACK} left by the interrupted phase 1" \
      aws cloudformation describe-stacks --stack-name "${INTERRUPT_STACK}" --region "${REGION}"
    assert_gone "stack lock of ${INTERRUPT_STACK} left by the interrupted export" \
      aws s3api head-object --bucket "${STATE_BUCKET}" \
      --key "cdkd/${INTERRUPT_STACK}/${REGION}/lock.json" --region "${REGION}"
    # The record is kept: nothing reached CloudFormation.
    aws s3api head-object --bucket "${STATE_BUCKET}" \
      --key "cdkd/${INTERRUPT_STACK}/${REGION}/state.json" --region "${REGION}" >/dev/null
    echo "[verify] step 9c ok: the export stopped in phase 1 with CloudFormation and the lock clean"
    echo "[verify] step 9c teardown: cdkd destroy ${INTERRUPT_STACK}"
    ${CLI} destroy "${INTERRUPT_STACK}" --state-bucket "${STATE_BUCKET}" --force
    assert_gone "role ${INTERRUPT_ROLE} still present" aws iam get-role --role-name "${INTERRUPT_ROLE}"
    assert_gone "cdkd state for ${INTERRUPT_STACK} still present" aws s3api head-object --bucket "${STATE_BUCKET}" \
      --key "cdkd/${INTERRUPT_STACK}/${REGION}/state.json" --region "${REGION}"
    ;;

  *)
    echo "[verify] FAIL: unknown VARIANT='${VARIANT}' (expected: default / dry-run / cfn-stack-name / parameter-override)"
    exit 1
    ;;
esac

trap - EXIT INT TERM
# Full sweep — current versions AND delete markers, not only noncurrent — then
# assert nothing under the stack prefix survives in a prior object version
# (kept for the class; see the note at the helper's `source`).
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "export state teardown"
if [ "${VARIANT}" = default ]; then
  s3_purge_prefix_versions "${STATE_BUCKET}" "${NOPHASE2_STATE_PREFIX}" all || true
  s3_assert_versions_swept "${STATE_BUCKET}" "${NOPHASE2_STATE_PREFIX}" "export no-phase-2 state teardown"
  s3_purge_prefix_versions "${STATE_BUCKET}" "${INTERRUPT_STATE_PREFIX}" all || true
  s3_assert_versions_swept "${STATE_BUCKET}" "${INTERRUPT_STATE_PREFIX}" "export interrupt state teardown"
fi
echo "[verify] PASS (variant=${VARIANT})"
