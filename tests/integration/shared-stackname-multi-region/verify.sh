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

REGION_A="${AWS_REGION:-us-east-1}"
REGION_B="${SECOND_REGION:-us-west-2}"
if [ "${REGION_A}" = "${REGION_B}" ]; then
  if [ "${REGION_A}" = "us-east-1" ]; then REGION_B="us-west-2"; else REGION_B="us-east-1"; fi
fi
export AWS_REGION="${REGION_A}"
export CDKD_IT_5176_REGION_A="${REGION_A}"
export CDKD_IT_5176_REGION_B="${REGION_B}"
unset CDKD_IT_9249_PREFIX

PRODUCER="CdkdSharedName5176"
CONSUMER="CdkdSharedConsumer5176"
CONSUMER_PARAM="/cdkd-5176/consumer"
EXPORT_NAME_PREFIX="${PRODUCER}:ExportsOutputRef"
INDEX_KEY="cdkd/_index/${REGION_A}/exports.json"
NAMED_EXPORT="CdkdIt9249Shared"
NAMED_CONSUMER_PARAM="/cdkd-9249/consumer"

LOCAL_DIST="${PWD}/../../../dist/cli.js"
OUT_LOG="${TMPDIR:-/tmp}/cdkd-5176-verify.$$.log"
CLEANED_UP=0

producer_param() { echo "/cdkd-5176/producer-$1"; }
stage_of() { if [ "$1" = "${REGION_A}" ]; then echo RegionA; else echo RegionB; fi; }
named_param() { echo "/cdkd-9249/named-$1"; }
named_stack() { echo "CdkdNamedProducer9249$(stage_of "$1")"; }
other_region() { if [ "$1" = "${REGION_A}" ]; then echo "${REGION_B}"; else echo "${REGION_A}"; fi; }

# Delete by exact literal names only, never from a listing, so the sweep cannot widen.
reap_region() { # usage: reap_region <region>
  (
    set +eu
    local r="$1"
    aws ssm delete-parameters --region "${r}" \
      --names "${CONSUMER_PARAM}" "$(producer_param "${REGION_A}")" "$(producer_param "${REGION_B}")" \
      "${NAMED_CONSUMER_PARAM}" "$(named_param "${REGION_A}")" "$(named_param "${REGION_B}")" \
      >/dev/null 2>&1
    true
  )
}

