#!/usr/bin/env bash
# Secret plaintexts must never be echoed to the log; only masked forms and PASS/FAIL lines.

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

# Some AWS deletes are async (e.g. delete-secret), so poll; an undetermined probe error must still
# fail fast.
assert_gone_eventually() { # usage: assert_gone_eventually <timeout_s> "<desc>" aws <service> <verb> [args...]
  local timeout="$1" desc="$2"
  shift 2
  local waited=0
  while :; do
    if gone_probe "$@"; then
      return 0
    fi
    if [ "${waited}" -ge "${timeout}" ]; then
      echo "FAIL: ${desc} (still present after ${timeout}s of polling)" >&2
      exit 1
    fi
    sleep 3
    waited=$(( waited + 3 ))
  done
}

cd "$(dirname "$0")"

export AWS_PAGER=""

# The state bucket is VERSIONED: `s3 rm` leaves old state.json versions readable, so sweep
# versions.
. ../s3-versions.sh

STACK="CdkdNestedStackSecretVerify"
CHILD_STACK="${STACK}~Child"
REGION="${AWS_REGION:-us-east-1}"
PARENT_KEY="cdkd/${STACK}/${REGION}/state.json"
CHILD_KEY="cdkd/${CHILD_STACK}/${REGION}/state.json"
PARENT_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
CHILD_PREFIX="$(s3_stack_prefix "${CHILD_STACK}" "${REGION}")"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)

# Out of band: CloudFormation cannot create SecureString, and a `{{resolve:}}` string adds no DAG
# edge to order a consumer after its secret.
SECRET_NAME="cdkd-nested-secret-${ACCOUNT_ID}"
SECURE_PARAM_NAME="cdkd-nested-secure-${ACCOUNT_ID}"

CHILD_STAGE_PARAM="cdkd-nested-child-stage-${ACCOUNT_ID}"
CHILD_SECURE_PARAM="cdkd-nested-child-secure-${ACCOUNT_ID}"
CHILD_UNRELATED_PARAM="cdkd-nested-child-unrelated-${ACCOUNT_ID}"
CHILD_HANDOFF_PARAM="cdkd-nested-child-handoff-${ACCOUNT_ID}"
CHILD_HANDOFF_SUB_PARAM="cdkd-nested-child-handoffsub-${ACCOUNT_ID}"
CHILD_HANDOFF_MIXED_PARAM="cdkd-nested-child-handoffmixed-${ACCOUNT_ID}"
CHILD_FALLTHROUGH_PARAM="cdkd-nested-child-fallthrough-${ACCOUNT_ID}"
CHILD_FALLTHROUGH_REV_PARAM="cdkd-nested-child-fallthroughrev-${ACCOUNT_ID}"
CHILD_FALLTHROUGH_EMBED_REV_PARAM="cdkd-nested-child-fallthroughembedrev-${ACCOUNT_ID}"
CHILD_FALLTHROUGH_SELECT_REV_PARAM="cdkd-nested-child-fallthroughselectrev-${ACCOUNT_ID}"
CHILD_FALLTHROUGH_MIXED_REV_PARAM="cdkd-nested-child-fallthroughmixedrev-${ACCOUNT_ID}"
CHILD_FALLTHROUGH_COLON_REV_PARAM="cdkd-nested-child-fallthroughcolonrev-${ACCOUNT_ID}"
CHILD_COLON_TOUCH_PARAM="cdkd-nested-child-colontouch-${ACCOUNT_ID}"
CHILD_FALLTHROUGH_IF_REV_PARAM="cdkd-nested-child-fallthroughifrev-${ACCOUNT_ID}"
CHILD_FALLTHROUGH_SUBSEL_REV_PARAM="cdkd-nested-child-fallthroughsubselrev-${ACCOUNT_ID}"
CHILD_FALL_SHRINK_RULE="cdkd-nested-child-fallshrink-${ACCOUNT_ID}"
CHILD_FALLTHROUGH_IF_TWO_WAYS_PARAM="cdkd-nested-child-fallthroughiftwoways-${ACCOUNT_ID}"
CHILD_FALLTHROUGH_IF_ATTR_PARAM="cdkd-nested-child-fallthroughifattr-${ACCOUNT_ID}"
CHILD_FALL_SHRINK_TWO_RULE="cdkd-nested-child-fallshrinktwo-${ACCOUNT_ID}"
CHILD_FALLTHROUGH_PSEUDO_SUB_PARAM="cdkd-nested-child-fallthroughpseudosub-${ACCOUNT_ID}"
CHILD_HANDOFF_SPANS_PARAM="cdkd-nested-child-handoffspans-${ACCOUNT_ID}"
CHILD_HANDOFF_SPANS_IF_PARAM="cdkd-nested-child-handoffspansif-${ACCOUNT_ID}"
CHILD_LIST_RULE="cdkd-nested-child-listpair-${ACCOUNT_ID}"
CHILD_PIN_PARAM="cdkd-nested-child-pin-${ACCOUNT_ID}"
CHILD_PIN_TWIN_PARAM="cdkd-nested-child-pintwin-${ACCOUNT_ID}"
CHILD_PIN_JOIN_PARAM="cdkd-nested-child-pinjoin-${ACCOUNT_ID}"
PARENT_CONSUMER_PARAM="cdkd-nested-parent-consumer-${ACCOUNT_ID}"
PARENT_SUB_PARAM="cdkd-nested-parent-sub-${ACCOUNT_ID}"
PARENT_SUBPAIR_PARAM="cdkd-nested-parent-subpair-${ACCOUNT_ID}"
PARENT_EMBEDPAIR_PARAM="cdkd-nested-parent-embedpair-${ACCOUNT_ID}"
PARENT_MULTIPAIR_PARAM="cdkd-nested-parent-multipair-${ACCOUNT_ID}"
PARENT_PIECE_PARAM="cdkd-nested-parent-piece-${ACCOUNT_ID}"

# Plaintexts are deliberately unusual so the wholesale "no plaintext" greps cannot collide with
# ordinary text.
SECRET_STAGE_VALUE="prodstage2087"
SECURE_PW_VALUE="securepw2086"
STAGE_EXPR="{{resolve:secretsmanager:${SECRET_NAME}:SecretString:stage::}}"
# Each arm needs its own JSON key (distinct plaintext); paired spellings resolve identically and
# neither is a substring of the other.
SHARED_PW_VALUE="sharedpw2270"
SHARED_EXPR_A="{{resolve:secretsmanager:${SECRET_NAME}:SecretString:shared::}}"
SHARED_EXPR_B="{{resolve:secretsmanager:${SECRET_NAME}:SecretString:shared:AWSCURRENT:}}"
HANDOFF_PW_VALUE="handoffpw2291"
HANDOFF_EXPR_A="{{resolve:secretsmanager:${SECRET_NAME}:SecretString:handoff::}}"
HANDOFF_EXPR_B="{{resolve:secretsmanager:${SECRET_NAME}:SecretString:handoff:AWSCURRENT:}}"
MIXED_PW_VALUE="mixedpw2320"
MIXED_EXPR_A="{{resolve:secretsmanager:${SECRET_NAME}:SecretString:mixed::}}"
MIXED_EXPR_B="{{resolve:secretsmanager:${SECRET_NAME}:SecretString:mixed:AWSCURRENT:}}"
SPANS_PW_VALUE="spanspw4446"
SPANS_EXPR_A="{{resolve:secretsmanager:${SECRET_NAME}:SecretString:spans::}}"
SPANS_EXPR_B="{{resolve:secretsmanager:${SECRET_NAME}:SecretString:spans:AWSCURRENT:}}"
FALL_PW_VALUE="fallpw2349"
FALL_USER_VALUE="falluser2349"
FALL_EXPR_A="{{resolve:secretsmanager:${SECRET_NAME}:SecretString:fall::}}"
FALL_EXPR_B="{{resolve:secretsmanager:${SECRET_NAME}:SecretString:fall:AWSCURRENT:}}"
FALL_USER_EXPR="{{resolve:secretsmanager:${SECRET_NAME}:SecretString:falluser::}}"
FALL2_PW_VALUE="fall2pw4644"
FALL2_USER_VALUE="fall2user4644"
FALL2_EXPR_A="{{resolve:secretsmanager:${SECRET_NAME}:SecretString:fall2::}}"
FALL2_EXPR_B="{{resolve:secretsmanager:${SECRET_NAME}:SecretString:fall2:AWSCURRENT:}}"
FALL2_USER_EXPR="{{resolve:secretsmanager:${SECRET_NAME}:SecretString:fall2user::}}"
EMBED_PW_VALUE="embedpw2298"
EMBED_EXPR_A="{{resolve:secretsmanager:${SECRET_NAME}:SecretString:embed::}}"
EMBED_EXPR_B="{{resolve:secretsmanager:${SECRET_NAME}:SecretString:embed:AWSCURRENT:}}"
MULTI_PW_VALUE="multipw4527"
PIECE_HEAD_VALUE="piecehead9160"
PIECE_TAIL_VALUE="piecetail9160"
MULTI_EXPR_A="{{resolve:secretsmanager:${SECRET_NAME}:SecretString:multi::}}"
MULTI_EXPR_B="{{resolve:secretsmanager:${SECRET_NAME}:SecretString:multi:AWSCURRENT:}}"
# No comma in this value: the deploy refuses a secret that the CommaDelimitedList `,`-split would
# shred.
LIST_PW_VALUE="listpw2327"
LIST_EXPR_A="{{resolve:secretsmanager:${SECRET_NAME}:SecretString:list::}}"
LIST_EXPR_B="{{resolve:secretsmanager:${SECRET_NAME}:SecretString:list:AWSCURRENT:}}"
LIST_PUBLIC_VALUE="listpublic2327"
# 2 chars, below MIN_NEEDLE_LENGTH (4). Scan for the framed form: the bare value matches ordinary
# text.
PIN_VALUE="q7"
PIN_EXPR="{{resolve:secretsmanager:${SECRET_NAME}:SecretString:pin::}}"
PIN_FRAMED_VALUE="port:${PIN_VALUE}"
PIN_FRAMED_EXPR="port:${PIN_EXPR}"
# Same value as `pin` on purpose. Keep in sync with the stack's `pinTwinReference` and the secret
# JSON.
PIN_TWIN_EXPR="{{resolve:secretsmanager:${SECRET_NAME}:SecretString:pintwin::}}"
PIN_TWIN_FRAMED_EXPR="port:${PIN_TWIN_EXPR}"
if [ -z "${PIN_VALUE}" ] || [ "${#PIN_VALUE}" -ge 4 ]; then
  echo "FAIL: PIN_VALUE must be 1-3 characters, or this arm tests the substring carry (or nothing) instead" >&2
  exit 1
fi
# Needs its own value, or `pin`'s entry redacts it and the arm proves nothing. Keep in sync with
# the stack's `pinJoinReference` and the secret JSON.
PIN_JOIN_VALUE="k3"
PIN_JOIN_EXPR="{{resolve:secretsmanager:${SECRET_NAME}:SecretString:pinjoin::}}"
PIN_JOIN_FRAMED_VALUE="port:${PIN_JOIN_VALUE}"
PIN_JOIN_FRAMED_EXPR="port:${PIN_JOIN_EXPR}"
if [ -z "${PIN_JOIN_VALUE}" ] || [ "${#PIN_JOIN_VALUE}" -ge 4 ]; then
  echo "FAIL: PIN_JOIN_VALUE must be 1-3 characters, or this arm tests the substring carry (or nothing) instead" >&2
  exit 1
fi
if [ "${PIN_JOIN_VALUE}" = "${PIN_VALUE}" ]; then
  echo "FAIL: PIN_JOIN_VALUE must differ from PIN_VALUE, or the literal arm's entry redacts the join leaf and this arm is vacuous" >&2
  exit 1
fi
# Needs its own framed value, or another arm's entry masks it. Keep in sync with the stack's
# `pinSsmReference`.
PIN_SSM_PARAM_NAME="cdkd-nested-pinssm-${ACCOUNT_ID}"
PIN_SSM_VALUE="m8"
PIN_SSM_FRAMED_VALUE="port:${PIN_SSM_VALUE}"
if [ -z "${PIN_SSM_VALUE}" ] || [ "${#PIN_SSM_VALUE}" -ge 4 ]; then
  echo "FAIL: PIN_SSM_VALUE must be 1-3 characters, or the needle mask covers it and this arm tests nothing" >&2
  exit 1
fi
if [ "${PIN_SSM_VALUE}" = "${PIN_VALUE}" ] || [ "${PIN_SSM_VALUE}" = "${PIN_JOIN_VALUE}" ]; then
  echo "FAIL: PIN_SSM_VALUE must differ from PIN_VALUE and PIN_JOIN_VALUE, or another arm's whole-value entry masks it and this arm is vacuous" >&2
  exit 1
fi
# Keep in sync with the stack's row-tag override and the secret JSON.
PIN_TAG_KEY="cdkd-pintag"
PIN_TAG_VALUE="w4"
PIN_TAG_EXPR="{{resolve:secretsmanager:${SECRET_NAME}:SecretString:pintag::}}"
PIN_TAG_FRAMED_VALUE="tag:${PIN_TAG_VALUE}"
PIN_TAG_FRAMED_EXPR="tag:${PIN_TAG_EXPR}"
if [ -z "${PIN_TAG_VALUE}" ] || [ "${#PIN_TAG_VALUE}" -ge 4 ]; then
  echo "FAIL: PIN_TAG_VALUE must be 1-3 characters, or this arm tests the substring carry (or nothing) instead" >&2
  exit 1
fi
if [ "${PIN_TAG_VALUE}" = "${PIN_VALUE}" ] || [ "${PIN_TAG_VALUE}" = "${PIN_JOIN_VALUE}" ] || [ "${PIN_TAG_VALUE}" = "${PIN_SSM_VALUE}" ]; then
  echo "FAIL: PIN_TAG_VALUE must differ from the other sub-floor values, or another arm's entry masks it and this arm is vacuous" >&2
  exit 1
fi
PIN_TAG_JOIN_KEY="cdkd-pintagjoin"
PIN_TAG_JOIN_VALUE="v6"
PIN_TAG_JOIN_FRAMED_VALUE="tagj:${PIN_TAG_JOIN_VALUE}"
PIN_TAG_JOIN_FRAMED_EXPR="tagj:{{resolve:secretsmanager:${SECRET_NAME}:SecretString:pintagjoin::}}"
if [ "${#PIN_TAG_JOIN_VALUE}" -ge 4 ] || [ "${PIN_TAG_JOIN_VALUE}" = "${PIN_TAG_VALUE}" ] || [ "${PIN_TAG_JOIN_VALUE}" = "${PIN_VALUE}" ] || [ "${PIN_TAG_JOIN_VALUE}" = "${PIN_JOIN_VALUE}" ] || [ "${PIN_TAG_JOIN_VALUE}" = "${PIN_SSM_VALUE}" ]; then
  echo "FAIL: PIN_TAG_JOIN_VALUE must be 1-3 characters and differ from the other sub-floor values" >&2
  exit 1
fi
HANDOFF_SUB_STATE_EXPECTED="postgres://u:${HANDOFF_EXPR_A}@host"
HANDOFF_SUB_LIVE_EXPECTED="postgres://u:${HANDOFF_PW_VALUE}@host"
SECURE_EXPR="{{resolve:ssm:${SECURE_PARAM_NAME}}}"
# Must CONTAIN SECRET_STAGE_VALUE; keep in sync with the fixture stack.
UNRELATED_LITERAL="cdkd-bucket-prodstage2087-logs"

# Keep in sync with the fixture stack; must share no substring with any secret or parameter name.
CHILD_PLAIN_OUTPUT_VALUE="plainout2270"
PARENT_SUB_EXPECTED="sub-${CHILD_PLAIN_OUTPUT_VALUE}-end"
# shellcheck disable=SC2016  # the ${...} here is CloudFormation's, not the shell's
PARENT_SUB_PLACEHOLDER='sub-${Child.Outputs.ChildPlainOutput}-end'

case "${UNRELATED_LITERAL}" in
  *"${SECRET_STAGE_VALUE}"*) ;;
  *)
    echo "FAIL: the #2087 discriminator no longer overlaps the secret plaintext" >&2
    echo "      UNRELATED_LITERAL must CONTAIN SECRET_STAGE_VALUE, or the arm is vacuous" >&2
    exit 1
    ;;
esac

# Self-skip compares NAMES, since equal values are what this catches. UNRELATED_LITERAL must
# contain SECRET_STAGE_VALUE, so never compare those two.
CDKD_2270_LITERALS="CHILD_PLAIN_OUTPUT_VALUE SHARED_PW_VALUE HANDOFF_PW_VALUE MIXED_PW_VALUE SPANS_PW_VALUE FALL_PW_VALUE FALL_USER_VALUE FALL2_PW_VALUE FALL2_USER_VALUE EMBED_PW_VALUE MULTI_PW_VALUE PIECE_HEAD_VALUE PIECE_TAIL_VALUE LIST_PW_VALUE LIST_PUBLIC_VALUE PIN_FRAMED_VALUE PIN_JOIN_FRAMED_VALUE PIN_SSM_FRAMED_VALUE PIN_TAG_FRAMED_VALUE PIN_TAG_JOIN_FRAMED_VALUE"
CDKD_ALL_LITERALS="SECRET_STAGE_VALUE SECURE_PW_VALUE UNRELATED_LITERAL ${CDKD_2270_LITERALS}"
for mine_name in ${CDKD_2270_LITERALS}; do
  mine="${!mine_name}"
  for needle_name in ${CDKD_ALL_LITERALS}; do
    [ "${mine_name}" = "${needle_name}" ] && continue
    needle="${!needle_name}"
    case "${needle}" in
      *"${mine}"*)
        echo "FAIL: ${needle_name} contains ${mine_name} -- the two literals collide" >&2
        exit 1
        ;;
    esac
    case "${mine}" in
      *"${needle}"*)
        echo "FAIL: ${mine_name} contains ${needle_name} -- the two literals collide" >&2
        exit 1
        ;;
    esac
  done
done

mask() {
  local v="$1"
  if [ -z "${v}" ]; then echo "<empty>"; return; fi
  # Mask short values whole: two revealed characters would be all of PIN_VALUE.
  if [ "${#v}" -lt 4 ]; then echo "***(len=${#v})"; return; fi
  echo "$(printf '%s' "${v}" | cut -c1-2)***(len=${#v})"
}

