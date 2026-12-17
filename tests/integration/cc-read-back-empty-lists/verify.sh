#!/usr/bin/env bash
# verify.sh -- cdkd Cloud Control update of a V2 CodePipeline whose read model
# holds empty lists the template never declares (issue #8078).
#
# Cloud Control applies an update patch on top of the model its read handler
# returns. A V2 pipeline's model spells the trigger lists the template leaves
# out as `[]` (`GitConfiguration.PullRequest`, `Push[].Branches.Excludes`),
# also for the default trigger AWS adds to a pipeline declaring no
# `Triggers`, and `UpdatePipeline` refuses an empty list, so every update
# failed ("Member must have length greater than or equal to 1"), where
# CloudFormation applies it. cdkd now removes every undeclared empty list /
# string member from the request, for every Cloud Control type.
#
# Phases:
#   1. Deploy `Trig1` (minimal CodeStarSourceConnection trigger) and `NoTrig`
#      (no Triggers), each with `Variables: [{V1: x}]`, over a PENDING
#      CodeStar connection. Assert both are on the Cloud Control route and
#      that each read model holds the empty trigger lists (the premise).
#      Also a Keyspaces table `Tbl` created PROVISIONED 5/5, whose read model
#      holds the WarmThroughput AWS computed from that mode (the premise).
#      Also `DmsSub` / `DocDbSub`, event subscriptions with only SnsTopicArn
#      and `Enabled: false` (issue #8093): assert each read model holds
#      `EventCategories: []` (the premise).
#      Also `JdCont` / `JdEcs`, FARGATE job definitions declaring no platform
#      version (issue #8165): assert each read model holds the AWS-filled
#      `LATEST` (`ContainerProperties.FargatePlatformConfiguration` /
#      `EcsProperties.TaskProperties[0].PlatformVersion`; the premise).
#      Also `AmpApp`, an Amplify app declaring `CustomHeaders` as YAML (issue
#      #8168): assert its read model spells them differently (the premise).
#   2. UPDATE (CDKD_TEST_UPDATE=true): only the variable default x -> y.
#      Assert both pipelines report `y`, keep the trigger (push to main), and
#      the pipeline names are unchanged, and each keeps its empty-value tag
#      (`Value` is required, so the undeclared-empty pass must not remove it). `Tbl` drops its BillingMode: assert
#      Keyspaces reports PAY_PER_REQUEST (the read-back WarmThroughput 5/5 was
#      refused beside it before the fix). `DmsSub` / `DocDbSub` flip
#      `Enabled` to true: assert AWS reports it (before #8128, re-sending the
#      read-back `EventCategories: []` beside the unset SourceType was refused).
#      `JdCont` / `JdEcs` drop `PlatformCapabilities`: assert Batch's latest
#      ACTIVE revision of each is an EC2 one (before #8165's fix the read-back
#      FARGATE platform version rode along and Batch refused it).
#      `AmpApp` changes only `Description`: assert Amplify reports the new one
#      and keeps the headers (before #8168's fix the read-back JSON spelling
#      rode along and UpdateApp refused it as invalid YAML).
#   3. drift --revert: set Trig1's default to `z` out of band, run
#      `cdkd drift --revert`, assert it reports the revert and AWS holds `y`.
#   3b. Amplify (#8168): drop `CustomHeaders` from the template
#      (CDKD_TEST_AMP_STEP=removed, Description d3; AWS keeps the headers),
#      then a Description-only update (CDKD_TEST_AMP_STEP=after, d4). Assert
#      both land and the headers stay (before the fix the read-back JSON rode
#      along on the second and UpdateApp refused it).
#   3a. #8183: edit AmpApp's CustomHeaders out of band (YAML, as the console
#      writes); assert `cdkd drift` exits 1 naming CustomHeaders alone, and
#      `cdkd drift --revert` restores v8168 (before the fix it sent the
#      read-back JSON list and UpdateApp refused it as invalid YAML).
#   3a'. #8183: edit only AmpApp's Description out of band; `drift --revert`
#      lands and the headers stay (CustomHeaders is left out of the request,
#      never re-sent in its read-back spelling).
#   3d. #8485: create `MrKs`, a multi-region keyspace (CDKD_TEST_KS_TAG=a, after
#      every drift phase), then change only its tag (b); the deploy must succeed
#      and the tag land (the re-sent RegionList was refused).
#   3c. #8183: after 3b (CustomHeaders no longer declared, the baseline the
#      read-back JSON), the same edit and revert: the baseline goes wrapped
#      as {"customHeaders": ...}.
#   4. Destroy. Assert the pipelines, the connection and the state are gone.
#
# Required env vars: STATE_BUCKET; AWS_REGION (defaults us-east-1).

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
export AWS_PAGER=""

STACK="CdkdCcReadBackEmptyLists"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/cdkd-8078.XXXXXX")"

