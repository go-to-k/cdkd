#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")"

export AWS_PAGER=""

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

# The state bucket is versioned and will hold the secret: `aws s3 rm` leaves old versions
# readable.
. ../s3-versions.sh
. ../state-schema-version.sh

STACK="CdkdSchemaV9ToV10Migration"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"

MARKED_PARAM_NAME="/cdkd/schema-v9-to-v10-migration/marked"
CONTROL_PARAM_NAME="/cdkd/schema-v9-to-v10-migration/control"
SECRET_NAME="cdkd/schema-v9-to-v10-migration/secret"
CONTROL_TEMPLATE_VALUE="control-template-literal"
FALSE_BRANCH_LITERAL="dev-placeholder"
FALSE_BRANCH_LITERAL_UPDATED="dev-placeholder-updated"
MARKED_LOGICAL_ID="MarkedProbe"
CONTROL_LOGICAL_ID="ControlProbe"

# Use a different live value before each refresh, proving that phase really read AWS.
CONTROL_LIVE_A="control-live-value-a"
CONTROL_LIVE_B="control-live-value-b"
CONTROL_LIVE_C="control-live-value-c"

V9_CDKD_VERSION="0.288.7"
V9_TMPDIR=""
STATE_FILE=""
STATE_EDIT_FILE=""

LOCAL_DIST="${PWD}/../../../dist/cli.js"

# Read from dist/, not a possibly newer src/: the readable list's last entry is the newest
# version.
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
if [ "${LOCAL_SCHEMA_VERSION}" -lt 10 ]; then
  echo "FAIL: STATE_SCHEMA_VERSION_CURRENT is ${LOCAL_SCHEMA_VERSION}; this fixture needs a v10+ local binary" >&2
  exit 1
fi

if ! command -v openssl >/dev/null 2>&1; then
  echo "FAIL: openssl is required to generate this fixture's unique secret plaintext" >&2
  exit 1
fi
SECRET_PLAINTEXT="cdkd-2944-needle-$(openssl rand -hex 16)"

# Bumped by every assertion. The floor checked at the end stays a hand-kept literal: a derived
# total would drop along with a deleted assertion block.
ASSERTIONS_RUN=0

cleanup() {
  rc=$?
  set +eu
  echo "==> cleanup (rc=${rc})"

  case "${STACK}" in
    CdkdSchemaV9ToV10?*) ;;
    *)
      echo "WARN: teardown sweep refused -- STACK='${STACK}' is outside this fixture's scope" >&2
      # Re-arm before `return`, or the caller keeps running with `set +eu`.
      set -eu
      return
      ;;
  esac

  if [ -f "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" \
      --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi

  for param in "${MARKED_PARAM_NAME}" "${CONTROL_PARAM_NAME}"; do
    aws ssm delete-parameter --name "${param}" --region "${REGION}" >/dev/null 2>&1
  done
  aws secretsmanager delete-secret --secret-id "${SECRET_NAME}" \
    --force-delete-without-recovery --region "${REGION}" >/dev/null 2>&1

  aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/state.json" >/dev/null 2>&1
  aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
  aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/rollback-journal.json" >/dev/null 2>&1

  # Noncurrent only: on failure paths the live state.json may be the only record of standing
  # resources.
  s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX:-}" noncurrent || true

  if [ -n "${V9_TMPDIR}" ] && [ -d "${V9_TMPDIR}" ]; then
    rm -rf "${V9_TMPDIR}"
  fi
  rm -f "${STATE_FILE:-}" "${STATE_EDIT_FILE:-}"

  # Must stay last: the pre-run `cleanup || true` runs in this shell and would leave `set +eu` on.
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
  echo "FAIL: local v10 binary not built at ${LOCAL_DIST} — run 'vp run build' from repo root first" >&2
  exit 1
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  pnpm install --ignore-workspace --prefer-offline
fi

echo "==> Pre-run cleanup (drop any stranded state / AWS objects from a prior failed integ)"
cleanup || true

# Create these after the pre-run cleanup, which deletes both paths.
STATE_FILE="$(mktemp)"
STATE_EDIT_FILE="$(mktemp)"

# Never print state or the needle unmasked: state.json deliberately holds the secret plaintext in
# Phase 2.

