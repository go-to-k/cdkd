#!/usr/bin/env bash
# verify.sh — cdkd ECS Service UPDATE-props integ test (issues #975 + #5004 +
# #1165 + #1861).
#
# Exercises four silent-drop classes on an SDK-routed `AWS::ECS::Service`
# create/update path:
#
#   #975  (add-on-update):  a CHANGE to EnableECSManagedTags / PropagateTags
#         must reach AWS. Before the #975 fix ECSProvider.updateService() never
#         mapped them into UpdateServiceCommand, so cdkd diff detected the
#         change, deploy went green, state recorded the NEW value, but AWS kept
#         the OLD one.
#   #5004 (retain-on-removal): a PlatformVersion / HealthCheckGracePeriodSeconds
#         DROPPED from the template keeps its live value, as CloudFormation does
#         (real CFn A/B). #1160 had reset them; that was a parity bug.
#   #1165 (nested-object casing): a CFn PascalCase nested object
#         (DeploymentConfiguration) must be converted to the SDK's camelCase
#         input shape. Before the #1165 fix ECSProvider passed the block raw,
#         so the SDK read absent keys and silently dropped the whole value on
#         create AND update -> AWS applied the defaults.
#   #1167 (readCurrentState reverse-map): the READ side must map those nested
#         objects back from SDK camelCase to CFn PascalCase so `cdkd drift`
#         does not phantom-drift when the baseline falls back to the template
#         `properties` (PascalCase). Phase 1b asserts the deploy-time
#         observedProperties baseline (captured FROM readCurrentState) carries
#         the nested RuntimePlatform in CFn PascalCase.
#   #1170 (Service readCurrentState accepts the ARN physicalId): the Service
#         physicalId `createService` stores is the service ARN, but
#         readCurrentStateService only understood the composite
#         `<clusterArn>|<serviceName>` form and returned undefined for the ARN,
#         so every cdkd-created Service read back as drift-unknown and NO
#         observedProperties were captured for it. Phase 1c asserts the
#         Service's deploy-time observedProperties ARE captured (proving the
#         ARN-form read works) AND carry DeploymentConfiguration in CFn
#         PascalCase.
#   #1169 (ContainerDefinitions reverse-map): readCurrentStateTaskDefinition
#         surfaced the whole ContainerDefinitions array as raw SDK camelCase,
#         while the drift baseline is CFn PascalCase, so `cdkd drift`
#         phantom-drifted the TaskDefinition on ContainerDefinitions (the drift
#         comparator compares arrays wholesale via deepEqual). Phase 1d asserts
#         the deploy-time observedProperties.ContainerDefinitions is PascalCase
#         (free-form log-driver option keys preserved, AWS-defaulted empties
#         normalized), and Phase 1e runs a real `cdkd drift` asserting NO
#         ContainerDefinitions drift.
#   #1173 (ContainerDefinition sub-field silent-drop): convertContainerDefinitions
#         never mapped RestartPolicy (+ RepositoryCredentials / FirelensConfiguration
#         / ResourceRequirements / SystemControls / ...), so they were silently
#         dropped on RegisterTaskDefinition. Phase 1f sets RestartPolicy via the
#         L1 escape hatch and asserts it (a) reached AWS and (b) round-tripped
#         into observedProperties in CFn PascalCase.
#   #609  (Service property backfill): AvailabilityZoneRebalancing /
#         DeploymentController / Monitoring / ForceNewDeployment were
#         SDK-unwired properties that flipped the Service to the CC-API route. Phase 1g
#         asserts AvailabilityZoneRebalancing=DISABLED on AWS + the
#         observedProperties read-back (incl. the DeploymentController
#         {Type: ECS} fallback for the documented DescribeServices omission).
#   #1160 (removal parity, CloudFormation A/B): phase 2 drops
#         AvailabilityZoneRebalancing (CloudFormation keeps DISABLED) and
#         Monitoring (CloudFormation resets the service revision to
#         {metricConfigurations: []}); Monitoring is read from the latest
#         service deployment's target revision. Phase 2b
#         bumps ONLY the ForceNewDeployment nonce and asserts a fresh rollout
#         (deployments[0].id changed). Phase 2c is the #1861 never-declared
#         arm. NOT exercised live (unit-pinned; see
#         README "Not exercised live"): PlacementStrategies (EC2 launch type),
#         VpcLatticeConfigurations, DeploymentController CODE_DEPLOY, Role.
#   #1861 (member-level reset-on-removal): the #1160 class ONE LEVEL DOWN.
#         Dropping an OPTIONAL member of a still-declared
#         DeploymentCircuitBreaker (ResetOnHealthyTask, ThresholdConfiguration)
#         is a removal CloudFormation applies — it resets the member to the AWS
#         default — while UpdateService RETAINS the live value, so before the
#         #1861 fix cdkd was too STICKY and diverged silently. Note this does
#         NOT generalize: removing the WHOLE DeploymentConfiguration resets
#         nothing under either engine (#1805), and the LinearConfiguration /
#         CanaryConfiguration / hook TimeoutConfiguration siblings are parity
#         because the API itself default-fills there (#1806/#1848). Phases 2
#         and 2c cover the two polarities.
#
# The Service in this fixture is deliberately plain (no
# ServiceConnectConfiguration / VolumeConfigurations) so it stays on cdkd's
# SDK provider path — the sibling `ecs-fargate` fixture's Service routes via
# Cloud Control and would NOT exercise the updateService() code path these
# fixes touch.
#
#   Phase 1 (base):   enableECSManagedTags == false, propagateTags == NONE;
#                     PlatformVersion == 1.4.0, grace == 30; circuit-breaker
#                     resetOnHealthyTask == false + thresholdConfiguration ==
#                     {COUNT, 7} — declared NON-DEFAULT on purpose, so the
#                     phase-2 reset assertion can discriminate (#1861).
#   Phase 2 (update): CDKD_TEST_UPDATE=true flips enableECSManagedTags == true,
#                     propagateTags == TASK_DEFINITION (#975) AND drops
#                     PlatformVersion / grace -> assert the #975 changes reach
#                     AWS AND the removals are RETAINED (1.4.0 / 30, #5004). Also
#                     DROPS the two optional circuit-breaker members from a
#                     still-declared block -> assert AWS shows the defaults
#                     (#1861 removal arm). Drops AvailabilityZoneRebalancing
#                     (retained DISABLED) and Monitoring (reset to an empty
#                     metric list) (#1160).
#   Phase 2b:         ForceNewDeployment nonce bump only -> fresh rollout
#                     (deployments[0].id changed) (#609).
#   Phase 2c:         set the two optional circuit-breaker members OUT OF BAND,
#                     then flip DeploymentCircuitBreaker.Rollback via cdkd ->
#                     assert the flip applied AND the out-of-band values
#                     SURVIVED (#1861 never-declared arm — the one that
#                     discriminates the removal rule from "re-serialize the
#                     struct whenever its declared content changed").
#   Phase 2d/2e:      #5571 — add a running, breaker-guarded BreakerSvc and
#                     assert the DEFAULT deploy waited for its steady state;
#                     then move it to a health-check-failing task definition
#                     and assert the default deploy FAILS with the
#                     circuit-breaker verdict and both rollbacks leave it on
#                     the phase-2d task definition.
#   Phase 2f-2l:      #7711 — StrategySvc moves from the FARGATE launch type
#                     to a capacity provider strategy, then changes a Weight
#                     and drops a Base and a Weight; drift --revert and the
#                     automatic rollback each restore a strategy. ECS refuses
#                     every one of these unless UpdateService forces a new
#                     deployment. 2k-2l: the record loses the strategy (kept
#                     live) and a different one is declared; cdkd sends it
#                     unforced and resends it forced on the refusal.
#   Phase 3:          destroy; assert the state file is gone.
#
# Required env vars:
#   STATE_BUCKET — cdkd state bucket (e.g. cdkd-state-{accountId})
#   AWS_REGION   — defaults to us-east-1

set -euo pipefail

# --- #1160: Monitoring has no DescribeServices member; the latest service
# deployment's target revision carries it. Prints compact JSON, or the bare
# word MISSING on any failed AWS call, unparseable reply or absent member, and
# always returns 0, so the caller's exact-string assert prints its FAIL line.
# One page of up to 100 (the API maximum) covers this fixture's few deployments.
revision_monitoring() {
  local deployments rev revisions monitoring
  if ! deployments="$(aws ecs list-service-deployments --cluster "${CLUSTER_NAME}" --service "${SERVICE_NAME}" --region "${REGION}" --max-results 100 --output json 2>/dev/null)"; then
    echo "MISSING"
    return 0
  fi
  if ! rev="$(printf '%s' "${deployments}" | jq -r '.serviceDeployments | sort_by(.createdAt) | last | .targetServiceRevisionArn // empty')" || [ -z "${rev}" ]; then
    echo "MISSING"
    return 0
  fi
  if ! revisions="$(aws ecs describe-service-revisions --service-revision-arns "${rev}" --region "${REGION}" --output json 2>/dev/null)"; then
    echo "MISSING"
    return 0
  fi
  if ! monitoring="$(printf '%s' "${revisions}" | jq -c '.serviceRevisions[0].monitoring // empty')" || [ -z "${monitoring}" ]; then
    echo "MISSING"
    return 0
  fi
  printf '%s\n' "${monitoring}"
}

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

STACK="EcsServiceUpdatePropsStack"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -x "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --yes --state-bucket "${STATE_BUCKET:-}" --region "${REGION}"
    rc=$?
  else
    rc=0
  fi
  if [ -n "${STATE_BUCKET:-}" ] && [ "${rc}" = "0" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
  fi
  # Sweep the container log group (created by the fixture with
  # RemovalPolicy.DESTROY, but a partial run may orphan it) plus any
  # /aws/ecs auto-created group to keep the leftover-resources gate clean.
  aws logs describe-log-groups --region "${REGION}" \
    --log-group-name-prefix "/aws/ecs/cdkd-ecs-svc-update-props" \
    --query 'logGroups[].logGroupName' --output text 2>/dev/null | tr '\t' '\n' | while read -r lg; do
    [ -n "${lg}" ] && aws logs delete-log-group --log-group-name "${lg}" --region "${REGION}" >/dev/null 2>&1 || true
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

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  npm install
fi

echo "==> Pre-run cleanup"
cleanup

# --- Phase 1: deploy (base) -------------------------------------------
echo "==> Phase 1: deploy with the local binary (base: managed-tags off, propagate NONE)"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - 2>/dev/null)
if [ -z "${STATE}" ]; then
  echo "FAIL: no state file at s3://${STATE_BUCKET}/${STATE_KEY} after deploy" >&2
  exit 1
fi

CLUSTER_NAME=$(echo "${STATE}" | jq -r '.outputs.ClusterName // empty')
SERVICE_NAME=$(echo "${STATE}" | jq -r '.outputs.ServiceName // empty')
if [ -z "${CLUSTER_NAME}" ] || [ -z "${SERVICE_NAME}" ]; then
  echo "FAIL: ClusterName / ServiceName missing from state outputs" >&2
  echo "${STATE}" | jq '.outputs'
  exit 1
fi
echo "    cluster=${CLUSTER_NAME} service=${SERVICE_NAME}"

