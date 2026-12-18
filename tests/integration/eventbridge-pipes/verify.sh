#!/usr/bin/env bash
# verify.sh — cdkd EventBridge Pipes (SQS->SNS, SDK provider) integ.
# Asserts the pipe reaches AWS (RUNNING) with the SQS source, then destroys
# clean. Confirmed-clean /hunt-bugs pattern; regression guard.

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

STACK="CdkdEventbridgePipesExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
PIPE="${STACK}-pipe"
SRC="${STACK}-src"
TGT="${STACK}-tgt"
# Resolve the built CLI path without a `cd` into dist/ that fails cryptically
# (aborting under `set -e`) when dist/ is unbuilt -- the friendly guard below
# reports it instead. We are in the fixture dir, three levels below repo root.
LOCAL_DIST="${PWD}/../../../dist/cli.js"

# The late-grant phase's stack (go-to-k/cdkd#7652).
LSTACK="CdkdEventbridgePipesLateGrant"
LSTATE_KEY="cdkd/${LSTACK}/${REGION}/state.json"
LPIPE="${LSTACK}-pipe"
LROLE="${LSTACK}-pipe-role"
LGRANT="cdkd-7652-late-grant"

# The late-grant role carries an inline policy cdkd never wrote: remove it
# (and, after a failed run, the role itself) so nothing outlives the fixture.
cleanup_late_role() {
  local pol
  aws iam delete-role-policy --role-name "${LROLE}" --policy-name "${LGRANT}" >/dev/null 2>&1 || true
  if pol=$(aws iam list-role-policies --role-name "${LROLE}" --query 'PolicyNames' --output text 2>/dev/null); then
    for p in ${pol}; do
      [ "${p}" = "None" ] || aws iam delete-role-policy --role-name "${LROLE}" --policy-name "${p}" >/dev/null 2>&1 || true
    done
  fi
  aws iam delete-role --role-name "${LROLE}" >/dev/null 2>&1 || true
}