mask_needle() { # usage: mask_needle <text>
  printf '%s' "${1//${SECRET_PLAINTEXT}/<SECRET-PLAINTEXT-REDACTED>}"
}

state_summary() { # keys and version only — structurally incapable of carrying a value
  jq '{version, stackName, region, resources: (.resources | keys)}' "${STATE_FILE}"
}

redacted_row() { # usage: redacted_row <logicalId>
  jq --arg lid "$1" --arg needle "${SECRET_PLAINTEXT}" \
    '.resources[$lid] | walk(if type == "string" then gsub($needle; "<SECRET-PLAINTEXT-REDACTED>") else . end)' \
    "${STATE_FILE}"
}

needle_paths() { # the dotted paths whose scalar contains the needle — paths only, never values
  jq -r --arg needle "${SECRET_PLAINTEXT}" \
    '[paths(scalars) as $p | select(getpath($p) | tostring | contains($needle)) | ($p | map(tostring) | join("."))] | .[]' \
    "${STATE_FILE}"
}

fetch_state() { # usage: fetch_state <label>
  # No `|| true` here: a failed read must abort, not look like an absent field.
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${STATE_FILE}" >/dev/null
  if [ ! -s "${STATE_FILE}" ]; then
    echo "FAIL: $1: s3://${STATE_BUCKET}/${STATE_KEY} is empty" >&2
    exit 1
  fi
}

assert_version() { # usage: assert_version <label> <expected>
  local v
  v="$(jq -r '.version' "${STATE_FILE}")"
  if [ "${v}" != "$2" ]; then
    echo "FAIL: $1: state.version is ${v}, expected $2" >&2
    state_summary >&2
    exit 1
  fi
  echo "    OK: $1: state.version == $2"
  ASSERTIONS_RUN=$((ASSERTIONS_RUN + 1))
}

# The binary writes the version the record's shape needs, not its newest.
assert_version_by_shape() { # <label>
  local expected
  expected="$(expected_state_schema_version "${STATE_FILE}")"
  if [ -z "${expected}" ]; then
    echo "FAIL: $1: could not derive the expected schema version from state.json" >&2
    exit 1
  fi
  assert_version "$1 (the version its records' shape needs: 18 versionsSent / 17 noEchoValueMacs / 16)" "${expected}"
}

assert_resource_present() { # usage: assert_resource_present <label> <logicalId>
  local t
  t="$(jq -r --arg lid "$2" '.resources[$lid].resourceType // "absent"' "${STATE_FILE}")"
  if [ "${t}" != "AWS::SSM::Parameter" ]; then
    echo "FAIL: $1: resource '$2' is not in state as an SSM parameter (resourceType=${t})" >&2
    state_summary >&2
    exit 1
  fi
  echo "    OK: $1: resource '$2' is in state"
  ASSERTIONS_RUN=$((ASSERTIONS_RUN + 1))
}

assert_marker() { # usage: assert_marker <label> <logicalId> <true|absent>
  local m
  m="$(jq -r --arg lid "$2" '.resources[$lid].observedBaselineRefused // "absent"' "${STATE_FILE}")"
  if [ "${m}" != "$3" ]; then
    echo "FAIL: $1: ${2}.observedBaselineRefused is '${m}', expected '$3'" >&2
    redacted_row "$2" >&2
    exit 1
  fi
  echo "    OK: $1: ${2}.observedBaselineRefused == $3"
  ASSERTIONS_RUN=$((ASSERTIONS_RUN + 1))
}

assert_observed_present() { # usage: assert_observed_present <label> <logicalId> <true|false>
  local h
  h="$(jq -r --arg lid "$2" '.resources[$lid] | has("observedProperties")' "${STATE_FILE}")"
  if [ "${h}" != "$3" ]; then
    echo "FAIL: $1: ${2} has(observedProperties) is '${h}', expected '$3'" >&2
    redacted_row "$2" >&2
    exit 1
  fi
  echo "    OK: $1: ${2} has(observedProperties) == $3"
  ASSERTIONS_RUN=$((ASSERTIONS_RUN + 1))
}

