#!/usr/bin/env bash
# verify.sh — Custom Resource provider integ.
#
# Two arms:
#
#   A. The pre-existing async CDK Provider framework resource (onEvent +
#      isComplete + Step Functions), which this fixture has always exercised as
#      a plain deploy / destroy. Its `Timestamp` changes on every synth, so the
#      phase 2 redeploy must UPDATE it and re-run the handler (issue #6853).
#
#   B. Failure-seeking, issues #2054 / #1866. A SECOND custom resource manages
#      an SSM parameter and can be told to REFUSE its own Delete. cdkd used to
#      record such a refusal exactly like a successful delete — state record
#      dropped, row printed as `deleted`, exit 0 — over a resource the handler
#      had explicitly said it did not remove. This arm proves the three
#      OBSERVABLE consequences of the fix: the state record is KEPT, the row
#      reports `skipped`, and the run exits 2 — with the SSM parameter still
#      live in AWS to show that "not deleted" was the truth.
#
#      The same parameter's VALUE carries the `StackId` cdkd handed the
#      handler, which is the only way to observe issue #1866 from outside cdkd
#      (the synthetic StackId is handler-visible input and appears in no cdkd
#      output). Before #1866 it was
#      `arn:aws:cloudformation:us-east-1:000000000000:stack/cdkd-<id>/cdkd`
#      regardless of where the deploy ran. Since #7400 it is this stack's own
#      `AWS::StackId` (`stack/<stack>/<uuid tail>`), recorded on the custom
#      resource's state record. The handler writes it on Create / Update only,
#      so what the Delete is sent is not observable here.
#
#   C. CDK's own `autoDeleteObjects`, which is issue #1866's OWN verification
#      bar: a handler cdkd did not author, from the family known to read
#      `event.StackId`, over a bucket holding an object AWS would refuse to
#      delete. "The bucket is gone" is therefore a statement about that
#      handler, not about the bucket.
#
#   D. Issue #2353: the state bucket's one-day expiration rule for
#      `custom-resource-responses/`. The bucket is seeded to look bootstrapped
#      before the rule existed, with a user rule on it; phase 1 must add the
#      rule and keep every other rule, and phase 6 must find it present and
#      write nothing. The teardown removes only the seeded user rule.
#
# PHASES. Deploy -> arm the refusal -> destroy #1 (exits 2, record kept,
# parameter alive, and — go-to-k/cdkd#8756, as CloudFormation's DELETE_FAILED
# does — the handler's Lambda, role and policies KEPT for a retry while every
# unrelated resource is deleted) -> disarm the handler out of band ("fix what
# made it fail") -> destroy #2 (the retry reaches the SAME handler, which
# deletes the parameter: exit 0, nothing left) -> deploy fresh -> destroy #3,
# CLEAN.
#
# WHY DESTROY #3 EXISTS. `/run-integ` flips `integ-destroy` only for a run whose
# destroy finished with 0 errors and left no orphans. Destroy #1 violates that by
# design, and destroy #2 tears down only what #1 kept, so the last phase rebuilds
# the whole stack unarmed and tears it down for real (and reads #7208's delete
# order from that run's events). The trap's direct deletes stay a safety net,
# never the teardown.
#
# LEAK SAFETY. Arm B deliberately ends a destroy with a LIVE AWS resource, so
# the teardown is not optional: `cleanup` deletes the SSM parameter DIRECTLY,
# disarms the kept handler so `cdkd state destroy` can finish the stack (a
# refusing handler would keep its Lambda, role and policies, #8756), then drops
# any record still preserved,
# and it is armed on EXIT / INT / TERM in the exiting form with the `(exit N)`
# rc seed, so a Ctrl-C or a harness timeout tears down too. The happy path runs
# the same teardown explicitly and then ASSERTS both are gone, so a silent
# teardown failure cannot pass.
#
# Required env vars:
#   STATE_BUCKET — cdkd state bucket (e.g. cdkd-state-{accountId})
#   AWS_REGION   — defaults to us-east-1
#
# BSD-portable (macOS): no `grep -P`, no `date -d`, no GNU-only flags.

set -euo pipefail

export AWS_PAGER=""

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

# A BOUNDED wait for a resource whose delete AWS completes asynchronously
# (issue #2116). Deliberately layered over `gone_probe` rather than re-rolling
# the not-found signature: the canonical block above is checked verbatim by
# `scripts/check-integ-probe-not-found.ts`, and a second hand-copied grep is the
# drift that lint exists to stop. `gone_probe` returns 0 when the resource is
# confirmed gone, 1 while it is still there, and hard-FAILs an undetermined
# probe — so a throttle mid-wait aborts loudly instead of being read as "gone".
poll_until_gone() { # usage: poll_until_gone "<what>" <attempts> <sleep_s> aws <service> <verb> [args...]
  local what="$1" attempts="$2" nap="$3"
  shift 3
  local attempt=1
  while :; do
    if gone_probe "$@"; then
      return 0
    fi
    if [ "${attempt}" -ge "${attempts}" ]; then
      break
    fi
    echo "    (${what} still present — attempt ${attempt}/${attempts})"
    attempt=$((attempt + 1))
    sleep "${nap}"
  done
  echo "FAIL: ${what} was STILL present after $((attempts * nap))s of polling" >&2
  echo "    This wait exists because AWS deletes it asynchronously; if it never" >&2
  echo "    finishes, that is a real leak rather than a slow delete." >&2
  exit 1
}

cd "$(dirname "$0")"

STACK="CustomResourceProviderStack"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"

# Must match `lib/custom-resource-provider-stack.ts`. The construct id is the
# CFn logical id verbatim (a stack-level `cdk.CustomResource` gets no hash
# suffix — confirmed against the synthesized template), which is what makes the
# expected StackId below an exact string rather than a pattern.
CR_LOGICAL_ID="DeleteRefusalResource"
CR_TYPE="Custom::CdkdDeleteRefusal"
PARAM="/cdkd-integ/cr-delete-refusal/${STACK}"
# Set explicitly in the stack from the same two pseudo-parameters, so it is
# derivable here without reading cdkd state.
AUTODELETE_BUCKET=""
AUTODELETE_KEY="cdkd-integ-probe-object.txt"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

# --- Arm D: issue #2353, the state bucket's lifecycle rule ------------------
# cdkd's rule (src/state/state-bucket-lifecycle.ts) and a SENTINEL standing in
# for a user's own rule. The arm removes cdkd's rule and plants the sentinel
# before phase 1, so the bucket looks like one bootstrapped before #2353 with a
# user rule on it; phase 1's custom resources must then ADD cdkd's rule while
# keeping the sentinel and every rule that was already there. The sentinel's
# prefix holds nothing, and cdkd's rule is meant to stay, so the teardown
# removes only the sentinel.
LC_RULE_ID="cdkd-custom-resource-responses-expiration"
LC_SENTINEL_ID="cdkd-integ-2353-sentinel"

# Print the state bucket's lifecycle configuration as JSON; `{"Rules":[]}` for
# a bucket that has none. Any other read failure is returned as rc 1 with the
# error on stderr — never read as "no rules".
# stdout and stderr are read by separate calls so a CLI warning on stderr can
# never end up inside the JSON.
lc_read() {
  local out err
  if out="$(aws s3api get-bucket-lifecycle-configuration --bucket "${STATE_BUCKET}" --output json 2>/dev/null)"; then
    printf '%s' "${out}"
    return 0
  fi
  if err="$(aws s3api get-bucket-lifecycle-configuration --bucket "${STATE_BUCKET}" --output json 2>&1 >/dev/null)"; then
    echo "get-bucket-lifecycle-configuration failed, then succeeded on retry" >&2
    return 1
  fi
  if grep -q 'NoSuchLifecycleConfiguration' <<<"${err}"; then
    printf '%s' '{"Rules":[]}'
    return 0
  fi
  printf '%s\n' "${err}" >&2
  return 1
}

# Count the rules with ID `$2` in the configuration JSON `$1`.
lc_count() {
  printf '%s' "$1" | jq --arg id "$2" '[.Rules[] | select(.ID == $id)] | length'
}