cleanup_stack() { # usage: cleanup_stack <stack> <state key> [extra pipe names...]
  local stack="$1" key="$2" q qurl tarn p
  shift 2
  [ -x "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" state destroy "${stack}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  for p in "${stack}-pipe" "$@"; do
    aws pipes delete-pipe --name "${p}" --region "${REGION}" >/dev/null 2>&1 || true
  done
  for q in "${stack}-src" "${stack}-src2"; do
    # Best-effort: a failed lookup means nothing to delete here.
    if qurl=$(aws sqs get-queue-url --queue-name "${q}" --region "${REGION}" --query QueueUrl --output text 2>/dev/null); then
      [ -n "${qurl}" ] && [ "${qurl}" != "None" ] && aws sqs delete-queue --queue-url "${qurl}" --region "${REGION}" >/dev/null 2>&1 || true
    fi
  done
  if tarn=$(aws sns list-topics --region "${REGION}" --query "Topics[?ends_with(TopicArn, ':${stack}-tgt')].TopicArn | [0]" --output text 2>/dev/null); then
    [ -n "${tarn}" ] && [ "${tarn}" != "None" ] && aws sns delete-topic --topic-arn "${tarn}" --region "${REGION}" >/dev/null 2>&1 || true
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${key}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${stack}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
}

LATE_PID=""
cleanup() {
  echo "==> Cleanup"
  set +eu
  # A late-grant deploy still running in the background would race the
  # cleanup (its lock, its pipe): stop it first, as Ctrl-C would.
  if [ -n "${LATE_PID}" ] && kill -0 "${LATE_PID}" 2>/dev/null; then
    kill -INT "${LATE_PID}" 2>/dev/null
    wait "${LATE_PID}" 2>/dev/null
  fi
  cleanup_stack "${LSTACK}" "${LSTATE_KEY}"
  cleanup_late_role
  cleanup_stack "${STACK}" "${STATE_KEY}"
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -z "${STATE_BUCKET:-}" ] && { echo "FAIL: STATE_BUCKET required" >&2; exit 1; }
[ ! -f "${LOCAL_DIST}" ] && { echo "FAIL: build dist first" >&2; exit 1; }
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"; cleanup

echo "==> Deploy (base: BatchSize 1)"
BASE_LOG="$(mktemp)"
env -u CDKD_TEST_UPDATE -u CDKD_TEST_SOURCE_SWITCH node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes \
  | tee "${BASE_LOG}"
# go-to-k/cdkd#7652: the pipe refers only to its role, so it ran beside the
# role's DefaultPolicy (DAG: 2 levels: role/queues/topic, then policy + pipe)
# and could be created before its grant. The implicit edge puts it after the
# policy: role/queues/topic, policy, pipe.
grep -q "(DAG: 3 levels" "${BASE_LOG}" \
  || { echo "FAIL: the base deploy's DAG is not 3 levels: the pipe is not ordered after its role's policy (go-to-k/cdkd#7652): $(grep -o '(DAG: [^)]*)' "${BASE_LOG}")" >&2; exit 1; }
echo "    OK: the pipe waits for its role's policy (DAG: 3 levels)"

# The SDK provider's create waits for the pipe to settle (#4423), so the pipe
# is RUNNING the moment cdkd returns: one read, no poll.
read -r CREATED_STATE BASE_MODIFIED <<<"$(aws pipes describe-pipe --name "${PIPE}" --region "${REGION}" \
  --query '[CurrentState, LastModifiedTime]' --output text)"
[ "${CREATED_STATE}" = "RUNNING" ] || { echo "FAIL: pipe is '${CREATED_STATE}' right after the base deploy, expected RUNNING (the create did not wait to settle)" >&2; exit 1; }
[ -n "${BASE_MODIFIED}" ] && [ "${BASE_MODIFIED}" != "None" ] || { echo "FAIL: describe-pipe returned no LastModifiedTime after the base deploy" >&2; exit 1; }

# Assert the SQS source arn was wired (the RUNNING check above already ran).
STATE=""; SRCARN=""
for _ in $(seq 1 24); do
  # The pipe can 404 briefly right after create (read-after-create lag);
  # gone_probe treats that as "not yet" and hard-FAILs on any other error.
  if gone_probe aws pipes describe-pipe --name "${PIPE}" --region "${REGION}"; then
    STATE=""; SRCARN=""
  elif ! PIPE_DESC=$(aws pipes describe-pipe --name "${PIPE}" --region "${REGION}" \
      --query '[CurrentState, Source]' --output text 2>&1); then
    # TOCTOU: the pipe can 404 again between gone_probe and this requery --
    # a canonical not-found is still "not yet" (retry); anything else fails.
    grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${PIPE_DESC}" \
      && { STATE=""; SRCARN=""; } \
      || { echo "FAIL: describe-pipe requery undetermined: ${PIPE_DESC}" >&2; exit 1; }
  else
    STATE=$(printf '%s' "${PIPE_DESC}" | awk '{print $1}')
    SRCARN=$(printf '%s' "${PIPE_DESC}" | awk '{print $2}')
  fi
  if [ "${STATE}" = "RUNNING" ]; then break; fi
  sleep 5
done
if [ "${STATE}" != "RUNNING" ] && [ "${STATE}" != "CREATING" ]; then
  echo "FAIL: pipe ${PIPE} CurrentState is '${STATE}', expected RUNNING/CREATING" >&2
  exit 1
fi
case "${SRCARN}" in
  *":${SRC}") : ;;
  *) echo "FAIL: pipe Source is '${SRCARN}', expected to end with ':${SRC}'" >&2; exit 1 ;;
esac
echo "    OK: pipe reached AWS (CurrentState=${STATE}, Source=${SRCARN})"

