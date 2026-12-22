#!/usr/bin/env bash

set -euo pipefail

export AWS_PAGER=""

# Check captured logs with `grep -q ... <<<"$VAR"`, never a pipe: under pipefail, SIGPIPE can make
# a real match read as "not found".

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

STACK="CdkdLoggroupClassGuardExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"

# Keep in sync with logGroupName in lib/. A fixture-owned prefix lets teardown unprotect and
# delete without state; `/cdkd/` is shared with other fixtures.
LG_PREFIX="/cdkd-integ/loggroup-class-guard/"
LG_NAME="${LG_PREFIX}class"
LG_RENAMED="${LG_PREFIX}renamed"
LG_CC="${LG_PREFIX}cc"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

# Prints `cleared` or `absent`; returns 1 when undetermined (throttle, auth, network), which must
# never read as absent.
clear_deletion_protection() { # usage: clear_deletion_protection <logGroupName>
  local name="${1:-}" out
  if [ -z "${name}" ]; then
    echo "clear_deletion_protection: empty log group name" >&2
    return 1
  fi
  if out="$(aws logs put-log-group-deletion-protection \
      --log-group-identifier "${name}" \
      --no-deletion-protection-enabled \
      --region "${REGION}" 2>&1)"; then
    printf 'cleared\n'
    return 0
  fi
  if grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${out}"; then
    printf 'absent\n'
    return 0
  fi
  echo "clear_deletion_protection: undetermined for ${name}: ${out}" >&2
  return 1
}

