#!/usr/bin/env bash

set -euo pipefail

# The `aws` guard matters: a forgotten assert_gone description would make "command not found" read
# as gone.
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

# shellcheck source=../s3-versions.sh
. ../s3-versions.sh

STACK="CdkdCrGetAttDataExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"

# SHORT_SECRET is matched as a whole JSON string (key `Xq~7x` contains it). A caller's
# CDKD_TEST_SECRET_ECHO would deploy phase 3's arm in phase 1.
unset CDKD_TEST_SECRET_ECHO
ECHO_SECRET="offtpl-echo-secret-7182"
NAMED_SECRET="offtpl-named-secret-7182"
SHORT_SECRET="q~7"
SECRET_ECHO_TYPE="Custom::CdkdSecretEcho"
SECRET_ECHO_LOG=""

EXPECTED_COMPUTED="computed-integ"
EXPECTED_ANOTHER="another-${REGION}"
EXPECTED_NUMERIC="42"
EXPECTED_NOECHO="noecho-token-integ"
SECRET_MASK="***"
ROTATED_SEED="rotated"
EXPECTED_NOECHO_ROTATED="noecho-token-${ROTATED_SEED}"
embedded_value() { printf 'postgres://integ-user:%s@db.example.invalid/app' "$1"; }

PARAM_PREFIX="/cdkd-integ/cr-getatt-data/${STACK}"
PARAM_COMPUTED="${PARAM_PREFIX}/computed"
PARAM_ANOTHER="${PARAM_PREFIX}/another"
PARAM_NUMERIC="${PARAM_PREFIX}/numeric"
PARAM_NOECHO="${PARAM_PREFIX}/noecho"
PARAM_NOECHO_EMBEDDED="${PARAM_PREFIX}/noecho-embedded"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

LAMBDA_ARNS=""

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -x "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    # Destroy needs the arm in the template to re-resolve NoEcho inputs for its Delete handler;
    # `state destroy` skips that handler.
    CDKD_TEST_SECRET_ECHO=true node "${LOCAL_DIST}" destroy "${STACK}" \
      --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" \
      --force
    node "${LOCAL_DIST}" state destroy "${STACK}" \
      --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" \
      --yes
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  for p in "${PARAM_COMPUTED}" "${PARAM_ANOTHER}" "${PARAM_NUMERIC}" "${PARAM_NOECHO}" "${PARAM_NOECHO_EMBEDDED}"; do
    aws ssm delete-parameter --region "${REGION}" --name "${p}" >/dev/null 2>&1 || true
  done
  # `noncurrent` only: a later `cdkd state destroy` needs the live state.json after a failed run.
  if [ -n "${STATE_BUCKET:-}" ]; then
    s3_purge_prefix_versions "${STATE_BUCKET}" "${PREFIX}" noncurrent || true
  fi
  [ -z "${SECRET_ECHO_LOG}" ] || rm -f "${SECRET_ECHO_LOG}"
  set -eu
}

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET env var is required" >&2
  exit 1
fi

if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: local binary not built at ${LOCAL_DIST} — run 'vp run build' from repo root first" >&2
  exit 1
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  npm install
fi

echo "==> Pre-run cleanup"
cleanup

echo "==> Phase 1: deploy with the local binary"
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
if [ -z "${STATE}" ]; then
  echo "FAIL: no state file at s3://${STATE_BUCKET}/${STATE_KEY} after deploy" >&2
  exit 1
fi

LAMBDA_ARNS=$(echo "${STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::Lambda::Function") | .value.physicalId] | join(" ")')
echo "    resolved backing Lambdas: ${LAMBDA_ARNS:-<none>}"

OUT_COMPUTED=$(echo "${STATE}" | jq -r '.outputs.ComputedValueResolved // ""')
if [ "${OUT_COMPUTED}" != "${EXPECTED_COMPUTED}" ]; then
  echo "FAIL: state output ComputedValueResolved is '${OUT_COMPUTED}', expected '${EXPECTED_COMPUTED}'" >&2
  echo "    (the CR Data attribute did NOT resolve into the output — GetAtt-of-CR-Data broken)" >&2
  echo "${STATE}" | jq .outputs >&2
  exit 1
fi
echo "    OK: state output ComputedValueResolved == '${EXPECTED_COMPUTED}'"

assert_param() {
  local name="$1" expected="$2" label="$3"
  set +e
  local out rc
  out=$(aws ssm get-parameter --region "${REGION}" --name "${name}" \
    --query 'Parameter.Value' --output text 2>/tmp/cr-getatt-ssm-err)
  rc=$?
  set -e
  if [ "${rc}" -ne 0 ]; then
    echo "FAIL: get-parameter exited ${rc} for ${name} (${label})" >&2
    cat /tmp/cr-getatt-ssm-err >&2 || true
    exit 1
  fi
  if [ "${out}" != "${expected}" ]; then
    echo "FAIL: SSM ${label} (${name}) Value is '${out}', expected '${expected}'" >&2
    echo "    => Fn::GetAtt(CR, '<key>') of the CR response Data did NOT resolve correctly into the dependent SSM parameter." >&2
    exit 1
  fi
  echo "    OK: ${label} (${name}) == '${expected}' on AWS"
}

echo "==> Asserting CR Data resolved into each dependent SSM parameter"
assert_param "${PARAM_COMPUTED}" "${EXPECTED_COMPUTED}" "ComputedValue"
assert_param "${PARAM_ANOTHER}" "${EXPECTED_ANOTHER}" "Another"
assert_param "${PARAM_NUMERIC}" "${EXPECTED_NUMERIC}" "NumericValue"

echo "==> Asserting the NoEcho CR Data reached AWS in the CLEAR"
assert_param "${PARAM_NOECHO}" "${EXPECTED_NOECHO}" "NoEcho Token"
assert_param "${PARAM_NOECHO_EMBEDDED}" "$(embedded_value "${EXPECTED_NOECHO}")" "NoEcho Token embedded"