# Confirm the Service is SDK-routed (provisionedBy != 'cc-api'). If it
# somehow routed to Cloud Control the test would pass for the wrong reason
# (CC forwards the full property map), so guard against silent test-rot.
SVC_ROUTING=$(echo "${STATE}" | jq -r '
  [.resources[] | select(.resourceType == "AWS::ECS::Service") | (.provisionedBy // "sdk")] | first // "missing"')
if [ "${SVC_ROUTING}" = "cc-api" ]; then
  echo "FAIL: ECS Service routed via Cloud Control (provisionedBy=cc-api) — this fixture must stay SDK-routed to exercise updateService() (#975). Test would pass for the wrong reason." >&2
  exit 1
fi
echo "    OK: ECS Service is SDK-routed (provisionedBy=${SVC_ROUTING})"

# Base assertion: managed tags off, propagate NONE.
BASE_MANAGED=$(aws ecs describe-services \
  --cluster "${CLUSTER_NAME}" --services "${SERVICE_NAME}" --region "${REGION}" \
  --query 'services[0].enableECSManagedTags' --output json 2>/dev/null)
BASE_PROPAGATE=$(aws ecs describe-services \
  --cluster "${CLUSTER_NAME}" --services "${SERVICE_NAME}" --region "${REGION}" \
  --query 'services[0].propagateTags' --output text 2>/dev/null)

if [ "${BASE_MANAGED}" != "false" ]; then
  echo "FAIL: base enableECSManagedTags is '${BASE_MANAGED}', expected 'false'" >&2
  exit 1
fi
# AWS reports the "no propagation" state as either NONE or (older API) an
# absent value surfaced as None by the CLI.
case "${BASE_PROPAGATE}" in
  NONE|None|"") ;;
  *)
    echo "FAIL: base propagateTags is '${BASE_PROPAGATE}', expected NONE/None" >&2
    exit 1
    ;;
esac
echo "    OK: base state on AWS is enableECSManagedTags=false, propagateTags=${BASE_PROPAGATE}"

# Base assertion for the #5004 retained-on-removal fields: PlatformVersion / grace period
# were SET by the phase-1 template (via L1 override).
BASE_PLATFORM=$(aws ecs describe-services \
  --cluster "${CLUSTER_NAME}" --services "${SERVICE_NAME}" --region "${REGION}" \
  --query 'services[0].platformVersion' --output text 2>/dev/null)
BASE_GRACE=$(aws ecs describe-services \
  --cluster "${CLUSTER_NAME}" --services "${SERVICE_NAME}" --region "${REGION}" \
  --query 'services[0].healthCheckGracePeriodSeconds' --output json 2>/dev/null)

if [ "${BASE_PLATFORM}" != "1.4.0" ]; then
  echo "FAIL: base platformVersion is '${BASE_PLATFORM}', expected '1.4.0'" >&2
  exit 1
fi
if [ "${BASE_GRACE}" != "30" ]; then
  echo "FAIL: base healthCheckGracePeriodSeconds is '${BASE_GRACE}', expected '30'" >&2
  exit 1
fi
echo "    OK: base #5004 retained-on-removal fields on AWS are platformVersion=1.4.0, grace=30"

# Base assertion for issue #1165 (nested-object casing): the custom
# DeploymentConfiguration set by phase 1 (MaximumPercent 150 /
# MinimumHealthyPercent 50 / DeploymentCircuitBreaker Enable) must have reached
# AWS. Before the fix the raw PascalCase block was dropped and AWS applied the
# defaults (200 / 100 / circuit-breaker off).
BASE_MAXPCT=$(aws ecs describe-services \
  --cluster "${CLUSTER_NAME}" --services "${SERVICE_NAME}" --region "${REGION}" \
  --query 'services[0].deploymentConfiguration.maximumPercent' --output text 2>/dev/null)
BASE_MINPCT=$(aws ecs describe-services \
  --cluster "${CLUSTER_NAME}" --services "${SERVICE_NAME}" --region "${REGION}" \
  --query 'services[0].deploymentConfiguration.minimumHealthyPercent' --output text 2>/dev/null)
BASE_CB_ENABLE=$(aws ecs describe-services \
  --cluster "${CLUSTER_NAME}" --services "${SERVICE_NAME}" --region "${REGION}" \
  --query 'services[0].deploymentConfiguration.deploymentCircuitBreaker.enable' --output json 2>/dev/null)

if [ "${BASE_MAXPCT}" != "150" ]; then
  echo "FAIL: base deploymentConfiguration.maximumPercent is '${BASE_MAXPCT}', expected '150' (#1165 DeploymentConfiguration casing silent-drop NOT closed)" >&2
  aws ecs describe-services --cluster "${CLUSTER_NAME}" --services "${SERVICE_NAME}" --region "${REGION}" \
    --query 'services[0].deploymentConfiguration' | jq .
  exit 1
fi
if [ "${BASE_MINPCT}" != "50" ]; then
  echo "FAIL: base deploymentConfiguration.minimumHealthyPercent is '${BASE_MINPCT}', expected '50' (#1165 casing silent-drop NOT closed)" >&2
  exit 1
fi
if [ "${BASE_CB_ENABLE}" != "true" ]; then
  echo "FAIL: base deploymentConfiguration.deploymentCircuitBreaker.enable is '${BASE_CB_ENABLE}', expected 'true' (#1165 nested casing silent-drop NOT closed)" >&2
  exit 1
fi
echo "    OK: base #1165 DeploymentConfiguration on AWS is maximumPercent=150, minimumHealthyPercent=50, circuitBreaker.enable=true"

# Base assertion for go-to-k/cdkd#7685: phase 1 attaches DeploymentAlarm and
# enables it, so the phase-2 detach assertion cannot pass on a service that
# never carried the alarm.
DEPLOYMENT_ALARM_NAME=$(echo "${STATE}" | jq -r '.outputs.DeploymentAlarmName // empty')
if [ -z "${DEPLOYMENT_ALARM_NAME}" ]; then
  echo "FAIL: DeploymentAlarmName missing from state outputs (#7685)" >&2
  exit 1
fi
BASE_ALARMS=$(aws ecs describe-services \
  --cluster "${CLUSTER_NAME}" --services "${SERVICE_NAME}" --region "${REGION}" \
  --query 'services[0].deploymentConfiguration.alarms' --output json 2>/dev/null | jq -c '{alarmNames, enable, rollback}')
if [ "${BASE_ALARMS}" != "{\"alarmNames\":[\"${DEPLOYMENT_ALARM_NAME}\"],\"enable\":true,\"rollback\":false}" ]; then
  echo "FAIL: base deploymentConfiguration.alarms is '${BASE_ALARMS}', expected ${DEPLOYMENT_ALARM_NAME} attached and enabled (#7685 baseline never landed, so the phase-2 detach assertion would be vacuous)" >&2
  exit 1
fi
echo "    OK: base deploymentConfiguration.alarms attaches ${DEPLOYMENT_ALARM_NAME}, enabled (#7685 baseline)"

# Base assertion for issue #1861 (member-level removal reset): phase 1 declares
# the two OPTIONAL DeploymentCircuitBreaker members with NON-DEFAULT values, so
# the phase-2 reset assertion below can discriminate. If this baseline were the
# AWS defaults, phase 2 would pass whether or not the reset happened.
BASE_CB_RESET=$(aws ecs describe-services \
  --cluster "${CLUSTER_NAME}" --services "${SERVICE_NAME}" --region "${REGION}" \
  --query 'services[0].deploymentConfiguration.deploymentCircuitBreaker.resetOnHealthyTask' --output json 2>/dev/null)
BASE_CB_TH_TYPE=$(aws ecs describe-services \
  --cluster "${CLUSTER_NAME}" --services "${SERVICE_NAME}" --region "${REGION}" \
  --query 'services[0].deploymentConfiguration.deploymentCircuitBreaker.thresholdConfiguration.type' --output json 2>/dev/null | tr -d '"')
# `--output json` (like the boolean sibling above), NOT `--output text`: if
# botocore models `value` as a double the CLI prints `7.0` and a CORRECT run
# would fail a string compare against `7`. The numeric compare below is the
# second half of that guard, and it also keeps a JSON `null` (the member absent)
# from being read as the string `None`.
BASE_CB_TH_VALUE=$(aws ecs describe-services \
  --cluster "${CLUSTER_NAME}" --services "${SERVICE_NAME}" --region "${REGION}" \
  --query 'services[0].deploymentConfiguration.deploymentCircuitBreaker.thresholdConfiguration.value' --output json 2>/dev/null)

if [ "${BASE_CB_RESET}" != "false" ]; then
  echo "FAIL: base deploymentCircuitBreaker.resetOnHealthyTask is '${BASE_CB_RESET}', expected 'false' (#1861 baseline never landed, so the phase-2 reset assertion would be vacuous)" >&2
  aws ecs describe-services --cluster "${CLUSTER_NAME}" --services "${SERVICE_NAME}" --region "${REGION}" \
    --query 'services[0].deploymentConfiguration.deploymentCircuitBreaker' | jq .
  exit 1
fi
if [ "${BASE_CB_TH_TYPE}" != "COUNT" ] || [ "$(printf '%s' "${BASE_CB_TH_VALUE}" | awk '{print ($1 == 7) ? "y" : "n"}')" != "y" ]; then
  echo "FAIL: base deploymentCircuitBreaker.thresholdConfiguration is '${BASE_CB_TH_TYPE}/${BASE_CB_TH_VALUE}', expected 'COUNT/7' (#1861 baseline never landed, so the phase-2 reset assertion would be vacuous)" >&2
  exit 1
fi
echo "    OK: base #1861 circuit-breaker optional members on AWS are resetOnHealthyTask=false, thresholdConfiguration={COUNT,7} (non-default baseline in place)"

# Base assertion for issue #609: AvailabilityZoneRebalancing=DISABLED (set via
# the L1 escape hatch; non-default, so the #1160 phase-2 keep assertion is not
# vacuous) must have reached AWS — before the backfill the property was a
# SDK-unwired property that flipped the Service to the CC-API route.
BASE_AZ_REBALANCING=$(aws ecs describe-services \
  --cluster "${CLUSTER_NAME}" --services "${SERVICE_NAME}" --region "${REGION}" \
  --query 'services[0].availabilityZoneRebalancing' --output text 2>/dev/null)
if [ "${BASE_AZ_REBALANCING}" != "DISABLED" ]; then
  echo "FAIL: base availabilityZoneRebalancing is '${BASE_AZ_REBALANCING}', expected 'DISABLED' (#609 AvailabilityZoneRebalancing silent-drop NOT closed)" >&2
  exit 1
fi
# DeploymentController: the SDK API doc says DescribeServices may omit the
# field for services on the default ECS controller, so 'ECS' and an absent
# value ('None') are BOTH acceptable here — the strong assert is on the
# deploy-time observedProperties in Phase 1g (the reader's {Type: ECS}
# fallback). Anything else (e.g. CODE_DEPLOY) is a real failure.
BASE_CONTROLLER=$(aws ecs describe-services \
  --cluster "${CLUSTER_NAME}" --services "${SERVICE_NAME}" --region "${REGION}" \
  --query 'services[0].deploymentController.type' --output text 2>/dev/null)
case "${BASE_CONTROLLER}" in
  ECS|None|"") ;;
  *)
    echo "FAIL: base deploymentController.type is '${BASE_CONTROLLER}', expected 'ECS' (or the documented DescribeServices omission)" >&2
    exit 1
    ;;
esac
echo "    OK: base #609 fields on AWS are availabilityZoneRebalancing=DISABLED, deploymentController.type=${BASE_CONTROLLER}"

