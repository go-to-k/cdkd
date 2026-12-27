#!/usr/bin/env bash
# Deploys must exit 0 over masked output reads: never add the strict-GetAtt flag here.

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

. ../s3-versions.sh
. ../state-schema-version.sh

PARENT="CdkdCrNoEchoNestedExample"
CHILD="${PARENT}~Child"
PRODUCER="CdkdCrNoEchoProducerExample"
CONSUMER="CdkdCrNoEchoConsumerExample"
PARAM_PARENT="CdkdCrNoEchoParamExample"
PARAM_CHILD="${PARAM_PARENT}~ParamChild"
PARAMVALUE="CdkdCrNoEchoParamValueExample"
PARAMVALUE_CHILD="${PARAMVALUE}~ParamValueChild"
REGION="${AWS_REGION:-us-east-1}"

PARENT_KEY="cdkd/${PARENT}/${REGION}/state.json"
CHILD_KEY="cdkd/${CHILD}/${REGION}/state.json"
PRODUCER_KEY="cdkd/${PRODUCER}/${REGION}/state.json"
CONSUMER_KEY="cdkd/${CONSUMER}/${REGION}/state.json"
PARAM_PARENT_KEY="cdkd/${PARAM_PARENT}/${REGION}/state.json"
PARAM_CHILD_KEY="cdkd/${PARAM_CHILD}/${REGION}/state.json"
PARAMVALUE_KEY="cdkd/${PARAMVALUE}/${REGION}/state.json"
PARAMVALUE_CHILD_KEY="cdkd/${PARAMVALUE_CHILD}/${REGION}/state.json"
PARENT_PREFIX="$(s3_stack_prefix "${PARENT}" "${REGION}")"
CHILD_PREFIX="$(s3_stack_prefix "${CHILD}" "${REGION}")"
PRODUCER_PREFIX="$(s3_stack_prefix "${PRODUCER}" "${REGION}")"
CONSUMER_PREFIX="$(s3_stack_prefix "${CONSUMER}" "${REGION}")"
PARAM_PARENT_PREFIX="$(s3_stack_prefix "${PARAM_PARENT}" "${REGION}")"
PARAM_CHILD_PREFIX="$(s3_stack_prefix "${PARAM_CHILD}" "${REGION}")"
PARAMVALUE_PREFIX="$(s3_stack_prefix "${PARAMVALUE}" "${REGION}")"
PARAMVALUE_CHILD_PREFIX="$(s3_stack_prefix "${PARAMVALUE_CHILD}" "${REGION}")"
# The exports index is shared by all stacks in the region: only read it, and purge `noncurrent` by
# key, never `all` or by prefix.
INDEX_KEY="cdkd/_index/${REGION}/exports.json"

NOECHO_EXPORT_NAME="CdkdCrNoEchoNestedToken"
PARENT_NOECHO_PARAM="/cdkd-integ/cr-noecho-nested/parent/noecho"
PARENT_PLAIN_PARAM="/cdkd-integ/cr-noecho-nested/parent/plain"
PARENT_STATIC_PARAM="/cdkd-integ/cr-noecho-nested/parent/static"
CONSUMER_NOECHO_PARAM="/cdkd-integ/cr-noecho-nested/consumer/noecho"
PRODUCER_NOECHO_PARAM="/cdkd-integ/cr-noecho-nested/producer/noecho"
CONSUMER_PLAIN_PARAM="/cdkd-integ/cr-noecho-nested/consumer/plain"
CHILD_FUNCTION="cdkd-integ-crnoecho-nested-child"
PRODUCER_FUNCTION="cdkd-integ-crnoecho-nested-producer"
PARAM_FUNCTION="cdkd-integ-crnoecho-nested-param"
PARAM_CHILD_TOKEN_PARAM="/cdkd-integ/cr-noecho-nested/param-child/token"
PARAM_CHILD_CODE_PARAM="/cdkd-integ/cr-noecho-nested/param-child/code"
PRODUCER_LAYER_ID="ProducerNoEchoLayer"
PARAM_CHILD_LAYER_ID="ParamChildLayer"
PRODUCER_LAYER_NAME="cdkd-integ-crnoecho-nested-producer-layer"
PARAM_CHILD_LAYER_NAME="cdkd-integ-crnoecho-nested-paramchild-layer"
ID_REF_PARAM="/cdkd-integ/cr-noecho-nested/param-parent/id-ref"
NOECHO_PARAM_EXPORT_NAME="CdkdCrNoEchoNestedParamValue"
PARAMVALUE_CHILD_PARAM="/cdkd-integ/cr-noecho-nested/paramvalue-child/value"
PARAMVALUE_SAME_PARAM="/cdkd-integ/cr-noecho-nested/paramvalue/value"
CONSUMER_PARAMVALUE_PARAM="/cdkd-integ/cr-noecho-nested/consumer/paramvalue"
CONSUMER_SHORT_JOIN_PARAM="/cdkd-integ/cr-noecho-nested/consumer/short-join"

CHILD_TOKEN_V1="noecho-child-token-integ"
CHILD_TOKEN_V2="noecho-child-token-updated"
PRODUCER_TOKEN="noecho-producer-token-integ"
PRODUCER_TOKEN_V2="noecho-producer-token-updated"
PARAM_TOKEN="noecho-param-token-integ"
PARAM_TOKEN_V2="noecho-param-token-rotated"
PARAMVALUE_TOKEN="noecho-paramvalue-token-integ"
# Must match lib/param-value-stack.ts. Three characters, below every needle floor, so the scans
# look for the joined spelling, which no other text holds.
SHORT_TOKEN="q7z"
SHORT_JOINED="u:${SHORT_TOKEN}@h"
CHILD_CODE_JOINED="p:${SHORT_TOKEN}@h"
ID_V1="cr-noecho-nested-id-integ"
ID_V2="cr-noecho-nested-id-rotated"
CHILD_PLAIN="plain-child-value-integ"
CHILD_PLAIN_V2="plain-child-value-updated"
CHILD_PLAIN_V3="plain-child-value-rotated"
CHILD_STATIC="static-child-value"
PRODUCER_PLAIN="plain-producer-value-integ"
SECRET_MASK="***"

LOCAL_DIST="${PWD}/../../../dist/cli.js"
LOCAL_SCHEMA_VERSION="$(cat ../../../dist/*.js 2>/dev/null | awk '
  !inside && !done && /STATE_SCHEMA_VERSIONS_READABLE = \[/ {
    inside = 1
    sub(/.*STATE_SCHEMA_VERSIONS_READABLE = \[/, "")
  }
  inside {
    line = $0
    closes = (line ~ /\]/)
    sub(/\].*/, "", line)
    n = split(line, parts, ",")
    for (i = 1; i <= n; i++) {
      gsub(/[^0-9]/, "", parts[i])
      if (parts[i] != "") last = parts[i]
    }
    if (closes) { inside = 0; done = 1 }
  }
  END { if (done) print last }
')"
case "${LOCAL_SCHEMA_VERSION}" in
  '' | *[!0-9]*)
    echo "FAIL: could not read the readable schema versions from the built dist/ (is it built?)" >&2
    exit 1
    ;;
esac
DEPLOY_LOG=""

pass() { echo "    OK: $1"; }
fail() { # fail <message>
  echo "FAIL: $1" >&2
  exit 1
}