# Lifecycle configuration changes propagate asynchronously, so a read right
# after a write can be stale. Poll until rule `$1` is present ("1") or absent
# ("0"); prints the configuration that satisfied it. rc 1 after 60s.
lc_wait_for() {
  local id="$1" want="$2" json attempt=1
  while [ "${attempt}" -le 12 ]; do
    json="$(lc_read)" || return 1
    if [ "$(lc_count "${json}" "${id}")" = "${want}" ]; then
      printf '%s' "${json}"
      return 0
    fi
    attempt=$((attempt + 1))
    sleep 5
  done
  return 1
}

# Write `$1` (a GET-shaped JSON document) back as the whole configuration,
# keeping its TransitionDefaultMinimumObjectSize; an empty rule list deletes
# the configuration, since S3 refuses a PUT with no rules.
lc_write() {
  local json="$1" size
  if [ "$(printf '%s' "${json}" | jq '.Rules | length')" -eq 0 ]; then
    aws s3api delete-bucket-lifecycle --bucket "${STATE_BUCKET}"
    return
  fi
  size="$(printf '%s' "${json}" | jq -r '.TransitionDefaultMinimumObjectSize // ""')"
  if [ -n "${size}" ]; then
    aws s3api put-bucket-lifecycle-configuration --bucket "${STATE_BUCKET}" \
      --lifecycle-configuration "$(printf '%s' "${json}" | jq -c '{Rules: .Rules}')" \
      --transition-default-minimum-object-size "${size}" >/dev/null
  else
    aws s3api put-bucket-lifecycle-configuration --bucket "${STATE_BUCKET}" \
      --lifecycle-configuration "$(printf '%s' "${json}" | jq -c '{Rules: .Rules}')" >/dev/null
  fi
}

# cdkd's own rule as the bucket carried it before the seed removed it (`[]` if
# it had none). The teardown puts it back when a run died between the seed and
# phase 1, so the shared bucket is never left without it.
LC_OURS_BEFORE='[]'

# Teardown half: drop the sentinel, restore cdkd's rule if the seed removed it
# and no deploy re-added it, keep everything else. A no-op when there is
# nothing to change, so the pre-run call is safe.
lc_teardown() {
  local json next
  json="$(lc_read)" || return 1
  next="$(printf '%s' "${json}" | jq --arg sentinel "${LC_SENTINEL_ID}" --arg ours "${LC_RULE_ID}" \
    --argjson before "${LC_OURS_BEFORE}" '
      .Rules |= (map(select(.ID != $sentinel))
        + (if any(.[]; .ID == $ours) then [] else $before end))')"
  if [ "$(printf '%s' "${json}" | jq -cS .)" = "$(printf '%s' "${next}" | jq -cS .)" ]; then
    return 0
  fi
  lc_write "${next}"
}

# **A `cleanup` that ALSO runs pre-run must not destroy anything the run then
# needs.** This one is called before phase 1 as well as from the traps, so every
# line runs at least twice and the first run happens before any phase has built
# anything. It is safe by CONSTRUCTION rather than by luck: every line targets
# an AWS resource whose creation IS a phase (the deploys re-make the parameter,
# the bucket and the stack's records), so a pre-run sweep can only remove a
# previous run's leftovers. It deliberately owns NO local scratch path — the
# sibling `sns-subscription-update` fixture does, and its `mktemp -d` was
# created at variable-definition time and destroyed by exactly this pre-run
# call. If this fixture ever grows one, create it AFTER the pre-run call.
# Lambda creates `/aws/lambda/<function>` the first time each function runs, and
# nothing in the stack owns those groups, so destroy leaves them behind (#3885):
# the CDK autoDeleteObjects handler plus this stack's own provider-framework and
# handler Lambdas, all named `<stack>-...`.
. ../cr-log-groups.sh

# go-to-k/cdkd#8756: "fix what made the handler fail", done out of band on the
# function a destroy KEPT: REFUSE_DELETE=0, every other environment key kept
# (the update replaces the whole environment, so it is read and merged).
# Addressed by the ARN the custom resource's record sends its Delete to, so it
# is the very function a retry reaches, and refused unless that function is
# this stack's (`<stack>-...`). Prints that ARN.
disarm_refusal() {
  local state token vars env
  state="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)" || return 1
  token="$(printf '%s' "${state}" | jq -r --arg id "${CR_LOGICAL_ID}" \
    '.resources[$id].properties.ServiceToken // empty')" || return 1
  case "${token##*:function:}" in
    "${STACK}"-?*) ;;
    *)
      echo "disarm refused: '${token}' is not a function of ${STACK}" >&2
      return 1
      ;;
  esac
  vars="$(aws lambda get-function-configuration --region "${REGION}" --function-name "${token}" \
    --query 'Environment.Variables' --output json)" || return 1
  env="$(jq -c '{Variables: ((. // {}) + {REFUSE_DELETE: "0"})}' <<<"${vars:-null}")" || return 1
  aws lambda update-function-configuration --region "${REGION}" --function-name "${token}" \
    --environment "${env}" >/dev/null || return 1
  aws lambda wait function-updated --region "${REGION}" --function-name "${token}" || return 1
  printf '%s\n' "${token}"
}

# go-to-k/cdkd#8756: is this stack's state object there? 0 present, 1 absent
# (S3 answered 404 / NoSuchKey), 2 unknown (any other failure). Only "absent"
# lets the trap conclude nothing is held.
state_object_presence() {
  local err
  [ -n "${STATE_BUCKET:-}" ] || return 1
  if err="$(aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" 2>&1 >/dev/null)"; then
    return 0
  fi
  if grep -qE '\(404\)|NoSuchKey' <<<"${err}"; then
    return 1
  fi
  echo "    cleanup: could not read s3://${STATE_BUCKET}/${STATE_KEY}: ${err}" >&2
  return 2
}