# Base assertion for #1160: the phase-1 Monitoring (20s CPUUtilization) reached
# the service revision, so the phase-2 reset assertion can discriminate.
BASE_MONITORING=$(revision_monitoring)
if [ "${BASE_MONITORING}" != '{"metricConfigurations":[{"metricNames":["CPUUtilization"],"resolutionSeconds":20}]}' ]; then
  echo "FAIL: base service-revision monitoring is '${BASE_MONITORING}', expected 20s CPUUtilization (#1160 baseline never landed, so the phase-2 reset assertion would be vacuous)" >&2
  exit 1
fi
echo "    OK: base service-revision monitoring is 20s CPUUtilization (#1160 baseline in place)"

# Base assertion for issue #1165 on the TaskDefinition: RuntimePlatform
# (ARM64 / Graviton) and EphemeralStorage (SizeInGiB) are nested CFn PascalCase
# objects that were passed raw into RegisterTaskDefinition's camelCase slots and
# silently dropped before the fix (task would register as the default X86_64 /
# default ephemeral storage). Read them back via describe-task-definition.
TASKDEF_ARN=$(aws ecs describe-services \
  --cluster "${CLUSTER_NAME}" --services "${SERVICE_NAME}" --region "${REGION}" \
  --query 'services[0].taskDefinition' --output text 2>/dev/null)
if [ -z "${TASKDEF_ARN}" ] || [ "${TASKDEF_ARN}" = "None" ]; then
  echo "FAIL: could not resolve task definition ARN from the service" >&2
  exit 1
fi
BASE_CPU_ARCH=$(aws ecs describe-task-definition \
  --task-definition "${TASKDEF_ARN}" --region "${REGION}" \
  --query 'taskDefinition.runtimePlatform.cpuArchitecture' --output text 2>/dev/null)
BASE_EPHEMERAL=$(aws ecs describe-task-definition \
  --task-definition "${TASKDEF_ARN}" --region "${REGION}" \
  --query 'taskDefinition.ephemeralStorage.sizeInGiB' --output text 2>/dev/null)

if [ "${BASE_CPU_ARCH}" != "ARM64" ]; then
  echo "FAIL: task definition runtimePlatform.cpuArchitecture is '${BASE_CPU_ARCH}', expected 'ARM64' (#1165 RuntimePlatform casing silent-drop NOT closed)" >&2
  aws ecs describe-task-definition --task-definition "${TASKDEF_ARN}" --region "${REGION}" \
    --query 'taskDefinition.{runtimePlatform:runtimePlatform,ephemeralStorage:ephemeralStorage}' | jq .
  exit 1
fi
if [ "${BASE_EPHEMERAL}" != "30" ]; then
  echo "FAIL: task definition ephemeralStorage.sizeInGiB is '${BASE_EPHEMERAL}', expected '30' (#1165 EphemeralStorage casing silent-drop NOT closed)" >&2
  exit 1
fi
# Container-level nested object: LinuxParameters.InitProcessEnabled (dropped raw
# before the #1165 fix -> the container would register without initProcessEnabled).
BASE_INIT_PROCESS=$(aws ecs describe-task-definition \
  --task-definition "${TASKDEF_ARN}" --region "${REGION}" \
  --query 'taskDefinition.containerDefinitions[0].linuxParameters.initProcessEnabled' --output json 2>/dev/null)
if [ "${BASE_INIT_PROCESS}" != "true" ]; then
  echo "FAIL: container linuxParameters.initProcessEnabled is '${BASE_INIT_PROCESS}', expected 'true' (#1165 LinuxParameters casing silent-drop NOT closed)" >&2
  aws ecs describe-task-definition --task-definition "${TASKDEF_ARN}" --region "${REGION}" \
    --query 'taskDefinition.containerDefinitions[0].linuxParameters' | jq .
  exit 1
fi
echo "    OK: base #1165 TaskDefinition on AWS is runtimePlatform.cpuArchitecture=ARM64, ephemeralStorage.sizeInGiB=30, linuxParameters.initProcessEnabled=true"

# --- Phase 1b: observedProperties captured in CFn PascalCase (issue #1167) --
# `observedProperties` (the drift baseline) is captured FROM readCurrentState at
# deploy time. #1167 makes readCurrentState reverse-map the nested objects from
# SDK camelCase back to CFn PascalCase, so the captured RuntimePlatform must use
# the PascalCase key `RuntimePlatform.CpuArchitecture`. Before #1167 the read
# side emitted camelCase (`runtimePlatform.cpuArchitecture`), so the PascalCase
# lookup below would be MISSING — a robust, whole-stack-drift-free check that
# readCurrentState round-trips the nested casing against real AWS.
#
# (Phase 1c proves the Service side reads back (#1170); Phase 1d + 1e prove the
# TaskDefinition ContainerDefinitions reverse-map (#1169). Phase 1e runs a real
# `cdkd drift` and asserts it reports NO ContainerDefinitions drift — before
# #1169 readCurrentState surfaced ContainerDefinitions as raw SDK camelCase,
# which the drift comparator (wholesale array deepEqual) phantom-drifted against
# the PascalCase baseline.)
echo "==> Phase 1b: assert deploy-time observedProperties captured RuntimePlatform in CFn PascalCase (#1167 readCurrentState reverse-map)"
OBS_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)
OBS_CPU_ARCH=$(echo "${OBS_STATE}" | jq -r '[.resources[] | select(.resourceType=="AWS::ECS::TaskDefinition") | .observedProperties.RuntimePlatform.CpuArchitecture] | first // "MISSING"')
OBS_EPHEMERAL=$(echo "${OBS_STATE}" | jq -r '[.resources[] | select(.resourceType=="AWS::ECS::TaskDefinition") | .observedProperties.EphemeralStorage.SizeInGiB] | first // "MISSING"')

if [ "${OBS_CPU_ARCH}" != "ARM64" ]; then
  echo "FAIL: TaskDefinition observedProperties.RuntimePlatform.CpuArchitecture is '${OBS_CPU_ARCH}', expected 'ARM64' (#1167 readCurrentState did NOT reverse-map RuntimePlatform to CFn PascalCase)" >&2
  echo "${OBS_STATE}" | jq '[.resources[] | select(.resourceType=="AWS::ECS::TaskDefinition") | .observedProperties.RuntimePlatform] | first'
  exit 1
fi
# EphemeralStorage was already PascalCase before #1167 (the one already-correct
# field); asserting it guards against a regression in the reverse-map pass.
if [ "${OBS_EPHEMERAL}" != "30" ]; then
  echo "FAIL: TaskDefinition observedProperties.EphemeralStorage.SizeInGiB is '${OBS_EPHEMERAL}', expected '30'" >&2
  exit 1
fi
echo "    OK: deploy-time observedProperties captured RuntimePlatform.CpuArchitecture=ARM64 + EphemeralStorage.SizeInGiB=30 in CFn PascalCase (#1167 readCurrentState reverse-map verified against real AWS)"

# --- Phase 1c: Service observedProperties captured via ARN-form physicalId ----
# #1170: `createService` stores the service ARN as the physicalId, but
# `readCurrentStateService` only understood the composite
# `<clusterArn>|<serviceName>` form and returned undefined for the ARN. That
# made `cdkd drift` report every cdkd-created Service as drift-unknown AND meant
# NO observedProperties were captured for the Service at deploy time. After the
# fix the ARN-form read works, so the Service's observedProperties are present.
# We assert a nested field (DeploymentConfiguration.MaximumPercent = 150, set in
# phase 1) so the check also confirms the #1167 nested reverse-map ran on the
# Service read path. Before #1170 the whole `observedProperties` object would be
# absent for the Service, so this lookup would be MISSING.
echo "==> Phase 1c: assert Service observedProperties captured via ARN-form physicalId (#1170)"
OBS_SVC_MAXPCT=$(echo "${OBS_STATE}" | jq -r '[.resources[] | select(.resourceType=="AWS::ECS::Service") | .observedProperties.DeploymentConfiguration.MaximumPercent] | first // "MISSING"')
if [ "${OBS_SVC_MAXPCT}" != "150" ]; then
  echo "FAIL: Service observedProperties.DeploymentConfiguration.MaximumPercent is '${OBS_SVC_MAXPCT}', expected '150' (#1170 readCurrentStateService did NOT read back the ARN-form physicalId, so no observedProperties were captured for the Service)" >&2
  echo "${OBS_STATE}" | jq '[.resources[] | select(.resourceType=="AWS::ECS::Service") | {physicalId, hasObserved: (.observedProperties != null)}] | first'
  exit 1
fi
echo "    OK: Service observedProperties captured (DeploymentConfiguration.MaximumPercent=150) — ARN-form readCurrentState verified against real AWS (#1170)"

# --- Phase 1d: TaskDefinition observedProperties.ContainerDefinitions PascalCase (#1169) --
# #1169: readCurrentStateTaskDefinition surfaced the whole ContainerDefinitions
# array as RAW SDK camelCase (`result['ContainerDefinitions'] =
# td.containerDefinitions`), while the drift baseline is CFn PascalCase. Since
# observedProperties is captured FROM readCurrentState, the deploy-time snapshot
# must now carry PascalCase container keys (`Name` / `Image` /
# `LogConfiguration.LogDriver` / `LinuxParameters.InitProcessEnabled`). Before
# the fix these PascalCase lookups would be MISSING (the keys were camelCase).
echo "==> Phase 1d: assert deploy-time observedProperties.ContainerDefinitions in CFn PascalCase (#1169 reverse-map)"
CD_JQ='[.resources[] | select(.resourceType=="AWS::ECS::TaskDefinition") | .observedProperties.ContainerDefinitions[0]] | first'
OBS_CD_NAME=$(echo "${OBS_STATE}" | jq -r "${CD_JQ}.Name // \"MISSING\"")
OBS_CD_LOGDRIVER=$(echo "${OBS_STATE}" | jq -r "${CD_JQ}.LogConfiguration.LogDriver // \"MISSING\"")
OBS_CD_INITPROC=$(echo "${OBS_STATE}" | jq -r "${CD_JQ}.LinuxParameters.InitProcessEnabled // \"MISSING\"")
# The free-form awslogs option keys must be preserved verbatim (NOT case-flipped).
OBS_CD_AWSLOGS_GROUP=$(echo "${OBS_STATE}" | jq -r "${CD_JQ}.LogConfiguration.Options.\"awslogs-group\" // \"MISSING\"")
# camelCase leak guard: the lowercase `name` key must NOT be present.
OBS_CD_CAMEL_NAME=$(echo "${OBS_STATE}" | jq -r "${CD_JQ} | has(\"name\")")

if [ "${OBS_CD_NAME}" != "AppContainer" ]; then
  echo "FAIL: TaskDefinition observedProperties.ContainerDefinitions[0].Name is '${OBS_CD_NAME}', expected 'AppContainer' (#1169 readCurrentState did NOT reverse-map ContainerDefinitions to CFn PascalCase)" >&2
  echo "${OBS_STATE}" | jq "${CD_JQ}"
  exit 1
fi
if [ "${OBS_CD_LOGDRIVER}" != "awslogs" ]; then
  echo "FAIL: TaskDefinition observedProperties.ContainerDefinitions[0].LogConfiguration.LogDriver is '${OBS_CD_LOGDRIVER}', expected 'awslogs' (#1169 reverse-map)" >&2
  exit 1
fi
if [ "${OBS_CD_INITPROC}" != "true" ]; then
  echo "FAIL: TaskDefinition observedProperties.ContainerDefinitions[0].LinuxParameters.InitProcessEnabled is '${OBS_CD_INITPROC}', expected 'true' (#1169 reverse-map of nested LinuxParameters)" >&2
  exit 1
