#!/usr/bin/env bash
# verify.sh — cdkd integ for go-to-k/cdkd#8241 (two #6610 sibling pairs):
#   AWS::Route53::HostedZone       <- AWS::Route53::QueryLoggingConfig (whole key)
#   AWS::AccessAnalyzer::Analyzer  <- AWS::AccessAnalyzer::ArchiveRule (by RuleName)
#
# Phases:
#   1. Deploy: the analyzer declares rule cdkd-own. `cdkd drift` exits 0.
#      CDKD_TEST_UPDATE=rule then adds the sibling rule cdkd-sibling with the
#      analyzer unchanged, so its baseline lacks it (premise, read from state).
#      `cdkd drift` exits 0 (before the fix it reported cdkd-sibling as
#      ArchiveRules drift, exit 1).
#   2. Add rule cdkd-stranger OUT OF BAND: `cdkd drift` exits 1 naming it, never
#      cdkd-sibling; `--revert -y` deletes the stranger ONLY.
#   3. CDKD_TEST_UPDATE=rule,comment UPDATES the zone while its query logging config
#      exists, so the zone's re-captured baseline holds the config (premise).
#      `cdkd drift` exits 0.
#   4. CDKD_TEST_UPDATE=rule,comment,noqlc removes the config; the zone is unchanged.
#      The deploy leaves the zone's baseline at `{}`, so `cdkd drift` exits 0
#      (before the fix the baseline kept the config: drift exit 1, and
#      `--revert` re-created it). `--revert -y` then leaves the zone without one.
#   5. Destroy + gone-probes.
#
# Required env vars:
#   STATE_BUCKET — cdkd state bucket (e.g. cdkd-state-{accountId})
#   AWS_REGION   — must be us-east-1 (Route 53 query logs need a us-east-1 log group)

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

cd "$(dirname "$0")"
# shellcheck source=../revert-identity.sh
. ../revert-identity.sh

STACK="CdkdDriftSiblingQueryLoggingArchiveRuleExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
ANALYZER="cdkd-drift-sibling-analyzer"
LOG_GROUP="/aws/route53/cdkd-drift-sibling-qlc"
POLICY_NAME="cdkd-drift-sibling-qlc"
# The phases set the mode; an inherited value would deploy one early.
unset CDKD_TEST_UPDATE
DRIFT_LOG=""
REVERT_DIR=""
ZONE_ID=""
STRANGER=""

# We are in the fixture dir, three levels below repo root.
LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup: destroying any leftover stack + state"
  set +eu
  rm -f "${DRIFT_LOG:-}"
  rm -f "${REVERT_DIR:-/nonexistent}"/revert-ids-* 2>/dev/null
  rmdir "${REVERT_DIR:-/nonexistent}" 2>/dev/null
  if [ -n "${STRANGER:-}" ]; then
    aws accessanalyzer delete-archive-rule --region "${REGION}" --analyzer-name "${ANALYZER}" \
      --rule-name "${STRANGER}" >/dev/null 2>&1
  fi
  if [ -x "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" \
      --region "${REGION}" --force >/dev/null 2>&1
  fi
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/rollback-journal.json" >/dev/null 2>&1
  fi
  set -eu
}

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET env var is required" >&2
  exit 1
fi
if [ "${REGION}" != "us-east-1" ]; then
  echo "FAIL: AWS_REGION must be us-east-1 (got ${REGION}): Route 53 query logs need a us-east-1 log group" >&2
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
# Created AFTER the pre-run cleanup above, which removes it (go-to-k/cdkd#6639).
REVERT_DIR="$(mktemp -d)"

# Premise: no analyzer of the fixture's name survived the cleanup (a crashed
# run's leftover would fail the create with a name conflict).
if aws accessanalyzer get-analyzer --region "${REGION}" --analyzer-name "${ANALYZER}" >/dev/null 2>&1; then
  echo "FAIL: premise: analyzer ${ANALYZER} exists outside cdkd state; delete it first" >&2
  exit 1
fi
# Premise: the account-level analyzer quota is 1 per region.
OTHER_ANALYZERS="$(aws accessanalyzer list-analyzers --region "${REGION}" --type ACCOUNT \
  --query "analyzers[?name!='${ANALYZER}'].name" --output text)"
if [ -n "${OTHER_ANALYZERS}" ] && [ "${OTHER_ANALYZERS}" != "None" ]; then
  echo "FAIL: premise: the region already has an account analyzer (${OTHER_ANALYZERS}); the quota is 1" >&2
  exit 1
fi