echo "==> Asserting the NoEcho CR Data is MASKED in cdkd state"
STATE_AFTER=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
if [ -z "${STATE_AFTER}" ]; then
  echo "FAIL: could not re-read the state file for the NoEcho assertions" >&2
  exit 1
fi

NOECHO_ATTR=$(echo "${STATE_AFTER}" | jq -r '[.resources[] | select(.attributes.Token != null) | .attributes.Token] | first // "<absent>"')
if [ "${NOECHO_ATTR}" != "${SECRET_MASK}" ]; then
  echo "FAIL: state attributes.Token is '${NOECHO_ATTR}', expected '${SECRET_MASK}'" >&2
  echo "    => the handler's NoEcho declaration did not reach the redaction (issue #2274)" >&2
  exit 1
fi
echo "    OK: the NoEcho CR attributes.Token is masked in state"

NOECHO_PROP=$(echo "${STATE_AFTER}" | jq -r --arg n "${PARAM_NOECHO}" '[.resources[] | select(.properties.Name == $n) | .properties.Value] | first // "<absent>"')
if [ "${NOECHO_PROP}" != "${SECRET_MASK}" ]; then
  echo "FAIL: the dependent SSM parameter's state Value is '${NOECHO_PROP}', expected '${SECRET_MASK}'" >&2
  echo "    => the consumer's resolved property was persisted in the clear (issue #2274)" >&2
  exit 1
fi
echo "    OK: the dependent's state Value is masked"

OUT_NOECHO=$(echo "${STATE_AFTER}" | jq -r '.outputs.NoEchoValueResolved // "<absent>"')
if [ "${OUT_NOECHO}" != "${SECRET_MASK}" ]; then
  echo "FAIL: state output NoEchoValueResolved is '${OUT_NOECHO}', expected '${SECRET_MASK}'" >&2
  exit 1
fi
echo "    OK: state output NoEchoValueResolved is masked"

assert_embedded_masked() {
  local state="$1" prop out
  prop=$(echo "${state}" | jq -r --arg n "${PARAM_NOECHO_EMBEDDED}" '[.resources[] | select(.properties.Name == $n) | .properties.Value] | first // "<absent>"')
  if [ "${prop}" != "${SECRET_MASK}" ]; then
    echo "FAIL: the embedded dependent's state Value is '${prop}', expected '${SECRET_MASK}'" >&2
    echo "    => a NoEcho value embedded in a longer leaf reached state (issue #2453)" >&2
    exit 1
  fi
  out=$(echo "${state}" | jq -r '.outputs.NoEchoEmbeddedResolved // "<absent>"')
  if [ "${out}" != "${SECRET_MASK}" ]; then
    echo "FAIL: state output NoEchoEmbeddedResolved is '${out}', expected '${SECRET_MASK}'" >&2
    exit 1
  fi
  echo "    OK: the embedded dependent's state Value and the embedding output are masked whole"
}
assert_embedded_masked "${STATE_AFTER}"

if grep -qF "${EXPECTED_NOECHO}" <<<"${STATE_AFTER}"; then
  echo "FAIL: the NoEcho token '${EXPECTED_NOECHO}' appears somewhere in the persisted state blob" >&2
  echo "${STATE_AFTER}" | jq . >&2
  exit 1
fi
echo "    OK: the NoEcho token appears NOWHERE in the state blob"

echo "==> Asserting the echoed ServiceToken survived the redaction"
assert_service_token_addressable() {
  local token
  token=$(echo "$1" | jq -r '[.resources[] | select(.attributes.Token != null) | .properties.ServiceToken] | first // "<absent>"')
  case "${token}" in
    arn:aws*:lambda:*:function:*)
      echo "    OK: the NoEcho CR ServiceToken is still an addressable Lambda ARN"
      ;;
    *)
      echo "FAIL: the NoEcho CR's state ServiceToken is '${token}', expected a Lambda ARN" >&2
      echo "    => the handler's ECHO of a cdkd-supplied input was registered as a redaction needle" >&2
      echo "       (issue #2274 review): a masked ServiceToken makes destroy invoke a Lambda named '***'" >&2
      exit 1
      ;;
  esac
}
assert_service_token_addressable "${STATE_AFTER}"

CLEAR_ATTR=$(echo "${STATE_AFTER}" | jq -r '[.resources[] | select(.attributes.ComputedValue != null) | .attributes.ComputedValue] | first // "<absent>"')
if [ "${CLEAR_ATTR}" != "${EXPECTED_COMPUTED}" ]; then
  echo "FAIL: the non-NoEcho CR's state attributes.ComputedValue is '${CLEAR_ATTR}', expected '${EXPECTED_COMPUTED}'" >&2
  echo "    => redaction over-applied to a custom resource that declared no NoEcho" >&2
  exit 1
fi
CLEAR_PROP=$(echo "${STATE_AFTER}" | jq -r --arg n "${PARAM_COMPUTED}" '[.resources[] | select(.properties.Name == $n) | .properties.Value] | first // "<absent>"')
if [ "${CLEAR_PROP}" != "${EXPECTED_COMPUTED}" ]; then
  echo "FAIL: the non-NoEcho dependent's state Value is '${CLEAR_PROP}', expected '${EXPECTED_COMPUTED}'" >&2
  exit 1
fi
echo "    OK: the non-NoEcho custom resource and its dependent stay in the clear in state"

echo "==> Phase 2: redeploy with a rotated NoEcho token"
CDKD_TEST_NOECHO_SEED="${ROTATED_SEED}" node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

assert_param "${PARAM_NOECHO}" "${EXPECTED_NOECHO_ROTATED}" "rotated NoEcho Token"
assert_param "${PARAM_NOECHO_EMBEDDED}" "$(embedded_value "${EXPECTED_NOECHO_ROTATED}")" "rotated NoEcho Token embedded"

STATE_ROTATED=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
if [ -z "${STATE_ROTATED}" ]; then
  echo "FAIL: could not re-read the state file after the rotated deploy" >&2
  exit 1