cleanup() {
  (
    set +eu
    echo "==> Cleanup: dropping any leftover state + AWS resources"
    if [ -f "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
      node "${LOCAL_DIST}" destroy --all \
        --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --force >/dev/null 2>&1
      # Consumer before producer: a producer's destroy is refused while a consumer's state still
      # names its export.
      for s in "${CONSUMER}" "${PRODUCER}" "${CHILD}" "${PARENT}" "${PARAM_CHILD}" "${PARAM_PARENT}" \
               "${PARAMVALUE_CHILD}" "${PARAMVALUE}"; do
        node "${LOCAL_DIST}" state destroy "${s}" \
          --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
      done
    fi
    for p in "${PARENT_NOECHO_PARAM}" "${PARENT_PLAIN_PARAM}" "${PARENT_STATIC_PARAM}" \
             "${CONSUMER_NOECHO_PARAM}" "${CONSUMER_PLAIN_PARAM}" "${PRODUCER_NOECHO_PARAM}" \
             "${PARAM_CHILD_TOKEN_PARAM}" "${PARAM_CHILD_CODE_PARAM}" "${ID_REF_PARAM}" "${PARAMVALUE_CHILD_PARAM}" \
             "${PARAMVALUE_SAME_PARAM}" "${CONSUMER_PARAMVALUE_PARAM}" "${CONSUMER_SHORT_JOIN_PARAM}"; do
      aws ssm delete-parameter --region "${REGION}" --name "${p}" >/dev/null 2>&1
    done
    for l in "${PRODUCER_LAYER_NAME}" "${PARAM_CHILD_LAYER_NAME}"; do
      for v in $(aws lambda list-layer-versions --region "${REGION}" --layer-name "${l}" \
          --query 'LayerVersions[].Version' --output text 2>/dev/null); do
        aws lambda delete-layer-version --region "${REGION}" --layer-name "${l}" \
          --version-number "${v}" >/dev/null 2>&1
      done
    done
    for f in "${CHILD_FUNCTION}" "${PRODUCER_FUNCTION}" "${PARAM_FUNCTION}"; do
      aws lambda delete-function --region "${REGION}" --function-name "${f}" >/dev/null 2>&1
      aws logs delete-log-group --region "${REGION}" --log-group-name "/aws/lambda/${f}" >/dev/null 2>&1
    done
    if [ -n "${STATE_BUCKET:-}" ]; then
      # `noncurrent` only: this runs pre-run and from traps, where a live state.json may be the
      # only record of standing resources.
      s3_purge_prefix_versions "${STATE_BUCKET}" "${PARENT_PREFIX:-}" noncurrent
      s3_purge_prefix_versions "${STATE_BUCKET}" "${CHILD_PREFIX:-}" noncurrent
      s3_purge_prefix_versions "${STATE_BUCKET}" "${PRODUCER_PREFIX:-}" noncurrent
      s3_purge_prefix_versions "${STATE_BUCKET}" "${CONSUMER_PREFIX:-}" noncurrent
      s3_purge_prefix_versions "${STATE_BUCKET}" "${PARAM_PARENT_PREFIX:-}" noncurrent
      s3_purge_prefix_versions "${STATE_BUCKET}" "${PARAM_CHILD_PREFIX:-}" noncurrent
      s3_purge_prefix_versions "${STATE_BUCKET}" "${PARAMVALUE_PREFIX:-}" noncurrent
      s3_purge_prefix_versions "${STATE_BUCKET}" "${PARAMVALUE_CHILD_PREFIX:-}" noncurrent
      s3_purge_key_versions "${STATE_BUCKET}" "${INDEX_KEY:-}" noncurrent
    fi
    rm -f "${DEPLOY_LOG:-}"
  )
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

echo "=== NoEcho custom resource value across a stack boundary (issue #2460) ==="
echo "Parent:   ${PARENT} (child ${CHILD})"
echo "Producer: ${PRODUCER}"
echo "Consumer: ${CONSUMER}"
echo "Region:   ${REGION}"

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  pnpm install --ignore-workspace --prefer-offline
fi

# Five minutes early to absorb host-vs-S3 clock skew; perl because BSD and GNU `date` differ on
# relative arithmetic.
RUN_START="$(perl -MPOSIX -e 'print strftime("%Y-%m-%dT%H:%M:%S+00:00", gmtime(time - 300))')"

echo "==> Pre-run cleanup"
cleanup
DEPLOY_LOG="$(mktemp)"

TOKENS="${CHILD_TOKEN_V1} ${CHILD_TOKEN_V2} ${PRODUCER_TOKEN} ${PRODUCER_TOKEN_V2} ${PARAM_TOKEN} ${PARAM_TOKEN_V2} ${PARAMVALUE_TOKEN} ${SHORT_JOINED} ${CHILD_CODE_JOINED}"

assert_no_tokens() { # assert_no_tokens <what> <text>
  local t n=0
  for t in ${TOKENS}; do
    n=$((n + 1))
    # Not `printf | grep -q`: under pipefail a SIGPIPE can turn a match into a silent pass.
    if [[ "$2" == *"${t}"* ]]; then
      echo "  offending line(s), tokens rewritten:" >&2
      printf '%s\n' "$2" | grep -F -e "${t}" | head -20 | redact_tokens >&2 || true
      # Report the token's position, never its value.
      fail "$1 carries NoEcho token #${n} of TOKENS"
    fi
  done
  pass "$1 carries no NoEcho value"
}

redact_tokens() { # stdin -> stdout, every token rewritten to `<noecho>`
  local line t
  while IFS= read -r line || [ -n "${line}" ]; do
    for t in ${TOKENS}; do
      line="${line//"${t}"/<noecho>}"
    done
    printf '%s\n' "${line}"
  done
}

assert_eq() { # assert_eq <what> <actual> <expected>
  if [ "$2" != "$3" ]; then
    fail "$1 is '$2', expected '$3'"
  fi
  pass "$1 == '$3'"
}

read_state() { # read_state <key> — strict: a failed read aborts the run
  local body
  body="$(aws s3 cp "s3://${STATE_BUCKET}/$1" -)" || return 1
  if [ -z "${body}" ]; then
    echo "FAIL: empty state at s3://${STATE_BUCKET}/$1" >&2
    return 1
  fi
  printf '%s' "${body}"
}

ssm_value() { # ssm_value <name> — strict
  aws ssm get-parameter --region "${REGION}" --name "$1" \
    --query 'Parameter.Value' --output text
}

param_state_value() { # param_state_value <state-json> <name>
  printf '%s' "$1" | jq -r --arg n "$2" \
    '[.resources[] | select(.properties.Name == $n) | .properties.Value] | if length == 1 then .[0] else "<\(length) matches>" end'
}

list_versions() { # list_versions <prefix> <query>
  local err out rc=0
  err="$(mktemp)"
  out="$(aws s3api list-object-versions --bucket "${STATE_BUCKET}" \
    --prefix "$1" --query "$2" --output text 2>"${err}")" || rc=$?
  if [ "${rc}" -ne 0 ]; then
    cat "${err}" >&2
    rm -f "${err}"
    return 1
  fi
  rm -f "${err}"
  printf '%s' "${out}"
}

# A zero-row listing must fail: the scope would name nothing, so a clean verdict would be about
# the wrong key space.
assert_no_tokens_in_versions() { # <scope> <description>
  local scope="$1" desc="$2" rows key vid body scanned=0 t
  rows="$(list_versions "${scope}" 'Versions[].[Key,VersionId]')" \
    || fail "${desc}: could not list object versions under s3://${STATE_BUCKET}/${scope}"
  while IFS=$'\t' read -r key vid || [ -n "${key}" ]; do
    [ -n "${key}" ] || continue
    [ -n "${vid}" ] || continue
    [ "${vid}" != "None" ] || continue
    if ! body="$(aws s3api get-object --bucket "${STATE_BUCKET}" --key "${key}" \
        --version-id "${vid}" /dev/stdout < /dev/null 2>&1)"; then
      # The exports index is shared: another run or `cdkd gc` can remove a version between list
      # and read. Tolerate that for this key only.
      if [ "${scope}" = "${INDEX_KEY}" ] \
          && [[ "${body}" == *NoSuchVersion* || "${body}" == *NoSuchKey* ]]; then
        continue
      fi
      fail "${desc}: could not read s3://${STATE_BUCKET}/${key} version ${vid} (${body})"
    fi
    for t in ${TOKENS}; do
      if [[ "${body}" == *"${t}"* ]]; then
        fail "${desc}: s3://${STATE_BUCKET}/${key} version ${vid} carries a NoEcho token (value withheld)"
      fi
    done
    scanned=$((scanned + 1))
  done <<< "${rows}"
  if [ "${scanned}" -eq 0 ]; then
    fail "${desc}: scanned ZERO object versions under s3://${STATE_BUCKET}/${scope}"
  fi
  pass "${desc}: ${scanned} object version(s) scanned, none carries a NoEcho value"
}

run_deploy() { # run_deploy <phase label> <Deploying|Updating|Unchanged> [env assignment]
  local label="$1" verb="$2" rc
  shift 2
  : > "${DEPLOY_LOG}"
  set +e
  env "$@" node "${LOCAL_DIST}" deploy --all --verbose \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes > "${DEPLOY_LOG}" 2>&1
  rc=$?
  set -e
  if [ "${rc}" -ne 0 ]; then
    # Printing the log here is deliberate: only on failure, the values are inert literals, and a
    # refusal's text is the diagnostic most needed.
    cat "${DEPLOY_LOG}" >&2
    fail "${label}: deploy --all exited ${rc}. A refusal naming a masked (***) cross-stack read means the in-run recovery did not serve the plaintext (issue #2274)."
  fi
  local arm="nested stack ${CHILD} (logicalId="
  if [ "${verb}" = "Unchanged" ]; then
    # The nested row is NO_CHANGE here: no provider arm may run, and the log must still name the
    # consumer, or the scan is vacuous.
    if grep -qF "${arm}" "${DEPLOY_LOG}"; then
      fail "${label}: the nested stack ${CHILD} was redeployed in a phase where nothing in it changed"
    fi
    if ! grep -qF "${CONSUMER}" "${DEPLOY_LOG}"; then
      fail "${label}: the captured deploy log never names ${CONSUMER} — the capture is empty, so the log scan would be vacuous"
    fi
  elif ! grep -qF "${verb} ${arm}" "${DEPLOY_LOG}"; then
    if grep -qF "${arm}" "${DEPLOY_LOG}"; then
      fail "${label}: the deploy log names ${CHILD} but not through '${verb} nested stack' — the parent took a different arm than this phase expects, or the wording drifted"
    fi
    fail "${label}: the captured deploy log shows no provider arm for ${CHILD} — the capture is empty or the wording drifted, so the log scan would be vacuous"
  fi
  assert_no_tokens "${label}: the verbose deploy log" "$(cat "${DEPLOY_LOG}")"
  cat "${DEPLOY_LOG}"
}

assert_nested_arm() { # assert_nested_arm <label> <token> <plain>
  local label="$1" token="$2" plain="$3" parent child
  parent="$(read_state "${PARENT_KEY}")" || fail "${label}: could not read ${PARENT_KEY}"
  child="$(read_state "${CHILD_KEY}")" || fail "${label}: could not read ${CHILD_KEY}"

  echo "  -- ${label}: nested arm, on AWS (the recovery)"
  assert_eq "parent NoEchoParam on AWS" "$(ssm_value "${PARENT_NOECHO_PARAM}")" "${token}"
  assert_eq "parent PlainParam on AWS" "$(ssm_value "${PARENT_PLAIN_PARAM}")" "${plain}"
  assert_eq "parent StaticParam on AWS" "$(ssm_value "${PARENT_STATIC_PARAM}")" "${CHILD_STATIC}"

  echo "  -- ${label}: nested arm, in cdkd state (non-disclosure)"
  assert_eq "child state.outputs.NoEchoToken" \
    "$(printf '%s' "${child}" | jq -r '.outputs.NoEchoToken // "<absent>"')" "${SECRET_MASK}"
  assert_eq "child ChildNoEchoCr attributes.Value" \
    "$(printf '%s' "${child}" | jq -r '.resources.ChildNoEchoCr.attributes.Value // "<absent>"')" "${SECRET_MASK}"
  assert_eq "parent Child row attributes[Outputs.NoEchoToken]" \
    "$(printf '%s' "${parent}" | jq -r '.resources.Child.attributes["Outputs.NoEchoToken"] // "<absent>"')" "${SECRET_MASK}"
  assert_eq "parent NoEchoParam properties.Value" \
    "$(param_state_value "${parent}" "${PARENT_NOECHO_PARAM}")" "${SECRET_MASK}"
  case "$(printf '%s' "${child}" | jq -r '.resources.ChildNoEchoCr.properties.ServiceToken // "<absent>"')" in
    arn:aws*:lambda:*:function:*) pass "child ChildNoEchoCr ServiceToken is still a Lambda ARN" ;;
    *) fail "child ChildNoEchoCr ServiceToken is no longer a Lambda ARN" ;;
  esac

  echo "  -- ${label}: nested arm, NEGATIVE control (per-attribute, not whole-bag)"
  assert_eq "child state.outputs.PlainValue" \
    "$(printf '%s' "${child}" | jq -r '.outputs.PlainValue // "<absent>"')" "${plain}"
  assert_eq "child ChildPlainCr attributes.Value" \
    "$(printf '%s' "${child}" | jq -r '.resources.ChildPlainCr.attributes.Value // "<absent>"')" "${plain}"
  assert_eq "parent Child row attributes[Outputs.PlainValue]" \
    "$(printf '%s' "${parent}" | jq -r '.resources.Child.attributes["Outputs.PlainValue"] // "<absent>"')" "${plain}"
  assert_eq "parent PlainParam properties.Value" \
    "$(param_state_value "${parent}" "${PARENT_PLAIN_PARAM}")" "${plain}"
  assert_eq "parent StaticParam properties.Value" \
    "$(param_state_value "${parent}" "${PARENT_STATIC_PARAM}")" "${CHILD_STATIC}"

  assert_no_tokens "${label}: the parent state blob" "${parent}"
  assert_no_tokens "${label}: the child state blob" "${child}"
}