# The analyzer's live archive rule names, sorted and space-joined.
rules() {
  aws accessanalyzer list-archive-rules --region "${REGION}" --analyzer-name "${ANALYZER}" \
    --query 'archiveRules[].ruleName' --output text | tr -s ' \t' '\n' | { grep -v -e '^$' -e '^None$' || true; } \
    | sort | tr '\n' ' ' | sed 's/ $//'
}
# Polled up to 60 s until it equals the wanted set; a different set after that fails.
expect_rules() { # usage: expect_rules <label> <want>
  local got="" i
  for i in $(seq 1 12); do
    if ! got="$(rules)"; then
      echo "FAIL: list-archive-rules ${ANALYZER} failed" >&2
      exit 1
    fi
    [ "${got}" = "$2" ] && break
    [ "${i}" -lt 12 ] && sleep 5
  done
  if [ "${got}" != "$2" ]; then
    echo "FAIL: $1 archive rules: want [$2], got [${got}]" >&2
    exit 1
  fi
  echo "    ok: $1 archive rules [${got}]"
}
# How many query logging configs the zone has live.
live_configs() {
  aws route53 list-query-logging-configs --hosted-zone-id "${ZONE_ID}" \
    --query 'length(QueryLoggingConfigs)' --output text
}
# Polled up to 60 s like expect_rules.
expect_configs() { # usage: expect_configs <label> <want count>
  local got="" i
  for i in $(seq 1 12); do
    if ! got="$(live_configs)"; then
      echo "FAIL: list-query-logging-configs ${ZONE_ID} failed" >&2
      exit 1
    fi
    [ "${got}" = "$2" ] && break
    [ "${i}" -lt 12 ] && sleep 5
  done
  if [ "${got}" != "$2" ]; then
    echo "FAIL: $1 query logging configs: want $2, got ${got}" >&2
    exit 1
  fi
  echo "    ok: $1 query logging configs ${got}"
}
# The zone record's recorded QueryLoggingConfig, as compact JSON.
zone_baseline() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - \
    | jq -c '.resources.Zone.observedProperties.QueryLoggingConfig // "absent"'
}
run_drift() { # usage: run_drift [extra drift flags...] -> sets DRIFT_RC; output in DRIFT_LOG
  [ -n "${DRIFT_LOG}" ] || DRIFT_LOG="$(mktemp)"
  set +e
  node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" "$@" \
    >"${DRIFT_LOG}" 2>&1
  DRIFT_RC=$?
  set -e
  sed 's/^/    | /' "${DRIFT_LOG}"
}
expect_drift_rc() { # usage: expect_drift_rc <want> <phase label>
  if [ "${DRIFT_RC}" != "$1" ]; then
    echo "FAIL: $2: cdkd drift exited ${DRIFT_RC}, want $1" >&2
    exit 1
  fi
}

echo "==> Phase 1: deploy (no sibling rule yet)"
node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
ZONE_ID="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '.outputs.ZoneId // empty')"
case "${ZONE_ID}" in Z?*) ;; *) echo "FAIL: ZoneId output is not a hosted zone id: '${ZONE_ID}'" >&2; exit 1 ;; esac
expect_rules "Phase 1" "cdkd-own"
expect_configs "Phase 1" 1
run_drift
expect_drift_rc 0 "Phase 1"

echo "==> Phase 1b: add the sibling archive rule (analyzer unchanged)"
CDKD_TEST_UPDATE=rule node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --yes
expect_rules "Phase 1b" "cdkd-own cdkd-sibling"
ANALYZER_BASELINE="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - \
  | jq -r '[.resources.Analyzer.observedProperties.ArchiveRules[]?.RuleName] | sort | join(" ")')"
if [ "${ANALYZER_BASELINE}" != "cdkd-own" ]; then
  echo "FAIL: premise: Phase 1b: the analyzer's baseline holds [${ANALYZER_BASELINE}], want [cdkd-own], so the phase cannot discriminate" >&2
  exit 1
fi
echo "    ok: Phase 1b analyzer baseline [${ANALYZER_BASELINE}]"
run_drift
expect_drift_rc 0 "Phase 1b"

echo "==> Phase 2: an out-of-band archive rule is drift; --revert deletes it alone"
STRANGER="cdkd-stranger"
aws accessanalyzer create-archive-rule --region "${REGION}" --analyzer-name "${ANALYZER}" \
  --rule-name "${STRANGER}" --filter '{"isPublic":{"eq":["true"]}}'
