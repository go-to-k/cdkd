#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")"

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
assert_eq() { # usage: assert_eq "<label>" "<expected>" "<actual>"
  if [ "$2" != "$3" ]; then
    echo "FAIL: $1 — expected '$2', got '$3'" >&2
    exit 1
  fi
}

REGION="${AWS_REGION:-us-east-1}"
export AWS_REGION="${REGION}"
export AWS_CLI_AUTO_PROMPT=off AWS_PAGER=
STACK="CdkdLambdaUrlAuthTypeReplayExample"

REPO_ROOT="$(git rev-parse --show-toplevel)"
CLI="node ${REPO_ROOT}/dist/cli.js"

ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
STATE_BUCKET="${STATE_BUCKET:-cdkd-state-${ACCOUNT_ID}}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
JOURNAL_KEY="cdkd/${STACK}/${REGION}/rollback-journal.json"

echo "[verify] region=${REGION} stack=${STACK} state-bucket=${STATE_BUCKET}"

echo "[verify] step 1: install + build cdkd"
(cd "${REPO_ROOT}" && pnpm install)
(cd "${REPO_ROOT}" && vp run build)
if [ ! -d node_modules ]; then
  npm install
fi

cleanup() {
  rc=$?
  if [ "${rc}" -ne 0 ]; then
    echo "[verify] FAIL (exit ${rc}) — attempting destroy to clean up"
    ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force || \
      ${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force || true
  fi
  exit "${rc}"
}
# The `(exit N)` seed is required: otherwise the trap sees rc=0, skips cleanup and leaks
# resources.
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

# `<absent>` means the key is gone, which must stay distinct from an empty string.
recorded_auth_type() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | python3 -c '
import json, sys
state = json.load(sys.stdin)
for logical_id, resource in state.get("resources", {}).items():
    if resource.get("resourceType") == "AWS::Lambda::Url":
        props = resource.get("properties", {})
        print(props["AuthType"] if "AuthType" in props else "<absent>")
        break
'
}
recorded_url_physical_id() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | python3 -c '
import json, sys
state = json.load(sys.stdin)
for logical_id, resource in state.get("resources", {}).items():
    if resource.get("resourceType") == "AWS::Lambda::Url":
        print(resource["physicalId"])
        break
'
}
# Resolve via the recorded physical id: a replacement may move the URL to the other function.
live_auth_type() {
  aws lambda get-function-url-config --function-name "$(recorded_url_physical_id)" \
    --region "${REGION}" --query 'AuthType' --output text
}

stage_revert_with_journal_auth_type() { # usage: stage_revert_with_journal_auth_type '<json value>'
  local log rc doctored
  log="$(mktemp)"
  set +e
  URL_STREAM=true INJECT_FAIL=true AUTHTYPE_JUNK= \
    ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --no-rollback > "${log}" 2>&1
  rc=$?
  set -e
  sed 's/^/  /' "${log}" || true
  rm -f "${log}"
  if [ "${rc}" -eq 0 ]; then
    echo "FAIL: the INJECT_FAIL deploy unexpectedly SUCCEEDED — no journal to roll back" >&2
    exit 1
  fi
  doctored="$(mktemp)"
  aws s3 cp "s3://${STATE_BUCKET}/${JOURNAL_KEY}" - | AUTH_JSON="$1" python3 -c '
import json, os, sys
journal = json.load(sys.stdin)
value = json.loads(os.environ["AUTH_JSON"])
hits = 0
for segment in journal.get("segments", []):
    for op in segment.get("operations", []):
        if op.get("resourceType") == "AWS::Lambda::Url" and op.get("changeType") == "UPDATE":
            op["previousState"]["properties"]["AuthType"] = value
            hits += 1
if hits != 1:
    sys.stderr.write("expected exactly one AWS::Lambda::Url UPDATE op in the journal, got %d\n" % hits)
    sys.exit(1)
json.dump(journal, sys.stdout)
' > "${doctored}"
  aws s3 cp "${doctored}" "s3://${STATE_BUCKET}/${JOURNAL_KEY}" >/dev/null
  rm -f "${doctored}"
}