fi
assert_embedded_masked "${STATE_ROTATED}"
for token in "${EXPECTED_NOECHO}" "${EXPECTED_NOECHO_ROTATED}"; do
  if grep -qF "${token}" <<<"${STATE_ROTATED}"; then
    echo "FAIL: the NoEcho token '${token}' appears in the state blob after the rotated deploy" >&2
    exit 1
  fi
done
echo "    OK: neither NoEcho token appears in the state blob after the rotated deploy"
assert_service_token_addressable "${STATE_ROTATED}"

echo "==> Phase 3: the secret-echo arm"
PRE_ECHO=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null) || PRE_ECHO=""
if [ -z "${PRE_ECHO}" ]; then
  echo "FAIL: premise: could not read s3://${STATE_BUCKET}/${STATE_KEY} before phase 3" >&2
  exit 1
fi
if [ "$(jq --arg t "Custom::CdkdSecretEcho" '[(.resources // {})[] | select(.resourceType == $t)] | length' <<<"${PRE_ECHO}")" != "0" ]; then
  echo "FAIL: premise: a Custom::CdkdSecretEcho resource is already deployed before phase 3." >&2
  echo "    Only phase 3 may deploy the secret-echo arm (CDKD_TEST_SECRET_ECHO on its own commands)." >&2
  exit 1
fi
SECRET_ECHO_LOG="$(mktemp)"
show_redacted() { # show_redacted <file>
  sed -e "s/${ECHO_SECRET}/<echo-secret>/g" -e "s/${NAMED_SECRET}/<named-secret>/g" \
    -e "s/${SHORT_SECRET}/<short-secret>/g" "$1" >&2
}
secret_echo_fail() { # secret_echo_fail <message> [log]
  echo "FAIL: $1" >&2
  if [ -n "${2:-}" ]; then
    echo "    captured log (secrets replaced):" >&2
    show_redacted "$2"
  fi
  exit 1
}
carries_secret() { # carries_secret <file>
  grep -qF "${ECHO_SECRET}" "$1" || grep -qF "\"${SHORT_SECRET}\"" "$1"
}
log_carries_secret() { # log_carries_secret <file>
  grep -qF "${ECHO_SECRET}" "$1" || grep -qF "${SHORT_SECRET}" "$1"
}
# A zero-row listing must fail: a clean verdict over nothing proves nothing.
assert_no_secret_in_versions() { # assert_no_secret_in_versions <description>
  local desc="$1" rows key vid body read_out scanned=0 err rc=0
  err="$(mktemp)"
  rows="$(aws s3api list-object-versions --bucket "${STATE_BUCKET}" --prefix "${PREFIX}" \
    --query 'Versions[].[Key,VersionId]' --output text 2>"${err}")" || rc=$?
  if [ "${rc}" -ne 0 ]; then
    cat "${err}" >&2
    rm -f "${err}"
    secret_echo_fail "${desc}: could not list object versions under s3://${STATE_BUCKET}/${PREFIX}"
  fi
  rm -f "${err}"
  body="$(mktemp)"
  while IFS=$'\t' read -r key vid || [ -n "${key}" ]; do
    [ -n "${key}" ] || continue
    [ -n "${vid}" ] && [ "${vid}" != "None" ] || continue
    if ! read_out="$(aws s3api get-object --bucket "${STATE_BUCKET}" --key "${key}" \
        --version-id "${vid}" "${body}" 2>&1 < /dev/null)"; then
      rm -f "${body}"
      secret_echo_fail "${desc}: could not read s3://${STATE_BUCKET}/${key} version ${vid} (${read_out})"
    fi
    if carries_secret "${body}"; then
      rm -f "${body}"
      secret_echo_fail "${desc}: s3://${STATE_BUCKET}/${key} version ${vid} carries a secret-echo value (value withheld)"
    fi
    scanned=$((scanned + 1))
  done <<< "${rows}"
  rm -f "${body}"
  [ "${scanned}" -gt 0 ] || secret_echo_fail "${desc}: scanned ZERO object versions under s3://${STATE_BUCKET}/${PREFIX}"
  echo "    OK: ${desc}: ${scanned} object version(s) scanned, none carries a secret-echo value"
}
secret_echo_record() { # secret_echo_record <state-json>
  jq -c --arg t "${SECRET_ECHO_TYPE}" '[.resources[] | select(.resourceType == $t)] | if length == 1 then .[0] else "<\(length) matches>" end' <<<"$1"
}

set +e
CDKD_TEST_NOECHO_SEED="${ROTATED_SEED}" CDKD_TEST_SECRET_ECHO=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes > "${SECRET_ECHO_LOG}" 2>&1
rc=$?
set -e
[ "${rc}" -eq 0 ] || secret_echo_fail "the secret-echo deploy exited ${rc}" "${SECRET_ECHO_LOG}"
log_carries_secret "${SECRET_ECHO_LOG}" && secret_echo_fail "the secret-echo deploy log carries a secret-echo value (value withheld)"
grep -qF "SecretEchoResource" "${SECRET_ECHO_LOG}" \
  || secret_echo_fail "the secret-echo deploy log never names SecretEchoResource: the arm did not deploy" "${SECRET_ECHO_LOG}"

STATE_ECHO=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
[ -n "${STATE_ECHO}" ] || secret_echo_fail "could not read the state file after the secret-echo deploy"
ECHO_RECORD="$(secret_echo_record "${STATE_ECHO}")"
case "${ECHO_RECORD}" in
  '"<'*) secret_echo_fail "state holds ${ECHO_RECORD} ${SECRET_ECHO_TYPE} records, expected 1" ;;