expect_rules "Phase 2 (out-of-band)" "cdkd-own cdkd-sibling cdkd-stranger"
run_drift
expect_drift_rc 1 "Phase 2"
# Sentinel: the drifted block must be the analyzer's, so a reworded report
# cannot pass the rule-name greps below vacuously.
if ! grep -q "(AWS::AccessAnalyzer::Analyzer)" "${DRIFT_LOG}"; then
  echo "FAIL: Phase 2: no AWS::AccessAnalyzer::Analyzer drift block — the report wording drifted" >&2
  exit 1
fi
if ! grep -qF "${STRANGER}" "${DRIFT_LOG}"; then
  echo "FAIL: Phase 2: the drift report does not name the out-of-band rule" >&2
  exit 1
fi
if grep -qF "cdkd-sibling" "${DRIFT_LOG}"; then
  echo "FAIL: Phase 2: the drift report names the sibling-owned rule cdkd-sibling" >&2
  exit 1
fi
revert_identity_snapshot "${REVERT_DIR}/revert-ids-1-before" "${STACK}" Analyzer || exit 1
run_drift --revert -y
revert_identity_verify "${REVERT_DIR}/revert-ids-1-before" "${REVERT_DIR}/revert-ids-1-after" 1 "${DRIFT_LOG}" || exit 1
expect_drift_rc 0 "Phase 2 (--revert)"
expect_rules "Phase 2 (after --revert)" "cdkd-own cdkd-sibling"
STRANGER=""

echo "==> Phase 3: UPDATE the zone while its query logging config exists"
CDKD_TEST_UPDATE=rule,comment node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --yes
expect_configs "Phase 3" 1
BASELINE="$(zone_baseline)"
case "${BASELINE}" in
  *CloudWatchLogsLogGroupArn*) echo "    ok: Phase 3 zone baseline holds the config" ;;
  *) echo "FAIL: premise: Phase 3: the zone's re-captured baseline does not hold the config (${BASELINE}), so Phase 4 cannot discriminate" >&2; exit 1 ;;
esac
run_drift
expect_drift_rc 0 "Phase 3"

echo "==> Phase 4: remove the query logging config (zone unchanged)"
CDKD_TEST_UPDATE=rule,comment,noqlc node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --yes
expect_configs "Phase 4" 0
BASELINE="$(zone_baseline)"
if [ "${BASELINE}" != "{}" ]; then
  echo "FAIL: Phase 4: the zone's baseline still holds the removed config: ${BASELINE}" >&2
  exit 1
fi
echo "    ok: Phase 4 zone baseline {}"
run_drift
expect_drift_rc 0 "Phase 4"
if grep -qF "QueryLoggingConfig" "${DRIFT_LOG}"; then
  echo "FAIL: Phase 4: the drift report names QueryLoggingConfig" >&2
  exit 1
fi
revert_identity_snapshot "${REVERT_DIR}/revert-ids-2-before" "${STACK}" Zone || exit 1
run_drift --revert -y
revert_identity_verify "${REVERT_DIR}/revert-ids-2-before" "${REVERT_DIR}/revert-ids-2-after" 1 "${DRIFT_LOG}" || exit 1
expect_drift_rc 0 "Phase 4 (--revert)"
expect_configs "Phase 4 (after --revert)" 0

echo "==> Phase 5: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "hosted zone ${ZONE_ID} leaked" aws route53 get-hosted-zone --id "${ZONE_ID}"
assert_gone "analyzer ${ANALYZER} leaked" aws accessanalyzer get-analyzer --region "${REGION}" --analyzer-name "${ANALYZER}"
LEFT_GROUPS="$(aws logs describe-log-groups --region "${REGION}" --log-group-name-prefix "${LOG_GROUP}" \
  --query "length(logGroups[?logGroupName=='${LOG_GROUP}'])" --output text)"
[ "${LEFT_GROUPS}" = "0" ] || { echo "FAIL: log group ${LOG_GROUP} leaked" >&2; exit 1; }
LEFT_POLICIES="$(aws logs describe-resource-policies --region "${REGION}" \
  --query "length(resourcePolicies[?policyName=='${POLICY_NAME}'])" --output text)"
[ "${LEFT_POLICIES}" = "0" ] || { echo "FAIL: resource policy ${POLICY_NAME} leaked" >&2; exit 1; }
assert_gone "state ${STATE_KEY} leaked" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

trap - EXIT INT TERM
rm -f "${DRIFT_LOG:-}"
rm -f "${REVERT_DIR}"/revert-ids-*
rmdir "${REVERT_DIR}"
echo "PASS: drift-sibling-query-logging-archive-rule"