CLEANED_UP=0
PRE_RUN=0
cleanup() {
  if [ "${CLEANED_UP:-0}" = "1" ]; then
    return 0
  fi
  CLEANED_UP=1
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  # `state destroy` throws when there is no state, as before any run and after a
  # PASS, so its failure means something only for a state that exists.
  STATE_LEFT=0
  LEFT_BEHIND=""
  if [ -n "${STATE_BUCKET:-}" ]; then
    if STATE_HEAD="$(aws s3api head-object --bucket "${STATE_BUCKET:-}" --key "${STATE_KEY}" 2>&1 >/dev/null)"; then
      STATE_LEFT=1
    elif ! grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<< "${STATE_HEAD}"; then
      STATE_LEFT=1
    fi
  fi
  # The pre-run pass only reports: a state here may be a peer's live run.
  if [ "${STATE_LEFT}" = "1" ] && [ "${PRE_RUN}" = "1" ]; then
    LEFT_BEHIND="${LEFT_BEHIND} state:${STATE_KEY}"
    STATE_LEFT=0
  fi
  if [ "${STATE_LEFT}" = "1" ] && [ -f "${LOCAL_DIST}" ] &&
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1; then
    STATE_LEFT=0
  fi
  # A deploy that failed before state recorded a resource leaves an id
  # nothing here knows: the connection is found by its fixed name, the
  # pipelines and bucket by the stack tag. The account is shared and a peer
  # may be running this fixture, so the pre-run pass only reports a match.
  case "${STACK}" in
    CdkdCcReadBackEmptyLists)
      if CONN_ARNS="$(aws codestar-connections list-connections --region "${REGION}" \
        --query "Connections[?ConnectionName=='${STACK}'].ConnectionArn" --output text 2>&1)"; then
        for arn in ${CONN_ARNS}; do
          [ "${arn}" = "None" ] && continue
          if [ "${PRE_RUN}" = "1" ]; then
            LEFT_BEHIND="${LEFT_BEHIND} connection:${arn}"
          else
            aws codestar-connections delete-connection --connection-arn "${arn}" --region "${REGION}" >/dev/null 2>&1 ||
              echo "WARN: could not delete connection ${arn}" >&2
          fi
        done
      else
        echo "WARN: could not list connections named ${STACK}: ${CONN_ARNS}" >&2
      fi
      # The event subscriptions (#8093) by their stack-prefixed names: the
      # DocumentDB one carries no tags.
      for svc in dms docdb; do
        if SUBS="$(aws "${svc}" describe-event-subscriptions --region "${REGION}" \
          --query 'EventSubscriptionsList[].CustSubscriptionId' --output text 2>&1)"; then
          for sub in ${SUBS}; do
            case "$(printf '%s' "${sub}" | tr '[:upper:]' '[:lower:]')" in
              cdkdccreadbackemptylists-*) ;;
              *) continue ;;
            esac
            if [ "${PRE_RUN}" = "1" ]; then
              LEFT_BEHIND="${LEFT_BEHIND} ${svc}-event-subscription:${sub}"
            elif [ "${svc}" = "dms" ]; then
              aws dms delete-event-subscription --subscription-name "${sub}" --region "${REGION}" >/dev/null 2>&1 ||
                echo "WARN: could not delete DMS event subscription ${sub}" >&2
            else
              aws docdb delete-event-subscription --subscription-name "${sub}" --region "${REGION}" >/dev/null 2>&1 ||
                echo "WARN: could not delete DocumentDB event subscription ${sub}" >&2
            fi
          done
        else
          echo "WARN: could not list ${svc} event subscriptions: ${SUBS}" >&2
        fi
      done
      # The Amplify app (#8168) by its stack-prefixed name.
      if APPS="$(aws amplify list-apps --region "${REGION}" \
        --query "apps[?name=='${STACK}-amp'].appId" --output text 2>&1)"; then
        for app in ${APPS}; do
          [ "${app}" = "None" ] && continue
          if [ "${PRE_RUN}" = "1" ]; then
            LEFT_BEHIND="${LEFT_BEHIND} amplify-app:${app}"
          else
            aws amplify delete-app --app-id "${app}" --region "${REGION}" >/dev/null 2>&1 ||
              echo "WARN: could not delete Amplify app ${app}" >&2
          fi
        done
      else
        echo "WARN: could not list Amplify apps named ${STACK}-amp: ${APPS}" >&2
      fi
      # The IAM roles by their stack-prefixed names (the pipeline role carries
      # no tag): inline / managed policies first, then the role.
      if ROLES="$(aws iam list-roles --query "Roles[?starts_with(RoleName, '${STACK}-')].RoleName" --output text 2>&1)"; then
        for role in ${ROLES}; do
          [ "${role}" = "None" ] && continue
          if [ "${PRE_RUN}" = "1" ]; then
            LEFT_BEHIND="${LEFT_BEHIND} role:${role}"
            continue
          fi
          for pol in $(aws iam list-role-policies --role-name "${role}" --query 'PolicyNames' --output text 2>/dev/null); do
            [ "${pol}" = "None" ] && continue
            aws iam delete-role-policy --role-name "${role}" --policy-name "${pol}" >/dev/null 2>&1 || true
          done
          for arn in $(aws iam list-attached-role-policies --role-name "${role}" --query 'AttachedPolicies[].PolicyArn' --output text 2>/dev/null); do
            [ "${arn}" = "None" ] && continue
            aws iam detach-role-policy --role-name "${role}" --policy-arn "${arn}" >/dev/null 2>&1 || true
          done
          aws iam delete-role --role-name "${role}" >/dev/null 2>&1 ||
            echo "WARN: could not delete role ${role}" >&2
        done
      else
        echo "WARN: could not list roles named ${STACK}-*: ${ROLES}" >&2
      fi
      if TAGGED="$(aws resourcegroupstaggingapi get-resources --region "${REGION}" \
        --tag-filters "Key=cdkd-integ,Values=${STACK}" \
        --query 'ResourceTagMappingList[].ResourceARN' --output text 2>&1)"; then
        for arn in ${TAGGED}; do
          case "${arn}" in
            arn:aws:codepipeline:*)
              if [ "${PRE_RUN}" = "1" ]; then
                LEFT_BEHIND="${LEFT_BEHIND} pipeline:${arn##*:}"
              else
                aws codepipeline delete-pipeline --name "${arn##*:}" --region "${REGION}" >/dev/null 2>&1 ||
                  echo "WARN: could not delete pipeline ${arn##*:}" >&2
              fi
              ;;
            arn:aws:cassandra:*:/keyspace/*/table/*) ;; # goes with its keyspace
            arn:aws:cassandra:*:/keyspace/*)
              ks="${arn#*:/keyspace/}"
              ks="${ks%/}"
              if [ "${PRE_RUN}" = "1" ]; then
                LEFT_BEHIND="${LEFT_BEHIND} keyspace:${ks}"
              else
                aws keyspaces delete-keyspace --keyspace-name "${ks}" --region "${REGION}" >/dev/null 2>&1 ||
                  echo "WARN: could not delete keyspace ${ks}" >&2
              fi
              ;;
            arn:aws:batch:*:job-definition/*)
              # A deregistered revision stays (INACTIVE) with its tags; only an
              # ACTIVE one is a leftover.
              jd_status="$(aws batch describe-job-definitions --job-definitions "${arn}" --region "${REGION}" \
                --query 'jobDefinitions[0].status' --output text 2>&1)" || jd_status="UNKNOWN"
              [ "${jd_status}" = "INACTIVE" ] && continue
              if [ "${PRE_RUN}" = "1" ]; then
                LEFT_BEHIND="${LEFT_BEHIND} job-definition:${arn##*/}"
              else
                aws batch deregister-job-definition --job-definition "${arn}" --region "${REGION}" >/dev/null 2>&1 ||
                  echo "WARN: could not deregister job definition ${arn}" >&2
              fi
              ;;
            arn:aws:sns:*)
              if [ "${PRE_RUN}" = "1" ]; then
                LEFT_BEHIND="${LEFT_BEHIND} topic:${arn}"
              else
                aws sns delete-topic --topic-arn "${arn}" --region "${REGION}" >/dev/null 2>&1 ||
                  echo "WARN: could not delete topic ${arn}" >&2
              fi
              ;;
            arn:aws:s3:::*)
              if [ "${PRE_RUN}" = "1" ]; then
                LEFT_BEHIND="${LEFT_BEHIND} bucket:${arn#arn:aws:s3:::}"
              else
                aws s3 rb "s3://${arn#arn:aws:s3:::}" --force --region "${REGION}" >/dev/null 2>&1 ||
                  echo "WARN: could not delete bucket ${arn#arn:aws:s3:::}" >&2
              fi
              ;;
          esac
        done
      else
        echo "WARN: could not list resources tagged cdkd-integ=${STACK}: ${TAGGED}" >&2
      fi
      ;;
    *)
      echo "WARN: teardown sweep refused: STACK='${STACK}' is not this fixture's" >&2
      ;;
  esac
  if [ "${STATE_LEFT}" = "1" ]; then
    echo "WARN: state destroy failed: s3://${STATE_BUCKET:-}/${STATE_KEY} is kept, and resources of ${STACK} may remain (the pipeline role is untagged)" >&2
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET:-}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  rm -rf "${WORK}"
  set -eu
  if [ -n "${LEFT_BEHIND}" ]; then
    echo "FAIL: ${STACK} resources exist before this run, possibly a peer's live run:${LEFT_BEHIND}" >&2
    exit 1
  fi
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then echo "FAIL: STATE_BUCKET required" >&2; exit 1; fi
if [ ! -f "${LOCAL_DIST}" ]; then echo "FAIL: build dist first (vp run build)" >&2; exit 1; fi