# go-to-k/cdkd#8756: the trap's last resort when the record still holds the
# handler's Lambda, role and policies (the disarm or the destroy failed):
# delete them DIRECTLY, by the names the record holds, before the record is
# dropped. Only `DeleteRefusalHandler*` records of this stack. "Already gone"
# is decided by the service's own error code (Lambda
# `ResourceNotFoundException`, IAM `NoSuchEntity`); any other failure, and a
# record that cannot be read or parsed, leaves a SURVIVOR (or an unknown): the
# helper names it on stderr and returns non-zero, and the caller then keeps the
# record (dropping it would leave the survivor untracked) and fails the run.
delete_held_handler() {
  ( set +eu
    local state fn role policy name roles r out listed survivors="" held_ids
    unknown() {
      echo "FAIL: cleanup cannot tell what the destroy kept for its retry: $1." >&2
      echo "    The state record is KEPT; check s3://${STATE_BUCKET}/${STATE_KEY} and remove what it holds by hand." >&2
      exit 1
    }
    # One AWS step; the resource's own "already gone" code counts as done,
    # anything else is a survivor.
    step() { # usage: step "<what>" aws <args...>
      local what="$1"
      shift
      echo "    cleanup: ${what}"
      if ! out="$("$@" 2>&1)" && ! grep -qE 'ResourceNotFoundException|NoSuchEntity' <<<"${out}"; then
        survivors="${survivors}${survivors:+, }${what}"
      fi
    }
    # Lists a held role's policies into `listed` (no subshell, so a failure
    # reaches `survivors`): an unlisted role is "already gone" only on
    # NoSuchEntity, else it is a survivor of unknown content.
    list_role() { # usage: list_role <what> aws <args...>
      local what="$1"
      shift
      listed=""
      if ! out="$("$@" 2>&1)"; then
        grep -qE 'NoSuchEntity' <<<"${out}" ||
          survivors="${survivors}${survivors:+, }${what} (could not list)"
        return 0
      fi
      listed="${out}"
    }
    state_object_presence
    case $? in
      1) exit 0 ;;
      2) unknown "its state record could not be read" ;;
    esac
    state="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>&1)" ||
      unknown "its state record could not be read (${state})"
    jq -e '.resources | type == "object"' <<<"${state}" >/dev/null 2>&1 ||
      unknown "its state record could not be parsed"
    # A held function or role record with no physical id names nothing to
    # delete, so it cannot be proven gone: a survivor of unknown identity.
    held_ids="$(jq -r '[.resources | to_entries[] | select((.key | startswith("DeleteRefusalHandler")) and (.value.resourceType == "AWS::Lambda::Function" or .value.resourceType == "AWS::IAM::Role") and ((.value.physicalId // "") | tostring | length) == 0) | .key] | join(", ")' <<<"${state}")" ||
      unknown "the handler records could not be read"
    [ -z "${held_ids}" ] ||
      unknown "record(s) ${held_ids} hold no physical id to delete by"
    fn="$(jq -r '[.resources | to_entries[] | select((.key | startswith("DeleteRefusalHandler")) and .value.resourceType == "AWS::Lambda::Function") | .value.physicalId][0] // empty' <<<"${state}")" ||
      unknown "the handler function could not be read from the record"
    role="$(jq -r '[.resources | to_entries[] | select((.key | startswith("DeleteRefusalHandler")) and .value.resourceType == "AWS::IAM::Role") | .value.physicalId][0] // empty' <<<"${state}")" ||
      unknown "the handler role could not be read from the record"
    [ -n "${fn}" ] && step "delete the held handler function ${fn}" \
      aws lambda delete-function --region "${REGION}" --function-name "${fn}"
    if [ -n "${role}" ]; then
      list_role "inline policies of ${role}" aws iam list-role-policies --role-name "${role}" --query 'PolicyNames[]' --output text
      for policy in ${listed}; do
        step "delete inline policy ${policy} of the held role ${role}" \
          aws iam delete-role-policy --role-name "${role}" --policy-name "${policy}"
      done
      list_role "managed policies of ${role}" aws iam list-attached-role-policies --role-name "${role}" --query 'AttachedPolicies[].PolicyArn' --output text
      for policy in ${listed}; do
        step "detach ${policy} from the held role ${role}" \
          aws iam detach-role-policy --role-name "${role}" --policy-arn "${policy}"
      done
      step "delete the held role ${role}" aws iam delete-role --role-name "${role}"
    fi
    # A standalone policy on a role this record does not name (none today).
    name="$(jq -r '.resources | to_entries[] | select((.key | startswith("DeleteRefusalHandler")) and .value.resourceType == "AWS::IAM::Policy") | [.value.properties.PolicyName, ((.value.properties.Roles // []) | join(" "))] | @tsv' <<<"${state}")" ||
      unknown "the handler policies could not be read from the record"
    while IFS=$'\t' read -r policy roles; do
      [ -n "${policy}" ] || continue
      for r in ${roles}; do
        [ "${r}" = "${role}" ] && continue
        step "delete policy ${policy} from role ${r}" \
          aws iam delete-role-policy --role-name "${r}" --policy-name "${policy}"
      done
    done <<<"${name}"
    if [ -n "${survivors}" ]; then
      echo "FAIL: cleanup could not remove what the destroy kept for its retry: ${survivors}." >&2
      echo "    The state record is KEPT so they stay tracked; remove them by hand, then" >&2
      echo "    drop the record (s3://${STATE_BUCKET}/${STATE_KEY})." >&2
      exit 1
    fi
  )
}

cleanup() {
  echo "==> Cleanup: dropping the refused parameter, then any leftover state"
  set +eu
  # FIRST, and directly: the whole point of arm B is that cdkd cannot remove
  # this one. Nothing else in the teardown reaches it.
  aws ssm delete-parameter --region "${REGION}" --name "${PARAM}" >/dev/null 2>&1
  # The autoDelete bucket holds an object on purpose, so a destroy that never
  # reached its handler would leave a bucket AWS refuses to delete.
  if [ -n "${AUTODELETE_BUCKET}" ]; then
    aws s3 rm "s3://${AUTODELETE_BUCKET}" --recursive --region "${REGION}" >/dev/null 2>&1
    aws s3api delete-bucket --bucket "${AUTODELETE_BUCKET}" --region "${REGION}" >/dev/null 2>&1
  fi
  # go-to-k/cdkd#8756: a destroy keeps a refusing handler's Lambda, role and
  # policies for its retry, so the orphan below would leave them untracked.
  # Disarm it first: the destroy then retries the handler, which finds the
  # parameter gone and answers SUCCESS.
  disarm_refusal >/dev/null 2>&1
  if [ ! -f "${LOCAL_DIST}" ]; then
    # go-to-k/cdkd#8756: without the CLI nothing can tell whether the record
    # holds a kept handler, so it is never dropped blind (state absent aside).
    state_object_presence
    if [ $? != 1 ]; then
      echo "FAIL: ${LOCAL_DIST} is not built, so cleanup cannot destroy ${STACK}; its state record" >&2
      echo "    s3://${STATE_BUCKET:-}/${STATE_KEY} is KEPT. Build cdkd and re-run, or destroy it by hand." >&2
      held_survivors=1
    fi
  else
    node "${LOCAL_DIST}" state destroy "${STACK}" \
      --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" \
      --yes
    # Still recorded after that destroy: delete the held handler by hand
    # BEFORE the record goes (go-to-k/cdkd#8756). If any of it survives, the
    # record is KEPT and the run fails below.
    if ! delete_held_handler; then
      held_survivors=1
    else
      # A record whose delete keeps being refused survives `state destroy`; the
      # orphan command is the remedy cdkd's own skip warning names.
      node "${LOCAL_DIST}" state orphan "${STACK}" \
        --state-bucket "${STATE_BUCKET:-}" \
        --stack-region "${REGION}" \
        --force
    fi
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    # Never while a held handler resource survived: the record tracks it.
    if [ "${held_survivors:-0}" != 1 ]; then
      aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1
    fi
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
    # Arm D: the sentinel rule this run planted on the SHARED state bucket.
    if ! lc_teardown; then
      echo "WARN: could not restore the lifecycle configuration of ${STATE_BUCKET}: remove rule" >&2
      echo "    ${LC_SENTINEL_ID} by hand (its prefix holds no objects), and check that" >&2
      echo "    ${LC_RULE_ID} is present (any custom-resource deploy re-adds it)." >&2
    fi
  fi
  sweep_stack_lambda_log_groups "${STACK}" "${REGION}"
  set -eu
  # go-to-k/cdkd#8756: a held handler resource cleanup could not remove fails
  # the run, whatever it was going to exit with.
  if [ "${held_survivors:-0}" = 1 ]; then
    exit 1
  fi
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

ACCOUNT_ID="$(aws sts get-caller-identity --query 'Account' --output text)"
case "${ACCOUNT_ID}" in
  [0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]) ;;
  *)
    echo "FAIL: could not resolve a 12-digit account id (got '${ACCOUNT_ID}')" >&2
    exit 1
    ;;
esac
AUTODELETE_BUCKET="cdkd-integ-cr-autodelete-${ACCOUNT_ID}-${REGION}"
# The pre-#7400 value, shared by every stack whose custom resource has this
# logical id (#7400). EXPECTED_STACK_ID is read from state after phase 1.
LEGACY_STACK_ID="arn:aws:cloudformation:${REGION}:${ACCOUNT_ID}:stack/cdkd-${CR_LOGICAL_ID}/cdkd"
# The value EVERY handler saw before issue #1866, in every account and region.
FABRICATED_STACK_ID="arn:aws:cloudformation:us-east-1:000000000000:stack/cdkd-${CR_LOGICAL_ID}/cdkd"

# --- Arm D seed: a pre-#2353 bucket that carries a user rule -----------------
echo "==> Arm D: seed the state bucket's lifecycle configuration (issue #2353)"
LC_BEFORE="$(lc_read)" || { echo "FAIL: could not read the lifecycle configuration of ${STATE_BUCKET}" >&2; exit 1; }
LC_OURS_BEFORE="$(printf '%s' "${LC_BEFORE}" | jq -c --arg id "${LC_RULE_ID}" '[.Rules[] | select(.ID == $id)]')"
# The sentinel takes the form the bucket's rules already use: S3 refuses a
# configuration mixing the legacy rule-level `Prefix` with `Filter`.
LC_SEED="$(printf '%s' "${LC_BEFORE}" | jq --arg ours "${LC_RULE_ID}" --arg sentinel "${LC_SENTINEL_ID}" '
  (any(.Rules[]; has("Prefix"))) as $legacy
  | .Rules |= (map(select(.ID != $ours and .ID != $sentinel))
    + [{ID: $sentinel, Status: "Enabled", Expiration: {Days: 30}}
       + (if $legacy then {Prefix: ($sentinel + "/")} else {Filter: {Prefix: ($sentinel + "/")}} end)])')"
