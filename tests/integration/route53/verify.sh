#!/usr/bin/env bash
# verify.sh — cdkd Route53 RecordSet GeoProximityLocation + CidrRoutingConfig
# backfill integ test (issue #609).
#
# Asserts that a geoproximity-routing AWS::Route53::RecordSet whose template
# sets `GeoProximityLocation` (here `AWSRegion` + `Bias`) has that field reach
# AWS after `cdkd deploy` — the property was SDK-unwired before the #609
# backfill. GeoProximityLocation rides directly on ChangeResourceRecordSets
# (no separate control-plane API), so closing the silent-drop is purely a
# matter of forwarding the field.
#
# Also asserts that a CIDR-routing AWS::Route53::RecordSet whose template sets
# `CidrRoutingConfig` ({ CollectionId, LocationName }) has that field reach AWS
# — the last silent-drop on AWS::Route53::RecordSet, now closed by #609. It too
# rides directly on ChangeResourceRecordSets; the CollectionId references an
# AWS::Route53::CidrCollection (provisioned via Cloud Control API, no SDK
# provider) and CIDR routing requires a SetIdentifier.
#
# Phase 2 (CDKD_TEST_REMOVAL=true, issue #1160 route53 batch) then drops the
# `Dropped` hosted-zone tag and the whole `QueryLoggingConfig` block, and
# asserts BOTH are gone from AWS while the `Keep` tag survives. Pre-fix each
# removal was a silent no-op: `applyHostedZoneTags` only ever sent `AddTags`
# (no untag diff), and `applyQueryLoggingConfig` returned early on an absent
# block, so a live query-logging config kept writing to CloudWatch — and kept
# billing — with `cdkd diff` reporting no changes. Real CloudFormation removes
# both (live A/B, 2026-08-10). It also drops HostedZoneFeatures and asserts
# the feature reads DISABLED when the deploy returns (#5465). The feature then
# STAYS disabled for the rest of the run, although every later deploy
# (2.5d, 2.7) uses a template declaring it again: Phase 2.5's `cdkd import`
# records the TEMPLATE's properties (`import.ts`), so state already says
# `true` and no later deploy diffs a toggle. The enable-plus-records-in-one-
# deploy case is Phase 1's: the zone's create waits for ENABLED (~4 min)
# before the record sets that depend on it are created in the same deploy.
#
# Phase 2.7 (issue #3741) renames three records in two redeploys --
# CDKD_TEST_RENAME=name (a Name change), then name,swap (a SetIdentifier
# change and an A -> CNAME swap) -- and asserts each OLD record is gone from
# the zone, the new one is live, and state tracks it. 2.7c then swaps the
# CNAME back to an A in a deploy that fails, and asserts the rollback
# restores the CNAME.
#
# Issue #3890: a record whose NAME contains `|` (Route 53 accepts it; cdkd's
# physical id joins with `|`) deploys, records `<zoneId>|<name>|A`, resolves
# `Ref` to the whole name, reads back clean through `cdkd drift`, updates in
# place in Phase 2.7a, and is deleted before the zone in Phase 3.
#
# go-to-k/cdkd#7132: Phase 2.7d changes that record's value under --full-wait,
# which must poll GetChange to INSYNC before returning; Phase 2.7e changes it
# again under the default wait, which must send no GetChange (the SDK call log
# counts both).
#
# go-to-k/cdkd#7944: Phase 2.7f adds an AZAffinity member to a RecordSetGroup
# entry (a member of RecordSet only) and asserts the deploy is refused before
# any write: refusal text naming RecordSets[0].AZAffinity, the record not
# live, the group's other change unapplied, state unchanged.
#
# go-to-k/cdkd#8695: Phase 2.8 moves a weighted record onto Cloud Control and
# drops its SetIdentifier; the record must follow the identifier the update
# moved it to (state, drift clean, destroyed in Phase 3).
#
# Issue #6549: Phase 3a protects a record (CreateResourceRecordSetProtections,
# through the SDK) and asserts destroy FAILS on it, naming the protection,
# with the record still live and still in state; Phase 3b lifts it and
# destroys the rest.
#
# Also asserts the destroy path cleans up (the hosted zone delete requires
# every non-default record gone first; the cdkd destroy DAG handles order).
#
# Required env vars:
#   STATE_BUCKET — cdkd state bucket (e.g. cdkd-state-{accountId})
#   AWS_REGION   — defaults to us-east-1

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

STACK="Route53Stack"
REGION="${AWS_REGION:-us-east-1}"
# The fixture names its zone / query-log group after the account, so the leak
# probes below can be scoped to THIS account rather than an account-wide prefix.
ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
EXPECTED_GEO_REGION="us-east-1"
SET_IDENTIFIER="geo-use1"
CIDR_SET_IDENTIFIER="cidr-office"
EXPECTED_CIDR_LOCATION="office"
# Issue #2762: CallerReference prefix of the reusable delegation set this
# fixture creates for the zone's DelegationSetId (cleanup() sweeps by it).
DS_CALLER_PREFIX="cdkd-integ-route53-${ACCOUNT_ID}-"

# Resolve the built CLI path without a `cd` into dist/ that fails cryptically
# (aborting under `set -e`) when dist/ is unbuilt -- the friendly guard below
# reports it instead. We are in the fixture dir, three levels below repo root.
LOCAL_DIST="${PWD}/../../../dist/cli.js"