esac
ATTR_KEYS="$(jq -c '.attributes | keys' <<<"${ECHO_RECORD}")"
EXPECTED_KEYS="$(jq -cn --arg n "Named-${NAMED_SECRET}" --arg s "X${SHORT_SECRET}x" '[$n, $s, "Echo", "Other", "Public"] | sort')"
if [ "${ATTR_KEYS}" != "${EXPECTED_KEYS}" ]; then
  # A file, not a process substitution: `carries_secret` reads it twice.
  printf '%s\n' "${ATTR_KEYS}" > "${SECRET_ECHO_LOG}"
  carries_secret "${SECRET_ECHO_LOG}" \
    && secret_echo_fail "the record's attribute keys still hold a secret-echo value: a secret-named key was persisted (go-to-k/cdkd#7153 / #7181)" "${SECRET_ECHO_LOG}"
  secret_echo_fail "the record's attribute keys differ from the GetAtt-spelled key, the containing key, Echo and Public" "${SECRET_ECHO_LOG}"
fi
echo "    OK: the secret-named keys are dropped; the GetAtt-spelled key and the key that only contains the short secret are kept"
for prop in Echo Named Short; do
  [ "$(jq -r --arg p "${prop}" '.properties[$p]' <<<"${ECHO_RECORD}")" = "${SECRET_MASK}" ] \
    || secret_echo_fail "properties.${prop} is not '${SECRET_MASK}' (value withheld): a NoEcho input persisted at its position"
done
[ "$(jq -r '.attributes.Other' <<<"${ECHO_RECORD}")" = "${SECRET_MASK}" ] \
  || secret_echo_fail "attributes.Other is not '${SECRET_MASK}' (value withheld): a short NoEcho value under an unread key persisted (go-to-k/cdkd#7183)"
jq -e '.noEchoAttributeNames | index("Other") != null' <<<"${ECHO_RECORD}" >/dev/null \
  || secret_echo_fail "noEchoAttributeNames does not name Other (go-to-k/cdkd#7183)"
[ "$(jq -r '.attributes.Echo' <<<"${ECHO_RECORD}")" = "${SECRET_MASK}" ] \
  || secret_echo_fail "attributes.Echo is not '${SECRET_MASK}' (value withheld): a NoEcho value under a template-absent key persisted (go-to-k/cdkd#7158)"
[ "$(jq -r '.attributes.Public' <<<"${ECHO_RECORD}")" = "public-secret-echo-value" ] \
  || secret_echo_fail "attributes.Public was masked: the redaction over-applied to a public value"
[ "$(jq -r --arg s "X${SHORT_SECRET}x" '.attributes[$s]' <<<"${ECHO_RECORD}")" = "k-contains-short" ] \
  || secret_echo_fail "the key that only CONTAINS the short secret lost its value: the equality arm over-applied"
for out_check in "SecretEchoNamedValue:k-named" "SecretEchoPublicValue:public-secret-echo-value"; do
  out_name="${out_check%%:*}"
  out_want="${out_check#*:}"
  out_got="$(jq -r --arg o "${out_name}" '.outputs[$o] // "<absent>"' <<<"${STATE_ECHO}")"
  [ "${out_got}" = "${out_want}" ] \
    || secret_echo_fail "state output ${out_name} is '${out_got}', expected '${out_want}': the kept key did not resolve through Fn::GetAtt"
done
echo "    OK: attributes.Echo is masked, the public values stay in the clear, and the GetAtt-spelled key resolves"
assert_no_secret_in_versions "after the secret-echo deploy"

EMBEDDED_ID="$(jq -r --arg n "${PARAM_NOECHO_EMBEDDED}" '[.resources | to_entries[] | select(.value.properties.Name == $n) | .key] | if length == 1 then .[0] else "<\(length) matches>" end' <<<"${STATE_ECHO}")"
NOECHO_ID="$(jq -r --arg n "${PARAM_NOECHO}" '[.resources | to_entries[] | select(.value.properties.Name == $n) | .key] | if length == 1 then .[0] else "<\(length) matches>" end' <<<"${STATE_ECHO}")"
case "${EMBEDDED_ID}${NOECHO_ID}" in
  *"<"*) secret_echo_fail "premise: the NoEcho parameter records are not one each (embedded: ${EMBEDDED_ID}, equal: ${NOECHO_ID})" ;;
esac
drift_carries_secret() { # drift_carries_secret <file>: a secret-echo value or the NoEcho token
  log_carries_secret "$1" || grep -qF "${EXPECTED_NOECHO_ROTATED}" "$1"
}
DRIFT_JSON="$(mktemp)"
set +e
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json \
  > "${DRIFT_JSON}" 2> "${SECRET_ECHO_LOG}"
rc=$?
set -e
drift_carries_secret "${DRIFT_JSON}" && secret_echo_fail "cdkd drift --json printed a secret value (value withheld)"
drift_carries_secret "${SECRET_ECHO_LOG}" && secret_echo_fail "cdkd drift --json logged a secret value (value withheld)"
[ "$(jq -c --arg id "${EMBEDDED_ID}" '.resources[$id].noEchoLeaves' <<<"${STATE_ECHO}")" = '[["Value"]]' ] \
  || secret_echo_fail "premise: the embedded-NoEcho record does not name its Value in noEchoLeaves (go-to-k/cdkd#7189)"
[ "${rc}" -eq 0 ] || secret_echo_fail "cdkd drift exited ${rc}, expected 0 (every masked Value not compared)" "${DRIFT_JSON}"
got_drifted="$(jq -c '[.[0].drifted[] | {logicalId, changes}]' "${DRIFT_JSON}")"
[ "${got_drifted}" = "[]" ] \
  || secret_echo_fail "drift reported '${got_drifted}', expected nothing" "${DRIFT_JSON}"
want_not_compared="$(jq -cn --arg a "${NOECHO_ID}" --arg b "${EMBEDDED_ID}" '[{logicalId: $a, cause: "noEchoParameter"}, {logicalId: $b, cause: "noEchoParameter"}] | sort_by(.logicalId)')"
got_not_compared="$(jq -c '[.[0].notCompared[] | {logicalId, cause}] | sort_by(.logicalId)' "${DRIFT_JSON}")"
[ "${got_not_compared}" = "${want_not_compared}" ] \
  || secret_echo_fail "drift notCompared is '${got_not_compared}', expected '${want_not_compared}'" "${DRIFT_JSON}"