echo "[verify] step 2 (PHASE 1): baseline deploy — a function URL with AuthType AWS_IAM"
unset AUTHTYPE_JUNK URL_TARGET INJECT_FAIL URL_STREAM
${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --verbose

FN_A="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | python3 -c '
import json, sys
state = json.load(sys.stdin)
for logical_id, resource in state.get("resources", {}).items():
    if resource.get("resourceType") == "AWS::Lambda::Function" and logical_id.startswith("UrlFnA"):
        print(resource["physicalId"])
        break
')"
FN_B="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | python3 -c '
import json, sys
state = json.load(sys.stdin)
for logical_id, resource in state.get("resources", {}).items():
    if resource.get("resourceType") == "AWS::Lambda::Function" and logical_id.startswith("UrlFnB"):
        print(resource["physicalId"])
        break
')"
if [ -z "${FN_A}" ] || [ -z "${FN_B}" ]; then
  echo "FAIL: both Lambda functions must be in cdkd state (a='${FN_A}' b='${FN_B}')" >&2
  exit 1
fi
assert_eq "baseline recorded AuthType" "AWS_IAM" "$(recorded_auth_type)"
assert_eq "baseline LIVE AuthType" "AWS_IAM" "$(live_auth_type)"
echo "[verify] step 2 ok: URL on ${FN_A} is IAM-guarded"

echo "[verify] step 3a (PHASE 2a): a MALFORMED AuthType on the TEMPLATE path is REFUSED before any write (issue #3740)"
REFUSED_LOG="$(mktemp)"
set +e
AUTHTYPE_JUNK=true ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --verbose > "${REFUSED_LOG}" 2>&1
REFUSED_RC=$?
set -e
sed 's/^/  /' "${REFUSED_LOG}" || true
if [ "${REFUSED_RC}" -eq 0 ]; then
  echo "FAIL: issue #3740 — the malformed AuthType deployed (exit 0) on the template path" >&2
  exit 1
fi
if ! grep -q "AWS::Lambda::Url AuthType must be a non-empty string" "${REFUSED_LOG}" ||
   ! grep -q "Nothing was applied to Lambda URL" "${REFUSED_LOG}"; then
  echo "FAIL: issue #3740 — the deploy failed, but not with the template-path AuthType refusal" >&2
  exit 1
fi
rm -f "${REFUSED_LOG}"
assert_eq "issue #3740 — recorded AuthType after the refused deploy" "AWS_IAM" "$(recorded_auth_type)"
assert_eq "issue #3740 — LIVE AuthType after the refused deploy" "AWS_IAM" "$(live_auth_type)"
echo "[verify] step 3a ok: refused, nothing changed"

echo "[verify] step 3c (PHASE 2b): an ABSENT AuthType is REFUSED pre-flight, before any write (issue #7571)"
STATE_ETAG_BEFORE="$(aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" --query ETag --output text)"
ABSENT_LOG="$(mktemp)"
set +e
AUTHTYPE_ABSENT=true ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --verbose > "${ABSENT_LOG}" 2>&1
ABSENT_RC=$?
set -e
sed 's/^/  /' "${ABSENT_LOG}" || true
ABSENT_KEYS="$(python3 -c '
import json, sys
t = json.load(open(sys.argv[1]))
for r in t["Resources"].values():
    if r["Type"] == "AWS::Lambda::Url":
        print("present" if "AuthType" in r.get("Properties", {}) else "absent")
' "cdk.out/${STACK}.template.json")"
assert_eq "issue #7571 — synthesized URL AuthType key" "absent" "${ABSENT_KEYS}"
if [ "${ABSENT_RC}" -eq 0 ]; then
  echo "FAIL: issue #7571 — a template with no AuthType deployed (exit 0); CloudFormation refuses it" >&2
  exit 1
fi
if ! grep -q "missing required property AuthType" "${ABSENT_LOG}" ||
   ! grep -q "CloudFormation refuses the same template" "${ABSENT_LOG}"; then
  echo "FAIL: issue #7571 — the deploy failed, but not with the pre-flight required-property refusal" >&2
  exit 1
fi
if grep -q "Updating Lambda URL" "${ABSENT_LOG}"; then
  echo "FAIL: issue #7571 — the refusal came after the provider was called, not pre-flight" >&2
  exit 1
fi
rm -f "${ABSENT_LOG}"
assert_eq "issue #7571 — state object untouched by the refused deploy" "${STATE_ETAG_BEFORE}" \
  "$(aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" --query ETag --output text)"
assert_eq "issue #7571 — recorded AuthType after the refused deploy" "AWS_IAM" "$(recorded_auth_type)"
assert_eq "issue #7571 — LIVE AuthType after the refused deploy" "AWS_IAM" "$(live_auth_type)"
echo "[verify] step 3c ok: refused pre-flight, URL still IAM-guarded"