assert_import_arm() { # assert_import_arm <label> <token>
  local label="$1" token="$2" producer consumer index
  producer="$(read_state "${PRODUCER_KEY}")" || fail "${label}: could not read ${PRODUCER_KEY}"
  consumer="$(read_state "${CONSUMER_KEY}")" || fail "${label}: could not read ${CONSUMER_KEY}"
  index="$(read_state "${INDEX_KEY}")" || fail "${label}: could not read ${INDEX_KEY}"

  echo "  -- ${label}: Fn::ImportValue arm, on AWS (the recovery)"
  assert_eq "consumer NoEchoParam on AWS" "$(ssm_value "${CONSUMER_NOECHO_PARAM}")" "${token}"
  assert_eq "producer ProducerNoEchoParam on AWS" "$(ssm_value "${PRODUCER_NOECHO_PARAM}")" "${token}"
  assert_eq "consumer PlainParam on AWS" "$(ssm_value "${CONSUMER_PLAIN_PARAM}")" "${PRODUCER_PLAIN}"

  echo "  -- ${label}: Fn::ImportValue arm, in cdkd state (non-disclosure)"
  assert_eq "producer state.outputs.NoEchoTokenExport" \
    "$(printf '%s' "${producer}" | jq -r '.outputs.NoEchoTokenExport // "<absent>"')" "${SECRET_MASK}"
  assert_eq "producer state.outputs[${NOECHO_EXPORT_NAME}] (export alias)" \
    "$(printf '%s' "${producer}" | jq -r --arg e "${NOECHO_EXPORT_NAME}" '.outputs[$e] // "<absent>"')" "${SECRET_MASK}"
  assert_eq "producer ProducerNoEchoCr attributes.Value" \
    "$(printf '%s' "${producer}" | jq -r '.resources.ProducerNoEchoCr.attributes.Value // "<absent>"')" "${SECRET_MASK}"
  assert_eq "consumer NoEchoParam properties.Value" \
    "$(param_state_value "${consumer}" "${CONSUMER_NOECHO_PARAM}")" "${SECRET_MASK}"
  assert_eq "producer ProducerNoEchoParam properties.Value" \
    "$(param_state_value "${producer}" "${PRODUCER_NOECHO_PARAM}")" "${SECRET_MASK}"

  echo "  -- ${label}: Fn::ImportValue arm, NEGATIVE control"
  assert_eq "producer state.outputs.PlainValueExport" \
    "$(printf '%s' "${producer}" | jq -r '.outputs.PlainValueExport // "<absent>"')" "${PRODUCER_PLAIN}"
  assert_eq "consumer PlainParam properties.Value" \
    "$(param_state_value "${consumer}" "${CONSUMER_PLAIN_PARAM}")" "${PRODUCER_PLAIN}"

  assert_no_tokens "${label}: the producer state blob" "${producer}"
  assert_no_tokens "${label}: the consumer state blob" "${consumer}"
  if [[ "${index}" != *"${PRODUCER_PLAIN}"* ]]; then
    fail "${label}: the exports index does not carry the ordinary export's value — the scan below would be about an object this run never wrote"
  fi
  assert_no_tokens "${label}: the current exports index" "${index}"
}