echo "==> Installing fixture deps"
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"
PRE_RUN=1
cleanup
PRE_RUN=0
CLEANED_UP=0
WORK="$(mktemp -d "${TMPDIR:-/tmp}/cdkd-8078.XXXXXX")"

read_state() { # $1 = python expression over `s` (the state fetched into STATE_JSON)
  printf '%s' "${STATE_JSON}" | python3 -c "import json, sys; s = json.load(sys.stdin); print($1)"
}
variable_default() { # $1 = pipeline name; strict, no fallback
  aws codepipeline get-pipeline --name "$1" --region "${REGION}" \
    --query "pipeline.variables[?name=='V1'].defaultValue | [0]" --output text
}
push_includes() { # $1 = pipeline name
  aws codepipeline get-pipeline --name "$1" --region "${REGION}" \
    --query 'pipeline.triggers[0].gitConfiguration.push[0].branches.includes' --output json |
    python3 -c "import json, sys; print(json.load(sys.stdin))"
}

# --- Phase 1: deploy --------------------------------------------------------
echo "==> Phase 1: deploy (V1 = x)"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")"
declare -a NAMES=()
for logical in Trig1 NoTrig; do
  name="$(read_state "s['resources']['${logical}']['physicalId']")"
  route="$(read_state "s['resources']['${logical}'].get('provisionedBy', '')")"
  [ "${route}" = "cc-api" ] ||
    { echo "FAIL: ${logical} provisionedBy='${route}', expected cc-api (the path #8078 is about)" >&2; exit 1; }
  # The premise: the read model holds the empty trigger lists. If AWS stops
  # returning them, this run proves nothing about #8078.
  model="$(aws cloudcontrol get-resource --type-name AWS::CodePipeline::Pipeline --identifier "${name}" \
    --region "${REGION}" --query ResourceDescription.Properties --output text)"
  if ! printf '%s' "${model}" | python3 -c "