assert_observed_value() { # usage: assert_observed_value <label> <logicalId> <expected>
  local v
  v="$(jq -r --arg lid "$2" '.resources[$lid].observedProperties.Value // "absent"' "${STATE_FILE}")"
  if [ "${v}" != "$3" ]; then
    echo "FAIL: $1: ${2}.observedProperties.Value is '$(mask_needle "${v}")', expected '$(mask_needle "$3")'" >&2
    redacted_row "$2" >&2
    exit 1
  fi
  echo "    OK: $1: ${2}.observedProperties.Value == $3"
  ASSERTIONS_RUN=$((ASSERTIONS_RUN + 1))
}

assert_properties_value() { # usage: assert_properties_value <label> <logicalId> <expected>
  local v
  v="$(jq -r --arg lid "$2" '.resources[$lid].properties.Value // "absent"' "${STATE_FILE}")"
  if [ "${v}" != "$3" ]; then
    echo "FAIL: $1: ${2}.properties.Value is '$(mask_needle "${v}")', expected '$(mask_needle "$3")'" >&2
    redacted_row "$2" >&2
    exit 1
  fi
  echo "    OK: $1: ${2}.properties.Value == $3"
  ASSERTIONS_RUN=$((ASSERTIONS_RUN + 1))
}

assert_no_plaintext() { # usage: assert_no_plaintext <label>
  if grep -qF -- "${SECRET_PLAINTEXT}" "${STATE_FILE}"; then
    echo "FAIL: $1: the secret PLAINTEXT is present in state.json (GHSA-p5qg-v9gv-hc7w direction)" >&2
    echo "      leaking path(s) — the VALUES are deliberately not printed:" >&2
    needle_paths >&2
    exit 1
  fi
  echo "    OK: $1: no secret plaintext anywhere in state.json"
  ASSERTIONS_RUN=$((ASSERTIONS_RUN + 1))
}

assert_has_plaintext() { # usage: assert_has_plaintext <label> <why-this-is-the-bug>
  if ! grep -qF -- "${SECRET_PLAINTEXT}" "${STATE_FILE}"; then
    echo "FAIL: $1: the secret plaintext did NOT reach state.json, so the bug this" >&2
    echo "      fixture reproduces is not reproducible under the pinned binary" >&2
    echo "      @go-to-k/cdkd@${V9_CDKD_VERSION}. $2" >&2
    echo "      A fixture that cannot show the bug cannot show the fix — check V9_CDKD_VERSION." >&2
    state_summary >&2
    exit 1
  fi
  echo "    OK (bug reproduced): $1: the secret plaintext IS in the v9 state.json"
  ASSERTIONS_RUN=$((ASSERTIONS_RUN + 1))
}

assert_param_value() { # usage: assert_param_value <label> <param-name> <expected>
  local v
  if ! v="$(aws ssm get-parameter --name "$2" --region "${REGION}" \
    --query 'Parameter.Value' --output text)"; then
    echo "FAIL: $1: could not read live parameter '$2'" >&2
    exit 1
  fi
  if [ "${v}" != "$3" ]; then
    echo "FAIL: $1: live parameter '$2' holds '$(mask_needle "${v}")', expected '$(mask_needle "$3")'" >&2
    exit 1
  fi
  echo "    OK: $1: live parameter '$2' holds the expected value"
  ASSERTIONS_RUN=$((ASSERTIONS_RUN + 1))
}

put_control_value() { # usage: put_control_value <value>
  aws ssm put-parameter --name "${CONTROL_PARAM_NAME}" --type String \
    --value "$1" --overwrite --region "${REGION}" >/dev/null
}

echo "==> Phase 0: create the secret + both parameters OUT OF BAND"
# DeleteSecret is async even when forced: CreateSecret on that name fails until the delete
# settles.
SECRET_READY=0
for _ in 1 2 3 4 5 6 7 8 9 10 11 12; do
  if gone_probe aws secretsmanager describe-secret \
       --secret-id "${SECRET_NAME}" --region "${REGION}"; then
    SECRET_READY=1
    break
  fi
  sleep 5
done
if [ "${SECRET_READY}" -ne 1 ]; then
  echo "FAIL: secret ${SECRET_NAME} still exists 60s into the run — a previous run's" >&2
  echo "      teardown did not settle, and creating it now would fail on a name that" >&2
  echo "      is still being deleted." >&2
  exit 1