[ "$(jq -c '[.[0].deleted[]]' "${DRIFT_JSON}")" = "[]" ] \
  || secret_echo_fail "drift reported a deleted resource" "${DRIFT_JSON}"
echo "    OK: cdkd drift exits 0, both NoEcho Values are not compared, and no secret is printed"
set +e
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --revert --yes \
  > "${SECRET_ECHO_LOG}" 2>&1
rc=$?
set -e
drift_carries_secret "${SECRET_ECHO_LOG}" && secret_echo_fail "cdkd drift --revert printed a secret value (value withheld)"
[ "${rc}" -eq 0 ] || secret_echo_fail "cdkd drift --revert --yes exited ${rc}, expected 0" "${SECRET_ECHO_LOG}"
echo "    OK: cdkd drift --revert --yes exits 0 and prints no secret value"
assert_param "${PARAM_NOECHO_EMBEDDED}" "$(embedded_value "${EXPECTED_NOECHO_ROTATED}")" "embedded NoEcho Token after drift --revert"
STATE_AFTER_DRIFT=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
[ "$(secret_echo_record "${STATE_AFTER_DRIFT}")" = "${ECHO_RECORD}" ] \
  || secret_echo_fail "drift --revert rewrote the secret-echo record"
echo "    OK: drift --revert left the secret-echo record as it was"
[ "$(jq -r --arg id "${EMBEDDED_ID}" '.resources[$id].properties.Value' <<<"${STATE_AFTER_DRIFT}")" = "${SECRET_MASK}" ] \
  || secret_echo_fail "drift --revert unmasked the embedded-NoEcho Value in state (value withheld)"
grep -qF "${EXPECTED_NOECHO_ROTATED}" <<<"${STATE_AFTER_DRIFT}" \
  && secret_echo_fail "the NoEcho token is in the state blob after drift --revert (value withheld)"
echo "    OK: after drift --revert the embedded-NoEcho Value is still masked and the token is not in state"

set +e
CDKD_TEST_NOECHO_SEED="${ROTATED_SEED}" CDKD_TEST_SECRET_ECHO=true node "${LOCAL_DIST}" diff "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" > "${SECRET_ECHO_LOG}" 2>&1
set -e
log_carries_secret "${SECRET_ECHO_LOG}" && secret_echo_fail "cdkd diff printed a secret-echo value (value withheld)"
grep -q "No changes detected" "${SECRET_ECHO_LOG}" \
  || secret_echo_fail "the diff after the secret-echo deploy is not clean" "${SECRET_ECHO_LOG}"
set +e
CDKD_TEST_NOECHO_SEED="${ROTATED_SEED}" CDKD_TEST_SECRET_ECHO=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes > "${SECRET_ECHO_LOG}" 2>&1
rc=$?
set -e
[ "${rc}" -eq 0 ] || secret_echo_fail "the secret-echo redeploy exited ${rc}" "${SECRET_ECHO_LOG}"
log_carries_secret "${SECRET_ECHO_LOG}" && secret_echo_fail "the secret-echo redeploy log carries a secret-echo value (value withheld)"
STATE_REDEPLOY=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
[ "$(secret_echo_record "${STATE_REDEPLOY}")" = "${ECHO_RECORD}" ] \
  || secret_echo_fail "the NO_CHANGE redeploy rewrote the secret-echo record" "${SECRET_ECHO_LOG}"
echo "    OK: the diff is clean and the redeploy leaves the secret-echo record as it was"
assert_no_secret_in_versions "after the secret-echo redeploy"
rm -f "${SECRET_ECHO_LOG}"
SECRET_ECHO_LOG=""

echo "==> Phase 3b: cdkd scrub repairs a planted short NoEcho echo (go-to-k/cdkd#7188)"
SECRET_ECHO_LOG="$(mktemp)"
SCRUB_PLANT="$(mktemp)"
STATE_PRE_SCRUB=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null) || STATE_PRE_SCRUB=""
[ -n "${STATE_PRE_SCRUB}" ] || secret_echo_fail "premise: could not read the state file before phase 3b"
ECHO_ID="$(jq -r --arg t "${SECRET_ECHO_TYPE}" '[.resources | to_entries[] | select(.value.resourceType == $t) | .key] | if length == 1 then .[0] else "<\(length) matches>" end' <<<"${STATE_PRE_SCRUB}")"
case "${ECHO_ID}" in
  '<'*) secret_echo_fail "premise: state holds ${ECHO_ID} ${SECRET_ECHO_TYPE} records before phase 3b, expected 1" ;;
esac
[ "$(jq -r --arg id "${ECHO_ID}" '.resources[$id].attributes.Other' <<<"${STATE_PRE_SCRUB}")" = "${SECRET_MASK}" ] \
  || secret_echo_fail "premise: attributes.Other is not '${SECRET_MASK}' before the plant (value withheld)"
[ "$(jq -r '(.orphans // []) | length' <<<"${STATE_PRE_SCRUB}")" = "0" ] \
  || secret_echo_fail "premise: state already holds a rollback orphan before phase 3b"