import json, sys
m = json.load(sys.stdin)
g = m['Triggers'][0]['GitConfiguration']
sys.exit(0 if g.get('PullRequest') == [] and g['Push'][0]['Branches'].get('Excludes') == [] else 1)
"; then
    echo "FAIL [premise]: ${logical}'s read model no longer holds the empty trigger lists, so this fixture no longer exercises #8078: ${model}" >&2
    exit 1
  fi
  [ "$(variable_default "${name}")" = "x" ] || { echo "FAIL: ${logical} V1 is not x after the create" >&2; exit 1; }
  NAMES+=("${name}")
  echo "    ${logical} (${name}) on the Cloud Control route; its read model holds the empty trigger lists"
done

TABLE_ID="$(read_state "s['resources']['Tbl']['physicalId']")"
KEYSPACE="${TABLE_ID%%|*}"
TABLE="${TABLE_ID##*|}"
[ -n "${KEYSPACE}" ] && [ -n "${TABLE}" ] && [ "${KEYSPACE}" != "${TABLE_ID}" ] ||
  { echo "FAIL: Tbl physicalId '${TABLE_ID}' is not keyspace|table" >&2; exit 1; }
warm="$(aws cloudcontrol get-resource --type-name AWS::Cassandra::Table --identifier "${TABLE_ID}" \
  --region "${REGION}" --query ResourceDescription.Properties --output text |
  python3 -c "import json, sys; w = json.load(sys.stdin).get('WarmThroughput') or {}; print(w.get('ReadUnitsPerSecond'))")"
[ "${warm}" = "5" ] ||
  { echo "FAIL [premise]: Tbl's read model WarmThroughput.ReadUnitsPerSecond is '${warm}', expected 5 (computed from PROVISIONED 5/5)" >&2; exit 1; }
echo "    Tbl (${TABLE_ID}) PROVISIONED; its read model holds WarmThroughput 5/5"

# Event subscriptions with no SourceType / EventCategories (#8093).
DMS_SUB="$(read_state "s['resources']['DmsSub']['physicalId']")"
DOCDB_SUB="$(read_state "s['resources']['DocDbSub']['physicalId']")"
TOPIC_ARN="$(read_state "s['resources']['SubTopic']['physicalId']")"
sub_enabled() { # $1 = dms|docdb, $2 = subscription name; strict, no fallback
  aws "$1" describe-event-subscriptions --subscription-name "$2" --region "${REGION}" \
    --query 'EventSubscriptionsList[0].Enabled' --output text
}
for pair in "AWS::DMS::EventSubscription DmsSub ${DMS_SUB} dms" "AWS::DocDB::EventSubscription DocDbSub ${DOCDB_SUB} docdb"; do
  read -r type logical name svc <<<"${pair}"
  route="$(read_state "s['resources']['${logical}'].get('provisionedBy', '')")"
  [ "${route}" = "cc-api" ] ||
    { echo "FAIL: ${logical} provisionedBy='${route}', expected cc-api (the path #8093 is about)" >&2; exit 1; }
  categories="$(aws cloudcontrol get-resource --type-name "${type}" --identifier "${name}" --region "${REGION}" \
    --query ResourceDescription.Properties --output text |
    python3 -c "import json, sys; print(json.dumps(json.load(sys.stdin).get('EventCategories', 'absent')))")"
  [ "${categories}" = "[]" ] ||
    { echo "FAIL [premise]: ${logical}'s read model EventCategories is ${categories}, expected [], so this fixture no longer exercises #8093" >&2; exit 1; }
  enabled="$(sub_enabled "${svc}" "${name}")"
  [ "${enabled}" = "False" ] ||
    { echo "FAIL: ${logical} Enabled is '${enabled}' after the create, expected False" >&2; exit 1; }
  echo "    ${logical} (${name}) disabled; its read model holds EventCategories: []"
done

# FARGATE job definitions declaring no platform version (#8165).
latest_jd() { # $1 = job definition name; the newest ACTIVE revision as JSON, strict
  aws batch describe-job-definitions --job-definition-name "$1" --status ACTIVE --region "${REGION}" \
    --query 'jobDefinitions' --output json |
    python3 -c "import json, sys; d = json.load(sys.stdin); print(json.dumps(max(d, key=lambda j: j['revision']) if d else None))"
}
for pair in "JdCont ${STACK}-cont" "JdEcs ${STACK}-ecs"; do
  read -r logical name <<<"${pair}"
  route="$(read_state "s['resources']['${logical}'].get('provisionedBy', '')")"
  [ "${route}" = "cc-api" ] ||
    { echo "FAIL: ${logical} provisionedBy='${route}', expected cc-api (the path #8165 is about)" >&2; exit 1; }
  version="$(aws cloudcontrol get-resource --type-name AWS::Batch::JobDefinition --identifier "${name}" --region "${REGION}" \
    --query ResourceDescription.Properties --output text |
    python3 -c "