fi

aws secretsmanager create-secret --name "${SECRET_NAME}" \
  --description "cdkd schema v9->v10 migration integ fixture (issue #2944)" \
  --secret-string "${SECRET_PLAINTEXT}" --region "${REGION}" >/dev/null

aws ssm put-parameter --name "${MARKED_PARAM_NAME}" --type String \
  --value "${SECRET_PLAINTEXT}" --overwrite --region "${REGION}" >/dev/null

put_control_value "${CONTROL_TEMPLATE_VALUE}"

assert_param_value "premise" "${MARKED_PARAM_NAME}" "${SECRET_PLAINTEXT}"

echo "==> Phase 1: import under the v9 binary (@go-to-k/cdkd@${V9_CDKD_VERSION})"
V9_TMPDIR=$(mktemp -d)
echo "    installing @go-to-k/cdkd@${V9_CDKD_VERSION} into ${V9_TMPDIR}"
( cd "${V9_TMPDIR}" && npm init -y >/dev/null && npm install --no-audit --no-fund "@go-to-k/cdkd@${V9_CDKD_VERSION}" >/dev/null )
V9_BIN="${V9_TMPDIR}/node_modules/@go-to-k/cdkd/dist/cli.js"
if [ ! -f "${V9_BIN}" ]; then
  echo "FAIL: v9 binary not found at ${V9_BIN} after install" >&2
  exit 1
fi

# `cdkd import` has no `--region`, so the region comes from AWS_REGION.
CDKD_TEST_SCHEMA_PHASE=import AWS_REGION="${REGION}" node "${V9_BIN}" import "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --yes

fetch_state "v9 import"
assert_version "v9 import" 9
assert_resource_present "v9 import" "${MARKED_LOGICAL_ID}"
assert_resource_present "v9 import" "${CONTROL_LOGICAL_ID}"

assert_observed_present "v9 import" "${MARKED_LOGICAL_ID}" false
assert_properties_value "v9 import" "${MARKED_LOGICAL_ID}" "${FALSE_BRANCH_LITERAL}"
assert_marker "v9 import (pin check)" "${MARKED_LOGICAL_ID}" absent
assert_observed_present "v9 import" "${CONTROL_LOGICAL_ID}" true
assert_observed_value "v9 import" "${CONTROL_LOGICAL_ID}" "${CONTROL_TEMPLATE_VALUE}"
assert_no_plaintext "v9 import"

echo "==> Phase 2: THE BUG — 'state refresh-observed' under the v9 binary refills the refused baseline"
AWS_REGION="${REGION}" node "${V9_BIN}" state refresh-observed "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --stack-region "${REGION}" --yes

fetch_state "v9 refresh-observed"
assert_version "v9 refresh-observed" 9
assert_has_plaintext "v9 refresh-observed" \
  "Expected the refused baseline to be refilled with the live parameter's value."
assert_observed_value "v9 refresh-observed (leak position)" "${MARKED_LOGICAL_ID}" "${SECRET_PLAINTEXT}"

echo "==> Phase 3: reset — drop the poisoned record and sweep its object VERSIONS"
node "${LOCAL_DIST}" state orphan "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --stack-region "${REGION}" --force

s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" \
  "schema-v9-to-v10-migration poisoned-v9-record reset"
ASSERTIONS_RUN=$((ASSERTIONS_RUN + 1))

echo "==> Phase 4: re-import under the v9 binary — the CLEAN pre-v10 record"
CDKD_TEST_SCHEMA_PHASE=import AWS_REGION="${REGION}" node "${V9_BIN}" import "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --yes

fetch_state "v9 re-import"
assert_version "v9 re-import" 9
assert_observed_present "v9 re-import" "${MARKED_LOGICAL_ID}" false
assert_marker "v9 re-import (pin check)" "${MARKED_LOGICAL_ID}" absent
assert_no_plaintext "v9 re-import"

echo "==> Phase 5: the local v10 binary READS the v9 record (no user action, no rewrite)"
node "${LOCAL_DIST}" state show "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --stack-region "${REGION}" >/dev/null
echo "    OK: v10 binary read the v9 state cleanly"
ASSERTIONS_RUN=$((ASSERTIONS_RUN + 1))