jq --arg id "${ECHO_ID}" --arg s "${SHORT_SECRET}" '
  .resources[$id].attributes.Other = $s
  | .resources[$id].noEchoAttributeNames = ((.resources[$id].noEchoAttributeNames // []) - ["Other"])
  | .orphans = [{logicalId: $id, orphanedAt: 1, state: .resources[$id]}]' \
  <<<"${STATE_PRE_SCRUB}" > "${SCRUB_PLANT}"
aws s3 cp "${SCRUB_PLANT}" "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}" --quiet
rm -f "${SCRUB_PLANT}"
STATE_PLANTED=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
[ "$(jq -r --arg id "${ECHO_ID}" --arg s "${SHORT_SECRET}" '.resources[$id].attributes.Other == $s and .orphans[0].state.attributes.Other == $s' <<<"${STATE_PLANTED}")" = "true" ] \
  || secret_echo_fail "premise: the plant did not land (live and orphan attributes.Other)"
set +e
CDKD_TEST_NOECHO_SEED="${ROTATED_SEED}" CDKD_TEST_SECRET_ECHO=true node "${LOCAL_DIST}" scrub "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" > "${SECRET_ECHO_LOG}" 2>&1
rc=$?
set -e
log_carries_secret "${SECRET_ECHO_LOG}" && secret_echo_fail "cdkd scrub printed a secret-echo value (value withheld)"
[ "${rc}" -eq 0 ] || secret_echo_fail "cdkd scrub exited ${rc}" "${SECRET_ECHO_LOG}"
STATE_SCRUBBED=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
[ -n "${STATE_SCRUBBED}" ] || secret_echo_fail "could not read the state file after cdkd scrub"
for where in ".resources[\$id]" ".orphans[0].state"; do
  [ "$(jq -r --arg id "${ECHO_ID}" "${where}.attributes.Other" <<<"${STATE_SCRUBBED}")" = "${SECRET_MASK}" ] \
    || secret_echo_fail "after cdkd scrub ${where}.attributes.Other is not '${SECRET_MASK}' (value withheld): the short NoEcho echo was not repaired (go-to-k/cdkd#7188)" "${SECRET_ECHO_LOG}"
  jq -e --arg id "${ECHO_ID}" "${where}.noEchoAttributeNames | index(\"Other\") != null" <<<"${STATE_SCRUBBED}" >/dev/null \
    || secret_echo_fail "after cdkd scrub ${where}.noEchoAttributeNames does not name Other (go-to-k/cdkd#7188)" "${SECRET_ECHO_LOG}"
done
[ "$(jq -r --arg id "${ECHO_ID}" '.resources[$id].attributes.Public' <<<"${STATE_SCRUBBED}")" = "public-secret-echo-value" ] \
  || secret_echo_fail "cdkd scrub masked attributes.Public: the repair over-applied to a public value"
echo "    OK: cdkd scrub masked and declared the planted short echo on the live record and the orphan"
assert_no_secret_in_versions "after cdkd scrub"
jq 'del(.orphans)' <<<"${STATE_SCRUBBED}" > "${SECRET_ECHO_LOG}"
aws s3 cp "${SECRET_ECHO_LOG}" "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}" --quiet
SCRUBBED_RECORD="$(secret_echo_record "$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)")"
set +e
CDKD_TEST_NOECHO_SEED="${ROTATED_SEED}" CDKD_TEST_SECRET_ECHO=true node "${LOCAL_DIST}" diff "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" > "${SECRET_ECHO_LOG}" 2>&1
set -e
log_carries_secret "${SECRET_ECHO_LOG}" && secret_echo_fail "cdkd diff after cdkd scrub printed a secret-echo value (value withheld)"
grep -q "No changes detected" "${SECRET_ECHO_LOG}" \
  || secret_echo_fail "the diff after cdkd scrub is not clean: the repair reads as a change" "${SECRET_ECHO_LOG}"
set +e
CDKD_TEST_NOECHO_SEED="${ROTATED_SEED}" CDKD_TEST_SECRET_ECHO=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes > "${SECRET_ECHO_LOG}" 2>&1
rc=$?
set -e
[ "${rc}" -eq 0 ] || secret_echo_fail "the redeploy after cdkd scrub exited ${rc}" "${SECRET_ECHO_LOG}"
log_carries_secret "${SECRET_ECHO_LOG}" && secret_echo_fail "the redeploy after cdkd scrub printed a secret-echo value (value withheld)"
[ "$(secret_echo_record "$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)")" = "${SCRUBBED_RECORD}" ] \
  || secret_echo_fail "the NO_CHANGE redeploy after cdkd scrub rewrote the repaired record" "${SECRET_ECHO_LOG}"
echo "    OK: after cdkd scrub the diff is clean and the redeploy leaves the repaired record as it was"
assert_no_secret_in_versions "after the redeploy following cdkd scrub"
rm -f "${SECRET_ECHO_LOG}"
SECRET_ECHO_LOG=""

echo "==> Phase 3c: cdkd scrub masks NoEcho plaintext in pre-v11 orphan and superseded records (go-to-k/cdkd#7191)"
SECRET_ECHO_LOG="$(mktemp)"
SCRUB_PLANT="$(mktemp)"
GONE_PLACEHOLDER="gone-7191-placeholder"
STATE_PRE_3C=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null) || STATE_PRE_3C=""
[ -n "${STATE_PRE_3C}" ] || secret_echo_fail "premise: could not read the state file before phase 3c"
ECHO_ID="$(jq -r --arg t "${SECRET_ECHO_TYPE}" '[.resources | to_entries[] | select(.value.resourceType == $t) | .key] | if length == 1 then .[0] else "<\(length) matches>" end' <<<"${STATE_PRE_3C}")"
case "${ECHO_ID}" in
  '<'*) secret_echo_fail "premise: state holds ${ECHO_ID} ${SECRET_ECHO_TYPE} records before phase 3c, expected 1" ;;
esac
for leaf in Short Echo; do
  jq -e --arg id "${ECHO_ID}" --arg l "${leaf}" '.resources[$id].noEchoLeaves | any(.[]; . == [$l])' <<<"${STATE_PRE_3C}" >/dev/null \
    || secret_echo_fail "premise: the live ${SECRET_ECHO_TYPE} record does not name properties.${leaf} in noEchoLeaves"
done
[ "$(jq -r '((.orphans // []) | length) + ((.supersededResources // []) | length)' <<<"${STATE_PRE_3C}")" = "0" ] \
  || secret_echo_fail "premise: state already holds an orphan or superseded record before phase 3c"