echo "[verify] step 3d: an Fn::If selecting AWS::NoValue under a FALSE condition is the same absence (issue #7571)"
IF_LOG="$(mktemp)"
set +e
AUTHTYPE_ABSENT=if ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --verbose > "${IF_LOG}" 2>&1
IF_RC=$?
set -e
sed 's/^/  /' "${IF_LOG}" || true
IF_SHAPE="$(python3 -c '
import json, sys
t = json.load(open(sys.argv[1]))
for r in t["Resources"].values():
    if r["Type"] == "AWS::Lambda::Url":
        print(sorted(r.get("Properties", {}).get("AuthType", {}).keys()))
' "cdk.out/${STACK}.template.json")"
assert_eq "issue #7571 — synthesized URL AuthType is an Fn::If" "['Fn::If']" "${IF_SHAPE}"
if [ "${IF_RC}" -eq 0 ] || ! grep -q "missing required property AuthType" "${IF_LOG}"; then
  echo "FAIL: issue #7571 — an Fn::If selecting AWS::NoValue was not refused pre-flight (rc=${IF_RC})" >&2
  exit 1
fi
rm -f "${IF_LOG}"
assert_eq "issue #7571 — state object untouched by the Fn::If deploy" "${STATE_ETAG_BEFORE}" \
  "$(aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" --query ETag --output text)"
assert_eq "issue #7571 — LIVE AuthType after the Fn::If deploy" "AWS_IAM" "$(live_auth_type)"
echo "[verify] step 3d ok: refused pre-flight, URL still IAM-guarded"

echo "[verify] step 3 (PHASE 2): a REVERT replaying a MALFORMED AuthType — the PREVIOUS value must be sent AND recorded"
stage_revert_with_journal_auth_type '["AWS_IAM"]'
JUNK_LOG="$(mktemp)"
${CLI} rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --force 2>&1 | tee "${JUNK_LOG}"

if ! grep -q "AWS::Lambda::Url AuthType must be a non-empty string" "${JUNK_LOG}"; then
  echo "FAIL: issue #1654 — cdkd did not report the malformed desired AuthType" >&2
  grep -i "AuthType" "${JUNK_LOG}" >&2 || echo "  (no AuthType diagnostic at all)" >&2
  exit 1
fi
if ! grep -q "would make the URL public" "${JUNK_LOG}"; then
  echo "FAIL: issue #1654 — the warning did not name the consequence it is avoiding" >&2
  exit 1
fi
if ! grep -q "template-path create\. The function URL's existing auth type" "${JUNK_LOG}"; then
  echo "FAIL: issue #1735 — the helper message and the caller's clause do not compose as two sentences" >&2
  grep -o "template-path create.\{0,60\}" "${JUNK_LOG}" >&2 || echo "  (the composed line was not found at all)" >&2
  exit 1
fi
if grep -q "Ignoring it and using the default" "${JUNK_LOG}"; then
  echo "FAIL: issue #1735 — the helper still claims an outcome the caller's clause contradicts" >&2
  exit 1
fi
rm -f "${JUNK_LOG}"

RECORDED_2="$(recorded_auth_type)"
assert_eq "issue #1654 — recorded AuthType after the substituted update" "AWS_IAM" "${RECORDED_2}"
assert_eq "issue #1654 — LIVE AuthType after the substituted update" "AWS_IAM" "$(live_auth_type)"
echo "[verify] step 3 ok: previous AuthType sent + recorded, URL still IAM-guarded"

echo "[verify] step 3b: the CORRECTED template is a NO-OP against the recorded value"
# Do not use `cdkd drift` here: it compares AWS with the observed snapshot, so it passes
# vacuously.
DIFF_JSON="$(mktemp)"
set +e
${CLI} diff "${STACK}" --state-bucket "${STATE_BUCKET}" --json > "${DIFF_JSON}" 2>/dev/null
DIFF_RC=$?
set -e
DIFF_VERDICT="$(python3 -c '
import json, sys
try:
    payload = json.load(open(sys.argv[1]))
except Exception as exc:  # noqa: BLE001 - any parse failure is undetermined
    print("undetermined: %s" % exc)
    sys.exit(0)
if not isinstance(payload, list) or not payload:
    print("undetermined: empty diff payload")
    sys.exit(0)
for node in payload:
    for change in node.get("changes", []):
        if change.get("resourceType") == "AWS::Lambda::Url":
            print("changed: %s" % json.dumps(change))
            sys.exit(0)
