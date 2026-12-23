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

export AWS_CLI_AUTO_PROMPT=off AWS_PAGER=
STACK="CdkdFraudDetectorExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
FAMILY="cdkdfraud_"
# Fraud Detector takes over an outcome or an event type that exists, so a leftover must not share a name.
P="${FAMILY}$(date +%s)"
export CDKD_TEST_PREFIX="${P}"
DETECTOR="${P}_detector"

fd() { aws frauddetector "$@" --region "${REGION}"; }

# Names of this fixture only, of any run: the stack name already keeps two runs apart.
names() { # usage: names <list verb> <list> [field]
  fd "$1" --query "$2[?starts_with(${3:-name}, \`${FAMILY}\`)].${3:-name}" --output text 2>/dev/null | tr '\t' '\n' | grep -E "^${FAMILY}[0-9]{10}_"
}
# Order: what uses an entity goes before the entity.
delete_leftovers() { (
  set +eu
  for d in $(names get-detectors detectors detectorId); do
    for v in $(fd describe-detector --detector-id "${d}" \
      --query 'detectorVersionSummaries[].detectorVersionId' --output text 2>/dev/null); do
      fd update-detector-version-status --detector-id "${d}" --detector-version-id "${v}" --status INACTIVE >/dev/null 2>&1
      fd delete-detector-version --detector-id "${d}" --detector-version-id "${v}" >/dev/null 2>&1
    done
    fd get-rules --detector-id "${d}" --query 'ruleDetails[].[ruleId,ruleVersion]' --output text 2>/dev/null |
      while read -r id version; do
        [ -n "${version}" ] &&
          fd delete-rule --rule "detectorId=${d},ruleId=${id},ruleVersion=${version}" >/dev/null 2>&1 </dev/null
      done
    fd delete-detector --detector-id "${d}" >/dev/null 2>&1
  done
  for n in $(names get-event-types eventTypes); do fd delete-event-type --name "${n}" >/dev/null 2>&1; done
  for n in $(names get-variables variables); do fd delete-variable --name "${n}" >/dev/null 2>&1; done
  for n in $(names get-entity-types entityTypes); do fd delete-entity-type --name "${n}" >/dev/null 2>&1; done
  for n in $(names get-labels labels); do fd delete-label --name "${n}" >/dev/null 2>&1; done
  for n in $(names get-outcomes outcomes); do fd delete-outcome --name "${n}" >/dev/null 2>&1; done
) }

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -f "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --force >/dev/null 2>&1
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  delete_leftovers
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  set -eu
}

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

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

echo "==> Pre-run cleanup"
cleanup

state_json() { aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -; }
deploy_phase() { # usage: deploy_phase <initial|update|broken|removal|activate>
  CDKD_TEST_PHASE="$1" node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
}
record() { state_json | jq -r ".resources.Detector.$1 // \"\""; }
output() { state_json | jq -r --arg key "$1" '.outputs[$key] // ""'; }
expect() { # usage: expect <what> <actual> <expected>
  [ "$2" = "$3" ] || { echo "FAIL: $1 is '$2', expected '$3'" >&2; exit 1; }
}
expect_drift_rc() { # usage: expect_drift_rc <rc> <when>
  local rc=0
  node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" || rc=$?
  [ "${rc}" = "$1" ] || { echo "FAIL: cdkd drift exited ${rc} $2, expected $1" >&2; exit 1; }
}
versions() { # `<id>:<status>` of every detector version, sorted
  fd describe-detector --detector-id "${DETECTOR}" --output json |
    jq -r '[.detectorVersionSummaries[] | "\(.detectorVersionId):\(.status)"] | sort | join(",")'
}
detector() { # usage: detector <JMESPath under the detector>
  fd get-detectors --detector-id "${DETECTOR}" --query "detectors[0].$1" --output text
}
tags() {
  fd list-tags-for-resource --resource-arn "${ARN}" --output json |
    jq -r '[.tags[]? | "\(.key)=\(.value)"] | sort | if length == 0 then "none" else join(",") end'
}
event_type() { # usage: event_type <name> <list member>
  fd get-event-types --name "$1" --output json | jq -r --arg m "$2" '.eventTypes[0][$m] | sort | join(",")'
}
expect_present() { # usage: expect_present <read verb> <name> <when>
  fd "$1" --name "$2" >/dev/null || { echo "FAIL: $1 $2 is gone $3" >&2; exit 1; }
}
expect_theirs_present() {
  expect_present get-outcomes "${P}_ext_outcome" "$1"
  expect_present get-variables "${P}_ext_var" "$1"
  expect_present get-entity-types "${P}_ext_entity" "$1"
  expect_present get-labels "${P}_ext_label" "$1"
}