fetch_state "v10 read-only state show"
assert_version "v10 read-only state show" 9

echo "==> Phase 6: import under the LOCAL binary — version 10 AND the marker, set by the REAL import"
put_control_value "${CONTROL_LIVE_A}"

CDKD_TEST_SCHEMA_PHASE=import AWS_REGION="${REGION}" node "${LOCAL_DIST}" import "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --force --yes

fetch_state "v10 import"
assert_version_by_shape "v10 import"
assert_resource_present "v10 import" "${MARKED_LOGICAL_ID}"
assert_resource_present "v10 import" "${CONTROL_LOGICAL_ID}"
assert_marker "v10 import" "${MARKED_LOGICAL_ID}" true
assert_observed_present "v10 import" "${MARKED_LOGICAL_ID}" false
assert_properties_value "v10 import" "${MARKED_LOGICAL_ID}" "${FALSE_BRANCH_LITERAL}"
assert_marker "v10 import (control)" "${CONTROL_LOGICAL_ID}" absent
assert_observed_present "v10 import (control)" "${CONTROL_LOGICAL_ID}" true
assert_observed_value "v10 import (control)" "${CONTROL_LOGICAL_ID}" "${CONTROL_LIVE_A}"
assert_no_plaintext "v10 import"

echo "==> Phase 7: 'state refresh-observed' under the local binary honours the marker"
put_control_value "${CONTROL_LIVE_B}"

REFRESH_OUT="$(AWS_REGION="${REGION}" node "${LOCAL_DIST}" state refresh-observed "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --stack-region "${REGION}" --yes 2>&1)" || { echo "${REFRESH_OUT}" >&2; exit 1; }
echo "${REFRESH_OUT}"
if ! grep -q "1 resource(s) refreshed" <<<"${REFRESH_OUT}"; then
  echo "FAIL: the control was not the one resource refreshed" >&2
  exit 1
fi

fetch_state "v10 refresh-observed"
assert_version_by_shape "v10 refresh-observed"
assert_marker "v10 refresh-observed" "${MARKED_LOGICAL_ID}" true
assert_observed_present "v10 refresh-observed" "${MARKED_LOGICAL_ID}" false
# A declared value changed outside cdkd stays as recorded (#9584).
assert_observed_value "v10 refresh-observed (control)" "${CONTROL_LOGICAL_ID}" "${CONTROL_LIVE_A}"
assert_no_plaintext "v10 refresh-observed"

echo "==> Phase 8: the DEPLOY-START auto-refresh arm"
jq --arg lid "${CONTROL_LOGICAL_ID}" 'del(.resources[$lid].observedProperties)' \
  "${STATE_FILE}" > "${STATE_EDIT_FILE}"

MARKED_ROW_BEFORE="$(jq -c --arg lid "${MARKED_LOGICAL_ID}" '.resources[$lid]' "${STATE_FILE}")"
MARKED_ROW_AFTER="$(jq -c --arg lid "${MARKED_LOGICAL_ID}" '.resources[$lid]' "${STATE_EDIT_FILE}")"
if [ "${MARKED_ROW_BEFORE}" != "${MARKED_ROW_AFTER}" ]; then
  echo "FAIL: the control-condition edit changed the MARKED row — it must touch only the control" >&2
  echo "      before: ${MARKED_ROW_BEFORE}" >&2
  echo "      after : ${MARKED_ROW_AFTER}" >&2
  exit 1
fi
if [ "$(jq -r --arg lid "${CONTROL_LOGICAL_ID}" '.resources[$lid] | has("observedProperties")' "${STATE_EDIT_FILE}")" != "false" ]; then
  echo "FAIL: the control-condition edit did not remove the control's baseline, so the" >&2
  echo "      auto-refresh arm below would have no candidate and its control would be vacuous" >&2
  exit 1
fi
ASSERTIONS_RUN=$((ASSERTIONS_RUN + 1))
aws s3 cp "${STATE_EDIT_FILE}" "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null

put_control_value "${CONTROL_LIVE_C}"

CDKD_TEST_SCHEMA_PHASE=deploy node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