assert_param_arm() { # assert_param_arm <label> <token> <IdCr physical id>
  local label="$1" token="$2" id="$3" parent child
  parent="$(read_state "${PARAM_PARENT_KEY}")" || fail "${label}: could not read ${PARAM_PARENT_KEY}"
  child="$(read_state "${PARAM_CHILD_KEY}")" || fail "${label}: could not read ${PARAM_CHILD_KEY}"

  echo "  -- ${label}: parameter arm, on AWS"
  assert_eq "param-child ParentTokenParam on AWS" "$(ssm_value "${PARAM_CHILD_TOKEN_PARAM}")" "${token}"
  assert_eq "param-child ParentCodeParam on AWS (a 3-character answer)" \
    "$(ssm_value "${PARAM_CHILD_CODE_PARAM}")" "${CHILD_CODE_JOINED}"
  assert_eq "param-parent IdRefParam on AWS" "$(ssm_value "${ID_REF_PARAM}")" "${id}"

  echo "  -- ${label}: parameter arm, in cdkd state (non-disclosure)"
  assert_eq "param-parent ParentNoEchoCr attributes.Value" \
    "$(printf '%s' "${parent}" | jq -r '.resources.ParentNoEchoCr.attributes.Value // "<absent>"')" "${SECRET_MASK}"
  assert_eq "param-parent ParamChild row properties.Parameters.ParentToken" \
    "$(printf '%s' "${parent}" | jq -r '.resources.ParamChild.properties.Parameters.ParentToken // "<absent>"')" "${SECRET_MASK}"
  assert_eq "param-child ParentTokenParam properties.Value" \
    "$(param_state_value "${child}" "${PARAM_CHILD_TOKEN_PARAM}")" "${SECRET_MASK}"
  assert_eq "param-child ParentCodeParam properties.Value" \
    "$(param_state_value "${child}" "${PARAM_CHILD_CODE_PARAM}")" "${SECRET_MASK}"
  assert_eq "param-parent IdCr physicalId" \
    "$(printf '%s' "${parent}" | jq -r '.resources.IdCr.physicalId // "<absent>"')" "${id}"
  assert_eq "param-parent IdRefParam properties.Value" \
    "$(param_state_value "${parent}" "${ID_REF_PARAM}")" "${id}"

  assert_no_tokens "${label}: the param-parent state blob" "${parent}"
  assert_no_tokens "${label}: the param-child state blob" "${child}"
}

LAYER_ARN=""
assert_layer() { # assert_layer <label> <state key> <logical id> <token>
  local label="$1" state desc
  state="$(read_state "$2")" || fail "${label}: could not read $2"
  LAYER_ARN="$(printf '%s' "${state}" | jq -r --arg id "$3" '.resources[$id].physicalId // "<absent>"')"
  case "${LAYER_ARN}" in
    arn:aws*:lambda:*:layer:*:[0-9]*) pass "${label}: $3 physicalId is a layer version ARN" ;;
    *) fail "${label}: $3 physicalId is not a layer version ARN (${LAYER_ARN})" ;;
  esac
  assert_eq "${label}: $3 properties.Description" \
    "$(printf '%s' "${state}" | jq -r --arg id "$3" '.resources[$id].properties.Description // "<absent>"')" \
    "${SECRET_MASK}"
  if ! desc="$(aws lambda get-layer-version-by-arn --region "${REGION}" --arn "${LAYER_ARN}" --query 'Description' --output text)"; then
    fail "${label}: could not read layer ${LAYER_ARN}"
  fi
  assert_eq "${label}: $3 Description on AWS" "${desc}" "$4"
}

assert_layer_verdict() { # assert_layer_verdict <label> <logical id> <held|differs>
  local line
  if [ "$3" = "held" ]; then
    line="$2.Description carries a NoEcho value AWS already holds: not replaced."
  else
    line="$2.Description carries a NoEcho value that AWS could not confirm unchanged (differs): replacement kept."
  fi
  if ! grep -qF "${line}" "${DEPLOY_LOG}"; then
    fail "$1: no '${line}' line — the readback did not decide $2's replacement, or the wording drifted"
  fi
  pass "$1: $2 — ${line}"
}