fi
if [ "${OBS_CD_AWSLOGS_GROUP}" = "MISSING" ]; then
  echo "FAIL: TaskDefinition observedProperties.ContainerDefinitions[0].LogConfiguration.Options.awslogs-group is MISSING (#1169 must preserve free-form log-driver option keys verbatim)" >&2
  echo "${OBS_STATE}" | jq "${CD_JQ}.LogConfiguration"
  exit 1
fi
if [ "${OBS_CD_CAMEL_NAME}" = "true" ]; then
  echo "FAIL: TaskDefinition observedProperties.ContainerDefinitions[0] carries a camelCase 'name' key (#1169 reverse-map leaked SDK camelCase)" >&2
  exit 1
fi
echo "    OK: observedProperties.ContainerDefinitions[0] captured in CFn PascalCase (Name/LogDriver/InitProcessEnabled), free-form awslogs option keys preserved, no camelCase leak (#1169)"

# --- Phase 1e: `cdkd drift` reports NO ContainerDefinitions drift (#1169) --
# End-to-end proof against real AWS: with the reverse-map + AWS-defaulted-empty
# normalization, a `cdkd drift` right after deploy must not phantom-drift the
# TaskDefinition on ContainerDefinitions. drift is state-driven (no synth) and
# exits 1 if ANY resource drifts, so we capture the exit code and grep the
# report for the specific symptom rather than gating on the whole-stack result
# (unrelated CC-API drift on other resources must not fail this check).
echo "==> Phase 1e: assert 'cdkd drift' reports NO ContainerDefinitions drift on the TaskDefinition (#1169)"
set +e
DRIFT_OUT=$(node "${LOCAL_DIST}" drift "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" 2>&1)
DRIFT_RC=$?
set -e
# rc 0 = no drift, 1 = drift detected; rc 2 = command error (must not pass vacuously).
if [ "${DRIFT_RC}" != "0" ] && [ "${DRIFT_RC}" != "1" ]; then
  echo "FAIL: 'cdkd drift' exited ${DRIFT_RC} (command error, not a drift result) — cannot conclude anything about ContainerDefinitions" >&2
  echo "${DRIFT_OUT}" | tail -20
  exit 1
fi
if grep -q "ContainerDefinitions" <<<"${DRIFT_OUT}"; then
  echo "FAIL: 'cdkd drift' reported ContainerDefinitions drift on the TaskDefinition (#1169 reverse-map did NOT round-trip against real AWS)" >&2
  echo "${DRIFT_OUT}" | grep -B2 -A8 "ContainerDefinitions" | head -40
  exit 1
fi
# #609: the new Service members must not phantom-drift either — the readable
# ones (AvailabilityZoneRebalancing / DeploymentController) via the reverse
# map, the unreadable ones (Monitoring / ForceNewDeployment) via
# getDriftUnknownPaths.
if grep -qE "AvailabilityZoneRebalancing|DeploymentController|Monitoring|ForceNewDeployment" <<<"${DRIFT_OUT}"; then
  echo "FAIL: 'cdkd drift' reported phantom drift on a #609 Service member (read-back / getDriftUnknownPaths NOT working against real AWS)" >&2
  echo "${DRIFT_OUT}" | grep -B2 -A8 -E "AvailabilityZoneRebalancing|DeploymentController|Monitoring|ForceNewDeployment" | head -40
  exit 1
fi
echo "    OK: 'cdkd drift' (rc=${DRIFT_RC}) reports NO ContainerDefinitions drift and NO phantom drift on the #609 Service members — reverse-map + normalization round-trip verified against real AWS (#1169 / #609)"

# --- Phase 1f: RestartPolicy container sub-field write + read round-trip (#1173) --
# #1173: convertContainerDefinitions never mapped RestartPolicy (and 11 other
# container sub-fields), so they were silently dropped on RegisterTaskDefinition.
# The fixture sets RestartPolicy via the L1 escape hatch. Assert (a) AWS actually
# registered it (describe-task-definition) — before the fix it would be absent —
# AND (b) the deploy-time observedProperties captured it back in CFn PascalCase
# (the #1173 read-side reverse-map).
echo "==> Phase 1f: assert RestartPolicy reached AWS + round-tripped into observedProperties (#1173)"
AWS_RESTART_ENABLED=$(aws ecs describe-task-definition \
  --task-definition "${TASKDEF_ARN}" --region "${REGION}" \
  --query 'taskDefinition.containerDefinitions[0].restartPolicy.enabled' --output text 2>/dev/null)
if [ "${AWS_RESTART_ENABLED}" != "True" ]; then
  echo "FAIL: task definition containerDefinitions[0].restartPolicy.enabled is '${AWS_RESTART_ENABLED}', expected 'True' (#1173 RestartPolicy silently dropped on RegisterTaskDefinition)" >&2
  aws ecs describe-task-definition --task-definition "${TASKDEF_ARN}" --region "${REGION}" \
    --query 'taskDefinition.containerDefinitions[0].restartPolicy' | jq .
  exit 1
fi
OBS_CD_RESTART=$(echo "${OBS_STATE}" | jq -r '[.resources[] | select(.resourceType=="AWS::ECS::TaskDefinition") | .observedProperties.ContainerDefinitions[0].RestartPolicy.Enabled] | first // "MISSING"')
if [ "${OBS_CD_RESTART}" != "true" ]; then
  echo "FAIL: TaskDefinition observedProperties.ContainerDefinitions[0].RestartPolicy.Enabled is '${OBS_CD_RESTART}', expected 'true' (#1173 read-side reverse-map did NOT surface RestartPolicy in CFn PascalCase)" >&2
  echo "${OBS_STATE}" | jq '[.resources[] | select(.resourceType=="AWS::ECS::TaskDefinition") | .observedProperties.ContainerDefinitions[0]] | first'
  exit 1
fi
echo "    OK: RestartPolicy registered on AWS (enabled=True) AND captured in observedProperties as CFn PascalCase RestartPolicy.Enabled=true (#1173 write + read round-trip verified against real AWS)"

# --- Phase 1g: #609 Service read-back into observedProperties -------------
# The reader must (a) surface AvailabilityZoneRebalancing verbatim from
# DescribeServices and (b) emit DeploymentController {Type: ECS} EVEN IF
# DescribeServices omits the field for the default ECS controller (the
# documented omission) — otherwise a template that sets the explicit default
# would phantom-drift as "removed" on every run.
echo "==> Phase 1g: assert #609 Service members captured into observedProperties"
OBS_SVC_AZ=$(echo "${OBS_STATE}" | jq -r '[.resources[] | select(.resourceType=="AWS::ECS::Service") | .observedProperties.AvailabilityZoneRebalancing] | first // "MISSING"')
OBS_SVC_CONTROLLER=$(echo "${OBS_STATE}" | jq -r '[.resources[] | select(.resourceType=="AWS::ECS::Service") | .observedProperties.DeploymentController.Type] | first // "MISSING"')
if [ "${OBS_SVC_AZ}" != "DISABLED" ]; then
  echo "FAIL: Service observedProperties.AvailabilityZoneRebalancing is '${OBS_SVC_AZ}', expected 'DISABLED' (#609 read-back did NOT surface the member)" >&2
  echo "${OBS_STATE}" | jq '[.resources[] | select(.resourceType=="AWS::ECS::Service") | .observedProperties] | first | keys'
  exit 1
fi
if [ "${OBS_SVC_CONTROLLER}" != "ECS" ]; then
  echo "FAIL: Service observedProperties.DeploymentController.Type is '${OBS_SVC_CONTROLLER}', expected 'ECS' (#609 read-back {Type: ECS} fallback for the documented DescribeServices omission NOT working)" >&2
  exit 1
fi
echo "    OK: observedProperties captured AvailabilityZoneRebalancing=DISABLED + DeploymentController.Type=ECS (#609 read-back verified against real AWS)"

# --- Phase 1h: NetworkConfiguration: {} is refused before any call (go-to-k/cdkd#7880) --
# The phase-1 template with the service's AwsvpcConfiguration deleted, leaving
# `NetworkConfiguration: {}`. ECS answers "AwsVpcConfig cannot be null", so
# CloudFormation refuses the update; a pre-fix cdkd dropped the struct, exited
# 0 with the live subnets kept, and recorded `{}`.
echo "==> Phase 1h: a deploy leaving NetworkConfiguration {} must be refused, live and state unchanged (#7880)"
CDKD_TEST_UPDATE=empty-network node "${LOCAL_DIST}" synth --region "${REGION}" >/dev/null
EMPTY_NET_PREMISE=$(jq -c '[.Resources[] | select(.Type == "AWS::ECS::Service") | .Properties.NetworkConfiguration] | first' "cdk.out/${STACK}.template.json")
if [ "${EMPTY_NET_PREMISE}" != "{}" ]; then
  echo "FAIL: #7880 premise: the empty-network template's NetworkConfiguration is '${EMPTY_NET_PREMISE}', expected {}" >&2
  exit 1
fi
NET_BEFORE=$(aws ecs describe-services --cluster "${CLUSTER_NAME}" --services "${SERVICE_NAME}" --region "${REGION}" \
  --query 'services[0].networkConfiguration.awsvpcConfiguration.subnets' --output json | jq -c 'sort')
if [ "${NET_BEFORE}" = "null" ] || [ "${NET_BEFORE}" = "[]" ]; then
  echo "FAIL: #7880 baseline: the service has no awsvpc subnets ('${NET_BEFORE}'), so the unchanged check would be vacuous" >&2
  exit 1
fi
EMPTY_NET_OUT_FILE=$(mktemp)
CDKD_TEST_UPDATE=empty-network node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes >"${EMPTY_NET_OUT_FILE}" 2>&1 && EMPTY_NET_RC=0 || EMPTY_NET_RC=$?
EMPTY_NET_OUT=$(cat "${EMPTY_NET_OUT_FILE}")
rm -f "${EMPTY_NET_OUT_FILE}"
if [ "${EMPTY_NET_RC}" = "0" ]; then
  echo "FAIL: a deploy leaving NetworkConfiguration {} exited 0; CloudFormation refuses it (#7880)" >&2
  printf '%s\n' "${EMPTY_NET_OUT}" | tail -40 >&2
  exit 1
fi
if ! printf '%s\n' "${EMPTY_NET_OUT}" | grep -qF 'NetworkConfiguration is empty: it declares none of AwsvpcConfiguration'; then
  echo "FAIL: the deploy failed (rc=${EMPTY_NET_RC}) without the #7880 refusal:" >&2
  printf '%s\n' "${EMPTY_NET_OUT}" | tail -40 >&2
  exit 1
fi
NET_AFTER=$(aws ecs describe-services --cluster "${CLUSTER_NAME}" --services "${SERVICE_NAME}" --region "${REGION}" \
  --query 'services[0].networkConfiguration.awsvpcConfiguration.subnets' --output json | jq -c 'sort')
if [ "${NET_AFTER}" != "${NET_BEFORE}" ]; then
  echo "FAIL: the refused deploy changed the live subnets ('${NET_BEFORE}' -> '${NET_AFTER}')" >&2
  exit 1
fi
EMPTY_NET_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)
EMPTY_NET_RECORD=$(printf '%s' "${EMPTY_NET_STATE}" | jq -r '[.resources[] | select(.resourceType == "AWS::ECS::Service") | .properties.NetworkConfiguration | has("AwsvpcConfiguration")] | map(tostring) | join(",")')
if [ "${EMPTY_NET_RECORD}" != "true" ]; then
  echo "FAIL: after the refused deploy the service record's NetworkConfiguration has AwsvpcConfiguration '${EMPTY_NET_RECORD}', expected 'true' (state must not record {})" >&2
  exit 1
