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
# shellcheck source=../revert-identity.sh
. ../revert-identity.sh
STACK="CdkdAppSyncSchemaUpdateDriftExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
WORK=""
API_ID=""
S3_API_ID=""
CLEANED_UP=0
cleanup() {
  [ "${CLEANED_UP}" = 1 ] && return 0
  CLEANED_UP=1
  (
    set +eu
    if [ -f "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
      env -u CDKD_TEST_SCHEMA -u CDKD_TEST_FAIL_AFTER_SCHEMA node "${LOCAL_DIST}" state destroy "${STACK}" \
        --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes
    fi
    [ -n "${WORK}" ] && rm -rf "${WORK}"
    :
  )
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -n "${STATE_BUCKET:-}" ] || { echo "FAIL: STATE_BUCKET is required" >&2; exit 1; }
[ -f "${LOCAL_DIST}" ] || { echo "FAIL: run vp run build first" >&2; exit 1; }
if [ ! -d node_modules ]; then pnpm install --ignore-workspace --prefer-offline; fi

state_json() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" --only-show-errors
}
record_id() { # <resourceType>
  local ids
  ids=$(state_json | jq -r --arg t "$1" '[.resources | to_entries[] | select(.value.resourceType == $t and (.key | startswith("S3") | not)) | .key]') || return 1
  [ "$(jq 'length' <<<"${ids}")" = 1 ] || { echo "FAIL: expected one $1 record, got ${ids}" >&2; exit 1; }
  jq -r '.[0]' <<<"${ids}"
}
deploy_schema() { # <v1|v2|v3|invalid> [extra deploy args...]
  local variant="$1"
  shift
  CDKD_TEST_SCHEMA="${variant}" node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes "$@"
}
live_sdl() { # [<api id>]
  aws appsync get-introspection-schema --region "${REGION}" --api-id "${1:-${API_ID}}" \
    --format SDL "${WORK}/live.graphql" >/dev/null || return 1
  tr -s ' \n' ' ' <"${WORK}/live.graphql"
}
check_live_field() { # has <field> [<api id>]
  local sdl
  sdl=$(live_sdl "${3:-}") || { echo "FAIL: get-introspection-schema failed" >&2; exit 1; }
  grep -q 'type Query {' <<<"${sdl}" || { echo "FAIL: the live SDL has no Query type: ${sdl}" >&2; exit 1; }
  grep -qE "[{ ]$2: String" <<<"${sdl}" || { echo "FAIL: the live SDL lacks Query.$2: ${sdl}" >&2; exit 1; }
  echo "    OK: the live SDL${3:+ of ${3}} $1 Query.$2"
}
s3_baseline() {
  state_json | jq -r '.resources.S3Schema.observedProperties.Definition // "<none>"'
}
check_baseline() { # <field it holds> [<field it lacks>]
  local id recorded
  id=$(record_id AWS::AppSync::GraphQLSchema) || exit 1
  recorded=$(state_json | jq -r --arg id "${id}" '.resources[$id].observedProperties.Definition // "<none>"') || exit 1
  grep -qE "(^|[{ ])$1: String" <<<"${recorded}" || {
    echo "FAIL: the schema's observed baseline lacks Query.$1 (the pre-change schema recorded?): ${recorded}" >&2
    exit 1
  }
  if [ -n "${2:-}" ] && grep -qE "(^|[{ ])$2: " <<<"${recorded}"; then
    echo "FAIL: the schema's observed baseline holds Query.$2: ${recorded}" >&2
    exit 1
  fi
  echo "    OK: the schema's observed baseline holds Query.$1"
}
check_resolver() { # present|absent <field>
  if [ "$1" = present ]; then
    aws appsync get-resolver --region "${REGION}" --api-id "${API_ID}" --type-name Query \
      --field-name "$2" --query 'resolver.fieldName' --output text >/dev/null \
      || { echo "FAIL: the resolver on Query.$2 is gone" >&2; exit 1; }
  else
    assert_gone "the resolver on Query.$2 still exists" aws appsync get-resolver --region "${REGION}" \
      --api-id "${API_ID}" --type-name Query --field-name "$2"
  fi
  echo "    OK: the resolver on Query.$2 is $1"
}
check_drift() { # <phase label>
  local report id
  id=$(record_id AWS::AppSync::GraphQLSchema) || exit 1
  report=$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json) || {
    echo "FAIL: cdkd drift failed or reported drift after $1" >&2
    printf '%s\n' "${report}" >&2
    exit 1
  }
  if ! jq -e --arg stack "${STACK}" --arg id "${id}" '
    [.[] | select(.stack == $stack)] as $reports |
    ($reports | length) == 1 and
    ([$reports[0].clean[] | select(.logicalId == $id)] | length) == 1 and
    ([$reports[0].drifted[]] | length) == 0 and
    ([$reports[0].notCompared[] | select(.logicalId == $id)] | length) == 0 and
    ([$reports[0].clean[] | select(.logicalId == "S3Schema")] | length) == 1 and
    ([$reports[0].notCompared[] | select(.logicalId == "S3Schema")] | length) == 0
  ' <<<"${report}" >/dev/null; then
    echo "FAIL: the stack was not drift-clean (schema fully compared) after $1" >&2
    printf '%s\n' "${report}" >&2
    exit 1
  fi
  echo "    OK: both schemas are fully compared and the stack drift-clean after $1"
}