assert_param_value "phase 8 no-change proof" "${MARKED_PARAM_NAME}" "${SECRET_PLAINTEXT}"

fetch_state "v10 deploy (auto-refresh)"
assert_version_by_shape "v10 deploy (auto-refresh)"
assert_marker "v10 deploy (auto-refresh)" "${MARKED_LOGICAL_ID}" true
assert_observed_present "v10 deploy (auto-refresh)" "${MARKED_LOGICAL_ID}" false
# The baseline is back, at the declared value: drift reports the outside change.
assert_observed_value "v10 deploy (auto-refresh control)" "${CONTROL_LOGICAL_ID}" "${CONTROL_TEMPLATE_VALUE}"
assert_no_plaintext "v10 deploy (auto-refresh)"

echo "==> Phase 9: the CLEAR — a deploy that genuinely UPDATES the marked resource"
CDKD_TEST_SCHEMA_PHASE=deploy-update node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

assert_param_value "v10 deploy (update)" "${MARKED_PARAM_NAME}" "${FALSE_BRANCH_LITERAL_UPDATED}"

fetch_state "v10 deploy (update)"
assert_version_by_shape "v10 deploy (update)"
assert_marker "v10 deploy (update)" "${MARKED_LOGICAL_ID}" absent
assert_observed_present "v10 deploy (update)" "${MARKED_LOGICAL_ID}" true
assert_observed_value "v10 deploy (update)" "${MARKED_LOGICAL_ID}" "${FALSE_BRANCH_LITERAL_UPDATED}"
assert_properties_value "v10 deploy (update)" "${MARKED_LOGICAL_ID}" "${FALSE_BRANCH_LITERAL_UPDATED}"
assert_no_plaintext "v10 deploy (update)"

echo "==> Phase 10: destroy"
CDKD_TEST_SCHEMA_PHASE=deploy-update node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

assert_gone "marked parameter still exists after destroy" \
  aws ssm get-parameter --name "${MARKED_PARAM_NAME}" --region "${REGION}"
ASSERTIONS_RUN=$((ASSERTIONS_RUN + 1))
assert_gone "control parameter still exists after destroy" \
  aws ssm get-parameter --name "${CONTROL_PARAM_NAME}" --region "${REGION}"
ASSERTIONS_RUN=$((ASSERTIONS_RUN + 1))
assert_gone "state file still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
ASSERTIONS_RUN=$((ASSERTIONS_RUN + 1))

# The secret is not cdkd-managed. DeleteSecret is async, so poll; a single gone-probe false-fails.
aws secretsmanager delete-secret --secret-id "${SECRET_NAME}" \
  --force-delete-without-recovery --region "${REGION}" >/dev/null
SECRET_GONE=0
for _ in 1 2 3 4 5 6 7 8 9 10 11 12; do
  if gone_probe aws secretsmanager describe-secret \
       --secret-id "${SECRET_NAME}" --region "${REGION}"; then
    SECRET_GONE=1
    break
  fi
  sleep 5
done
if [ "${SECRET_GONE}" -ne 1 ]; then
  echo "FAIL: secret ${SECRET_NAME} still exists 60s after the force-delete" >&2
  exit 1
fi
echo "    OK: the seeded secret is force-deleted (no recovery window)"
ASSERTIONS_RUN=$((ASSERTIONS_RUN + 1))

echo "==> Phase 11: sweep every object VERSION and assert zero survive"
cleanup
trap - EXIT INT TERM
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" \
  "schema-v9-to-v10-migration state teardown"
ASSERTIONS_RUN=$((ASSERTIONS_RUN + 1))

if [ "${ASSERTIONS_RUN:-0}" -lt 54 ]; then
  echo "FAIL: only ${ASSERTIONS_RUN:-0} of 54 assertions executed — a block was skipped," >&2
  echo "      so this run proves less than it claims." >&2
  exit 1
fi

echo ""
echo "==> schema-v9-to-v10-migration test passed (v9 refill reproduced, v9 -> v10 transparent auto-migration, observedBaselineRefused set by import / honoured by refresh-observed + deploy auto-refresh / cleared by a real UPDATE); ${ASSERTIONS_RUN} assertions executed"