cleanup() {
  if [ "${CLEANED_UP:-0}" = "1" ]; then
    return 0
  fi
  CLEANED_UP=1
  echo "==> Cleanup: dropping leftover state + AWS resources in ${REGION_A} and ${REGION_B}"
  set +eu
  rm -f "${OUT_LOG}"
  reap_region "${REGION_A}"
  reap_region "${REGION_B}"
  for r in "${REGION_A}" "${REGION_B}"; do
    for s in "${CONSUMER}" "${PRODUCER}" "$(named_stack "${r}")"; do
      if [ -f "${LOCAL_DIST}" ]; then
        node "${LOCAL_DIST}" state destroy "${s}" --state-bucket "${STATE_BUCKET:-}" \
          --region "${r}" --yes >/dev/null 2>&1
      fi
      if [ -n "${STATE_BUCKET:-}" ]; then
        aws s3 rm "s3://${STATE_BUCKET}/cdkd/${s}/${r}/state.json" >/dev/null 2>&1
        aws s3 rm "s3://${STATE_BUCKET}/cdkd/${s}/${r}/lock.json" >/dev/null 2>&1
        aws s3 rm --recursive "s3://${STATE_BUCKET}/cdkd/${s}/${r}/deployments/" >/dev/null 2>&1
      fi
    done
  done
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

echo "[verify] region-a=${REGION_A} region-b=${REGION_B}"

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  npm install
fi

echo "==> Pre-run cleanup"
cleanup
CLEANED_UP=0

param_value() { # usage: param_value <region> <name>
  aws ssm get-parameter --region "$1" --name "$2" --query Parameter.Value --output text
}

# #9249: the consumer reads its own region's export of NAMED_EXPORT, whose producers' stack names differ.
assert_named() { # usage: assert_named <region> <named prefix>
  local r="$1" nprefix="$2" got
  got="$(param_value "${r}" "$(named_param "${r}")")" || {
    echo "FAIL: could not read $(named_param "${r}") in ${r}" >&2
    exit 1
  }
  if [ "${got}" != "named" ]; then
    echo "FAIL: $(named_param "${r}") in ${r} is '${got}', expected 'named'" >&2
    exit 1
  fi
  got="$(param_value "${r}" "${NAMED_CONSUMER_PARAM}")" || {
    echo "FAIL: could not read ${NAMED_CONSUMER_PARAM} in ${r}" >&2
    exit 1
  }
  if [ "${got}" != "${nprefix}:$(named_param "${r}")" ]; then
    echo "FAIL: ${NAMED_CONSUMER_PARAM} in ${r} is '${got}', expected '${nprefix}:$(named_param "${r}")' — the consumer imported another region's ${NAMED_EXPORT} (#9249)" >&2
    exit 1
  fi
}

assert_region() { # usage: assert_region <region> <v1|v2> [<named prefix>]
  local r="$1" prefix="$2" nprefix="${3:-v1}" other got
  other="$(other_region "${r}")"
  got="$(param_value "${r}" "$(producer_param "${r}")")" || {
    echo "FAIL: could not read $(producer_param "${r}") in ${r}" >&2
    exit 1
  }
  if [ "${got}" != "producer" ]; then
    echo "FAIL: $(producer_param "${r}") in ${r} is '${got}', expected 'producer'" >&2
    exit 1
  fi
  assert_gone "producer parameter $(producer_param "${r}") ALSO exists in ${other} (deployed in the wrong region)" \
    aws ssm get-parameter --region "${other}" --name "$(producer_param "${r}")"
  got="$(param_value "${r}" "${CONSUMER_PARAM}")" || {
    echo "FAIL: could not read ${CONSUMER_PARAM} in ${r}" >&2
    exit 1
  }
  if [ "${got}" != "${prefix}:$(producer_param "${r}")" ]; then
    echo "FAIL: ${CONSUMER_PARAM} in ${r} is '${got}', expected '${prefix}:$(producer_param "${r}")' — the consumer imported another region's export" >&2
    exit 1
  fi
  assert_named "${r}" "${nprefix}"
  for s in "${PRODUCER}" "${CONSUMER}" "$(named_stack "${r}")"; do
    aws s3api head-object --bucket "${STATE_BUCKET}" --key "cdkd/${s}/${r}/state.json" >/dev/null
  done
  echo "    $(stage_of "${r}"): producer and consumer in ${r}, consumer reads '${got}'"
}

echo "==> Phase 1: deploy '**' (both regions' stacks under the shared names)"
env -u CDKD_TEST_UPDATE CDKD_NO_LIVE=1 node "${LOCAL_DIST}" deploy '**' \
  --state-bucket "${STATE_BUCKET}" --yes 2>&1 | tee "${OUT_LOG}"
assert_region "${REGION_A}" v1
assert_region "${REGION_B}" v1

echo "==> Phase 2: list '**' shows all six stacks"
LIST_OUT="$(env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" list '**')"
printf '%s\n' "${LIST_OUT}"
for line in "RegionA/Producer (${PRODUCER})" "RegionA/Consumer (${CONSUMER})" \
  "RegionB/Producer (${PRODUCER})" "RegionB/Consumer (${CONSUMER})" \
  "RegionA/NamedProducer ($(named_stack "${REGION_A}"))" "RegionB/NamedProducer ($(named_stack "${REGION_B}"))"; do
  if ! grep -qxF "${line}" <<<"${LIST_OUT}"; then
    echo "FAIL: 'cdkd list **' does not print '${line}'" >&2
    exit 1
  fi
done
if [ "$(printf '%s\n' "${LIST_OUT}" | grep -c .)" != "6" ]; then
  echo "FAIL: 'cdkd list **' printed $(printf '%s\n' "${LIST_OUT}" | grep -c .) line(s), expected 6" >&2
  exit 1
fi

echo "==> Phase 3: deploy '**' again is a no-op for all six stacks"
REDEPLOY_OUT="$(env -u CDKD_TEST_UPDATE CDKD_NO_LIVE=1 node "${LOCAL_DIST}" deploy '**' \
  --state-bucket "${STATE_BUCKET}" --yes 2>&1)"