diag_output() {
  local text="$1"
  # List every plaintext. The bare PIN_VALUE is fine here (it only withholds output) but would
  # false-fail the FAIL scans.
  if grep -qE "${SECRET_STAGE_VALUE}|${SECURE_PW_VALUE}|${SHARED_PW_VALUE}|${HANDOFF_PW_VALUE}|${MIXED_PW_VALUE}|${SPANS_PW_VALUE}|${FALL_PW_VALUE}|${FALL_USER_VALUE}|${FALL2_PW_VALUE}|${FALL2_USER_VALUE}|${EMBED_PW_VALUE}|${MULTI_PW_VALUE}|${PIECE_HEAD_VALUE}|${PIECE_TAIL_VALUE}|${LIST_PW_VALUE}|${PIN_FRAMED_VALUE}|${PIN_VALUE}|${PIN_JOIN_FRAMED_VALUE}|${PIN_JOIN_VALUE}|${PIN_SSM_FRAMED_VALUE}|${PIN_SSM_VALUE}|${PIN_TAG_FRAMED_VALUE}|${PIN_TAG_VALUE}|${PIN_TAG_JOIN_FRAMED_VALUE}|${PIN_TAG_JOIN_VALUE}" <<<"${text}"; then
    echo "      output: <WITHHELD - it carries a resolved secret, which is itself the bug>" >&2
    return 0
  fi
  echo "      output: ${text}" >&2
}

assert_eq() { # assert_eq <what> <actual> <expected>
  if [ "$2" != "$3" ]; then
    echo "FAIL: $1" >&2
    echo "      expected: $(mask "$3")" >&2
    echo "      actual:   $(mask "$2")" >&2
    exit 1
  fi
  echo "    OK: $1"
}

assert_child_state_carries_no_plaintext() { # $1 = label, $2 = child state json
  local label="$1" state="$2" scan
  # Drop UnrelatedParam first: its literal legitimately contains SECRET_STAGE_VALUE.
  scan="$(printf '%s' "${state}" | jq 'del(.resources.UnrelatedParam)')"
  if grep -qF "${SECRET_STAGE_VALUE}" <<<"${scan}"; then
    echo "FAIL: ${label}: the child's state.json carries the resolved secretsmanager plaintext" >&2
    exit 1
  fi
  if grep -qF "${SECURE_PW_VALUE}" <<<"${scan}"; then
    echo "FAIL: ${label}: the child's state.json carries the resolved SecureString plaintext" >&2
    exit 1
  fi
  if grep -qF "${SHARED_PW_VALUE}" <<<"${scan}"; then
    echo "FAIL: ${label}: the child's state.json carries the resolved shared plaintext" >&2
    exit 1
  fi
  if grep -qF "${HANDOFF_PW_VALUE}" <<<"${scan}"; then
    echo "FAIL: ${label}: the child's state.json carries the resolved handoff plaintext" >&2
    exit 1
  fi
  if grep -qF "${MIXED_PW_VALUE}" <<<"${scan}"; then
    echo "FAIL: ${label}: the child's state.json carries the resolved #2320 mixed plaintext" >&2
    exit 1
  fi
  if grep -qF "${SPANS_PW_VALUE}" <<<"${scan}"; then
    echo "FAIL: ${label}: the child's state.json carries the resolved #4446 spans plaintext" >&2
    exit 1
  fi
  if grep -qF "${FALL_PW_VALUE}" <<<"${scan}" || grep -qF "${FALL_USER_VALUE}" <<<"${scan}"; then
    echo "FAIL: ${label}: the child's state.json carries a resolved #2349 fall plaintext" >&2
    exit 1
  fi
  if grep -qF "${FALL2_PW_VALUE}" <<<"${scan}" || grep -qF "${FALL2_USER_VALUE}" <<<"${scan}"; then
    echo "FAIL: ${label}: the child's state.json carries a resolved #4644 fall2 plaintext" >&2
    exit 1
  fi
  if grep -qF "${EMBED_PW_VALUE}" <<<"${scan}"; then
    echo "FAIL: ${label}: the child's state.json carries the resolved #2298 embed plaintext" >&2
    exit 1
  fi
  if grep -qF "${MULTI_PW_VALUE}" <<<"${scan}"; then
    echo "FAIL: ${label}: the child's state.json carries the resolved #4527 multi plaintext" >&2
    exit 1
  fi
  if grep -qF "${PIECE_HEAD_VALUE}" <<<"${scan}" || grep -qF "${PIECE_TAIL_VALUE}" <<<"${scan}"; then
    echo "FAIL: ${label}: the child's state.json carries the resolved #9160 piece plaintext" >&2
    exit 1
  fi
  if grep -qF "${LIST_PW_VALUE}" <<<"${scan}"; then
    echo "FAIL: ${label}: the child's state.json carries the resolved list plaintext" >&2
    exit 1
  fi
  if grep -qF "${PIN_FRAMED_VALUE}" <<<"${scan}"; then
    echo "FAIL: ${label}: the child's state.json carries the framed sub-floor plaintext" >&2
    exit 1
  fi
  if grep -qF "${PIN_JOIN_FRAMED_VALUE}" <<<"${scan}"; then
    echo "FAIL: ${label}: the child's state.json carries the Fn::Join-framed sub-floor plaintext" >&2
    exit 1
  fi
  if grep -qF "${PIN_SSM_FRAMED_VALUE}" <<<"${scan}"; then
    echo "FAIL: ${label}: the child's state.json carries the ssm-framed sub-floor plaintext" >&2
    exit 1
  fi
  if grep -qF "${PIN_TAG_FRAMED_VALUE}" <<<"${scan}" || grep -qF "${PIN_TAG_JOIN_FRAMED_VALUE}" <<<"${scan}"; then
    echo "FAIL: ${label}: the child's state.json carries a row-tag-framed sub-floor plaintext (issue #6893)" >&2
    exit 1
  fi
  echo "    OK: ${label}: no resolved plaintext anywhere else in the child's state.json"
}

scan_no_plaintext() { # scan_no_plaintext <label> <text>
  local label="$1" text="$2"
  if grep -qE "${SECRET_STAGE_VALUE}|${SECURE_PW_VALUE}|${SHARED_PW_VALUE}|${HANDOFF_PW_VALUE}|${MIXED_PW_VALUE}|${SPANS_PW_VALUE}|${FALL_PW_VALUE}|${FALL_USER_VALUE}|${FALL2_PW_VALUE}|${FALL2_USER_VALUE}|${EMBED_PW_VALUE}|${MULTI_PW_VALUE}|${PIECE_HEAD_VALUE}|${PIECE_TAIL_VALUE}|${PIN_FRAMED_VALUE}|${PIN_JOIN_FRAMED_VALUE}|${PIN_SSM_FRAMED_VALUE}|${PIN_TAG_FRAMED_VALUE}|${PIN_TAG_JOIN_FRAMED_VALUE}" <<<"${text}"; then
    echo "FAIL: ${label}: --verbose printed a resolved secret plaintext" >&2
    exit 1
  fi
}

# A deploy that edits only the parent runs no child engine, so the child's lines are absent.
scan_parent_only_output() { # scan_parent_only_output <label> <text>
  if grep -qF 'UPDATE: Child (' <<<"$2"; then
    echo "FAIL: $1: the plan runs the nested stack, only to supply a value the parent can build (issue #9160)" >&2
    diag_output "$2"
    exit 1
  fi
  scan_no_plaintext "$1" "$2"
  echo "    OK: $1: the nested stack is not run, and no line carries a plaintext"
}

scan_verbose_output() { # scan_verbose_output <label> <text>
  local label="$1" text="$2"
  # Use here-strings, not `printf | grep -q`: under pipefail, SIGPIPE causes false FAILs, or a
  # fail-open on negative scans.
  if ! grep -q 'Resolved Ref to parameter' <<<"${text}"; then
    echo "FAIL: ${label}: no 'Resolved Ref to parameter' line in the --verbose output" >&2
    echo "      the log format drifted, so the plaintext scan below proves nothing" >&2
    exit 1
  fi
  if ! grep -q 'using user-provided value' <<<"${text}"; then
    echo "FAIL: ${label}: no 'using user-provided value' line in the --verbose output" >&2
    echo "      the log format drifted, so the plaintext scan below proves nothing" >&2
    exit 1
  fi
  scan_no_plaintext "${label}" "${text}"
  if ! grep -q 'Resolved Fn::Join:' <<<"${text}"; then
    echo "FAIL: ${label}: no 'Resolved Fn::Join:' line in the --verbose output" >&2
    echo "      the log format drifted, so the plaintext scan above proves nothing for the framed pin" >&2
    exit 1
  fi
  if ! grep -qF 'Resolved Fn::Join: port:***' <<<"${text}"; then
    echo "FAIL: ${label}: no 'Resolved Fn::Join: port:***' line -- the framed pin's Join was not logged masked (issue #3100)" >&2
    exit 1
  fi
  # EVERY line with the prefix must END in the mask: `***m8` would pass a substring match.
  local prefix
  for prefix in 'Parameter SubFloorPinSsm: using user-provided value ' \
                'Resolved Ref to parameter: SubFloorPinSsm resolved to '; do
    if ! awk -v p="${prefix}" 'index($0, p) { n++; if (substr($0, length($0) - length(p) - 2) != p "***") bad = 1 }
      END { exit (n == 0 || bad) ? 1 : 0 }' <<<"${text}"; then
      echo "FAIL: ${label}: the child's '${prefix}' lines are absent or not all masked whole by the parent carry's entry (issues #3114, #3156)" >&2
      exit 1
    fi
  done
  echo "    OK: ${label}: the parameter debug lines are present, the framed pin's Join line and the child's ssm-framed lines are masked, and no line carries a plaintext"
}

# The resolver masks this piece by provenance, not value. In `diff` mode the condition stays
# unknown; `no-change` runs no child engine.
scan_7077_arm() { # scan_7077_arm <label> <text> <child|diff|no-change>
  local label="$1" text="$2" mode="$3"
  if ! grep -qF "Parameter Sep7077: using default value ${PIN_SSM_VALUE}" <<<"${text}"; then
    echo "FAIL: #7077: ${label}: premise: no 'Parameter Sep7077: using default value ${PIN_SSM_VALUE}' line -- the separator is not the sub-floor pin, so the arm tests nothing" >&2
    exit 1
  fi
  if [ "${mode}" = "diff" ]; then
    if ! awk 'index($0, "Parameter Mixed7077: using user-provided value ") { n++; if ($0 !~ /Parameter Mixed7077: using user-provided value \*\*\*$/) bad = 1 }
      END { exit (n == 0 || bad) ? 1 : 0 }' <<<"${text}"; then
      echo "FAIL: #7077: ${label}: the child's 'Parameter Mixed7077: using user-provided value' lines are absent (the diff did not bind the child) or not masked whole" >&2
      exit 1
    fi
  elif [ "${mode}" = "no-change" ]; then
    if ! grep -qF 'No changes detected' <<<"${text}"; then
      echo "FAIL: #7077: ${label}: the same-value redeploy planned a change (no 'No changes detected' line): masking Mixed7077 by provenance must change only what is printed" >&2
      exit 1
    fi
  elif ! grep -qF 'Evaluated condition Piece7077NeverMatches = false' <<<"${text}"; then
    echo "FAIL: #7077: ${label}: premise: the child never evaluated Piece7077NeverMatches, so its Fn::Select over Mixed7077 was not resolved" >&2
    exit 1
  elif ! grep -qF 'Resolved Fn::Select: index *** resolved to ***' <<<"${text}"; then
    echo "FAIL: #7077: no masked 'Resolved Fn::Select: index *** resolved to ***' line in the ${label} --verbose output -- the piece of Mixed7077 was not masked by provenance" >&2
    exit 1
  elif ! awk 'index($0, "Parameter Mixed7077: using user-provided value ") { n++; if ($0 !~ /Parameter Mixed7077: using user-provided value \*\*\*$/) bad = 1 }
    END { exit (n == 0 || bad) ? 1 : 0 }' <<<"${text}"; then
    echo "FAIL: #7077: ${label}: the child's 'Parameter Mixed7077: using user-provided value' lines are absent or not masked whole" >&2
    exit 1
  fi
  local outside
  outside=$(sed -E 's/\{\{resolve:[^}]*\}\}//g' <<<"${text}")
  if grep -qF "${PIN_SSM_VALUE}/" <<<"${outside}" \
    || grep -E 'Resolved Fn::(Select|Split):' <<<"${outside}" | grep -qF "\"${PIN_SSM_VALUE}\""; then
    echo "FAIL: #7077: the ${label} --verbose output printed the sub-floor piece of Mixed7077 outside a {{resolve:...}} span" >&2
    exit 1
  fi
  echo "    OK: #7077: ${label}: the piece of Mixed7077 is resolved, and every line printing it is masked"
}

# A second `trap ... EXIT` would replace this one and disarm the AWS teardown; add any teardown
# inside cleanup.
cleanup() {
  (
    set +eu
    echo "==> Cleanup: dropping leftover state + AWS resources"
    if [ -f "${LOCAL_DIST}" ]; then
      node "${LOCAL_DIST}" destroy "${STACK}" \
        --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --force >/dev/null 2>&1
      node "${LOCAL_DIST}" state destroy "${CHILD_STACK}" \
        --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
      node "${LOCAL_DIST}" state destroy "${STACK}" \
        --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
    fi
    for p in "${CHILD_STAGE_PARAM}" "${CHILD_SECURE_PARAM}" "${CHILD_UNRELATED_PARAM}" \
             "${CHILD_HANDOFF_PARAM}" "${CHILD_HANDOFF_SUB_PARAM}" "${CHILD_HANDOFF_MIXED_PARAM}" "${CHILD_PIN_PARAM}" \
             "${CHILD_HANDOFF_SPANS_PARAM}" "${CHILD_HANDOFF_SPANS_IF_PARAM}" "${CHILD_FALLTHROUGH_PARAM}" \
             "${CHILD_FALLTHROUGH_REV_PARAM}" "${CHILD_FALLTHROUGH_EMBED_REV_PARAM}" \
             "${CHILD_FALLTHROUGH_SELECT_REV_PARAM}" "${CHILD_FALLTHROUGH_MIXED_REV_PARAM}" \
             "${CHILD_FALLTHROUGH_COLON_REV_PARAM}" "${CHILD_COLON_TOUCH_PARAM}" \
             "${CHILD_FALLTHROUGH_IF_REV_PARAM}" "${CHILD_FALLTHROUGH_SUBSEL_REV_PARAM}" \
             "${CHILD_FALLTHROUGH_IF_TWO_WAYS_PARAM}" "${CHILD_FALLTHROUGH_IF_ATTR_PARAM}" \
             "${CHILD_FALLTHROUGH_PSEUDO_SUB_PARAM}" \
             "${CHILD_PIN_TWIN_PARAM}" "${CHILD_PIN_JOIN_PARAM}" "${PARENT_CONSUMER_PARAM}" \
             "${PARENT_SUB_PARAM}" "${PARENT_SUBPAIR_PARAM}" "${PARENT_EMBEDPAIR_PARAM}" \
             "${PARENT_MULTIPAIR_PARAM}" "${PARENT_PIECE_PARAM}" \
             "${SECURE_PARAM_NAME}" "${PIN_SSM_PARAM_NAME}"; do
      aws ssm delete-parameter --name "${p}" --region "${REGION}" >/dev/null 2>&1
    done
    aws events delete-rule --name "${CHILD_LIST_RULE}" --region "${REGION}" >/dev/null 2>&1
    aws events delete-rule --name "${CHILD_FALL_SHRINK_RULE}" --region "${REGION}" >/dev/null 2>&1
    aws events delete-rule --name "${CHILD_FALL_SHRINK_TWO_RULE}" --region "${REGION}" >/dev/null 2>&1
    aws secretsmanager delete-secret --secret-id "${SECRET_NAME}" \
      --force-delete-without-recovery --region "${REGION}" >/dev/null 2>&1
    if [ -n "${STATE_BUCKET:-}" ]; then
      # Noncurrent only: on a failed or interrupted run, a live state.json may be the only record
      # of standing resources.
      s3_purge_prefix_versions "${STATE_BUCKET}" "${PARENT_PREFIX:-}" noncurrent
      s3_purge_prefix_versions "${STATE_BUCKET}" "${CHILD_PREFIX:-}" noncurrent
    fi
  )
}

# Not `trap cleanup EXIT INT TERM`: the handler returns and the script resumes. `(exit N)` seeds
# `$?` for cleanup.
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET env var is required" >&2
  exit 1
fi
if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: local binary not built at ${LOCAL_DIST} - run 'vp run build' from repo root first" >&2
  exit 1
fi

echo "=== nested-stack secret flow integ (#1903 / #2055 / #2086 / #2087) ==="
echo "Stack:        ${STACK}"
echo "Child stack:  ${CHILD_STACK}"
echo "Region:       ${REGION}"
echo "State bucket: ${STATE_BUCKET}"

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  pnpm install --ignore-workspace --prefer-offline
fi

echo "==> Pre-run cleanup"
cleanup

echo "==> Creating the secretsmanager secret and the SecureString SSM parameter out of band"
aws secretsmanager create-secret --name "${SECRET_NAME}" \
  --secret-string "{\"stage\":\"${SECRET_STAGE_VALUE}\",\"shared\":\"${SHARED_PW_VALUE}\",\"handoff\":\"${HANDOFF_PW_VALUE}\",\"mixed\":\"${MIXED_PW_VALUE}\",\"spans\":\"${SPANS_PW_VALUE}\",\"fall\":\"${FALL_PW_VALUE}\",\"falluser\":\"${FALL_USER_VALUE}\",\"fall2\":\"${FALL2_PW_VALUE}\",\"fall2user\":\"${FALL2_USER_VALUE}\",\"embed\":\"${EMBED_PW_VALUE}\",\"multi\":\"${MULTI_PW_VALUE}\",\"piece\":\"${PIECE_HEAD_VALUE}:${PIECE_TAIL_VALUE}\",\"list\":\"${LIST_PW_VALUE}\",\"pin\":\"${PIN_VALUE}\",\"pintwin\":\"${PIN_VALUE}\",\"pinjoin\":\"${PIN_JOIN_VALUE}\",\"pintag\":\"${PIN_TAG_VALUE}\",\"pintagjoin\":\"${PIN_TAG_JOIN_VALUE}\"}" \
  --region "${REGION}" >/dev/null
aws ssm put-parameter --name "${SECURE_PARAM_NAME}" --type SecureString \
  --value "${SECURE_PW_VALUE}" --overwrite --region "${REGION}" >/dev/null

SECURE_TYPE=$(aws ssm get-parameter --name "${SECURE_PARAM_NAME}" --region "${REGION}" \
  --query 'Parameter.Type' --output text)