lc_write "${LC_SEED}"
# Every rule that must survive the merge: the bucket's own rules plus the sentinel.
LC_KEEP_IDS="$(printf '%s' "${LC_SEED}" | jq -c '[.Rules[].ID] | sort')"
# Wait out lifecycle propagation BEFORE the deploy: a stale read inside cdkd
# would answer `present` and fail the "Added" check below for the wrong reason.
if ! lc_wait_for "${LC_SENTINEL_ID}" 1 >/dev/null \
  || ! LC_SEEDED="$(lc_wait_for "${LC_RULE_ID}" 0)"; then
  echo "FAIL: arm D premise: after 60s ${STATE_BUCKET} still does not read as seeded" >&2
  echo "    (${LC_RULE_ID} absent, ${LC_SENTINEL_ID} present)" >&2
  exit 1
fi
# The size cdkd must carry through, read back AFTER the seed: on a bucket that
# had no configuration, the seed's PUT (which names no size) makes S3 attach
# its default (`all_storage_classes_128K`), so the pre-seed JSON says nothing.
LC_KEEP_SIZE="$(printf '%s' "${LC_SEEDED}" | jq -r '.TransitionDefaultMinimumObjectSize // ""')"
echo "    OK: ${STATE_BUCKET} has no ${LC_RULE_ID} rule, and carries ${LC_SENTINEL_ID}"

# --- Phase 1: deploy --------------------------------------------------------
# --verbose is load-bearing for arm D: the debug line cdkd prints when IT wrote
# the rule is what separates "this run added it" from "a concurrent run on the
# same state bucket added it first".
echo "==> Phase 1: deploy with the local binary"
set +e
DEPLOY1_OUT=$(node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --verbose \
  --yes 2>&1)
DEPLOY1_RC=$?
set -e
printf '%s\n' "${DEPLOY1_OUT}"
# Stripped ONCE into a variable; every match below reads it as a here-string.
# A `printf | grep -q` under pipefail is unsound on a large output: grep -q
# exits at its first match, the writer dies of SIGPIPE (141), and pipefail
# turns a hit into a miss.
DEPLOY1_TXT=$(printf '%s' "${DEPLOY1_OUT}" | sed $'s/\033\[[0-9;]*m//g')
if [ "${DEPLOY1_RC}" -ne 0 ]; then
  echo "FAIL: phase 1 deploy exited ${DEPLOY1_RC}" >&2
  exit 1
fi

# --- Assertion: arm D, the rule was ADDED and nothing was lost ---------------
LC_AFTER="$(lc_wait_for "${LC_RULE_ID}" 1)" || LC_AFTER="$(lc_read)" \
  || { echo "FAIL: could not read the lifecycle configuration after phase 1" >&2; exit 1; }
LC_OURS="$(printf '%s' "${LC_AFTER}" | jq -c --arg id "${LC_RULE_ID}" '[.Rules[] | select(.ID == $id)]')"
if [ "$(printf '%s' "${LC_OURS}" | jq 'length')" -ne 1 ]; then
  echo "FAIL: expected exactly one ${LC_RULE_ID} rule after a custom-resource deploy, found:" >&2
  printf '%s\n' "${LC_OURS}" >&2
  echo "    => an already-bootstrapped bucket did not get the issue #2353 rule." >&2
  exit 1
fi
LC_SHAPE="$(printf '%s' "${LC_OURS}" | jq -r '.[0] | [.Status, (.Filter.Prefix // .Prefix // ""), (.Expiration.Days // ""), (.NoncurrentVersionExpiration.NoncurrentDays // "")] | map(tostring) | join(" ")')"
if [ "${LC_SHAPE}" != "Enabled custom-resource-responses/cdkd-1 1 1" ]; then
  echo "FAIL: ${LC_RULE_ID} reads '${LC_SHAPE}', expected 'Enabled custom-resource-responses/cdkd-1 1 1'" >&2
  exit 1
fi
LC_MISSING="$(printf '%s' "${LC_AFTER}" | jq -r --argjson keep "${LC_KEEP_IDS}" '$keep - [.Rules[].ID] | join(",")')"
if [ -n "${LC_MISSING}" ]; then
  echo "FAIL: the lifecycle merge dropped existing rule(s): ${LC_MISSING}" >&2
  exit 1
fi
if [ "$(printf '%s' "${LC_AFTER}" | jq -r '.TransitionDefaultMinimumObjectSize // ""')" != "${LC_KEEP_SIZE}" ]; then
  echo "FAIL: the lifecycle merge changed TransitionDefaultMinimumObjectSize (was '${LC_KEEP_SIZE}')" >&2
  exit 1
fi
if ! grep -q 'Added the 1-day expiration lifecycle rule for custom-resource-responses/' <<<"${DEPLOY1_TXT}"; then
  echo "FAIL: the rule is present but this deploy did not report adding it." >&2
  echo "    Either a concurrent run on ${STATE_BUCKET} added it first (re-run), or the" >&2
  echo "    debug line in src/state/state-bucket-lifecycle.ts was reworded (fix this grep)." >&2
  exit 1
fi
if grep -q 'Could not add the 1-day expiration lifecycle rule' <<<"${DEPLOY1_TXT}"; then
  echo "FAIL: phase 1 warned that it could not add the lifecycle rule" >&2
  exit 1
fi
echo "    OK: phase 1 added ${LC_RULE_ID} and kept every existing rule (issue #2353)"

STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
if [ -z "${STATE}" ]; then
  echo "FAIL: no state file at s3://${STATE_BUCKET}/${STATE_KEY} after deploy" >&2
  exit 1
fi
echo "    OK: state file written"

# Issue #6853: the async resource's `Timestamp` and the one its isComplete
# handler echoed back (`SeenTimestamp`). Phase 2's redeploy synthesizes a new
# Timestamp, so it must UPDATE the resource and re-run the handler.
cr_timestamps() { # usage: cr_timestamps <state-json>; prints "<Timestamp> <SeenTimestamp>"
  printf '%s' "$1" | jq -r '.resources.AsyncResource | "\(.properties.Timestamp // "") \(.attributes.SeenTimestamp // "")"'
}
read -r CR_TS1 CR_SEEN1 <<<"$(cr_timestamps "${STATE}")" || true
if [ -z "${CR_TS1:-}" ] || [ "${CR_TS1}" != "${CR_SEEN1:-}" ]; then
  echo "FAIL: AsyncResource Timestamp '${CR_TS1:-}' vs handler-seen '${CR_SEEN1:-}' after phase 1" >&2
  exit 1
fi
echo "    OK: the async handler saw Timestamp ${CR_TS1}"

# Read the waiter state machine's ARN out of STATE rather than rebuilding it
# from `<stack>-<logicalId>`: that IS cdkd's naming rule, but the logical id
# carries a CDK-generated hash (`Providerwaiterstatemachine5D4A9DF0`) that moves
# with the aws-cdk-lib version, and phase 6 needs the value long after the state
# file is gone. Captured now, used there.
SM_ARN=$(printf '%s' "${STATE}" \
  | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::StepFunctions::StateMachine") | .value.physicalId] | first // ""')
if [ -z "${SM_ARN}" ]; then
  echo "FAIL: no AWS::StepFunctions::StateMachine in state — the CDK Provider" >&2
  echo "    framework's waiter is what phase 6 has to wait out, so losing it here" >&2
  echo "    would make that wait silently vacuous." >&2
  printf '%s' "${STATE}" | jq -r '[.resources | to_entries[] | .value.resourceType] | unique | join(", ")' >&2
  exit 1
fi
echo "    OK: waiter state machine is ${SM_ARN}"

# --- Assertion: issue #1866, the StackId the handler actually received ------
# #7400: the value is this stack's own AWS::StackId (the tail is a UUID on a
# stack first deployed with schema v16+), recorded on the record. The survivor
# checks below compare against it: the refused Deletes left the value as is.
EXPECTED_STACK_ID=$(printf '%s' "${STATE}" \
  | jq -r --arg id "${CR_LOGICAL_ID}" '.resources[$id].customResourceStackId // ""')
case "${EXPECTED_STACK_ID}" in
  "arn:aws:cloudformation:${REGION}:${ACCOUNT_ID}:stack/${STACK}/"????????-????-????-????-????????????) ;;
  *)
    echo "FAIL: #7400: ${CR_LOGICAL_ID}'s record holds customResourceStackId '${EXPECTED_STACK_ID}'" >&2
    echo "    expected this stack's AWS::StackId, arn:aws:cloudformation:${REGION}:${ACCOUNT_ID}:stack/${STACK}/<uuid>" >&2
    exit 1
    ;;