fi
echo "    OK: NetworkConfiguration {} refused before any call; live subnets and the state record unchanged (#7880)"

# --- Phase 2: UPDATE pass (issue #975 add-on-update + #5004 retain-on-removal) --
echo "==> Phase 2: redeploy with CDKD_TEST_UPDATE=true (flip EnableECSManagedTags + PropagateTags; DROP PlatformVersion / grace)"
# go-to-k/cdkd#7685 premise: the phase-2 template keeps DeploymentConfiguration
# but declares no Alarms, so the deploy below reaches update() as a removal.
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" synth --region "${REGION}" >/dev/null
ALARMS_DECLARED=$(jq -r '[.Resources[] | select(.Type == "AWS::ECS::Service") | .Properties.DeploymentConfiguration | if type == "object" then (has("Alarms") | tostring) else "no-block" end] | join(",")' "cdk.out/${STACK}.template.json")
if [ "${ALARMS_DECLARED}" != "false" ]; then
  echo "FAIL: #7685 premise: the phase-2 service's DeploymentConfiguration declares Alarms or no block ('${ALARMS_DECLARED}', expected 'false')" >&2
  exit 1
fi
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

AFTER_MANAGED=$(aws ecs describe-services \
  --cluster "${CLUSTER_NAME}" --services "${SERVICE_NAME}" --region "${REGION}" \
  --query 'services[0].enableECSManagedTags' --output json 2>/dev/null)
AFTER_PROPAGATE=$(aws ecs describe-services \
  --cluster "${CLUSTER_NAME}" --services "${SERVICE_NAME}" --region "${REGION}" \
  --query 'services[0].propagateTags' --output text 2>/dev/null)

if [ "${AFTER_MANAGED}" != "true" ]; then
  echo "FAIL: after update, enableECSManagedTags is '${AFTER_MANAGED}', expected 'true' (#975 EnableECSManagedTags silent-drop NOT closed)" >&2
  aws ecs describe-services --cluster "${CLUSTER_NAME}" --services "${SERVICE_NAME}" --region "${REGION}" \
    --query 'services[0].{enableECSManagedTags:enableECSManagedTags,propagateTags:propagateTags}' | jq .
  exit 1
fi
if [ "${AFTER_PROPAGATE}" != "TASK_DEFINITION" ]; then
  echo "FAIL: after update, propagateTags is '${AFTER_PROPAGATE}', expected 'TASK_DEFINITION' (#975 PropagateTags silent-drop NOT closed)" >&2
  aws ecs describe-services --cluster "${CLUSTER_NAME}" --services "${SERVICE_NAME}" --region "${REGION}" \
    --query 'services[0].{enableECSManagedTags:enableECSManagedTags,propagateTags:propagateTags}' | jq .
  exit 1
fi
echo "    OK: after update, AWS shows enableECSManagedTags=true, propagateTags=TASK_DEFINITION (#975 silent-drop CLOSED)"

# #5004: CloudFormation KEEPS PlatformVersion / HealthCheckGracePeriodSeconds
# when they are removed from the template (real CFn A/B), so the removed fields
# must be RETAINED at the phase-1 values (asserted live at baseline above).
AFTER_PLATFORM=$(aws ecs describe-services \
  --cluster "${CLUSTER_NAME}" --services "${SERVICE_NAME}" --region "${REGION}" \
  --query 'services[0].platformVersion' --output text 2>/dev/null)
AFTER_GRACE=$(aws ecs describe-services \
  --cluster "${CLUSTER_NAME}" --services "${SERVICE_NAME}" --region "${REGION}" \
  --query 'services[0].healthCheckGracePeriodSeconds' --output json 2>/dev/null)

if [ "${AFTER_PLATFORM}" != "1.4.0" ]; then
  echo "FAIL: after removal, platformVersion is '${AFTER_PLATFORM}', expected the retained '1.4.0' (#5004: CloudFormation keeps it)" >&2
  exit 1
fi
if [ "${AFTER_GRACE}" != "30" ]; then
  echo "FAIL: after removal, healthCheckGracePeriodSeconds is '${AFTER_GRACE}', expected the retained '30' (#5004: CloudFormation keeps it)" >&2
  exit 1
fi
echo "    OK: after removal, AWS retained platformVersion=1.4.0, grace=30 (#5004 CloudFormation parity)"

# #1160: a real CloudFormation A/B showed CloudFormation KEEPS a removed
# AvailabilityZoneRebalancing (DISABLED stayed DISABLED, not the ENABLED schema
# default) and RESETS a removed Monitoring to {metricConfigurations: []}.
AFTER_AZ_REBALANCING=$(aws ecs describe-services \
  --cluster "${CLUSTER_NAME}" --services "${SERVICE_NAME}" --region "${REGION}" \
  --query 'services[0].availabilityZoneRebalancing' --output text 2>/dev/null)
if [ "${AFTER_AZ_REBALANCING}" != "DISABLED" ]; then
  echo "FAIL: after removal, availabilityZoneRebalancing is '${AFTER_AZ_REBALANCING}', expected the retained 'DISABLED' (#1160: CloudFormation keeps it)" >&2
  exit 1
fi
AFTER_MONITORING=$(revision_monitoring)
if [ "${AFTER_MONITORING}" != '{"metricConfigurations":[]}' ]; then
  echo "FAIL: after removal, service-revision monitoring is '${AFTER_MONITORING}', expected {\"metricConfigurations\":[]} (#1160: CloudFormation resets it; a 20s value means cdkd kept the stale phase-1 monitoring)" >&2
  exit 1
fi
echo "    OK: after removal, AWS retained availabilityZoneRebalancing=DISABLED and reset monitoring to an empty metric list (#1160 CloudFormation parity)"

# #1165 update SET path: phase 2 CHANGED the DeploymentConfiguration to a new
# custom shape (MaximumPercent 175 / MinimumHealthyPercent 25 /
# DeploymentCircuitBreaker Rollback off). Assert the changed nested values
# reached AWS through updateService() (they would be dropped if the block were
# still passed raw).
AFTER_MAXPCT=$(aws ecs describe-services \
  --cluster "${CLUSTER_NAME}" --services "${SERVICE_NAME}" --region "${REGION}" \
  --query 'services[0].deploymentConfiguration.maximumPercent' --output text 2>/dev/null)
AFTER_MINPCT=$(aws ecs describe-services \
  --cluster "${CLUSTER_NAME}" --services "${SERVICE_NAME}" --region "${REGION}" \
  --query 'services[0].deploymentConfiguration.minimumHealthyPercent' --output text 2>/dev/null)
AFTER_CB_ROLLBACK=$(aws ecs describe-services \
  --cluster "${CLUSTER_NAME}" --services "${SERVICE_NAME}" --region "${REGION}" \
  --query 'services[0].deploymentConfiguration.deploymentCircuitBreaker.rollback' --output json 2>/dev/null)

if [ "${AFTER_MAXPCT}" != "175" ]; then
  echo "FAIL: after update, deploymentConfiguration.maximumPercent is '${AFTER_MAXPCT}', expected '175' (#1165 update-path casing silent-drop NOT closed)" >&2
  exit 1
fi
if [ "${AFTER_MINPCT}" != "25" ]; then
  echo "FAIL: after update, deploymentConfiguration.minimumHealthyPercent is '${AFTER_MINPCT}', expected '25' (#1165 update-path casing silent-drop NOT closed)" >&2
  exit 1
fi
if [ "${AFTER_CB_ROLLBACK}" != "false" ]; then
  echo "FAIL: after update, deploymentConfiguration.deploymentCircuitBreaker.rollback is '${AFTER_CB_ROLLBACK}', expected 'false' (#1165 update-path nested casing silent-drop NOT closed)" >&2
  exit 1
fi
echo "    OK: after update, AWS shows DeploymentConfiguration maximumPercent=175, minimumHealthyPercent=25, circuitBreaker.rollback=false (#1165 update-path silent-drop CLOSED)"

# #1861 update REMOVAL path: phase 2 keeps `DeploymentCircuitBreaker` declared
# but DROPS its two OPTIONAL members, with `Rollback` flipped in the same call
# (asserted just above) so the update demonstrably applied. CloudFormation
# treats a declared-then-omitted member as a REMOVAL and resets it to the AWS
# default; before this fix cdkd's UpdateService retained the phase-1 values
# (`false` / `{COUNT, 7}`) and diverged silently.
AFTER_CB_RESET=$(aws ecs describe-services \
  --cluster "${CLUSTER_NAME}" --services "${SERVICE_NAME}" --region "${REGION}" \
  --query 'services[0].deploymentConfiguration.deploymentCircuitBreaker.resetOnHealthyTask' --output json 2>/dev/null)
AFTER_CB_TH_TYPE=$(aws ecs describe-services \
  --cluster "${CLUSTER_NAME}" --services "${SERVICE_NAME}" --region "${REGION}" \
  --query 'services[0].deploymentConfiguration.deploymentCircuitBreaker.thresholdConfiguration.type' --output json 2>/dev/null | tr -d '"')
# `--output json` (like the boolean sibling above), NOT `--output text`: if
# botocore models `value` as a double the CLI prints `7.0` and a CORRECT run
# would fail a string compare against `7`. The numeric compare below is the
# second half of that guard, and it also keeps a JSON `null` (the member absent)
# from being read as the string `None`.
AFTER_CB_TH_VALUE=$(aws ecs describe-services \
  --cluster "${CLUSTER_NAME}" --services "${SERVICE_NAME}" --region "${REGION}" \
  --query 'services[0].deploymentConfiguration.deploymentCircuitBreaker.thresholdConfiguration.value' --output json 2>/dev/null)

# TOLERATED SECOND FORM, stated up front rather than discovered mid-run: AWS
# may report a member holding its default either EXPLICITLY (`true` /
# `{BOUNDED_PERCENT, 50}`) or by OMITTING it (`null`). Both mean "the member is
# at its default", which is what the reset had to achieve, so both PASS. What
# must NOT pass is the stale phase-1 value (`false` / `{COUNT, 7}`) — that is
# the regression, and it is a third, distinguishable state.
if [ "${AFTER_CB_RESET}" = "false" ]; then
  echo "FAIL: after removal, deploymentCircuitBreaker.resetOnHealthyTask is still 'false' — the stale phase-1 value (#1861 member-level removal reset NOT applied; cdkd retained the live value)" >&2
  aws ecs describe-services --cluster "${CLUSTER_NAME}" --services "${SERVICE_NAME}" --region "${REGION}" \
    --query 'services[0].deploymentConfiguration.deploymentCircuitBreaker' | jq .
  exit 1
fi
if [ "${AFTER_CB_RESET}" != "true" ] && [ "${AFTER_CB_RESET}" != "null" ]; then
  echo "FAIL: after removal, deploymentCircuitBreaker.resetOnHealthyTask is '${AFTER_CB_RESET}', expected 'true' (explicit default) or 'null' (omitted = default)" >&2
  exit 1
fi
if [ "${AFTER_CB_TH_TYPE}" = "COUNT" ]; then
  echo "FAIL: after removal, deploymentCircuitBreaker.thresholdConfiguration.type is still 'COUNT' — the stale phase-1 value (#1861 member-level removal reset NOT applied)" >&2
  aws ecs describe-services --cluster "${CLUSTER_NAME}" --services "${SERVICE_NAME}" --region "${REGION}" \
    --query 'services[0].deploymentConfiguration.deploymentCircuitBreaker' | jq .
  exit 1
fi
if [ "${AFTER_CB_TH_TYPE}" = "null" ]; then
  : # the whole block omitted = at its default; accepted, same as above