assert_eq "the out-of-band parameter is a SecureString" "${SECURE_TYPE}" "SecureString"
aws ssm put-parameter --name "${PIN_SSM_PARAM_NAME}" --type SecureString \
  --value "${PIN_SSM_VALUE}" --overwrite --region "${REGION}" >/dev/null
PIN_SSM_TYPE=$(aws ssm get-parameter --name "${PIN_SSM_PARAM_NAME}" --region "${REGION}" \
  --query 'Parameter.Type' --output text)
assert_eq "the #3114 arm's out-of-band parameter is a SecureString" "${PIN_SSM_TYPE}" "SecureString"

# The fixture's CfnParameters must not set NoEcho: it redacts unconditionally, so the masking scan
# would prove nothing.
echo "==> Phase 1: deploy (--verbose, output scanned for plaintext)"
set +e
DEPLOY_OUT="$(node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --verbose \
  --yes 2>&1)"
DEPLOY_RC=$?
set -e
if [ "${DEPLOY_RC}" -ne 0 ]; then
  echo "FAIL: phase 1 deploy exited ${DEPLOY_RC}" >&2
  diag_output "${DEPLOY_OUT}"
  exit 1
fi
scan_verbose_output "phase 1 deploy" "${DEPLOY_OUT}"
scan_7077_arm "phase 1 deploy" "${DEPLOY_OUT}" child

CHILD_STATE="$(aws s3 cp "s3://${STATE_BUCKET}/${CHILD_KEY}" - --region "${REGION}")"
PARENT_STATE="$(aws s3 cp "s3://${STATE_BUCKET}/${PARENT_KEY}" - --region "${REGION}")"

jq_state() { # jq_state <state-json> <filter>
  printf '%s' "$1" | jq -r "$2"
}

echo "==> #1903: child state persists the expression, AWS holds the concrete value"
assert_eq "child StageParam persists the secretsmanager EXPRESSION" \
  "$(jq_state "${CHILD_STATE}" '.resources.StageParam.properties.Value')" "${STAGE_EXPR}"
assert_eq "child SecureParam persists the SecureString EXPRESSION" \
  "$(jq_state "${CHILD_STATE}" '.resources.SecureParam.properties.Value')" "${SECURE_EXPR}"

LIVE_STAGE=$(aws ssm get-parameter --name "${CHILD_STAGE_PARAM}" --region "${REGION}" \
  --query 'Parameter.Value' --output text)
assert_eq "the LIVE child stage parameter holds the resolved secret" "${LIVE_STAGE}" "${SECRET_STAGE_VALUE}"
LIVE_SECURE=$(aws ssm get-parameter --name "${CHILD_SECURE_PARAM}" --region "${REGION}" \
  --query 'Parameter.Value' --output text)
assert_eq "the LIVE child SecureString consumer holds the resolved secret" "${LIVE_SECURE}" "${SECURE_PW_VALUE}"

echo "==> #2087: an unrelated literal containing the plaintext is not rewritten"
assert_eq "child UnrelatedParam persists its literal VERBATIM" \
  "$(jq_state "${CHILD_STATE}" '.resources.UnrelatedParam.properties.Value')" "${UNRELATED_LITERAL}"

assert_child_state_carries_no_plaintext "after the first deploy" "${CHILD_STATE}"

echo "==> #2055: the child's redacted output is re-resolved before it reaches AWS"
assert_eq "the child's persisted OUTPUT is the expression" \
  "$(jq_state "${CHILD_STATE}" '.outputs.ChildSecretOutput')" "${STAGE_EXPR}"
LIVE_PARENT=$(aws ssm get-parameter --name "${PARENT_CONSUMER_PARAM}" --region "${REGION}" \
  --query 'Parameter.Value' --output text)
assert_eq "the LIVE parent consumer holds the RESOLVED secret, not the token" \
  "${LIVE_PARENT}" "${SECRET_STAGE_VALUE}"
assert_eq "the parent consumer's own state holds the EXPRESSION" \
  "$(jq_state "${PARENT_STATE}" '.resources.ParentConsumer.properties.Value')" "${STAGE_EXPR}"
assert_eq "the parent's nested-stack row keeps the input parameter as its EXPRESSION" \
  "$(jq_state "${PARENT_STATE}" '.resources.Child.properties.Parameters.SecretStage')" "${STAGE_EXPR}"

echo "==> #2270: an Fn::Sub over a child output resolves instead of shipping the placeholder"
assert_eq "the child's persisted NON-secret output is the plain value" \
  "$(jq_state "${CHILD_STATE}" '.outputs.ChildPlainOutput')" "${CHILD_PLAIN_OUTPUT_VALUE}"
LIVE_PARENT_SUB=$(aws ssm get-parameter --name "${PARENT_SUB_PARAM}" --region "${REGION}" \
  --query 'Parameter.Value' --output text)
# Must precede assert_eq, which exits. The unmasked echo is safe only because this output is not a
# secret.
if [ "${LIVE_PARENT_SUB}" = "${PARENT_SUB_PLACEHOLDER}" ]; then
  echo "FAIL: the LIVE Fn::Sub consumer holds the UNRESOLVED placeholder (issue #2270)" >&2
  echo "      value: ${LIVE_PARENT_SUB}" >&2
  exit 1
fi
assert_eq "the LIVE Fn::Sub consumer holds the RESOLVED child output" \
  "${LIVE_PARENT_SUB}" "${PARENT_SUB_EXPECTED}"
assert_eq "the Fn::Sub consumer's own state holds the resolved value too" \
  "$(jq_state "${PARENT_STATE}" '.resources.SubConsumer.properties.Value')" "${PARENT_SUB_EXPECTED}"

# Both leaves must be in ONE resource: secrets are bagged per logical id, so two resources would
# pass even without the fix.
echo "==> #2270 round 3: two Fn::Sub secret leaves of ONE resource keep their OWN expressions"

LIVE_SUBPAIR_VALUE=$(aws ssm get-parameter --name "${PARENT_SUBPAIR_PARAM}" --region "${REGION}" \
  --query 'Parameter.Value' --output text)
LIVE_SUBPAIR_DESC=$(aws ssm describe-parameters --region "${REGION}" \
  --parameter-filters "Key=Name,Values=${PARENT_SUBPAIR_PARAM}" \
  --query 'Parameters[0].Description' --output text)
assert_eq "the LIVE Fn::Sub Value holds the resolved shared secret" \
  "${LIVE_SUBPAIR_VALUE}" "${SHARED_PW_VALUE}"
assert_eq "the LIVE Fn::Sub Description holds the SAME resolved shared secret" \
  "${LIVE_SUBPAIR_DESC}" "${SHARED_PW_VALUE}"

SUBPAIR_VALUE_STATE="$(jq_state "${PARENT_STATE}" '.resources.SubSecretPair.properties.Value')"
SUBPAIR_DESC_STATE="$(jq_state "${PARENT_STATE}" '.resources.SubSecretPair.properties.Description')"
if [ "${SUBPAIR_VALUE_STATE}" = "${SUBPAIR_DESC_STATE}" ]; then
  echo "FAIL: both Fn::Sub secret leaves persisted the SAME expression (collapse, issue #2270)" >&2
  exit 1
fi
assert_eq "SubSecretPair.Value persists the DEFAULT-stage expression" \
  "${SUBPAIR_VALUE_STATE}" "${SHARED_EXPR_A}"
assert_eq "SubSecretPair.Description persists the AWSCURRENT-spelled expression" \
  "${SUBPAIR_DESC_STATE}" "${SHARED_EXPR_B}"

SUBPAIR_PLAINTEXT_HITS=$(printf '%s' "${SUBPAIR_VALUE_STATE}${SUBPAIR_DESC_STATE}" \
  | grep -c "${SHARED_PW_VALUE}" || true)
SUBPAIR_EXPR_HITS=0
case "${SUBPAIR_VALUE_STATE}" in *"{{resolve:secretsmanager:"*) SUBPAIR_EXPR_HITS=$(( SUBPAIR_EXPR_HITS + 1 ));; esac
case "${SUBPAIR_DESC_STATE}" in *"{{resolve:secretsmanager:"*) SUBPAIR_EXPR_HITS=$(( SUBPAIR_EXPR_HITS + 1 ));; esac
if [ "${SUBPAIR_PLAINTEXT_HITS}" -ne 0 ] || [ "${SUBPAIR_EXPR_HITS}" -ne 2 ]; then
  echo "FAIL: expected 0 plaintext hits AND 2 expression hits across SubSecretPair's two leaves" >&2
  echo "      plaintext hits: ${SUBPAIR_PLAINTEXT_HITS}, expression hits: ${SUBPAIR_EXPR_HITS}" >&2
  exit 1
fi
echo "    OK: 0 plaintext / 2 expressions, each leaf on its own"

assert_eq "the child's shared output A is its own expression" \
  "$(jq_state "${CHILD_STATE}" '.outputs.ChildSharedOutputA')" "${SHARED_EXPR_A}"
assert_eq "the child's shared output B is its own expression" \
  "$(jq_state "${CHILD_STATE}" '.outputs.ChildSharedOutputB')" "${SHARED_EXPR_B}"

echo "==> #2298: two EMBEDDED secret reads of ONE resource keep their OWN expressions"
assert_eq "the child's embed output A is its own expression" \
  "$(jq_state "${CHILD_STATE}" '.outputs.ChildEmbedOutputA')" "${EMBED_EXPR_A}"
assert_eq "the child's embed output B is its own expression" \
  "$(jq_state "${CHILD_STATE}" '.outputs.ChildEmbedOutputB')" "${EMBED_EXPR_B}"
assert_eq "the LIVE EmbedSecretPair Value embeds the resolved embed secret" \
  "$(aws ssm get-parameter --name "${PARENT_EMBEDPAIR_PARAM}" --region "${REGION}" \
    --query 'Parameter.Value' --output text)" \
  "jdbc:mysql://db:3306/app?password=${EMBED_PW_VALUE}"
assert_eq "the LIVE EmbedSecretPair Description embeds the SAME resolved secret" \
  "$(aws ssm describe-parameters --region "${REGION}" \
    --parameter-filters "Key=Name,Values=${PARENT_EMBEDPAIR_PARAM}" \
    --query 'Parameters[0].Description' --output text)" \
  "pw=${EMBED_PW_VALUE}"
assert_eq "EmbedSecretPair.Value persists the DEFAULT-stage expression in its frame" \
  "$(jq_state "${PARENT_STATE}" '.resources.EmbedSecretPair.properties.Value')" \
  "jdbc:mysql://db:3306/app?password=${EMBED_EXPR_A}"
assert_eq "EmbedSecretPair.Description persists the AWSCURRENT-spelled expression in its frame" \
  "$(jq_state "${PARENT_STATE}" '.resources.EmbedSecretPair.properties.Description')" \
  "pw=${EMBED_EXPR_B}"

echo "==> #4527: two embedded secret reads beside two unknown parts keep their OWN expressions"
assert_eq "the child's multi output A is its own expression" \
  "$(jq_state "${CHILD_STATE}" '.outputs.ChildMultiOutputA')" "${MULTI_EXPR_A}"
assert_eq "the child's multi output B is its own expression" \
  "$(jq_state "${CHILD_STATE}" '.outputs.ChildMultiOutputB')" "${MULTI_EXPR_B}"
assert_eq "the LIVE MultiUnknownSecretPair Value embeds the resolved multi secret" \
  "$(aws ssm get-parameter --name "${PARENT_MULTIPAIR_PARAM}" --region "${REGION}" \
    --query 'Parameter.Value' --output text)" \
  "jdbc:mysql://${REGION}.${ACCOUNT_ID}.host/?pw=${MULTI_PW_VALUE}"
assert_eq "the LIVE MultiUnknownSecretPair Description embeds the SAME resolved secret" \
  "$(aws ssm describe-parameters --region "${REGION}" \
    --parameter-filters "Key=Name,Values=${PARENT_MULTIPAIR_PARAM}" \
    --query 'Parameters[0].Description' --output text)" \
  "${REGION}/${ACCOUNT_ID}/${MULTI_PW_VALUE}"
assert_eq "MultiUnknownSecretPair.Value persists the DEFAULT-stage expression in its frame" \
  "$(jq_state "${PARENT_STATE}" '.resources.MultiUnknownSecretPair.properties.Value')" \
  "jdbc:mysql://${REGION}.${ACCOUNT_ID}.host/?pw=${MULTI_EXPR_A}"
assert_eq "MultiUnknownSecretPair.Description persists the AWSCURRENT-spelled expression in its frame" \
  "$(jq_state "${PARENT_STATE}" '.resources.MultiUnknownSecretPair.properties.Description')" \
  "${REGION}/${ACCOUNT_ID}/${MULTI_EXPR_B}"
assert_eq "the LIVE MultiSwapSub tag embeds the resolved multi secret" \
  "$(aws ssm list-tags-for-resource --resource-type Parameter --resource-id "${PARENT_MULTIPAIR_PARAM}" \
    --region "${REGION}" --query "TagList[?Key=='MultiSwapSub'].Value | [0]" --output text)" \
  "${REGION}.${ACCOUNT_ID}:pw=${MULTI_PW_VALUE}"
assert_eq "the LIVE MultiSwapIf tag embeds the SAME resolved secret" \
  "$(aws ssm list-tags-for-resource --resource-type Parameter --resource-id "${PARENT_MULTIPAIR_PARAM}" \
    --region "${REGION}" --query "TagList[?Key=='MultiSwapIf'].Value | [0]" --output text)" \
  "${REGION}/${ACCOUNT_ID}/${MULTI_PW_VALUE}"
assert_eq "MultiUnknownSecretPair's MultiSwapSub tag persists the AWSCURRENT-spelled expression" \
  "$(jq_state "${PARENT_STATE}" '.resources.MultiUnknownSecretPair.properties.Tags.MultiSwapSub')" \
  "${REGION}.${ACCOUNT_ID}:pw=${MULTI_EXPR_B}"
assert_eq "MultiUnknownSecretPair's MultiSwapIf tag persists the DEFAULT-stage expression" \
  "$(jq_state "${PARENT_STATE}" '.resources.MultiUnknownSecretPair.properties.Tags.MultiSwapIf')" \
  "${REGION}/${ACCOUNT_ID}/${MULTI_EXPR_A}"

echo "==> #2291: two inherited Parameters resolving to ONE plaintext keep their OWN expressions"

assert_eq "the parent's nested-stack row keeps HandoffSecretA as its OWN expression" \
  "$(jq_state "${PARENT_STATE}" '.resources.Child.properties.Parameters.HandoffSecretA')" \
  "${HANDOFF_EXPR_A}"
assert_eq "the parent's nested-stack row keeps HandoffSecretB as its OWN expression" \
  "$(jq_state "${PARENT_STATE}" '.resources.Child.properties.Parameters.HandoffSecretB')" \
  "${HANDOFF_EXPR_B}"

LIVE_HANDOFF_VALUE=$(aws ssm get-parameter --name "${CHILD_HANDOFF_PARAM}" --region "${REGION}" \
  --query 'Parameter.Value' --output text)
LIVE_HANDOFF_DESC=$(aws ssm describe-parameters --region "${REGION}" \
  --parameter-filters "Key=Name,Values=${CHILD_HANDOFF_PARAM}" \
  --query 'Parameters[0].Description' --output text)
assert_eq "the LIVE handoff Value holds the resolved handoff secret" \
  "${LIVE_HANDOFF_VALUE}" "${HANDOFF_PW_VALUE}"
assert_eq "the LIVE handoff Description holds the SAME resolved handoff secret" \
  "${LIVE_HANDOFF_DESC}" "${HANDOFF_PW_VALUE}"

HANDOFF_VALUE_STATE="$(jq_state "${CHILD_STATE}" '.resources.HandoffPair.properties.Value')"
HANDOFF_DESC_STATE="$(jq_state "${CHILD_STATE}" '.resources.HandoffPair.properties.Description')"
if [ "${HANDOFF_VALUE_STATE}" = "${HANDOFF_DESC_STATE}" ]; then
  echo "FAIL: both inherited-parameter leaves persisted the SAME expression (collapse, issue #2291)" >&2
  exit 1
fi
assert_eq "HandoffPair.Value persists the DEFAULT-stage expression" \
  "${HANDOFF_VALUE_STATE}" "${HANDOFF_EXPR_A}"
assert_eq "HandoffPair.Description persists the AWSCURRENT-spelled expression" \
  "${HANDOFF_DESC_STATE}" "${HANDOFF_EXPR_B}"

HANDOFF_PLAINTEXT_HITS=$(printf '%s' "${HANDOFF_VALUE_STATE}${HANDOFF_DESC_STATE}" \
  | grep -c "${HANDOFF_PW_VALUE}" || true)
HANDOFF_EXPR_HITS=0
case "${HANDOFF_VALUE_STATE}" in *"{{resolve:secretsmanager:"*) HANDOFF_EXPR_HITS=$(( HANDOFF_EXPR_HITS + 1 ));; esac
case "${HANDOFF_DESC_STATE}" in *"{{resolve:secretsmanager:"*) HANDOFF_EXPR_HITS=$(( HANDOFF_EXPR_HITS + 1 ));; esac
if [ "${HANDOFF_PLAINTEXT_HITS}" -ne 0 ] || [ "${HANDOFF_EXPR_HITS}" -ne 2 ]; then
  echo "FAIL: expected 0 plaintext hits AND 2 expression hits across HandoffPair's two leaves" >&2
  echo "      plaintext hits: ${HANDOFF_PLAINTEXT_HITS}, expression hits: ${HANDOFF_EXPR_HITS}" >&2
  exit 1
fi
echo "    OK: 0 plaintext / 2 expressions, each inherited-parameter leaf on its own"

# HandoffSub must stay its own resource: the bag is keyed by plaintext, so consuming both
# parameters keeps only the last Ref.
echo "==> #2291 round 2: an EMBEDDING leaf over the losing parameter agrees with the diff side"
LIVE_HANDOFF_SUB=$(aws ssm get-parameter --name "${CHILD_HANDOFF_SUB_PARAM}" --region "${REGION}" \
  --query 'Parameter.Value' --output text)
assert_eq "the LIVE embedding leaf holds the RESOLVED connection string" \
  "${LIVE_HANDOFF_SUB}" "${HANDOFF_SUB_LIVE_EXPECTED}"
HANDOFF_SUB_STATE="$(jq_state "${CHILD_STATE}" '.resources.HandoffSub.properties.Value')"
if [ "${HANDOFF_SUB_STATE}" = "postgres://u:${HANDOFF_EXPR_B}@host" ]; then
  echo "FAIL: the embedding leaf persisted the SURVIVOR's expression (issue #2291 round 2)" >&2
  echo "      it must splice the LOSING parameter's own expression instead" >&2
  exit 1