echo "==> Phase 0: entities the stack does not own"
fd put-outcome --name "${P}_ext_outcome"
# With a type: Cloud Control refuses every update of an event type that lists one without (#9032).
fd create-variable --name "${P}_ext_var" --data-source EVENT --data-type STRING --default-value none \
  --variable-type FREE_FORM_TEXT
fd put-entity-type --name "${P}_ext_entity"
fd put-label --name "${P}_ext_label"

echo "==> Phase 1: deploy"
deploy_phase initial
ARN="$(output DetectorArn)"
expect "the detector ARN" "${ARN}" "$(detector arn)"
expect "the recorded id" "$(record physicalId)" "${ARN}"
expect "the record's layer" "$(record provisionedBy)" sdk
expect "output DetectorVersionId" "$(output DetectorVersionId)" 1
expect "output EventTypeArn" "$(output EventTypeArn)" \
  "$(fd get-event-types --name "${P}_event" --query 'eventTypes[0].arn' --output text)"
expect "the versions" "$(versions)" 1:ACTIVE
expect "the description" "$(detector description)" initial
expect "the tags" "$(tags)" "dropped=yes,stage=initial"
expect_drift_rc 0 "right after the deploy"

echo "==> Phase 1b: seed the record Cloud Control left (provisionedBy=cc-api, no attributes)"
SEEDED="$(state_json | jq '.resources.Detector.provisionedBy = "cc-api" | .resources.Detector.attributes = {}')"
[ -n "${SEEDED}" ] || { echo "FAIL: the seeded state is empty -- not uploading it" >&2; exit 1; }
printf '%s\n' "${SEEDED}" | aws s3 cp - "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null
expect "the seeded layer" "$(record provisionedBy)" cc-api

echo "==> Phase 2: update (a variable, a label, a rule and an outcome added; description, tags, rule changed)"
UPDATE_LOG="$(deploy_phase update 2>&1 | tee /dev/stderr)"
expect "the recorded id after the update" "$(record physicalId)" "${ARN}"
expect "the layer after the update" "$(record provisionedBy)" sdk
# The seeded record does not show that cdkd made version 1, so it stays, with its rule.
grep -q 'detector version 1 stays' <<<"${UPDATE_LOG}" ||
  { echo "FAIL: the update did not say that version 1 stays" >&2; exit 1; }
expect "the versions" "$(versions)" 1:INACTIVE,2:ACTIVE
expect "output DetectorVersionId" "$(output DetectorVersionId)" 2
expect "the description" "$(detector description)" updated
expect "the tags" "$(tags)" "added=yes,stage=updated"
expect "the event type's variables" "$(event_type "${P}_event" eventVariables)" "${P}_var1,${P}_var2"
expect "the event type's labels" "$(event_type "${P}_event" labels)" "${P}_label1,${P}_label2,${P}_label3"
expect "the live rules" "$(fd get-rules --detector-id "${DETECTOR}" --output json |
  jq -r '[.ruleDetails[] | "\(.ruleId):\(.expression)"] | sort | join(",")')" \
  "${P}_rule1:\$${P}_var1 == \"initial\",${P}_rule1:\$${P}_var1 == \"updated\",${P}_rule2:\$${P}_var2 == \"updated\""
expect_drift_rc 0 "after the update"

echo "==> Phase 2b: a description changed out of band is drift, and --revert puts it back"
fd put-detector --detector-id "${DETECTOR}" --event-type-name "${P}_event" --description manual
expect "the description set out of band" "$(detector description)" manual
expect_drift_rc 1 "after the out-of-band change"
CDKD_TEST_PHASE=update node "${LOCAL_DIST}" drift "${STACK}" --revert --yes \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}"
expect "the reverted description" "$(detector description)" updated