print("no-change")
' "${DIFF_JSON}")"
rm -f "${DIFF_JSON}"
if [ "${DIFF_VERDICT}" != "no-change" ]; then
  echo "FAIL: issue #1654 — the unchanged template must diff clean against the recorded PREVIOUS value: ${DIFF_VERDICT} (cdkd diff exit ${DIFF_RC})" >&2
  exit 1
fi
echo "[verify] step 3b ok: unchanged template is a no-op against the recorded value"

echo "[verify] step 4 (PHASE 3): both sides malformed — AuthType must be OMITTED from the call and DROPPED from state"
stage_revert_with_journal_auth_type '""'
STATE_PATCH="$(mktemp)"
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | python3 -c '
import json, sys
state = json.load(sys.stdin)
patched = False
for logical_id, resource in state.get("resources", {}).items():
    if resource.get("resourceType") == "AWS::Lambda::Url":
        resource.setdefault("properties", {})["AuthType"] = ""
        patched = True
        break
if not patched:
    sys.stderr.write("no AWS::Lambda::Url in state to patch\n")
    sys.exit(1)
json.dump(state, sys.stdout)
' > "${STATE_PATCH}"
aws s3 cp "${STATE_PATCH}" "s3://${STATE_BUCKET}/${STATE_KEY}"
rm -f "${STATE_PATCH}"
assert_eq "state patch precondition" "" "$(recorded_auth_type)"

OMIT_LOG="$(mktemp)"
${CLI} rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --force 2>&1 | tee "${OMIT_LOG}"
if ! grep -q "AWS::Lambda::Url AuthType must be a non-empty string" "${OMIT_LOG}"; then
  echo "FAIL: issue #1654 — the guard did not fire on the both-sides-malformed revert" >&2
  exit 1
fi
rm -f "${OMIT_LOG}"

assert_eq "issue #1654 — recorded AuthType on the OMITTED arm" "<absent>" "$(recorded_auth_type)"
assert_eq "issue #1654 — LIVE AuthType on the OMITTED arm" "AWS_IAM" "$(live_auth_type)"
echo "[verify] step 4 ok: AuthType dropped from state, URL still IAM-guarded"

stage_failed_url_replacement() {
  local log rc
  log="$(mktemp)"
  set +e
  URL_TARGET=b INJECT_FAIL=true AUTHTYPE_JUNK= \
    ${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --no-rollback > "${log}" 2>&1
  rc=$?
  set -e
  sed 's/^/  /' "${log}" || true
  rm -f "${log}"
  if [ "${rc}" -eq 0 ]; then
    echo "FAIL: the INJECT_FAIL deploy unexpectedly SUCCEEDED — phase 4 has no journal to roll back" >&2
    exit 1
  fi
  if ! aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}" >/dev/null 2>&1; then
    echo "FAIL: no rollback journal after the replacement deploy — the URL was probably not classified as a REPLACEMENT (check the registry schema lookup for AWS::Lambda::Url createOnlyProperties)" >&2
    exit 1
  fi
}
rollback_url_replacement() { # usage: rollback_url_replacement <log>
  local rc
  set +e
  ${CLI} rollback "${STACK}" --state-bucket "${STATE_BUCKET}" --force > "$1" 2>&1
  rc=$?
  set -e
  sed 's/^/  /' "$1" || true
  if [ "${rc}" -ne 0 ]; then
    echo "FAIL: the reverse-replacement rollback exited ${rc} (output above)" >&2
    exit 1
  fi
  if ! grep -qi 'reverse-replace\|Reversing replacement' "$1"; then
    echo "FAIL: the rollback did not perform a reverse-replacement" >&2
    exit 1
  fi
}
assert_url_on_fn_a() { # usage: assert_url_on_fn_a "<label>"
  local id
  id="$(recorded_url_physical_id)"
  case "${id}" in
    *"${FN_A}"*) ;;
    *)
      echo "FAIL: $1 — the reverse-replacement did not restore the URL onto ${FN_A} (physicalId=${id})" >&2
      exit 1
      ;;
  esac
}

echo "[verify] step 5a (PHASE 4, re-adopt arm): the old URL survived the failed deploy, so the rollback RE-ADOPTS it with its live AuthType kept"
stage_failed_url_replacement
READOPT_LOG="$(mktemp)"
rollback_url_replacement "${READOPT_LOG}"
if ! grep -q "was not deleted yet — re-adopting it" "${READOPT_LOG}"; then
  echo "FAIL: go-to-k/cdkd#6374 — the rollback did not re-adopt the old URL whose delete the failed deploy never sent" >&2
  exit 1