fi
assert_eq "HandoffSub persists the LOSING parameter's OWN expression, spliced in" \
  "${HANDOFF_SUB_STATE}" "${HANDOFF_SUB_STATE_EXPECTED}"

echo "==> #2327: two LIST-typed inherited Parameters keep their OWN expressions"

assert_eq "the parent's nested-stack row keeps ListSecretA as its OWN expression" \
  "$(jq_state "${PARENT_STATE}" '.resources.Child.properties.Parameters.ListSecretA')" \
  "${LIST_EXPR_A}"
assert_eq "the parent's nested-stack row keeps ListSecretB as its OWN expression" \
  "$(jq_state "${PARENT_STATE}" '.resources.Child.properties.Parameters.ListSecretB')" \
  "${LIST_EXPR_B}"

LIVE_LIST_PATTERN=$(aws events describe-rule --name "${CHILD_LIST_RULE}" \
  --region "${REGION}" --query 'EventPattern' --output text)
assert_eq "the LIVE rule's listA matcher holds the resolved list secret" \
  "$(printf '%s' "${LIVE_LIST_PATTERN}" | jq -r '.detail.listA | join(",")')" "${LIST_PW_VALUE}"
assert_eq "the LIVE rule's listB matcher holds the SAME resolved list secret" \
  "$(printf '%s' "${LIVE_LIST_PATTERN}" | jq -r '.detail.listB | join(",")')" "${LIST_PW_VALUE}"

assert_eq "the persisted listA leaf is still an ARRAY" \
  "$(jq_state "${CHILD_STATE}" '.resources.ListPair.properties.EventPattern.detail.listA | type')" \
  "array"
assert_eq "the persisted listA leaf still has exactly one element" \
  "$(jq_state "${CHILD_STATE}" '.resources.ListPair.properties.EventPattern.detail.listA | length')" \
  "1"

LIST_A_STATE="$(jq_state "${CHILD_STATE}" '.resources.ListPair.properties.EventPattern.detail.listA | join(",")')"
LIST_B_STATE="$(jq_state "${CHILD_STATE}" '.resources.ListPair.properties.EventPattern.detail.listB | join(",")')"
if [ "${LIST_A_STATE}" = "${LIST_B_STATE}" ]; then
  echo "FAIL: both LIST-typed inherited-parameter leaves persisted the SAME expression (issue #2327)" >&2
  exit 1
fi
assert_eq "ListPair listA persists the DEFAULT-stage expression" "${LIST_A_STATE}" "${LIST_EXPR_A}"
assert_eq "ListPair listB persists the AWSCURRENT-spelled expression" "${LIST_B_STATE}" "${LIST_EXPR_B}"

assert_eq "the PUBLIC list-typed leaf survives VERBATIM" \
  "$(jq_state "${CHILD_STATE}" '.resources.ListPair.properties.EventPattern.detail.listPublic | join(",")')" \
  "${LIST_PUBLIC_VALUE}"
assert_eq "the literal source matcher survives VERBATIM" \
  "$(jq_state "${CHILD_STATE}" '.resources.ListPair.properties.EventPattern.source | join(",")')" \
  "cdkd.integ.nested-stack-secret"

echo "==> #2745: a sub-floor literal frame reaches the child as its framed expression"

SYNTH_TEMPLATE="cdk.out/${STACK}.template.json"
if [ ! -f "${SYNTH_TEMPLATE}" ]; then
  echo "FAIL: premise: ${SYNTH_TEMPLATE} is missing after the phase 1 deploy" >&2
  exit 1
fi
assert_eq "premise: the synthesized SubFloorPin is a LITERAL string (the spelling this arm covers)" \
  "$(jq -r '.Resources.Child.Properties.Parameters.SubFloorPin | type' "${SYNTH_TEMPLATE}")" "string"
assert_eq "premise: the synthesized SubFloorPin is the framed token" \
  "$(jq -r '.Resources.Child.Properties.Parameters.SubFloorPin' "${SYNTH_TEMPLATE}")" "${PIN_FRAMED_EXPR}"

assert_eq "the parent's nested-stack row keeps SubFloorPin as its FRAMED expression" \
  "$(jq_state "${PARENT_STATE}" '.resources.Child.properties.Parameters.SubFloorPin')" \
  "${PIN_FRAMED_EXPR}"

LIVE_PIN=$(aws ssm get-parameter --name "${CHILD_PIN_PARAM}" --region "${REGION}" \
  --query 'Parameter.Value' --output text)
assert_eq "the LIVE PinParam holds the framed resolved value" "${LIVE_PIN}" "${PIN_FRAMED_VALUE}"

PIN_STATE="$(jq_state "${CHILD_STATE}" '.resources.PinParam.properties.Value')"
if [ "${PIN_STATE}" = "${PIN_FRAMED_VALUE}" ]; then
  echo "FAIL: PinParam persisted the framed PLAINTEXT -- the sub-floor carry did not reach the child (issue #2745)" >&2
  exit 1
fi
PIN_TWIN_STATE="$(jq_state "${CHILD_STATE}" '.resources.PinTwinParam.properties.Value')"
if [ "${PIN_TWIN_STATE}" = "${PIN_FRAMED_EXPR}" ] || [ "${PIN_STATE}" = "${PIN_TWIN_FRAMED_EXPR}" ]; then
  echo "FAIL: a framed twin persisted the OTHER token's frame -- the per-name association did not reach the child (issue #3079)" >&2
  exit 1
fi
assert_eq "child PinParam persists the FRAMED expression" "${PIN_STATE}" "${PIN_FRAMED_EXPR}"
PIN_OBSERVED="$(jq_state "${CHILD_STATE}" '.resources.PinParam.observedProperties.Value // "<no readback>"')"
assert_eq "child PinParam's observedProperties readback holds the FRAMED expression" \
  "${PIN_OBSERVED}" "${PIN_FRAMED_EXPR}"
assert_eq "the child's ChildPinOutput persists the FRAMED expression" \
  "$(jq_state "${CHILD_STATE}" '.outputs.ChildPinOutput')" "${PIN_FRAMED_EXPR}"

echo "==> #3079: two tokens in one frame over one middle, each child leaf its own frame"
assert_eq "premise: the synthesized SubFloorPinTwin is the framed twin token" \
  "$(jq -r '.Resources.Child.Properties.Parameters.SubFloorPinTwin' "${SYNTH_TEMPLATE}")" \
  "${PIN_TWIN_FRAMED_EXPR}"
assert_eq "the parent's nested-stack row keeps SubFloorPinTwin as its OWN framed expression" \
  "$(jq_state "${PARENT_STATE}" '.resources.Child.properties.Parameters.SubFloorPinTwin')" \
  "${PIN_TWIN_FRAMED_EXPR}"
LIVE_PIN_TWIN=$(aws ssm get-parameter --name "${CHILD_PIN_TWIN_PARAM}" --region "${REGION}" \
  --query 'Parameter.Value' --output text)
assert_eq "the LIVE PinTwinParam holds the framed resolved value" "${LIVE_PIN_TWIN}" "${PIN_FRAMED_VALUE}"
if [ "${PIN_TWIN_STATE}" = "${PIN_FRAMED_VALUE}" ]; then
  echo "FAIL: PinTwinParam persisted the framed PLAINTEXT (issue #3079)" >&2
  exit 1
fi
assert_eq "child PinTwinParam persists ITS OWN framed expression" "${PIN_TWIN_STATE}" "${PIN_TWIN_FRAMED_EXPR}"
assert_eq "child PinTwinParam's observedProperties readback holds ITS OWN framed expression" \
  "$(jq_state "${CHILD_STATE}" '.resources.PinTwinParam.observedProperties.Value // "<no readback>"')" \
  "${PIN_TWIN_FRAMED_EXPR}"

echo "==> #3062: a sub-floor Fn::Join frame reaches the child as its framed expression"

assert_eq "premise: the synthesized SubFloorPinJoin is an OBJECT (the spelling this arm covers)" \
  "$(jq -r '.Resources.Child.Properties.Parameters.SubFloorPinJoin | type' "${SYNTH_TEMPLATE}")" "object"
assert_eq "premise: the synthesized SubFloorPinJoin is ONE secretsmanager token in a wholly literal frame, the account Ref inside it" \
  "$(jq -r '.Resources.Child.Properties.Parameters.SubFloorPinJoin["Fn::Join"] | (length == 2) and (.[0] == "") and (.[1] | length == 3) and (.[1][0] | type == "string" and startswith("port:{{resolve:secretsmanager:") and (ltrimstr("port:{{") | contains("{") or contains("}") | not)) and (.[1][1] == {"Ref": "AWS::AccountId"}) and (.[1][2] | type == "string" and startswith(":SecretString:") and endswith("}}") and (rtrimstr("}}") | contains("{") or contains("}") | not))' "${SYNTH_TEMPLATE}")" "true"

assert_eq "the parent's nested-stack row keeps SubFloorPinJoin as its FRAMED expression" \
  "$(jq_state "${PARENT_STATE}" '.resources.Child.properties.Parameters.SubFloorPinJoin')" \
  "${PIN_JOIN_FRAMED_EXPR}"
LIVE_PIN_JOIN=$(aws ssm get-parameter --name "${CHILD_PIN_JOIN_PARAM}" --region "${REGION}" \
  --query 'Parameter.Value' --output text)
assert_eq "the LIVE PinJoinParam holds the framed resolved value" "${LIVE_PIN_JOIN}" "${PIN_JOIN_FRAMED_VALUE}"

PIN_JOIN_STATE="$(jq_state "${CHILD_STATE}" '.resources.PinJoinParam.properties.Value')"
if [ "${PIN_JOIN_STATE}" = "${PIN_JOIN_FRAMED_VALUE}" ]; then
  echo "FAIL: PinJoinParam persisted the framed PLAINTEXT -- the object-spelled carry did not reach the child (issue #3062)" >&2
  exit 1
fi
assert_eq "child PinJoinParam persists the FRAMED expression" "${PIN_JOIN_STATE}" "${PIN_JOIN_FRAMED_EXPR}"
assert_eq "child PinJoinParam's observedProperties readback holds the FRAMED expression" \
  "$(jq_state "${CHILD_STATE}" '.resources.PinJoinParam.observedProperties.Value // "<no readback>"')" \
  "${PIN_JOIN_FRAMED_EXPR}"

echo "==> #3114: premises of the ssm-framed parameter arm"
assert_eq "premise: the synthesized SubFloorPinSsm is ONE ssm token in a literal frame, the account Ref inside it" \
  "$(jq -r '.Resources.Child.Properties.Parameters.SubFloorPinSsm | type == "object" and (.["Fn::Join"] | (length == 2) and (.[0] == "") and (.[1] | length == 3) and (.[1][0] | type == "string" and startswith("port:{{resolve:ssm:") and (ltrimstr("port:{{") | contains("{") or contains("}") | not)) and (.[1][1] == {"Ref": "AWS::AccountId"}) and (.[1][2] == "}}"))' "${SYNTH_TEMPLATE}")" "true"
CHILD_TEMPLATE_FILE="$(jq -r '.Resources.Child.Metadata["aws:asset:path"] // empty' "${SYNTH_TEMPLATE}")"
if [ -z "${CHILD_TEMPLATE_FILE}" ] || [ ! -f "cdk.out/${CHILD_TEMPLATE_FILE}" ]; then
  echo "FAIL: premise: the child's nested template was not found in cdk.out (got '${CHILD_TEMPLATE_FILE}')" >&2
  exit 1
fi
assert_eq "premise: the child consumes SubFloorPinSsm through its PinSsmNeverMatches condition only" \
  "$(jq -r '(.Conditions.PinSsmNeverMatches["Fn::Equals"][0]["Fn::Join"][1] == ["x-", {"Ref": "SubFloorPinSsm"}]) and ([.. | objects | select(.Ref? == "SubFloorPinSsm")] | length == 1) and ([.. | strings | select(contains("SubFloorPinSsm"))] | length == 1)' "cdk.out/${CHILD_TEMPLATE_FILE}")" "true"
assert_eq "the parent's nested-stack row keeps SubFloorPinSsm as its FRAMED expression" \
  "$(jq_state "${PARENT_STATE}" '.resources.Child.properties.Parameters.SubFloorPinSsm')" \
  "port:{{resolve:ssm:${PIN_SSM_PARAM_NAME}}}"

if grep -qE "${SECRET_STAGE_VALUE}|${SECURE_PW_VALUE}|${SHARED_PW_VALUE}|${HANDOFF_PW_VALUE}|${MIXED_PW_VALUE}|${SPANS_PW_VALUE}|${FALL_PW_VALUE}|${FALL_USER_VALUE}|${FALL2_PW_VALUE}|${FALL2_USER_VALUE}|${EMBED_PW_VALUE}|${MULTI_PW_VALUE}|${PIECE_HEAD_VALUE}|${PIECE_TAIL_VALUE}|${LIST_PW_VALUE}|${PIN_FRAMED_VALUE}|${PIN_JOIN_FRAMED_VALUE}|${PIN_SSM_FRAMED_VALUE}|${PIN_TAG_FRAMED_VALUE}|${PIN_TAG_JOIN_FRAMED_VALUE}" <<<"${PARENT_STATE}"; then
  echo "FAIL: the parent's state.json carries a resolved secret plaintext" >&2
  exit 1
fi
echo "    OK: no resolved plaintext in the parent's state.json"

echo "==> #6893: the row-tag frame reaches the child as its expression"
assert_eq "premise: the synthesized Child row's first tag is the literal frame" \
  "$(jq -c '.Resources.Child.Properties.Tags[0]' "${SYNTH_TEMPLATE}")" \
  "$(jq -cn --arg k "${PIN_TAG_KEY}" --arg v "${PIN_TAG_FRAMED_EXPR}" '{Key: $k, Value: $v}')"
assert_eq "premise: the synthesized Child row's second tag is an Fn::Join frame with the account Ref inside the token" \
  "$(jq -r --arg k "${PIN_TAG_JOIN_KEY}" '(.Resources.Child.Properties.Tags | length == 2) and (.Resources.Child.Properties.Tags[1].Key == $k) and (.Resources.Child.Properties.Tags[1].Value["Fn::Join"] | (.[0] == "") and (.[1] | length == 3) and (.[1][0] | startswith("tagj:{{resolve:secretsmanager:")) and (.[1][1] == {"Ref": "AWS::AccountId"}) and (.[1][2] == ":SecretString:pintagjoin::}}"))' "${SYNTH_TEMPLATE}")" "true"
assert_eq "the parent's nestedStackTags record holds the row tag as its FRAMED expression" \
  "$(jq_state "${PARENT_STATE}" '.nestedStackTags.Child["cdkd-pintag"] // "<absent>"')" \
  "${PIN_TAG_FRAMED_EXPR}"
PIN_TAG_STATE="$(jq_state "${CHILD_STATE}" '(.resources.PinParam.properties.Tags | if type == "array" then (map(select(.Key == "cdkd-pintag"))[0].Value) else .["cdkd-pintag"] end) // "<absent>"')"
if [ "${PIN_TAG_STATE}" = "${PIN_TAG_FRAMED_VALUE}" ]; then
  echo "FAIL: PinParam persisted the row tag's framed PLAINTEXT -- the row-tag carry did not reach the child (issue #6893)" >&2
  exit 1
fi
assert_eq "child PinParam persists the row tag as the FRAMED expression" "${PIN_TAG_STATE}" "${PIN_TAG_FRAMED_EXPR}"
PIN_TAG_JOIN_STATE="$(jq_state "${CHILD_STATE}" '(.resources.PinParam.properties.Tags | if type == "array" then (map(select(.Key == "cdkd-pintagjoin"))[0].Value) else .["cdkd-pintagjoin"] end) // "<absent>"')"
if [ "${PIN_TAG_JOIN_STATE}" = "${PIN_TAG_JOIN_FRAMED_VALUE}" ]; then
  echo "FAIL: PinParam persisted the Fn::Join row tag's framed PLAINTEXT (issue #6893)" >&2
  exit 1
fi
assert_eq "child PinParam persists the Fn::Join row tag as the FRAMED expression" "${PIN_TAG_JOIN_STATE}" "${PIN_TAG_JOIN_FRAMED_EXPR}"
LIVE_PIN_TAG=$(aws ssm list-tags-for-resource --resource-type Parameter --resource-id "${CHILD_PIN_PARAM}" \
  --region "${REGION}" --query "TagList[?Key=='${PIN_TAG_KEY}'].Value | [0]" --output text)
assert_eq "the LIVE PinParam carries the row tag's resolved value" "${LIVE_PIN_TAG}" "${PIN_TAG_FRAMED_VALUE}"
LIVE_PIN_TAG_JOIN=$(aws ssm list-tags-for-resource --resource-type Parameter --resource-id "${CHILD_PIN_PARAM}" \
  --region "${REGION}" --query "TagList[?Key=='${PIN_TAG_JOIN_KEY}'].Value | [0]" --output text)
assert_eq "the LIVE PinParam carries the Fn::Join row tag's resolved value" "${LIVE_PIN_TAG_JOIN}" "${PIN_TAG_JOIN_FRAMED_VALUE}"

# Description must precede Value in the template (resolution order), or the arm passes without the
# fix.
echo "==> #2320: an embedded and a whole-value leaf over one plaintext keep their own expressions"
assert_eq "premise: HandoffMixed's synthesized Description is an Fn::Sub over MixedSecretA, its Value a Ref to MixedSecretB" \
  "$(jq -c '.Resources.HandoffMixed.Properties | [.Description, .Value]' "cdk.out/${CHILD_TEMPLATE_FILE}")" \
  '[{"Fn::Sub":"x-${MixedSecretA}"},{"Ref":"MixedSecretB"}]'
assert_eq "premise: HandoffMixed's Description precedes its Value in the synthesized template" \
  "$(jq -r '.Resources.HandoffMixed.Properties | keys_unsorted | (index("Description") < index("Value"))' "cdk.out/${CHILD_TEMPLATE_FILE}")" \
  "true"
assert_eq "premise: the parent hands MixedSecretA / MixedSecretB down as two spellings of the mixed key" \
  "$(jq -c '.Resources.Child.Properties.Parameters | [.MixedSecretA, .MixedSecretB]' "${SYNTH_TEMPLATE}")" \
  "$(jq -cn --arg a "${MIXED_EXPR_A}" --arg b "${MIXED_EXPR_B}" '[$a, $b]')"
LIVE_MIXED_VALUE=$(aws ssm get-parameter --name "${CHILD_HANDOFF_MIXED_PARAM}" --region "${REGION}" \
  --query 'Parameter.Value' --output text)
LIVE_MIXED_DESC=$(aws ssm describe-parameters --region "${REGION}" \
  --parameter-filters "Key=Name,Values=${CHILD_HANDOFF_MIXED_PARAM}" \
  --query 'Parameters[0].Description' --output text)
assert_eq "the LIVE HandoffMixed Value holds the resolved mixed secret" \
  "${LIVE_MIXED_VALUE}" "${MIXED_PW_VALUE}"
assert_eq "the LIVE HandoffMixed Description holds the resolved mixed secret, embedded" \
  "${LIVE_MIXED_DESC}" "x-${MIXED_PW_VALUE}"
MIXED_DESC_STATE="$(jq_state "${CHILD_STATE}" '.resources.HandoffMixed.properties.Description')"
if [ "${MIXED_DESC_STATE}" = "x-${MIXED_EXPR_B}" ]; then
  echo "FAIL: HandoffMixed's embedded leaf persisted the SIBLING parameter's expression (issue #2320)" >&2
  exit 1
fi
assert_eq "HandoffMixed.Description persists MixedSecretA's OWN expression, embedded" \
  "${MIXED_DESC_STATE}" "x-${MIXED_EXPR_A}"
assert_eq "HandoffMixed.Value persists MixedSecretB's OWN expression" \
  "$(jq_state "${CHILD_STATE}" '.resources.HandoffMixed.properties.Value')" "${MIXED_EXPR_B}"

echo "==> #2349: an uncertifiable {Ref} leaf persists what the diff side binds"
FALL_DESC_EXPECTED="postgres://${FALL_USER_EXPR}:${FALL_EXPR_A}@host"
# The child and parent must resolve these Refs in opposite orders, or the arm passes without the
# fix.
assert_eq "premise: FallthroughPair's synthesized Description is a Ref to FallConnA, its Value a Ref to FallSecretB" \
  "$(jq -c '.Resources.FallthroughPair.Properties | [.Description, .Value]' "cdk.out/${CHILD_TEMPLATE_FILE}")" \
  '[{"Ref":"FallConnA"},{"Ref":"FallSecretB"}]'
assert_eq "premise: FallthroughPair's Description precedes its Value in the synthesized template" \
  "$(jq -r '.Resources.FallthroughPair.Properties | keys_unsorted | (index("Description") < index("Value"))' "cdk.out/${CHILD_TEMPLATE_FILE}")" \
  "true"
assert_eq "premise: the parent hands FallSecretB BEFORE FallConnA, so FallConnA's password token resolves last" \
  "$(jq -r '.Resources.Child.Properties.Parameters | keys_unsorted | (index("FallSecretB") < index("FallConnA"))' "${SYNTH_TEMPLATE}")" \
  "true"
assert_eq "premise: the parent hands FallConnA / FallSecretB down as a two-token connection string and a whole token" \
  "$(jq -c '.Resources.Child.Properties.Parameters | [.FallConnA, .FallSecretB]' "${SYNTH_TEMPLATE}")" \
  "$(jq -cn --arg a "postgres://${FALL_USER_EXPR}:${FALL_EXPR_A}@host" --arg b "${FALL_EXPR_B}" '[$a, $b]')"
LIVE_FALL_VALUE=$(aws ssm get-parameter --name "${CHILD_FALLTHROUGH_PARAM}" --region "${REGION}" \
  --query 'Parameter.Value' --output text)
LIVE_FALL_DESC=$(aws ssm describe-parameters --region "${REGION}" \
  --parameter-filters "Key=Name,Values=${CHILD_FALLTHROUGH_PARAM}" \
  --query 'Parameters[0].Description' --output text)
assert_eq "the LIVE FallthroughPair Value holds the resolved fall secret" \
  "${LIVE_FALL_VALUE}" "${FALL_PW_VALUE}"
assert_eq "the LIVE FallthroughPair Description holds the resolved connection string" \
  "${LIVE_FALL_DESC}" "postgres://${FALL_USER_VALUE}:${FALL_PW_VALUE}@host"
FALL_DESC_STATE="$(jq_state "${CHILD_STATE}" '.resources.FallthroughPair.properties.Description')"
if [ "${FALL_DESC_STATE}" = "postgres://${FALL_USER_EXPR}:${FALL_EXPR_B}@host" ]; then
  echo "FAIL: FallthroughPair's uncertifiable leaf persisted the resource slot's expression, not the diff side's (issue #2349)" >&2
  exit 1
fi
assert_eq "FallthroughPair.Description persists the expression the diff side binds" \
  "${FALL_DESC_STATE}" "${FALL_DESC_EXPECTED}"
assert_eq "FallthroughPair.Value persists FallSecretB's OWN expression" \
  "$(jq_state "${CHILD_STATE}" '.resources.FallthroughPair.properties.Value')" "${FALL_EXPR_B}"

echo "==> #4973: the child's Outputs read FallSecretB2 beside AWS::Region and AWS::AccountId"
assert_eq "premise: ChildFallPseudoOutput's synthesized Value is an Fn::Join of AWS::Region, AWS::AccountId and FallSecretB2" \
  "$(jq -c '.Outputs.ChildFallPseudoOutput.Value' "cdk.out/${CHILD_TEMPLATE_FILE}")" \
  '{"Fn::Join":["",[{"Ref":"AWS::Region"},".",{"Ref":"AWS::AccountId"},".",{"Ref":"FallSecretB2"}]]}'
FALL4973_CONN_OUTPUT="$(jq_state "${CHILD_STATE}" '.outputs.ChildFallConnOutput')"
if [ "${FALL4973_CONN_OUTPUT}" = "postgres://${FALL2_USER_EXPR}:${FALL2_EXPR_B}@host" ]; then
  echo "FAIL: ChildFallConnOutput persisted the survivor's spelling (fall2:AWSCURRENT:), so FallConnA2's literal was withdrawn for the child: the Outputs placeholder parse held ChildFallPseudoOutput's AWS::Region and AWS::AccountId unknown (issue #4973)" >&2
  exit 1
fi
assert_eq "ChildFallPseudoOutput persists the pseudo values and FallSecretB2's OWN expression" \
  "$(jq_state "${CHILD_STATE}" '.outputs.ChildFallPseudoOutput')" "${REGION}.${ACCOUNT_ID}.${FALL2_EXPR_B}"
case "$(jq_state "${CHILD_STATE}" '.outputs.ChildFallPseudoOutput')" in
  *"${FALL2_PW_VALUE}"*)
    echo "FAIL: ChildFallPseudoOutput holds the resolved fall2 plaintext (issue #4973)" >&2
    exit 1
    ;;
esac

# Mirrors PARTITION_TABLE in src/utils/aws-partition.ts.
case "${REGION}" in
  cn-*) FALL4962_PARTITION="aws-cn" ;;
  us-gov-*) FALL4962_PARTITION="aws-us-gov" ;;
  us-iso-*) FALL4962_PARTITION="aws-iso" ;;
  us-isob-*) FALL4962_PARTITION="aws-iso-b" ;;
  us-isof-*) FALL4962_PARTITION="aws-iso-f" ;;
  eu-isoe-*) FALL4962_PARTITION="aws-iso-e" ;;
  eusc-*) FALL4962_PARTITION="aws-eusc" ;;
  *) FALL4962_PARTITION="aws" ;;