VERSIONS_BEFORE="$(versions)"
echo "==> Phase 2c: an update AWS refuses halfway is rolled back, and the label it made stays recorded"
if deploy_phase broken; then
  echo "FAIL: the update with an undefined variable in a rule succeeded" >&2
  exit 1
fi
expect "the versions after the rollback" "$(versions)" "${VERSIONS_BEFORE}"
expect "the description after the rollback" "$(detector description)" updated
expect_present get-labels "${P}_label4" "although the event type cannot drop it"

echo "==> Phase 3: remove Description, DetectorVersionStatus, RuleExecutionMode and Tags"
deploy_phase removal
expect "the description after the removal" "$(detector description)" None
expect "the tags after the removal" "$(tags)" none
NEW_VERSION="$(output DetectorVersionId)"
expect "the new version's execution mode" "$(fd get-detector-version --detector-id "${DETECTOR}" \
  --detector-version-id "${NEW_VERSION}" --query ruleExecutionMode --output text)" FIRST_MATCHED
expect "the new version's status" "$(fd get-detector-version --detector-id "${DETECTOR}" \
  --detector-version-id "${NEW_VERSION}" --query status --output text)" DRAFT
expect "the count of versions still serving" "$(versions | tr ',' '\n' | grep -c ':ACTIVE$')" 1
expect "the second event type's variables" "$(event_type "${P}_refs" eventVariables)" "${P}_ext_var,${P}_refs_var"
expect "the second event type's labels" "$(event_type "${P}_refs" labels)" "${P}_ext_label,${P}_refs_label,${P}_refs_label2"
expect_theirs_present "after the updates"

echo "==> Phase 3b: the draft is activated, another resource fails, and the rollback puts back what served"
serving() { versions | tr ',' '\n' | sed -n 's/:ACTIVE$//p'; }
SERVED="$(serving)"
[ -n "${SERVED}" ] || { echo "FAIL: no version serves before the activation" >&2; exit 1; }
if deploy_phase activate; then
  echo "FAIL: the deploy with an inline label that exists succeeded" >&2
  exit 1
fi
expect "the version serving after the rollback" "$(serving)" "${SERVED}"
expect "the status of the version the record points to" "$(fd get-detector-version --detector-id "${DETECTOR}" \
  --detector-version-id "$(record attributes.DetectorVersionId)" --query status --output text)" DRAFT
expect_theirs_present "after the rollback"

echo "==> Phase 4: destroy deletes what the stack created and leaves what it only uses"
CDKD_TEST_PHASE=removal node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
assert_gone "the detector still exists after destroy" \
  aws frauddetector get-detectors --region "${REGION}" --detector-id "${DETECTOR}"
# AWS answers with an empty list also when the detector is gone.
expect "the count of rules after destroy" \
  "$(fd get-rules --detector-id "${DETECTOR}" --output json | jq '.ruleDetails | length')" 0
for n in event refs refused; do
  assert_gone "event type ${P}_${n} still exists after destroy" \
    aws frauddetector get-event-types --region "${REGION}" --name "${P}_${n}"
done
for n in var1 var2 refs_var; do
  assert_gone "variable ${P}_${n} still exists after destroy" \
    aws frauddetector get-variables --region "${REGION}" --name "${P}_${n}"
done
for n in label1 label2 label3 label4 refs_label; do
  assert_gone "label ${P}_${n} still exists after destroy" \
    aws frauddetector get-labels --region "${REGION}" --name "${P}_${n}"
done
for n in outcome1 outcome2; do
  assert_gone "outcome ${P}_${n} still exists after destroy" \
    aws frauddetector get-outcomes --region "${REGION}" --name "${P}_${n}"
done
assert_gone "entity type ${P}_entity still exists after destroy" \
  aws frauddetector get-entity-types --region "${REGION}" --name "${P}_entity"
expect_theirs_present "after the destroy"
# An event type takes over a label that exists, so the destroy leaves one that an update listed.
expect_present get-labels "${P}_refs_label2" "after the destroy, which cannot tell who made it"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

echo "[verify] PASS — detector created, updated from a Cloud Control record, cleared and destroyed; shared entities left in place"