# --- An UpdatePipe the deadline cut short (go-to-k/cdkd#5487) ---------------
# UpdatePipe is accepted at once and the pipe reads UPDATING until it settles,
# so a 5s per-type deadline fails the update after the call. Before the fix the
# record kept BatchSize 1, so the redeploy of the base template below diffed
# empty and the pipe stayed at 2. Now the record names SourceParameters
# unsettled, and the redeploy compares it with the live pipe (read back since
# go-to-k/cdkd#8448) and puts BatchSize 1 back.
pipe_unsettled() { # the pipe record's unsettledProperties, comma-joined
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}" \
    | jq -r '[.resources[] | select(.resourceType == "AWS::Pipes::Pipe")
        | (.unsettledProperties // [])[]] | join(",")'
}
echo "==> Cut-short UPDATE (BatchSize 1 -> 2 under a 5s Pipes deadline; must fail mid-update)"
set +e
env -u CDKD_TEST_SOURCE_SWITCH CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --no-rollback \
  --resource-warn-after AWS::Pipes::Pipe=2s --resource-timeout AWS::Pipes::Pipe=5s
CUT_EXIT=$?
set -e
[ "${CUT_EXIT}" -ne 0 ] || { echo "FAIL: the cut-short UPDATE succeeded; the 5s deadline must end it while the pipe is UPDATING (premise of the arm)" >&2; exit 1; }
CUT_UNSETTLED="$(pipe_unsettled)"
case ",${CUT_UNSETTLED}," in
  *,SourceParameters,*) : ;;
  *) echo "FAIL: pipe record's unsettledProperties after the cut-short UPDATE is '${CUT_UNSETTLED}', expected it to name SourceParameters (go-to-k/cdkd#5487)" >&2; exit 1 ;;
esac
# Same-template RETRY at once, while the pipe may still be UPDATING
# (go-to-k/cdkd#5487): a moving value is never diffed, so the deploy refuses
# before any call and the name stays. If the pipe already settled, the retry
# converges instead (BatchSize 2, name cleared) and the arm below has nothing
# left to prove, so it stops there.
RETRY_LOG="$(mktemp)"
set +e
env -u CDKD_TEST_SOURCE_SWITCH CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes \
  >"${RETRY_LOG}" 2>&1
RETRY_EXIT=$?
set -e
RETRY_SETTLED_FIRST=false
if [ "${RETRY_EXIT}" -ne 0 ]; then
  grep -q "AWS is still changing it" "${RETRY_LOG}" || { echo "FAIL: the same-template retry failed for another reason than the in-transition refusal:" >&2; cat "${RETRY_LOG}" >&2; exit 1; }
  [ "$(pipe_unsettled)" = "${CUT_UNSETTLED}" ] || { echo "FAIL: the refused retry changed the pipe record's unsettledProperties (expected '${CUT_UNSETTLED}', got '$(pipe_unsettled)')" >&2; exit 1; }
  echo "    OK: the same-template retry during the transition was refused and kept the name"
else
  RETRY_SETTLED_FIRST=true
  [ -z "$(pipe_unsettled)" ] || { echo "FAIL: the same-template retry succeeded but left '$(pipe_unsettled)' unsettled" >&2; exit 1; }
  echo "    NOTE: the pipe settled before the retry; the retry converged it (BatchSize 2) and cleared the name"
fi
CUT_STATE=""
for _ in $(seq 1 60); do
  CUT_STATE="$(aws pipes describe-pipe --name "${PIPE}" --region "${REGION}" --query CurrentState --output text)"
  [ "${CUT_STATE}" = "RUNNING" ] && break
  sleep 5
done
[ "${CUT_STATE}" = "RUNNING" ] || { echo "FAIL: pipe is '${CUT_STATE}' after the cut-short UPDATE, expected it to settle RUNNING" >&2; exit 1; }
CUT_BS=$(aws pipes describe-pipe --name "${PIPE}" --region "${REGION}" \
  --query 'SourceParameters.SqsQueueParameters.BatchSize' --output text)
[ "${CUT_BS}" = "2" ] || { echo "FAIL: BatchSize once the cut-short UPDATE settled is '${CUT_BS}', expected 2" >&2; exit 1; }
echo "==> Redeploy the base template (BatchSize 1)"
env -u CDKD_TEST_UPDATE -u CDKD_TEST_SOURCE_SWITCH node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
CONV_BS=$(aws pipes describe-pipe --name "${PIPE}" --region "${REGION}" \
  --query 'SourceParameters.SqsQueueParameters.BatchSize' --output text)