assert_no_tokens_in_response_objects() { # <label>
  local rows key vid lm body scanned=0 t
  rows="$(list_versions "custom-resource-responses/" 'Versions[].[Key,VersionId,LastModified]')" \
    || fail "$1: could not list custom-resource response object versions"
  while IFS=$'\t' read -r key vid lm || [ -n "${key}" ]; do
    [ -n "${key}" ] || continue
    [ -n "${vid}" ] || continue
    [ "${vid}" != "None" ] || continue
    # ISO-8601 in one zone compares lexicographically, so RUN_START must keep the same format as
    # LastModified.
    [[ "${lm}" > "${RUN_START}" ]] || continue
    if ! body="$(aws s3api get-object --bucket "${STATE_BUCKET}" --key "${key}" \
        --version-id "${vid}" /dev/stdout < /dev/null 2>&1)"; then
      if grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${body}"; then
        continue
      fi
      fail "$1: could not read s3://${STATE_BUCKET}/${key} version ${vid} (${body})"
    fi
    for t in ${TOKENS}; do
      if [[ "${body}" == *"${t}"* ]]; then
        fail "$1: custom-resource response object ${key} version ${vid} carries a NoEcho token (value withheld)"
      fi
    done
    scanned=$((scanned + 1))
  done <<< "${rows}"
  pass "$1: ${scanned} custom-resource response object version(s) from this run scanned, none carries a NoEcho value"
}

assert_no_tokens_in_all_versions() { # <label>
  assert_no_tokens_in_versions "${PARENT_PREFIX}" "$1: parent state prefix"
  assert_no_tokens_in_versions "${CHILD_PREFIX}" "$1: child state prefix"
  assert_no_tokens_in_versions "${PRODUCER_PREFIX}" "$1: producer state prefix"
  assert_no_tokens_in_versions "${CONSUMER_PREFIX}" "$1: consumer state prefix"
  assert_no_tokens_in_versions "${PARAM_PARENT_PREFIX}" "$1: param-parent state prefix"
  assert_no_tokens_in_versions "${PARAM_CHILD_PREFIX}" "$1: param-child state prefix"
  assert_no_tokens_in_versions "${PARAMVALUE_PREFIX}" "$1: NoEcho-parameter stack state prefix"
  assert_no_tokens_in_versions "${PARAMVALUE_CHILD_PREFIX}" "$1: NoEcho-parameter child state prefix"
  assert_no_tokens_in_versions "${INDEX_KEY}" "$1: exports index key"
  assert_no_tokens_in_response_objects "$1"
}

assert_paramvalue_arm() { # assert_paramvalue_arm <label>
  local label="$1" stack child consumer index
  stack="$(read_state "${PARAMVALUE_KEY}")" || fail "${label}: could not read ${PARAMVALUE_KEY}"
  child="$(read_state "${PARAMVALUE_CHILD_KEY}")" || fail "${label}: could not read ${PARAMVALUE_CHILD_KEY}"
  consumer="$(read_state "${CONSUMER_KEY}")" || fail "${label}: could not read ${CONSUMER_KEY}"
  index="$(read_state "${INDEX_KEY}")" || fail "${label}: could not read ${INDEX_KEY}"

  echo "  -- ${label}: NoEcho-parameter arm, on AWS"
  assert_eq "paramvalue SameStackValue on AWS" "$(ssm_value "${PARAMVALUE_SAME_PARAM}")" "${PARAMVALUE_TOKEN}"
  assert_eq "paramvalue child ChildValue on AWS" "$(ssm_value "${PARAMVALUE_CHILD_PARAM}")" "${PARAMVALUE_TOKEN}"
  assert_eq "consumer ImportedParamValue on AWS (the in-run recovery)" \
    "$(ssm_value "${CONSUMER_PARAMVALUE_PARAM}")" "${PARAMVALUE_TOKEN}"
  assert_eq "consumer ImportedShortJoin on AWS (a 3-character recovery)" \
    "$(ssm_value "${CONSUMER_SHORT_JOIN_PARAM}")" "${SHORT_JOINED}"

  echo "  -- ${label}: NoEcho-parameter arm, in cdkd state (non-disclosure)"
  local expected_version
  expected_version="$(printf '%s' "${stack}" | expected_state_schema_version -)"
  assert_eq "paramvalue state.version (derived from the record shape: 18 versionsSent / 17 noEchoValueMacs / 16)" \
    "$(printf '%s' "${stack}" | jq -r '.version')" "${expected_version}"
  assert_eq "paramvalue SameStackValue properties.Value" \
    "$(param_state_value "${stack}" "${PARAMVALUE_SAME_PARAM}")" "${SECRET_MASK}"
  assert_eq "paramvalue SameStackValue noEchoLeaves" \
    "$(printf '%s' "${stack}" | jq -c --arg n "${PARAMVALUE_SAME_PARAM}" '[.resources[] | select(.properties.Name == $n) | .noEchoLeaves][0]')" \
    '[["Value"]]'
  assert_eq "paramvalue ParamValueChild row properties.Parameters.ParentValue" \
    "$(printf '%s' "${stack}" | jq -r '.resources.ParamValueChild.properties.Parameters.ParentValue // "<absent>"')" "${SECRET_MASK}"
  assert_eq "paramvalue state.outputs.NoEchoParamExport" \
    "$(printf '%s' "${stack}" | jq -r '.outputs.NoEchoParamExport // "<absent>"')" "${SECRET_MASK}"
  assert_eq "paramvalue state.outputs[${NOECHO_PARAM_EXPORT_NAME}] (export alias)" \
    "$(printf '%s' "${stack}" | jq -r --arg e "${NOECHO_PARAM_EXPORT_NAME}" '.outputs[$e] // "<absent>"')" "${SECRET_MASK}"
  assert_eq "paramvalue child ChildValue properties.Value (inherited)" \
    "$(param_state_value "${child}" "${PARAMVALUE_CHILD_PARAM}")" "${SECRET_MASK}"
  assert_eq "paramvalue child ChildValue noEchoLeaves (positioned in the child)" \
    "$(printf '%s' "${child}" | jq -c --arg n "${PARAMVALUE_CHILD_PARAM}" '[.resources[] | select(.properties.Name == $n) | .noEchoLeaves][0]')" \
    '[["Value"]]'
  assert_eq "paramvalue child state.outputs.ChildEcho" \
    "$(printf '%s' "${child}" | jq -r '.outputs.ChildEcho // "<absent>"')" "${SECRET_MASK}"
  assert_eq "consumer ImportedParamValue properties.Value" \
    "$(param_state_value "${consumer}" "${CONSUMER_PARAMVALUE_PARAM}")" "${SECRET_MASK}"
  assert_eq "paramvalue state.outputs.ShortNoEchoExport (a 3-character NoEcho value)" \
    "$(printf '%s' "${stack}" | jq -r '.outputs.ShortNoEchoExport // "<absent>"')" "${SECRET_MASK}"
  # go-to-k/cdkd#9447: a value no needle can find is masked at the position of its read.
  assert_eq "consumer ImportedShortJoin properties.Value (a 3-character recovery, by position)" \
    "$(param_state_value "${consumer}" "${CONSUMER_SHORT_JOIN_PARAM}")" "${SECRET_MASK}"
  assert_eq "consumer ImportedShortJoin noEchoLeaves" \
    "$(printf '%s' "${consumer}" | jq -c --arg n "${CONSUMER_SHORT_JOIN_PARAM}" '[.resources[] | select(.properties.Name == $n) | .noEchoLeaves][0]')" \
    '[["Value"]]'

  assert_no_tokens "${label}: the NoEcho-parameter stack state blob" "${stack}"
  assert_no_tokens "${label}: the NoEcho-parameter child state blob" "${child}"
  assert_no_tokens "${label}: the consumer state blob" "${consumer}"
  assert_no_tokens "${label}: the current exports index" "${index}"
}