esac
echo "==> #4962/#4975: FallConnA2 read through an Fn::Sub naming AWS::Region, AWS::Partition and AWS::AccountId inside Fn::Select"
assert_eq "premise: FallthroughPseudoSub's synthesized Description is a Select over a Split of an Fn::Sub naming three pseudo parameters, its Value a Ref to FallSecretB2" \
  "$(jq -c '.Resources.FallthroughPseudoSub.Properties | [.Description, .Value]' "cdk.out/${CHILD_TEMPLATE_FILE}")" \
  '[{"Fn::Select":[0,{"Fn::Split":["@",{"Fn::Sub":"${AWS::Region}.${AWS::Partition}.${AWS::AccountId}.${FallConnA2}"}]}]},{"Ref":"FallSecretB2"}]'
assert_eq "the LIVE FallthroughPseudoSub Description holds the region, the partition, the account and the resolved text before the @" \
  "$(aws ssm describe-parameters --region "${REGION}" \
    --parameter-filters "Key=Name,Values=${CHILD_FALLTHROUGH_PSEUDO_SUB_PARAM}" \
    --query 'Parameters[0].Description' --output text)" \
  "${REGION}.${FALL4962_PARTITION}.${ACCOUNT_ID}.postgres://${FALL2_USER_VALUE}:${FALL2_PW_VALUE}"
FALL4962_STATE="$(jq_state "${CHILD_STATE}" '.resources.FallthroughPseudoSub.properties.Description')"
case "${FALL4962_STATE}" in
  *"${FALL2_EXPR_B}"*)
    echo "FAIL: FallthroughPseudoSub persisted the survivor's spelling (fall2:AWSCURRENT:), so FallConnA2's literal was withdrawn for the child: the re-read did not bind AWS::AccountId (issue #4975) or AWS::Region / AWS::Partition (issue #4962)" >&2
    exit 1 ;;
esac
assert_eq "FallthroughPseudoSub.Description persists the pseudo values and the literal's own tokens" \
  "${FALL4962_STATE}" "${REGION}.${FALL4962_PARTITION}.${ACCOUNT_ID}.postgres://${FALL2_USER_EXPR}:${FALL2_EXPR_A}"
assert_eq "FallthroughPseudoSub.Value persists FallSecretB2's OWN expression" \
  "$(jq_state "${CHILD_STATE}" '.resources.FallthroughPseudoSub.properties.Value')" "${FALL2_EXPR_B}"

echo "==> #4954: FallConnA2 read through an Fn::If the leaf cannot name, an Fn::If over an attribute, and lists that drop some elements"
assert_eq "premise: FallthroughIfTwoWays's synthesized Description is an Fn::If between FallSecretB2 and a piece of FallConnA2, its Value a Ref to FallSecretB2" \
  "$(jq -c '.Resources.FallthroughIfTwoWays.Properties | [.Description, .Value]' "cdk.out/${CHILD_TEMPLATE_FILE}")" \
  '[{"Fn::If":["Fall4919Off",{"Ref":"FallSecretB2"},{"Fn::Select":[0,{"Fn::Split":["@",{"Fn::Select":[2,{"Fn::Split":[":",{"Ref":"FallConnA2"}]}]}]}]}]},{"Ref":"FallSecretB2"}]'
assert_eq "premise: FallthroughIfAttribute's synthesized Description is an Fn::If between a Select of FallConnA2 and an attribute" \
  "$(jq -c '.Resources.FallthroughIfAttribute.Properties | [.Description, .Value]' "cdk.out/${CHILD_TEMPLATE_FILE}")" \
  '[{"Fn::If":["Fall4919On",{"Fn::Select":[0,{"Fn::Split":["@",{"Ref":"FallConnA2"}]}]},{"Fn::GetAtt":["FallthroughShrinkTwo","Arn"]}]},{"Ref":"FallSecretB2"}]'
assert_eq "premise: FallthroughShrinkTwo's synthesized matchers hold two droppable elements, and one beside an Fn::Base64" \
  "$(jq -c '.Resources.FallthroughShrinkTwo.Properties | [.EventPattern.detail, .Description]' "cdk.out/${CHILD_TEMPLATE_FILE}")" \
  '[{"twoIfs":[{"Fn::If":["Fall4919On","kept4954",{"Ref":"AWS::NoValue"}]},{"Fn::If":["Fall4919Off","never",{"Ref":"AWS::NoValue"}]},{"Ref":"FallConnA2"}],"unclassified":[{"Fn::If":["Fall4919Off","never",{"Ref":"AWS::NoValue"}]},{"Fn::Base64":"x4954"},{"Ref":"FallConnA2"}]},{"Ref":"FallSecretB2"}]'
FALL4954_CONN_VALUE="postgres://${FALL2_USER_VALUE}:${FALL2_PW_VALUE}@host"
assert_eq "the LIVE FallthroughIfTwoWays Description holds the resolved piece of FallConnA2" \
  "$(aws ssm describe-parameters --region "${REGION}" \
    --parameter-filters "Key=Name,Values=${CHILD_FALLTHROUGH_IF_TWO_WAYS_PARAM}" \
    --query 'Parameters[0].Description' --output text)" "${FALL2_PW_VALUE}"
assert_eq "the LIVE FallthroughIfAttribute Description holds the resolved text before the @" \
  "$(aws ssm describe-parameters --region "${REGION}" \
    --parameter-filters "Key=Name,Values=${CHILD_FALLTHROUGH_IF_ATTR_PARAM}" \
    --query 'Parameters[0].Description' --output text)" "postgres://${FALL2_USER_VALUE}:${FALL2_PW_VALUE}"
LIVE_SHRINK_TWO_DETAIL=$(aws events describe-rule --name "${CHILD_FALL_SHRINK_TWO_RULE}" \
  --region "${REGION}" --query 'EventPattern' --output text | jq -c '.detail | [.twoIfs, .unclassified]')
assert_eq "the LIVE FallthroughShrinkTwo matchers hold the resolved FallConnA2, each false Fn::If dropped" \
  "${LIVE_SHRINK_TWO_DETAIL}" "$(jq -cn --arg c "${FALL4954_CONN_VALUE}" '[["kept4954", $c], ["eDQ5NTQ=", $c]]')"
FALL4954_TWO_WAYS_STATE="$(jq_state "${CHILD_STATE}" '.resources.FallthroughIfTwoWays.properties.Description')"
FALL4954_ATTR_STATE="$(jq_state "${CHILD_STATE}" '.resources.FallthroughIfAttribute.properties.Description')"
FALL4954_SHRINK_STATE="$(jq_state "${CHILD_STATE}" '.resources.FallthroughShrinkTwo.properties.EventPattern.detail | [.twoIfs, .unclassified] | tojson')"
FALL4954_WITHDRAWN=""
for arm in "FallthroughIfTwoWays=${FALL4954_TWO_WAYS_STATE}" "FallthroughIfAttribute=${FALL4954_ATTR_STATE}" \
           "FallthroughShrinkTwo=${FALL4954_SHRINK_STATE}"; do
  case "${arm#*=}" in
    *"${FALL2_EXPR_B}"*) FALL4954_WITHDRAWN="${FALL4954_WITHDRAWN} ${arm%%=*}" ;;
  esac
done
if [ -n "${FALL4954_WITHDRAWN}" ]; then
  echo "FAIL: #4954 arm(s)${FALL4954_WITHDRAWN} persisted the survivor's spelling (fall2:AWSCURRENT:), so FallConnA2's literal was withdrawn for the child (issue #4954)" >&2
  exit 1
fi
assert_eq "FallthroughIfTwoWays.Description persists the taken branch's token, the literal's own" \
  "${FALL4954_TWO_WAYS_STATE}" "${FALL2_EXPR_A}"
assert_eq "FallthroughIfAttribute.Description persists the literal's own tokens" \
  "${FALL4954_ATTR_STATE}" "postgres://${FALL2_USER_EXPR}:${FALL2_EXPR_A}"
assert_eq "FallthroughShrinkTwo's matchers persist the literal's own tokens" \
  "${FALL4954_SHRINK_STATE}" \
  "$(jq -rn --arg c "postgres://${FALL2_USER_EXPR}:${FALL2_EXPR_A}@host" '[["kept4954", $c], ["eDQ5NTQ=", $c]] | tojson')"
for id in FallthroughIfTwoWays FallthroughIfAttribute; do
  assert_eq "${id}.Value persists FallSecretB2's OWN expression" \
    "$(jq_state "${CHILD_STATE}" ".resources.${id}.properties.Value")" "${FALL2_EXPR_B}"
done
assert_eq "FallthroughShrinkTwo.Description persists FallSecretB2's OWN expression" \
  "$(jq_state "${CHILD_STATE}" '.resources.FallthroughShrinkTwo.properties.Description')" "${FALL2_EXPR_B}"

echo "==> #4919: FallConnA2 read through Fn::If, Fn::Sub in Fn::Select and a shrinkable list beside FallSecretB2"
assert_eq "premise: FallthroughIfReversed's synthesized Description is an Fn::If over a Select of FallConnA2, its Value a Ref to FallSecretB2" \
  "$(jq -c '.Resources.FallthroughIfReversed.Properties | [.Description, .Value]' "cdk.out/${CHILD_TEMPLATE_FILE}")" \
  '[{"Fn::If":["Fall4919On",{"Fn::Select":[0,{"Fn::Split":["@",{"Ref":"FallConnA2"}]}]},"none"]},{"Ref":"FallSecretB2"}]'
assert_eq "premise: FallthroughSubSelectReversed's synthesized Description is an Fn::Sub of FallConnA2 inside Fn::Select" \
  "$(jq -c '.Resources.FallthroughSubSelectReversed.Properties | [.Description, .Value]' "cdk.out/${CHILD_TEMPLATE_FILE}")" \
  '[{"Fn::Select":[0,[{"Fn::Sub":"${FallConnA2}"}]]},{"Ref":"FallSecretB2"}]'
assert_eq "premise: FallthroughShrinkRule's synthesized matchers are lists an Fn::If element can shrink, its Description a Ref to FallSecretB2" \
  "$(jq -c '.Resources.FallthroughShrinkRule.Properties | [.EventPattern.detail, .Description]' "cdk.out/${CHILD_TEMPLATE_FILE}")" \
  '[{"dropped":[{"Fn::If":["Fall4919Off","never",{"Ref":"AWS::NoValue"}]},{"Ref":"FallConnA2"}],"kept":[{"Fn::If":["Fall4919On",{"Ref":"FallConnA2"},{"Ref":"AWS::NoValue"}]}]},{"Ref":"FallSecretB2"}]'
FALL2_CONN_VALUE="postgres://${FALL2_USER_VALUE}:${FALL2_PW_VALUE}@host"
assert_eq "the LIVE FallthroughIfReversed Description holds the resolved text before the @" \
  "$(aws ssm describe-parameters --region "${REGION}" \
    --parameter-filters "Key=Name,Values=${CHILD_FALLTHROUGH_IF_REV_PARAM}" \
    --query 'Parameters[0].Description' --output text)" "postgres://${FALL2_USER_VALUE}:${FALL2_PW_VALUE}"
assert_eq "the LIVE FallthroughSubSelectReversed Description holds the resolved FallConnA2" \
  "$(aws ssm describe-parameters --region "${REGION}" \
    --parameter-filters "Key=Name,Values=${CHILD_FALLTHROUGH_SUBSEL_REV_PARAM}" \
    --query 'Parameters[0].Description' --output text)" "${FALL2_CONN_VALUE}"