import json, sys
m = json.load(sys.stdin)
if '${logical}' == 'JdCont':
    print((m.get('ContainerProperties', {}).get('FargatePlatformConfiguration') or {}).get('PlatformVersion'))
else:
    print(m.get('EcsProperties', {}).get('TaskProperties', [{}])[0].get('PlatformVersion'))
")"
  [ "${version}" = "LATEST" ] ||
    { echo "FAIL [premise]: ${logical}'s read model platform version is '${version}', expected the AWS-filled LATEST, so this fixture no longer exercises #8165" >&2; exit 1; }
  echo "    ${logical} (${name}) FARGATE; its read model holds the AWS-filled platform version LATEST"
done

# An Amplify app declaring CustomHeaders as YAML (#8168).
AMP_ARN="$(read_state "s['resources']['AmpApp']['physicalId']")"
AMP_ID="${AMP_ARN##*/}"
route="$(read_state "s['resources']['AmpApp'].get('provisionedBy', '')")"
[ "${route}" = "cc-api" ] ||
  { echo "FAIL: AmpApp provisionedBy='${route}', expected cc-api (the path #8168 is about)" >&2; exit 1; }
read_back="$(aws cloudcontrol get-resource --type-name AWS::Amplify::App --identifier "${AMP_ARN}" --region "${REGION}" \
  --query ResourceDescription.Properties --output text |
  python3 -c "import json, sys; print(json.dumps(json.load(sys.stdin).get('CustomHeaders')))")"
case "${read_back}" in
  '"customHeaders:'*)
    echo "FAIL [premise]: AmpApp's read model spells CustomHeaders as declared (${read_back}), so this fixture no longer exercises #8168" >&2
    exit 1
    ;;
  *X-Cdkd-Test*) ;;
  *)
    echo "FAIL [premise]: AmpApp's read model CustomHeaders is ${read_back}, expected the declared header respelled" >&2
    exit 1
    ;;
esac
echo "    AmpApp (${AMP_ID}) created; its read model respells CustomHeaders: ${read_back}"

ACCOUNT="$(aws sts get-caller-identity --query Account --output text)"

# --- Phase 2: UPDATE --------------------------------------------------------
echo "==> Phase 2: update (V1 x -> y, subscriptions Enabled false -> true, job definitions FARGATE -> EC2, Amplify Description)"
if ! CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes \
  2>&1 | tee "${WORK}/update.log"; then
  { echo "FAIL [#8078/#8093/#8165/#8168]: the update failed (V2 pipelines' variables, the event subscriptions' Enabled flip, the job definitions' PlatformCapabilities removal, the Amplify app's Description)" >&2; exit 1; }
fi

STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")"
i=0
for logical in Trig1 NoTrig; do
  name="${NAMES[$i]}"
  i=$((i + 1))
  after="$(read_state "s['resources']['${logical}']['physicalId']")"
  [ "${after}" = "${name}" ] ||
    { echo "FAIL: ${logical} was replaced across the update ('${name}' -> '${after}')" >&2; exit 1; }
  value="$(variable_default "${name}")"
  [ "${value}" = "y" ] || { echo "FAIL [#8078]: ${logical} V1 is '${value}', expected y" >&2; exit 1; }
  empty_tag="$(aws codepipeline list-tags-for-resource --resource-arn \
    "arn:aws:codepipeline:${REGION}:${ACCOUNT}:${name}" \
    --region "${REGION}" --query "tags[?key=='cdkd-empty'] | length(@)" --output text)"
  [ "${empty_tag}" = "1" ] ||
    { echo "FAIL [#8078]: ${logical} lost its empty-value tag cdkd-empty across the update" >&2; exit 1; }
  includes="$(push_includes "${name}")"
  [ "${includes}" = "['main']" ] ||
    { echo "FAIL: ${logical} trigger push includes ${includes}, expected ['main']" >&2; exit 1; }
  echo "    ${logical} updated in place: V1 = y, trigger kept (push to main)"
done

mode="$(aws keyspaces get-table --keyspace-name "${KEYSPACE}" --table-name "${TABLE}" --region "${REGION}" \
  --query capacitySpecification.throughputMode --output text)"
[ "${mode}" = "PAY_PER_REQUEST" ] ||
  { echo "FAIL [#8078]: Tbl throughputMode is '${mode}' after BillingMode was removed, expected PAY_PER_REQUEST" >&2; exit 1; }
echo "    Tbl now PAY_PER_REQUEST"

for pair in "DmsSub ${DMS_SUB} dms" "DocDbSub ${DOCDB_SUB} docdb"; do
  read -r logical name svc <<<"${pair}"
  enabled="$(sub_enabled "${svc}" "${name}")"
  [ "${enabled}" = "True" ] ||
    { echo "FAIL [#8093]: ${logical} Enabled is '${enabled}' after the update, expected True" >&2; exit 1; }
  echo "    ${logical} enabled in place"
done

for pair in "JdCont ${STACK}-cont" "JdEcs ${STACK}-ecs"; do
  read -r logical name <<<"${pair}"
  if ! latest_jd "${name}" | python3 -c "