sweep_log_groups() { # best-effort teardown; never aborts the sweep
  (
    set +eu
    # Safety guard: an empty LG_PREFIX would delete every log group in the account. `exit`, not
    # `return`, because this is a subshell.
    case "${LG_PREFIX}" in
      /cdkd-integ/*/) ;;
      *)
        echo "    WARN: teardown sweep refused a prefix outside /cdkd-integ/: '${LG_PREFIX:-<empty>}'" >&2
        exit 0
        ;;
    esac

    local names name status attempt del_out list_rc
    # Do not merge stderr: a CLI warning would become a log group name passed to delete-log-group.
    names="$(aws logs describe-log-groups --log-group-name-prefix "${LG_PREFIX}" \
      --region "${REGION}" --query 'logGroups[].logGroupName' --output text 2>/dev/null)"
    list_rc=$?
    if [ "${list_rc}" -ne 0 ]; then
      echo "    WARN: teardown sweep could not list ${LG_PREFIX} (rc=${list_rc}); a protected log group may survive this run" >&2
      exit 0
    fi
    for name in ${names}; do
      if status="$(clear_deletion_protection "${name}")"; then
        echo "    teardown: protection ${status} for ${name}"
      else
        echo "    WARN: could not clear deletion protection on ${name}; the delete below will be refused" >&2
      fi
      # The protection flip-off is not instantly visible to DeleteLogGroup, hence the retry.
      attempt=1
      while :; do
        if del_out="$(aws logs delete-log-group --log-group-name "${name}" --region "${REGION}" 2>&1)"; then
          echo "    teardown: deleted ${name}"
          break
        fi
        if grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${del_out}"; then
          echo "    teardown: ${name} already gone"
          break
        fi
        if [ "${attempt}" -ge 2 ]; then
          echo "    WARN: teardown could not delete ${name} after ${attempt} attempts: ${del_out}" >&2
          break
        fi
        attempt=$((attempt + 1))
        sleep 5
      done
    done
  )
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  # Sweep first, with raw AWS calls: teardown must not depend on cdkd's --remove-protection, which
  # is under test.
  sweep_log_groups

  # Remove the state file only after a successful destroy; otherwise live resources are stranded
  # with no state to destroy them.
  local destroy_rc=1
  if [ -n "${STATE_BUCKET:-}" ] && [ -f "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" \
      --yes \
      --remove-protection \
      --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" >/dev/null 2>&1
    destroy_rc=$?
  fi
  if [ -n "${STATE_BUCKET:-}" ] && [ "${destroy_rc}" -eq 0 ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  set -eu
}

trap cleanup EXIT
# Signal traps must exit; the EXIT trap then re-runs cleanup, which is idempotent and retries an
# interrupted delete.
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

lg_name() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null |
    python3 -c 'import json,sys; s=json.load(sys.stdin); print(s["outputs"]["LgName"])'
}

# DescribeLogGroups lags writes: poll after a write; probe once after a refusal, since polling an
# unchanged value can hide a late change.
POLL_ATTEMPTS=5
POLL_INTERVAL=2

poll_value() { # usage: poll_value <expected> <reader-fn> <log-group-name>
  local expected="$1" reader="$2" name="$3" got="" i=1
  while :; do
    got="$("${reader}" "${name}")" || return 1
    if [ "${got}" = "${expected}" ] || [ "${i}" -ge "${POLL_ATTEMPTS}" ]; then
      break
    fi
    i=$((i + 1))
    sleep "${POLL_INTERVAL}"
  done
  printf '%s\n' "${got}"
}

# --query applies per page (so no `length()`), and the name prefix also matches `<name>-anything`.
lg_row_count() { # $1 = exact log group name
  # Call only in plain assignments: inside `[ $(...) ]` a failure is swallowed and the FAIL branch
  # is skipped.
  local rows
  rows="$(aws logs describe-log-groups --log-group-name-prefix "$1" --region "${REGION}" \
    --query "logGroups[?logGroupName=='$1'].logGroupName" --output text)" || return 1
  printf '%s' "${rows}" | wc -w | tr -d '[:space:]'
}

assert_lg_exists() { # $1 = exact log group name
  local n
  n="$(poll_value 1 lg_row_count "$1")" || return 1
  if [ "${n}" != "1" ]; then
    echo "FAIL: expected exactly one log group named $1 after ${POLL_ATTEMPTS} probes, last count: '${n}'" >&2
    exit 1
  fi
}

assert_lg_gone() { # $1 = exact log group name
  local n
  n="$(poll_value 0 lg_row_count "$1")" || return 1
  if [ "${n}" != "0" ]; then
    echo "FAIL: log group $1 still exists after destroy --remove-protection (last count: '${n}')" >&2
    exit 1
  fi
}

lg_class() { # prints the live log group class; STANDARD when AWS omits it
  # --query is double-quoted, so use bare single quotes around $1; the `'"'"'` idiom would match
  # nothing and pass vacuously.
  local cls
  cls="$(aws logs describe-log-groups --log-group-name-prefix "$1" --region "${REGION}" \
    --query "logGroups[?logGroupName=='$1'].logGroupClass" --output text)" || return 1
  cls="$(printf '%s' "${cls}" | tr -d '[:space:]')"
  if [ -z "${cls}" ] || [ "${cls}" = "None" ]; then
    echo "STANDARD"
  else
    echo "${cls}"
  fi
}

lg_protection() { # prints True / False for the exact-named log group
  local dp
  dp="$(aws logs describe-log-groups --log-group-name-prefix "$1" --region "${REGION}" \
    --query "logGroups[?logGroupName=='$1'].deletionProtectionEnabled" --output text)" || return 1
  dp="$(printf '%s' "${dp}" | tr -d '[:space:]')"
  # The CLI prints booleans as `True`/`False`; empty means the log group has no such member
  # (unprotected).
  if [ -z "${dp}" ]; then
    echo "False"
  else
    echo "${dp}"
  fi
}

lg_route() { # $1 = logical id
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null |
    python3 -c 'import json,sys; s=json.load(sys.stdin); print(s["resources"][sys.argv[1]].get("provisionedBy","sdk"))' "$1"
}

ENGINE_REFUSAL='but it is a stateful resource'
ENGINE_SHORT_ADVICE='Re-run with --force-stateful-recreation to confirm the data loss'
# The update-failure fallback also prints ENGINE_REFUSAL; this pins the property-driven refusal.
ENGINE_SITE='requires replacement (immutable property changed: LogGroupName'
CLASS_SITE='requires replacement (immutable property changed: LogGroupClass'
CC_CREATE_ONLY='LogGroupClass is a Create-Only Property'
NAMED_ARM='--force-stateful-recreation alone cannot replace it'
engine_protected_needles() {
  printf '%s\n' "cdkd's recorded properties for this resource carry DeletionProtectionEnabled: true"
  printf '%s\n' "so --force-stateful-recreation alone does not remove the old resource"
}

# Each phase captures RENAME_OUT/RENAME_RC itself so the mode list stays a literal at the call,
# where the mode-timeline fence reads it.
RENAME_OUT=""
RENAME_RC=0
check_rename_refusal() { # $1 = phase label
  tail -4 <<<"${RENAME_OUT}"
  if [ "${RENAME_RC}" -eq 0 ]; then
    echo "FAIL: $1: a LogGroupName change without --force-stateful-recreation exited 0" >&2
    exit 1
  fi
  if ! grep -qF -- "${ENGINE_REFUSAL}" <<<"${RENAME_OUT}"; then
    echo "FAIL: $1: the engine's stateful refusal ('${ENGINE_REFUSAL}') is absent (rc=${RENAME_RC}) — it did not fire, or its wording drifted" >&2
    exit 1
  fi
  if ! grep -qF -- "${ENGINE_SITE}" <<<"${RENAME_OUT}"; then
    echo "FAIL: $1: a stateful refusal fired, but not the property-driven one ('${ENGINE_SITE}')" >&2
    exit 1
  fi
}

CLASS_OUT=""
CLASS_RC=0
check_class_refusal() { # $1 = phase label, $2 = logical id
  tail -4 <<<"${CLASS_OUT}"
  if [ "${CLASS_RC}" -eq 0 ]; then
    echo "FAIL: $1: a LogGroupClass change without --force-stateful-recreation exited 0" >&2
    exit 1
  fi
  if ! grep -qF -- "${ENGINE_REFUSAL}" <<<"${CLASS_OUT}" || ! grep -qF -- "${CLASS_SITE}" <<<"${CLASS_OUT}"; then
    echo "FAIL: $1: the class change was not planned as a stateful replacement ('${CLASS_SITE}' absent, rc=${CLASS_RC}) (#8648)" >&2
    tail -20 <<<"${CLASS_OUT}" >&2
    exit 1
  fi
  if ! grep -qE -- "$2([0-9A-F]{8})? \(AWS::Logs::LogGroup\) requires replacement" <<<"${CLASS_OUT}"; then
    echo "FAIL: $1: the refusal does not name $2" >&2
    exit 1
  fi
  if grep -qF -- "${CC_CREATE_ONLY}" <<<"${CLASS_OUT}"; then
    echo "FAIL: $1: the update reached Cloud Control ('${CC_CREATE_ONLY}') (#8648 regressed)" >&2
    exit 1
  fi
}

assert_rename_left_aws_unchanged() { # $1 = phase label, $2 = class, $3 = protection
  local cls prot renamed_rows
  assert_lg_exists "${LG}"
  cls="$(lg_class "${LG}")"
  prot="$(lg_protection "${LG}")"
  renamed_rows="$(lg_row_count "${LG_RENAMED}")"
  if [ "${cls}" != "$2" ] || [ "${prot}" != "$3" ]; then
    echo "FAIL: $1: AWS changed despite the refusal (expected $2/$3, got '${cls}'/'${prot}')" >&2
    exit 1
  fi
  if [ "${renamed_rows}" != "0" ]; then
    echo "FAIL: $1: the refused rename created ${LG_RENAMED} anyway (rows: '${renamed_rows}')" >&2
    exit 1
  fi
}

echo "==> Phase 1: deploy STANDARD, unprotected log group"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

LG="$(lg_name)"
echo "    log group: ${LG}"
if [ "${LG}" != "${LG_NAME}" ]; then
  echo "FAIL: state output LgName is '${LG}', expected the fixture's explicit name '${LG_NAME}' — the teardown sweep is keyed on that prefix" >&2
  exit 1
fi

assert_lg_exists "${LG}"
CLASS_P1="$(poll_value STANDARD lg_class "${LG}")"
PROT_P1="$(poll_value False lg_protection "${LG}")"
echo "    AWS class=${CLASS_P1} deletionProtection=${PROT_P1} (Phase 1)"
assert_lg_exists "${LG_CC}"
CC_CLASS_P1="$(poll_value INFREQUENT_ACCESS lg_class "${LG_CC}")"
CC_ROUTE_P1="$(lg_route CcLg)"
echo "    CcLg class=${CC_CLASS_P1} route=${CC_ROUTE_P1} (Phase 1)"
if [ "${CC_CLASS_P1}" != "INFREQUENT_ACCESS" ] || [ "${CC_ROUTE_P1}" != "cc-api" ]; then
  echo "FAIL: CcLg must start INFREQUENT_ACCESS on the cc-api route, got '${CC_CLASS_P1}' / '${CC_ROUTE_P1}'" >&2
  exit 1
fi
if [ "${CLASS_P1}" != "STANDARD" ]; then
  echo "FAIL: expected STANDARD after Phase 1, got '${CLASS_P1}'" >&2
  exit 1
fi
if [ "${PROT_P1}" != "False" ]; then
  echo "FAIL: expected deletion protection OFF after Phase 1, got '${PROT_P1}'" >&2
  exit 1
fi

echo "==> Phase 2: re-deploy as INFREQUENT_ACCESS without flags (expect the engine's stateful refusal, unprotected)"
set +e
CLASS_OUT="$(CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)"
CLASS_RC=$?
set -e
check_class_refusal "Phase 2" ClassLg
if ! grep -qF -- "${NAMED_ARM}" <<<"${CLASS_OUT}"; then
  echo "FAIL: Phase 2: the named log group's refusal lost '${NAMED_ARM}' (#8122)" >&2
  exit 1
fi
while IFS= read -r needle; do
  if grep -qF -- "${needle}" <<<"${CLASS_OUT}"; then
    echo "FAIL: Phase 2: an UNPROTECTED log group got the protected note: ${needle}" >&2
    exit 1
  fi
done <<<"$(engine_protected_needles)"

assert_lg_exists "${LG}"
CLASS_P2="$(lg_class "${LG}")"
PROT_P2="$(lg_protection "${LG}")"
if [ "${CLASS_P2}" != "STANDARD" ]; then
  echo "FAIL: AWS class changed despite the guard (expected STANDARD, got '${CLASS_P2}')" >&2
  exit 1
fi
if [ "${PROT_P2}" != "False" ]; then
  echo "FAIL: deletion protection changed despite the guard (expected False, got '${PROT_P2}')" >&2
  exit 1
fi
echo "    engine refusal fired (unprotected); AWS unchanged (STANDARD, unprotected)"

echo "==> Phase 2b: rename the unprotected log group without --force-stateful-recreation (expect the engine refusal, SHORT advice)"
set +e
RENAME_OUT="$(CDKD_TEST_UPDATE=rename node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)"
RENAME_RC=$?
set -e
check_rename_refusal "Phase 2b"
if ! grep -qF -- "${ENGINE_SHORT_ADVICE}" <<<"${RENAME_OUT}"; then
  echo "FAIL: Phase 2b: the unprotected refusal lost its short advice ('${ENGINE_SHORT_ADVICE}')" >&2
  exit 1
fi
while IFS= read -r needle; do
  if grep -qF -- "${needle}" <<<"${RENAME_OUT}"; then
    echo "FAIL: Phase 2b: an UNPROTECTED log group got the protected note (#2610 predicate stuck on?): ${needle}" >&2
    exit 1
  fi
done <<<"$(engine_protected_needles)"
assert_rename_left_aws_unchanged "Phase 2b" STANDARD False
echo "    engine refusal fired with the short advice; AWS unchanged"

echo "==> Phase 3: re-deploy with --replace --force-stateful-recreation (expect recreate as INFREQUENT_ACCESS)"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes \
  --replace --force-stateful-recreation

assert_lg_exists "${LG}"
CLASS_P3="$(poll_value INFREQUENT_ACCESS lg_class "${LG}")"
echo "    AWS log group class (Phase 3): ${CLASS_P3}"
if [ "${CLASS_P3}" != "INFREQUENT_ACCESS" ]; then
  echo "FAIL: expected INFREQUENT_ACCESS after --replace recreate, got '${CLASS_P3}'" >&2
  exit 1
fi
echo "    log group recreated under the new class"

echo "==> Phase 3b: remove CcLg's LogGroupClass without flags (expect the engine refusal, not Cloud Control's)"
set +e
CLASS_OUT="$(CDKD_TEST_UPDATE=true,ccremove node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)"
CLASS_RC=$?
set -e
check_class_refusal "Phase 3b" CcLg
if ! grep -qF -- "${NAMED_ARM}" <<<"${CLASS_OUT}"; then
  echo "FAIL: Phase 3b: the named log group's refusal lost '${NAMED_ARM}' (#8122)" >&2
  exit 1
fi
CC_CLASS_P3B="$(lg_class "${LG_CC}")"
if [ "${CC_CLASS_P3B}" != "INFREQUENT_ACCESS" ]; then
  echo "FAIL: Phase 3b: CcLg changed despite the refusal (got '${CC_CLASS_P3B}')" >&2
  exit 1
fi
echo "    engine refusal fired for CcLg; AWS unchanged"

echo "==> Phase 3c: remove CcLg's LogGroupClass with --replace --force-stateful-recreation (expect a STANDARD replacement)"
CDKD_TEST_UPDATE=true,ccremove node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes \
  --replace --force-stateful-recreation
assert_lg_exists "${LG_CC}"
CC_CLASS_P3C="$(poll_value STANDARD lg_class "${LG_CC}")"
CC_ROUTE_P3C="$(lg_route CcLg)"
CLASS_P3C="$(lg_class "${LG}")"
echo "    CcLg class=${CC_CLASS_P3C} route=${CC_ROUTE_P3C}; ClassLg class=${CLASS_P3C} (Phase 3c)"
if [ "${CC_CLASS_P3C}" != "STANDARD" ] || [ "${CC_ROUTE_P3C}" != "cc-api" ]; then
  echo "FAIL: Phase 3c: expected CcLg replaced as STANDARD on cc-api, got '${CC_CLASS_P3C}' / '${CC_ROUTE_P3C}'" >&2
  exit 1
fi
if [ "${CLASS_P3C}" != "INFREQUENT_ACCESS" ]; then
  echo "FAIL: Phase 3c: ClassLg changed as a side effect (got '${CLASS_P3C}')" >&2
  exit 1
fi
echo "    CcLg replaced as STANDARD on the Cloud Control route"

echo "==> Phase 4: enable DeletionProtectionEnabled in place"
CDKD_TEST_UPDATE=true,protect,ccremove node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

assert_lg_exists "${LG}"
PROT_P4="$(poll_value True lg_protection "${LG}")"
CLASS_P4="$(lg_class "${LG}")"
echo "    AWS class=${CLASS_P4} deletionProtection=${PROT_P4} (Phase 4)"
if [ "${PROT_P4}" != "True" ]; then
  echo "FAIL: expected deletion protection ON after Phase 4, got '${PROT_P4}' — the #2579 arm's input was never established. If the template carried no DeletionProtectionEnabled at all, this fixture's node_modules predates the aws-cdk-lib L2 prop: 'rm -rf node_modules' here and re-run" >&2
  exit 1
fi
if [ "${CLASS_P4}" != "INFREQUENT_ACCESS" ]; then
  echo "FAIL: Phase 4 changed the class as a side effect (expected INFREQUENT_ACCESS, got '${CLASS_P4}')" >&2
  exit 1
fi

echo "==> Phase 5: class change back to STANDARD while protected, no flags (expect the engine refusal's protected note)"
set +e
CLASS_OUT="$(CDKD_TEST_UPDATE=protect,ccremove node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)"
CLASS_RC=$?
set -e
check_class_refusal "Phase 5" ClassLg
while IFS= read -r needle; do
  if ! grep -qF -- "${needle}" <<<"${CLASS_OUT}"; then
    echo "FAIL: Phase 5: the refusal is missing the protected note: ${needle}" >&2
    exit 1
  fi
done <<<"$(engine_protected_needles)"
if grep -qF -- "${ENGINE_SHORT_ADVICE}" <<<"${CLASS_OUT}"; then
  echo "FAIL: Phase 5: a PROTECTED log group still got the short advice alone" >&2
  exit 1
fi

assert_lg_exists "${LG}"
CLASS_P5="$(lg_class "${LG}")"
PROT_P5="$(lg_protection "${LG}")"
if [ "${CLASS_P5}" != "INFREQUENT_ACCESS" ]; then
  echo "FAIL: AWS class changed despite the guard (expected INFREQUENT_ACCESS, got '${CLASS_P5}')" >&2
  exit 1
fi
if [ "${PROT_P5}" != "True" ]; then
  echo "FAIL: deletion protection changed despite the guard (expected True, got '${PROT_P5}')" >&2
  exit 1
fi
echo "    protected note fired, named the property and the missing flag; AWS unchanged"

echo "==> Phase 5b: rename the protected log group without --force-stateful-recreation (expect the engine refusal's protected note)"
set +e
RENAME_OUT="$(CDKD_TEST_UPDATE=true,protect,rename,ccremove node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)"
RENAME_RC=$?
set -e
check_rename_refusal "Phase 5b"
while IFS= read -r needle; do
  if ! grep -qF -- "${needle}" <<<"${RENAME_OUT}"; then
    echo "FAIL: Phase 5b: the refusal is missing the protected note (#2610): ${needle}" >&2
    exit 1
  fi
done <<<"$(engine_protected_needles)"
if grep -qF -- "${ENGINE_SHORT_ADVICE}" <<<"${RENAME_OUT}"; then
  echo "FAIL: Phase 5b: a PROTECTED log group still got the short advice alone" >&2
  exit 1
fi
assert_rename_left_aws_unchanged "Phase 5b" INFREQUENT_ACCESS True
echo "    engine refusal named the recorded protection; AWS unchanged"

echo "==> Phase 6: disable protection out of band, then --replace --force-stateful-recreation"
if ! aws logs put-log-group-deletion-protection \
  --log-group-identifier "${LG}" --no-deletion-protection-enabled --region "${REGION}"; then
  echo "FAIL: the documented disable command failed against real AWS" >&2
  exit 1
fi
PROT_P6_PRE="$(poll_value False lg_protection "${LG}")"
if [ "${PROT_P6_PRE}" != "False" ]; then
  echo "FAIL: protection still '${PROT_P6_PRE}' after the advised disable command" >&2
  exit 1
fi

CDKD_TEST_UPDATE=protect,ccremove node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes \
  --replace --force-stateful-recreation

assert_lg_exists "${LG}"
CLASS_P6="$(poll_value STANDARD lg_class "${LG}")"
PROT_P6="$(poll_value True lg_protection "${LG}")"
echo "    AWS class=${CLASS_P6} deletionProtection=${PROT_P6} (Phase 6)"
if [ "${CLASS_P6}" != "STANDARD" ]; then
  echo "FAIL: the advised remedy did not complete — expected STANDARD after the replacement, got '${CLASS_P6}'" >&2
  exit 1
fi
if [ "${PROT_P6}" != "True" ]; then
  echo "FAIL: expected the recreated log group to carry the template's DeletionProtectionEnabled, got '${PROT_P6}'" >&2
  exit 1
fi
echo "    remedy completed: class changed, and the replacement re-applied the template's protection"

echo "==> Phase 7: destroy --remove-protection"
CDKD_TEST_UPDATE=protect,ccremove node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --remove-protection --force

assert_lg_gone "${LG}"
assert_lg_gone "${LG_CC}"
echo "    log groups deleted"

assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    cdkd state removed"

echo "[verify] PASS — LogGroupClass replacement (#8648): refused without --force-stateful-recreation and replaced with it on the SDK and Cloud Control routes, protected note and out-of-band remedy, all phases passed"