LIVE_SHRINK_DETAIL=$(aws events describe-rule --name "${CHILD_FALL_SHRINK_RULE}" \
  --region "${REGION}" --query 'EventPattern' --output text | jq -c '.detail | [.dropped, .kept]')
assert_eq "the LIVE FallthroughShrinkRule matchers hold the resolved FallConnA2, the false Fn::If dropped" \
  "${LIVE_SHRINK_DETAIL}" "$(jq -cn --arg c "${FALL2_CONN_VALUE}" '[[$c], [$c]]')"
FALL2_IF_STATE="$(jq_state "${CHILD_STATE}" '.resources.FallthroughIfReversed.properties.Description')"
FALL2_SUBSEL_STATE="$(jq_state "${CHILD_STATE}" '.resources.FallthroughSubSelectReversed.properties.Description')"
FALL2_SHRINK_STATE="$(jq_state "${CHILD_STATE}" '.resources.FallthroughShrinkRule.properties.EventPattern.detail | [.dropped, .kept] | tojson')"
case "${FALL2_IF_STATE}|${FALL2_SUBSEL_STATE}|${FALL2_SHRINK_STATE}" in
  *"${FALL2_EXPR_B}"*)
    echo "FAIL: a #4919 arm persisted the survivor's spelling (fall2:AWSCURRENT:), so FallConnA2's literal was withdrawn for the child (issue #4919)" >&2
    exit 1
    ;;
esac
assert_eq "FallthroughIfReversed.Description persists the literal's own tokens" \
  "${FALL2_IF_STATE}" "postgres://${FALL2_USER_EXPR}:${FALL2_EXPR_A}"
assert_eq "FallthroughSubSelectReversed.Description persists the literal's own tokens" \
  "${FALL2_SUBSEL_STATE}" "postgres://${FALL2_USER_EXPR}:${FALL2_EXPR_A}@host"
assert_eq "FallthroughShrinkRule's matchers persist the literal's own tokens" \
  "${FALL2_SHRINK_STATE}" \
  "$(jq -rn --arg c "postgres://${FALL2_USER_EXPR}:${FALL2_EXPR_A}@host" '[[$c], [$c]] | tojson')"
for id in FallthroughIfReversed FallthroughSubSelectReversed; do
  assert_eq "${id}.Value persists FallSecretB2's OWN expression" \
    "$(jq_state "${CHILD_STATE}" ".resources.${id}.properties.Value")" "${FALL2_EXPR_B}"
done
assert_eq "FallthroughShrinkRule.Description persists FallSecretB2's OWN expression" \
  "$(jq_state "${CHILD_STATE}" '.resources.FallthroughShrinkRule.properties.Description')" "${FALL2_EXPR_B}"

echo "==> #4913: the child's Outputs read FallConnA2 (bare and through Fn::Select) beside FallSecretB2"
assert_eq "premise: the child's synthesized fall2 Outputs are a Ref to FallConnA2, a Select over a Split of it, and a Ref to FallSecretB2" \
  "$(jq -c '.Outputs | [.ChildFallConnOutput.Value, .ChildFallSelectOutput.Value, .ChildFallSecretOutput.Value]' "cdk.out/${CHILD_TEMPLATE_FILE}")" \
  '[{"Ref":"FallConnA2"},{"Fn::Select":[0,{"Fn::Split":["@",{"Ref":"FallConnA2"}]}]},{"Ref":"FallSecretB2"}]'
FALL2_CONN_OUTPUT="$(jq_state "${CHILD_STATE}" '.outputs.ChildFallConnOutput')"
FALL2_SELECT_OUTPUT="$(jq_state "${CHILD_STATE}" '.outputs.ChildFallSelectOutput')"
if [ "${FALL2_CONN_OUTPUT}" = "postgres://${FALL2_USER_EXPR}:${FALL2_EXPR_B}@host" ] ||
  [ "${FALL2_SELECT_OUTPUT}" = "postgres://${FALL2_USER_EXPR}:${FALL2_EXPR_B}" ]; then
  echo "FAIL: the child's Outputs persisted the survivor's spelling for FallConnA2, so its literal was withdrawn for the child (issue #4913)" >&2
  exit 1
fi
assert_eq "ChildFallConnOutput persists the literal's own tokens" \
  "${FALL2_CONN_OUTPUT}" "postgres://${FALL2_USER_EXPR}:${FALL2_EXPR_A}@host"
assert_eq "ChildFallSelectOutput persists the piece before the @ in the literal's own tokens" \
  "${FALL2_SELECT_OUTPUT}" "postgres://${FALL2_USER_EXPR}:${FALL2_EXPR_A}"
assert_eq "ChildFallSecretOutput persists FallSecretB2's OWN expression" \
  "$(jq_state "${CHILD_STATE}" '.outputs.ChildFallSecretOutput')" "${FALL2_EXPR_B}"
FALL2_OUTPUTS_JSON="$(jq_state "${CHILD_STATE}" '.outputs | {ChildFallConnOutput, ChildFallSelectOutput, ChildFallSecretOutput} | tojson')"
case "${FALL2_OUTPUTS_JSON}" in
  *"${FALL2_PW_VALUE}"* | *"${FALL2_USER_VALUE}"*)
    echo "FAIL: the child's fall2 Outputs hold a resolved fall2 plaintext (issue #4913)" >&2
    exit 1
    ;;
esac

echo "==> #4731: one resource reading FallConnA2 through Fn::Select beside FallSecretB2"
assert_eq "premise: FallthroughMixedReversed's synthesized Description is a Select over a Split of FallConnA2, its Value a Ref to FallSecretB2" \
  "$(jq -c '.Resources.FallthroughMixedReversed.Properties | [.Description, .Value]' "cdk.out/${CHILD_TEMPLATE_FILE}")" \
  '[{"Fn::Select":[0,{"Fn::Split":["@",{"Ref":"FallConnA2"}]}]},{"Ref":"FallSecretB2"}]'
LIVE_FALL2_MIXED_DESC=$(aws ssm describe-parameters --region "${REGION}" \
  --parameter-filters "Key=Name,Values=${CHILD_FALLTHROUGH_MIXED_REV_PARAM}" \
  --query 'Parameters[0].Description' --output text)
assert_eq "the LIVE FallthroughMixedReversed Description holds the resolved text before the @" \
  "${LIVE_FALL2_MIXED_DESC}" "postgres://${FALL2_USER_VALUE}:${FALL2_PW_VALUE}"
assert_eq "the LIVE FallthroughMixedReversed Value holds the resolved fall2 secret" \
  "$(aws ssm get-parameter --name "${CHILD_FALLTHROUGH_MIXED_REV_PARAM}" --region "${REGION}" \
    --query 'Parameter.Value' --output text)" "${FALL2_PW_VALUE}"
FALL2_MIXED_STATE="$(jq_state "${CHILD_STATE}" '.resources.FallthroughMixedReversed.properties.Description')"
if [ "${FALL2_MIXED_STATE}" = "postgres://${FALL2_USER_EXPR}:${FALL2_EXPR_B}" ]; then
  echo "FAIL: FallthroughMixedReversed.Description persisted the survivor's spelling, so FallConnA2's literal was withdrawn for the child (issue #4731)" >&2
  exit 1
fi
assert_eq "FallthroughMixedReversed.Description persists the literal's own tokens" \
  "${FALL2_MIXED_STATE}" "postgres://${FALL2_USER_EXPR}:${FALL2_EXPR_A}"
assert_eq "FallthroughMixedReversed.Value persists FallSecretB2's OWN expression" \
  "$(jq_state "${CHILD_STATE}" '.resources.FallthroughMixedReversed.properties.Value')" "${FALL2_EXPR_B}"

echo "==> #4914 / #4929: FallthroughColonReversed splits FallConnA2 on ':'"
assert_eq "premise: FallthroughColonReversed's Description selects piece 1 and its Value joins every piece of FallConnA2 split on ':'" \
  "$(jq -c '.Resources.FallthroughColonReversed.Properties | [.Description, .Value]' "cdk.out/${CHILD_TEMPLATE_FILE}")" \
  '[{"Fn::Select":[1,{"Fn::Split":[":",{"Ref":"FallConnA2"}]}]},{"Fn::Join":["|",{"Fn::Split":[":",{"Ref":"FallConnA2"}]}]}]'
assert_eq "premise: the parent row passes FallConnA2 as a literal of {{resolve:...}} tokens (its real pass resolves them)" \
  "$(jq -r '.Resources.Child.Properties.Parameters.FallConnA2' "${SYNTH_TEMPLATE}")" \
  "postgres://${FALL2_USER_EXPR}:${FALL2_EXPR_A}@host"
assert_eq "the LIVE FallthroughColonReversed Description holds the resolved piece 1" \
  "$(aws ssm describe-parameters --region "${REGION}" \
    --parameter-filters "Key=Name,Values=${CHILD_FALLTHROUGH_COLON_REV_PARAM}" \
    --query 'Parameters[0].Description' --output text)" "//${FALL2_USER_VALUE}"
assert_eq "the LIVE FallthroughColonReversed Value holds the resolved pieces joined" \
  "$(aws ssm get-parameter --name "${CHILD_FALLTHROUGH_COLON_REV_PARAM}" --region "${REGION}" \
    --query 'Parameter.Value' --output text)" "postgres|//${FALL2_USER_VALUE}|${FALL2_PW_VALUE}@host"
assert_eq "FallthroughColonReversed.Description persists the piece with the user token whole" \
  "$(jq_state "${CHILD_STATE}" '.resources.FallthroughColonReversed.properties.Description')" \
  "//${FALL2_USER_EXPR}"
assert_eq "FallthroughColonReversed.Value persists every piece with its token whole" \
  "$(jq_state "${CHILD_STATE}" '.resources.FallthroughColonReversed.properties.Value')" \
  "postgres|//${FALL2_USER_EXPR}|${FALL2_EXPR_A}@host"

echo "==> #4644: a two-token literal parameter keeps its own spelling in the reversed parent order"
FALL2_SPELLING="postgres://${FALL2_USER_EXPR}:${FALL2_EXPR_A}@host"
FALL2_SURVIVOR_SPELLING="postgres://${FALL2_USER_EXPR}:${FALL2_EXPR_B}@host"
assert_eq "premise: FallthroughPairReversed's synthesized Description is a Ref to FallConnA2, its Value a Ref to FallSecretB2" \
  "$(jq -c '.Resources.FallthroughPairReversed.Properties | [.Description, .Value]' "cdk.out/${CHILD_TEMPLATE_FILE}")" \
  '[{"Ref":"FallConnA2"},{"Ref":"FallSecretB2"}]'
assert_eq "premise: the parent hands FallConnA2 BEFORE FallSecretB2, so FallSecretB2's token resolves last" \
  "$(jq -r '.Resources.Child.Properties.Parameters | keys_unsorted | (index("FallConnA2") < index("FallSecretB2"))' "${SYNTH_TEMPLATE}")" \
  "true"
assert_eq "premise: the parent hands FallConnA2 / FallSecretB2 down as a two-token literal and a whole token" \
  "$(jq -c '.Resources.Child.Properties.Parameters | [.FallConnA2, .FallSecretB2]' "${SYNTH_TEMPLATE}")" \
  "$(jq -cn --arg a "${FALL2_SPELLING}" --arg b "${FALL2_EXPR_B}" '[$a, $b]')"
LIVE_FALL2_VALUE=$(aws ssm get-parameter --name "${CHILD_FALLTHROUGH_REV_PARAM}" --region "${REGION}" \
  --query 'Parameter.Value' --output text)
LIVE_FALL2_DESC=$(aws ssm describe-parameters --region "${REGION}" \
  --parameter-filters "Key=Name,Values=${CHILD_FALLTHROUGH_REV_PARAM}" \
  --query 'Parameters[0].Description' --output text)
assert_eq "the LIVE FallthroughPairReversed Value holds the resolved fall2 secret" \
  "${LIVE_FALL2_VALUE}" "${FALL2_PW_VALUE}"
assert_eq "the LIVE FallthroughPairReversed Description holds the resolved connection string" \
  "${LIVE_FALL2_DESC}" "postgres://${FALL2_USER_VALUE}:${FALL2_PW_VALUE}@host"
FALL2_PARENT_ROW="$(jq_state "${PARENT_STATE}" '.resources.Child.properties.Parameters.FallConnA2')"
FALL2_DESC_STATE="$(jq_state "${CHILD_STATE}" '.resources.FallthroughPairReversed.properties.Description')"
if [ "${FALL2_PARENT_ROW}" = "${FALL2_SURVIVOR_SPELLING}" ] || [ "${FALL2_DESC_STATE}" = "${FALL2_SURVIVOR_SPELLING}" ]; then
  echo "FAIL: the two-token FallConnA2 persisted the parent survivor's spelling, not its own literal (issue #4644)" >&2
  exit 1
fi
assert_eq "the parent's Child.Parameters.FallConnA2 persists its own literal spelling" \
  "${FALL2_PARENT_ROW}" "${FALL2_SPELLING}"
assert_eq "the parent's Child.Parameters.FallSecretB2 persists its own token" \
  "$(jq_state "${PARENT_STATE}" '.resources.Child.properties.Parameters.FallSecretB2')" "${FALL2_EXPR_B}"
assert_eq "FallthroughPairReversed.Description persists the parameter's literal spelling" \
  "${FALL2_DESC_STATE}" "${FALL2_SPELLING}"
assert_eq "FallthroughPairReversed.Value persists FallSecretB2's OWN expression" \
  "$(jq_state "${CHILD_STATE}" '.resources.FallthroughPairReversed.properties.Value')" "${FALL2_EXPR_B}"
assert_eq "premise: FallthroughEmbedReversed's synthesized Description embeds a Ref to FallConnA2" \
  "$(jq -c '.Resources.FallthroughEmbedReversed.Properties.Description' "cdk.out/${CHILD_TEMPLATE_FILE}")" \
  '{"Fn::Join":["",["x-",{"Ref":"FallConnA2"}]]}'
LIVE_FALL2_EMBED_DESC=$(aws ssm describe-parameters --region "${REGION}" \
  --parameter-filters "Key=Name,Values=${CHILD_FALLTHROUGH_EMBED_REV_PARAM}" \
  --query 'Parameters[0].Description' --output text)
assert_eq "the LIVE FallthroughEmbedReversed Description holds the resolved connection string inside its own text" \
  "${LIVE_FALL2_EMBED_DESC}" "x-postgres://${FALL2_USER_VALUE}:${FALL2_PW_VALUE}@host"
FALL2_EMBED_STATE="$(jq_state "${CHILD_STATE}" '.resources.FallthroughEmbedReversed.properties.Description')"
if [ "${FALL2_EMBED_STATE}" = "x-${FALL2_SURVIVOR_SPELLING}" ]; then
  echo "FAIL: the EMBEDDING FallthroughEmbedReversed.Description persisted the survivor's spelling (issue #4644)" >&2
  exit 1
fi
assert_eq "FallthroughEmbedReversed.Description persists the parameter's literal spelling inside its own text" \
  "${FALL2_EMBED_STATE}" "x-${FALL2_SPELLING}"
assert_eq "premise: FallthroughSelectReversed's synthesized Description is a Select over a Split of FallConnA2" \
  "$(jq -c '.Resources.FallthroughSelectReversed.Properties.Description' "cdk.out/${CHILD_TEMPLATE_FILE}")" \
  '{"Fn::Select":[0,{"Fn::Split":["@",{"Ref":"FallConnA2"}]}]}'
LIVE_FALL2_SELECT_DESC=$(aws ssm describe-parameters --region "${REGION}" \
  --parameter-filters "Key=Name,Values=${CHILD_FALLTHROUGH_SELECT_REV_PARAM}" \
  --query 'Parameters[0].Description' --output text)
assert_eq "the LIVE FallthroughSelectReversed Description holds the resolved text before the @" \
  "${LIVE_FALL2_SELECT_DESC}" "postgres://${FALL2_USER_VALUE}:${FALL2_PW_VALUE}"
FALL2_SELECT_STATE="$(jq_state "${CHILD_STATE}" '.resources.FallthroughSelectReversed.properties.Description')"
if [ "${FALL2_SELECT_STATE}" = "postgres://${FALL2_USER_EXPR}:${FALL2_EXPR_B}" ]; then
  echo "FAIL: the Select/Split FallthroughSelectReversed.Description persisted the survivor's spelling (issue #4644)" >&2
  exit 1
fi
assert_eq "FallthroughSelectReversed.Description persists the literal's own tokens" \
  "${FALL2_SELECT_STATE}" "postgres://${FALL2_USER_EXPR}:${FALL2_EXPR_A}"

echo "==> #4446: embedding leaves positioned by the resolver's parameter spans"
assert_eq "premise: HandoffSpans' synthesized Description joins TWO pseudo parameters around SpanSecretA and a string-selected Fn::If part, its Value a Ref to SpanSecretB" \
  "$(jq -c '.Resources.HandoffSpans.Properties | [.Description, .Value]' "cdk.out/${CHILD_TEMPLATE_FILE}")" \
  '[{"Fn::Join":["",["postgres://",{"Ref":"AWS::Region"},":",{"Ref":"SpanSecretA"},{"Fn::If":["SpansOn","-prod",""]},"@",{"Ref":"AWS::StackName"}]]},{"Ref":"SpanSecretB"}]'
assert_eq "premise: HandoffSpansIf's synthesized Description is an Fn::If selecting an Fn::Sub over SpanSecretA" \
  "$(jq -c '.Resources.HandoffSpansIf.Properties | [.Description, .Value]' "cdk.out/${CHILD_TEMPLATE_FILE}")" \
  '[{"Fn::If":["SpansOn",{"Fn::Sub":"x-${SpanSecretA}"},"none"]},{"Ref":"SpanSecretB"}]'
for r in HandoffSpans HandoffSpansIf; do
  assert_eq "premise: ${r}'s Description precedes its Value in the synthesized template" \
    "$(jq -r --arg r "${r}" '.Resources[$r].Properties | keys_unsorted | (index("Description") < index("Value"))' "cdk.out/${CHILD_TEMPLATE_FILE}")" \
    "true"
done
assert_eq "premise: the parent hands SpanSecretA / SpanSecretB down as two spellings of the spans key" \
  "$(jq -c '.Resources.Child.Properties.Parameters | [.SpanSecretA, .SpanSecretB]' "${SYNTH_TEMPLATE}")" \
  "$(jq -cn --arg a "${SPANS_EXPR_A}" --arg b "${SPANS_EXPR_B}" '[$a, $b]')"
