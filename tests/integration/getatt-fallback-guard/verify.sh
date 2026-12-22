#!/usr/bin/env bash

set -euo pipefail

# Only a not-found error means gone; the `aws` prefix guard stops a shell "command not found" from
# matching and passing silently.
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

STACK="CdkdGetattFallbackGuardExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
PARAM="${STACK}-param"
CONSUMER_PARAM="${STACK}-param-consumer"
HIER_PROBE_PARAM="/${STACK}/hier/probe"
HIER_CONSUMER_PARAM="/${STACK}/hier/consumer"
LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup"
  set +eu
  [ -f "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  aws ssm delete-parameter --name "${PARAM}" --region "${REGION}" >/dev/null 2>&1 || true
  aws ssm delete-parameter --name "${CONSUMER_PARAM}" --region "${REGION}" >/dev/null 2>&1 || true
  aws ssm delete-parameter --name "${HIER_PROBE_PARAM}" --region "${REGION}" >/dev/null 2>&1 || true
  aws ssm delete-parameter --name "${HIER_CONSUMER_PARAM}" --region "${REGION}" >/dev/null 2>&1 || true
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first" >&2; exit 1; }
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"; cleanup

echo "==> Synth"
node "${LOCAL_DIST}" synth --region "${REGION}" >/dev/null

echo "==> Deploy (EXPECTED to fail on the Fn::GetAtt ARN-shape guard)"
DEPLOY_RC=0
DEPLOY_OUT="$(node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)" || DEPLOY_RC=$?
printf '%s\n' "${DEPLOY_OUT}"
if [ "${DEPLOY_RC}" -eq 0 ]; then
  echo "FAIL: deploy exited 0 — the Fn::GetAtt ARN-shape guard did not fire" >&2
  exit 1
fi
for needle in 'Cannot resolve Fn::GetAtt' 'is not an ARN' 'https://github.com/go-to-k/cdkd/issues'; do
  if ! grep -qF "${needle}" <<<"${DEPLOY_OUT}"; then
    echo "FAIL: deploy output lacks guard message fragment: ${needle}" >&2
    exit 1
  fi
done
echo "    OK: deploy failed (rc=${DEPLOY_RC}) with the actionable guard error"

echo "==> Destroy"
DESTROY_RC=0
DESTROY_OUT="$(node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force 2>&1)" || DESTROY_RC=$?
printf '%s\n' "${DESTROY_OUT}"
if [ "${DESTROY_RC}" -ne 0 ] || grep -qi 'No state found' <<<"${DESTROY_OUT}"; then
  echo "    WARN: cdkd destroy had nothing to destroy (or failed); best-effort direct cleanup"
  aws ssm delete-parameter --name "${PARAM}" --region "${REGION}" >/dev/null 2>&1 || true
  aws ssm delete-parameter --name "${CONSUMER_PARAM}" --region "${REGION}" >/dev/null 2>&1 || true
  aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
  aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
fi

assert_gone "SSM parameter ${PARAM} still exists after destroy" aws ssm get-parameter --name "${PARAM}" --region "${REGION}"
echo "    OK: probe parameter gone"
assert_gone "SSM parameter ${CONSUMER_PARAM} exists (guard fired too late?)" aws ssm get-parameter --name "${CONSUMER_PARAM}" --region "${REGION}"
echo "    OK: consumer parameter gone (was never created)"
assert_gone "state remains" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state gone"

echo "==> Deploy --strict-getatt on the warn-shape attribute (EXPECTED to fail)"
STRICT_RC=0
STRICT_OUT="$(GUARD_PHASE=warn node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --strict-getatt --yes 2>&1)" || STRICT_RC=$?
printf '%s\n' "${STRICT_OUT}"
if [ "${STRICT_RC}" -eq 0 ]; then
  echo "FAIL: deploy --strict-getatt exited 0 — the strict fallback promotion did not fire" >&2
  exit 1
fi
for needle in 'Cannot resolve Fn::GetAtt' 'BogusName' '--strict-getatt'; do
  if ! grep -qF -- "${needle}" <<<"${STRICT_OUT}"; then
    echo "FAIL: strict deploy output lacks message fragment: ${needle}" >&2
    exit 1
  fi
done
echo "    OK: strict deploy failed (rc=${STRICT_RC}) with the promoted fallback error"

STRICT_DESTROY_RC=0
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force >/dev/null 2>&1 || STRICT_DESTROY_RC=$?
if [ "${STRICT_DESTROY_RC}" -ne 0 ]; then
  aws ssm delete-parameter --name "${PARAM}" --region "${REGION}" >/dev/null 2>&1 || true
  aws ssm delete-parameter --name "${CONSUMER_PARAM}" --region "${REGION}" >/dev/null 2>&1 || true
  aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
  aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
fi

echo "==> Deploy default mode on the warn-shape attribute (EXPECTED to succeed)"
WARN_RC=0
WARN_OUT="$(GUARD_PHASE=warn node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)" || WARN_RC=$?
printf '%s\n' "${WARN_OUT}"
if [ "${WARN_RC}" -ne 0 ]; then
  echo "FAIL: default-mode deploy of the warn-shape attribute exited ${WARN_RC} (expected success)" >&2
  exit 1
fi
for needle in 'Unknown attribute BogusName' 'fell back to the physical ID' '--strict-getatt'; do
  if ! grep -qF -- "${needle}" <<<"${WARN_OUT}"; then
    echo "FAIL: default-mode deploy output lacks fragment: ${needle}" >&2
    exit 1
  fi
done
if ! grep -qE '[1-9][0-9]* attribute resolution\(s\) fell back to the physical ID' <<<"${WARN_OUT}"; then
  echo "FAIL: deploy-summary fallback line missing its non-zero count" >&2
  exit 1
fi
echo "    OK: default deploy succeeded with the warn + deploy-summary fallback line"

echo "==> Destroy (phase 3)"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

assert_gone "SSM parameter ${PARAM} still exists after phase-3 destroy" aws ssm get-parameter --name "${PARAM}" --region "${REGION}"
assert_gone "SSM parameter ${CONSUMER_PARAM} still exists after phase-3 destroy" aws ssm get-parameter --name "${CONSUMER_PARAM}" --region "${REGION}"
assert_gone "state remains after phase-3 destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: phase-3 resources + state gone"

# Needs a FRESH stack: with no prior state, only the post-provisioning save can persist the
# created resources.
echo "==> Deploy --strict-getatt with the bogus GetAtt ONLY in an Output (EXPECTED to fail, state persisted)"
OUTPUT_RC=0
OUTPUT_OUT="$(GUARD_PHASE=output-strict node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --strict-getatt --yes 2>&1)" || OUTPUT_RC=$?
printf '%s\n' "${OUTPUT_OUT}"
if [ "${OUTPUT_RC}" -eq 0 ]; then
  echo "FAIL: strict deploy with a bogus Output exited 0 — the output promotion did not fire" >&2
  exit 1
fi
for needle in 'Failed to resolve output BadOutput' '--strict-getatt'; do
  if ! grep -qF -- "${needle}" <<<"${OUTPUT_OUT}"; then
    echo "FAIL: output-strict deploy output lacks fragment: ${needle}" >&2
    exit 1
  fi
done
if ! aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" >/dev/null 2>&1; then
  echo "FAIL: state file missing after the strict output failure — created resources are invisible orphans" >&2
  exit 1
fi
STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)" || { echo "FAIL: could not read the persisted state file for content assertions" >&2; exit 1; }
for needle in '"Probe"' '"Consumer"' "${PARAM}" "${CONSUMER_PARAM}"; do
  if ! grep -qF -- "${needle}" <<<"${STATE_JSON}"; then
    echo "FAIL: persisted state lacks ${needle} after the strict output failure" >&2
    exit 1
  fi