elif [ "${AFTER_CB_TH_TYPE}" != "BOUNDED_PERCENT" ] || [ "$(printf '%s' "${AFTER_CB_TH_VALUE}" | awk '{print ($1 == 50) ? "y" : "n"}')" != "y" ]; then
  echo "FAIL: after removal, deploymentCircuitBreaker.thresholdConfiguration is '${AFTER_CB_TH_TYPE}/${AFTER_CB_TH_VALUE}', expected 'BOUNDED_PERCENT/50' (explicit default) or 'null' (omitted = default) (#1861 member-level removal reset NOT applied)" >&2
  exit 1
fi
echo "    OK: after removal, AWS reset circuitBreaker resetOnHealthyTask=true, thresholdConfiguration={BOUNDED_PERCENT,50} (#1861 member-level removal CLOSED)"

# go-to-k/cdkd#7685: phase 2 dropped `Alarms` from a DeploymentConfiguration it
# still declares. CloudFormation detaches the alarm (measured:
# `{alarmNames: [], enable: false, rollback: false}`); UpdateService alone keeps
# an omitted member, so the stale phase-1 alarm is the regression.
AFTER_ALARMS=$(aws ecs describe-services \
  --cluster "${CLUSTER_NAME}" --services "${SERVICE_NAME}" --region "${REGION}" \
  --query 'services[0].deploymentConfiguration.alarms' --output json 2>/dev/null | jq -c '{alarmNames, enable, rollback}')
if [ "${AFTER_ALARMS}" != '{"alarmNames":[],"enable":false,"rollback":false}' ]; then
  echo "FAIL: after removal, deploymentConfiguration.alarms is '${AFTER_ALARMS}', expected {\"alarmNames\":[],\"enable\":false,\"rollback\":false} (#7685: CloudFormation detaches a dropped deployment alarm)" >&2
  exit 1
fi
echo "    OK: after removal, AWS detached the deployment alarm (alarmNames=[], enable=false) (#7685 CloudFormation parity)"

# --- Phase 2b: ForceNewDeployment nonce bump forces a fresh rollout (#609) --
# The phase-2b template is IDENTICAL to phase 2 except the
# ForceNewDeployment.ForceNewDeploymentNonce (cdkd-nonce-1 -> cdkd-nonce-2),
# so the only property change is the trigger object — cdkd's updateService
# must translate it to `forceNewDeployment: true` and ECS must start a new
# deployment (deployments[0].id changes; with desiredCount 0 the rollout
# completes instantly). Attribution caveat: sibling properties re-sent
# unchanged do not trigger rollouts per the UpdateService docs (the same
# reason `aws ecs update-service` needs its explicit force-new-deployment
# option to redeploy an unchanged service), so a changed deployment id is
# attributable to the forceNewDeployment flag.
echo "==> Phase 2b: redeploy with CDKD_TEST_UPDATE=true,force-nonce (bump ForceNewDeployment nonce only)"
DEPLOY_ID_BEFORE=$(aws ecs describe-services \
  --cluster "${CLUSTER_NAME}" --services "${SERVICE_NAME}" --region "${REGION}" \
  --query 'services[0].deployments[0].id' --output text 2>/dev/null)
if [ -z "${DEPLOY_ID_BEFORE}" ] || [ "${DEPLOY_ID_BEFORE}" = "None" ]; then
  echo "FAIL: could not read the current deployment id before the force-nonce redeploy" >&2
  exit 1
fi

CDKD_TEST_UPDATE=true,force-nonce node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

DEPLOY_ID_AFTER=$(aws ecs describe-services \
  --cluster "${CLUSTER_NAME}" --services "${SERVICE_NAME}" --region "${REGION}" \
  --query 'services[0].deployments[0].id' --output text 2>/dev/null)
if [ -z "${DEPLOY_ID_AFTER}" ] || [ "${DEPLOY_ID_AFTER}" = "None" ]; then
  echo "FAIL: could not read the deployment id after the force-nonce redeploy" >&2
  exit 1
fi
if [ "${DEPLOY_ID_AFTER}" = "${DEPLOY_ID_BEFORE}" ]; then
  echo "FAIL: deployments[0].id is still '${DEPLOY_ID_BEFORE}' after the ForceNewDeployment nonce bump — no new rollout started (#609 ForceNewDeployment object -> forceNewDeployment boolean translation NOT working)" >&2
  aws ecs describe-services --cluster "${CLUSTER_NAME}" --services "${SERVICE_NAME}" --region "${REGION}" \
    --query 'services[0].deployments' | jq .
  exit 1
fi
echo "    OK: ForceNewDeployment nonce bump started a fresh rollout (${DEPLOY_ID_BEFORE} -> ${DEPLOY_ID_AFTER}) (#609 forced-rollout translation CLOSED)"

# --- Phase 2c: the NEVER-DECLARED arm (#1861) --------------------------
# The arm that DISCRIMINATES the two candidate rules, and the one polarity a
# removal-keyed fix can get wrong in the opposite direction. Phase 2 dropped
# the two optional DeploymentCircuitBreaker members, so cdkd's state now
# records them ABSENT — from here on no template declares them. Set them OUT OF
# BAND, then run a cdkd deploy whose ONLY change is `Rollback` flipped back on,
# INSIDE the same block:
#
#   - if cdkd applies a genuine previous-present / current-absent REMOVAL, the
#     members are never-declared on BOTH sides, nothing is sent for them, and
#     the out-of-band values SURVIVE — which is what CloudFormation was
#     measured to do (us-east-1 2026-08-13, third measurement on the issue).
#   - if cdkd instead re-serialized the struct with defaults whenever its
#     declared content changed, or simply always sent the defaults, the
#     out-of-band values would be CLOBBERED — a divergence in the opposite
#     direction from the one being fixed, destroying a value CloudFormation
#     deliberately preserves.
#
# Neither the removal arm above nor any earlier phase can tell those apart, so
# this phase is the highest-value live assertion available for #1861. No extra
# cleanup is registered: the out-of-band edit lands on the SERVICE, which the
# existing `cleanup` handler already tears down via `state destroy` (a second
# `trap ... EXIT` would REPLACE the first, not chain, and would strand the
# stack).
echo "==> Phase 2c: set the two optional circuit-breaker members OUT OF BAND, then flip Rollback via cdkd (#1861 never-declared arm)"
aws ecs update-service \
  --cluster "${CLUSTER_NAME}" --service "${SERVICE_NAME}" --region "${REGION}" \
  --deployment-configuration '{"maximumPercent":175,"minimumHealthyPercent":25,"deploymentCircuitBreaker":{"enable":true,"rollback":false,"resetOnHealthyTask":false,"thresholdConfiguration":{"type":"COUNT","value":9}}}' \
  >/dev/null

OOB_RESET=$(aws ecs describe-services \
  --cluster "${CLUSTER_NAME}" --services "${SERVICE_NAME}" --region "${REGION}" \
  --query 'services[0].deploymentConfiguration.deploymentCircuitBreaker.resetOnHealthyTask' --output json 2>/dev/null)
OOB_TH_TYPE=$(aws ecs describe-services \
  --cluster "${CLUSTER_NAME}" --services "${SERVICE_NAME}" --region "${REGION}" \
  --query 'services[0].deploymentConfiguration.deploymentCircuitBreaker.thresholdConfiguration.type' --output json 2>/dev/null | tr -d '"')
OOB_TH_VALUE=$(aws ecs describe-services \
  --cluster "${CLUSTER_NAME}" --services "${SERVICE_NAME}" --region "${REGION}" \
  --query 'services[0].deploymentConfiguration.deploymentCircuitBreaker.thresholdConfiguration.value' --output json 2>/dev/null)

# The out-of-band write must have LANDED, or the survival assertion below is
# vacuous — it would "pass" against the defaults the reset produces.
if [ "${OOB_RESET}" != "false" ] || [ "${OOB_TH_TYPE}" != "COUNT" ] || \
   [ "$(printf '%s' "${OOB_TH_VALUE}" | awk '{print ($1 == 9) ? "y" : "n"}')" != "y" ]; then
  echo "FAIL: the out-of-band write did not land (resetOnHealthyTask='${OOB_RESET}', threshold='${OOB_TH_TYPE}/${OOB_TH_VALUE}', expected 'false' and 'COUNT/9') — the #1861 never-declared arm would be vacuous" >&2
  aws ecs describe-services --cluster "${CLUSTER_NAME}" --services "${SERVICE_NAME}" --region "${REGION}" \
    --query 'services[0].deploymentConfiguration.deploymentCircuitBreaker' | jq .
  exit 1
fi
echo "    OK: out-of-band values in place (resetOnHealthyTask=false, thresholdConfiguration={COUNT,9})"

CB_ROLLBACK_BEFORE=$(aws ecs describe-services \
  --cluster "${CLUSTER_NAME}" --services "${SERVICE_NAME}" --region "${REGION}" \
  --query 'services[0].deploymentConfiguration.deploymentCircuitBreaker.rollback' --output json 2>/dev/null)

CDKD_TEST_UPDATE=true,force-nonce,cb-rollback node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

# The update must have APPLIED, or "the values survived" proves nothing (a
# no-op deploy trivially leaves them alone). `Rollback` is the sibling INSIDE
# the same block, which is exactly the change the discriminating measurement
# used.
CB_ROLLBACK_AFTER=$(aws ecs describe-services \
  --cluster "${CLUSTER_NAME}" --services "${SERVICE_NAME}" --region "${REGION}" \
  --query 'services[0].deploymentConfiguration.deploymentCircuitBreaker.rollback' --output json 2>/dev/null)
if [ "${CB_ROLLBACK_BEFORE}" != "false" ] || [ "${CB_ROLLBACK_AFTER}" != "true" ]; then
  echo "FAIL: deploymentCircuitBreaker.rollback went '${CB_ROLLBACK_BEFORE}' -> '${CB_ROLLBACK_AFTER}', expected 'false' -> 'true' — the phase-2c update did NOT apply, so the survival assertion below would be vacuous" >&2
  exit 1
fi

SURVIVE_RESET=$(aws ecs describe-services \
  --cluster "${CLUSTER_NAME}" --services "${SERVICE_NAME}" --region "${REGION}" \
  --query 'services[0].deploymentConfiguration.deploymentCircuitBreaker.resetOnHealthyTask' --output json 2>/dev/null)
SURVIVE_TH_TYPE=$(aws ecs describe-services \
  --cluster "${CLUSTER_NAME}" --services "${SERVICE_NAME}" --region "${REGION}" \
  --query 'services[0].deploymentConfiguration.deploymentCircuitBreaker.thresholdConfiguration.type' --output json 2>/dev/null | tr -d '"')
SURVIVE_TH_VALUE=$(aws ecs describe-services \
  --cluster "${CLUSTER_NAME}" --services "${SERVICE_NAME}" --region "${REGION}" \
  --query 'services[0].deploymentConfiguration.deploymentCircuitBreaker.thresholdConfiguration.value' --output json 2>/dev/null)

if [ "${SURVIVE_RESET}" != "false" ]; then
  echo "FAIL: after the Rollback flip, deploymentCircuitBreaker.resetOnHealthyTask is '${SURVIVE_RESET}', expected the out-of-band 'false' to SURVIVE (#1861: cdkd clobbered a member NO template declares — CloudFormation leaves it alone)" >&2
  aws ecs describe-services --cluster "${CLUSTER_NAME}" --services "${SERVICE_NAME}" --region "${REGION}" \
    --query 'services[0].deploymentConfiguration.deploymentCircuitBreaker' | jq .
  exit 1