cleanup
CLEANED_UP=0
# Created only after the pre-run cleanup, which removes ${WORK}.
WORK="$(mktemp -d)"

echo "==> Create the API with the v1 schema"
deploy_schema v1
API_ID=$(state_json | jq -r '.outputs.ApiId')
[ -n "${API_ID}" ] && [ "${API_ID}" != null ] || { echo "FAIL: no ApiId output" >&2; exit 1; }
check_live_field has a
check_baseline a
S3_API_ID=$(state_json | jq -r '.outputs.S3ApiId')
[ -n "${S3_API_ID}" ] && [ "${S3_API_ID}" != null ] || { echo "FAIL: no S3ApiId output" >&2; exit 1; }
check_live_field has a "${S3_API_ID}"
V1_S3_DEFINITION=$(s3_baseline) || exit 1
grep -qE '(^|[{ ])a: String' <<<"${V1_S3_DEFINITION}" && ! grep -qE '(^|[{ ])b: ' <<<"${V1_S3_DEFINITION}" || {
  echo "FAIL: the S3-sourced schema's v1 baseline is not v1: ${V1_S3_DEFINITION}" >&2
  exit 1
}
check_drift "the v1 create"

echo "==> Add Query.b and its resolver: the baseline must hold the new schema (#7127)"
deploy_schema v2
export CDKD_TEST_SCHEMA=v2
check_baseline b
check_live_field has b
check_resolver present b
check_live_field has b "${S3_API_ID}"
grep -qE '(^|[{ ])b: String' <<<"$(s3_baseline)" || { echo "FAIL: the S3-sourced schema's baseline lacks Query.b after v2" >&2; exit 1; }
check_drift "the v2 update"

echo "==> Seed a pre-#7127 baseline on the S3-sourced schema: drift must stay clean (#7139)"
SEED_IN="${WORK}/state-in.json"
SEED_OUT="${WORK}/state-out.json"
state_json >"${SEED_IN}" || exit 1
[ "$(jq -r '.resources.S3Schema.observedProperties | type' "${SEED_IN}")" = object ] || {
  echo "FAIL: S3Schema has no observedProperties to seed — the drift assertion would be vacuous" >&2
  exit 1
}
jq --arg d "${V1_S3_DEFINITION}" '.resources.S3Schema.observedProperties.Definition = $d' "${SEED_IN}" >"${SEED_OUT}"
aws s3 cp "${SEED_OUT}" "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}" --only-show-errors
[ "$(s3_baseline)" = "${V1_S3_DEFINITION}" ] || { echo "FAIL: the seeded baseline did not land" >&2; exit 1; }
echo "    OK: the S3-sourced schema's baseline is the stale v1 schema"
check_drift "the seeded pre-#7127 S3 baseline"