jq --arg id "${ECHO_ID}" --arg s "${SHORT_SECRET}" --arg e "${ECHO_SECRET}" --arg g "${GONE_PLACEHOLDER}" '
  (.resources[$id] | del(.noEchoLeaves) | .properties.Short = $s | .properties.Echo = $e) as $old
  | .orphans = [
      {logicalId: $id, orphanedAt: 1, state: $old},
      {logicalId: "Gone7191", orphanedAt: 1,
       state: (.resources[$id] | del(.noEchoLeaves) | .properties.Short = $g)}
    ]
  | .supersededResources = [{logicalId: $id, supersededAt: 1, state: $old}]' \
  <<<"${STATE_PRE_3C}" > "${SCRUB_PLANT}"
aws s3 cp "${SCRUB_PLANT}" "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}" --quiet
rm -f "${SCRUB_PLANT}"
STATE_PLANTED=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
[ "$(jq -r --arg s "${SHORT_SECRET}" --arg e "${ECHO_SECRET}" '[.orphans[0].state, .supersededResources[0].state] | all(.properties.Short == $s and .properties.Echo == $e and (has("noEchoLeaves") | not))' <<<"${STATE_PLANTED}")" = "true" ] \
  || secret_echo_fail "premise: the pre-v11 plant did not land (orphan and superseded properties, value withheld)"
set +e
CDKD_TEST_NOECHO_SEED="${ROTATED_SEED}" CDKD_TEST_SECRET_ECHO=true node "${LOCAL_DIST}" scrub "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" > "${SECRET_ECHO_LOG}" 2>&1
rc=$?
set -e
log_carries_secret "${SECRET_ECHO_LOG}" && secret_echo_fail "cdkd scrub printed a secret-echo value (value withheld)"
[ "${rc}" -eq 0 ] || secret_echo_fail "cdkd scrub exited ${rc}" "${SECRET_ECHO_LOG}"
STATE_SCRUBBED=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
[ -n "${STATE_SCRUBBED}" ] || secret_echo_fail "could not read the state file after the phase 3c scrub"
for where in ".orphans[0].state" ".supersededResources[0].state"; do
  for leaf in Short Echo; do
    [ "$(jq -r "${where}.properties.${leaf}" <<<"${STATE_SCRUBBED}")" = "${SECRET_MASK}" ] \
      || secret_echo_fail "after cdkd scrub ${where}.properties.${leaf} is not '${SECRET_MASK}' (value withheld): the pre-v11 NoEcho plaintext was not masked (go-to-k/cdkd#7191)" "${SECRET_ECHO_LOG}"
  done
  jq -e "${where}.noEchoLeaves | any(.[]; . == [\"Short\"])" <<<"${STATE_SCRUBBED}" >/dev/null \
    || secret_echo_fail "after cdkd scrub ${where}.noEchoLeaves does not name Short (go-to-k/cdkd#7191)" "${SECRET_ECHO_LOG}"
done
[ "$(jq -r '.orphans[1].state.properties.Short' <<<"${STATE_SCRUBBED}")" = "${GONE_PLACEHOLDER}" ] \
  || secret_echo_fail "cdkd scrub rewrote the gone-logical-id orphan's placeholder: it masked by guessing (go-to-k/cdkd#7191)" "${SECRET_ECHO_LOG}"
grep -qF "orphan record Gone7191" "${SECRET_ECHO_LOG}" \
  || secret_echo_fail "cdkd scrub did not report the gone-logical-id orphan it cannot position (go-to-k/cdkd#7191)" "${SECRET_ECHO_LOG}"
echo "    OK: cdkd scrub masked the pre-v11 orphan and superseded plaintext and reported the gone-id orphan"
assert_no_secret_in_versions "after the phase 3c scrub"
set +e
CDKD_TEST_NOECHO_SEED="${ROTATED_SEED}" CDKD_TEST_SECRET_ECHO=true node "${LOCAL_DIST}" scrub "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --dry-run --fail > "${SECRET_ECHO_LOG}" 2>&1
rc=$?
set -e
log_carries_secret "${SECRET_ECHO_LOG}" && secret_echo_fail "the second cdkd scrub printed a secret-echo value (value withheld)"
grep -qF "No plaintext secrets found in" "${SECRET_ECHO_LOG}" \
  && secret_echo_fail "the second cdkd scrub called the stack clean over a record it cannot position (go-to-k/cdkd#7191)" "${SECRET_ECHO_LOG}"
grep -qF "orphan record Gone7191" "${SECRET_ECHO_LOG}" \
  || secret_echo_fail "the second cdkd scrub did not report the gone-logical-id orphan (go-to-k/cdkd#7191)" "${SECRET_ECHO_LOG}"
[ "${rc}" -eq 1 ] || secret_echo_fail "the second cdkd scrub --fail exited ${rc}, expected 1 over the unverifiable orphan (go-to-k/cdkd#7194)" "${SECRET_ECHO_LOG}"
grep -qF -- "--mask-unpositioned" "${SECRET_ECHO_LOG}" \
  || secret_echo_fail "the second cdkd scrub did not name --mask-unpositioned as the remedy (go-to-k/cdkd#7194)" "${SECRET_ECHO_LOG}"
echo "    OK: a second cdkd scrub --fail reports the gone-id orphan, exits 1 and names --mask-unpositioned"
GONE_PHYSICAL_ID="$(jq -r '.orphans[1].state.physicalId' <<<"${STATE_SCRUBBED}")"
set +e
CDKD_TEST_NOECHO_SEED="${ROTATED_SEED}" CDKD_TEST_SECRET_ECHO=true node "${LOCAL_DIST}" scrub "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --mask-unpositioned > "${SECRET_ECHO_LOG}" 2>&1
rc=$?
set -e
log_carries_secret "${SECRET_ECHO_LOG}" && secret_echo_fail "cdkd scrub --mask-unpositioned printed a secret-echo value (value withheld)"
grep -qF "${GONE_PLACEHOLDER}" "${SECRET_ECHO_LOG}" \
  && secret_echo_fail "cdkd scrub --mask-unpositioned printed the gone-id orphan's value" "${SECRET_ECHO_LOG}"