printf '%s\n' "${REDEPLOY_OUT}"
NOOPS="$(grep -c 'No changes detected. Stack is up to date.' <<<"${REDEPLOY_OUT}" || true)"
STARTED="$(grep -c 'Deploying stack:' <<<"${REDEPLOY_OUT}" || true)"
if [ "${STARTED}" != "6" ]; then
  echo "FAIL: the redeploy started ${STARTED} stack(s), expected 6" >&2
  exit 1
fi
if [ "${NOOPS}" != "6" ]; then
  echo "FAIL: the redeploy reported 'No changes detected' for ${NOOPS} of 6 stacks" >&2
  exit 1
fi

echo "==> Phase 4: update the consumer whose region the exports index does NOT hold"
INDEX_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${INDEX_KEY}" -)"
HELD_REGION="$(printf '%s' "${INDEX_JSON}" | EXPORT_NAME_PREFIX="${EXPORT_NAME_PREFIX}" PRODUCER="${PRODUCER}" node -e '
  let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
    const exportsMap = JSON.parse(s).exports ?? {};
    const hits = Object.entries(exportsMap).filter(
      ([name, e]) => name.startsWith(process.env.EXPORT_NAME_PREFIX) && e.producerStack === process.env.PRODUCER
    );
    if (hits.length !== 1) { console.error(`expected 1 index entry, found ${hits.length}`); process.exit(1); }
    console.log(hits[0][1].producerRegion);
  });')"
case "${HELD_REGION}" in
  "${REGION_A}" | "${REGION_B}") ;;
  *)
    echo "FAIL: the exports index entry names region '${HELD_REGION}', neither ${REGION_A} nor ${REGION_B}" >&2
    exit 1
    ;;
esac
TARGET_REGION="$(other_region "${HELD_REGION}")"
echo "    index holds ${HELD_REGION}'s producer; updating $(stage_of "${TARGET_REGION}")/Consumer in ${TARGET_REGION}"
CDKD_TEST_UPDATE=true CDKD_NO_LIVE=1 node "${LOCAL_DIST}" deploy "$(stage_of "${TARGET_REGION}")/Consumer" \
  --exclusively --state-bucket "${STATE_BUCKET}" --yes 2>&1 | tee "${OUT_LOG}"
GOT="$(param_value "${TARGET_REGION}" "${CONSUMER_PARAM}")"
if [ "${GOT}" != "v2:$(producer_param "${TARGET_REGION}")" ]; then
  echo "FAIL: ${CONSUMER_PARAM} in ${TARGET_REGION} is '${GOT}', expected 'v2:$(producer_param "${TARGET_REGION}")' — the import bound the exports index's ${HELD_REGION} entry" >&2
  exit 1
fi
GOT="$(param_value "${HELD_REGION}" "${CONSUMER_PARAM}")"
if [ "${GOT}" != "v1:$(producer_param "${HELD_REGION}")" ]; then
  echo "FAIL: ${CONSUMER_PARAM} in ${HELD_REGION} changed to '${GOT}' although only ${TARGET_REGION}'s consumer was deployed" >&2
  exit 1
fi
echo "    ${TARGET_REGION} consumer reads its own region's producer"

echo "==> Phase 4b: update the consumer whose region the ${NAMED_EXPORT} index entry does NOT hold (#9249)"
INDEX_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${INDEX_KEY}" -)"
HELD_NAMED="$(printf '%s' "${INDEX_JSON}" | NAMED_EXPORT="${NAMED_EXPORT}" node -e '
  let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
    const e = (JSON.parse(s).exports ?? {})[process.env.NAMED_EXPORT];
    if (!e) { console.error("no index entry for " + process.env.NAMED_EXPORT); process.exit(1); }
    console.log(`${e.producerRegion} ${e.producerStack}`);
  });')"
HELD_NAMED_REGION="${HELD_NAMED%% *}"
case "${HELD_NAMED}" in
  "${REGION_A} $(named_stack "${REGION_A}")" | "${REGION_B} $(named_stack "${REGION_B}")") ;;
  *)
    echo "FAIL: the ${NAMED_EXPORT} index entry is '${HELD_NAMED}', neither region's named producer" >&2
    exit 1
    ;;