echo "==> drift --revert on the untouched stack changes nothing"
API_LID=$(record_id AWS::AppSync::GraphQLApi) || exit 1
revert_identity_snapshot "${WORK}/ids-before" "${STACK}" "${API_LID}" || exit 1
REVERT_RC=0
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --revert --yes >"${WORK}/revert.log" 2>&1 || REVERT_RC=$?
revert_identity_verify "${WORK}/ids-before" "${WORK}/ids-after" 1 "${WORK}/revert.log" || exit 1
[ "${REVERT_RC}" -eq 0 ] || { echo "FAIL: cdkd drift --revert exited ${REVERT_RC}" >&2; cat "${WORK}/revert.log" >&2; exit 1; }
grep -q 'No drift detected — nothing to revert.' "${WORK}/revert.log" || {
  echo "FAIL: drift --revert did not report 'No drift detected — nothing to revert.'" >&2
  cat "${WORK}/revert.log" >&2
  exit 1
}
if grep -qE '\): reverted' "${WORK}/revert.log"; then
  echo "FAIL: drift --revert reverted something on an untouched stack" >&2
  cat "${WORK}/revert.log" >&2
  exit 1
fi
check_live_field has b
check_resolver present b
check_live_field has b "${S3_API_ID}"
check_drift "drift --revert"

echo "==> Deploy a schema AppSync refuses: the deploy must fail and roll back to v2 (#7127)"
# --verbose puts AWS's own reason in the output; the error message withholds it.
INVALID_RC=0
deploy_schema invalid --verbose >"${WORK}/invalid.log" 2>&1 || INVALID_RC=$?
if [ "${INVALID_RC}" -eq 0 ]; then
  echo "FAIL: the deploy of a refused schema exited 0" >&2
  tail -40 "${WORK}/invalid.log" >&2
  exit 1
fi
grep -q 'AWS AppSync reports FAILED' "${WORK}/invalid.log" || {
  if grep -q 'is not present when resolving type' "${WORK}/invalid.log"; then
    echo "FAIL: AWS's reason is in the output but cdkd's 'AWS AppSync reports FAILED' wording is not (reworded?)" >&2
  else
    echo "FAIL: the failed deploy does not name the refused schema" >&2
  fi
  tail -60 "${WORK}/invalid.log" >&2
  exit 1
}
# Match AWS's wording, not `NoSuchType`: the declared SDL carries that token too.
grep -q 'is not present when resolving type' "${WORK}/invalid.log" || {
  echo "FAIL: the --verbose output does not carry AWS's reason ('is not present when resolving type')" >&2
  tail -60 "${WORK}/invalid.log" >&2
  exit 1
}
echo "    OK: the deploy exited ${INVALID_RC}, naming the refused schema"
check_live_field has b
check_resolver present b
check_baseline b
check_drift "the refused schema's rollback"
check_live_field has b "${S3_API_ID}"
[ "$(s3_baseline)" = "${V1_S3_DEFINITION}" ] || {
  echo "FAIL: the S3-sourced schema's seeded baseline changed (re-captured?): $(s3_baseline)" >&2
  exit 1
}
echo "    OK: the S3-sourced schema still holds the seeded v1 baseline"

check_nested_drift() { # <phase label>
  local child report
  child=$(state_json | jq -r '.resources | to_entries[] | select(.value.resourceType == "AWS::CloudFormation::Stack") | .key') || exit 1
  [ -n "${child}" ] || { echo "FAIL: no nested stack in the state" >&2; exit 1; }
  report=$(node "${LOCAL_DIST}" drift "${STACK}~${child}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json) || {
    echo "FAIL: the nested stack has drift after $1" >&2
    printf '%s\n' "${report}" >&2
    exit 1
  }
  jq -e '[.[].clean[] | select(.logicalId | test("QueryN"))] | length == 1' <<<"${report}" >/dev/null || {
    echo "FAIL: the nested resolver is not drift-clean after $1" >&2
    printf '%s\n' "${report}" >&2
    exit 1
  }
  echo "    OK: the nested stack's resolver on Query.n is back and drift-clean after $1 (#9099)"
}