[ "${CONV_BS}" = "1" ] || { echo "FAIL: BatchSize after redeploying the base template is '${CONV_BS}', expected 1 (go-to-k/cdkd#5487: the redeploy diffed empty and left 2)" >&2; exit 1; }
[ -z "$(pipe_unsettled)" ] || { echo "FAIL: pipe record still names unsettled properties after the converging deploy" >&2; exit 1; }
if [ "${RETRY_SETTLED_FIRST}" = "true" ]; then
  echo "    OK: base redeploy applied as an ordinary update (the retry had already settled the name)"
else
  echo "    OK: the unsettled SourceParameters converged on redeploy (go-to-k/cdkd#5487)"
fi

echo "==> UPDATE (BatchSize 1 -> 2) — must be IN-PLACE, not a replacement (issue #960)"
UPDATE_LOG="$(mktemp)"
env -u CDKD_TEST_SOURCE_SWITCH CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes \
  | tee "${UPDATE_LOG}"
if grep -q "Replacing Pipe" "${UPDATE_LOG}"; then
  echo "FAIL: BatchSize change was classified as a REPLACEMENT (issue #960 regression)" >&2
  exit 1
fi
BS=$(aws pipes describe-pipe --name "${PIPE}" --region "${REGION}" \
  --query 'SourceParameters.SqsQueueParameters.BatchSize' --output text)
[ "${BS}" = "2" ] || { echo "FAIL: BatchSize after update is '${BS}', expected 2" >&2; exit 1; }
# The update waits for the RUNNING pipe to settle AGAIN (#4423): a pre-update
# RUNNING read must not end the wait, so the pipe has a newer LastModifiedTime
# and is RUNNING when cdkd returns. Both ISO stamps come from the same API in
# the same format, so they compare as strings.
read -r UPDATED_STATE UPDATED_MODIFIED <<<"$(aws pipes describe-pipe --name "${PIPE}" --region "${REGION}" \
  --query '[CurrentState, LastModifiedTime]' --output text)"
[ "${UPDATED_STATE}" = "RUNNING" ] || { echo "FAIL: pipe is '${UPDATED_STATE}' right after the UPDATE, expected RUNNING (the update did not wait to settle)" >&2; exit 1; }
[[ "${UPDATED_MODIFIED}" > "${BASE_MODIFIED}" ]] || { echo "FAIL: LastModifiedTime did not advance across the UPDATE (${BASE_MODIFIED} -> ${UPDATED_MODIFIED})" >&2; exit 1; }
echo "    OK: in-place UPDATE reached AWS (BatchSize=${BS}, RUNNING, LastModifiedTime ${BASE_MODIFIED} -> ${UPDATED_MODIFIED})"

# --- Drift on the parameter blocks (go-to-k/cdkd#8448) ----------------------
# DescribePipe returns SourceParameters and TargetParameters (AWS defaults
# filled), so drift compares them: clean right after the deploy, an
# out-of-band BatchSize / InputTemplate change reported at its member path,
# and `--revert` putting both back. Before #8448 both were declared unknown
# and the change was never reported.
pipe_drift_paths() { # the drifted member paths of the pipe, sorted, comma-joined
  local report rc=0
  report=$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json) || rc=$?
  [ "${rc}" = 0 ] || [ "${rc}" = 1 ] || { echo "FAIL: cdkd drift --json exited ${rc}" >&2; exit 1; }
  jq -r '[.[].drifted[] | select(.type == "AWS::Pipes::Pipe") | .changes[].path] | sort | join(",")' <<<"${report}"
}
wait_pipe_settled() {
  local st=""
  for _ in $(seq 1 60); do
    st=$(aws pipes describe-pipe --name "${PIPE}" --region "${REGION}" --query CurrentState --output text) || return 1
    case "${st}" in RUNNING|STOPPED) return 0 ;; *_FAILED) echo "FAIL: pipe went ${st}" >&2; exit 1 ;; esac
    sleep 5
  done
  echo "FAIL: pipe did not settle (last ${st})" >&2; exit 1
}
echo "==> Drift: clean right after the deploy (AWS-filled defaults are no drift; go-to-k/cdkd#8448)"
DRIFTED=$(pipe_drift_paths)
[ -z "${DRIFTED}" ] || { echo "FAIL: drift reported '${DRIFTED}' on the pipe nobody touched (go-to-k/cdkd#8448)" >&2; exit 1; }
echo "    OK: no drift"
echo "==> Drift: BatchSize and InputTemplate changed out of band are reported (go-to-k/cdkd#8448)"
TEMPLATE_INPUT=$(aws pipes describe-pipe --name "${PIPE}" --region "${REGION}" --query TargetParameters.InputTemplate --output text)
PIPE_ROLE=$(aws pipes describe-pipe --name "${PIPE}" --region "${REGION}" --query RoleArn --output text)
aws pipes update-pipe --name "${PIPE}" --region "${REGION}" --role-arn "${PIPE_ROLE}" \
  --source-parameters '{"SqsQueueParameters":{"BatchSize":7}}' \
  --target-parameters '{"InputTemplate":"{\"oob\": <$.body>}"}' >/dev/null
