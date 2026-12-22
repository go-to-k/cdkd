#!/usr/bin/env bash

set -euo pipefail
cd "$(dirname "$0")"

export AWS_PAGER=""

# gone_probe passes only on a not-found error; the `aws` guard stops a shell "command not found"
# from reading as gone.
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

. ../s3-versions.sh

STACK="CdkdImportSecretObservedExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
STATE_PREFIX="cdkd/${STACK}/${REGION}/"
LOCAL_DIST="$(cd ../../../dist && pwd)/cli.js"

# Must match SECRET_PLAINTEXT in lib/import-secret-observed-stack.ts.
SECRET_PLAINTEXT='cdkd-integ-2828-DECRYPTED-NEEDLE'
# Must match SUB_FLOOR_PLAINTEXT in the stack.
SUB_FLOOR_PLAINTEXT='q7'
SUB_FLOOR_FRAMED="port:${SUB_FLOOR_PLAINTEXT}"
# Must stay under the redaction value scan's 4-character floor, or the scan alone redacts it and
# the arm proves nothing.
case "${#SUB_FLOOR_PLAINTEXT}" in
  1|2|3) ;;
  *) echo "FAIL: premise: SUB_FLOOR_PLAINTEXT must be 1-3 characters (got ${#SUB_FLOOR_PLAINTEXT}) -- above the needle floor this arm proves nothing" >&2; exit 1 ;;
esac

ASSERTIONS_RUN=0

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET must be set" >&2
  exit 1
fi
if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: ${LOCAL_DIST} not found -- run 'vp run build' first" >&2
  exit 1
fi

if [ ! -d node_modules ]; then
  echo "==> installing fixture deps"
  npm install --silent
fi
export PATH="${PWD}/node_modules/.bin:${PATH}"

cleanup() {
  rc=$?
  set +eu
  echo "==> cleanup (rc=${rc})"

  # An empty STACK would make the name-filtered sweeps below match everything; refuse anything out
  # of scope.
  case "${STACK}" in
    CdkdImportSecretObserved?*) ;;
    *)
      echo "WARN: teardown sweep refused -- STACK='${STACK}' is outside this fixture's scope" >&2
      # Re-arm before this early return, or the caller keeps running with `set +eu`.
      set -eu
      return
      ;;
  esac

  AWS_REGION="${REGION}" node "${LOCAL_DIST}" state destroy "${STACK}" \
    --state-bucket "${STATE_BUCKET:-}" --yes >/dev/null 2>&1 || true

  npx cdk destroy "${STACK}" --force >/dev/null 2>&1 || true

  aws cloudformation delete-stack --stack-name "${STACK}" --region "${REGION}" >/dev/null 2>&1 || true

  # `delete-stack` leaves the secret restorable for 30 days; force-delete it so the known
  # plaintext does not survive.
  if [ -n "${SECRET_ARN:-}" ]; then
    aws secretsmanager delete-secret --secret-id "${SECRET_ARN}" \
      --force-delete-without-recovery --region "${REGION}" >/dev/null 2>&1 || true
  fi
  for sid in $(aws secretsmanager list-secrets --region "${REGION}" \
      --include-planned-deletion \
      --query "SecretList[?contains(Name,'${STACK}') || contains(Name,'SecretA720EF05')].ARN" \
      --output text 2>/dev/null); do
    aws secretsmanager delete-secret --secret-id "${sid}" \
      --force-delete-without-recovery --region "${REGION}" >/dev/null 2>&1 || true
  done

  s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX:-}" noncurrent || true
  aws s3api delete-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" >/dev/null 2>&1 || true
  aws s3api delete-object --bucket "${STATE_BUCKET}" \
    --key "cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true

  for lg in $(aws logs describe-log-groups \
      --log-group-name-prefix "/aws/lambda/${STACK}" --region "${REGION}" \
      --query 'logGroups[].logGroupName' --output text 2>/dev/null); do
    aws logs delete-log-group --log-group-name "${lg}" --region "${REGION}" >/dev/null 2>&1 || true
  done

  rm -f "${IMPORT_LOG:-}" "${STATE_JSON_FILE:-}" "${LOG_PROBE:-}"

  # Must stay the last line of cleanup: the pre-run `cleanup || true` runs in this shell and would
  # leave errexit/nounset off.
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