esac
OBSERVED_STACK_ID=$(aws ssm get-parameter --region "${REGION}" --name "${PARAM}" \
  --query 'Parameter.Value' --output text)
if [ "${OBSERVED_STACK_ID}" = "${LEGACY_STACK_ID}" ]; then
  echo "FAIL: #7400: the handler received the per-logical-id StackId another stack shares: ${OBSERVED_STACK_ID}" >&2
  exit 1
fi
if [ "${OBSERVED_STACK_ID}" = "${FABRICATED_STACK_ID}" ]; then
  echo "FAIL: the handler received the pre-#1866 fabricated StackId: ${OBSERVED_STACK_ID}" >&2
  echo "    => the account (000000000000) and region (us-east-1) are both invented." >&2
  exit 1
fi
if [ "${OBSERVED_STACK_ID}" != "${EXPECTED_STACK_ID}" ]; then
  echo "FAIL: the handler received StackId '${OBSERVED_STACK_ID}'" >&2
  echo "    expected '${EXPECTED_STACK_ID}' (the value recorded on its state record)" >&2
  exit 1
fi
echo "    OK: handler observed the REAL StackId (${OBSERVED_STACK_ID})"

# Give CDK's autoDeleteObjects handler real work: AWS refuses to delete a
# non-empty bucket, so the teardown assertion in phase 7 is about that handler.
echo "cdkd integ probe" | aws s3 cp - "s3://${AUTODELETE_BUCKET}/${AUTODELETE_KEY}" \
  --region "${REGION}" >/dev/null
OBJ_COUNT=$(aws s3api list-objects-v2 --bucket "${AUTODELETE_BUCKET}" --region "${REGION}" \
  --query 'length(Contents || `[]`)' --output text)
if [ "${OBJ_COUNT}" != "1" ]; then
  echo "FAIL: expected 1 object in ${AUTODELETE_BUCKET}, found '${OBJ_COUNT}'" >&2
  exit 1
fi
echo "    OK: ${AUTODELETE_BUCKET} holds an object the destroy must clear"

# --- Phase 2: arm the refusal ----------------------------------------------
# A scalar property of the handler, never the presence of a resource: a
# mode-gated RESOURCE would be deleted by any later step whose mode list omits
# the token, which for this fixture is the very thing under test.
echo "==> Phase 2: redeploy with the delete-refusal injection armed"
CDKD_TEST_UPDATE=cr-delete-fails node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

# --- Assertion: issue #6853, a Timestamp-only change re-ran the handler -------
# Before the fix the diff ignored a custom resource's `Timestamp`: this redeploy
# left AsyncResource NO_CHANGE, so state kept phase 1's Timestamp and the
# handler never saw the new one.
STATE2=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
read -r CR_TS2 CR_SEEN2 <<<"$(cr_timestamps "${STATE2}")" || true
if [ -z "${CR_TS2:-}" ] || [ "${CR_TS2}" = "${CR_TS1}" ]; then
  echo "FAIL: AsyncResource Timestamp stayed '${CR_TS2:-}' over the phase 2 redeploy (issue #6853)" >&2
  echo "    => a new custom-resource Timestamp was not deployed as an UPDATE." >&2
  exit 1
fi
if [ "${CR_SEEN2:-}" != "${CR_TS2}" ]; then
  echo "FAIL: the async handler saw '${CR_SEEN2:-}', expected the redeployed Timestamp ${CR_TS2} (issue #6853)" >&2
  exit 1
fi
echo "    OK: the redeploy updated AsyncResource and its handler saw Timestamp ${CR_TS2} (issue #6853)"

# --- Phase 3: destroy — the handler refuses, cdkd must NOT report deleted ---
echo "==> Phase 3: destroy (the delete handler will answer FAILED)"
set +e
DESTROY_OUT=$(node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force 2>&1)
DESTROY_RC=$?
set -e
printf '%s\n' "${DESTROY_OUT}"

if [ "${DESTROY_RC}" -ne 2 ]; then
  echo "FAIL: destroy exited ${DESTROY_RC}, expected 2 (partial failure)" >&2
  echo "    => a handler that REPORTED it did not delete must not produce a green destroy." >&2
  exit 1
fi
echo "    OK: destroy exited 2"

# Two INDEPENDENT markers, so "the condition did not occur" is distinguishable
# from "the wording moved and the grep went blind". The summary sentence comes
# from `src/cli/commands/destroy.ts`, the row from the provider's skip reason
# via `src/cli/commands/destroy-runner.ts` — different producers, so one can
# fail without the other.
SUMMARY_SEEN=0
if grep -q 'Destroy skipped ' <<<"${DESTROY_OUT}"; then
  SUMMARY_SEEN=1
fi
ROW_SEEN=0
if grep -q 'skipped (Delete handler reported FAILED' <<<"${DESTROY_OUT}"; then
  ROW_SEEN=1
fi

if [ "${SUMMARY_SEEN}" -eq 1 ] && [ "${ROW_SEEN}" -eq 0 ]; then
  echo "FAIL: cdkd reported a skipped destroy but the per-resource row did not carry the" >&2
  echo "    #2054 skip reason. The reason WORDING has drifted away from this assertion —" >&2
  echo "    fix the grep in verify.sh rather than reading this as 'the refusal did not fire'." >&2
  exit 1
fi
if [ "${ROW_SEEN}" -eq 0 ]; then
  echo "FAIL: destroy output carried no '${CR_LOGICAL_ID} ... skipped (Delete handler reported FAILED' row" >&2
  exit 1
fi
if ! grep -q 'Destroy skipped 1 entr' <<<"${DESTROY_OUT}"; then
  echo "FAIL: expected EXACTLY ONE skipped entry (the refusing custom resource)" >&2
  echo "    => a second skip means another resource could not be addressed either." >&2
  exit 1
fi
# go-to-k/cdkd#2122: cdkd ADDRESSED this resource and ISSUED its delete — the
# handler refused it — so no summary line may say cdkd could not address it or
# prescribe a physicalId repair. The positive marker comes first so a moved
# summary fails here instead of passing every negative below blind.
if ! grep -q 'whose delete cdkd did not confirm' <<<"${DESTROY_OUT}"; then
  echo "FAIL: the exit-2 summary did not say the delete was unconfirmed (go-to-k/cdkd#2122)" >&2
  exit 1
fi
if ! grep -q 'did not confirm the skipped resource(s) were deleted' <<<"${DESTROY_OUT}"; then
  echo "FAIL: the per-stack summary did not say the delete was unconfirmed (go-to-k/cdkd#2122)" >&2
  exit 1
fi
for FALSE_CLAIM in 'could not address' 'no delete was issued' 'Fix the physicalId' 'Repair the physicalId'; do
  if grep -qF "${FALSE_CLAIM}" <<<"${DESTROY_OUT}"; then
    echo "FAIL: destroy output says '${FALSE_CLAIM}' about a resource whose handler RAN and refused" >&2
    exit 1
  fi
done
if ! grep -q 'LEFT IN PLACE' <<<"${DESTROY_OUT}"; then
  echo "FAIL: the skip warning did not say the managed resource is left in place" >&2
  exit 1
fi
echo "    OK: the row, the summary and the warning all report the skip"