fi
if grep -q "cdkd cannot vouch for the auth type" "${READOPT_LOG}"; then
  echo "FAIL: the re-adopt arm printed the create-path AuthType announcement, but it created nothing" >&2
  exit 1
fi
rm -f "${READOPT_LOG}"
assert_url_on_fn_a "re-adopt arm"
assert_eq "re-adopt arm — LIVE AuthType of the re-adopted URL" "AWS_IAM" "$(live_auth_type)"
echo "[verify] step 5a ok: old URL re-adopted, still IAM-guarded"

echo "[verify] step 5b (PHASE 4, re-create arm): reverse-replacement replay of a record with NO AuthType must ANNOUNCE the PUBLIC default"
# The replay CREATE runs only if AWS reports the old URL gone, hence the out-of-band delete.
OLD_URL_ID="$(recorded_url_physical_id)"
if [ -z "${OLD_URL_ID}" ]; then
  echo "FAIL: no recorded AWS::Lambda::Url physical id before the replacement deploy" >&2
  exit 1
fi
stage_failed_url_replacement
aws lambda delete-function-url-config --function-name "${OLD_URL_ID}" --region "${REGION}" </dev/null
OLD_URL_GONE=false
for _ in 1 2 3 4 5 6; do
  if gone_probe aws lambda get-function-url-config --function-name "${OLD_URL_ID}" --region "${REGION}"; then
    OLD_URL_GONE=true
    break
  fi
  sleep 5
done
if [ "${OLD_URL_GONE}" != "true" ]; then
  echo "FAIL: the out-of-band delete of the old URL on '${OLD_URL_ID}' did not take effect" >&2
  exit 1
fi

ROLLBACK_LOG="$(mktemp)"
rollback_url_replacement "${ROLLBACK_LOG}"
if ! grep -q "is gone — re-creating it" "${ROLLBACK_LOG}"; then
  echo "FAIL: the rollback did not re-create the old URL that AWS reports gone, so the replay create never ran" >&2
  exit 1
fi
if ! grep -q "cdkd cannot vouch for the auth type" "${ROLLBACK_LOG}"; then
  echo "FAIL: issue #1654 review — the replay create did not announce that it is defaulting an absent AuthType" >&2
  grep -i "auth type" "${ROLLBACK_LOG}" >&2 || echo "  (no auth-type sentence at all)" >&2
  exit 1
fi
if ! grep -q "PUBLIC" "${ROLLBACK_LOG}"; then
  echo "FAIL: issue #1654 review — the replay warning did not name the consequence (PUBLIC)" >&2
  exit 1
fi
rm -f "${ROLLBACK_LOG}"

assert_url_on_fn_a "re-create arm"
assert_eq "issue #1654 review — LIVE AuthType after the replay create" "NONE" "$(live_auth_type)"
echo "[verify] step 5b ok: replay warned about the PUBLIC default and the URL is NONE, as announced"

echo "[verify] step 6: a corrected deploy restores AWS_IAM"
${CLI} deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --verbose
assert_eq "recorded AuthType after the corrected deploy" "AWS_IAM" "$(recorded_auth_type)"
assert_eq "LIVE AuthType after the corrected deploy" "AWS_IAM" "$(live_auth_type)"
echo "[verify] step 6 ok: URL back to IAM-guarded"

echo "[verify] step 7: cdkd destroy --force"
URL_PHYSICAL_ID="$(recorded_url_physical_id)"
${CLI} destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --force

echo "[verify] step 8: assert nothing survived"
assert_gone "function URL on '${URL_PHYSICAL_ID}' still exists after destroy" \
  aws lambda get-function-url-config --function-name "${URL_PHYSICAL_ID}" --region "${REGION}"
assert_gone "function '${FN_A}' still exists after destroy" \
  aws lambda get-function --function-name "${FN_A}" --region "${REGION}"
assert_gone "function '${FN_B}' still exists after destroy" \
  aws lambda get-function --function-name "${FN_B}" --region "${REGION}"
assert_gone "cdkd state file still exists at s3://${STATE_BUCKET}/${STATE_KEY}" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
assert_gone "rollback journal still exists at s3://${STATE_BUCKET}/${JOURNAL_KEY}" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${JOURNAL_KEY}"
echo "[verify] step 8 ok: functions, URL, state and journal all gone"

trap - EXIT INT TERM
echo "[verify] PASS: lambda-url-authtype-replay (issues #1654 + review)"