import json, sys
j = json.load(sys.stdin)
ok = j is not None and 'FARGATE' not in (j.get('platformCapabilities') or []) \
    and not (j.get('containerProperties') or {}).get('fargatePlatformConfiguration') \
    and not any(t.get('platformVersion') for t in ((j.get('ecsProperties') or {}).get('taskProperties') or []))
sys.exit(0 if ok else 1)
"; then
    echo "FAIL [#8165]: ${logical}'s latest ACTIVE revision is not an EC2 one after PlatformCapabilities was removed: $(latest_jd "${name}")" >&2
    exit 1
  fi
  echo "    ${logical} now an EC2 revision"
done

amp="$(aws amplify get-app --app-id "${AMP_ID}" --region "${REGION}" --query app --output json)"
amp_description="$(printf '%s' "${amp}" | python3 -c "import json, sys; print(json.load(sys.stdin).get('description'))")"
[ "${amp_description}" = "cdkd-8168-d2" ] ||
  { echo "FAIL [#8168]: AmpApp description is '${amp_description}' after the update, expected cdkd-8168-d2" >&2; exit 1; }
printf '%s' "${amp}" | python3 -c "import json, sys; sys.exit(0 if 'X-Cdkd-Test' in (json.load(sys.stdin).get('customHeaders') or '') else 1)" ||
  { echo "FAIL [#8168]: AmpApp lost its custom headers across the update: ${amp}" >&2; exit 1; }
# The measured row sends the declared YAML up front: the refusal-driven
# re-send (the class net) must not have been needed.
if grep -q "re-sending it once with the template's values" "${WORK}/update.log"; then
  echo "FAIL [#8168]: AmpApp's update was refused and re-sent; the measured row should have sent the declared CustomHeaders up front" >&2
  exit 1
fi
echo "    AmpApp updated in place: description cdkd-8168-d2, custom headers kept"

# --- Phase 3: drift --revert ------------------------------------------------
echo "==> Phase 3: drift --revert of an out-of-band V1 change on Trig1"
TRIG1="${NAMES[0]}"
aws codepipeline get-pipeline --name "${TRIG1}" --region "${REGION}" --query pipeline --output json |
  python3 -c "
import json, sys
p = json.load(sys.stdin)
for v in p['variables']:
    if v['name'] == 'V1':
        v['defaultValue'] = 'z'
print(json.dumps({'pipeline': p}))
" > "${WORK}/oob.json"
aws codepipeline update-pipeline --cli-input-json "file://${WORK}/oob.json" --region "${REGION}" >/dev/null
[ "$(variable_default "${TRIG1}")" = "z" ] || { echo "FAIL: the out-of-band change did not land" >&2; exit 1; }
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --revert --yes \
  > "${WORK}/revert.log" 2>&1 || { echo "FAIL [#8078]: drift --revert failed. Tail:" >&2; tail -20 "${WORK}/revert.log" >&2; exit 1; }
# cdkd's own summary line (src/cli/commands/drift*), naming the revert.
if ! grep -qE '(^|[^0-9])1 reverted' "${WORK}/revert.log"; then
  echo "FAIL: drift --revert did not report the revert. Tail:" >&2
  tail -20 "${WORK}/revert.log" >&2
  exit 1
fi
value="$(variable_default "${TRIG1}")"
[ "${value}" = "y" ] || { echo "FAIL [#8078]: after drift --revert Trig1 V1 is '${value}', expected y" >&2; exit 1; }
echo "    drift --revert restored V1 = y"