fail_after_schema() { # <v1|v3> <log> [extra deploy args...]
  local variant="$1" log="$2" rc=0
  shift 2
  CDKD_TEST_FAIL_AFTER_SCHEMA=1 deploy_schema "${variant}" "$@" >"${log}" 2>&1 || rc=$?
  [ "${rc}" -ne 0 ] || { echo "FAIL: the deploy with the refused queue exited 0" >&2; tail -40 "${log}" >&2; exit 1; }
  grep -q 'FailQueue' "${log}" || { echo "FAIL: the deploy failed for another reason" >&2; tail -40 "${log}" >&2; exit 1; }
}
check_b_restored() { # <log> <phase label>
  grep -q 'which deletes a resolver when a schema change removes its field' "$1" || {
    echo "FAIL: $2 did not say it put the resolver back" >&2
    tail -40 "$1" >&2
    exit 1
  }
  check_live_field has b
  check_resolver present b
  check_live_field has n
  check_resolver present n
  check_nested_drift "$2"
  local code
  code=$(aws appsync get-resolver --region "${REGION}" --api-id "${API_ID}" --type-name Query --field-name b --query 'resolver.code' --output text) || return 1
  grep -qF 'return "b"' <<<"${code}" || { echo "FAIL: the resolver on Query.b has other code: ${code}" >&2; exit 1; }
  check_drift "$2"
}

echo "==> A deploy that removes Query.b and then fails: the rollback puts its resolver back (#9068)"
fail_after_schema v1 "${WORK}/auto.log"
check_b_restored "${WORK}/auto.log" "the automatic rollback"

echo "==> Two such failures under --no-rollback, then cdkd rollback of both (#9068)"
fail_after_schema v1 "${WORK}/kept.log" --no-rollback
fail_after_schema v3 "${WORK}/kept2.log" --no-rollback
check_live_field has c
check_resolver absent b
check_resolver absent n
ROLLBACK_RC=0
node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" \
  --force >"${WORK}/rollback.log" 2>&1 || ROLLBACK_RC=$?
[ "${ROLLBACK_RC}" -eq 0 ] || { echo "FAIL: cdkd rollback exited ${ROLLBACK_RC}" >&2; tail -40 "${WORK}/rollback.log" >&2; exit 1; }
# The newer deploy is undone first, onto a schema that still lacks Query.b.
grep -q 'stays deleted: the restored schema has no field for it' "${WORK}/rollback.log" || {
  echo "FAIL: the first of the two rollbacks did not leave the resolver for the second" >&2
  tail -40 "${WORK}/rollback.log" >&2
  exit 1
}
check_b_restored "${WORK}/rollback.log" "cdkd rollback"

echo "==> Destroy and verify resources and state are gone"
env -u CDKD_TEST_SCHEMA node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --force
assert_gone "GraphQL API still exists" aws appsync get-graphql-api --region "${REGION}" --api-id "${API_ID}"
assert_gone "S3-sourced GraphQL API still exists" aws appsync get-graphql-api --region "${REGION}" --api-id "${S3_API_ID}"
assert_gone "state still exists" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
CLEANED_UP=1
rm -rf "${WORK}"
trap - EXIT INT TERM
echo "[verify] PASS: an AppSync schema create, change and refused change were waited for: baseline = deployed schema, drift clean, --revert changed nothing (an S3-sourced schema's seeded pre-#7127 baseline included, #7139), the refused schema failed the deploy and rolled back, a rollback put back the resolver the schema change had deleted (#9068), in a nested stack too (#9099), clean destroy (#7127)"