live_desc() {
  aws ssm describe-parameters --region "${REGION}" \
    --parameter-filters "Key=Name,Values=$1" --query 'Parameters[0].Description' --output text
}
for p in "${CHILD_HANDOFF_SPANS_PARAM}" "${CHILD_HANDOFF_SPANS_IF_PARAM}"; do
  assert_eq "the LIVE ${p} Value holds the resolved spans secret" \
    "$(aws ssm get-parameter --name "${p}" --region "${REGION}" --query 'Parameter.Value' --output text)" \
    "${SPANS_PW_VALUE}"
done
LIVE_SPANS_DESC="$(live_desc "${CHILD_HANDOFF_SPANS_PARAM}")"
SPANS_STACK_PART="${LIVE_SPANS_DESC#"postgres://${REGION}:${SPANS_PW_VALUE}-prod@"}"
if [ "${SPANS_STACK_PART}" = "${LIVE_SPANS_DESC}" ] || [ -z "${SPANS_STACK_PART}" ] \
  || grep -qF "${SPANS_PW_VALUE}" <<<"${SPANS_STACK_PART}"; then
  echo "FAIL: the LIVE HandoffSpans Description is not postgres://<region>:<spans secret>-prod@<stack name>" >&2
  exit 1
fi
echo "    OK: the LIVE HandoffSpans Description embeds the resolved spans secret between the two pseudo parameters"
assert_eq "the LIVE HandoffSpansIf Description holds the resolved spans secret, embedded" \
  "$(live_desc "${CHILD_HANDOFF_SPANS_IF_PARAM}")" "x-${SPANS_PW_VALUE}"
SPANS_DESC_EXPECTED="postgres://${REGION}:${SPANS_EXPR_A}-prod@${SPANS_STACK_PART}"
assert_spans_state() {
  local state="$1" when="$2" desc desc_if r
  desc="$(jq_state "${state}" '.resources.HandoffSpans.properties.Description')"
  desc_if="$(jq_state "${state}" '.resources.HandoffSpansIf.properties.Description')"
  if [ "${desc}" = "postgres://${REGION}:${SPANS_EXPR_B}-prod@${SPANS_STACK_PART}" ]; then
    echo "FAIL: ${when}: HandoffSpans' two-unknown leaf persisted the SIBLING parameter's expression (issue #4446)" >&2
    exit 1
  fi
  if [ "${desc_if}" = "x-${SPANS_EXPR_B}" ]; then
    echo "FAIL: ${when}: HandoffSpansIf's Fn::If leaf persisted the SIBLING parameter's expression (issue #4446)" >&2
    exit 1
  fi
  assert_eq "${when}: HandoffSpans.Description persists SpanSecretA's OWN expression between the two pseudo parameters" \
    "${desc}" "${SPANS_DESC_EXPECTED}"
  assert_eq "${when}: HandoffSpansIf.Description persists SpanSecretA's OWN expression" \
    "${desc_if}" "x-${SPANS_EXPR_A}"
  for r in HandoffSpans HandoffSpansIf; do
    assert_eq "${when}: ${r}.Value persists SpanSecretB's OWN expression" \
      "$(jq_state "${state}" ".resources.${r}.properties.Value")" "${SPANS_EXPR_B}"
  done
}
assert_spans_state "${CHILD_STATE}" "after CREATE"

echo "==> Phase 2: a freshly-deployed tree reports NO change"
set +e
DIFF_OUT="$(node "${LOCAL_DIST}" diff "${STACK}" --recursive --fail --verbose \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1)"
DIFF_RC=$?
set -e
if grep -qF "] FallthroughColonReversed (" <<<"${DIFF_OUT}"; then
  echo "FAIL: 'cdkd diff --recursive' reports a change on FallthroughColonReversed, which nothing changed: it split a parent-resolved {{resolve:...}} token on ':' (issue #4929)" >&2
  diag_output "${DIFF_OUT}"
  exit 1
fi
if [ "${DIFF_RC}" -ne 0 ]; then
  echo "FAIL: 'cdkd diff --recursive --fail' exited ${DIFF_RC} on an unchanged tree (expected 0)" >&2
  diag_output "${DIFF_OUT}"
  exit 1
fi
echo "    OK: cdkd diff --recursive --fail exited 0"
if grep -qE "${SECRET_STAGE_VALUE}|${SECURE_PW_VALUE}|${SHARED_PW_VALUE}|${HANDOFF_PW_VALUE}|${MIXED_PW_VALUE}|${SPANS_PW_VALUE}|${FALL_PW_VALUE}|${FALL_USER_VALUE}|${FALL2_PW_VALUE}|${FALL2_USER_VALUE}|${EMBED_PW_VALUE}|${MULTI_PW_VALUE}|${PIECE_HEAD_VALUE}|${PIECE_TAIL_VALUE}|${PIN_FRAMED_VALUE}|${PIN_JOIN_FRAMED_VALUE}|${PIN_SSM_FRAMED_VALUE}|${PIN_TAG_FRAMED_VALUE}|${PIN_TAG_JOIN_FRAMED_VALUE}" <<<"${DIFF_OUT}"; then
  echo "FAIL: the diff output printed a resolved secret plaintext" >&2
  exit 1
fi
echo "    OK: the diff printed no resolved plaintext"
scan_7077_arm "phase 2 diff --recursive" "${DIFF_OUT}" diff

echo "==> Phase 2b: a second deploy is a no-op and does not rewrite the redaction"
set +e
DEPLOY_OUT_2B="$(node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --verbose --yes 2>&1)"
DEPLOY_RC_2B=$?
set -e
if [ "${DEPLOY_RC_2B}" -ne 0 ]; then
  echo "FAIL: phase 2b deploy exited ${DEPLOY_RC_2B}" >&2
  diag_output "${DEPLOY_OUT_2B}"
  exit 1
fi
# No scan_verbose_output here: a no-op redeploy runs no child engine, so its expected lines never
# print.
if grep -qE "${SECRET_STAGE_VALUE}|${SECURE_PW_VALUE}|${SHARED_PW_VALUE}|${HANDOFF_PW_VALUE}|${MIXED_PW_VALUE}|${SPANS_PW_VALUE}|${FALL_PW_VALUE}|${FALL_USER_VALUE}|${FALL2_PW_VALUE}|${FALL2_USER_VALUE}|${EMBED_PW_VALUE}|${MULTI_PW_VALUE}|${PIECE_HEAD_VALUE}|${PIECE_TAIL_VALUE}|${PIN_FRAMED_VALUE}|${PIN_JOIN_FRAMED_VALUE}|${PIN_SSM_FRAMED_VALUE}|${PIN_TAG_FRAMED_VALUE}|${PIN_TAG_JOIN_FRAMED_VALUE}" <<<"${DEPLOY_OUT_2B}"; then
  echo "FAIL: phase 2b redeploy: --verbose printed a resolved secret plaintext" >&2
  exit 1
fi
scan_7077_arm "phase 2b same-value redeploy" "${DEPLOY_OUT_2B}" no-change

CHILD_STATE2="$(aws s3 cp "s3://${STATE_BUCKET}/${CHILD_KEY}" - --region "${REGION}")"
assert_eq "child StageParam is STILL the expression after a second deploy" \
  "$(jq_state "${CHILD_STATE2}" '.resources.StageParam.properties.Value')" "${STAGE_EXPR}"
assert_eq "child UnrelatedParam is STILL verbatim after a second deploy" \
  "$(jq_state "${CHILD_STATE2}" '.resources.UnrelatedParam.properties.Value')" "${UNRELATED_LITERAL}"
assert_child_state_carries_no_plaintext "after the second deploy" "${CHILD_STATE2}"

set +e
DIFF_OUT2="$(node "${LOCAL_DIST}" diff "${STACK}" --recursive --fail \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1)"
DIFF_RC2=$?
set -e
if [ "${DIFF_RC2}" -ne 0 ]; then
  echo "FAIL: 'cdkd diff --recursive --fail' exited ${DIFF_RC2} after the second deploy (expected 0)" >&2
  diag_output "${DIFF_OUT2}"
  exit 1
fi
echo "    OK: still no change after a second deploy"

echo "==> Phase 2c: a genuine CHILD change drives NestedStackProvider.update"
CHILD_STAGE_DESC_UPDATED="cdkd nested-stack-secret integ - child consumer of the secretsmanager parameter (updated)"
set +e
UPDATE_OUT="$(CDKD_TEST_UPDATE=child-property node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --verbose \
  --yes 2>&1)"
UPDATE_RC=$?
set -e
if [ "${UPDATE_RC}" -ne 0 ]; then
  echo "FAIL: phase 2c deploy exited ${UPDATE_RC}" >&2
  diag_output "${UPDATE_OUT}"
  exit 1
fi
scan_7077_arm "phase 2c child update" "${UPDATE_OUT}" child

LIVE_STAGE_DESC=$(aws ssm describe-parameters --region "${REGION}" \
  --parameter-filters "Key=Name,Values=${CHILD_STAGE_PARAM}" \
  --query 'Parameters[0].Description' --output text)
assert_eq "the child's StageParam description was UPDATED (so the update arm ran)" \
  "${LIVE_STAGE_DESC}" "${CHILD_STAGE_DESC_UPDATED}"

if ! grep -q "Updating nested stack ${CHILD_STACK}" <<<"${UPDATE_OUT}"; then
  echo "FAIL: AWS shows the child WAS updated, but the deploy log has no" >&2
  echo "      'Updating nested stack ${CHILD_STACK}' line -- NestedStackProvider's" >&2
  echo "      wording drifted, so this fixture can no longer see which arm ran" >&2
  exit 1
fi
echo "    OK: the parent provisioned Child through NestedStackProvider.update"

scan_verbose_output "phase 2c deploy" "${UPDATE_OUT}"

CHILD_STATE3="$(aws s3 cp "s3://${STATE_BUCKET}/${CHILD_KEY}" - --region "${REGION}")"
PARENT_STATE3="$(aws s3 cp "s3://${STATE_BUCKET}/${PARENT_KEY}" - --region "${REGION}")"
assert_eq "child StageParam is the EXPRESSION after an UPDATE-driven redeploy" \
  "$(jq_state "${CHILD_STATE3}" '.resources.StageParam.properties.Value')" "${STAGE_EXPR}"
assert_eq "child SecureParam is the EXPRESSION after an UPDATE-driven redeploy" \
  "$(jq_state "${CHILD_STATE3}" '.resources.SecureParam.properties.Value')" "${SECURE_EXPR}"
assert_eq "child UnrelatedParam is STILL verbatim after an UPDATE-driven redeploy" \
  "$(jq_state "${CHILD_STATE3}" '.resources.UnrelatedParam.properties.Value')" "${UNRELATED_LITERAL}"
assert_child_state_carries_no_plaintext "after the UPDATE-driven redeploy" "${CHILD_STATE3}"

echo "==> #2291: the UPDATE call site records the same per-parameter expressions"
LIVE_HANDOFF_PATTERN=$(aws ssm describe-parameters --region "${REGION}" \
  --parameter-filters "Key=Name,Values=${CHILD_HANDOFF_PARAM}" \
  --query 'Parameters[0].AllowedPattern' --output text)
assert_eq "the child's HandoffPair was UPDATED (so the update arm re-resolved it)" \
  "${LIVE_HANDOFF_PATTERN}" '^.*$'
HANDOFF_VALUE_STATE3="$(jq_state "${CHILD_STATE3}" '.resources.HandoffPair.properties.Value')"
HANDOFF_DESC_STATE3="$(jq_state "${CHILD_STATE3}" '.resources.HandoffPair.properties.Description')"
if [ "${HANDOFF_VALUE_STATE3}" = "${HANDOFF_DESC_STATE3}" ]; then
  echo "FAIL: the UPDATE arm collapsed both inherited-parameter leaves (issue #2291)" >&2
  exit 1
fi
assert_eq "HandoffPair.Value is STILL its own expression after the UPDATE" \
  "${HANDOFF_VALUE_STATE3}" "${HANDOFF_EXPR_A}"
assert_eq "HandoffPair.Description is STILL its own expression after the UPDATE" \
  "${HANDOFF_DESC_STATE3}" "${HANDOFF_EXPR_B}"
LIVE_LIST_DESC=$(aws events describe-rule --name "${CHILD_LIST_RULE}" \
  --region "${REGION}" --query 'Description' --output text)
assert_eq "the child's ListPair was UPDATED (so the update arm re-resolved it)" \
  "${LIVE_LIST_DESC}" \
  "cdkd nested-stack-secret integ - #2327 list-typed inherited parameter pair (updated)"
LIST_A_STATE3="$(jq_state "${CHILD_STATE3}" '.resources.ListPair.properties.EventPattern.detail.listA | join(",")')"
LIST_B_STATE3="$(jq_state "${CHILD_STATE3}" '.resources.ListPair.properties.EventPattern.detail.listB | join(",")')"
if [ "${LIST_A_STATE3}" = "${LIST_B_STATE3}" ]; then
  echo "FAIL: the UPDATE arm collapsed both LIST-typed inherited-parameter leaves (issue #2327)" >&2
  exit 1
fi
assert_eq "ListPair listA is STILL its own expression after the UPDATE" \
  "${LIST_A_STATE3}" "${LIST_EXPR_A}"
assert_eq "ListPair listB is STILL its own expression after the UPDATE" \
  "${LIST_B_STATE3}" "${LIST_EXPR_B}"
assert_eq "the PUBLIC list-typed leaf is STILL verbatim after the UPDATE" \
  "$(jq_state "${CHILD_STATE3}" '.resources.ListPair.properties.EventPattern.detail.listPublic | join(",")')" \
  "${LIST_PUBLIC_VALUE}"
assert_eq "HandoffSub is STILL the losing parameter's own expression after the UPDATE" \
  "$(jq_state "${CHILD_STATE3}" '.resources.HandoffSub.properties.Value')" \
  "${HANDOFF_SUB_STATE_EXPECTED}"
LIVE_MIXED_PATTERN=$(aws ssm describe-parameters --region "${REGION}" \
  --parameter-filters "Key=Name,Values=${CHILD_HANDOFF_MIXED_PARAM}" \
  --query 'Parameters[0].AllowedPattern' --output text)
assert_eq "the child's HandoffMixed was UPDATED (so the update arm re-resolved it)" \
  "${LIVE_MIXED_PATTERN}" '^.*$'
assert_eq "HandoffMixed's record was RE-PERSISTED by that UPDATE (it carries the new AllowedPattern)" \
  "$(jq_state "${CHILD_STATE3}" '.resources.HandoffMixed.properties.AllowedPattern')" '^.*$'
MIXED_DESC_STATE3="$(jq_state "${CHILD_STATE3}" '.resources.HandoffMixed.properties.Description')"
if [ "${MIXED_DESC_STATE3}" = "x-${MIXED_EXPR_B}" ]; then
  echo "FAIL: after the UPDATE, HandoffMixed's embedded leaf persisted the SIBLING parameter's expression (issue #2320)" >&2
  exit 1
fi
assert_eq "HandoffMixed.Description is MixedSecretA's own expression after the UPDATE re-resolved it" \
  "${MIXED_DESC_STATE3}" "x-${MIXED_EXPR_A}"
assert_eq "HandoffMixed.Value is MixedSecretB's own expression after the UPDATE re-resolved it" \
  "$(jq_state "${CHILD_STATE3}" '.resources.HandoffMixed.properties.Value')" "${MIXED_EXPR_B}"
for p in "${CHILD_HANDOFF_SPANS_PARAM}" "${CHILD_HANDOFF_SPANS_IF_PARAM}"; do
  assert_eq "the child's ${p} was UPDATED (so the update arm re-resolved it)" \
    "$(aws ssm describe-parameters --region "${REGION}" \
      --parameter-filters "Key=Name,Values=${p}" --query 'Parameters[0].AllowedPattern' --output text)" \
    '^.*$'
done
for r in HandoffSpans HandoffSpansIf; do
  assert_eq "${r}'s record was RE-PERSISTED by that UPDATE (it carries the new AllowedPattern)" \
    "$(jq_state "${CHILD_STATE3}" ".resources.${r}.properties.AllowedPattern")" '^.*$'
done
assert_spans_state "${CHILD_STATE3}" "after the UPDATE"
LIVE_PIN_DESC=$(aws ssm describe-parameters --region "${REGION}" \
  --parameter-filters "Key=Name,Values=${CHILD_PIN_PARAM}" \
  --query 'Parameters[0].Description' --output text)
assert_eq "the child's PinParam was UPDATED (so the update arm re-resolved it)" \
  "${LIVE_PIN_DESC}" "cdkd nested-stack-secret integ - #2745 sub-floor framed parameter (updated)"
PIN_STATE3="$(jq_state "${CHILD_STATE3}" '.resources.PinParam.properties.Value')"
if [ "${PIN_STATE3}" = "${PIN_FRAMED_VALUE}" ]; then
  echo "FAIL: the UPDATE arm re-persisted PinParam's framed PLAINTEXT (issue #2745)" >&2
  exit 1
fi
assert_eq "PinParam is STILL the framed expression after the UPDATE" "${PIN_STATE3}" "${PIN_FRAMED_EXPR}"
assert_eq "PinTwinParam is STILL its own framed expression after the UPDATE" \
  "$(jq_state "${CHILD_STATE3}" '.resources.PinTwinParam.properties.Value')" "${PIN_TWIN_FRAMED_EXPR}"
LIVE_PIN_JOIN_DESC=$(aws ssm describe-parameters --region "${REGION}" \
  --parameter-filters "Key=Name,Values=${CHILD_PIN_JOIN_PARAM}" \
  --query 'Parameters[0].Description' --output text)
assert_eq "the child's PinJoinParam was UPDATED (so the update arm re-resolved it)" \
  "${LIVE_PIN_JOIN_DESC}" "cdkd nested-stack-secret integ - #3062 sub-floor Fn::Join framed parameter (updated)"
PIN_JOIN_STATE3="$(jq_state "${CHILD_STATE3}" '.resources.PinJoinParam.properties.Value')"
if [ "${PIN_JOIN_STATE3}" = "${PIN_JOIN_FRAMED_VALUE}" ]; then
  echo "FAIL: the UPDATE arm re-persisted PinJoinParam's framed PLAINTEXT (issue #3062)" >&2
  exit 1