# --- Assertion: the state RECORD is kept ------------------------------------
STATE_AFTER=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
if [ -z "${STATE_AFTER}" ]; then
  echo "FAIL: state file was deleted by a destroy that skipped a resource" >&2
  echo "    => without the record the user has neither the resource deleted nor an id to retry with." >&2
  exit 1
fi

KEPT=$(printf '%s' "${STATE_AFTER}" \
  | jq -r --arg t "${CR_TYPE}" '[.resources | to_entries[] | select(.value.resourceType == $t) | .key] | join(",")')
if [ "${KEPT}" != "${CR_LOGICAL_ID}" ]; then
  echo "FAIL: state kept '${KEPT}' for ${CR_TYPE}, expected '${CR_LOGICAL_ID}'" >&2
  printf '%s' "${STATE_AFTER}" | jq '.resources | keys' >&2
  exit 1
fi
echo "    OK: the refused custom resource is still in state as ${CR_LOGICAL_ID}"

# go-to-k/cdkd#8756: a re-run sends the Delete to the SAME handler, so the
# destroy KEPT what the custom resource depends on — the handler's Lambda, its
# role and every policy on it (all `DeleteRefusalHandler*`), over cdkd's
# delete-order edges (at least what CloudFormation's DELETE_FAILED keeps), and
# deleted everything else. Before the fix those were
# deleted in this run and the retry could never reach the handler.
HELD=$(printf '%s' "${STATE_AFTER}" \
  | jq -r --arg cr "${CR_LOGICAL_ID}" '[.resources | keys[] | select(. != $cr)] | sort | join(",")')
OUTSIDE=$(printf '%s' "${STATE_AFTER}" \
  | jq -r --arg cr "${CR_LOGICAL_ID}" '[.resources | keys[] | select(. != $cr and (startswith("DeleteRefusalHandler") | not))] | join(",")')
if [ -n "${OUTSIDE}" ]; then
  echo "FAIL: destroy kept resources the refusing custom resource does not depend on: ${OUTSIDE}" >&2
  exit 1
fi
# The kept set, pinned by type AND logical id (the hash suffix aside): the
# handler, its role, the role's default policy, and the standalone policy
# #7208's implicit edge orders after the custom resource.
HELD_SHAPE=$(printf '%s' "${STATE_AFTER}" \
  | jq -r --arg cr "${CR_LOGICAL_ID}" '[.resources | to_entries[] | select(.key != $cr) | "\(.value.resourceType) \(.key | sub("[0-9A-F]{8}$"; ""))"] | sort | join(",")')
EXPECTED_SHAPE="AWS::IAM::Policy DeleteRefusalHandlerExtraGrants,AWS::IAM::Policy DeleteRefusalHandlerServiceRoleDefaultPolicy,AWS::IAM::Role DeleteRefusalHandlerServiceRole,AWS::Lambda::Function DeleteRefusalHandler"
if [ "${HELD_SHAPE}" != "${EXPECTED_SHAPE}" ]; then
  echo "FAIL: destroy kept '${HELD_SHAPE}' beside ${CR_LOGICAL_ID}, expected '${EXPECTED_SHAPE}'" >&2
  echo "    (go-to-k/cdkd#8756: the retry needs the handler's Lambda, role and policies)" >&2
  exit 1