fi
if [ "${SURVIVE_TH_TYPE}" != "COUNT" ] || \
   [ "$(printf '%s' "${SURVIVE_TH_VALUE}" | awk '{print ($1 == 9) ? "y" : "n"}')" != "y" ]; then
  echo "FAIL: after the Rollback flip, deploymentCircuitBreaker.thresholdConfiguration is '${SURVIVE_TH_TYPE}/${SURVIVE_TH_VALUE}', expected the out-of-band 'COUNT/9' to SURVIVE (#1861: cdkd clobbered a member NO template declares)" >&2
  exit 1
fi
echo "    OK: a change INSIDE the block left the never-declared members alone (resetOnHealthyTask=false, thresholdConfiguration={COUNT,9} survived) (#1861 never-declared arm CLOSED)"

# --- Phase 2d: the default deploy waits for ECS steady state (#5571) ----
# `breaker` adds BreakerSvc: one running task, a deployment circuit breaker
# with rollback. The deploy passes NEITHER wait flag, so a COMPLETED rollout
# with the task running the moment it returns is what "the default waited"
# looks like (before #5571 the default returned right after CreateService,
# with the rollout still IN_PROGRESS and no task running).
echo "==> Phase 2d: default deploy adds a running, breaker-guarded service and waits for its steady state (#5571)"
BREAKER_MODE="true,force-nonce,cb-rollback,breaker"
CDKD_TEST_UPDATE="${BREAKER_MODE}" node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

BREAKER_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)
BREAKER_SERVICE_NAME=$(printf '%s' "${BREAKER_STATE}" | jq -r '.outputs.BreakerServiceName // empty')
if [ -z "${BREAKER_SERVICE_NAME}" ]; then
  echo "FAIL: BreakerServiceName missing from state outputs after phase 2d" >&2
  printf '%s' "${BREAKER_STATE}" | jq '.outputs'
  exit 1
fi
# The BreakerSvc record, by logical-id prefix (the main service's id starts
# with `Svc`); exactly one must match.
BREAKER_RECORDS=$(printf '%s' "${BREAKER_STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::ECS::Service" and (.key | startswith("BreakerSvc")))] | length')
if [ "${BREAKER_RECORDS}" != "1" ]; then
  echo "FAIL: expected exactly one BreakerSvc* AWS::ECS::Service record in state, found ${BREAKER_RECORDS}" >&2
  exit 1
fi

BREAKER_ROLLOUT=$(aws ecs describe-services \
  --cluster "${CLUSTER_NAME}" --services "${BREAKER_SERVICE_NAME}" --region "${REGION}" \
  --query 'services[0].deployments[0].rolloutState' --output text)
BREAKER_DEPLOYMENTS=$(aws ecs describe-services \
  --cluster "${CLUSTER_NAME}" --services "${BREAKER_SERVICE_NAME}" --region "${REGION}" \
  --query 'length(services[0].deployments)' --output text)
BREAKER_RUNNING=$(aws ecs describe-services \
  --cluster "${CLUSTER_NAME}" --services "${BREAKER_SERVICE_NAME}" --region "${REGION}" \
  --query 'services[0].runningCount' --output text)
if [ "${BREAKER_ROLLOUT}" != "COMPLETED" ] || [ "${BREAKER_DEPLOYMENTS}" != "1" ] || [ "${BREAKER_RUNNING}" != "1" ]; then
  echo "FAIL: right after a default deploy BreakerSvc has rollout='${BREAKER_ROLLOUT}', deployments=${BREAKER_DEPLOYMENTS}, running=${BREAKER_RUNNING}; expected COMPLETED / 1 / 1 (#5571: the default did NOT wait for steady state)" >&2
  exit 1
fi
BREAKER_TD_BEFORE=$(aws ecs describe-services \
  --cluster "${CLUSTER_NAME}" --services "${BREAKER_SERVICE_NAME}" --region "${REGION}" \
  --query 'services[0].taskDefinition' --output text)
case "${BREAKER_TD_BEFORE}" in
  arn:aws*:ecs:*:task-definition/*) ;;
  *)
    echo "FAIL: could not read BreakerSvc's task definition before phase 2e (got '${BREAKER_TD_BEFORE}')" >&2
    exit 1
    ;;
esac
echo "    OK: the default deploy waited (rollout COMPLETED, 1 deployment, 1 running task on ${BREAKER_TD_BEFORE##*/})"

# --- Phase 2e: a circuit-breaker rollback FAILS the default deploy (#5571) --
# `breaker-fail` moves BreakerSvc to a task definition whose container health
# check always fails. ECS replaces each unhealthy task; at the breaker's
# threshold (3 for one task) it marks the deployment FAILED and rolls back to
# the phase-2d deployment, which then settles as the service's ONLY, COMPLETED
# deployment — the state the stability waiter accepts. cdkd must report the
# breaker's verdict and fail the deploy; the automatic rollback then re-applies
# the phase-2d record. `--resource-timeout` lifts the 600s waiter floor so a
# slow breaker still reaches its verdict inside the wait (a timeout would fail
# the deploy too, but for the wrong reason, which the assertion below refuses).
echo "==> Phase 2e: default deploy to a failing task definition must FAIL with the circuit-breaker verdict (#5571)"
BREAKER_OUT_FILE=$(mktemp)
CDKD_TEST_UPDATE="${BREAKER_MODE},breaker-fail" node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --resource-timeout AWS::ECS::Service=20m \
  --yes >"${BREAKER_OUT_FILE}" 2>&1 && BREAKER_RC=0 || BREAKER_RC=$?
BREAKER_OUT=$(cat "${BREAKER_OUT_FILE}")
rm -f "${BREAKER_OUT_FILE}"
if [ "${BREAKER_RC}" = "0" ]; then
  echo "FAIL: the deploy to a health-check-failing task definition exited 0; the circuit breaker's verdict must fail it (#5571)" >&2
  printf '%s\n' "${BREAKER_OUT}" | tail -40 >&2
  exit 1
fi
# Parsed marker: the breaker wording. Sentinel: the steady-state head the same
# message carries, so a reworded message (sentinel present, marker gone) fails
# loudly instead of reading as "the breaker never fired".
BREAKER_LINE=$(printf '%s\n' "${BREAKER_OUT}" | grep -F 'did not reach steady state' | grep -F 'deployment circuit breaker' || true)
SENTINEL_LINE=$(printf '%s\n' "${BREAKER_OUT}" | grep -F 'did not reach steady state' || true)
if [ -z "${BREAKER_LINE}" ]; then
  if [ -n "${SENTINEL_LINE}" ]; then
    echo "FAIL: the deploy failed on the steady-state wait but without the circuit-breaker verdict (a timeout, or the message wording drifted):" >&2
  else
    echo "FAIL: the deploy failed (rc=${BREAKER_RC}) for a reason other than the steady-state wait:" >&2
  fi
  printf '%s\n' "${BREAKER_OUT}" | tail -40 >&2
  exit 1
fi
if ! grep -q 'aws ecs list-tasks' <<<"${BREAKER_LINE}"; then
  echo "FAIL: the circuit-breaker failure does not carry the stopped-task diagnosis command:" >&2
  printf '%s\n' "${BREAKER_LINE}" >&2
  exit 1
fi
echo "    OK: the deploy failed with the circuit-breaker verdict (rc=${BREAKER_RC})"

# Both rollbacks (ECS's own, then cdkd's automatic one) leave the service on
# the phase-2d task definition, and the state record agrees.
BREAKER_TD_AFTER=$(aws ecs describe-services \
  --cluster "${CLUSTER_NAME}" --services "${BREAKER_SERVICE_NAME}" --region "${REGION}" \
  --query 'services[0].taskDefinition' --output text)
if [ "${BREAKER_TD_AFTER}" != "${BREAKER_TD_BEFORE}" ]; then
  echo "FAIL: after the failed deploy BreakerSvc runs '${BREAKER_TD_AFTER}', expected the phase-2d '${BREAKER_TD_BEFORE}'" >&2
  exit 1
fi
ROLLED_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)
ROLLED_TD=$(printf '%s' "${ROLLED_STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::ECS::Service" and (.key | startswith("BreakerSvc"))) | .value.properties.TaskDefinition] | if length == 1 then .[0] else "AMBIGUOUS" end')
if [ "${ROLLED_TD}" != "${BREAKER_TD_BEFORE}" ]; then
  echo "FAIL: the BreakerSvc state record holds TaskDefinition '${ROLLED_TD}' after the rollback, expected '${BREAKER_TD_BEFORE}'" >&2
  exit 1
fi
echo "    OK: service and state are back on the phase-2d task definition (circuit-breaker arm CLOSED)"

# --- Phases 2f-2j: capacity provider strategy changes (go-to-k/cdkd#7711) --
# ECS refuses a changed strategy, and a switch from a launch type to one,
# unless the same UpdateService forces a new deployment ("... you must force a
# new deployment"); CloudFormation applies both. StrategySvc (desiredCount 0)
# starts on the FARGATE launch type (2f), switches to a strategy (2g), then
# changes a Weight and drops a Base and a Weight in one deploy (2h). 2i drifts
# the Weight out of band and reverts it with `cdkd drift --revert`; 2j makes
# the automatic rollback revert a strategy change. Before the fix every one of
# these failed on the ECS refusal above.
strategy_of() {
  aws ecs describe-services --cluster "${CLUSTER_NAME}" --services "${STRATEGY_SERVICE_NAME}" --region "${REGION}" \
    --query 'services[0].capacityProviderStrategy' --output json \
    | jq -c 'if . == null then null else (sort_by(.capacityProvider) | map([.capacityProvider, .weight, .base])) end'
}
strategy_launch_type() {
  aws ecs describe-services --cluster "${CLUSTER_NAME}" --services "${STRATEGY_SERVICE_NAME}" --region "${REGION}" \
    --query 'services[0].launchType' --output text
}
strategy_deployment_id() {
  aws ecs describe-services --cluster "${CLUSTER_NAME}" --services "${STRATEGY_SERVICE_NAME}" --region "${REGION}" \
    --query 'services[0].deployments[0].id' --output text
}
# Runs one deploy, capturing its output; a failure is the #7711 refusal or
# something else, and the message says which.
strategy_deploy() {
  local label=$1 mode=$2 out_file rc out
  out_file=$(mktemp)
  CDKD_TEST_UPDATE="${mode}" node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" \
    --yes >"${out_file}" 2>&1 && rc=0 || rc=$?
  out=$(cat "${out_file}")
  rm -f "${out_file}"
  if [ "${rc}" != "0" ]; then
    if grep -qF 'force a new deployment' <<<"${out}"; then
      echo "FAIL: ${label}: ECS refused the UpdateService for want of forceNewDeployment (#7711: cdkd did not force a new deployment for the strategy change)" >&2
    else
      echo "FAIL: ${label}: the deploy failed (rc=${rc}):" >&2
    fi
    printf '%s\n' "${out}" | tail -40 >&2
    exit 1
  fi
}

echo "==> Phase 2f: add StrategySvc on the FARGATE launch type (#7711)"
strategy_deploy "phase 2f" "true,force-nonce,cb-rollback,breaker,cps"
STRATEGY_STATE=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" -)
STRATEGY_SERVICE_NAME=$(printf '%s' "${STRATEGY_STATE}" | jq -r '.outputs.StrategyServiceName // empty')
if [ -z "${STRATEGY_SERVICE_NAME}" ]; then
  echo "FAIL: StrategyServiceName missing from state outputs after phase 2f" >&2
  exit 1