# --- #8183: drift / drift --revert of an out-of-band CustomHeaders edit ------
# Amplify throttles header updates ("Rate exceeded for updates to custom
# headers. Please wait a few minutes"), so the out-of-band write and the
# revert each retry on that text alone.
amp_headers_oob() { # $1 = header value to write out of band
  local i out
  for i in 1 2 3 4 5 6; do
    if out="$(aws amplify update-app --app-id "${AMP_ID}" --region "${REGION}" --custom-headers \
      "customHeaders:
  - pattern: '**'
    headers:
      - key: X-Cdkd-Test
        value: $1
" 2>&1 >/dev/null)"; then return 0; fi
    grep -qF "Rate exceeded" <<<"${out}" || { echo "FAIL: out-of-band UpdateApp failed: ${out}" >&2; exit 1; }
    sleep 60
  done
  echo "FAIL: out-of-band UpdateApp still throttled: ${out}" >&2
  exit 1
}
amp_header_value() {
  aws amplify get-app --app-id "${AMP_ID}" --region "${REGION}" --query app.customHeaders --output text |
    python3 -c "import json, sys; print(json.loads(sys.stdin.read())[0]['headers'][0]['value'])"
}
# $1 = arm label. `cdkd drift` reads state, never synths, so no template env.
amp_drift_revert() {
  local label="$1" rc=0 i
  amp_headers_oob "oob-8183"
  [ "$(amp_header_value)" = "oob-8183" ] || { echo "FAIL [#8183 ${label}]: the out-of-band header edit did not land" >&2; exit 1; }
  node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json \
    > "${WORK}/amp-drift-${label}.json" 2> "${WORK}/amp-drift-${label}.log" || rc=$?
  [ "${rc}" = "1" ] || { echo "FAIL [#8183 ${label}]: drift exited ${rc} after an out-of-band header edit, expected 1. Tail:" >&2; tail -20 "${WORK}/amp-drift-${label}.log" >&2; exit 1; }
  python3 -c "
import json, sys
text = open(sys.argv[1]).read()
rows = [d for s in json.loads(text[text.index('['):]) for d in s['drifted'] if d['logicalId'] == 'AmpApp']
sys.exit(0 if rows and [c['path'] for c in rows[0]['changes']] == ['CustomHeaders'] else 1)
" "${WORK}/amp-drift-${label}.json" ||
    { echo "FAIL [#8183 ${label}]: drift did not report AmpApp's CustomHeaders alone" >&2; cat "${WORK}/amp-drift-${label}.json" >&2; exit 1; }
  for i in 1 2 3; do
    rc=0
    node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --revert --yes \
      > "${WORK}/amp-revert-${label}.log" 2>&1 || rc=$?
    [ "${rc}" = "0" ] && break
    grep -qF "Rate exceeded" "${WORK}/amp-revert-${label}.log" || break
    sleep 120
  done
  # Before the fix: AWS's own refusal of the read-back JSON list.
  if grep -qF "top level must be key value pairs" "${WORK}/amp-revert-${label}.log"; then
    echo "FAIL [#8183 ${label}]: drift --revert sent the read-back JSON CustomHeaders and UpdateApp refused it" >&2
    tail -20 "${WORK}/amp-revert-${label}.log" >&2
    exit 1
  fi
  [ "${rc}" = "0" ] && grep -qE '(^|[^0-9])1 reverted' "${WORK}/amp-revert-${label}.log" ||
    { echo "FAIL [#8183 ${label}]: drift --revert exited ${rc} or did not report 1 revert. Tail:" >&2; tail -20 "${WORK}/amp-revert-${label}.log" >&2; exit 1; }
  local value
  value="$(amp_header_value)"
  [ "${value}" = "v8168" ] || { echo "FAIL [#8183 ${label}]: after drift --revert the header is '${value}', expected v8168" >&2; exit 1; }
  echo "    AmpApp (${label}): drift reported the header edit, drift --revert restored v8168"
}

echo "==> Phase 3a: AmpApp CustomHeaders edited out of band, then drift --revert (#8183, declared)"
amp_drift_revert declared
echo "==> Phase 3a': AmpApp Description edited out of band, then drift --revert (#8183, sibling key)"
aws amplify update-app --app-id "${AMP_ID}" --region "${REGION}" --description "oob-8183" >/dev/null
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --revert --yes \
  > "${WORK}/amp-revert-sibling.log" 2>&1 || {
  echo "FAIL [#8183 sibling]: drift --revert of AmpApp's Description failed (CustomHeaders rode along in its read-back spelling, or was sent declared and read back as unapplied). Tail:" >&2
  tail -20 "${WORK}/amp-revert-sibling.log" >&2
  exit 1
}
grep -qE '(^|[^0-9])1 reverted' "${WORK}/amp-revert-sibling.log" ||
  { echo "FAIL [#8183 sibling]: drift --revert did not report 1 revert. Tail:" >&2; tail -20 "${WORK}/amp-revert-sibling.log" >&2; exit 1; }
amp_desc="$(aws amplify get-app --app-id "${AMP_ID}" --region "${REGION}" --query app.description --output text)"
[ "${amp_desc}" = "cdkd-8168-d2" ] || { echo "FAIL [#8183 sibling]: AmpApp description is '${amp_desc}' after the revert, expected cdkd-8168-d2" >&2; exit 1; }
[ "$(amp_header_value)" = "v8168" ] || { echo "FAIL [#8183 sibling]: AmpApp's header changed across a Description-only revert" >&2; exit 1; }
echo "    AmpApp: a Description-only drift --revert landed, headers kept"


# --- Phase 3b: Amplify CustomHeaders removed, then a later update ----------
echo "==> Phase 3b: AmpApp drops CustomHeaders (d3), then a Description-only update (d4)"
amp_check() { # $1 = expected description; no capture: a failed get-app fails the pipe
  if ! aws amplify get-app --app-id "${AMP_ID}" --region "${REGION}" --query app --output json |
    python3 -c "
import json, sys
a = json.load(sys.stdin)
ok = a.get('description') == '$1' and 'X-Cdkd-Test' in (a.get('customHeaders') or '')
if not ok:
    print(json.dumps(a), file=sys.stderr)
sys.exit(0 if ok else 1)
"; then
    echo "FAIL [#8168]: AmpApp expected description $1 with its headers kept (get-app failed, or the app above differs)" >&2
    exit 1
  fi
}
CDKD_TEST_UPDATE=true CDKD_TEST_AMP_STEP=removed node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes ||
  { echo "FAIL [#8168]: removing AmpApp's CustomHeaders failed" >&2; exit 1; }
amp_check cdkd-8168-d3
CDKD_TEST_UPDATE=true CDKD_TEST_AMP_STEP=after node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes ||
  { echo "FAIL [#8168]: AmpApp's Description-only update after CustomHeaders left the template failed (the read-back JSON rode along)" >&2; exit 1; }
amp_check cdkd-8168-d4
echo "    AmpApp updated after CustomHeaders left the template; AWS kept the headers"
echo "==> Phase 3c: AmpApp CustomHeaders (no longer declared) edited out of band, then drift --revert (#8183, wrapped baseline)"
amp_drift_revert undeclared