echo "==> Phase 1: deploy --all"
run_deploy "Phase 1" Deploying -u CDKD_TEST_UPDATE
assert_nested_arm "Phase 1" "${CHILD_TOKEN_V1}" "${CHILD_PLAIN}"
assert_import_arm "Phase 1" "${PRODUCER_TOKEN}"
assert_param_arm "Phase 1" "${PARAM_TOKEN}" "${ID_V1}"
assert_paramvalue_arm "Phase 1"
# The token scan above found no joined plaintext; this proves the line it would be on was printed.
if ! grep -qF 'Resolved Fn::Join: u:***@h' "${DEPLOY_LOG}"; then
  fail "Phase 1: no 'Resolved Fn::Join: u:***@h' line — the consumer's ImportedShortJoin was not resolved under --verbose, or its log twin lost the position mask (go-to-k/cdkd#9447)"
fi
pass "Phase 1: the 3-character recovery prints masked in its Fn::Join line"
if ! grep -qF 'Resolved Ref to parameter: ParentCode resolved to ***' "${DEPLOY_LOG}"; then
  fail "Phase 1: no 'Resolved Ref to parameter: ParentCode resolved to ***' line — the child did not print the read of the short answer, or the wording drifted"
fi
# Never `grep -q` here: it stops the first grep, and pipefail then reads a match as none.
if grep -E 'Resolved |Parameter ' "${DEPLOY_LOG}" | grep -F "${SHORT_TOKEN}" >/dev/null; then
  fail "Phase 1: a resolver line holds the 3-character NoEcho answer"
fi
pass "Phase 1: the child's reads of the 3-character answer print masked"
assert_layer "Phase 1" "${PRODUCER_KEY}" "${PRODUCER_LAYER_ID}" "${PRODUCER_TOKEN}"
PRODUCER_LAYER_ARN_1="${LAYER_ARN}"
assert_layer "Phase 1" "${PARAM_CHILD_KEY}" "${PARAM_CHILD_LAYER_ID}" "${PARAM_TOKEN}"
PARAM_CHILD_LAYER_ARN_1="${LAYER_ARN}"
assert_no_tokens_in_all_versions "Phase 1"

echo "==> Phase 2: cdkd diff --all --recursive --fail exits 0"
set +e
DIFF_OUT="$(env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" diff --all --recursive --fail \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1)"
DIFF_RC=$?
set -e
assert_no_tokens "the diff output" "${DIFF_OUT}"
if [ "${DIFF_RC}" -ne 0 ]; then
  printf '%s\n' "${DIFF_OUT}" >&2
  fail "'cdkd diff --all --recursive --fail' exited ${DIFF_RC} on an unchanged tree (expected 0)"
fi
for s in "${PARENT}" "${PRODUCER}" "${CONSUMER}" "${PARAM_PARENT}" "${PARAMVALUE}"; do
  if [[ "${DIFF_OUT}" != *"diff for stack: ${s}"* ]]; then
    fail "the diff output never announces stack ${s} — the capture is incomplete or the wording drifted, so the token scan above would be vacuous"
  fi
done
pass "cdkd diff --all --recursive --fail exited 0 over all five stacks"

echo "==> Phase 3: deploy --all with CDKD_TEST_UPDATE=seed (child CR Seeds change)"
run_deploy "Phase 3" Updating CDKD_TEST_UPDATE=seed
PROMOTED_RE='DiffCalculator\] UPDATE \(in-place attr propagated\): '
assert_promoted() { # assert_promoted <phase label> <logical-id prefix>...
  local label="$1" p
  shift
  for p in "$@"; do
    if ! grep -qE "${PROMOTED_RE}${p}[0-9A-F]* " "${DEPLOY_LOG}"; then
      fail "${label}: no 'UPDATE (in-place attr propagated): ${p}...' line — a reader of a value that moves in this deploy (a nested stack output, a custom resource's attribute or physical id, a fresh NoEcho parameter) diffed NO_CHANGE, or the wording drifted"
    fi
    pass "${label}: ${p} promoted as a reader of a value that moves in this deploy"
  done
}
skip_re() { # skip_re <logical-id prefix>
  printf 'Skipping %s[0-9A-F]*: no actual changes after intrinsic function resolution' "$1"
}
assert_promoted "Phase 3" NoEchoParam PlainParam StaticParam
if ! grep -qE "$(skip_re StaticParam)" "${DEPLOY_LOG}"; then
  fail "Phase 3: no 'Skipping StaticParam...: no actual changes after intrinsic function resolution' line — the reader of an output that did not move was re-sent, or the wording drifted"
fi
pass "Phase 3: StaticParam skipped after re-resolution (its output did not move)"
if grep -qE "$(skip_re NoEchoParam)" "${DEPLOY_LOG}"; then
  fail "Phase 3: NoEchoParam was skipped as unchanged although the child re-minted its NoEcho token (go-to-k/cdkd#3662: *** compared equal to ***)"
fi
pass "Phase 3: NoEchoParam was not skipped as *** == ***"
assert_nested_arm "Phase 3" "${CHILD_TOKEN_V2}" "${CHILD_PLAIN_V2}"
assert_import_arm "Phase 3" "${PRODUCER_TOKEN}"
assert_no_tokens_in_all_versions "Phase 3"

echo "==> Phase 4: deploy --all with CDKD_TEST_UPDATE=seed,producer-seed (producer NoEcho CR Seed changes)"
run_deploy "Phase 4" Unchanged CDKD_TEST_UPDATE=seed,producer-seed
DIFF_LINE_RE='DiffCalculator\] UPDATE: NoEchoParam[0-9A-F]* \(([0-9]+) property changes'
if ! grep -qE "${DIFF_LINE_RE}" "${DEPLOY_LOG}"; then
  fail "Phase 4: the deploy log has no 'UPDATE: NoEchoParam... (N property changes' line — the consumer did not diff as an UPDATE, or the wording drifted and this check is blind"
fi
CONSUMER_CHANGES="$(grep -oE "${DIFF_LINE_RE}" "${DEPLOY_LOG}" | head -1 | sed -E 's/.*\(([0-9]+) property changes/\1/')"
assert_eq "Phase 4: consumer NoEchoParam diff property-change count (Value)" \
  "${CONSUMER_CHANGES}" "1"
if ! grep -qE "${PROMOTED_RE}ProducerNoEchoParam[0-9A-F]* " "${DEPLOY_LOG}"; then
  fail "Phase 4: no 'UPDATE (in-place attr propagated): ProducerNoEchoParam...' line — a reader of an updated custom resource's attribute diffed NO_CHANGE (go-to-k/cdkd#3662), or the wording drifted"