echo "==> pre-run cleanup"
cleanup || true

echo "==> Phase 1: deploy with upstream cdk deploy"
npx cdk deploy "${STACK}" --require-approval never

PARAM_NAME="$(aws cloudformation describe-stacks --stack-name "${STACK}" \
  --region "${REGION}" \
  --query "Stacks[0].Outputs[?OutputKey=='ParameterName'].OutputValue" \
  --output text)"
if [ -z "${PARAM_NAME}" ] || [ "${PARAM_NAME}" = "None" ]; then
  echo "FAIL: could not read the ParameterName output" >&2
  exit 1
fi
SECRET_ARN="$(aws cloudformation describe-stacks --stack-name "${STACK}" \
  --region "${REGION}" \
  --query "Stacks[0].Outputs[?OutputKey=='SecretArn'].OutputValue" \
  --output text)"
if [ -z "${SECRET_ARN}" ] || [ "${SECRET_ARN}" = "None" ]; then
  echo "FAIL: could not read the SecretArn output -- cleanup could not then" >&2
  echo "      force-delete the secret, leaving the needle recoverable." >&2
  exit 1
fi
ASSERTIONS_RUN=$((ASSERTIONS_RUN + 1))  # SecretArn captured (cleanup can force-delete)
SUB_FLOOR_PARAM_NAME="$(aws cloudformation describe-stacks --stack-name "${STACK}" \
  --region "${REGION}" \
  --query "Stacks[0].Outputs[?OutputKey=='SubFloorParameterName'].OutputValue" \
  --output text)"
if [ -z "${SUB_FLOOR_PARAM_NAME}" ] || [ "${SUB_FLOOR_PARAM_NAME}" = "None" ]; then
  echo "FAIL: could not read the SubFloorParameterName output" >&2
  exit 1
fi
ASSERTIONS_RUN=$((ASSERTIONS_RUN + 1))  # SubFloorParameterName captured
EXPECTED_SUB_FLOOR_EXPR="port:{{resolve:secretsmanager:${SECRET_ARN}:SecretString:pin::}}"
SYNTH_TEMPLATE="cdk.out/${STACK}.template.json"
if [ ! -f "${SYNTH_TEMPLATE}" ]; then
  echo "FAIL: premise: no synthesized template at ${SYNTH_TEMPLATE} after cdk deploy" >&2
  exit 1