[ "${rc}" -eq 0 ] || secret_echo_fail "cdkd scrub --mask-unpositioned exited ${rc}" "${SECRET_ECHO_LOG}"
STATE_SCRUBBED=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
[ -n "${STATE_SCRUBBED}" ] || secret_echo_fail "could not read the state file after cdkd scrub --mask-unpositioned"
[ "$(jq -r --arg m "${SECRET_MASK}" '.orphans[1].state | [(.properties, .observedProperties, .attributes) // {} | .. | strings | select(. != "" and . != $m and (test("^\\{\\{resolve:[^}]*\\}\\}$") | not))] | length' <<<"${STATE_SCRUBBED}")" = "0" ] \
  || secret_echo_fail "after --mask-unpositioned the gone-id orphan still holds an unmasked string value (value withheld, go-to-k/cdkd#7194)" "${SECRET_ECHO_LOG}"
[ "$(jq -r '.orphans[1].state.properties.Short' <<<"${STATE_SCRUBBED}")" = "${SECRET_MASK}" ] \
  || secret_echo_fail "after --mask-unpositioned the gone-id orphan's properties.Short is not '${SECRET_MASK}' (go-to-k/cdkd#7194)" "${SECRET_ECHO_LOG}"
jq -e '.orphans[1].state.noEchoLeaves | any(.[]; . == ["Short"])' <<<"${STATE_SCRUBBED}" >/dev/null \
  || secret_echo_fail "after --mask-unpositioned the gone-id orphan's noEchoLeaves does not name Short (go-to-k/cdkd#7194)" "${SECRET_ECHO_LOG}"
[ "$(jq -r '[.orphans[1].logicalId, .orphans[1].state.physicalId] | join(" ")' <<<"${STATE_SCRUBBED}")" = "Gone7191 ${GONE_PHYSICAL_ID}" ] \
  || secret_echo_fail "--mask-unpositioned changed the gone-id orphan's logical or physical id (go-to-k/cdkd#7194)" "${SECRET_ECHO_LOG}"
assert_no_secret_in_versions "after cdkd scrub --mask-unpositioned"
set +e
CDKD_TEST_NOECHO_SEED="${ROTATED_SEED}" CDKD_TEST_SECRET_ECHO=true node "${LOCAL_DIST}" scrub "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --dry-run --fail > "${SECRET_ECHO_LOG}" 2>&1
rc=$?
set -e
log_carries_secret "${SECRET_ECHO_LOG}" && secret_echo_fail "the scrub after --mask-unpositioned printed a secret-echo value (value withheld)"
[ "${rc}" -eq 0 ] || secret_echo_fail "cdkd scrub --dry-run --fail exited ${rc} after --mask-unpositioned, expected 0 (go-to-k/cdkd#7194)" "${SECRET_ECHO_LOG}"
grep -qF "orphan record Gone7191" "${SECRET_ECHO_LOG}" \
  && secret_echo_fail "the scrub after --mask-unpositioned still reports the gone-id orphan (go-to-k/cdkd#7194)" "${SECRET_ECHO_LOG}"
echo "    OK: --mask-unpositioned masked the gone-id orphan, and cdkd scrub --dry-run --fail exits 0 after it"
jq 'del(.orphans) | del(.supersededResources)' <<<"${STATE_SCRUBBED}" > "${SECRET_ECHO_LOG}"
aws s3 cp "${SECRET_ECHO_LOG}" "s3://${STATE_BUCKET}/${STATE_KEY}" --region "${REGION}" --quiet
rm -f "${SECRET_ECHO_LOG}"
SECRET_ECHO_LOG=""

echo "==> Phase 4: destroy"
# Destroy with the arm in the template, so NoEcho inputs re-resolve and the Delete handler runs
# instead of being skipped.
DESTROY_LOG="$(mktemp)"
set +e
CDKD_TEST_SECRET_ECHO=true node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force > "${DESTROY_LOG}" 2>&1
rc=$?
set -e
if [ "${rc}" -ne 0 ] || grep -qF "Delete handler not invoked" "${DESTROY_LOG}"; then
  echo "FAIL: destroy exited ${rc} or skipped a custom resource's Delete handler; log (secrets replaced):" >&2
  show_redacted "${DESTROY_LOG}"
  rm -f "${DESTROY_LOG}"
  exit 1
fi
log_carries_secret "${DESTROY_LOG}" && { rm -f "${DESTROY_LOG}"; echo "FAIL: the destroy log carries a secret-echo value (value withheld)" >&2; exit 1; }
rm -f "${DESTROY_LOG}"
echo "    OK: destroy ran every Delete handler and printed no secret-echo value"

assert_gone "state file s3://${STATE_BUCKET}/${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state file is gone"

for p in "${PARAM_COMPUTED}" "${PARAM_ANOTHER}" "${PARAM_NUMERIC}" "${PARAM_NOECHO}" "${PARAM_NOECHO_EMBEDDED}"; do
  assert_gone "SSM parameter ${p} still exists after destroy (orphan)" aws ssm get-parameter --region "${REGION}" --name "${p}"
done
echo "    OK: all five SSM parameters are gone"

for arn in ${LAMBDA_ARNS}; do
  assert_gone "backing Lambda ${arn} still exists after destroy (orphan)" aws lambda get-function --region "${REGION}" --function-name "${arn}"
done
if [ -n "${LAMBDA_ARNS}" ]; then
  echo "    OK: every backing Lambda is gone"
fi

# Disarm the traps first: `cleanup` on EXIT would write fresh delete markers after the sweep.
trap - EXIT INT TERM
s3_purge_prefix_versions "${STATE_BUCKET}" "${PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${PREFIX}" "stack state teardown"

echo ""
echo "=== PASS: Custom Resource Data GetAtt -> dependent property integ ==="