fi
STRATEGY_LOGICAL_ID=$(printf '%s' "${STRATEGY_STATE}" | jq -r '[.resources | to_entries[] | select(.value.resourceType == "AWS::ECS::Service" and (.key | startswith("StrategySvc"))) | .key] | if length == 1 then .[0] else "" end')
if [ -z "${STRATEGY_LOGICAL_ID}" ]; then
  echo "FAIL: expected exactly one StrategySvc* AWS::ECS::Service record in state" >&2
  exit 1
fi
if [ "$(strategy_launch_type)" != "FARGATE" ] || [ "$(strategy_of)" != "null" ]; then
  echo "FAIL: StrategySvc starts with launchType='$(strategy_launch_type)' and strategy $(strategy_of), expected FARGATE and none" >&2
  exit 1
fi
echo "    OK: StrategySvc is on the FARGATE launch type"

echo "==> Phase 2g: switch StrategySvc from the launch type to a capacity provider strategy (#7711)"
strategy_deploy "phase 2g (launch type -> strategy)" "true,force-nonce,cb-rollback,breaker,cps,cps-switch"
GOT=$(strategy_of)
if [ "${GOT}" != '[["FARGATE",2,1],["FARGATE_SPOT",1,0]]' ] || [ "$(strategy_launch_type)" != "None" ]; then
  echo "FAIL: after the switch StrategySvc has launchType='$(strategy_launch_type)' and strategy ${GOT}, expected none and [[FARGATE,2,1],[FARGATE_SPOT,1,0]]" >&2
  exit 1
fi
echo "    OK: the switch applied (${GOT})"

echo "==> Phase 2h: change a Weight, drop a Base and drop a Weight (#7711)"
strategy_deploy "phase 2h (strategy change)" "true,force-nonce,cb-rollback,breaker,cps,cps-switch,cps-change"
GOT=$(strategy_of)
# CloudFormation's answer for the same template (issue #7711): weight 3, and
# the dropped Base and Weight read 0.
if [ "${GOT}" != '[["FARGATE",3,0],["FARGATE_SPOT",0,0]]' ]; then
  echo "FAIL: after the strategy change StrategySvc has ${GOT}, expected [[FARGATE,3,0],[FARGATE_SPOT,0,0]] (#7711)" >&2
  exit 1
fi
echo "    OK: the strategy change applied (${GOT})"

echo "==> Phase 2i: drift the Weight out of band, then cdkd drift --revert (#7711)"
aws ecs update-service --cluster "${CLUSTER_NAME}" --service "${STRATEGY_SERVICE_NAME}" --region "${REGION}" \
  --capacity-provider-strategy capacityProvider=FARGATE,weight=5 capacityProvider=FARGATE_SPOT \
  --force-new-deployment >/dev/null
GOT=$(strategy_of)
if [ "${GOT}" != '[["FARGATE",5,0],["FARGATE_SPOT",0,0]]' ]; then
  echo "FAIL: the out-of-band strategy change did not land (${GOT}); the revert below would be vacuous" >&2
  exit 1
fi
DRIFT_REPORT=$(CDKD_TEST_UPDATE="true,force-nonce,cb-rollback,breaker,cps,cps-switch,cps-change" node "${LOCAL_DIST}" drift "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json) || true
if ! jq -e --arg id "${STRATEGY_LOGICAL_ID}" --arg stack "${STACK}" \
  '[.[] | select(.stack == $stack) | .drifted[].logicalId] | any(. == $id)' <<<"${DRIFT_REPORT}" >/dev/null; then
  echo "FAIL: cdkd drift did not report ${STRATEGY_LOGICAL_ID} after the out-of-band strategy change:" >&2
  printf '%s\n' "${DRIFT_REPORT}" | tail -40 >&2
  exit 1
fi
REVERT_OUT_FILE=$(mktemp)
CDKD_TEST_UPDATE="true,force-nonce,cb-rollback,breaker,cps,cps-switch,cps-change" node "${LOCAL_DIST}" drift "${STACK}" --revert --yes \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" >"${REVERT_OUT_FILE}" 2>&1 && REVERT_RC=0 || REVERT_RC=$?
REVERT_OUT=$(cat "${REVERT_OUT_FILE}")
rm -f "${REVERT_OUT_FILE}"
GOT=$(strategy_of)
if [ "${GOT}" != '[["FARGATE",3,0],["FARGATE_SPOT",0,0]]' ]; then
  if grep -qF 'force a new deployment' <<<"${REVERT_OUT}"; then
    echo "FAIL: drift --revert was refused for want of forceNewDeployment (#7711); StrategySvc still has ${GOT}" >&2
  else
    echo "FAIL: after drift --revert (rc=${REVERT_RC}) StrategySvc has ${GOT}, expected [[FARGATE,3,0],[FARGATE_SPOT,0,0]]" >&2
  fi
  printf '%s\n' "${REVERT_OUT}" | tail -40 >&2
  exit 1
fi
if [ "${REVERT_RC}" != "0" ]; then
  echo "FAIL: drift --revert restored the strategy but exited ${REVERT_RC}:" >&2
  printf '%s\n' "${REVERT_OUT}" | tail -40 >&2
  exit 1
fi
echo "    OK: drift --revert restored the strategy (${GOT})"

echo "==> Phase 2j: a strategy change beside a failing resource is rolled back (#7711)"
ROLLBACK_DEPLOY_BEFORE=$(strategy_deployment_id)
ROLLBACK_OUT_FILE=$(mktemp)
CDKD_TEST_UPDATE="true,force-nonce,cb-rollback,breaker,cps,cps-switch,cps-change,cps-rollback" node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes >"${ROLLBACK_OUT_FILE}" 2>&1 && ROLLBACK_RC=0 || ROLLBACK_RC=$?
ROLLBACK_OUT=$(cat "${ROLLBACK_OUT_FILE}")
rm -f "${ROLLBACK_OUT_FILE}"
if [ "${ROLLBACK_RC}" = "0" ]; then
  echo "FAIL: the deploy with a queue SQS refuses exited 0" >&2
  exit 1
fi
if grep -qF 'force a new deployment' <<<"${ROLLBACK_OUT}"; then
  echo "FAIL: an UpdateService of StrategySvc was refused for want of forceNewDeployment (#7711), in the forward update or its rollback:" >&2
  printf '%s\n' "${ROLLBACK_OUT}" | tail -40 >&2
  exit 1
fi
if ! grep -qF 'DoomedQueue' <<<"${ROLLBACK_OUT}"; then
  echo "FAIL: the deploy failed (rc=${ROLLBACK_RC}), but not on DoomedQueue:" >&2
  printf '%s\n' "${ROLLBACK_OUT}" | tail -40 >&2
  exit 1
fi
# A new deployment proves the forward change (weight 4) reached the service,
# so the restored weight 3 below is the rollback's work.
ROLLBACK_DEPLOY_AFTER=$(strategy_deployment_id)
GOT=$(strategy_of)
if [ "${ROLLBACK_DEPLOY_AFTER}" = "${ROLLBACK_DEPLOY_BEFORE}" ]; then
  echo "FAIL: StrategySvc has no new deployment after the failed deploy (still ${ROLLBACK_DEPLOY_BEFORE}); the forward strategy change never applied, so the rollback check would be vacuous" >&2
  exit 1
fi
if [ "${GOT}" != '[["FARGATE",3,0],["FARGATE_SPOT",0,0]]' ]; then
  echo "FAIL: after the rollback StrategySvc has ${GOT}, expected the pre-deploy [[FARGATE,3,0],[FARGATE_SPOT,0,0]] (#7711)" >&2
  printf '%s\n' "${ROLLBACK_OUT}" | tail -40 >&2
  exit 1
fi
echo "    OK: the rollback restored the strategy (${GOT}) (#7711 arm CLOSED)"

# --- Phases 2k-2l: a strategy declared on a record that holds none (#7711) --
# 2k declares neither a strategy nor a launch type: the removal keeps the live
# strategy (#5004), and the record no longer names one. 2l declares a
# different strategy. From the record cdkd cannot tell what is live, so it
# sends the strategy unforced; ECS refuses, and cdkd must resend it forced.
echo "==> Phase 2k: drop the strategy (and the launch type) from StrategySvc (#7711)"
DROP_MODE="true,force-nonce,cb-rollback,breaker,cps,cps-switch,cps-change,cps-drop"
CDKD_TEST_UPDATE="${DROP_MODE}" node "${LOCAL_DIST}" synth --region "${REGION}" >/dev/null
DROP_DECLARED=$(jq -r --arg id "${STRATEGY_LOGICAL_ID}" '.Resources[$id].Properties | if type == "object" then ([has("CapacityProviderStrategy"), has("LaunchType")] | map(tostring) | join(",")) else "MISSING" end' "cdk.out/${STACK}.template.json")
if [ "${DROP_DECLARED}" != "false,false" ]; then
  echo "FAIL: #7711 premise: the phase-2k StrategySvc template still declares CapacityProviderStrategy,LaunchType = ${DROP_DECLARED}, expected false,false" >&2
  exit 1
fi
strategy_deploy "phase 2k (strategy dropped)" "${DROP_MODE}"
DROP_RECORD=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r --arg id "${STRATEGY_LOGICAL_ID}" '.resources[$id].properties | if type == "object" then ([has("CapacityProviderStrategy"), has("LaunchType")] | map(tostring) | join(",")) else "MISSING" end')
if [ "${DROP_RECORD}" != "false,false" ]; then
  echo "FAIL: #7711 premise: after phase 2k the StrategySvc record names CapacityProviderStrategy,LaunchType = ${DROP_RECORD}, expected false,false" >&2
  exit 1
fi
GOT=$(strategy_of)
if [ "${GOT}" != '[["FARGATE",3,0],["FARGATE_SPOT",0,0]]' ]; then
  echo "FAIL: after dropping the strategy from the template StrategySvc has ${GOT}, expected the kept [[FARGATE,3,0],[FARGATE_SPOT,0,0]] (#5004: CloudFormation keeps it)" >&2
  exit 1
fi
echo "    OK: the record holds neither a strategy nor a launch type, and the live strategy was kept (${GOT})"

echo "==> Phase 2l: declare a different strategy on that record (#7711 unforced send, forced resend)"
strategy_deploy "phase 2l (strategy re-declared, Weight 6)" "${DROP_MODE},cps-readd"
GOT=$(strategy_of)
if [ "${GOT}" != '[["FARGATE",6,0],["FARGATE_SPOT",0,0]]' ]; then
  echo "FAIL: after re-declaring the strategy StrategySvc has ${GOT}, expected [[FARGATE,6,0],[FARGATE_SPOT,0,0]] (#7711)" >&2
  exit 1
fi
echo "    OK: the re-declared strategy applied (${GOT})"

# --- Phase 3: destroy -------------------------------------------------
echo "==> Phase 3: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --force

assert_gone "state file s3://${STATE_BUCKET}/${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state file is gone"

echo ""
echo "==> ecs-service-update-props test passed (EnableECSManagedTags + PropagateTags UpdateService mapping (#975); PlatformVersion + HealthCheckGracePeriodSeconds retained-on-removal (#5004); DeploymentConfiguration nested-object PascalCase->camelCase on create + update (#1165); DeploymentCircuitBreaker member-level removal reset AND the never-declared arm that discriminates it (#1861); AvailabilityZoneRebalancing + DeploymentController + ForceNewDeployment forced-rollout (#609); AvailabilityZoneRebalancing kept + Monitoring reset on removal (#1160); dropped deployment Alarms detached (#7685); capacity provider strategy switch / change / drift revert / rollback / re-declare on a record without one force a new deployment (#7711); clean destroy)"