done
echo "    OK: strict output failure exited non-zero (rc=${OUTPUT_RC}) with state recording the created resources"

echo "==> Destroy (phase 4 — proves the persisted state cleans up the resources)"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

assert_gone "SSM parameter ${PARAM} still exists after phase-4 destroy" aws ssm get-parameter --name "${PARAM}" --region "${REGION}"
assert_gone "SSM parameter ${CONSUMER_PARAM} still exists after phase-4 destroy" aws ssm get-parameter --name "${CONSUMER_PARAM}" --region "${REGION}"
assert_gone "state remains after phase-4 destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: phase-4 resources + state gone"

assert_arn_matches() { # usage: assert_arn_matches <label> <probe param> <consumer param>
  local label="$1" probe="$2" consumer="$3" probe_arn consumer_value
  if ! probe_arn="$(aws ssm get-parameter --name "${probe}" --region "${REGION}" --query 'Parameter.ARN' --output text)"; then
    echo "FAIL: ${label}: could not read Parameter.ARN for probe '${probe}' (get-parameter failed)" >&2
    exit 1
  fi
  if ! consumer_value="$(aws ssm get-parameter --name "${consumer}" --region "${REGION}" --query 'Parameter.Value' --output text)"; then
    echo "FAIL: ${label}: could not read Parameter.Value for consumer '${consumer}' (get-parameter failed; probe ARN was '${probe_arn}')" >&2
    exit 1
  fi
  case "${probe_arn}" in
    arn:*:ssm:*:parameter/*) ;;
    *)
      echo "FAIL: ${label}: GetParameter reported no usable ARN for ${probe}: '${probe_arn}'" >&2
      exit 1
      ;;
  esac
  if [ "${consumer_value}" != "${probe_arn}" ]; then
    echo "FAIL: ${label}: consumer value '${consumer_value}' != live Parameter.ARN '${probe_arn}'" >&2
    echo "       (the CONSTRUCTED Arn attribute does not match the ARN AWS holds)" >&2
    exit 1
  fi
  echo "    OK: ${label}: consumer value == live Parameter.ARN (${probe_arn})"
}

state_arn_for() { # usage: state_arn_for <physicalId> -> that resource's attributes.Arn
  local physical="$1" state
  # errexit is cleared inside `$( )`, so failures here need an explicit `return 1`.
  if ! state="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)"; then
    echo "FAIL: could not read the persisted state file to read attributes.Arn for '${physical}'" >&2
    return 1
  fi
  printf '%s' "${state}" | jq -r --arg pid "${physical}" \
    '[.resources | to_entries[] | select(.value.physicalId == $pid) | .value.attributes.Arn // ""] | first // ""'
}

echo "==> Deploy GUARD_PHASE=arn-resolves (EXPECTED to succeed — Fn::GetAtt Arn resolves)"
ARN_RC=0
ARN_OUT="$(GUARD_PHASE=arn-resolves node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)" || ARN_RC=$?
printf '%s\n' "${ARN_OUT}"
if [ "${ARN_RC}" -ne 0 ]; then
  echo "FAIL: arn-resolves deploy exited ${ARN_RC}; Fn::GetAtt [Probe, Arn] must resolve now" >&2
  exit 1
fi
if grep -qF 'is not an ARN' <<<"${ARN_OUT}"; then
  echo "FAIL: arn-resolves deploy hit the *Arn shape guard — the Arn attribute is not cached" >&2
  exit 1
fi
echo "    OK: arn-resolves deploy succeeded without reaching the shape guard"

assert_arn_matches "flat name" "${PARAM}" "${CONSUMER_PARAM}"
assert_arn_matches "hierarchical name" "${HIER_PROBE_PARAM}" "${HIER_CONSUMER_PARAM}"

ARN_BEFORE="$(state_arn_for "${PARAM}")"
HIER_ARN_BEFORE="$(state_arn_for "${HIER_PROBE_PARAM}")"
if [ -z "${ARN_BEFORE}" ] || [ -z "${HIER_ARN_BEFORE}" ]; then
  echo "FAIL: state.json records no attributes.Arn after the arn-resolves deploy (flat='${ARN_BEFORE}' hier='${HIER_ARN_BEFORE}')" >&2
  exit 1
fi
echo "    OK: state.json records attributes.Arn for both probes"

echo "==> Deploy GUARD_PHASE=arn-resolves-update (probe VALUES change -> UPDATE path)"
UPDATE_RC=0
UPDATE_OUT="$(GUARD_PHASE=arn-resolves-update node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes 2>&1)" || UPDATE_RC=$?
printf '%s\n' "${UPDATE_OUT}"
if [ "${UPDATE_RC}" -ne 0 ]; then
  echo "FAIL: arn-resolves-update deploy exited ${UPDATE_RC} (expected success)" >&2
  exit 1
fi

# Check BOTH probes: if HierProbe never took the UPDATE path, its before/after ARN equality passes
# vacuously.
assert_value_rotated() { # usage: assert_value_rotated <label> <param>
  local label="$1" param="$2" value
  if ! value="$(aws ssm get-parameter --name "${param}" --region "${REGION}" --query 'Parameter.Value' --output text)"; then
    echo "FAIL: ${label}: could not read Parameter.Value for '${param}' (get-parameter failed)" >&2
    exit 1
  fi
  if [ "${value}" != "guard-probe-updated" ]; then
    echo "FAIL: ${label}: probe parameter '${param}' value is '${value}', expected 'guard-probe-updated' — the UPDATE path never ran, so the wipe assertion below would be vacuous" >&2
    exit 1
  fi
  echo "    OK: ${label}: probe parameter value rotated (UPDATE path ran)"
}
assert_value_rotated "flat name" "${PARAM}"
assert_value_rotated "hierarchical name" "${HIER_PROBE_PARAM}"

ARN_AFTER="$(state_arn_for "${PARAM}")"
HIER_ARN_AFTER="$(state_arn_for "${HIER_PROBE_PARAM}")"
if [ -z "${ARN_AFTER}" ] || [ -z "${HIER_ARN_AFTER}" ]; then
  echo "FAIL: the update WIPED attributes.Arn from the state record (flat='${ARN_AFTER}' hier='${HIER_ARN_AFTER}')" >&2
  exit 1
fi
if [ "${ARN_AFTER}" != "${ARN_BEFORE}" ] || [ "${HIER_ARN_AFTER}" != "${HIER_ARN_BEFORE}" ]; then
  echo "FAIL: attributes.Arn changed across an in-place update (flat '${ARN_BEFORE}' -> '${ARN_AFTER}', hier '${HIER_ARN_BEFORE}' -> '${HIER_ARN_AFTER}')" >&2
  exit 1
fi
echo "    OK: attributes.Arn survived the update unchanged in the persisted state record"

assert_arn_matches "flat name after update" "${PARAM}" "${CONSUMER_PARAM}"
assert_arn_matches "hierarchical name after update" "${HIER_PROBE_PARAM}" "${HIER_CONSUMER_PARAM}"

echo "==> Destroy (phases 5-6)"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

assert_gone "SSM parameter ${PARAM} still exists after the arn-resolves destroy" aws ssm get-parameter --name "${PARAM}" --region "${REGION}"
assert_gone "SSM parameter ${CONSUMER_PARAM} still exists after the arn-resolves destroy" aws ssm get-parameter --name "${CONSUMER_PARAM}" --region "${REGION}"
assert_gone "SSM parameter ${HIER_PROBE_PARAM} still exists after the arn-resolves destroy" aws ssm get-parameter --name "${HIER_PROBE_PARAM}" --region "${REGION}"
assert_gone "SSM parameter ${HIER_CONSUMER_PARAM} still exists after the arn-resolves destroy" aws ssm get-parameter --name "${HIER_CONSUMER_PARAM}" --region "${REGION}"
assert_gone "state remains after the arn-resolves destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: phase 5-6 resources + state gone"

echo ""
echo "[verify] PASS — getatt-fallback-guard: ARN-shape hard-fail, --strict-getatt promotion, default-mode summary line, strict-output state persistence, and the issue-1824 positive Arn resolution (flat + hierarchical, create + update) all verified, cleanup clean"