fi
pass "Phase 4: ProducerNoEchoParam promoted as a reader of the updated custom resource"
assert_nested_arm "Phase 4" "${CHILD_TOKEN_V2}" "${CHILD_PLAIN_V2}"
assert_import_arm "Phase 4" "${PRODUCER_TOKEN_V2}"
assert_layer_verdict "Phase 4" "${PRODUCER_LAYER_ID}" differs
assert_layer "Phase 4" "${PRODUCER_KEY}" "${PRODUCER_LAYER_ID}" "${PRODUCER_TOKEN_V2}"
PRODUCER_LAYER_ARN_4="${LAYER_ARN}"
if [ "${PRODUCER_LAYER_ARN_4}" = "${PRODUCER_LAYER_ARN_1}" ]; then
  fail "Phase 4: ${PRODUCER_LAYER_ID} kept version ARN ${PRODUCER_LAYER_ARN_1} although its token moved"
fi
pass "Phase 4: ${PRODUCER_LAYER_ID} replaced (a new layer version)"
assert_no_tokens_in_all_versions "Phase 4"

echo "==> Phase 5: deploy --all with CDKD_TEST_UPDATE=seed,producer-seed,plain-seed (child plain CR Seed changes alone)"
run_deploy "Phase 5" Updating CDKD_TEST_UPDATE=seed,producer-seed,plain-seed
assert_promoted "Phase 5" NoEchoParam PlainParam StaticParam
for p in NoEchoParam StaticParam; do
  if ! grep -qE "$(skip_re "${p}")" "${DEPLOY_LOG}"; then
    fail "Phase 5: no 'Skipping ${p}...: no actual changes after intrinsic function resolution' line — the promoted reader was re-sent or refused, or the wording drifted"
  fi
  pass "Phase 5: ${p} skipped after re-resolution (its output did not move)"
done
assert_nested_arm "Phase 5" "${CHILD_TOKEN_V2}" "${CHILD_PLAIN_V3}"
assert_import_arm "Phase 5" "${PRODUCER_TOKEN_V2}"
assert_param_arm "Phase 5" "${PARAM_TOKEN}" "${ID_V1}"
assert_no_tokens_in_all_versions "Phase 5"

echo "==> Phase 6: deploy --all with CDKD_TEST_UPDATE=seed,producer-seed,plain-seed,parent-seed (the param stack's CRs re-run)"
run_deploy "Phase 6" Unchanged CDKD_TEST_UPDATE=seed,producer-seed,plain-seed,parent-seed
if ! grep -qF "Updating nested stack ${PARAM_CHILD}" "${DEPLOY_LOG}"; then
  fail "Phase 6: no 'Updating nested stack ${PARAM_CHILD}' line — the ParamChild row was not updated with the fresh parameter, or the wording drifted"
fi
pass "Phase 6: ${PARAM_CHILD} updated through NestedStackProvider.update"
assert_promoted "Phase 6" ParamChild IdRefParam ParentTokenParam
assert_param_arm "Phase 6" "${PARAM_TOKEN_V2}" "${ID_V2}"
assert_nested_arm "Phase 6" "${CHILD_TOKEN_V2}" "${CHILD_PLAIN_V3}"
assert_import_arm "Phase 6" "${PRODUCER_TOKEN_V2}"
assert_layer_verdict "Phase 6" "${PARAM_CHILD_LAYER_ID}" differs
assert_layer "Phase 6" "${PARAM_CHILD_KEY}" "${PARAM_CHILD_LAYER_ID}" "${PARAM_TOKEN_V2}"
PARAM_CHILD_LAYER_ARN_6="${LAYER_ARN}"
if [ "${PARAM_CHILD_LAYER_ARN_6}" = "${PARAM_CHILD_LAYER_ARN_1}" ]; then
  fail "Phase 6: ${PARAM_CHILD_LAYER_ID} kept version ARN ${PARAM_CHILD_LAYER_ARN_1} although its token moved"
fi
pass "Phase 6: ${PARAM_CHILD_LAYER_ID} replaced (a new layer version)"
assert_no_tokens_in_all_versions "Phase 6"

echo "==> Phase 7: deploy --all with CDKD_TEST_UPDATE=seed,producer-seed,plain-seed,parent-seed,nonce (the NoEcho CRs re-run with the same token)"
run_deploy "Phase 7" Unchanged CDKD_TEST_UPDATE=seed,producer-seed,plain-seed,parent-seed,nonce
if ! grep -qF "Updating nested stack ${PARAM_CHILD}" "${DEPLOY_LOG}"; then
  fail "Phase 7: no 'Updating nested stack ${PARAM_CHILD}' line — the re-run CR's fresh value did not reach the child, so its layer was never asked about"
fi
pass "Phase 7: ${PARAM_CHILD} updated with the re-run CR's value"
for id in "${PRODUCER_LAYER_ID}" "${PARAM_CHILD_LAYER_ID}"; do
  assert_layer_verdict "Phase 7" "${id}" held
  skip_line="Skipping ${id}: AWS already holds every NoEcho value it carries, and nothing else changed"
  if ! grep -qF "${skip_line}" "${DEPLOY_LOG}"; then
    fail "Phase 7: no '${skip_line}' line — the layer was sent to its provider although nothing moved, or the wording drifted"
  fi
  pass "Phase 7: ${id} skipped"
  if grep -qF "${id}.Description carries a NoEcho value that AWS could not confirm" "${DEPLOY_LOG}"; then
    fail "Phase 7: ${id} was judged unconfirmed although its token did not move"
  fi
done
assert_layer "Phase 7" "${PRODUCER_KEY}" "${PRODUCER_LAYER_ID}" "${PRODUCER_TOKEN_V2}"
assert_eq "Phase 7: ${PRODUCER_LAYER_ID} version ARN (not replaced)" "${LAYER_ARN}" "${PRODUCER_LAYER_ARN_4}"
assert_layer "Phase 7" "${PARAM_CHILD_KEY}" "${PARAM_CHILD_LAYER_ID}" "${PARAM_TOKEN_V2}"
assert_eq "Phase 7: ${PARAM_CHILD_LAYER_ID} version ARN (not replaced)" "${LAYER_ARN}" "${PARAM_CHILD_LAYER_ARN_6}"
assert_param_arm "Phase 7" "${PARAM_TOKEN_V2}" "${ID_V2}"
assert_import_arm "Phase 7" "${PRODUCER_TOKEN_V2}"
assert_nested_arm "Phase 7" "${CHILD_TOKEN_V2}" "${CHILD_PLAIN_V3}"
assert_no_tokens_in_all_versions "Phase 7"

assert_paramvalue_arm "Phase 7"

echo "==> Phase 7b: consumer-only deploy of a NoEcho-parameter export is refused"
set +e
REFUSE_OUT="$(env CDKD_TEST_UPDATE=seed,producer-seed,plain-seed,parent-seed,nonce,consumer-edit \
  node "${LOCAL_DIST}" deploy "${CONSUMER}" --exclusively \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)"
REFUSE_RC=$?
set -e
assert_no_tokens "Phase 7b: the refused deploy's output" "${REFUSE_OUT}"
if [ "${REFUSE_RC}" -eq 0 ]; then
  printf '%s\n' "${REFUSE_OUT}" >&2
  fail "Phase 7b: a consumer-only deploy of a NoEcho-parameter export exited 0 (expected a refusal)"