wait_pipe_settled
DRIFTED=$(pipe_drift_paths)
[ "${DRIFTED}" = "SourceParameters.SqsQueueParameters.BatchSize,TargetParameters.InputTemplate" ] \
  || { echo "FAIL: drift after the out-of-band change reported '${DRIFTED}', expected SourceParameters.SqsQueueParameters.BatchSize,TargetParameters.InputTemplate (go-to-k/cdkd#8448)" >&2; exit 1; }
echo "    OK: drift reported ${DRIFTED}"
echo "==> Drift --revert puts BatchSize 2 and the template's InputTemplate back (go-to-k/cdkd#8448)"
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --revert --yes
read -r REV_BS REV_INPUT <<<"$(aws pipes describe-pipe --name "${PIPE}" --region "${REGION}" \
  --query '[SourceParameters.SqsQueueParameters.BatchSize, TargetParameters.InputTemplate]' --output text)"
[ "${REV_BS}" = "2" ] || { echo "FAIL: BatchSize after drift --revert is '${REV_BS}', expected 2" >&2; exit 1; }
[ "${REV_INPUT}" = "${TEMPLATE_INPUT}" ] || { echo "FAIL: InputTemplate after drift --revert is '${REV_INPUT}', expected '${TEMPLATE_INPUT}'" >&2; exit 1; }
# go-to-k/cdkd#8616: the revert re-sends the read-back's empty
# LogConfiguration placeholder, which UpdatePipe can only spell as Level OFF,
# and AWS stores it. Read after the pipe settles: right after the update
# DescribePipe can still answer without it, which hid this from the check.
wait_pipe_settled
REV_LOG_LEVEL=$(aws pipes describe-pipe --name "${PIPE}" --region "${REGION}" --query 'LogConfiguration.Level' --output text)
[ "${REV_LOG_LEVEL}" = "OFF" ] || { echo "FAIL: LogConfiguration.Level after drift --revert is '${REV_LOG_LEVEL}', expected OFF (the placeholder the revert sends; go-to-k/cdkd#8616)" >&2; exit 1; }
DRIFTED=$(pipe_drift_paths)
[ -z "${DRIFTED}" ] || { echo "FAIL: drift after the revert still reports '${DRIFTED}' (a lone Level OFF must read as no logging; go-to-k/cdkd#8616)" >&2; exit 1; }
echo "    OK: reverted, and drift is clean again (AWS holds Level OFF, read as no logging)"

echo "==> Named-replacement collision (Source switch on the named pipe) — must FAIL without --replace"
COLLIDE_LOG="$(mktemp)"
set +e
env CDKD_TEST_UPDATE=true CDKD_TEST_SOURCE_SWITCH=true \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes > "${COLLIDE_LOG}" 2>&1
COLLIDE_RC=$?
set -e
[ "${COLLIDE_RC}" -ne 0 ] || { echo "FAIL: same-name replacement deploy unexpectedly succeeded without --replace" >&2; exit 1; }
grep -q "custom-named resource requires replacing" "${COLLIDE_LOG}" \
  || { echo "FAIL: collision error is not the actionable NAMED_REPLACEMENT_COLLISION message" >&2; tail -20 "${COLLIDE_LOG}" >&2; exit 1; }