fi
SUB_FLOOR_SHAPE=$(jq -r '
  (.Resources | to_entries | map(select(.value.Type=="AWS::SecretsManager::Secret")) | map(.key)) as $secrets
  | [.Resources[] | select(.Type=="AWS::SSM::Parameter") | select(.Properties.Description == "cdkd integ 2745: Value embeds a two-character dynamic reference") | .Properties.Value] | first
  | if type=="object" and has("Fn::Join") and (.["Fn::Join"][0] == "") and ((.["Fn::Join"][1] | length) == 3)
       and (.["Fn::Join"][1][0] == "port:{{resolve:secretsmanager:")
       and ((.["Fn::Join"][1][1] | type) == "object" and (.["Fn::Join"][1][1] | has("Ref")) and (.["Fn::Join"][1][1].Ref | IN($secrets[])))
       and (.["Fn::Join"][1][2] == ":SecretString:pin::}}")
    then "l2-join" else (type) end' "${SYNTH_TEMPLATE}")
if [ "${SUB_FLOOR_SHAPE}" != "l2-join" ]; then
  echo "FAIL: premise: the sub-floor parameter's Value synthesized as a '${SUB_FLOOR_SHAPE}', not the L2 Fn::Join -- the intrinsic arm (#2745) is not what this import exercises" >&2
  exit 1
fi
ASSERTIONS_RUN=$((ASSERTIONS_RUN + 1))  # premise: the sub-floor leaf is the L2 Fn::Join
echo "==> Phase 1 ok: deployed, parameter=${PARAM_NAME}, sub-floor parameter=${SUB_FLOOR_PARAM_NAME}"

echo "==> Phase 2: PREMISE -- the live parameter really holds the PLAINTEXT"
LIVE_VALUE="$(aws ssm get-parameter --name "${PARAM_NAME}" --region "${REGION}" \
  --query 'Parameter.Value' --output text)"
if [ "${LIVE_VALUE}" != "${SECRET_PLAINTEXT}" ]; then
  echo "FAIL: the live parameter does not hold the expected plaintext." >&2
  echo "      This fixture's needle must match SECRET_PLAINTEXT in the stack;" >&2
  echo "      neither value is printed (got ${#LIVE_VALUE} characters, expected ${#SECRET_PLAINTEXT})." >&2
  exit 1
fi
echo "==> Phase 2 ok: AWS holds the decrypted value, the template holds the token"
ASSERTIONS_RUN=$((ASSERTIONS_RUN + 1))  # premise: live value is the plaintext
SUB_FLOOR_LIVE="$(aws ssm get-parameter --name "${SUB_FLOOR_PARAM_NAME}" --region "${REGION}" \
  --query 'Parameter.Value' --output text)"
if [ "${SUB_FLOOR_LIVE}" != "${SUB_FLOOR_FRAMED}" ]; then
  echo "FAIL: the live sub-floor parameter does not hold the expected framed two-character value." >&2
  echo "      This fixture's SUB_FLOOR_PLAINTEXT must match the stack's; neither side is printed." >&2
  exit 1
fi
echo "==> Phase 2 ok: the sub-floor parameter holds the framed two-character value"
ASSERTIONS_RUN=$((ASSERTIONS_RUN + 1))  # premise: live sub-floor value is the framed plaintext

echo "==> Phase 3: adopt with cdkd import (auto mode, no short-circuit flags)"
# `cdkd import` does not accept --region, so the region goes in AWS_REGION.
IMPORT_LOG="$(mktemp)"
AWS_REGION="${REGION}" node "${LOCAL_DIST}" import "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --yes \
  --verbose 2>&1 | tee "${IMPORT_LOG}" \
  | sed -e "s/${SECRET_PLAINTEXT}/<needle>/g" -e "s/${SUB_FLOOR_FRAMED}/port:**/g" -e "s/\"pin\":\"${SUB_FLOOR_PLAINTEXT}\"/\"pin\":\"**\"/g"

if [ ! -s "${IMPORT_LOG}" ]; then
  echo "FAIL: the import log is empty -- every check below would pass" >&2
  echo "      vacuously." >&2
  exit 1
fi
ASSERTIONS_RUN=$((ASSERTIONS_RUN + 1))  # import log is non-empty

if ! grep -qE "Summary:" "${IMPORT_LOG}"; then
  echo "FAIL: the import printed no Summary line at all -- the assertion below" >&2
  echo "      greps for wording that may have changed; check the log." >&2
  exit 1
fi
ASSERTIONS_RUN=$((ASSERTIONS_RUN + 1))  # sentinel: a Summary line exists
if ! grep -qE "3 imported, 0 not found" "${IMPORT_LOG}"; then
  echo "FAIL: import summary is not '3 imported, 0 not found'" >&2
  # Masked because this runs before the leak checks.
  grep -iE "Summary:" "${IMPORT_LOG}" \
    | sed -e "s/${SECRET_PLAINTEXT}/<needle>/g" -e "s/${SUB_FLOOR_FRAMED}/port:**/g" -e "s/\"pin\":\"${SUB_FLOOR_PLAINTEXT}\"/\"pin\":\"**\"/g" >&2 || true
  exit 1
fi
ASSERTIONS_RUN=$((ASSERTIONS_RUN + 1))  # all three resources adopted
if grep -qF "${SECRET_PLAINTEXT}" "${IMPORT_LOG}"; then
  echo "FAIL: the decrypted secret appears in the import log (issue #2829 class); log line(s): $(grep -nF "${SECRET_PLAINTEXT}" "${IMPORT_LOG}" | cut -d: -f1 | head -3 | tr '\n' ' ')" >&2
  exit 1
fi
LOG_PROBE="$(mktemp)"
cat "${IMPORT_LOG}" > "${LOG_PROBE}"
printf '%s\n' "planted ${SECRET_PLAINTEXT} for the control" >> "${LOG_PROBE}"
if ! grep -qF "${SECRET_PLAINTEXT}" "${LOG_PROBE}"; then
  echo "FAIL: the import-log needle check cannot detect a planted plaintext," >&2
  echo "      so its passing verdict above means nothing." >&2
  rm -f "${LOG_PROBE}"
  exit 1
fi
rm -f "${LOG_PROBE}"
ASSERTIONS_RUN=$((ASSERTIONS_RUN + 1))  # import log is needle-free (control-backed)
# The framed value is not asserted absent from the log: it is below the masking floor, so verbose
# lines can carry it.
if grep -qF "${SUB_FLOOR_FRAMED}" "${IMPORT_LOG}"; then
  echo "    NOTE: the verbose import log carries the framed two-character value (the #2453 masking-floor residual; not asserted here)"
fi
echo "==> Phase 3 ok: all three resources adopted, and the import log is needle-free"

echo "==> Phase 4: the persisted baseline holds the EXPRESSION, not the value"
STATE_JSON_FILE="$(mktemp)"
aws s3api get-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" \
  --region "${REGION}" "${STATE_JSON_FILE}" >/dev/null

# The secret's own properties.SecretString holds the literal plaintext by design, so only that
# path is excluded.
python3 - "${STATE_JSON_FILE}" "${SECRET_PLAINTEXT}" <<'PY'
import json, sys

path, needle = sys.argv[1], sys.argv[2]
with open(path) as fh:
    state = json.load(fh)

resources = state.get('resources', {})
secret_rows = [lid for lid, r in resources.items()
               if r.get('resourceType') == 'AWS::SecretsManager::Secret']
if len(secret_rows) != 1:
    print(f'FAIL: expected exactly one secret row, got {len(secret_rows)}', file=sys.stderr)
    sys.exit(1)
secret_lid = secret_rows[0]

def strip_excluded(doc):
    """Remove ONLY resources.<secret>.properties.SecretString."""
    clone = json.loads(json.dumps(doc))
    props = clone['resources'][secret_lid].get('properties', {})
    return clone, props.pop('SecretString', None)

stripped, excluded = strip_excluded(state)

# EXACTLY ONE PATH EXCLUDED, asserted structurally rather than claimed in prose.
# The single `pop` is the only thing implementing it today; if a future edit
# widened `strip_excluded`, nothing else would notice.
def paths(doc, prefix=()):
    if isinstance(doc, dict):
        for k, v in doc.items():
            yield from paths(v, prefix + (str(k),))
    elif isinstance(doc, list):
        for i, v in enumerate(doc):
            yield from paths(v, prefix + (str(i),))
    else:
        yield prefix, doc

before = dict(paths(state))
after = dict(paths(stripped))
removed = sorted(set(before) - set(after))
changed = sorted(k for k in set(before) & set(after) if before[k] != after[k])
expected_removed = [('resources', secret_lid, 'properties', 'SecretString')]
if removed != expected_removed or changed:
    print(f'FAIL: the exclusion is not exactly one path. removed={removed} '
          f'changed={changed}; expected removed={expected_removed}, no changes.',
          file=sys.stderr)
    sys.exit(1)

# The exclusion must point at something real, or it is silently vacuous.
if not isinstance(excluded, str) or needle not in excluded:
    shape = 'absent' if excluded is None else f'{type(excluded).__name__} of length {len(str(excluded))}'
    print(f'FAIL: the excluded position did not hold the needle ({shape}; not printed). '
          'The template no longer carries the plaintext where this check '
          'expects it, so the exclusion is pointing at nothing.', file=sys.stderr)
    sys.exit(1)

# THE ASSERTION: nowhere else.
blob = json.dumps(stripped)
if needle in blob:
    print('FAIL: the decrypted secret is present in state.json OUTSIDE the '
          f'secret row\'s own SecretString (issue #2828). secret row={secret_lid}',
          file=sys.stderr)
    for lid, r in stripped.get('resources', {}).items():
        if needle in json.dumps(r):
            print(f'  leaking resource row: {lid}', file=sys.stderr)
    for key in ('outputs',):
        if needle in json.dumps(stripped.get(key, {})):
            print(f'  leaking top-level key: {key}', file=sys.stderr)
    sys.exit(1)

# NEGATIVE CONTROL: the same check must FIRE on a planted plaintext.
#
# The plant goes into a CLONE and happens BEFORE `strip_excluded`, so the
# exclusion is actually given its chance to remove it. Planting after the strip
# tested nothing: an exclusion that had widened to also pop `observedProperties`
# would still have shown the needle, because the strip never ran over it.
planted = json.loads(json.dumps(state))
planted['resources'][secret_lid].setdefault('attributes', {})['CdkdLeakProbe'] = needle
probe, _ = strip_excluded(planted)
if needle not in json.dumps(probe):
    print('FAIL: negative control did not fire -- the leak assertion cannot '
          'detect a planted plaintext, so its passing verdict means nothing.',
          file=sys.stderr)
    sys.exit(1)

print(f'  leak check ok (excluded exactly resources.{secret_lid}.properties.SecretString)')
PY
ASSERTIONS_RUN=$((ASSERTIONS_RUN + 1))  # leak check (+ structural exclusion + neg control)

# Keep grep off a `printf` pipe: under pipefail, SIGPIPE on an early match can read as "absent"
# over a leak.
if grep -qF "${SUB_FLOOR_FRAMED}" "${STATE_JSON_FILE}"; then
  echo "FAIL: the framed two-character value is somewhere in state.json (issue #2745, import site)" >&2
  exit 1
fi
if ! grep -qF "${SUB_FLOOR_FRAMED}" <<< "$(cat "${STATE_JSON_FILE}"; printf '\nplanted %s for the control\n' "${SUB_FLOOR_FRAMED}")"; then
  echo "FAIL: negative control did not fire -- the framed-value check cannot detect a planted value" >&2
  exit 1
fi
echo "  framed two-character value absent from the WHOLE state document (control-backed)"
ASSERTIONS_RUN=$((ASSERTIONS_RUN + 1))  # framed sub-floor value absent (control-backed)

python3 - "${STATE_JSON_FILE}" "${EXPECTED_SUB_FLOOR_EXPR}" <<'PY'
import json, sys

with open(sys.argv[1]) as fh:
    state = json.load(fh)
expected_sub_floor = sys.argv[2]

rows = [(lid, r) for lid, r in state.get('resources', {}).items()
        if r.get('resourceType') == 'AWS::SSM::Parameter']
if len(rows) != 2:
    print(f'FAIL: expected exactly two SSM parameter rows, got {len(rows)}', file=sys.stderr)
    sys.exit(1)

# The two rows are told apart by the SHAPE of `properties.Value`: the #2828 row
# holds a WHOLE token, the #2745 row the framed `port:` + token. Refuse anything
# else rather than guess -- a row holding the plaintext matches neither.
whole = [(lid, r) for lid, r in rows
         if str((r.get('properties') or {}).get('Value')).startswith('{{resolve:secretsmanager:')]
framed = [(lid, r) for lid, r in rows
          if str((r.get('properties') or {}).get('Value')).startswith('port:{{resolve:secretsmanager:')]
if len(whole) != 1 or len(framed) != 1:
    print(f'FAIL: expected one whole-token row and one framed row, got whole={len(whole)} '
          f'framed={len(framed)} (a row holding the plaintext matches neither)', file=sys.stderr)
    sys.exit(1)

# THE #2745 ROW: exact equality with the ARN-form expression the L2 join
# assembles -- never the plaintext, never a whole-token rewrite that drops the
# `port:` frame -- and the observed baseline positioned to the same string.
sf_lid, sf_row = framed[0]
sf_value = (sf_row.get('properties') or {}).get('Value')
# A mismatch is described, never PRINTED: an unexpected value here is exactly
# the shape that could carry the plaintext.
def describe(v):
    return 'absent' if v is None else f'{type(v).__name__} of length {len(str(v))}'
if sf_value != expected_sub_floor:
    print(f'FAIL: {sf_lid} properties.Value is not the framed ARN-form expression '
          f'({describe(sf_value)}; expected the {len(expected_sub_floor)}-character '
          'ARN-form token, issue #2745)', file=sys.stderr)
    sys.exit(1)
sf_observed = sf_row.get('observedProperties')
if sf_observed is None or sf_observed.get('Value') != expected_sub_floor:
    got = None if sf_observed is None else sf_observed.get('Value')
    print(f'FAIL: {sf_lid} observedProperties.Value is not the framed expression '
          f'({describe(got)}, issue #2745)', file=sys.stderr)
    sys.exit(1)
print(f'  {sf_lid}: properties.Value = observedProperties.Value = {sf_value}')

lid, row = whole[0]
observed = row.get('observedProperties')
if observed is None:
    print(f'FAIL: {lid} has no observedProperties. A REFUSAL is a legitimate '
          'outcome for the shapes issue 2828 cannot position, but this one IS '
          'positionable -- the resolve succeeds and properties hold a '
          'whole-token string leaf -- so an absent baseline means the capture '
          'regressed into refusing what it can handle.', file=sys.stderr)
    sys.exit(1)

value = observed.get('Value')
if not isinstance(value, str) or not value.startswith('{{resolve:secretsmanager:'):
    print(f'FAIL: {lid} observedProperties.Value is not the dynamic reference '
          f'({describe(value)})', file=sys.stderr)
    sys.exit(1)

props_value = (row.get('properties') or {}).get('Value')
if props_value != value:
    print(f'FAIL: {lid} properties.Value ({describe(props_value)}) and '
          f'observedProperties.Value ({describe(value)}) disagree', file=sys.stderr)
    sys.exit(1)

print(f'  {lid}: observedProperties.Value = {value}')
PY
ASSERTIONS_RUN=$((ASSERTIONS_RUN + 1))  # POSITIVE: the baseline holds the expression
ASSERTIONS_RUN=$((ASSERTIONS_RUN + 1))  # POSITIVE: the framed row holds the ARN-form expression (#2745)

echo "==> Phase 4 ok: the baseline holds the expression at the right position"

echo "==> Phase 5: destroy and assert nothing is left"
AWS_REGION="${REGION}" node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --force

assert_gone "SSM parameter ${PARAM_NAME} still exists after destroy" \
  aws ssm get-parameter --name "${PARAM_NAME}" --region "${REGION}"
ASSERTIONS_RUN=$((ASSERTIONS_RUN + 1))  # parameter gone
assert_gone "SSM parameter ${SUB_FLOOR_PARAM_NAME} still exists after destroy" \
  aws ssm get-parameter --name "${SUB_FLOOR_PARAM_NAME}" --region "${REGION}"
ASSERTIONS_RUN=$((ASSERTIONS_RUN + 1))  # sub-floor parameter gone

assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
ASSERTIONS_RUN=$((ASSERTIONS_RUN + 1))  # state file gone

# Polled because DeleteSecret is asynchronous: describe-secret can still succeed just after
# destroy returns.
SECRET_GONE=0
for _ in 1 2 3 4 5 6 7 8 9 10 11 12; do
  if gone_probe aws secretsmanager describe-secret \
       --secret-id "${SECRET_ARN}" --region "${REGION}"; then
    SECRET_GONE=1
    break
  fi
  sleep 5
done
if [ "${SECRET_GONE}" -ne 1 ]; then
  echo "FAIL: secret ${SECRET_ARN} still exists 60s after destroy" >&2
  exit 1
fi
ASSERTIONS_RUN=$((ASSERTIONS_RUN + 1))  # secret force-deleted

LEFTOVER_LOG_GROUPS="$(aws logs describe-log-groups \
  --log-group-name-prefix "/aws/lambda/${STACK}" --region "${REGION}" \
  --query 'logGroups[].logGroupName' --output text)"
if [ -n "${LEFTOVER_LOG_GROUPS}" ] && [ "${LEFTOVER_LOG_GROUPS}" != "None" ]; then
  echo "FAIL: leftover log group(s): ${LEFTOVER_LOG_GROUPS}" >&2
  exit 1
fi
ASSERTIONS_RUN=$((ASSERTIONS_RUN + 1))  # no leftover log groups

# CloudFormation cannot re-resolve the deleted secret's reference, so the stack can land in
# DELETE_FAILED; retry retaining.
npx cdk destroy "${STACK}" --force >/dev/null 2>&1 || true

if ! gone_probe aws cloudformation describe-stacks --region "${REGION}" \
     --stack-name "${STACK}"; then
  echo "==> stack survived the first delete; retrying with --retain-resources"
  # Retain only DELETE_FAILED ids: CloudFormation rejects `--retain-resources` naming any other
  # resource.
  RETAIN="$(aws cloudformation describe-stack-resources --region "${REGION}" \
    --stack-name "${STACK}" \
    --query "StackResources[?ResourceStatus=='DELETE_FAILED'].LogicalResourceId" \
    --output text)"
  # shellcheck disable=SC2086
  aws cloudformation delete-stack --region "${REGION}" --stack-name "${STACK}" \
    ${RETAIN:+--retain-resources ${RETAIN}} >/dev/null 2>&1 || true
  aws cloudformation wait stack-delete-complete --region "${REGION}" \
    --stack-name "${STACK}" >/dev/null 2>&1 || true
fi

assert_gone "CloudFormation stack ${STACK} still exists after teardown" \
  aws cloudformation describe-stacks --region "${REGION}" --stack-name "${STACK}"
ASSERTIONS_RUN=$((ASSERTIONS_RUN + 1))  # CFn stack gone

echo "==> Phase 5 ok: parameter, secret, state file and stack are gone"

rm -f "${IMPORT_LOG}" "${STATE_JSON_FILE}"

echo "==> Phase 6: sweep every object VERSION and assert zero survive"
# The state bucket is versioned: purge all versions on the success path too, only after disarming
# the trap.
cleanup
trap - EXIT INT TERM
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" \
  "import-secret-observed state teardown"
ASSERTIONS_RUN=$((ASSERTIONS_RUN + 1))  # no state version survives

# The floor is a hand-maintained literal on purpose: a derived total would drop along with a
# deleted check.
if [ "${ASSERTIONS_RUN:-0}" -lt 20 ]; then
  echo "FAIL: only ${ASSERTIONS_RUN:-0} of 20 assertions executed -- a block was" >&2
  echo "      skipped, so this run proves less than it claims." >&2
  exit 1
fi

echo "[verify] PASS -- cdkd import persisted the expression, never the decrypted value (issues #2828, #2745); ${ASSERTIONS_RUN} assertions executed"