# Issue #6549: resource record set protections, through the SDK because the
# aws CLI lacks the verbs (2.38.4). The SDK resolves from the repo root.
# usage: record_protection create|delete <zoneId> <recordName> <recordType>
record_protection() {
  node --input-type=module -e '
    import { createRequire } from "node:module";
    const r53 = createRequire(process.argv[1])("@aws-sdk/client-route-53");
    const [region, op, HostedZoneId, RecordName, RecordType] = process.argv.slice(2);
    const client = new r53.Route53Client({ region });
    const Protections = [{ RecordName, RecordType }];
    const Command = op === "create"
      ? r53.CreateResourceRecordSetProtectionsCommand
      : r53.DeleteResourceRecordSetProtectionsCommand;
    await client.send(new Command({ HostedZoneId, Protections }));
  ' "${PWD}/../../../package.json" "${REGION}" "$@"
}

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  # The NameServers probe's stderr scratch file is unlinked on every path
  # the probe itself takes, but a SIGNAL between its `mktemp` and that
  # unlink would strand it -- and `/run-integ` SIGTERMs this script on its
  # time clamp, so that window is reachable rather than theoretical. This
  # runs on EXIT / INT / TERM, so sweeping it here covers all three.
  rm -f "${LIVE_NS_STDERR:-}" 2>/dev/null || true
  # Same argument for Phase 2.5's three scratch files (issue #1875): they are
  # unlinked on every path the arm itself takes, but a signal anywhere between
  # their `mktemp`s and the last unlink strands them.
  rm -f "${IMPORT_MAP:-}" "${IMPORT_STDERR:-}" "${IMPORT_STDOUT:-}" 2>/dev/null || true
  rm -f "${PIPE_DRIFT_JSON:-}" 2>/dev/null || true
  rm -f "${DESTROY_LOG:-}" 2>/dev/null || true
  # Phases 2.7d-2.7e's call-log directory: its `rm -rf` on the normal path
  # never runs on a FAIL exit or a signal. Only the mktemp-shaped name.
  case "${INSYNC_DIR:-}" in
    */cdkd-route53-7132.?*) rm -rf "${INSYNC_DIR}" 2>/dev/null || true ;;
  esac
  # `set +eu` so an early-exit (e.g. STATE_BUCKET unset) does not abort
  # cleanup on the first `"${STATE_BUCKET}"` expansion — best-effort
  # cleanup should run as much as it can with the env it has.
  set +eu
  local destroy_rc=0
  # Issue #6549: Phase 3's protection blocks the record and zone deletes, so
  # lift it before the state destroy below. Already lifted reads as an error.
  if [ -n "${PROTECTED_RECORD_NAME:-}" ]; then
    record_protection delete "${ZONE_ID}" "${PROTECTED_RECORD_NAME}" A >/dev/null 2>&1 || true
  fi
  if [ -x "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    # `state destroy` rejects `--force` (unknown option); the global
    # `--yes` auto-confirms. Only `aws s3 rm` the state key when destroy
    # exited 0 — a failed destroy must LEAVE state so AWS resources are
    # not orphaned (the next run / a human can retry against the state).
    node "${LOCAL_DIST}" state destroy "${STACK}" --yes \
      --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" >/dev/null 2>&1
    destroy_rc=$?
  fi
  if [ -n "${STATE_BUCKET:-}" ] && [ "${destroy_rc}" -eq 0 ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  # Issue #2762: the reusable delegation set(s) this fixture created, this
  # run's and any an interrupted earlier run left. Only once the zone is gone:
  # Route 53 refuses to delete a set a zone still uses.
  if [ "${destroy_rc}" -eq 0 ]; then
    # A leftover only once it is an hour old: a younger one can be a parallel
    # run's set between its create and its first deploy.
    local ds
    for ds in $(aws route53 list-reusable-delegation-sets --output json 2>/dev/null \
      | jq -r --arg p "${DS_CALLER_PREFIX}" --arg mine "${CDKD_TEST_DELEGATION_SET_ID:-}" \
        --argjson cutoff "$(( $(date +%s) - 3600 ))" \
        '.DelegationSets[]? | select(.CallerReference | startswith($p))
          | select((.Id | sub("^/delegationset/"; "")) == $mine
            or ((.CallerReference | ltrimstr($p) | tonumber? // 0) < $cutoff)) | .Id'); do
      aws route53 delete-reusable-delegation-set --id "${ds##*/}" >/dev/null 2>&1 \
        || echo "WARN: could not delete reusable delegation set ${ds}" >&2
    done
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

# Issue #2762: the zone's DelegationSetId (see the stack). Exported, so every
# deploy below synthesizes the same value.
DS_ID_RAW=$(aws route53 create-reusable-delegation-set \
  --caller-reference "${DS_CALLER_PREFIX}$(date +%s)" \
  --query 'DelegationSet.Id' --output text)
CDKD_TEST_DELEGATION_SET_ID="${DS_ID_RAW##*/}"
if [ -z "${CDKD_TEST_DELEGATION_SET_ID}" ] || [ "${CDKD_TEST_DELEGATION_SET_ID}" = "None" ]; then
  echo "FAIL: create-reusable-delegation-set returned no id ('${DS_ID_RAW}')" >&2
  exit 1
fi
export CDKD_TEST_DELEGATION_SET_ID
echo "    Reusable delegation set: ${CDKD_TEST_DELEGATION_SET_ID}"

# --- Phase 1: deploy --------------------------------------------------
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

# Resolve the hosted zone id from the deploy state's HostedZoneId output.
# Output values may carry a `/hostedzone/` prefix — strip it before passing
# to the CLI (`${ID##*/}` keeps only the trailing zone id segment).
ZONE_ID_RAW=$(echo "${STATE}" | jq -r '.outputs.HostedZoneId // empty')
if [ -z "${ZONE_ID_RAW}" ]; then
  echo "FAIL: no HostedZoneId output in state" >&2
  echo "${STATE}" | jq '.outputs'
  exit 1
fi
ZONE_ID="${ZONE_ID_RAW##*/}"
echo "    Resolved hosted zone id: ${ZONE_ID}"

# --- Assertion: HostedZone NameServers remains list-valued through Fn::Join
# CloudFormation declares `AWS::Route53::HostedZone.NameServers` as a list.
# cdkd previously flattened the provider attribute into a comma-delimited
# string, so resolving this Output failed when Fn::Join received that string
# instead of the expected list and the Output was absent from state.
JOINED_NAME_SERVERS=$(echo "${STATE}" | jq -r '.outputs.HostedZoneNameServers // empty')
if [ -z "${JOINED_NAME_SERVERS}" ]; then
  echo "FAIL: no HostedZoneNameServers output in state (Fn::Join over NameServers did not resolve)" >&2
  echo "${STATE}" | jq '.outputs'
  exit 1
fi

JOINED_NAME_SERVERS_SORTED=$(printf '%s' "${JOINED_NAME_SERVERS}" \
  | jq -Rr 'split(",") | sort | join(",")')

# The live read is a POSITIVE probe (the zone must exist here), so it follows
# this file's header rule the same way the gone-probes do: branch on the exit
# status, and report the canonical not-found case separately from an
# undetermined failure (throttle / auth / network). The original
# `$(aws ... 2>/dev/null)` form aborted the whole script at the assignment
# under `set -euo pipefail` with the AWS error discarded, so an expired token
# and a deleted zone were indistinguishable -- and both looked like the
# NameServers assertion itself had blown up.
#
# stderr goes to a FILE, never `2>&1` into the captured value. The AWS CLI
# writes to stderr on plenty of SUCCESSFUL calls (urllib3 / NotOpenSSLWarning,
# python deprecation notices, SSO token refresh), and combining the streams
# prepends those lines to the JSON payload we are about to parse. The
# emptiness guard would pass (the string is neither empty nor `null`) and jq
# would then die with `parse error: Invalid numeric literal` and rc=5, with no
# FAIL: line naming the assertion -- reintroducing on the SUCCESS path exactly
# the opacity this block removes from the failure path.
LIVE_NS_STDERR=$(mktemp)
if ! LIVE_NAME_SERVERS=$(aws route53 get-hosted-zone --id "${ZONE_ID}" --region "${REGION}" \
  --query 'DelegationSet.NameServers' --output json 2>"${LIVE_NS_STDERR}"); then
  LIVE_NS_ERR=$(cat "${LIVE_NS_STDERR}")
  rm -f "${LIVE_NS_STDERR}"
  # Route 53-specific signature, deliberately NARROWER than `gone_probe`'s
  # generic pattern above -- do NOT hoist the two into one shared variable.
  # gone_probe is a cross-service NEGATIVE probe whose caller wants any
  # not-found spelling; this is a POSITIVE probe whose whole job is telling a
  # deleted zone apart from a broken credential, and the generic pattern
  # cannot do that here. Two of its alternations match failures that are not
  # about the zone at all: botocore's SSO-token load error ends in the same
  # words as a missing resource ("Token for https://... does not exist"), and
  # a shell reporting a missing `aws` binary ends in the same words as a
  # missing lookup target. Both would be reported as "the hosted zone is
  # gone", which is the confusion this block exists to end. The exit code is 1
  # either way -- it is the DIAGNOSTIC that would lie. (Spelled out rather
  # than quoted: a verbatim copy of the shared alternation here would read to
  # scripts/check-integ-probe-not-found.ts as a drifted partial duplicate of
  # the canonical signature, which is a rule worth keeping.)
  ROUTE53_ZONE_NOT_FOUND_RE='NoSuchHostedZone|no hosted zone found'
  if grep -qiE "${ROUTE53_ZONE_NOT_FOUND_RE}" <<<"${LIVE_NS_ERR}"; then
    echo "FAIL: hosted zone ${ZONE_ID} does not exist while asserting its NameServers" >&2
  else
    echo "FAIL: get-hosted-zone probe undetermined for ${ZONE_ID}" >&2
  fi
  echo "  aws said: ${LIVE_NS_ERR}" >&2
  exit 1
fi
rm -f "${LIVE_NS_STDERR}"

# Validate the PAYLOAD before any jq that assumes an array. This subsumes the
# empty / `null` guard (an absent delegation set serializes as the JSON literal
# `null`, on which `sort` exits 5 -- a jq error where an assertion failure is
# meant) AND covers a case the emptiness check missed: an empty `[]` used to
# fall through and resurface as a confusing joined-output mismatch with an
# empty `expected:`. It is also what catches a stderr line smuggled into the
# payload, should any future edit reintroduce `2>&1` here.
if ! printf '%s' "${LIVE_NAME_SERVERS}" | jq -e 'type == "array" and length > 0' >/dev/null 2>&1; then
  echo "FAIL: get-hosted-zone did not return a NameServers array for ${ZONE_ID}" >&2
  echo "  aws said: ${LIVE_NAME_SERVERS}" >&2
  exit 1
fi
LIVE_NAME_SERVERS_SORTED=$(printf '%s' "${LIVE_NAME_SERVERS}" \
  | jq -r 'sort | join(",")')

# Both sides are SORTED deliberately, and the trade-off is recorded here
# because it is a judgement call (issue #1873): Route 53 does not guarantee
# that GetHostedZone returns the delegation set in the same order that
# CreateHostedZone did, and the two sides of this comparison come from those
# two different calls (the Output was resolved from the create-time attribute
# in state). An unsorted compare would therefore be flaky, and per the repo's
# "list readbacks must be order-insensitive" rule its failure message would
# accuse the very fix it is guarding.
#
# What sorting gives up is an order-SCRAMBLING regression inside cdkd. That
# half is fenced deterministically at the unit level instead -- the bare
# Fn::GetAtt assertions in tests/unit/deployment/intrinsic-functions.test.ts
# and tests/unit/deployment/deploy-engine-outputs-nameservers-list.test.ts pin
# the exact element ORDER the resolver produces from a fixed input, which a
# live AWS readback cannot do.
#
# Note what this comparison can NOT see either way, sorted or not: the
# pre-#1868 single-element collapse. The Output under test is already
# `Fn::Join`ed with ',', so `['a','b']` and `['a,b']` render the identical
# string and no post-join check can tell them apart (measured with a stubbed
# aws, 2026-08-13 UTC -- it passes). Pre-#1868 that shape surfaced here only
# because Fn::Join THREW on a string operand and the Output went missing from
# state, which is what the `-z "${JOINED_NAME_SERVERS}"` guard above catches.
# The element COUNT itself is fenced by the same two unit tests.
if [ "${JOINED_NAME_SERVERS_SORTED}" != "${LIVE_NAME_SERVERS_SORTED}" ]; then
  echo "FAIL: HostedZoneNameServers output does not match Route 53" >&2
  # Print the SORTED form on both lines -- printing the raw output against a
  # sorted expectation made the two lines differ even on a spurious mismatch.
  echo "  got:      ${JOINED_NAME_SERVERS_SORTED}" >&2
  echo "  expected: ${LIVE_NAME_SERVERS_SORTED}" >&2
  echo "  (raw output value: ${JOINED_NAME_SERVERS})" >&2
  exit 1
fi
echo "    OK: Fn::Join resolved the HostedZone NameServers list (${JOINED_NAME_SERVERS})"

# --- Assertion: the BARE Fn::GetAtt Output round-trips as a real LIST -------
# Issue #1873. This is the arm the joined Output above structurally cannot
# provide: `Fn::Join` with ',' renders `['a','b']` and `['a,b']` identically,
# so a single-element collapse survives every post-join comparison. cdkd
# resolves Outputs itself and stores the resolved value verbatim
# (`resolveOutputs` -> `state.outputs`, typed `Record<string, unknown>`), so
# the bare Fn::GetAtt persists a JSON ARRAY and the element COUNT and members
# become directly observable.
NS_LIST_TYPE=$(echo "${STATE}" | jq -r '.outputs.HostedZoneNameServersList | type')
if [ "${NS_LIST_TYPE}" != "array" ]; then
  echo "FAIL: HostedZoneNameServersList is '${NS_LIST_TYPE}', expected 'array'" >&2
  echo "  a bare Fn::GetAtt over a list-valued attribute must persist a JSON array" >&2
  echo "${STATE}" | jq '.outputs.HostedZoneNameServersList'
  exit 1
fi

# Count first, and compare it to the LIVE count rather than to a literal: the
# delegation-set size is AWS's to choose, so a hardcoded 4 would be a fixture
# assumption rather than a measurement. This is the check that catches the
# pre-#1868 collapse -- one element holding the whole comma-joined string.
NS_LIST_COUNT=$(echo "${STATE}" | jq -r '.outputs.HostedZoneNameServersList | length')
LIVE_NAME_SERVERS_COUNT=$(printf '%s' "${LIVE_NAME_SERVERS}" | jq -r 'length')
if [ "${NS_LIST_COUNT}" != "${LIVE_NAME_SERVERS_COUNT}" ]; then
  echo "FAIL: HostedZoneNameServersList has ${NS_LIST_COUNT} element(s), Route 53 reports ${LIVE_NAME_SERVERS_COUNT}" >&2
  echo "  (1 element vs several is the pre-#1868 comma-string collapse)" >&2
  echo "${STATE}" | jq '.outputs.HostedZoneNameServersList'
  exit 1
fi

# Then the members. Sorted for the same reason as the joined assertion above
# (AWS does not guarantee a stable delegation-set order across calls); the
# count check above is what the sort cannot give us.
NS_LIST_SORTED=$(echo "${STATE}" | jq -r '.outputs.HostedZoneNameServersList | sort | join(",")')
if [ "${NS_LIST_SORTED}" != "${LIVE_NAME_SERVERS_SORTED}" ]; then
  echo "FAIL: HostedZoneNameServersList members do not match Route 53" >&2
  echo "  got:      ${NS_LIST_SORTED}" >&2
  echo "  expected: ${LIVE_NAME_SERVERS_SORTED}" >&2
  exit 1
fi
echo "    OK: bare Fn::GetAtt persisted a ${NS_LIST_COUNT}-element LIST matching the live delegation set (#1873)"

# --- Assertion: Ref to a RecordSet is the record NAME (issue #1681) ----
# cdkd stores the composite physicalId `<hostedZoneId>|<name>|<type>`, while
# CloudFormation's `Ref` returns "the name of the record" — the MIDDLE
# segment, which neither the after-LAST-pipe nor the before-FIRST-pipe
# extraction yields. Pre-fix this output carried the whole composite.
#
# Asserted on the RESOLVED OUTPUT VALUE, not on the state record: the state
# record legitimately holds the composite, so reading it would pass either
# way. The output is what a real consumer receives.
CIDR_REF=$(echo "${STATE}" | jq -r '.outputs.CidrRecordRef // empty')
EXPECTED_CIDR_NAME="cidr.cdkd-test-${ACCOUNT_ID}.internal"
if [ -z "${CIDR_REF}" ]; then
  echo "FAIL: no CidrRecordRef output in state" >&2
  echo "${STATE}" | jq '.outputs'
  exit 1
fi
case "${CIDR_REF}" in
  *'|'*)
    echo "FAIL: issue #1681 NOT closed — Ref to the RecordSet resolved to the composite" >&2
    echo "  got:      ${CIDR_REF}" >&2
    echo "  expected: ${EXPECTED_CIDR_NAME} (the MIDDLE segment)" >&2
    exit 1
    ;;
esac
# AWS stores the record name with a trailing dot; the template declares it
# without one. Accept either, and REFUSE anything else — a lax `*cidr*` match
# would also pass on the composite this assertion exists to reject.
if [ "${CIDR_REF}" != "${EXPECTED_CIDR_NAME}" ] &&
   [ "${CIDR_REF}" != "${EXPECTED_CIDR_NAME}." ]; then
  echo "FAIL: Ref to the RecordSet is not the record name" >&2
  echo "  got:      ${CIDR_REF}" >&2
  echo "  expected: ${EXPECTED_CIDR_NAME} (with or without a trailing dot)" >&2
  exit 1
fi
echo "    OK: Ref to the RecordSet resolved to the record name (${CIDR_REF})"

# --- Assertion: the RecordSetGroup's records are live, and its Ref (#6530) ----
# `Ref` is a CloudFormation-shaped `<StackName>-<LogicalId>-<suffix>` name
# (#6540), and the physical id records it after the zone.
GROUP_REF=$(echo "${STATE}" | jq -r '.outputs.RecordGroupRef // empty')
if ! [[ "${GROUP_REF}" =~ ^${STACK}-RecordGroup-[0-9a-f]{12}$ ]]; then
  echo "FAIL: Ref to the RecordSetGroup is not '${STACK}-RecordGroup-<12 hex>' (got '${GROUP_REF}') (#6540)" >&2
  exit 1
fi
GROUP_PHYSICAL_ID=$(echo "${STATE}" | jq -r '.resources.RecordGroup.physicalId // empty')
if [ "${GROUP_PHYSICAL_ID}" != "${GROUP_PHYSICAL_ID%%|*}|${GROUP_REF}" ] || [ "${GROUP_PHYSICAL_ID}" = "${GROUP_REF}" ]; then
  echo "FAIL: RecordSetGroup physical id is not '<zoneId>|${GROUP_REF}' (got '${GROUP_PHYSICAL_ID}')" >&2
  exit 1
fi
GROUP_ZONE_ID="${GROUP_PHYSICAL_ID%%|*}"
if [ "${GROUP_ZONE_ID}" != "${ZONE_ID}" ]; then
  echo "FAIL: RecordSetGroup resolved HostedZoneName to zone '${GROUP_ZONE_ID}', not the stack's zone '${ZONE_ID}' (#6530)" >&2
  exit 1
fi
GROUP_RECORDS=$(aws route53 list-resource-record-sets --hosted-zone-id "${GROUP_ZONE_ID}" \
  --region "${REGION}" --output json)
for grp_check in "grp-a A 1" "grp-b TXT 1" "grp-c A 1" "grp-d A 0"; do
  read -r grp_name grp_type grp_want <<<"${grp_check}"
  grp_got=$(printf '%s' "${GROUP_RECORDS}" | jq --arg n "${grp_name}.cdkd-test-${ACCOUNT_ID}.internal." --arg t "${grp_type}" \
    '[.ResourceRecordSets[] | select(.Name == $n and .Type == $t)] | length')
  if [ "${grp_got}" != "${grp_want}" ]; then
    echo "FAIL: RecordSetGroup record ${grp_name} ${grp_type}: found ${grp_got}, expected ${grp_want} (#6530)" >&2
    printf '%s' "${GROUP_RECORDS}" | jq -c '.ResourceRecordSets[] | {Name, Type}' >&2
    exit 1
  fi
done
GRP_B_VALUE=$(printf '%s' "${GROUP_RECORDS}" | jq -r --arg n "grp-b.cdkd-test-${ACCOUNT_ID}.internal." \
  '[.ResourceRecordSets[] | select(.Name == $n and .Type == "TXT") | .ResourceRecords[].Value] | join(",")')
if [ "${GRP_B_VALUE}" != '"v1"' ]; then
  echo "FAIL: RecordSetGroup record grp-b is '${GRP_B_VALUE}', expected '\"v1\"' (#6530)" >&2
  exit 1
fi
echo "    OK: RecordSetGroup created its three records in zone ${GROUP_ZONE_ID}; Ref is '${GROUP_REF}'"
ZONE_KEY_ID_BEFORE=$(echo "${STATE}" | jq -r '.resources.ZoneKeyRecord.physicalId // empty')
if [ -z "${ZONE_KEY_ID_BEFORE}" ]; then
  echo "FAIL: ZoneKeyRecord is missing from state after Phase 1 (#6537)" >&2
  exit 1
fi

# --- Assertion: a record whose NAME contains `|` deploys (issue #3890) ----
# Route 53 accepts `|` in a record name and stores it as `\174`; cdkd joins
# its physical id with `|`, and pre-fix REFUSED this record at deploy time, so
# Phase 1 itself failed. Checked here: the recorded id keeps the whole name
# between the zone and the type, `Ref` is the whole name, the record is live
# under Route 53's escaped spelling, and drift reads it back (its list start
# key must use that spelling) and finds it clean.
PIPE_NAME="sep|pipe.cdkd-test-${ACCOUNT_ID}.internal"
PIPE_AWS_NAME='sep\174pipe.cdkd-test-'"${ACCOUNT_ID}"'.internal.'
PIPE_ID_RE='^[^|]+\|sep\|pipe\.cdkd-test-'"${ACCOUNT_ID}"'\.internal\|A$'
assert_pipe_record() { # usage: assert_pipe_record <state json> <expected TTL> <phase label>
  local pipe_id pipe_ref pipe_records pipe_count pipe_ttl
  pipe_id=$(printf '%s' "$1" | jq -r '.resources.PipeRecord.physicalId // empty')
  if ! grep -qE "${PIPE_ID_RE}" <<<"${pipe_id}"; then
    echo "FAIL ($3): PipeRecord's recorded id is not <zoneId>|${PIPE_NAME}|A (issue #3890)" >&2
    echo "  got: ${pipe_id:-<absent>}" >&2
    exit 1
  fi
  pipe_ref=$(printf '%s' "$1" | jq -r '.outputs.PipeRecordRef // empty')
  if [ "${pipe_ref}" != "${PIPE_NAME}" ]; then
    echo "FAIL ($3): Ref to PipeRecord is not the whole record name (issue #3890)" >&2
    echo "  got:      ${pipe_ref:-<absent>}" >&2
    echo "  expected: ${PIPE_NAME}" >&2
    exit 1
  fi
  pipe_records=$(aws route53 list-resource-record-sets --hosted-zone-id "${ZONE_ID}" \
    --region "${REGION}" --output json) || return 1
  pipe_count=$(printf '%s' "${pipe_records}" | jq --arg n "${PIPE_AWS_NAME}" \
    '[.ResourceRecordSets[] | select(.Name == $n and .Type == "A")] | length')
  pipe_ttl=$(printf '%s' "${pipe_records}" | jq -r --arg n "${PIPE_AWS_NAME}" \
    '[.ResourceRecordSets[] | select(.Name == $n and .Type == "A") | .TTL] | first // empty')
  if [ "${pipe_count}" != "1" ] || [ "${pipe_ttl}" != "$2" ]; then
    echo "FAIL ($3): expected ONE live A record ${PIPE_AWS_NAME} with TTL $2 (found ${pipe_count}, TTL '${pipe_ttl}')" >&2
    printf '%s' "${pipe_records}" | jq -c '.ResourceRecordSets[] | {Name, Type, TTL}' >&2
    exit 1
  fi
  echo "    OK ($3): PipeRecord recorded as ${pipe_id}, Ref '${pipe_ref}', live with TTL ${pipe_ttl}"
}
assert_pipe_record "${STATE}" 300 "Phase 1"

PIPE_DRIFT_JSON=$(mktemp)
set +e
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --json >"${PIPE_DRIFT_JSON}" 2>/dev/null
PIPE_DRIFT_RC=$?
set -e
PIPE_DRIFT_BUCKET=$(jq -r '[.. | objects | to_entries[]
  | select((.value | type) == "array") | .key as $bucket
  | .value[]? | objects | select(.logicalId == "PipeRecord") | $bucket] | join(",")' \
  "${PIPE_DRIFT_JSON}" 2>/dev/null || true)
if [ "${PIPE_DRIFT_BUCKET}" != "clean" ]; then
  echo "FAIL: cdkd drift did not report PipeRecord clean (bucket '${PIPE_DRIFT_BUCKET}', rc=${PIPE_DRIFT_RC}) -- a read that misses the record lands it in another bucket (issue #3890):" >&2
  cat "${PIPE_DRIFT_JSON}" >&2
  rm -f "${PIPE_DRIFT_JSON}"
  exit 1
fi
# Issue #2762: the same run reads the zone back, DelegationSetId included.
DRIFT_ZONE_ID=$(echo "${STATE}" | jq -r '[.resources | to_entries[]
  | select(.value.resourceType == "AWS::Route53::HostedZone") | .key] | if length == 1 then .[0] else empty end')
ZONE_DRIFT_BUCKET=$(jq -r --arg id "${DRIFT_ZONE_ID}" '[.. | objects | to_entries[]
  | select((.value | type) == "array") | .key as $bucket
  | .value[]? | objects | select(.logicalId == $id) | $bucket] | join(",")' \
  "${PIPE_DRIFT_JSON}" 2>/dev/null || true)
if [ -z "${DRIFT_ZONE_ID}" ] || [ "${ZONE_DRIFT_BUCKET}" != "clean" ]; then
  echo "FAIL: cdkd drift did not report hosted zone '${DRIFT_ZONE_ID}' clean (bucket '${ZONE_DRIFT_BUCKET}', rc=${PIPE_DRIFT_RC}) -- the DelegationSetId (#2762) or HostedZoneFeatures (#5465) readback disagrees with its baseline:" >&2
  cat "${PIPE_DRIFT_JSON}" >&2
  rm -f "${PIPE_DRIFT_JSON}"
  exit 1
fi
# Issue #6530: the same run reads every record of the group back.
GROUP_DRIFT_BUCKET=$(jq -r '[.. | objects | to_entries[]
  | select((.value | type) == "array") | .key as $bucket
  | .value[]? | objects | select(.logicalId == "RecordGroup") | $bucket] | join(",")' \
  "${PIPE_DRIFT_JSON}" 2>/dev/null || true)
if [ "${GROUP_DRIFT_BUCKET}" != "clean" ]; then
  echo "FAIL: cdkd drift did not report RecordGroup clean (bucket '${GROUP_DRIFT_BUCKET}', rc=${PIPE_DRIFT_RC}) (#6530):" >&2
  cat "${PIPE_DRIFT_JSON}" >&2
  rm -f "${PIPE_DRIFT_JSON}"
  exit 1
fi
# Issue #6719: the same run reads the AZ-affinity record back, AZAffinity
# included; a readback that drops it reports the record drifted.
AZA_DRIFT_BUCKET=$(jq -r '[.. | objects | to_entries[]
  | select((.value | type) == "array") | .key as $bucket
  | .value[]? | objects | select(.logicalId == "AzAffinityRecord") | $bucket] | join(",")' \
  "${PIPE_DRIFT_JSON}" 2>/dev/null || true)
if [ "${AZA_DRIFT_BUCKET}" != "clean" ]; then
  echo "FAIL: cdkd drift did not report AzAffinityRecord clean (bucket '${AZA_DRIFT_BUCKET}', rc=${PIPE_DRIFT_RC}) -- the AZAffinity readback disagrees with its baseline (#6719):" >&2
  cat "${PIPE_DRIFT_JSON}" >&2
  rm -f "${PIPE_DRIFT_JSON}"
  exit 1
fi
rm -f "${PIPE_DRIFT_JSON}"
echo "    OK: cdkd drift read PipeRecord back and reported it clean"
echo "    OK: cdkd drift read AzAffinityRecord back and reported it clean (#6719)"
echo "    OK: cdkd drift read the RecordSetGroup back and reported it clean (#6530)"
echo "    OK: cdkd drift reported hosted zone ${DRIFT_ZONE_ID} clean (#2762)"

# --- Assertion: GeoProximityLocation reached AWS ----------------------
# list-resource-record-sets returns every record; find the geoproximity
# record by Name prefix `geo.` AND SetIdentifier, then assert its
# GeoProximityLocation.AWSRegion. Seeing the templated value proves the
# silent-drop is closed by the #609 backfill.
RECORDS=$(aws route53 list-resource-record-sets \
  --hosted-zone-id "${ZONE_ID}" --region "${REGION}" \
  --output json 2>/dev/null)

ACTUAL_GEO_REGION=$(echo "${RECORDS}" | jq -r \
  --arg sid "${SET_IDENTIFIER}" \
  '.ResourceRecordSets[]
     | select((.Name | startswith("geo.")) and (.SetIdentifier == $sid))
     | .GeoProximityLocation.AWSRegion // "null"')

if [ "${ACTUAL_GEO_REGION}" != "${EXPECTED_GEO_REGION}" ]; then
  echo "FAIL: GeoProximityLocation.AWSRegion is '${ACTUAL_GEO_REGION}', expected '${EXPECTED_GEO_REGION}' (silent-drop NOT closed)" >&2
  echo "${RECORDS}" | jq '.ResourceRecordSets[] | select(.SetIdentifier == "'"${SET_IDENTIFIER}"'")'
  exit 1
fi
echo "    OK: GeoProximityLocation.AWSRegion == ${EXPECTED_GEO_REGION} on AWS (silent-drop CLOSED by #609)"

# --- Assertion: CidrRoutingConfig reached AWS -------------------------
# Find the CIDR-routing record by Name prefix `cidr.` AND SetIdentifier, then
# assert its CidrRoutingConfig.CollectionId is non-empty AND LocationName ==
# the templated value. Seeing both proves the silent-drop is closed (this is
# the LAST SDK-unwired prop on AWS::Route53::RecordSet — type now complete).
CIDR_RECORD=$(echo "${RECORDS}" | jq -c \
  --arg sid "${CIDR_SET_IDENTIFIER}" \
  '.ResourceRecordSets[]
     | select((.Name | startswith("cidr.")) and (.SetIdentifier == $sid))')

if [ -z "${CIDR_RECORD}" ]; then
  echo "FAIL: no CIDR-routing record (Name 'cidr.*', SetIdentifier '${CIDR_SET_IDENTIFIER}') found on AWS" >&2
  echo "${RECORDS}" | jq '.ResourceRecordSets[] | {Name, SetIdentifier}'
  exit 1
fi

ACTUAL_CIDR_COLLECTION=$(echo "${CIDR_RECORD}" | jq -r '.CidrRoutingConfig.CollectionId // ""')
ACTUAL_CIDR_LOCATION=$(echo "${CIDR_RECORD}" | jq -r '.CidrRoutingConfig.LocationName // "null"')

if [ -z "${ACTUAL_CIDR_COLLECTION}" ]; then
  echo "FAIL: CidrRoutingConfig.CollectionId is empty on AWS (silent-drop NOT closed)" >&2
  echo "${CIDR_RECORD}" | jq '.'
  exit 1
fi
if [ "${ACTUAL_CIDR_LOCATION}" != "${EXPECTED_CIDR_LOCATION}" ]; then
  echo "FAIL: CidrRoutingConfig.LocationName is '${ACTUAL_CIDR_LOCATION}', expected '${EXPECTED_CIDR_LOCATION}' (silent-drop NOT closed)" >&2
  echo "${CIDR_RECORD}" | jq '.'
  exit 1
fi
echo "    OK: CidrRoutingConfig reached AWS (CollectionId='${ACTUAL_CIDR_COLLECTION}', LocationName='${ACTUAL_CIDR_LOCATION}') — silent-drop CLOSED by #609"

# --- Assertion: AZAffinity reached AWS on the SDK route (issue #6719) ----
# Before #6719 the SDK provider did not wire AZAffinity, so the record routed
# through Cloud Control: the value still reached AWS, which is why the routing
# layer is asserted too. The live read goes through the SDK: the aws CLI
# (2.38.4) does not model AZAffinity and drops it from its output.
# usage: assert_az_affinity <state json> <LocationType> <LocationId> <phase label>
assert_az_affinity() {
  local state="$1" want_type="$2" want_id="$3" phase="$4"
  local by live
  by=$(echo "${state}" | jq -r '.resources.AzAffinityRecord.provisionedBy // "<absent>"')
  if [ "${by}" != "sdk" ]; then
    echo "FAIL: ${phase}: AzAffinityRecord routing layer is '${by}', expected 'sdk' (AZAffinity still routes it to Cloud Control, #6719)" >&2
    exit 1
  fi
  live=$(node --input-type=module -e '
    import { createRequire } from "node:module";
    const r53 = createRequire(process.argv[1])("@aws-sdk/client-route-53");
    const [region, HostedZoneId, StartRecordName] = process.argv.slice(2);
    const client = new r53.Route53Client({ region });
    const out = await client.send(new r53.ListResourceRecordSetsCommand({
      HostedZoneId, StartRecordName, StartRecordType: "A" }));
    const hits = (out.ResourceRecordSets ?? []).filter(
      (r) => r.Name.startsWith("aza.") && r.SetIdentifier === "aza-1");
    console.log(JSON.stringify(hits.map((r) => r.AZAffinity
      ? { LocationType: r.AZAffinity.LocationType, LocationId: r.AZAffinity.LocationId }
      : null)));
  ' "${PWD}/../../../package.json" "${REGION}" "${ZONE_ID}" "aza.cdkd-test-${ACCOUNT_ID}.internal") || {
    echo "FAIL: ${phase}: the SDK read of the AZ-affinity record failed (#6719)" >&2
    exit 1
  }
  local want="[{\"LocationType\":\"${want_type}\",\"LocationId\":\"${want_id}\"}]"
  if [ "${live}" != "${want}" ]; then
    echo "FAIL: ${phase}: live AZAffinity of aza.* / aza-1 is ${live}, expected ${want} (#6719)" >&2
    exit 1
  fi
  echo "    OK: ${phase}: AZAffinity ${want_type} / ${want_id} is live on the SDK route (#6719)"
}
assert_az_affinity "${STATE}" Region "${REGION}" "Phase 1"

# --- Assertion: HostedZoneFeatures.EnableAcceleratedRecovery reached AWS
# The fixture's `hostedZoneFeatures: { enableAcceleratedRecovery: true }`
# (template member `EnableAcceleratedRecovery`, issue #5465) is wired through
# the post-create UpdateHostedZoneFeatures control-plane call. GetHostedZone
# surfaces it under `HostedZone.Features.AcceleratedRecoveryStatus`. Pre-#5465
# the provider read the undeclared `AcceleratedRecoveryStatus` key instead, so
# the CloudFormation member never reached AWS and this read came back `None`.
# Enabling is an ASYNC AWS-side transition (ENABLING_HOSTED_ZONE_LOCKED ->
# ENABLING -> ENABLED, ~4 min measured). CloudFormation's create returns only
# once it reads ENABLED, and so does cdkd's since #5465, so the deploy above
# must leave it settled: a transitional status here means the create returned
# early, leaving the zone locked against the record sets created after it.
ACCEL_RECOVERY=$(aws route53 get-hosted-zone --id "${ZONE_ID}" --region "${REGION}" \
  --query 'HostedZone.Features.AcceleratedRecoveryStatus' --output text 2>/dev/null)

case "${ACCEL_RECOVERY}" in
  ENABLED) ;;
  ENABLING|ENABLING_HOSTED_ZONE_LOCKED)
    echo "FAIL: HostedZone.Features.AcceleratedRecoveryStatus is '${ACCEL_RECOVERY}' after the deploy returned -- the create did not wait for ENABLED (#5465)" >&2
    exit 1
    ;;
  *)
    echo "FAIL: HostedZone.Features.AcceleratedRecoveryStatus is '${ACCEL_RECOVERY}', expected 'ENABLED' (declared EnableAcceleratedRecovery never sent, #5465)" >&2
    aws route53 get-hosted-zone --id "${ZONE_ID}" --region "${REGION}" | jq '.HostedZone'
    exit 1
    ;;
esac
echo "    OK: HostedZone.Features.AcceleratedRecoveryStatus == 'ENABLED' on AWS when the deploy returned (#609 / #5465)"

# --- Assertion: DelegationSetId on the SDK route (issue #2762) --------
# Before the fix the SDK provider did not handle `DelegationSetId`, so
# declaring it routed the zone through Cloud Control instead. GetHostedZone
# reports `DelegationSet.Id` only for a zone on a reusable delegation set.
ZONE_PROVISIONED_BY=$(echo "${STATE}" | jq -r '[.resources[] | select(.resourceType == "AWS::Route53::HostedZone")
  | .provisionedBy // "<absent>"] | join(" ")')
if [ "${ZONE_PROVISIONED_BY}" != "sdk" ]; then
  echo "FAIL: AWS::Route53::HostedZone routing layer is '${ZONE_PROVISIONED_BY}', expected 'sdk' (DelegationSetId still routes it to Cloud Control, #2762)" >&2
  exit 1
fi
LIVE_DS_ID=$(aws route53 get-hosted-zone --id "${ZONE_ID}" \
  --query 'DelegationSet.Id' --output text 2>/dev/null)
if [ "${LIVE_DS_ID}" != "/delegationset/${CDKD_TEST_DELEGATION_SET_ID}" ]; then
  echo "FAIL: hosted zone DelegationSet.Id is '${LIVE_DS_ID}', expected '/delegationset/${CDKD_TEST_DELEGATION_SET_ID}' (#2762)" >&2
  exit 1
fi
echo "    OK: hosted zone is on reusable delegation set ${CDKD_TEST_DELEGATION_SET_ID} (#2762)"

# --- Assertion: the baseline tags + query logging config are live -----
# Both are the BASELINE half of the #1160 route53 removal checks below. Asserting
# them here means a phase-3 "it's gone" result cannot be vacuously true because
# the value never reached AWS in the first place.
BASELINE_TAGS=$(aws route53 list-tags-for-resource \
  --resource-type hostedzone --resource-id "${ZONE_ID}" --region "${REGION}" \
  --query 'ResourceTagSet.Tags[].Key' --output json 2>/dev/null)

for expected_key in Keep Dropped; do
  if ! echo "${BASELINE_TAGS}" | jq -e --arg k "${expected_key}" 'index($k)' >/dev/null; then
    echo "FAIL: baseline hosted-zone tag '${expected_key}' is not on AWS" >&2
    echo "${BASELINE_TAGS}" | jq '.'
    exit 1
  fi
done
echo "    OK: baseline hosted-zone tags Keep + Dropped are live"

BASELINE_QLC=$(aws route53 list-query-logging-configs \
  --hosted-zone-id "${ZONE_ID}" --region "${REGION}" \
  --query 'length(QueryLoggingConfigs)' --output text 2>/dev/null)
if [ "${BASELINE_QLC}" != "1" ]; then
  echo "FAIL: expected exactly 1 baseline query logging config, got '${BASELINE_QLC}'" >&2
  aws route53 list-query-logging-configs --hosted-zone-id "${ZONE_ID}" --region "${REGION}" | jq '.'
  exit 1
fi
echo "    OK: baseline query logging config is live"

# --- Phase 2: REMOVAL redeploy (#1160 route53 batch) ------------------
# Drops the `Dropped` hosted-zone tag and the whole QueryLoggingConfig block.
# Pre-fix, BOTH survived the redeploy: applyHostedZoneTags only ever sent
# AddTags (no untag diff), and applyQueryLoggingConfig returned early on an
# absent block so the live config kept writing to CloudWatch — and kept
# billing — with `cdkd diff` reporting no changes. Real CloudFormation removes
# both (live A/B, 2026-08-10).
echo "==> Phase 2: REMOVAL redeploy (drop the Dropped tag + QueryLoggingConfig + HostedZoneFeatures)"
CDKD_TEST_REMOVAL=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

REMOVAL_TAGS=$(aws route53 list-tags-for-resource \
  --resource-type hostedzone --resource-id "${ZONE_ID}" --region "${REGION}" \
  --query 'ResourceTagSet.Tags[].Key' --output json 2>/dev/null)

if echo "${REMOVAL_TAGS}" | jq -e 'index("Dropped")' >/dev/null; then
  echo "FAIL: hosted-zone tag 'Dropped' survived its removal from the template (no untag diff)" >&2
  echo "${REMOVAL_TAGS}" | jq '.'
  exit 1
fi
# The kept tag must still be there — an untag diff that clears everything is
# just as wrong as one that clears nothing. Assert its VALUE, not just its
# presence: a reset that clobbers the value would pass a key-only check.
KEPT_VALUE=$(aws route53 list-tags-for-resource \
  --resource-type hostedzone --resource-id "${ZONE_ID}" --region "${REGION}" \
  --query 'ResourceTagSet.Tags[?Key==`Keep`].Value | [0]' --output text)
if [ "${KEPT_VALUE}" != "yes" ]; then
  echo "FAIL: hosted-zone tag 'Keep' is '${KEPT_VALUE}', expected 'yes' (removed or clobbered)" >&2
  echo "${REMOVAL_TAGS}" | jq '.'
  exit 1
fi
echo "    OK: 'Dropped' untagged and 'Keep' retained (#1160 HostedZoneTags removal reset)"

REMOVAL_QLC=$(aws route53 list-query-logging-configs \
  --hosted-zone-id "${ZONE_ID}" --region "${REGION}" \
  --query 'length(QueryLoggingConfigs)' --output text 2>/dev/null)
if [ "${REMOVAL_QLC}" != "0" ]; then
  echo "FAIL: query logging config survived its removal from the template (got ${REMOVAL_QLC}, expected 0)" >&2
  aws route53 list-query-logging-configs --hosted-zone-id "${ZONE_ID}" --region "${REGION}" | jq '.'
  exit 1
fi
echo "    OK: query logging config deleted (#1160 QueryLoggingConfig removal reset)"

# Issue #5465: the removal phase also drops HostedZoneFeatures, which
# CloudFormation answers by disabling the feature and returning once it reads
# DISABLED (live A/B, 2026-10-28: UPDATE_COMPLETE after ~3.5 min, status
# DISABLED at completion). cdkd's update must do the same: a transitional
# status here means the update returned early; ENABLED means no disable was sent.
REMOVAL_ACCEL=$(aws route53 get-hosted-zone --id "${ZONE_ID}" --region "${REGION}" \
  --query 'HostedZone.Features.AcceleratedRecoveryStatus' --output text 2>/dev/null)
if [ "${REMOVAL_ACCEL}" != "DISABLED" ]; then
  echo "FAIL: AcceleratedRecoveryStatus is '${REMOVAL_ACCEL}' after the removal redeploy, expected 'DISABLED' (removed HostedZoneFeatures not disabled, or not waited for, #5465)" >&2
  exit 1
fi
echo "    OK: AcceleratedRecoveryStatus == 'DISABLED' when the removal redeploy returned (#5465)"

# Issue #6719: the removal phase changes the record's AZAffinity in place
# (Region -> Global on the same SetIdentifier), so the update must UPSERT it.
REMOVAL_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
assert_az_affinity "${REMOVAL_STATE}" Global global "Phase 2 update"

# --- Phase 2.5: the IMPORT path records NameServers too (issue #1875) ------
# Everything above adopts the deploy-CREATED record. `importHostedZone` is a
# different write path, and it returned `attributes: {}` from both of its
# branches — so a zone that entered state through `cdkd import` had no
# NameServers, the resolver's flat-attribute lookup missed, resolution fell
# through to the physical-id fallback, and the same Fn::Join asserted above
# threw and dropped the Output. This phase re-adopts the already-deployed
# zone and re-runs the SAME two Output assertions against the imported
# record, which is the only way to see that the two write paths agree.
echo "==> Phase 2.5: re-adopt the hosted zone via cdkd import (#1875)"

# Re-read state: phase 2 rewrote it, so the phase 1 capture is stale. Guard
# the read the way line 146 does -- without it an S3 failure surfaces either
# as a bare pipefail abort on the jq below or, worse, as the misleading "no
# HostedZone row in state" verdict, neither of which names the real cause.
STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
if [ -z "${STATE}" ]; then
  echo "FAIL: could not read state at s3://${STATE_BUCKET}/${STATE_KEY} before the import phase" >&2
  exit 1
fi
ZONE_LOGICAL_ID=$(echo "${STATE}" | jq -r '
  .resources | to_entries[]
  | select(.value.resourceType == "AWS::Route53::HostedZone") | .key' | head -1)
if [ -z "${ZONE_LOGICAL_ID}" ]; then
  echo "FAIL: no AWS::Route53::HostedZone row in state to re-import" >&2
  echo "${STATE}" | jq '.resources | map_values(.resourceType)'
  exit 1
fi
echo "    Hosted zone logical id: ${ZONE_LOGICAL_ID}"

# --- 2.5a: auto mode RESOLVES this zone by its intrinsic Name (#1897) ------
# Auto mode gives the zone no `--resource`, so `importHostedZone` takes its
# name-lookup branch. This fixture's zone name embeds the account
# (`cdkd-test-${this.account}.internal`), so on an env-agnostic stack the
# synthesized `Name` is an `Fn::Join` over `{Ref: AWS::AccountId}` rather than
# a string. Before issue #1897 the provider saw that Join, its
# `typeof zoneName !== 'string'` guard declined, and the row came back
# `skipped-not-found`; this arm asserted that skip as a tripwire. `import.ts`
# now resolves intrinsics built only from literals and the account / region
# pseudo-parameters before calling a provider, so the name route must find
# the zone deployed above -- and this arm asserts exactly that id.
#
# The fix is not Route 53's: it sits in front of every provider. So the arm
# also asserts the fixture's query-log group, whose `LogGroupName` is the same
# account-built Join read through `import-helpers.ts`' `readNameProperty` -- a
# second, independent provider on the same path.
#
# It runs under --dry-run because whole-stack auto mode REBUILDS the resource
# map: three of this fixture's types (Route53::HealthCheck,
# Route53::CidrCollection, Logs::ResourcePolicy) route through Cloud Control
# and have no SDK provider, hence no import(), so a persisted auto import
# would drop their rows and destroy would leak them. --dry-run still runs
# every provider's import() for real against AWS and still writes the
# resolved mapping (both happen before the early return), so the resolution is
# genuinely measured while state is left untouched. The attributes the name
# route records are therefore not observable here (the mapping carries ids
# only); the --resource branch below persists and asserts them, and the
# name route's attribute read is unit-tested.
IMPORT_MAP=$(mktemp)
IMPORT_STDERR=$(mktemp)
# Keep stdout too: the per-row import summary (imported / skipped / failed and
# the reason) is printed there, and it is the only thing that explains a zone
# that did not resolve. Discarding it costs a whole re-run to learn why.
IMPORT_STDOUT=$(mktemp)
STATE_BEFORE_DRYRUN=$(printf '%s' "${STATE}" | jq -S -c '.')
# `--force` is required even though `--dry-run` writes nothing: the
# existing-state guard runs BEFORE the import loop, while the dry-run early
# return sits after it (and before `saveState`). So the guard cannot see that
# this invocation is inert, and refuses whole-stack auto mode over existing
# state without the flag. Measured, not assumed -- the first run of this arm
# failed on exactly that. The state comparison below is what proves the pair
# is genuinely non-mutating rather than trusting the flag's description.
if ! AWS_REGION="${REGION}" node "${LOCAL_DIST}" import "${STACK}" \
  --auto --dry-run --force --record-resource-mapping "${IMPORT_MAP}" \
  --state-bucket "${STATE_BUCKET}" \
  --yes >"${IMPORT_STDOUT}" 2>"${IMPORT_STDERR}"; then
  echo "FAIL: cdkd import --auto --dry-run failed" >&2
  cat "${IMPORT_STDOUT}" >&2
  cat "${IMPORT_STDERR}" >&2
  rm -f "${IMPORT_MAP}" "${IMPORT_STDERR}" "${IMPORT_STDOUT}"
  exit 1
fi
rm -f "${IMPORT_STDERR}"

# Validate the payload before the jq that assumes an object (same rule the
# live delegation-set read above follows).
if ! jq -e 'type == "object"' "${IMPORT_MAP}" >/dev/null 2>&1; then
  echo "FAIL: --record-resource-mapping did not write a JSON object" >&2
  echo "  file said: $(cat "${IMPORT_MAP}")" >&2
  rm -f "${IMPORT_MAP}" "${IMPORT_STDOUT}"
  exit 1
fi
MAPPED_ZONE_RAW=$(jq -r --arg k "${ZONE_LOGICAL_ID}" '.[$k] // empty' "${IMPORT_MAP}")
if [ "${MAPPED_ZONE_RAW}" != "${ZONE_ID}" ]; then
  echo "FAIL: auto import mapped ${ZONE_LOGICAL_ID} to '${MAPPED_ZONE_RAW}', expected the deployed zone ${ZONE_ID}" >&2
  echo "  The zone Name synthesizes to an Fn::Join over AWS::AccountId; the import" >&2
  echo "  pre-pass must resolve it so the name lookup finds the zone (issue #1897)." >&2
  echo "  If the plan shows the row FAILED as ambiguous, a zone of the same name leaked" >&2
  echo "  from an earlier run is the likelier cause (the name route refuses to guess)." >&2
  echo "  The import plan said:" >&2
  cat "${IMPORT_STDOUT}" >&2
  rm -f "${IMPORT_MAP}" "${IMPORT_STDOUT}"
  exit 1
fi

# The second provider on the same path: the query-log group, looked up by its
# account-built LogGroupName. Its logical id is read from state rather than
# spelled, since CDK derives it.
LOG_GROUP_LOGICAL_ID=$(echo "${STATE}" | jq -r '
  .resources | to_entries[]
  | select(.value.resourceType == "AWS::Logs::LogGroup") | .key' | head -1)
if [ -z "${LOG_GROUP_LOGICAL_ID}" ]; then
  echo "FAIL: no AWS::Logs::LogGroup row in state to check the import mapping against" >&2
  rm -f "${IMPORT_MAP}" "${IMPORT_STDOUT}"
  exit 1
fi
EXPECTED_LOG_GROUP_NAME="/aws/route53/cdkd-test-${ACCOUNT_ID}.internal"
MAPPED_LOG_GROUP=$(jq -r --arg k "${LOG_GROUP_LOGICAL_ID}" '.[$k] // empty' "${IMPORT_MAP}")
if [ "${MAPPED_LOG_GROUP}" != "${EXPECTED_LOG_GROUP_NAME}" ]; then
  echo "FAIL: auto import mapped ${LOG_GROUP_LOGICAL_ID} to '${MAPPED_LOG_GROUP}', expected '${EXPECTED_LOG_GROUP_NAME}'" >&2
  echo "  The LogGroupName is the same account-built Fn::Join (issue #1897). The import plan said:" >&2
  cat "${IMPORT_STDOUT}" >&2
  rm -f "${IMPORT_MAP}" "${IMPORT_STDOUT}"
  exit 1
fi

# And the printed plan -- what a user reads -- must report the zone with that
# id too, not only the mapping file.
ZONE_PLAN_LINE=$(grep -F "${ZONE_LOGICAL_ID} (AWS::Route53::HostedZone)" "${IMPORT_STDOUT}" || true)
if ! grep -qF "(${ZONE_ID})" <<<"${ZONE_PLAN_LINE}"; then
  echo "FAIL: the import plan does not report ${ZONE_LOGICAL_ID} imported as ${ZONE_ID}; it said:" >&2
  echo "  ${ZONE_PLAN_LINE:-<no row>}" >&2
  rm -f "${IMPORT_MAP}" "${IMPORT_STDOUT}"
  exit 1
fi
rm -f "${IMPORT_MAP}" "${IMPORT_STDOUT}"

# --dry-run must not have touched state. Compare the whole document (sorted,
# compact) rather than a timestamp: a write that happened to preserve
# lastModified would still be a write.
STATE_AFTER_DRYRUN=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null | jq -S -c '.')
if [ "${STATE_BEFORE_DRYRUN}" != "${STATE_AFTER_DRYRUN}" ]; then
  echo "FAIL: --dry-run import mutated the state document" >&2
  exit 1
fi
echo "    OK: auto mode resolved the intrinsic-Name zone and log group (issue #1897) and wrote no state"

# --- 2.5b: the --resource branch, PERSISTED --------------------------------
# Selective mode (an override, no --auto) is a non-destructive merge: only the
# listed row is rewritten and every unlisted row is preserved, so the Cloud
# Control-backed resources above keep their state and destroy stays complete.
#
# The override is deliberately spelled with the `/hostedzone/` PREFIX, for two
# reasons that both matter:
#   1. It is the form this fix normalizes — `attributes.Id` must come out
#      bare, matching what a deploy CREATE records.
#   2. It makes this arm DISCRIMINATING. `import.ts` carries prior attributes
#      over when the physical id is unchanged, so re-importing at the bare id
#      would preserve the good map that phase 1's deploy wrote and the arm
#      would pass even with the fix reverted. Changing the recorded physical
#      id disables that carry-over, so the attributes asserted below can only
#      have come from this import.
AWS_REGION="${REGION}" node "${LOCAL_DIST}" import "${STACK}" \
  --resource "${ZONE_LOGICAL_ID}=/hostedzone/${ZONE_ID}" \
  --state-bucket "${STATE_BUCKET}" \
  --force --yes

IMPORTED_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
IMPORTED_ZONE=$(echo "${IMPORTED_STATE}" | jq -c --arg k "${ZONE_LOGICAL_ID}" '.resources[$k] // empty')
if [ -z "${IMPORTED_ZONE}" ]; then
  echo "FAIL: ${ZONE_LOGICAL_ID} is missing from state after the selective import" >&2
  exit 1
fi

# Confirm the premise of this arm before trusting its conclusion: if the
# physical id did NOT change, carry-over was live and the attribute
# assertions below prove nothing about the import path.
IMPORTED_PHYSICAL_ID=$(echo "${IMPORTED_ZONE}" | jq -r '.physicalId')
if [ "${IMPORTED_PHYSICAL_ID}" = "${ZONE_ID}" ]; then
  echo "FAIL: physical id is still '${ZONE_ID}', so import.ts carried the prior attributes over" >&2
  echo "  this arm cannot discriminate in that state -- the override must change the recorded id" >&2
  exit 1
fi

# `Id` must be BARE even though the override carried the prefix.
IMPORTED_ATTR_ID=$(echo "${IMPORTED_ZONE}" | jq -r '.attributes.Id // empty')
if [ "${IMPORTED_ATTR_ID}" != "${ZONE_ID}" ]; then
  echo "FAIL: imported attributes.Id is '${IMPORTED_ATTR_ID}', expected the bare '${ZONE_ID}'" >&2
  echo "  a /hostedzone/-prefixed override must be normalized the way createHostedZone does" >&2
  exit 1
fi

# And NameServers must be a real LIST matching the live delegation set —
# the record that was `{}` before this fix.
if ! echo "${IMPORTED_ZONE}" | jq -e '.attributes.NameServers | type == "array" and length > 0' >/dev/null 2>&1; then
  echo "FAIL: imported attributes.NameServers is not a non-empty array" >&2
  echo "${IMPORTED_ZONE}" | jq '.attributes'
  exit 1
fi
IMPORTED_NS_SORTED=$(echo "${IMPORTED_ZONE}" | jq -r '.attributes.NameServers | sort | join(",")')
if [ "${IMPORTED_NS_SORTED}" != "${LIVE_NAME_SERVERS_SORTED}" ]; then
  echo "FAIL: imported NameServers do not match Route 53" >&2
  echo "  got:      ${IMPORTED_NS_SORTED}" >&2
  echo "  expected: ${LIVE_NAME_SERVERS_SORTED}" >&2
  exit 1
fi
echo "    OK: the --resource branch recorded a bare Id + a live-matching NameServers LIST"

# --- 2.5c: put the canonical physical id back, BEFORE any deploy -----------
# 2.5b deliberately recorded the prefixed form to defeat the attribute
# carry-over. Restoring the bare id here is not tidiness -- it has to happen
# before the redeploy below, and the reason was found the hard way against
# real AWS: every RecordSet in this fixture takes its `HostedZoneId` from a
# `Ref` to the zone, so while the zone's recorded physical id is
# `/hostedzone/Z...` the resolver hands the records a DIFFERENT HostedZoneId
# than the one in their state. `HostedZoneId` is immutable, so the deploy
# planned a replacement of all three records, and create-first then collided
# with the live RRSets ("but it already exists"). Ordering the restore first
# makes the redeploy a clean NO_CHANGE.
#
# The restore is also still DISCRIMINATING for the same reason 2.5b is: the
# physical id changes again (prefixed -> bare), so nothing is carried over
# and the attributes asserted below can only have come from this import.
# Phase 3 then destroys through exactly the record a normal deploy leaves,
# rather than through a shape only this test produces.
AWS_REGION="${REGION}" node "${LOCAL_DIST}" import "${STACK}" \
  --resource "${ZONE_LOGICAL_ID}=${ZONE_ID}" \
  --state-bucket "${STATE_BUCKET}" \
  --force --yes

# Keep the WHOLE document: 2.5d edits it (it drops two output keys) and must
# put back everything else byte-for-byte, so it needs more than the zone row.
REIMPORT_BASE_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
if [ -z "${REIMPORT_BASE_STATE}" ]; then
  echo "FAIL: could not read state after the restoring import" >&2
  exit 1
fi
RESTORED_ZONE=$(echo "${REIMPORT_BASE_STATE}" \
  | jq -c --arg k "${ZONE_LOGICAL_ID}" '.resources[$k] // empty')
RESTORED_PHYSICAL_ID=$(echo "${RESTORED_ZONE}" | jq -r '.physicalId // empty')
if [ "${RESTORED_PHYSICAL_ID}" != "${ZONE_ID}" ]; then
  echo "FAIL: physical id is '${RESTORED_PHYSICAL_ID}' after the restore, expected ${ZONE_ID}" >&2
  exit 1
fi
if ! echo "${RESTORED_ZONE}" | jq -e '.attributes.NameServers | type == "array" and length > 0' >/dev/null 2>&1; then
  echo "FAIL: NameServers were lost by the restoring import" >&2
  echo "${RESTORED_ZONE}" | jq '.attributes'
  exit 1
fi
# Compare the MEMBERS, not just the shape: this import re-read them from AWS
# with carry-over disabled, so it is a second independent parity measurement
# rather than a repeat of 2.5b's.
RESTORED_NS_SORTED=$(echo "${RESTORED_ZONE}" | jq -r '.attributes.NameServers | sort | join(",")')
if [ "${RESTORED_NS_SORTED}" != "${LIVE_NAME_SERVERS_SORTED}" ]; then
  echo "FAIL: NameServers re-read by the restoring import do not match Route 53" >&2
  echo "  got:      ${RESTORED_NS_SORTED}" >&2
  echo "  expected: ${LIVE_NAME_SERVERS_SORTED}" >&2
  exit 1
fi
RESTORED_ATTR_ID=$(echo "${RESTORED_ZONE}" | jq -r '.attributes.Id // empty')
if [ "${RESTORED_ATTR_ID}" != "${ZONE_ID}" ]; then
  echo "FAIL: restored attributes.Id is '${RESTORED_ATTR_ID}', expected '${ZONE_ID}'" >&2
  exit 1
fi
echo "    OK: canonical physical id restored, attributes re-read and matching Route 53"

# --- 2.5d: the Outputs resolve from the IMPORTED record --------------------
# This is the user-visible symptom. `cdkd import` does not resolve Outputs
# (it preserves the existing map), so it takes a deploy to re-resolve them —
# and that deploy reads the attribute record the import just wrote.
#
# DROP the two outputs first, and note this is what makes the arm able to
# fail at all. `cdkd import` carries `existingState.outputs` forward, so
# Phase 1's correct values are still sitting in state here; and the no-change
# deploy path keeps the PERSISTED map verbatim whenever resolution fails
# (`resolutionFailed` -> `outputs: persistedOutputs`), precisely so a partial
# resolve cannot clobber good outputs. Together those mean a broken resolve
# would leave Phase 1's values in place and every assertion below would read
# them and pass — the arm would be green with the provider fix reverted
# (measured: it was, before this deletion was added).
#
# With the keys removed, the two outcomes finally differ: a resolution
# failure leaves them ABSENT (red), while a successful resolve makes the map
# differ from the persisted one, flips `outputsChanged`, and re-persists them
# (green). Safe on the failure path — destroy does not read outputs.
echo "==> Phase 2.5d: drop the two NameServers outputs so the redeploy must re-resolve them"
PRUNED_STATE=$(echo "${REIMPORT_BASE_STATE}" \
  | jq 'del(.outputs.HostedZoneNameServers, .outputs.HostedZoneNameServersList)')
if ! printf '%s' "${PRUNED_STATE}" | jq -e '.outputs | has("HostedZoneNameServers") | not' >/dev/null 2>&1; then
  echo "FAIL: could not remove HostedZoneNameServers from the state document" >&2
  exit 1
fi
printf '%s' "${PRUNED_STATE}" | aws s3 cp - "s3://${STATE_BUCKET}/${STATE_KEY}"

# Confirm the deletion actually landed in S3 before relying on it: if the put
# silently no-opped, the assertions below would be reading Phase 1's outputs
# again and the arm would be vacuous in exactly the way this block fixes.
PRUNED_READBACK=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
if printf '%s' "${PRUNED_READBACK}" | jq -e '.outputs | has("HostedZoneNameServers") or has("HostedZoneNameServersList")' >/dev/null 2>&1; then
  echo "FAIL: the NameServers outputs are still in S3 state; the redeploy assertion would be vacuous" >&2
  printf '%s' "${PRUNED_READBACK}" | jq '.outputs | keys'
  exit 1
fi

echo "==> Phase 2.5d: redeploy so the Outputs re-resolve from the imported record"
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

REIMPORTED_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)

# (1) The Fn::Join Output — absent entirely before the fix, because Fn::Join
# threw on the physical-id string the fallback handed back and resolveOutputs
# swallowed it per-output.
REIMPORTED_JOINED=$(echo "${REIMPORTED_STATE}" | jq -r '.outputs.HostedZoneNameServers // empty')
if [ -z "${REIMPORTED_JOINED}" ]; then
  echo "FAIL: HostedZoneNameServers output is absent after re-import (#1875 symptom)" >&2
  echo "${REIMPORTED_STATE}" | jq '.outputs'
  exit 1
fi
REIMPORTED_JOINED_SORTED=$(printf '%s' "${REIMPORTED_JOINED}" | jq -Rr 'split(",") | sort | join(",")')
if [ "${REIMPORTED_JOINED_SORTED}" != "${LIVE_NAME_SERVERS_SORTED}" ]; then
  echo "FAIL: HostedZoneNameServers output does not match Route 53 after re-import" >&2
  echo "  got:      ${REIMPORTED_JOINED_SORTED}" >&2
  echo "  expected: ${LIVE_NAME_SERVERS_SORTED}" >&2
  exit 1
fi

# (2) The bare Fn::GetAtt Output — the PARITY claim the provider docblock
# makes ("an imported zone and a deployed one resolve identically"). Only
# this one can see a shape divergence: the joined form renders a list and a
# comma-string identically, so it cannot tell them apart.
REIMPORTED_LIST_TYPE=$(echo "${REIMPORTED_STATE}" | jq -r '.outputs.HostedZoneNameServersList | type')
if [ "${REIMPORTED_LIST_TYPE}" != "array" ]; then
  echo "FAIL: HostedZoneNameServersList is '${REIMPORTED_LIST_TYPE}' after re-import, expected 'array'" >&2
  echo "  an IMPORTED zone must persist the same JSON array a DEPLOYED one does" >&2
  echo "${REIMPORTED_STATE}" | jq '.outputs.HostedZoneNameServersList'
  exit 1
fi
REIMPORTED_LIST_COUNT=$(echo "${REIMPORTED_STATE}" | jq -r '.outputs.HostedZoneNameServersList | length')
if [ "${REIMPORTED_LIST_COUNT}" != "${LIVE_NAME_SERVERS_COUNT}" ]; then
  echo "FAIL: HostedZoneNameServersList has ${REIMPORTED_LIST_COUNT} element(s) after re-import, Route 53 reports ${LIVE_NAME_SERVERS_COUNT}" >&2
  echo "${REIMPORTED_STATE}" | jq '.outputs.HostedZoneNameServersList'
  exit 1
fi
REIMPORTED_LIST_SORTED=$(echo "${REIMPORTED_STATE}" | jq -r '.outputs.HostedZoneNameServersList | sort | join(",")')
if [ "${REIMPORTED_LIST_SORTED}" != "${LIVE_NAME_SERVERS_SORTED}" ]; then
  echo "FAIL: HostedZoneNameServersList members do not match Route 53 after re-import" >&2
  echo "  got:      ${REIMPORTED_LIST_SORTED}" >&2
  echo "  expected: ${LIVE_NAME_SERVERS_SORTED}" >&2
  exit 1
fi
echo "    OK: an IMPORTED zone resolved both Outputs identically to a DEPLOYED one (${REIMPORTED_LIST_COUNT}-element LIST)"

# --- Phase 2.7: RENAME redeploys (issue #3741) ------------------------------
# Changes each part of a record's Route 53 identity, in two redeploys split by
# how the pre-fix binary failed, so each half goes red at its OWN line:
#   2.7a  TestARecord's Name (test -> test-renamed). Pre-fix, updateRecordSet
#         sent a lone UPSERT of the new record, the deploy SUCCEEDED, and the
#         old record stayed live and untracked (the zone delete then failed as
#         not empty) -- measured against real AWS.
#   2.7b  GeoProximityRecord's SetIdentifier (geo-use1 -> geo-use1-renamed) and
#         TypeSwapRecord's Type (A -> CNAME on one name). Pre-fix, Route 53
#         REFUSED the UPSERT: the new record conflicts with the old one it did
#         not delete ("a GEO_PROXIMITY RRSet with the same name, type and
#         routing ... already exists", measured).
# CloudFormation swaps all three in place (live A/B on the issue). Everything
# else matches the 2.5d template.
ZONE_NAME="cdkd-test-${ACCOUNT_ID}.internal."
# Count the records named $1 (fully qualified, trailing dot) of type $2 whose
# SetIdentifier is $3 ("" = none) in a list-resource-record-sets JSON on stdin.
count_records() {
  jq --arg n "$1" --arg t "$2" --arg s "$3" \
    '[.ResourceRecordSets[] | select(.Name == $n and .Type == $t and ((.SetIdentifier // "") == $s))] | length'
}
list_zone_records() {
  aws route53 list-resource-record-sets --hosted-zone-id "${ZONE_ID}" --region "${REGION}" --output json
}
expect_records() { # usage: expect_records <json> <name> <type> <setId> <expected count> <description>
  local got
  got=$(printf '%s' "$1" | count_records "$2" "$3" "$4") || return 1
  if [ "${got}" != "$5" ]; then
    echo "FAIL: $6 (found ${got} record(s) named $2 type $3 SetIdentifier '${4}', expected $5)" >&2
    printf '%s' "$1" | jq -c '.ResourceRecordSets[] | {Name, Type, SetIdentifier}' >&2
    exit 1
  fi
}

# While the zone's AcceleratedRecovery feature is transitioning, Route 53
# refuses EVERY record mutation ("is marked disabled for mutation"), and the
# transition can outlast the deploy's retry budget -- a pre-fix run's rollback
# hit exactly that. Since #5465 a deploy that toggles the feature waits for it
# to settle; this guard stays so the renames below fail only for their own
# reasons, whatever the phases before them left.
ACCEL_SETTLED=""
for _ in $(seq 1 90); do
  ACCEL_NOW=$(aws route53 get-hosted-zone --id "${ZONE_ID}" --region "${REGION}" \
    --query 'HostedZone.Features.AcceleratedRecoveryStatus' --output text)
  case "${ACCEL_NOW}" in
    ENABLED|DISABLED|None) ACCEL_SETTLED="${ACCEL_NOW}"; break ;;
  esac
  sleep 10
done
if [ -z "${ACCEL_SETTLED}" ]; then
  echo "FAIL: AcceleratedRecoveryStatus did not settle within 900s (last: ${ACCEL_NOW:-unknown})" >&2
  exit 1
fi
echo "    OK: AcceleratedRecoveryStatus settled at ${ACCEL_SETTLED}"

# The BASELINE half: the three old records are live before the rename, so the
# "old record is gone" checks below cannot pass vacuously.
PRE_RENAME_RECORDS=$(list_zone_records)
expect_records "${PRE_RENAME_RECORDS}" "test.${ZONE_NAME}" A "" 1 "baseline A record is not live"
expect_records "${PRE_RENAME_RECORDS}" "swap.${ZONE_NAME}" A "" 1 "baseline swap A record is not live"
expect_records "${PRE_RENAME_RECORDS}" "geo.${ZONE_NAME}" A "${SET_IDENTIFIER}" 1 "baseline geo record is not live"
echo "    OK: the three records to rename are live"

# Issue #7851, a PREVIEW only (nothing is deployed): rename the hosted zone, a
# replacement, beside the A record's rename. The record's HostedZoneId is then
# a propagated ceiling, which used to erase the rename's certain replacement:
# the diff showed "may be replaced". The zone row is the sentinel that the
# `zone` mode reached the template.
echo "==> Phase 2.6z: diff of a record rename beside a hosted zone replacement (#7851)"
ZONE_RENAME_DIFF=$(CDKD_TEST_RENAME=name,zone node "${LOCAL_DIST}" diff "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --json)
impact_of() {
  printf '%s' "${ZONE_RENAME_DIFF}" | jq -r --arg p "$1" \
    '[.[0].destructiveChanges[] | select(.constructPath == $p) | .impact] | join(",")'
}
ZONE_IMPACT=$(impact_of "${STACK}/TestZone/Resource")
A_IMPACT=$(impact_of "${STACK}/TestARecord/Resource")
if [ "${ZONE_IMPACT}" != "WILL_REPLACE" ]; then
  echo "FAIL: the zone rename did not preview as a replacement ('${ZONE_IMPACT}'); the 'zone' mode did not reach the template" >&2
  exit 1
fi
if [ "${A_IMPACT}" != "WILL_REPLACE" ]; then
  echo "FAIL: the renamed A record beside a zone replacement previews as '${A_IMPACT}', expected WILL_REPLACE (#7851)" >&2
  exit 1
fi
A_ID=$(printf '%s' "${ZONE_RENAME_DIFF}" | jq -r --arg p "${STACK}/TestARecord/Resource" \
  '[.[0].destructiveChanges[] | select(.constructPath == $p) | .logicalId] | join(",")')
A_REASON=$(printf '%s' "${ZONE_RENAME_DIFF}" | jq -r --arg id "${A_ID}" \
  '[.[0].changes[] | select(.logicalId == $id) | .providerReplacement // ""] | join(",")')
case "${A_REASON}" in
  *"Name changed"*) ;;
  *)
    echo "FAIL: the renamed A record (${A_ID}) carries no rename reason beside the zone replacement ('${A_REASON}', #7851)" >&2
    exit 1
    ;;
esac
echo "    OK: the renamed record previews as a certain replacement beside the zone's"

echo "==> Phase 2.7a: RENAME redeploy (Name, #3741)"
CDKD_TEST_RENAME=name node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

NAME_RENAMED_RECORDS=$(list_zone_records)
expect_records "${NAME_RENAMED_RECORDS}" "test.${ZONE_NAME}" A "" 0 "the renamed A record's OLD name is still live (#3741)"
expect_records "${NAME_RENAMED_RECORDS}" "test-renamed.${ZONE_NAME}" A "" 1 "the renamed A record's NEW name is not live"
# The records of the next phase are untouched by this one.
expect_records "${NAME_RENAMED_RECORDS}" "swap.${ZONE_NAME}" A "" 1 "the swap A record changed before its own phase"
expect_records "${NAME_RENAMED_RECORDS}" "geo.${ZONE_NAME}" A "${SET_IDENTIFIER}" 1 "the geo record changed before its own phase"
echo "    OK: the Name rename replaced the old record (no leftover)"
expect_records "${NAME_RENAMED_RECORDS}" "grp-c.${ZONE_NAME}" A "" 0 "the group record removed from the template is still live (#6530)"
expect_records "${NAME_RENAMED_RECORDS}" "grp-d.${ZONE_NAME}" A "" 1 "the group record added to the template is not live (#6530)"
expect_records "${NAME_RENAMED_RECORDS}" "grp-a.${ZONE_NAME}" A "" 1 "the unchanged group record is gone (#6530)"
GRP_B_UPDATED=$(printf '%s' "${NAME_RENAMED_RECORDS}" | jq -r --arg n "grp-b.${ZONE_NAME}" \
  '[.ResourceRecordSets[] | select(.Name == $n and .Type == "TXT") | .ResourceRecords[].Value] | join(",")')
if [ "${GRP_B_UPDATED}" != '"v2"' ]; then
  echo "FAIL: the changed group record grp-b is '${GRP_B_UPDATED}', expected '\"v2\"' (#6530)" >&2
  exit 1
fi
echo "    OK: the RecordSetGroup update added, changed and removed its records in one batch"
# Issue #6537: both switched from HostedZoneName to the same zone's
# HostedZoneId in 2.7a. The discriminator is the 2.7a deploy succeeding: a
# replacement creates first in the same zone, which Route 53 refuses while
# the live record holds the name. The checks below pin what that update
# recorded (the physical ids alone would match after a same-zone replacement).
ZONE_KEY_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
if [ -z "${ZONE_KEY_STATE}" ]; then
  echo "FAIL: could not read state after the Phase 2.7a redeploy (#6537)" >&2
  exit 1
fi
ZONE_KEY_ID_AFTER=$(echo "${ZONE_KEY_STATE}" | jq -r '.resources.ZoneKeyRecord.physicalId // empty')
GROUP_ID_AFTER=$(echo "${ZONE_KEY_STATE}" | jq -r '.resources.RecordGroup.physicalId // empty')
ZONE_KEY_RECORDED=$(echo "${ZONE_KEY_STATE}" | jq -r '.resources.ZoneKeyRecord.properties.HostedZoneId // empty')
if [ "${ZONE_KEY_ID_AFTER}" != "${ZONE_KEY_ID_BEFORE}" ] || [ "${GROUP_ID_AFTER}" != "${GROUP_PHYSICAL_ID}" ]; then
  echo "FAIL: the HostedZoneName -> HostedZoneId switch changed a physical id (#6537): ZoneKeyRecord '${ZONE_KEY_ID_BEFORE}' -> '${ZONE_KEY_ID_AFTER}', RecordGroup '${GROUP_PHYSICAL_ID}' -> '${GROUP_ID_AFTER}'" >&2
  exit 1
fi
if [ "${ZONE_KEY_RECORDED}" != "${GROUP_ZONE_ID}" ]; then
  echo "FAIL: ZoneKeyRecord's state records HostedZoneId '${ZONE_KEY_RECORDED}', not the stack zone '${GROUP_ZONE_ID}' (#6537)" >&2
  exit 1
fi
expect_records "${NAME_RENAMED_RECORDS}" "zonekey.${ZONE_NAME}" A "" 1 "the zone-key switch left ZoneKeyRecord not live (#6537)"
echo "    OK: HostedZoneName -> HostedZoneId updated ZoneKeyRecord and RecordGroup in place (#6537)"

# Issue #3890: the same redeploy raises PipeRecord's TTL 300 -> 600, an
# in-place UPDATE of a record whose name contains `|` -- one record, new TTL.
PIPE_UPDATE_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
if [ -z "${PIPE_UPDATE_STATE}" ]; then
  echo "FAIL: could not read state after the Phase 2.7a redeploy" >&2
  exit 1
fi
assert_pipe_record "${PIPE_UPDATE_STATE}" 600 "Phase 2.7a update"

echo "==> Phase 2.7b: RENAME redeploy (SetIdentifier + Type A -> CNAME, #3741)"
CDKD_TEST_RENAME=name,swap node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

POST_RENAME_RECORDS=$(list_zone_records)
expect_records "${POST_RENAME_RECORDS}" "geo.${ZONE_NAME}" A "${SET_IDENTIFIER}" 0 "the geo record's OLD SetIdentifier is still live (#3741)"
expect_records "${POST_RENAME_RECORDS}" "geo.${ZONE_NAME}" A "${SET_IDENTIFIER}-renamed" 1 "the geo record's NEW SetIdentifier is not live"
expect_records "${POST_RENAME_RECORDS}" "swap.${ZONE_NAME}" A "" 0 "the swapped record's OLD type (A) is still live (#3741)"
expect_records "${POST_RENAME_RECORDS}" "swap.${ZONE_NAME}" CNAME "" 1 "the swapped record's NEW type (CNAME) is not live"
expect_records "${POST_RENAME_RECORDS}" "test-renamed.${ZONE_NAME}" A "" 1 "the renamed A record is gone after 2.7b"
echo "    OK: the SetIdentifier and Type renames replaced the old records"
expect_records "${POST_RENAME_RECORDS}" "grp-a.${ZONE_NAME}" A "" 0 "the group record's OLD type (A) is still live (#6530)"
expect_records "${POST_RENAME_RECORDS}" "grp-a.${ZONE_NAME}" CNAME "" 1 "the group record's NEW type (CNAME) is not live (#6530)"
echo "    OK: the RecordSetGroup swapped grp-a from A to CNAME in one batch"

# --- Phase 2.7c: roll back a CNAME -> A rename (issue #3741) ----------------
# Swaps TypeSwapRecord back from CNAME to A and fails the deploy AFTER the swap
# (an SQS queue with an out-of-range retention period). The automatic rollback
# reverses the swap as a replacement: it re-creates the CNAME while the A of
# the same name is live, and Route 53 refuses that with "... is not permitted
# as it conflicts with other records with the same DNS name ..." (measured).
# Unless that refusal classifies as a name collision, the delete-new-first arm
# never runs and the CNAME is not restored.
echo "==> Phase 2.7c: CNAME -> A rename, failed deploy, automatic rollback (#3741)"
set +e
CDKD_TEST_RENAME=name,swap,unswap,inject-fail node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes
ROLLBACK_DEPLOY_RC=$?
set -e
if [ "${ROLLBACK_DEPLOY_RC}" -eq 0 ]; then
  echo "FAIL [phase 2.7c]: the inject-fail deploy SUCCEEDED, so nothing was rolled back" >&2
  exit 1
fi
ROLLED_BACK_RECORDS=$(list_zone_records)
expect_records "${ROLLED_BACK_RECORDS}" "swap.${ZONE_NAME}" CNAME "" 1 "the rollback did not restore the CNAME (#3741)"
expect_records "${ROLLED_BACK_RECORDS}" "swap.${ZONE_NAME}" A "" 0 "the rollback left the swapped-in A record live (#3741)"
expect_records "${ROLLED_BACK_RECORDS}" "test-renamed.${ZONE_NAME}" A "" 1 "an untouched record changed during the rollback"
expect_records "${ROLLED_BACK_RECORDS}" "grp-a.${ZONE_NAME}" CNAME "" 1 "the rollback did not restore the group's CNAME (#6530)"
expect_records "${ROLLED_BACK_RECORDS}" "grp-a.${ZONE_NAME}" A "" 0 "the rollback left the group's swapped-in A record live (#6530)"
echo "    OK: the rollback deleted the A and restored the CNAME"
echo "    OK: the rollback restored the RecordSetGroup's CNAME in one batch (#6530)"

# State must track the NEW records, or destroy aims at names that are gone.
RENAME_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
if [ -z "${RENAME_STATE}" ]; then
  echo "FAIL: could not read state after the rename redeploy" >&2
  exit 1
fi
A_RECORD_ID=$(printf '%s' "${RENAME_STATE}" | jq -r '[.resources[] | select(.resourceType == "AWS::Route53::RecordSet") | .physicalId | select(test("\\|test(-renamed)?\\."))] | join(" ")')
# Exact ids, not globs: a join of the old AND the new id must fail too. The
# ARecord L2 renders a trailing dot, the L1 swap record does not.
EXPECTED_A_RECORD_ID="${ZONE_ID}|test-renamed.cdkd-test-${ACCOUNT_ID}.internal.|A"
if [ "${A_RECORD_ID}" != "${EXPECTED_A_RECORD_ID}" ]; then
  echo "FAIL: state's A record physical id is '${A_RECORD_ID}', expected '${EXPECTED_A_RECORD_ID}'" >&2
  exit 1
fi
SWAP_RECORD_ID=$(printf '%s' "${RENAME_STATE}" | jq -r '[.resources[] | select(.resourceType == "AWS::Route53::RecordSet") | .physicalId | select(test("\\|swap\\."))] | join(" ")')
EXPECTED_SWAP_RECORD_ID="${ZONE_ID}|swap.cdkd-test-${ACCOUNT_ID}.internal|CNAME"
if [ "${SWAP_RECORD_ID}" != "${EXPECTED_SWAP_RECORD_ID}" ]; then
  echo "FAIL: state's swap record physical id is '${SWAP_RECORD_ID}', expected '${EXPECTED_SWAP_RECORD_ID}'" >&2
  exit 1
fi
echo "    OK: state tracks the renamed records (${A_RECORD_ID}, ${SWAP_RECORD_ID})"

# --- Phases 2.7d-2.7e: --full-wait waits for INSYNC (go-to-k/cdkd#7132) -----
# A ChangeResourceRecordSets answers PENDING; under --full-wait the deploy
# polls GetChange until INSYNC (~25-37 s, measured), as CloudFormation does,
# and the default deploy returns at once with no GetChange (maintainer
# decision). cdkd logs nothing on a wait that reaches INSYNC, so the signal is
# the SDK call log (CDKD_SDK_CALL_LOG: one JSON line of per-command counts per
# cdkd process), with ChangeResourceRecordSets as the positive control that
# the log sees the change each deploy sent.
INSYNC_DIR="$(mktemp -d -t cdkd-route53-7132.XXXXXX)"
sdk_calls() { # usage: sdk_calls <call log> <Client.Command>
  jq -s --arg k "$2" '[.[].counts[$k] // 0] | add // 0' "$1"
}
insync_deploy() { # usage: insync_deploy <phase> <rename modes> <extra deploy flag or ""> <expected value>
  local calls="${INSYNC_DIR}/$1-calls.jsonl" log="${INSYNC_DIR}/$1.log" rc changes gets records value
  set +e
  # shellcheck disable=SC2086 # $3 is one optional flag
  CDKD_SDK_CALL_LOG="${calls}" CDKD_TEST_RENAME="$2" node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" \
    --yes $3 >"${log}" 2>&1
  rc=$?
  set -e
  cat "${log}"
  if [ "${rc}" -ne 0 ]; then
    echo "FAIL [$1]: the deploy failed (rc=${rc}, log above)" >&2
    exit 1
  fi
  if [ ! -s "${calls}" ]; then
    echo "FAIL [$1]: the SDK call log ${calls} was not written; CDKD_SDK_CALL_LOG did not take effect" >&2
    exit 1
  fi
  changes=$(sdk_calls "${calls}" Route53Client.ChangeResourceRecordSetsCommand)
  gets=$(sdk_calls "${calls}" Route53Client.GetChangeCommand)
  if [ "${changes}" -lt 1 ]; then
    echo "FAIL [$1]: the call log records no ChangeResourceRecordSets, so the GetChange count proves nothing (the PipeRecord value change was not sent)" >&2
    cat "${calls}" >&2
    exit 1
  fi
  # Read right after the deploy returned.
  records=$(aws route53 list-resource-record-sets --hosted-zone-id "${ZONE_ID}" --region "${REGION}" --output json) || return 1
  value=$(printf '%s' "${records}" | jq -r --arg n "${PIPE_AWS_NAME}" '[.ResourceRecordSets[] | select(.Name == $n and .Type == "A") | .ResourceRecords[].Value] | join(",")')
  if [ "${value}" != "$4" ]; then
    echo "FAIL [$1]: PipeRecord reads '${value}' right after the deploy, expected '$4'" >&2
    exit 1
  fi
  INSYNC_GETS="${gets}"
  INSYNC_LOG="${log}"
}
echo "==> Phase 2.7d: PipeRecord value change under --full-wait waits for INSYNC (go-to-k/cdkd#7132)"
insync_deploy 2.7d name,swap,insync --full-wait 198.51.100.10
if [ "${INSYNC_GETS}" -lt 1 ]; then
  echo "FAIL [2.7d]: the --full-wait deploy sent no GetChange; it returned before the change reached INSYNC" >&2
  exit 1
fi
# The wait warns (and the deploy still succeeds) when it gives up: poll cap,
# resource timeout or a failed read. None may have happened.
if grep -E 'The Route 53 change for .*(INSYNC|could not be read)' "${INSYNC_LOG}" >&2; then
  echo "FAIL [2.7d]: the --full-wait deploy gave up waiting for INSYNC (line above)" >&2
  exit 1
fi
echo "    OK [2.7d]: --full-wait polled GetChange ${INSYNC_GETS} time(s) and returned with the change live"
echo "==> Phase 2.7e: the same change under the default wait sends no GetChange (go-to-k/cdkd#7132)"
insync_deploy 2.7e name,swap,insync,insync2 "" 198.51.100.11
if [ "${INSYNC_GETS}" != "0" ]; then
  echo "FAIL [2.7e]: the default deploy sent ${INSYNC_GETS} GetChange call(s); INSYNC is waited for under --full-wait only" >&2
  exit 1
fi
echo "    OK [2.7e]: the default deploy returned with the change live and no GetChange"
rm -rf "${INSYNC_DIR}"

# --- Phase 2.7f: a nested member the group schema lacks is refused (#7944) ---
# `azgroup` prepends an AZ-affinity record to the RecordSetGroup and changes
# grp-b's value. `AZAffinity` is a member of AWS::Route53::RecordSet only, so
# CloudFormation refuses the group at create ("Encountered unsupported
# property AZAffinity", measured 2026-12-10). The undeclared-member
# pre-flight must refuse the deploy before writing anything: pre-fix, cdkd
# created the record with AZAffinity live and applied grp-b's change.
echo "==> Phase 2.7f: RecordSetGroup entry with AZAffinity is refused before any write (go-to-k/cdkd#7944)"
AZGROUP_LOG=$(mktemp)
set +e
CDKD_TEST_RENAME=name,swap,insync,insync2,azgroup node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes >"${AZGROUP_LOG}" 2>&1
AZGROUP_RC=$?
set -e
AZGROUP_PLAIN=$(sed -E 's/\x1b\[[0-9;]*m//g' "${AZGROUP_LOG}")
rm -f "${AZGROUP_LOG}"
printf '%s\n' "${AZGROUP_PLAIN}"
if [ "${AZGROUP_RC}" -eq 0 ]; then
  echo "FAIL [2.7f]: the deploy carrying RecordSets[0].AZAffinity on a RecordSetGroup SUCCEEDED; CloudFormation refuses it (#7944)" >&2
  exit 1
fi
# Sentinel: the refusal's own header. A deploy failing for another reason,
# or a reworded refusal, prints neither line.
if ! grep -qF "The following resources declare a property their type does not have" <<<"${AZGROUP_PLAIN}"; then
  echo "FAIL [2.7f]: the deploy failed (rc=${AZGROUP_RC}) without the undeclared-property refusal (#7944)" >&2
  exit 1
fi
if ! grep -qE "RecordGroup[^ ]* \(AWS::Route53::RecordSetGroup\): propert(y|ies) .*RecordSets\[0\]\.AZAffinity" <<<"${AZGROUP_PLAIN}"; then
  echo "FAIL [2.7f]: the refusal does not name RecordGroup's RecordSets[0].AZAffinity (#7944)" >&2
  exit 1
fi
# Nothing was written: the AZ-affinity record is not live, grp-b keeps "v2",
# and state records no AZAffinity.
AZGROUP_RECORDS=$(list_zone_records)
expect_records "${AZGROUP_RECORDS}" "aza-grp.${ZONE_NAME}" A "aza-grp-1" 0 "[2.7f] the refused group's AZ-affinity record was created live (#7944)"
GRP_B_AFTER_REFUSAL=$(printf '%s' "${AZGROUP_RECORDS}" | jq -r --arg n "grp-b.${ZONE_NAME}" \
  '[.ResourceRecordSets[] | select(.Name == $n and .Type == "TXT") | .ResourceRecords[].Value] | join(",")')
if [ "${GRP_B_AFTER_REFUSAL}" != '"v2"' ]; then
  echo "FAIL [2.7f]: grp-b is '${GRP_B_AFTER_REFUSAL}' after the refused deploy, expected '\"v2\"' (the group was written, #7944)" >&2
  exit 1
fi
AZGROUP_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
if [ -z "${AZGROUP_STATE}" ]; then
  echo "FAIL [2.7f]: could not read state after the refused deploy" >&2
  exit 1
fi
AZGROUP_STATE_ROW=$(printf '%s' "${AZGROUP_STATE}" | jq -c '[(.resources.RecordGroup.properties.RecordSets // null | length), ([.resources.RecordGroup.properties.RecordSets[]? | select(has("AZAffinity"))] | length)]')
if [ "${AZGROUP_STATE_ROW}" != "[3,0]" ]; then
  echo "FAIL [2.7f]: state's RecordGroup [record count, records with AZAffinity] is ${AZGROUP_STATE_ROW}, expected [3,0] (the refused group was recorded, #7944)" >&2
  exit 1
fi
echo "    OK [2.7f]: the deploy was refused naming RecordSets[0].AZAffinity, and nothing was written"

# --- Phase 2.8: a Cloud Control record whose update moves its identifier (#8695) ---
# Cloud Control addresses a RecordSet by `<Name>|<HostedZoneId>|<Type>|<SetIdentifier>`.
# CcWeightedRecord is created weighted, moved onto Cloud Control, then turned
# into a simple record (SetIdentifier and Weight dropped). Pre-fix the state
# kept `...|A|ccw-1`: the read-back failed (`[cc-cleared-sibling]` /
# "could not read it back"), drift reported it DELETED, and destroy left it in
# the zone. The record must name `...|A|` and drift must report it clean.
CC_REC_RENAME=name,swap,insync,insync2
cc_record_deploy() { # usage: cc_record_deploy <phase> <mode> <log> [deploy flags...]
  local phase="$1" mode="$2" log="$3" rc
  shift 3
  set +e
  CDKD_TEST_RENAME="${CC_REC_RENAME}" CDKD_TEST_CC_RECORD="${mode}" node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" \
    --yes "$@" >"${log}" 2>&1
  rc=$?
  set -e
  cat "${log}"
  if [ "${rc}" -ne 0 ]; then
    echo "FAIL [${phase}]: the deploy failed (rc=${rc}, log above)" >&2
    exit 1
  fi
}
cc_record_state() { # prints "<provisionedBy> <physicalId>" of CcWeightedRecord
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null \
    | jq -r '.resources.CcWeightedRecord | "\(.provisionedBy) \(.physicalId)"'
}
CC_REC_NAME="ccw.${ZONE_NAME}"
CC_REC_LOG=$(mktemp)
echo "==> Phase 2.8a: create CcWeightedRecord (weighted), then move it onto Cloud Control"
cc_record_deploy 2.8a weighted "${CC_REC_LOG}"
cc_record_deploy 2.8a weighted "${CC_REC_LOG}" --recreate-via-cc-api CcWeightedRecord --force-stateful-recreation
CC_REC_STATE=$(cc_record_state)
if [ "${CC_REC_STATE}" != "cc-api ${CC_REC_NAME}|${ZONE_ID}|A|ccw-1" ]; then
  echo "FAIL [2.8a]: CcWeightedRecord state is '${CC_REC_STATE}', expected 'cc-api ${CC_REC_NAME}|${ZONE_ID}|A|ccw-1'" >&2
  exit 1
fi
echo "    OK [2.8a]: CcWeightedRecord is on Cloud Control as ${CC_REC_NAME}|${ZONE_ID}|A|ccw-1"

echo "==> Phase 2.8b: drop SetIdentifier and Weight on the Cloud Control route (#8695)"
cc_record_deploy 2.8b simple "${CC_REC_LOG}" --pin-cc-api CcWeightedRecord
# Sentinels: the two warnings a read-back at the old identifier printed pre-fix.
if grep -E 'cc-cleared-sibling\] CcWeightedRecord |CcWeightedRecord .*could not read it back' "${CC_REC_LOG}" >&2; then
  echo "FAIL [2.8b]: the update could not read CcWeightedRecord back (line above): it read the identifier it moved off (#8695)" >&2
  exit 1
fi
CC_REC_STATE=$(cc_record_state)
if [ "${CC_REC_STATE}" != "cc-api ${CC_REC_NAME}|${ZONE_ID}|A|" ]; then
  echo "FAIL [2.8b]: CcWeightedRecord state is '${CC_REC_STATE}', expected 'cc-api ${CC_REC_NAME}|${ZONE_ID}|A|' (#8695)" >&2
  exit 1
fi
CC_REC_RECORDS=$(list_zone_records)
expect_records "${CC_REC_RECORDS}" "${CC_REC_NAME}" A "ccw-1" 0 "the weighted CcWeightedRecord is still live after 2.8b"
expect_records "${CC_REC_RECORDS}" "${CC_REC_NAME}" A "" 1 "the simple CcWeightedRecord is not live after 2.8b"
CC_REC_DRIFT_JSON=$(mktemp)
set +e
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --json >"${CC_REC_DRIFT_JSON}" 2>/dev/null
CC_REC_DRIFT_RC=$?
set -e
CC_REC_DRIFT_BUCKET=$(jq -r '[.. | objects | to_entries[]
  | select((.value | type) == "array") | .key as $bucket
  | .value[]? | objects | select(.logicalId == "CcWeightedRecord") | $bucket] | join(",")' \
  "${CC_REC_DRIFT_JSON}" 2>/dev/null || true)
if [ "${CC_REC_DRIFT_BUCKET}" != "clean" ]; then
  echo "FAIL [2.8b]: cdkd drift did not report CcWeightedRecord clean (bucket '${CC_REC_DRIFT_BUCKET}', rc=${CC_REC_DRIFT_RC}); pre-fix it was 'deleted' (#8695):" >&2
  cat "${CC_REC_DRIFT_JSON}" >&2
  exit 1
fi
rm -f "${CC_REC_DRIFT_JSON}" "${CC_REC_LOG}"
echo "    OK [2.8b]: CcWeightedRecord records ${CC_REC_NAME}|${ZONE_ID}|A|, is live as a simple record and drifts clean"
# Phase 3's destroy deletes it with the rest: the zone's delete fails on any
# record left behind, which it asserts.

# --- Phase 3: destroy -------------------------------------------------
# Issue #6549: protect the renamed A record first. Route 53 refuses its DELETE
# with an `InvalidChangeBatch` that is NOT a not-found, which cdkd read as
# "already deleted": destroy dropped the record from state and left it live.
# The first destroy must fail on it, keep its state record and leave it live,
# while still deleting everything that does not need it gone first (PipeRecord
# included, checked below). The second destroy, protection lifted, completes.
PROTECTED_RECORD_NAME="test-renamed.cdkd-test-${ACCOUNT_ID}.internal."
echo "==> Phase 3a: protect ${PROTECTED_RECORD_NAME} (A), then destroy must fail on it (#6549)"
record_protection create "${ZONE_ID}" "${PROTECTED_RECORD_NAME}" A
echo "==> Phase 3a: destroy"
# Issue #3890: PipeRecord's DELETE carries the name with a literal `|`, which
# Route 53 must match against the record it stores as `\174`. A DELETE that
# did not match would land in the provider's InvalidChangeBatch /
# NoSuchHostedZone "skipping deletion" arms, which log at DEBUG and name the
# PHYSICAL id (`<zone>|sep|pipe...|A`), not the logical id. So the destroy runs
# with --verbose, and two checks catch that mode:
#   1. a DEBUG skip line naming PipeRecord's physical id (`sep|pipe`);
#   2. PipeRecord still listed in the zone after this destroy, which deletes
#      every record but the protected one.
# The logicalId grep below additionally catches a WARN-level skip.
DESTROY_LOG=$(mktemp)
set +e
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force --verbose >"${DESTROY_LOG}" 2>&1
DESTROY_RC=$?
set -e
# The non-verbose part of the run, for the record (DEBUG lines dropped). The
# logger always colours its level tag, so strip ANSI codes before filtering.
sed $'s/\x1b\\[[0-9;]*m//g' "${DESTROY_LOG}" | grep -v ' DEBUG ' || true
if [ "${DESTROY_RC}" -eq 0 ]; then
  echo "FAIL: destroy exited 0 over the protected record ${PROTECTED_RECORD_NAME} (issue #6549)" >&2
  rm -f "${DESTROY_LOG}"
  exit 1
fi
# cdkd's note on Route 53's protection refusal (`route53/core.ts`). The
# sentinel is the failure line's own prefix: a destroy that failed on this
# record for another reason, or whose note was reworded, prints it alone.
if ! grep -F 'Failed to delete record set' "${DESTROY_LOG}" | grep -qF 'has a Route 53 resource record set protection'; then
  if grep -qF 'Failed to delete record set' "${DESTROY_LOG}"; then
    echo "FAIL: destroy failed on a record set, but without the protection note (issue #6549):" >&2
    grep -F 'Failed to delete record set' "${DESTROY_LOG}" >&2
  else
    echo "FAIL: destroy exited ${DESTROY_RC} without failing the protected record's delete (issue #6549)" >&2
  fi
  rm -f "${DESTROY_LOG}"
  exit 1
fi
LIVE_AFTER_JSON=$(aws route53 list-resource-record-sets --hosted-zone-id "${ZONE_ID}" \
  --region "${REGION}" --output json)
PROTECTED_LEFT=$(printf '%s' "${LIVE_AFTER_JSON}" | jq --arg n "${PROTECTED_RECORD_NAME}" \
  '[.ResourceRecordSets[] | select(.Name == $n and .Type == "A")] | length')
if [ "${PROTECTED_LEFT}" != "1" ]; then
  echo "FAIL: the protected record ${PROTECTED_RECORD_NAME} is not live after the failed destroy (found ${PROTECTED_LEFT})" >&2
  rm -f "${DESTROY_LOG}"
  exit 1
fi
PIPE_LEFT=$(printf '%s' "${LIVE_AFTER_JSON}" | jq --arg n "${PIPE_AWS_NAME}" \
  '[.ResourceRecordSets[] | select(.Name == $n)] | length')
if [ "${PIPE_LEFT}" != "0" ]; then
  echo "FAIL: PipeRecord ${PIPE_AWS_NAME} is still live -- its DELETE did not match the stored record (issue #3890)" >&2
  rm -f "${DESTROY_LOG}"
  exit 1
fi
PROTECTED_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)
# By logical id (the ARecord L2's `TestARecord<hash>`), then its physical id.
PROTECTED_IN_STATE=$(printf '%s' "${PROTECTED_STATE}" | jq -r \
  '[.resources | to_entries[] | select(.key | startswith("TestARecord")) | .value.physicalId] | join(" ")')
if [ "${PROTECTED_IN_STATE}" != "${EXPECTED_A_RECORD_ID}" ]; then
  echo "FAIL: state's TestARecord is '${PROTECTED_IN_STATE}' after the failed destroy, expected '${EXPECTED_A_RECORD_ID}' (issue #6549)" >&2
  rm -f "${DESTROY_LOG}"
  exit 1
fi
echo "    OK: destroy failed on the protected record, which stays live and in state (#6549)"
if grep -F 'sep|pipe' "${DESTROY_LOG}" | grep -qiE 'does not exist, skipping deletion'; then
  echo "FAIL: destroy skipped PipeRecord's DELETE as already gone (issue #3890):" >&2
  grep -F 'sep|pipe' "${DESTROY_LOG}" >&2
  rm -f "${DESTROY_LOG}"
  exit 1
fi
if grep -F 'PipeRecord' "${DESTROY_LOG}" | grep -qiE 'skip|warn|already deleted|not found'; then
  echo "FAIL: destroy reported PipeRecord as skipped or already gone instead of deleting it (issue #3890):" >&2
  grep -F 'PipeRecord' "${DESTROY_LOG}" >&2
  rm -f "${DESTROY_LOG}"
  exit 1
fi
rm -f "${DESTROY_LOG}"
echo "    OK: destroy deleted PipeRecord with no skip or already-gone report"

echo "==> Phase 3b: lift the protection, destroy again"
record_protection delete "${ZONE_ID}" "${PROTECTED_RECORD_NAME}" A
PROTECTED_RECORD_NAME=""
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force

# The hosted zone delete only succeeds once every non-default (non-NS/SOA)
# record is gone — cdkd's destroy DAG handles that order. Route53 record /
# zone deletes are effectively synchronous, so a single get-hosted-zone is
# enough to confirm the zone is gone.
assert_gone "hosted zone ${ZONE_ID} still exists after destroy" aws route53 get-hosted-zone --id "${ZONE_ID}" --region "${REGION}"
echo "    OK: hosted zone is gone"

assert_gone "state file s3://${STATE_BUCKET}/${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state file is gone"

# The query-logging log group is a template resource with RemovalPolicy.DESTROY,
# so destroy must take it too — a surviving log group is an orphan the run
# would otherwise leave behind (and it re-collides on the next run's create).
# Scope the probe to THIS run's exact log-group name. The bare
# `/aws/route53/cdkd-test-` prefix is account-wide, so a concurrent run in the
# same account would false-fail this check.
LEFTOVER_LG=$(aws logs describe-log-groups --region "${REGION}" \
  --log-group-name-prefix "/aws/route53/cdkd-test-${ACCOUNT_ID}.internal" \
  --query 'length(logGroups)' --output text 2>/dev/null)
if [ "${LEFTOVER_LG}" != "0" ]; then
  echo "FAIL: ${LEFTOVER_LG} query-logging log group(s) left behind after destroy" >&2
  aws logs describe-log-groups --region "${REGION}" --log-group-name-prefix "/aws/route53/cdkd-test-${ACCOUNT_ID}.internal" | jq '.logGroups[].logGroupName'
  exit 1
fi
echo "    OK: query-logging log group is gone"

# Issue #2762: the delegation set is verify.sh's, not the stack's, so destroy
# leaves it; delete it here so a leak is a FAIL rather than cleanup()'s WARN.
aws route53 delete-reusable-delegation-set --id "${CDKD_TEST_DELEGATION_SET_ID}" >/dev/null
assert_gone "reusable delegation set ${CDKD_TEST_DELEGATION_SET_ID} still exists" aws route53 get-reusable-delegation-set --id "${CDKD_TEST_DELEGATION_SET_ID}"
echo "    OK: reusable delegation set is gone"

echo ""
echo "==> route53 test passed (HostedZoneFeatures + GeoProximityLocation + CidrRoutingConfig + AZAffinity backfills closed + #1160 HostedZoneTags / QueryLoggingConfig removal resets + #3741 record renames + #3890 '|' in a record name + #2762 DelegationSetId + #6549 protected record fails destroy + clean destroy)"