SRCARN=$(aws pipes describe-pipe --name "${PIPE}" --region "${REGION}" --query 'Source' --output text)
case "${SRCARN}" in
  *":${SRC}") : ;;
  *) echo "FAIL: pipe Source changed despite the refused replacement ('${SRCARN}')" >&2; exit 1 ;;
esac
echo "    OK: refused with the actionable message; AWS unchanged (Source still ${SRC})"

echo "==> Same-name replacement WITH --replace (delete-first fallback)"
env CDKD_TEST_UPDATE=true CDKD_TEST_SOURCE_SWITCH=true \
  node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes --replace
SRCARN=$(aws pipes describe-pipe --name "${PIPE}" --region "${REGION}" --query 'Source' --output text)
case "${SRCARN}" in
  *":${SRC}2") : ;;
  *) echo "FAIL: pipe Source after --replace is '${SRCARN}', expected to end with ':${SRC}2'" >&2; exit 1 ;;
esac
echo "    OK: delete-first replacement succeeded under the SAME pipe name (Source=${SRCARN})"

echo "==> Destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

# Pipe delete is async (DELETING -> gone).
PGONE=""
for _ in $(seq 1 24); do
  if gone_probe aws pipes describe-pipe --name "${PIPE}" --region "${REGION}"; then PGONE=1; break; fi
  sleep 5
done
[ -z "${PGONE}" ] && { echo "FAIL: pipe ${PIPE} still exists after destroy" >&2; exit 1; }
echo "    OK: pipe gone"
assert_gone "state remains" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state gone"

# --- LATE GRANT (go-to-k/cdkd#7652) ------------------------------------------
# The late-grant stack's role has no source grant in the template. Once the
# first CreatePipe has gone CREATE_FAILED ("The provided customer role does not
# have permissions to call ReceiveMessage on SQS"), this script writes the
# grant out of band, as a grant from outside the template would arrive. Before
# the fix that failure was final and the deploy failed; now cdkd deletes the
# pipe and creates it again, and the grant has propagated by then.
echo "==> Late-grant deploy (the source grant arrives out of band after the first create failed) — must re-create and succeed"
ACCOUNT="$(aws sts get-caller-identity --query Account --output text)"
[ -n "${ACCOUNT}" ] || { echo "FAIL: could not read the account id" >&2; exit 1; }
LATE_LOG="$(mktemp)"
env -u CDKD_TEST_UPDATE -u CDKD_TEST_SOURCE_SWITCH CDKD_TEST_LATE_GRANT=true \
  node "${LOCAL_DIST}" deploy "${LSTACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes >"${LATE_LOG}" 2>&1 &
LATE_PID=$!
# Wait for the first create to fail: AWS reads CREATE_FAILED, then cdkd deletes
# the pipe (DELETING; a CREATE_FAILED pipe measured NotFound 0.9 s after
# DeletePipe, where a RUNNING one takes about 10 s).
FIRST_FAILED=""
SEEN_PIPE=""
for _ in $(seq 1 180); do
  if LSTATE=$(aws pipes describe-pipe --name "${LPIPE}" --region "${REGION}" --query CurrentState --output text 2>&1); then
    SEEN_PIPE=1
    case "${LSTATE}" in CREATE_FAILED|DELETING) FIRST_FAILED="${LSTATE}"; break ;; esac
  else
    grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${LSTATE}" || { echo "FAIL: describe-pipe undetermined while waiting for the first create: ${LSTATE}" >&2; exit 1; }
    [ -n "${SEEN_PIPE}" ] && { FIRST_FAILED="gone"; break; }
  fi
  kill -0 "${LATE_PID}" 2>/dev/null || break
  sleep 1