esac
NAMED_TARGET="$(other_region "${HELD_NAMED_REGION}")"
# Keep the consumer's Phase 4 value, so only the #9249 parameter changes.
if [ "${NAMED_TARGET}" = "${TARGET_REGION}" ]; then KEEP_UPDATE=true; else KEEP_UPDATE=false; fi
echo "    index holds ${HELD_NAMED}; updating $(stage_of "${NAMED_TARGET}")/Consumer in ${NAMED_TARGET}"
CDKD_TEST_UPDATE="${KEEP_UPDATE}" CDKD_IT_9249_PREFIX=v3 CDKD_NO_LIVE=1 node "${LOCAL_DIST}" deploy \
  "$(stage_of "${NAMED_TARGET}")/Consumer" --exclusively --state-bucket "${STATE_BUCKET}" --yes 2>&1 | tee "${OUT_LOG}"
assert_named "${NAMED_TARGET}" v3
assert_named "${HELD_NAMED_REGION}" v1
echo "    ${NAMED_TARGET} consumer reads its own region's ${NAMED_EXPORT}, not ${HELD_NAMED}"

echo "==> Phase 5: destroy 'RegionB/Consumer' only"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" destroy 'RegionB/Consumer' \
  --state-bucket "${STATE_BUCKET}" --force
assert_gone "consumer parameter still exists in ${REGION_B} after destroying RegionB/Consumer" \
  aws ssm get-parameter --region "${REGION_B}" --name "${CONSUMER_PARAM}"
assert_gone "#9249 consumer parameter still exists in ${REGION_B} after destroying RegionB/Consumer" \
  aws ssm get-parameter --region "${REGION_B}" --name "${NAMED_CONSUMER_PARAM}"
assert_gone "state file for ${CONSUMER} in ${REGION_B} still exists after destroying RegionB/Consumer" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "cdkd/${CONSUMER}/${REGION_B}/state.json"
param_value "${REGION_A}" "${CONSUMER_PARAM}" >/dev/null
aws s3api head-object --bucket "${STATE_BUCKET}" --key "cdkd/${CONSUMER}/${REGION_A}/state.json" >/dev/null
param_value "${REGION_B}" "$(producer_param "${REGION_B}")" >/dev/null
aws s3api head-object --bucket "${STATE_BUCKET}" --key "cdkd/${PRODUCER}/${REGION_B}/state.json" >/dev/null
echo "    RegionB/Consumer gone; RegionA/Consumer (same name, ${REGION_A}) and RegionB/Producer intact"

echo "==> Phase 6: destroy '**'"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" destroy '**' \
  --state-bucket "${STATE_BUCKET}" --force --purge-events

for r in "${REGION_A}" "${REGION_B}"; do
  for name in "${CONSUMER_PARAM}" "$(producer_param "${REGION_A}")" "$(producer_param "${REGION_B}")" \
    "${NAMED_CONSUMER_PARAM}" "$(named_param "${REGION_A}")" "$(named_param "${REGION_B}")"; do
    assert_gone "parameter ${name} still exists in ${r} after destroy" \
      aws ssm get-parameter --region "${r}" --name "${name}"
  done
  for s in "${PRODUCER}" "${CONSUMER}" "$(named_stack "${r}")"; do
    assert_gone "state file for ${s} in ${r} still exists after destroy" \
      aws s3api head-object --bucket "${STATE_BUCKET}" --key "cdkd/${s}/${r}/state.json"
  done
done

# The exports index file may be gone once empty, which also counts as no entries.
if ! gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" --key "${INDEX_KEY}"; then
  LEFT="$(aws s3 cp "s3://${STATE_BUCKET}/${INDEX_KEY}" - | PRODUCER="${PRODUCER}" node -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      const left = Object.values(JSON.parse(s).exports ?? {}).filter(
        (e) => e.producerStack === process.env.PRODUCER || e.producerStack.startsWith("CdkdNamedProducer9249")
      );
      console.log(left.map((e) => e.producerRegion).join(" "));
    });')"
  if [ -n "${LEFT}" ]; then
    echo "FAIL: the exports index still holds ${PRODUCER} entries for: ${LEFT}" >&2
    exit 1
  fi
fi

trap - EXIT INT TERM
rm -f "${OUT_LOG}"
echo "[verify] PASS — shared-stackname-multi-region: both regions' stacks under one stackName deployed, listed, re-deployed as a no-op, imported their own region's export (also from a differently named producer, #9249), and were destroyed region by region"