fi
# Their AWS names, for phase 4's absence checks.
HELD_ROLE=$(printf '%s' "${STATE_AFTER}" \
  | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::IAM::Role" and (.key | startswith("DeleteRefusalHandlerServiceRole"))) | .value.physicalId][0] // empty')
HELD_POLICY_NAMES=$(printf '%s' "${STATE_AFTER}" \
  | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::IAM::Policy" and (.key | startswith("DeleteRefusalHandler"))) | .value.properties.PolicyName // empty] | join(" ")')
if [ -z "${HELD_ROLE}" ] || [ "$(wc -w <<<"${HELD_POLICY_NAMES}" | tr -d ' ')" != "2" ]; then
  echo "FAIL: could not read the kept role ('${HELD_ROLE}') or both policy names ('${HELD_POLICY_NAMES}')" >&2
  exit 1
fi
HELD_COUNT=$(printf '%s' "${HELD}" | tr ',' '\n' | grep -c .)
# Two producers: the per-resource line (delete-resource.ts) and the summary
# sentence (under-lock.ts). The summary first, so moved wording fails HERE.
DESTROY_TXT=$(printf '%s' "${DESTROY_OUT}" | sed $'s/\033\[[0-9;]*m//g')
if ! grep -q "${HELD_COUNT} resource(s) not deleted because a resource that depends on them was not deleted" <<<"${DESTROY_TXT}"; then
  echo "FAIL: the summary did not count ${HELD_COUNT} blocked resource(s) (go-to-k/cdkd#8756)" >&2
  exit 1
fi
BLOCKED_LINES=$(grep -c "not deleted (${CR_LOGICAL_ID} depends on it and a re-run retries its delete)" <<<"${DESTROY_TXT}" || true)
if [ "${BLOCKED_LINES}" != "${HELD_COUNT}" ]; then
  echo "FAIL: ${BLOCKED_LINES} blocked line(s) named ${CR_LOGICAL_ID}, expected ${HELD_COUNT} (${HELD})" >&2
  exit 1
fi
if ! grep -q 'This record is a retry' <<<"${DESTROY_TXT}"; then
  echo "FAIL: the skip warning did not say the kept record is a retry (go-to-k/cdkd#8756)" >&2
  exit 1
fi
# The handler really is live in AWS, still armed: the record and the function agree.
SERVICE_TOKEN=$(printf '%s' "${STATE_AFTER}" \
  | jq -r --arg id "${CR_LOGICAL_ID}" '.resources[$id].properties.ServiceToken // empty')
if [ -z "${SERVICE_TOKEN}" ]; then
  echo "FAIL: the kept ${CR_LOGICAL_ID} record carries no ServiceToken" >&2
  exit 1
fi
HELD_REFUSE=$(aws lambda get-function-configuration --region "${REGION}" \
  --function-name "${SERVICE_TOKEN}" --query 'Environment.Variables.REFUSE_DELETE' --output text)
if [ "${HELD_REFUSE}" != "1" ]; then
  echo "FAIL: the kept handler ${SERVICE_TOKEN} reads REFUSE_DELETE='${HELD_REFUSE}', expected the armed '1'" >&2
  exit 1
fi
echo "    OK: the handler's Lambda, role and policies were kept (${HELD}); everything else was destroyed"

# --- Assertion: the managed resource really is ALIVE ------------------------
# Read BY ITS REAL AWS NAME. This is what makes the skip an honest report
# rather than a label: the handler said it did not delete, and it did not.
SURVIVOR=$(aws ssm get-parameter --region "${REGION}" --name "${PARAM}" \
  --query 'Parameter.Value' --output text)
if [ "${SURVIVOR}" != "${EXPECTED_STACK_ID}" ]; then
  echo "FAIL: the managed SSM parameter ${PARAM} reads '${SURVIVOR}' after the refused delete" >&2
  echo "    expected it untouched at '${EXPECTED_STACK_ID}'" >&2
  exit 1
fi
echo "    OK: ${PARAM} survived the destroy, exactly as the handler reported"

# --- Phase 4: fix the cause and re-run — the retry reaches the handler ----
# go-to-k/cdkd#8756. The remedy the skip warning names: fix what made the
# Delete fail and re-run `cdkd destroy`. Destroy #1 kept the handler, so the
# re-run sends the Delete to that SAME function, which now deletes its
# parameter — as `cdk destroy` does after a DELETE_FAILED. Before the fix this
# run found the function gone (issue #2115's skip): exit 2, parameter left live.
echo "==> Phase 4: disarm the kept handler out of band, then destroy again"
DISARMED=$(disarm_refusal) || { echo "FAIL: could not disarm the kept handler" >&2; exit 1; }
if [ "${DISARMED}" != "${SERVICE_TOKEN}" ]; then
  echo "FAIL: disarmed '${DISARMED}', expected the kept handler '${SERVICE_TOKEN}'" >&2
  exit 1
fi
set +e
DESTROY2_OUT=$(node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force 2>&1)
DESTROY2_RC=$?
set -e
printf '%s\n' "${DESTROY2_OUT}"
DESTROY2_TXT=$(printf '%s' "${DESTROY2_OUT}" | sed $'s/\033\[[0-9;]*m//g')

if [ "${DESTROY2_RC}" -ne 0 ]; then
  echo "FAIL: the retry destroy exited ${DESTROY2_RC}, expected 0 (go-to-k/cdkd#8756)" >&2
  if grep -q 'skipped (backing Lambda function is gone' <<<"${DESTROY2_TXT}"; then
    echo "    => destroy #1 deleted the handler, so the retry could not reach it." >&2
  fi
  exit 1
fi
if ! grep -q "${CR_LOGICAL_ID} (${CR_TYPE}) deleted" <<<"${DESTROY2_TXT}"; then
  echo "FAIL: the retry destroy printed no '${CR_LOGICAL_ID} (${CR_TYPE}) deleted' row" >&2
  exit 1
fi
if grep -q 'Destroy skipped ' <<<"${DESTROY2_TXT}"; then
  echo "FAIL: the retry destroy still skipped something" >&2
  exit 1
fi
echo "    OK: the retry destroy exited 0 and deleted ${CR_LOGICAL_ID}"

# The handler ran: what it manages is gone. Then what destroy #1 kept is gone too.
assert_gone "SSM parameter ${PARAM} still exists after the retry destroy (the handler never ran)" \
  aws ssm get-parameter --region "${REGION}" --name "${PARAM}"
assert_gone "kept handler ${SERVICE_TOKEN} still exists after the retry destroy" \
  aws lambda get-function --region "${REGION}" --function-name "${SERVICE_TOKEN}"
for HELD_POLICY in ${HELD_POLICY_NAMES}; do
  assert_gone "kept policy ${HELD_POLICY} still on ${HELD_ROLE} after the retry destroy" \
    aws iam get-role-policy --role-name "${HELD_ROLE}" --policy-name "${HELD_POLICY}"
done
assert_gone "kept role ${HELD_ROLE} still exists after the retry destroy" \
  aws iam get-role --role-name "${HELD_ROLE}"
assert_gone "state file s3://${STATE_BUCKET}/${STATE_KEY} still exists after the retry destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: the handler deleted its parameter, and the kept Lambda, role and policies are gone"

# --- Phase 6: rebuild UNARMED ----------------------------------------------
# `cdkd destroy` returns when it has ISSUED every delete, not when AWS has
# finished them, and two resources here are torn down asynchronously while
# holding their name:
#
#   - the CDK Provider framework's waiter STATE MACHINE. Measured: after
#     `DeleteStateMachine`, `DescribeStateMachine` keeps answering
#     `status: DELETING` for ~23s on an idle machine, and `CreateStateMachine`
#     with the same name during that window fails
#     `StateMachineDeleting: State Machine is being deleted`. That is exactly
#     how this fixture failed its first real-AWS run — 26 resources created,
#     then the whole deploy rolled back.
#   - the autoDelete BUCKET, whose name is explicit and globally unique, so a
#     re-create before S3 releases it answers `OperationAborted` /
#     `BucketAlreadyOwnedByYou`.
#
# Nothing else in the stack needs it, and that is evidence rather than
# assumption: the failed run CREATED 26 resources — every IAM role, policy and
# Lambda in this template — before dying on the state machine, so their deletes
# had already released their names. The two above are the ones that had not.
#
# **The state-machine wait is GONE, and its absence is this phase's live arm
# for issue [#2116](https://github.com/go-to-k/cdkd/issues/2116).** It used to
# poll the machine to gone before redeploying, because cdkd's
# `isNameCooldownError` matched only `QueueDeletedRecently` / `wait 60 seconds`
# and the Step Functions wording was recognised by nothing — so an ordinary
# destroy-then-redeploy (a routine dev loop for any CDK app using
# `custom_resources.Provider` with an `isCompleteHandler`) failed hard where
# CloudFormation converges. #2116 taught the classifier both Step Functions
# spellings AND made a name cooldown retryable on the ORDINARY create path, so
# the redeploy below rides it out on its own.
#
# That makes this a POSITIVE discriminator rather than the usual vacuous "the
# bad thing did not happen": the redeploy has to REACH
# `Deployment completed successfully` while the name is still held, which only
# the fixed classifier produces. Pre-fix, the same run rolled 26 resources back.
#
# The BUCKET wait stays. S3's `OperationAborted` was already retryable on the
# ordinary create path before #2116 (it is in the same cooldown list now), but
# `BucketAlreadyOwnedByYou` is not: for this bucket's EXPLICIT name the S3
# provider refuses it (go-to-k/cdkd#4684), so a re-create that lands on that
# spelling would fail the redeploy rather than retry — a different behavior,
# not the one this phase measures.
# Budget: 40 x 5s = 200s. It costs nothing when the bucket is already gone (the
# first probe returns immediately), which is what keeps the state-machine
# window — measured at ~23s — still OPEN when the redeploy starts.
echo "==> Phase 6: wait for the bucket name to be released (NOT the state machine)"
poll_until_gone "bucket ${AUTODELETE_BUCKET}" 40 5 \
  aws s3api head-bucket --bucket "${AUTODELETE_BUCKET}" --region "${REGION}"
echo "    OK: the bucket name is free again"

# The PREMISE, read immediately before the redeploy. It is NECESSARY but not
# SUFFICIENT, and that gap is why it does not decide the verdict on its own:
# `CreateStateMachine` fires ~26 resources into the deploy, so a window that is
# open HERE can still have closed by the time the create lands. The bucket poll
# above can burn up to 200s too, which closes it before the deploy even starts.
# So this reading is context for the verdict, not the verdict.
#
# `2>&1` rather than `2>/dev/null`: the probe's error text lands IN the value,
# so the CLOSED reading prints WHY (a `StateMachineDoesNotExist` reads very
# differently from an AccessDenied) instead of silently rendering every failure
# as "already gone". A blind `2>/dev/null || echo GONE` is the exact shape
# `tests/unit/scripts/integ-verify-probe-not-found.test.ts` refuses.
SM_STATUS="$(aws stepfunctions describe-state-machine --region "${REGION}" \
  --state-machine-arn "${SM_ARN}" --query 'status' --output text 2>&1 || true)"
echo "    PREMISE: DescribeStateMachine answers '${SM_STATUS}' at redeploy time"

echo "==> Phase 6: deploy again with the refusal disabled (no state-machine wait)"
# --verbose is load-bearing, not diagnostic decoration: `withRetry`'s
# per-attempt line is a debug line, and it is the only POSITIVE evidence that
# the cooldown was actually ridden out. Same idiom as
# tests/integration/rollback-sqs-cooldown/verify.sh, which greps its own retry
# lines for the SQS wording.
set +e
REDEPLOY_OUT=$(env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --verbose \
  --yes 2>&1)
REDEPLOY_RC=$?
set -e
printf '%s\n' "${REDEPLOY_OUT}"
REDEPLOY_TXT=$(printf '%s' "${REDEPLOY_OUT}" | sed $'s/\033\[[0-9;]*m//g')

# --- the FATAL fence -------------------------------------------------------
# Exit code AND the positive marker, both: a grep on output alone passes over a
# non-zero exit, and an absence assertion ("no rollback") is true of every
# unrelated failure.
#
# This pair is what a #2116 REGRESSION trips, and it cannot be silently green:
# without the retry the `CreateStateMachine` fails outright and the deploy
# rolls back, so a regression shows up here as a non-zero exit, never as a
# quiet pass. That is what lets the coverage verdict below stay non-fatal.
if [ "${REDEPLOY_RC}" -ne 0 ]; then
  echo "FAIL: the unarmed redeploy exited ${REDEPLOY_RC}, expected 0" >&2
  echo "    If the failure names 'State Machine is being deleted', the #2116" >&2
  echo "    name-cooldown retry regressed -- that is what this phase fences." >&2
  exit 1
fi
if ! grep -q 'Deployment completed successfully' <<<"${REDEPLOY_TXT}"; then
  echo "FAIL: the unarmed redeploy never printed 'Deployment completed successfully'" >&2
  exit 1
fi

# --- the COVERAGE verdict, decided by evidence from the run itself ---------
# `rc == 0` plus the success marker is ALSO what a fully-closed window
# produces, i.e. a confluence point: it cannot tell "rode out the cooldown"
# from "never met it". The retry line can, because it quotes the AWS message
# that only a real cooldown produces. Gate the OK line on it, so a run that
# missed the window reports INCONCLUSIVE rather than claiming coverage it did
# not have.
#
# Anchored on `Retrying ` -- `withRetry`'s own per-attempt line -- rather than
# on the message anywhere in the output. A bare message grep would credit any
# run that merely LOGGED the cooldown text and then succeeded by some other
# route, which is a weaker claim than this comment makes.
#
# Deliberately NON-FATAL: the window is a real-AWS timing property (~23s
# measured), and failing the fixture because AWS was fast that day would make
# it flaky for a reason unrelated to the code under test. The fatal half above
# already catches the regression.
#
# Be honest about what that costs: INCONCLUSIVE is probably the COMMON outcome,
# not the rare one. The bucket poll above can burn up to 200s against a ~23s
# window, so most runs will have missed it before the deploy even starts. And
# nothing here forces a re-run -- no exit code changes, no gate reads this --
# so in practice an INCONCLUSIVE line will be scrolled past. Treat this arm as
# opportunistic evidence that shows up sometimes, NOT as standing coverage; the
# unit tests in tests/unit/deployment/{retryable-errors,retry}.test.ts are what
# actually hold the classifier and the backoff grid in place on every run.
if grep -qE 'Retrying .*(State Machine is being deleted|StateMachineDeleting)' <<<"${REDEPLOY_TXT}"; then
  echo "    OK: COVERED -- the redeploy hit the state-machine name cooldown and"
  echo "        retried through it (issue #2116), with no wait in the fixture"
else
  echo "    INCONCLUSIVE: the redeploy succeeded, but no cooldown retry line"
  echo "        appeared, so the #2116 window had already closed by the time"
  echo "        CreateStateMachine fired (DescribeStateMachine read"
  echo "        '${SM_STATUS}' beforehand). This run PROVES the redeploy works;"
  echo "        it does NOT exercise the cooldown retry. Re-run before reading"
  echo "        this phase as coverage."
fi

# Arm D, idempotency: this redeploy CREATES the custom resources again in a new
# process, which re-checks the bucket. The rule is already there, so it must
# neither write (no "Added" line) nor leave a second copy.
LC_AFTER6="$(lc_read)" || { echo "FAIL: could not read the lifecycle configuration after phase 6" >&2; exit 1; }
LC_COUNT6="$(lc_count "${LC_AFTER6}" "${LC_RULE_ID}")"
if [ "${LC_COUNT6}" != "1" ]; then
  echo "FAIL: after the phase-6 redeploy ${STATE_BUCKET} carries ${LC_COUNT6} ${LC_RULE_ID} rules, expected 1" >&2
  exit 1
fi
if grep -q 'Added the 1-day expiration lifecycle rule' <<<"${REDEPLOY_TXT}"; then
  echo "FAIL: the phase-6 redeploy re-wrote a lifecycle rule that was already present" >&2
  exit 1
fi
# A dropped `present` check would send a PUT S3 refuses (duplicate ID): the
# count above stays 1, so only this warning shows it.
if grep -q 'Could not add the 1-day expiration lifecycle rule' <<<"${REDEPLOY_TXT}"; then
  echo "FAIL: the phase-6 redeploy tried to add a lifecycle rule that was already present" >&2
  exit 1
fi
echo "    OK: the redeploy left exactly one ${LC_RULE_ID} rule and wrote nothing"

echo "cdkd integ probe" | aws s3 cp - "s3://${AUTODELETE_BUCKET}/${AUTODELETE_KEY}" \
  --region "${REGION}" >/dev/null
echo "    OK: rebuilt, and the autoDelete bucket holds an object again"

# --- Phase 7: the CLEAN destroy --------------------------------------------
# The one `/run-integ` may honestly read as "the destroy path works": 0 errors,
# 0 skips, 0 orphans. It is also the only phase that exercises CDK's
# autoDeleteObjects handler end to end against the issue-#1866 StackId.
echo "==> Phase 7: clean destroy (this is the run the integ-destroy gate reads)"
set +e
DESTROY3_OUT=$(node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force 2>&1)
DESTROY3_RC=$?
set -e
printf '%s\n' "${DESTROY3_OUT}"
DESTROY3_TXT=$(printf '%s' "${DESTROY3_OUT}" | sed $'s/\033\[[0-9;]*m//g')

if [ "${DESTROY3_RC}" -ne 0 ]; then
  echo "FAIL: the unarmed destroy exited ${DESTROY3_RC}, expected 0" >&2
  exit 1
fi
if grep -q 'Destroy skipped ' <<<"${DESTROY3_TXT}"; then
  echo "FAIL: the unarmed destroy still skipped something" >&2
  exit 1
fi
echo "    OK: clean destroy, no skips"

# Issue #7208: the destroy deletes the custom resource BEFORE the standalone
# policy on its handler's role. Nothing references that policy, so without the
# delete edge the event-driven destroy starts it at once, beside the custom
# resource. Read from the destroy run's own events, in record order.
EVENTS_JSON=$(node "${LOCAL_DIST}" events "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --stack-region "${REGION}" --format json) || { echo "FAIL: cdkd events failed" >&2; exit 1; }
DESTROY_RUN=$(jq -r '[.runs[] | select(.command == "destroy")][0].runId // empty' <<<"${EVENTS_JSON}")
if [ -z "${DESTROY_RUN}" ]; then
  echo "FAIL: no destroy run in cdkd events" >&2
  exit 1
fi
RUN_EVENTS=$(node "${LOCAL_DIST}" events "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --stack-region "${REGION}" --run "${DESTROY_RUN}" --format json) ||
  { echo "FAIL: cdkd events --run failed" >&2; exit 1; }
CR_DONE=$(jq '[to_entries[] | select(.value.eventType == "RESOURCE_SUCCEEDED" and .value.logicalId == "DeleteRefusalResource") | .key][0] // -1' <<<"${RUN_EVENTS}")
POLICY_START=$(jq '[to_entries[] | select(.value.eventType == "RESOURCE_STARTED" and (.value.logicalId | startswith("DeleteRefusalHandlerExtraGrants"))) | .key][0] // -1' <<<"${RUN_EVENTS}")
# Sentinel: the run must carry both rows, or the order below proves nothing.
if [ "${CR_DONE}" -lt 0 ] || [ "${POLICY_START}" -lt 0 ]; then
  echo "FAIL: the destroy run lacks the custom resource's success (${CR_DONE}) or the policy's start (${POLICY_START})" >&2
  exit 1
fi
if [ "${POLICY_START}" -lt "${CR_DONE}" ]; then
  echo "FAIL: the handler's policy started deleting (event ${POLICY_START}) before the custom resource finished (event ${CR_DONE})" >&2
  exit 1
fi
echo "    OK: the custom resource was deleted before its handler's standalone policy (#7208)"

assert_gone "SSM parameter ${PARAM} still exists after the clean destroy (orphan)" \
  aws ssm get-parameter --region "${REGION}" --name "${PARAM}"
echo "    OK: the handler deleted its managed parameter"

# Issue #1866's own bar. A non-empty bucket cannot be deleted by AWS, so this
# is only true if CDK's autoDeleteObjects handler ran and emptied it — with the
# real StackId in its event.
assert_gone "bucket ${AUTODELETE_BUCKET} still exists after the clean destroy (orphan)" \
  aws s3api head-bucket --bucket "${AUTODELETE_BUCKET}" --region "${REGION}"
echo "    OK: CDK's autoDeleteObjects handler emptied and removed its bucket"

assert_gone "state file s3://${STATE_BUCKET}/${STATE_KEY} still exists after the clean destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state file is gone"

echo ""
echo "=== PASS: custom-resource provider integ (async Provider + #2054 refused delete + its"
echo "          retry on a kept handler (#8756) + #1866 StackId incl. CDK autoDeleteObjects + #2353 lifecycle"
echo "          rule + clean destroy) ==="