done
if [ -z "${FIRST_FAILED}" ]; then
  wait "${LATE_PID}" || true
  LATE_PID=""
  cat "${LATE_LOG}"
  echo "FAIL: the late-grant pipe's first create never went CREATE_FAILED, so the arm proves nothing (premise of the arm)" >&2
  exit 1
fi
echo "    first create failed (${FIRST_FAILED}); writing the source grant out of band"
aws iam put-role-policy --role-name "${LROLE}" --policy-name "${LGRANT}" --policy-document "$(jq -cn \
  --arg q "arn:aws:sqs:${REGION}:${ACCOUNT}:${LSTACK}-src" \
  '{Version: "2012-10-17", Statement: [{Effect: "Allow", Resource: $q,
    Action: ["sqs:ReceiveMessage", "sqs:ChangeMessageVisibility", "sqs:GetQueueUrl", "sqs:DeleteMessage", "sqs:GetQueueAttributes"]}]}')"
# How many re-creates had already started when the grant went in: more than
# zero means the poll missed the first failure's window, which leaves the last
# re-create little time and reads as a fixture flake, not a product failure.
GRANT_AFTER="$(grep -c "re-creating the pipe" "${LATE_LOG}" || true)"
LATE_RC=0
wait "${LATE_PID}" || LATE_RC=$?
LATE_PID=""
cat "${LATE_LOG}"
if [ "${LATE_RC}" -ne 0 ]; then
  if grep -q "re-creating the pipe" "${LATE_LOG}"; then
    echo "FAIL: the late-grant deploy failed although cdkd re-created the pipe: the grant did not propagate within the re-create budget (go-to-k/cdkd#7652; the grant was written after ${GRANT_AFTER} re-create(s) had started, so a non-zero count means the poll missed the first failure window)" >&2
  else
    echo "FAIL: the late-grant deploy failed (go-to-k/cdkd#7652: a pipe that went CREATE_FAILED while its role's grant propagated was never re-created)" >&2
  fi
  exit 1
fi
grep -q "Pipe Pipe: its role could not yet use a permission it was just granted" "${LATE_LOG}" \
  || { echo "FAIL: the late-grant deploy succeeded without re-creating the pipe, although its first create failed (go-to-k/cdkd#7652)" >&2; exit 1; }
read -r LATE_STATE LATE_SRC <<<"$(aws pipes describe-pipe --name "${LPIPE}" --region "${REGION}" \
  --query '[CurrentState, Source]' --output text)"
[ "${LATE_STATE}" = "RUNNING" ] || { echo "FAIL: the re-created pipe is '${LATE_STATE}', expected RUNNING" >&2; exit 1; }
case "${LATE_SRC}" in
  *":${LSTACK}-src") : ;;
  *) echo "FAIL: the re-created pipe's Source is '${LATE_SRC}', expected to end with ':${LSTACK}-src'" >&2; exit 1 ;;
esac
echo "    OK: the pipe was re-created after its grant propagated (RUNNING, Source=${LATE_SRC})"

echo "==> Destroy the late-grant stack"
# The out-of-band policy is not cdkd's: remove it first, as its author would.
aws iam delete-role-policy --role-name "${LROLE}" --policy-name "${LGRANT}"
env -u CDKD_TEST_UPDATE -u CDKD_TEST_SOURCE_SWITCH CDKD_TEST_LATE_GRANT=true \
  node "${LOCAL_DIST}" destroy "${LSTACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
LGONE=""
for _ in $(seq 1 24); do
  if gone_probe aws pipes describe-pipe --name "${LPIPE}" --region "${REGION}"; then LGONE=1; break; fi
  sleep 5
done
[ -z "${LGONE}" ] && { echo "FAIL: pipe ${LPIPE} still exists after destroy" >&2; exit 1; }
echo "    OK: late-grant pipe gone"
assert_gone "late-grant role remains" aws iam get-role --role-name "${LROLE}"
assert_gone "late-grant state remains" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${LSTATE_KEY}"
echo "    OK: late-grant role and state gone"
echo ""
echo "==> eventbridge-pipes test passed"