# --- Phase 3d: a multi-region keyspace's tags-only update ------------------
# go-to-k/cdkd#8485. Before the fix every update of MrKs re-sent the unchanged
# RegionList and Keyspaces refused it ("No new replication region provided.").
echo "==> Phase 3d: create MrKs (multi-region keyspace, tag a), then tag a -> b only"
CDKD_TEST_UPDATE=true CDKD_TEST_AMP_STEP=after CDKD_TEST_KS_TAG=a node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes ||
  { echo "FAIL: creating MrKs failed" >&2; exit 1; }
STATE_JSON="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - --region "${REGION}")" ||
  { echo "FAIL: could not read the state record before Phase 3d" >&2; exit 1; }
MR_KS="$(read_state "s['resources']['MrKs']['physicalId']")"
[ -n "${MR_KS}" ] || { echo "FAIL: no MrKs physicalId in state" >&2; exit 1; }
if ! MR_REGIONS=$(aws keyspaces get-keyspace --keyspace-name "${MR_KS}" --region "${REGION}" \
  --query 'length(replicationRegions)' --output text); then
  echo "FAIL: could not read ${MR_KS}" >&2; exit 1
fi
[ "${MR_REGIONS}" = "2" ] ||
  { echo "FAIL: ${MR_KS} is not multi-region (${MR_REGIONS} regions): Phase 3d proves nothing" >&2; exit 1; }
CDKD_TEST_UPDATE=true CDKD_TEST_AMP_STEP=after CDKD_TEST_KS_TAG=b node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes ||
  { echo "FAIL [#8485]: MrKs's tags-only update failed (the unchanged RegionList was re-sent and refused)" >&2; exit 1; }
if ! MR_ARN=$(aws keyspaces get-keyspace --keyspace-name "${MR_KS}" --region "${REGION}" \
  --query 'resourceArn' --output text); then
  echo "FAIL: could not read ${MR_KS} after Phase 3d" >&2; exit 1
fi
if ! MR_TAG=$(aws keyspaces list-tags-for-resource --resource-arn "${MR_ARN}" --region "${REGION}" \
  --query "tags[?key=='cdkd-8485'].value | [0]" --output text); then
  echo "FAIL: could not read ${MR_KS}'s tags" >&2; exit 1
fi
[ "${MR_TAG}" = "b" ] ||
  { echo "FAIL [#8485]: MrKs's tag change never reached AWS (cdkd-8485=${MR_TAG})" >&2; exit 1; }
echo "    MrKs tag b landed; the multi-region keyspace updated"

# --- Phase 4: destroy -------------------------------------------------------
echo "==> Phase 4: destroy"
CONN_ARN="$(read_state "s['resources']['Conn']['physicalId']")"
PIPELINE_ROLE="$(read_state "s['resources']['PipelineRole']['physicalId']")"
EXEC_ROLE="$(read_state "s['resources']['JdExecRole']['physicalId']")"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

for name in "${NAMES[@]}"; do
  assert_gone "pipeline ${name} still exists after destroy" \
    aws codepipeline get-pipeline --name "${name}" --region "${REGION}"
done
assert_gone "table ${TABLE_ID} still exists after destroy" \
  aws keyspaces get-table --keyspace-name "${KEYSPACE}" --table-name "${TABLE}" --region "${REGION}"
assert_gone "keyspace ${KEYSPACE} still exists after destroy" \
  aws keyspaces get-keyspace --keyspace-name "${KEYSPACE}" --region "${REGION}"
assert_gone "keyspace ${MR_KS} still exists after destroy" \
  aws keyspaces get-keyspace --keyspace-name "${MR_KS}" --region "${REGION}"
assert_gone "DMS event subscription ${DMS_SUB} still exists after destroy" \
  aws dms describe-event-subscriptions --subscription-name "${DMS_SUB}" --region "${REGION}"
assert_gone "DocumentDB event subscription ${DOCDB_SUB} still exists after destroy" \
  aws docdb describe-event-subscriptions --subscription-name "${DOCDB_SUB}" --region "${REGION}"
assert_gone "topic ${TOPIC_ARN} still exists after destroy" \
  aws sns get-topic-attributes --topic-arn "${TOPIC_ARN}" --region "${REGION}"
for role in "${PIPELINE_ROLE}" "${EXEC_ROLE}"; do
  assert_gone "role ${role} still exists after destroy" aws iam get-role --role-name "${role}"
done
assert_gone "connection ${CONN_ARN} still exists after destroy" \
  aws codestar-connections get-connection --connection-arn "${CONN_ARN}" --region "${REGION}"
for name in "${STACK}-cont" "${STACK}-ecs"; do
  [ "$(latest_jd "${name}")" = "null" ] ||
    { echo "FAIL: job definition ${name} still has an ACTIVE revision after destroy" >&2; exit 1; }
done
assert_gone "Amplify app ${AMP_ID} still exists after destroy" \
  aws amplify get-app --app-id "${AMP_ID}" --region "${REGION}"
assert_gone "state file ${STATE_KEY} still exists after destroy" \
  aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"

cleanup
trap - EXIT INT TERM
echo "[verify] PASS -- V2 CodePipelines with read-back empty trigger lists, event subscriptions with read-back empty EventCategories and FARGATE job definitions with a read-back platform version and an Amplify app with read-back respelled CustomHeaders updated, destroy left nothing"