fi
assert_eq "PinJoinParam is STILL the framed expression after the UPDATE" "${PIN_JOIN_STATE3}" "${PIN_JOIN_FRAMED_EXPR}"
if grep -qE "${SECRET_STAGE_VALUE}|${SECURE_PW_VALUE}|${SHARED_PW_VALUE}|${HANDOFF_PW_VALUE}|${MIXED_PW_VALUE}|${SPANS_PW_VALUE}|${FALL_PW_VALUE}|${FALL_USER_VALUE}|${FALL2_PW_VALUE}|${FALL2_USER_VALUE}|${EMBED_PW_VALUE}|${MULTI_PW_VALUE}|${PIECE_HEAD_VALUE}|${PIECE_TAIL_VALUE}|${PIN_FRAMED_VALUE}|${PIN_JOIN_FRAMED_VALUE}|${PIN_SSM_FRAMED_VALUE}|${PIN_TAG_FRAMED_VALUE}|${PIN_TAG_JOIN_FRAMED_VALUE}" <<<"${PARENT_STATE3}"; then
  echo "FAIL: the parent's state.json carries a resolved secret plaintext after the update" >&2
  exit 1
fi
echo "    OK: no resolved plaintext in the parent's state.json after the update"

LIVE_STAGE3=$(aws ssm get-parameter --name "${CHILD_STAGE_PARAM}" --region "${REGION}" \
  --query 'Parameter.Value' --output text)
assert_eq "the LIVE child stage parameter still holds the resolved secret" \
  "${LIVE_STAGE3}" "${SECRET_STAGE_VALUE}"

set +e
DIFF_OUT3="$(CDKD_TEST_UPDATE=child-property node "${LOCAL_DIST}" diff "${STACK}" --recursive --fail \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" 2>&1)"
DIFF_RC3=$?
set -e
if [ "${DIFF_RC3}" -ne 0 ]; then
  echo "FAIL: 'cdkd diff --recursive --fail' exited ${DIFF_RC3} after the update (expected 0)" >&2
  diag_output "${DIFF_OUT3}"
  exit 1
fi
echo "    OK: the updated tree also converges"

echo "==> Phase 2d: #4914, FallConnA2 split on ':' is not planned as a change by a child redeploy"
DEPLOY_2D_OUT=""
deploy_2d() { # deploy_2d <CDKD_TEST_UPDATE> <label> [scan] -- sets DEPLOY_2D_OUT
  local rc
  set +e
  DEPLOY_2D_OUT="$(CDKD_TEST_UPDATE="$1" node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --verbose --yes 2>&1)"
  rc=$?
  set -e
  if [ "${rc}" -ne 0 ]; then
    echo "FAIL: phase 2d deploy (${2}) exited ${rc}" >&2
    diag_output "${DEPLOY_2D_OUT}"
    exit 1
  fi
  "${3:-scan_verbose_output}" "phase 2d deploy (${2})" "${DEPLOY_2D_OUT}"
}
colon_version() {
  aws ssm get-parameter --name "${CHILD_FALLTHROUGH_COLON_REV_PARAM}" --region "${REGION}" \
    --query 'Parameter.Version' --output text
}
colon_touch_desc() {
  aws ssm describe-parameters --region "${REGION}" \
    --parameter-filters "Key=Name,Values=${CHILD_COLON_TOUCH_PARAM}" \
    --query 'Parameters[0].Description' --output text
}
COLON_VERSION_BEFORE="$(colon_version)"
[ -n "${COLON_VERSION_BEFORE}" ] || { echo "FAIL: could not read FallthroughColonReversed's SSM version" >&2; exit 1; }

deploy_2d "child-property,colon-touch" "change only ColonTouch"
# DescribeParameters lags a successful update, so the description read retries.
if ! grep -qF "UPDATE: ColonTouch (" <<<"${DEPLOY_2D_OUT}"; then
  echo "FAIL: the child's plan has no 'UPDATE: ColonTouch (' line, so the check below proves nothing (log format drifted, or the child did not diff)" >&2
  exit 1
fi
COLON_TOUCH_EXPECTED="cdkd nested-stack-secret integ - #4914 touch (updated)"
COLON_TOUCH_DESC=""
for _ in $(seq 1 12); do
  COLON_TOUCH_DESC="$(colon_touch_desc)"
  [ "${COLON_TOUCH_DESC}" = "${COLON_TOUCH_EXPECTED}" ] && break
  sleep 5
done
assert_eq "ColonTouch's description was UPDATED (so the child engine ran)" \
  "${COLON_TOUCH_DESC}" "${COLON_TOUCH_EXPECTED}"
if grep -qF "UPDATE: FallthroughColonReversed (" <<<"${DEPLOY_2D_OUT}"; then
  echo "FAIL: the child's plan carries an UPDATE for FallthroughColonReversed, which nothing changed: the diff side split a {{resolve:...}} token on ':' (issue #4914)" >&2
  exit 1
fi
echo "    OK: the child's plan carries no row for FallthroughColonReversed"
for id in FallthroughIfReversed FallthroughSubSelectReversed FallthroughShrinkRule; do
  if grep -qF "UPDATE: ${id} (" <<<"${DEPLOY_2D_OUT}"; then
    echo "FAIL: the child's plan carries an UPDATE for ${id}, which nothing changed: its persisted spelling disagrees with the diff side (issue #4919)" >&2
    exit 1
  fi
done
echo "    OK: the child's plan carries no row for the #4919 arms"
for id in FallthroughIfTwoWays FallthroughIfAttribute FallthroughShrinkTwo; do
  if grep -qF "UPDATE: ${id} (" <<<"${DEPLOY_2D_OUT}"; then
    echo "FAIL: the child's plan carries an UPDATE for ${id}, which nothing changed: its persisted spelling disagrees with the diff side (issue #4954)" >&2
    exit 1
  fi
done
echo "    OK: the child's plan carries no row for the #4954 arms"
if grep -qF "UPDATE: FallthroughPseudoSub (" <<<"${DEPLOY_2D_OUT}"; then
  echo "FAIL: the child's plan carries an UPDATE for FallthroughPseudoSub, which nothing changed: its persisted spelling disagrees with the diff side (issues #4962, #4975)" >&2
  exit 1
fi
echo "    OK: the child's plan carries no row for the #4962 arm"
COLON_VERSION_AFTER="$(colon_version)"
if [ "${COLON_VERSION_AFTER}" != "${COLON_VERSION_BEFORE}" ]; then
  echo "FAIL: FallthroughColonReversed was UPDATED by a child redeploy that changed nothing of it (SSM version ${COLON_VERSION_BEFORE} -> ${COLON_VERSION_AFTER}): the diff side split a {{resolve:...}} token on ':' (issue #4914)" >&2
  exit 1
fi
echo "    OK: FallthroughColonReversed kept SSM version ${COLON_VERSION_AFTER} across the child redeploy"
assert_child_state_carries_no_plaintext "after the #4914 arm's child redeploy" \
  "$(aws s3 cp "s3://${STATE_BUCKET}/${CHILD_KEY}" - --region "${REGION}")"

echo "==> Phase 2e: #9160, a parent resource that reads a piece the child cut is edited, then rolled back"
piece_live() {
  aws ssm get-parameter --name "${PARENT_PIECE_PARAM}" --region "${REGION}" \
    --query "Parameter.$1" --output text
}
# DescribeParameters lags a successful update, so the description read retries.
piece_assert() { # piece_assert <label> <description>
  local desc="" state
  assert_eq "$1: PieceReader holds the real piece" "$(piece_live Value)" "${PIECE_TAIL_VALUE}"
  for _ in $(seq 1 12); do
    desc="$(aws ssm describe-parameters --region "${REGION}" \
      --parameter-filters "Key=Name,Values=${PARENT_PIECE_PARAM}" \
      --query 'Parameters[0].Description' --output text)" || return 1
    [ "${desc}" = "$2" ] && break
    sleep 5
  done
  assert_eq "$1: PieceReader's description" "${desc}" "$2"
  state="$(aws s3 cp "s3://${STATE_BUCKET}/${PARENT_KEY}" - --region "${REGION}")" || return 1
  if grep -qF -e "${PIECE_HEAD_VALUE}" -e "${PIECE_TAIL_VALUE}" <<<"${state}"; then
    echo "FAIL: $1: the parent's state.json carries the resolved piece (issue #9160)" >&2
    exit 1
  fi
  assert_eq "$1: the parent records the piece masked" \
    "$(jq_state "${state}" '.resources.PieceReader.properties.Value')" '***'
  assert_child_state_carries_no_plaintext "$1" \
    "$(aws s3 cp "s3://${STATE_BUCKET}/${CHILD_KEY}" - --region "${REGION}")"
}
PIECE_BASE_MODE="child-property,colon-touch"
piece_assert "before the edit" "steady"
PIECE_COLON_VERSION="$(colon_version)"
deploy_2d "${PIECE_BASE_MODE},piece-edit" "edit only PieceReader" scan_parent_only_output
piece_assert "after the edit" "edited"
if [[ "${DEPLOY_2D_OUT}" != *"UPDATE: PieceReader ("* ]]; then
  echo "FAIL: premise: the plan has no 'UPDATE: PieceReader (' line (issue #9160)" >&2
  exit 1
fi
if grep -F "UPDATE: " <<<"${DEPLOY_2D_OUT}" | grep -vF 'UPDATE: PieceReader (' | grep -q .; then
  echo "FAIL: the edit of a reader of a nested output planned an update of another resource (issue #9160)" >&2
  exit 1
fi
assert_eq "the child's resources kept their versions" "$(colon_version)" "${PIECE_COLON_VERSION}"

PIECE_VERSION="$(piece_live Version)"
set +e
PIECE_OUT="$(CDKD_TEST_UPDATE="${PIECE_BASE_MODE},piece-edit" node "${LOCAL_DIST}" deploy "${STACK}"   --state-bucket "${STATE_BUCKET}" --region "${REGION}" --verbose --yes 2>&1)"
PIECE_RC=$?
set -e
if [ "${PIECE_RC}" -ne 0 ]; then
  echo "FAIL: the unchanged redeploy exited ${PIECE_RC} (issue #9160)" >&2
  diag_output "${PIECE_OUT}"
  exit 1
fi
scan_7077_arm "phase 2e unchanged redeploy" "${PIECE_OUT}" no-change
assert_eq "an unchanged redeploy does not send PieceReader" "$(piece_live Version)" "${PIECE_VERSION}"

set +e
PIECE_OUT="$(CDKD_TEST_UPDATE="${PIECE_BASE_MODE},piece-fail" node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --verbose --yes 2>&1)"
PIECE_RC=$?
set -e
if [ "${PIECE_RC}" -eq 0 ]; then
  echo "FAIL: premise: the deploy with an invalid SQS queue exited 0 (issue #9160)" >&2
  exit 1
fi
scan_parent_only_output "phase 2e failing deploy" "${PIECE_OUT}"
if [[ "${PIECE_OUT}" != *"Updating PieceReader"* ]] || [ "$(piece_live Version)" = "${PIECE_VERSION}" ]; then
  echo "FAIL: premise: the failing deploy never updated PieceReader (issue #9160)" >&2
  diag_output "${PIECE_OUT}"
  exit 1
fi
if grep -qE 'Cannot (roll|revert) ' <<<"${PIECE_OUT}"; then
  echo "FAIL: the rollback refused a resource (issue #9160)" >&2
  diag_output "${PIECE_OUT}"
  exit 1
fi
if ! grep -qE 'PieceReader restored successfully' <<<"${PIECE_OUT}"; then
  echo "FAIL: the rollback did not restore PieceReader (issue #9160)" >&2
  diag_output "${PIECE_OUT}"
  exit 1
fi
piece_assert "after the rolled-back deploy" "edited"

echo "==> Phase 2f: #9160, the property that holds the piece is itself changed by a deploy that fails"
PIECE_VERSION="$(piece_live Version)"
set +e
PIECE_OUT="$(CDKD_TEST_UPDATE="${PIECE_BASE_MODE},piece-moved,piece-fail" node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --verbose --yes 2>&1)"
PIECE_RC=$?
set -e
if [ "${PIECE_RC}" -eq 0 ]; then
  echo "FAIL: premise: the deploy with an invalid SQS queue exited 0 (issue #9160)" >&2
  exit 1
fi
scan_parent_only_output "phase 2f failing deploy" "${PIECE_OUT}"
if [ "$(piece_live Version)" = "${PIECE_VERSION}" ]; then
  echo "FAIL: premise: the failing deploy never updated PieceReader (issue #9160)" >&2
  diag_output "${PIECE_OUT}"
  exit 1
fi
if [ "$(piece_live Value)" != "${PIECE_TAIL_VALUE}" ] ||
  ! grep -qF 'PieceReader restored successfully' <<<"${PIECE_OUT}"; then
  echo "FAIL: the rollback did not send the earlier piece again (issue #9160)" >&2
  diag_output "${PIECE_OUT}"
  exit 1
fi
deploy_2d "${PIECE_BASE_MODE},piece-edit" "the earlier template after the rollback" scan_parent_only_output
piece_assert "after deploying the earlier template again" "edited"

echo "==> Phase 3: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

# List EVERY stack-owned SSM parameter here, or a stranded one passes the check.
for p in "${CHILD_STAGE_PARAM}" "${CHILD_SECURE_PARAM}" "${CHILD_UNRELATED_PARAM}" \
         "${CHILD_HANDOFF_PARAM}" "${CHILD_HANDOFF_SUB_PARAM}" "${CHILD_HANDOFF_MIXED_PARAM}" "${CHILD_PIN_PARAM}" \
         "${CHILD_HANDOFF_SPANS_PARAM}" "${CHILD_HANDOFF_SPANS_IF_PARAM}" "${CHILD_FALLTHROUGH_PARAM}" \
         "${CHILD_FALLTHROUGH_REV_PARAM}" "${CHILD_FALLTHROUGH_EMBED_REV_PARAM}" \
         "${CHILD_FALLTHROUGH_SELECT_REV_PARAM}" "${CHILD_FALLTHROUGH_MIXED_REV_PARAM}" \
         "${CHILD_FALLTHROUGH_COLON_REV_PARAM}" "${CHILD_COLON_TOUCH_PARAM}" \
         "${CHILD_FALLTHROUGH_IF_REV_PARAM}" "${CHILD_FALLTHROUGH_SUBSEL_REV_PARAM}" \
         "${CHILD_FALLTHROUGH_IF_TWO_WAYS_PARAM}" "${CHILD_FALLTHROUGH_IF_ATTR_PARAM}" \
         "${CHILD_FALLTHROUGH_PSEUDO_SUB_PARAM}" \
         "${CHILD_PIN_TWIN_PARAM}" "${CHILD_PIN_JOIN_PARAM}" \
         "${PARENT_CONSUMER_PARAM}" "${PARENT_SUB_PARAM}" "${PARENT_SUBPAIR_PARAM}" \
         "${PARENT_EMBEDPAIR_PARAM}" "${PARENT_MULTIPAIR_PARAM}" "${PARENT_PIECE_PARAM}"; do
  assert_gone "SSM parameter '${p}' still exists after destroy" \
    aws ssm get-parameter --name "${p}" --region "${REGION}"
done
echo "    OK: every stack-owned SSM parameter is gone"

for r in "${CHILD_LIST_RULE}" "${CHILD_FALL_SHRINK_RULE}" "${CHILD_FALL_SHRINK_TWO_RULE}"; do
  assert_gone "EventBridge rule '${r}' still exists after destroy" \
    aws events describe-rule --name "${r}" --region "${REGION}"
done
echo "    OK: the stack-owned EventBridge rules are gone"

if gone_probe aws ssm get-parameter --name "${SECURE_PARAM_NAME}" --region "${REGION}"; then
  echo "FAIL: destroy deleted the out-of-band SecureString parameter '${SECURE_PARAM_NAME}'" >&2
  exit 1
fi
if gone_probe aws ssm get-parameter --name "${PIN_SSM_PARAM_NAME}" --region "${REGION}"; then
  echo "FAIL: destroy deleted the out-of-band SecureString parameter '${PIN_SSM_PARAM_NAME}'" >&2
  exit 1
fi
if gone_probe aws secretsmanager describe-secret --secret-id "${SECRET_NAME}" --region "${REGION}"; then
  echo "FAIL: destroy deleted the out-of-band secret '${SECRET_NAME}'" >&2
  exit 1
fi
# describe-secret succeeds for a secret merely SCHEDULED for deletion; DeletedDate tells them
# apart.
SECRET_DELETED_DATE=$(aws secretsmanager describe-secret --secret-id "${SECRET_NAME}" \
  --region "${REGION}" --query 'DeletedDate' --output text)
assert_eq "the out-of-band secret is not SCHEDULED for deletion either" \
  "${SECRET_DELETED_DATE}" "None"
echo "    OK: destroy left all three unmanaged out-of-band resources intact"

aws ssm delete-parameter --name "${SECURE_PARAM_NAME}" --region "${REGION}" >/dev/null
assert_gone_eventually 60 "out-of-band SecureString parameter '${SECURE_PARAM_NAME}' still exists after its explicit delete" \
  aws ssm get-parameter --name "${SECURE_PARAM_NAME}" --region "${REGION}"
aws ssm delete-parameter --name "${PIN_SSM_PARAM_NAME}" --region "${REGION}" >/dev/null
assert_gone_eventually 60 "out-of-band SecureString parameter '${PIN_SSM_PARAM_NAME}' still exists after its explicit delete" \
  aws ssm get-parameter --name "${PIN_SSM_PARAM_NAME}" --region "${REGION}"
aws secretsmanager delete-secret --secret-id "${SECRET_NAME}" \
  --force-delete-without-recovery --region "${REGION}" >/dev/null
assert_gone_eventually 60 "out-of-band secret '${SECRET_NAME}' still exists after its force-delete" \
  aws secretsmanager describe-secret --secret-id "${SECRET_NAME}" --region "${REGION}"
echo "    OK: all three out-of-band resources removed"

assert_gone "parent state file s3://${STATE_BUCKET}/${PARENT_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${PARENT_KEY}"
assert_gone "child state file s3://${STATE_BUCKET}/${CHILD_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${CHILD_KEY}"
echo "    OK: both state files are gone"

echo "==> Final teardown + state-version sweep"
cleanup
trap - EXIT INT TERM
s3_purge_prefix_versions "${STATE_BUCKET}" "${PARENT_PREFIX}" all || true
s3_purge_prefix_versions "${STATE_BUCKET}" "${CHILD_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${PARENT_PREFIX}" "nested-stack-secret parent state teardown"
s3_assert_versions_swept "${STATE_BUCKET}" "${CHILD_PREFIX}" "nested-stack-secret child state teardown"

echo ""
echo "[verify] PASS - nested-stack secret flow redacted in both directions, scoped per resource, redacted on the CREATE and the UPDATE arm, never printed at --verbose (the framed pin's Fn::Join debug line and the child's ssm-framed parameter lines asserted masked), no change on re-deploy, clean destroy with zero surviving state versions"