fi
if [[ "${REFUSE_OUT}" != *"${CONSUMER}"* ]]; then
  printf '%s\n' "${REFUSE_OUT}" >&2
  fail "Phase 7b: the output never names ${CONSUMER} — the capture is empty or the run never reached it"
fi
for needle in "Cannot create or update a resource that reads a value another stack's state holds only as ***" \
  "deploy both stacks together"; do
  if [[ "${REFUSE_OUT}" != *"${needle}"* ]]; then
    printf '%s\n' "${REFUSE_OUT}" >&2
    fail "Phase 7b: the refusal does not say '${needle}' — the deploy failed for another reason, or the wording drifted"
  fi
done
REFUSE_LINE="$(printf '%s\n' "${REFUSE_OUT}" | grep -F " reads Fn::ImportValue '${NOECHO_PARAM_EXPORT_NAME}'" | grep -F -- "- ImportedParamValue" || true)"
if [ -z "${REFUSE_LINE}" ]; then
  printf '%s\n' "${REFUSE_OUT}" >&2
  fail "Phase 7b: no refusal line names Fn::ImportValue '${NOECHO_PARAM_EXPORT_NAME}' for ImportedParamValue — another resource was refused, or the wording drifted"
fi
pass "Phase 7b: the consumer-only deploy was refused as a cross-stack redacted read (exit ${REFUSE_RC})"
assert_eq "Phase 7b: consumer ImportedParamValue on AWS after the refusal" \
  "$(ssm_value "${CONSUMER_PARAMVALUE_PARAM}")" "${PARAMVALUE_TOKEN}"
CONSUMER_AFTER_REFUSAL="$(read_state "${CONSUMER_KEY}")" || fail "Phase 7b: could not read ${CONSUMER_KEY}"
assert_eq "Phase 7b: consumer ImportedParamValue properties.Value after the refusal" \
  "$(param_state_value "${CONSUMER_AFTER_REFUSAL}" "${CONSUMER_PARAMVALUE_PARAM}")" "${SECRET_MASK}"
assert_no_tokens "Phase 7b: the consumer state blob" "${CONSUMER_AFTER_REFUSAL}"
assert_no_tokens_in_all_versions "Phase 7b"

echo "==> Phase 8: destroy --all"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" destroy --all \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

for k in "${PARENT_KEY}" "${CHILD_KEY}" "${PRODUCER_KEY}" "${CONSUMER_KEY}" \
         "${PARAM_PARENT_KEY}" "${PARAM_CHILD_KEY}" "${PARAMVALUE_KEY}" "${PARAMVALUE_CHILD_KEY}"; do
  assert_gone "state file s3://${STATE_BUCKET}/${k} still exists after destroy" \
    aws s3api head-object --bucket "${STATE_BUCKET}" --key "${k}"
done
pass "all eight state files are gone"
for p in "${PARENT_NOECHO_PARAM}" "${PARENT_PLAIN_PARAM}" "${PARENT_STATIC_PARAM}" \
         "${CONSUMER_NOECHO_PARAM}" "${CONSUMER_PLAIN_PARAM}" "${PRODUCER_NOECHO_PARAM}" \
         "${PARAM_CHILD_TOKEN_PARAM}" "${PARAM_CHILD_CODE_PARAM}" "${ID_REF_PARAM}" "${PARAMVALUE_CHILD_PARAM}" \
         "${PARAMVALUE_SAME_PARAM}" "${CONSUMER_PARAMVALUE_PARAM}"; do
  assert_gone "SSM parameter ${p} still exists after destroy (orphan)" \
    aws ssm get-parameter --region "${REGION}" --name "${p}"
done
pass "all twelve SSM parameters are gone"
for f in "${CHILD_FUNCTION}" "${PRODUCER_FUNCTION}" "${PARAM_FUNCTION}"; do
  assert_gone "Lambda ${f} still exists after destroy (orphan)" \
    aws lambda get-function --region "${REGION}" --function-name "${f}"
done
pass "all three handler Lambdas are gone"
for l in "${PRODUCER_LAYER_NAME}" "${PARAM_CHILD_LAYER_NAME}"; do
  left="$(aws lambda list-layer-versions --region "${REGION}" --layer-name "${l}" \
    --query 'length(LayerVersions)' --output text)" \
    || fail "could not list the versions of layer ${l}"
  assert_eq "layer ${l} versions left after destroy" "${left}" "0"
done

for f in "${CHILD_FUNCTION}" "${PRODUCER_FUNCTION}" "${PARAM_FUNCTION}"; do
  aws logs delete-log-group --region "${REGION}" --log-group-name "/aws/lambda/${f}" >/dev/null 2>&1 || true
done

trap - EXIT INT TERM
rm -f "${DEPLOY_LOG}"

s3_purge_prefix_versions "${STATE_BUCKET}" "${PARENT_PREFIX}" all || true
s3_purge_prefix_versions "${STATE_BUCKET}" "${CHILD_PREFIX}" all || true
s3_purge_prefix_versions "${STATE_BUCKET}" "${PRODUCER_PREFIX}" all || true
s3_purge_prefix_versions "${STATE_BUCKET}" "${CONSUMER_PREFIX}" all || true
s3_purge_prefix_versions "${STATE_BUCKET}" "${PARAM_PARENT_PREFIX}" all || true
s3_purge_prefix_versions "${STATE_BUCKET}" "${PARAM_CHILD_PREFIX}" all || true
s3_purge_prefix_versions "${STATE_BUCKET}" "${PARAMVALUE_PREFIX}" all || true
s3_purge_prefix_versions "${STATE_BUCKET}" "${PARAMVALUE_CHILD_PREFIX}" all || true
s3_purge_key_versions "${STATE_BUCKET}" "${INDEX_KEY}" noncurrent || true
s3_assert_versions_swept "${STATE_BUCKET}" "${PARENT_PREFIX}" "custom-resource-noecho-nested parent state teardown"
s3_assert_versions_swept "${STATE_BUCKET}" "${CHILD_PREFIX}" "custom-resource-noecho-nested child state teardown"
s3_assert_versions_swept "${STATE_BUCKET}" "${PRODUCER_PREFIX}" "custom-resource-noecho-nested producer state teardown"
s3_assert_versions_swept "${STATE_BUCKET}" "${CONSUMER_PREFIX}" "custom-resource-noecho-nested consumer state teardown"
s3_assert_versions_swept "${STATE_BUCKET}" "${PARAM_PARENT_PREFIX}" "custom-resource-noecho-nested param-parent state teardown"
s3_assert_versions_swept "${STATE_BUCKET}" "${PARAM_CHILD_PREFIX}" "custom-resource-noecho-nested param-child state teardown"
s3_assert_versions_swept "${STATE_BUCKET}" "${PARAMVALUE_PREFIX}" "custom-resource-noecho-nested NoEcho-parameter state teardown"
s3_assert_versions_swept "${STATE_BUCKET}" "${PARAMVALUE_CHILD_PREFIX}" "custom-resource-noecho-nested NoEcho-parameter child state teardown"

echo ""
echo "[verify] PASS — a NoEcho custom resource value crossed a nested-stack and an Fn::ImportValue boundary: real on AWS, masked in every persisted copy"
