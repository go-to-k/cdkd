#!/usr/bin/env bash

set -euo pipefail

# The `aws` first-arg guard stops a forgotten assert_gone description reading "command not found"
# as gone.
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

STACK="CdkdEcsServiceDefaultDesiredCountExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
CLUSTER="cdkd-ecs-default-dc-test"

LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -x "${LOCAL_DIST}" ] && [ -n "${STATE_BUCKET:-}" ]; then
    if aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}" >/dev/null 2>&1; then
      node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --force >/dev/null 2>&1
    fi
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/rollback-journal.json" >/dev/null 2>&1 || true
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

service_arn() {
  aws ecs list-services --cluster "${CLUSTER}" --region "${REGION}" \
    --query 'serviceArns[0]' --output text
}
service_shape() {
  aws ecs describe-services --cluster "${CLUSTER}" --services "$1" --region "${REGION}" \
    --query 'services[0].[desiredCount, taskDefinition]' --output text \
    | sed -E 's#\t.*task-definition/#|#'
}

echo "==> Phase 1: deploy a service whose template omits DesiredCount"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

TEMPLATE="cdk.out/${STACK}.template.json"
DECLARED="$(node -e '
const t = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
const svcs = Object.values(t.Resources).filter((r) => r.Type === "AWS::ECS::Service");
if (svcs.length !== 1) { console.log("services=" + svcs.length); process.exit(0); }
console.log("DesiredCount" in svcs[0].Properties ? "declared" : "omitted");
' "${TEMPLATE}")"
if [ "${DECLARED}" != "omitted" ]; then
  echo "FAIL: the synthesized service must omit DesiredCount for this fixture to exercise #7365, got '${DECLARED}'" >&2
  exit 1
fi

SVC="$(service_arn)"
if [ -z "${SVC}" ] || [ "${SVC}" = "None" ]; then
  echo "FAIL: no service in cluster ${CLUSTER} after Phase 1" >&2
  exit 1
fi
SHAPE_P1="$(service_shape "${SVC}")"
echo "    desiredCount|taskDefinition (Phase 1): ${SHAPE_P1}"
COUNT_P1="${SHAPE_P1%%|*}"
TD_P1="${SHAPE_P1#*|}"
if [ "${COUNT_P1}" != "1" ]; then
  echo "FAIL: a service created without DesiredCount must start at CloudFormation's default 1, got '${COUNT_P1}'" >&2
  exit 1
fi
if ! env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" diff "${STACK}" --fail \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}"; then
  echo "FAIL: cdkd diff reports a change for the unchanged template after the create" >&2
  exit 1
fi

drift_svc_paths() {
  local out rc
  out="$(mktemp)"
  set +e
  node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --json >"${out}"
  rc=$?
  set -e
  if [ "${rc}" != "0" ] && [ "${rc}" != "1" ] && [ "${rc}" != "2" ]; then
    echo "FAIL: go-to-k/cdkd#8545 -- cdkd drift --json exited ${rc}" >&2
    cat "${out}" >&2
    rm -f "${out}"
    exit 1
  fi
  if [ "$(jq '[.[] | (.drifted[]?, .clean[]?) | select(.type == "AWS::ECS::Service")] | length' "${out}")" != "1" ]; then
    echo "FAIL: go-to-k/cdkd#8545 -- drift did not compare the service exactly once" >&2
    cat "${out}" >&2
    rm -f "${out}"
    exit 1
  fi
  jq -r '[.[].drifted[]? | select(.type == "AWS::ECS::Service") | .changes[].path | split(".")[0]] | unique | join(",")' "${out}" || { rm -f "${out}"; return 1; }
  rm -f "${out}"
}
primary_sc() {
  aws ecs describe-services --cluster "${CLUSTER}" --services "${SVC}" --region "${REGION}" --output json \
    | jq -r '[.services[0].deployments[] | select(.status == "PRIMARY")] | if length == 1 then (.[0].serviceConnectConfiguration.enabled // "absent" | tostring) else "no-primary" end'
}
primary_lattice_count() {
  aws ecs describe-services --cluster "${CLUSTER}" --services "${SVC}" --region "${REGION}" --output json \
    | jq -r '[.services[0].deployments[] | select(.status == "PRIMARY")] | if length == 1 then (.[0].vpcLatticeConfigurations // [] | length | tostring) else "no-primary" end'
}
echo "==> Phase 1b: a VPC Lattice configuration added out of band to a service that declares none (go-to-k/cdkd#8545)"
P1B_OUT="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -c '.outputs')"
LATTICE_TG="$(echo "${P1B_OUT}" | jq -r '.LatticeTargetGroupArn // empty')"
LATTICE_ROLE="$(echo "${P1B_OUT}" | jq -r '.LatticeRoleArn // empty')"
if [ -z "${LATTICE_TG}" ] || [ -z "${LATTICE_ROLE}" ]; then
  echo "FAIL: go-to-k/cdkd#8545 -- the state records no LatticeTargetGroupArn / LatticeRoleArn output" >&2
  exit 1
fi
if [ "$(primary_lattice_count)" != "0" ]; then
  echo "FAIL: go-to-k/cdkd#8545 -- premise: the service starts with '$(primary_lattice_count)' VPC Lattice configurations, expected 0" >&2
  exit 1
fi
P1B_BEFORE="$(drift_svc_paths)"
case ",${P1B_BEFORE}," in
  *,VpcLatticeConfigurations,*)
    echo "FAIL: go-to-k/cdkd#8545 -- drift reports VpcLatticeConfigurations ('${P1B_BEFORE}') before any out-of-band change" >&2
    exit 1
    ;;
esac
aws ecs update-service --cluster "${CLUSTER}" --service "${SVC}" --region "${REGION}" \
  --vpc-lattice-configurations "[{\"roleArn\":\"${LATTICE_ROLE}\",\"targetGroupArn\":\"${LATTICE_TG}\",\"portName\":\"web\"}]" \
  --output json >/dev/null
if [ "$(primary_lattice_count)" != "1" ]; then
  echo "FAIL: go-to-k/cdkd#8545 -- the out-of-band update left '$(primary_lattice_count)' VPC Lattice configurations on the PRIMARY deployment" >&2
  exit 1
fi
P1B_DRIFTED="$(drift_svc_paths)"
case ",${P1B_DRIFTED}," in
  *,VpcLatticeConfigurations,*) ;;
  *)
    echo "FAIL: go-to-k/cdkd#8545 -- drift reports '${P1B_DRIFTED}' after a VPC Lattice configuration was added out of band, without VpcLatticeConfigurations" >&2
    exit 1
    ;;
esac
echo "    OK: drift reports ${P1B_DRIFTED}"
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --revert --yes
if [ "$(primary_lattice_count)" != "0" ]; then
  echo "FAIL: go-to-k/cdkd#8545 -- after drift --revert the PRIMARY deployment holds '$(primary_lattice_count)' VPC Lattice configurations, expected 0" >&2
  exit 1
fi
P1B_AFTER="$(drift_svc_paths)"
case ",${P1B_AFTER}," in
  *,VpcLatticeConfigurations,*)
    echo "FAIL: go-to-k/cdkd#8545 -- drift still reports VpcLatticeConfigurations ('${P1B_AFTER}') after the revert" >&2
    exit 1
    ;;
esac
echo "    OK: drift --revert removed the VPC Lattice configuration, and drift no longer reports it"

registries_count() {
  aws ecs describe-services --cluster "${CLUSTER}" --services "${SVC}" --region "${REGION}" \
    --query 'length(services[0].serviceRegistries)' --output text
}
echo "==> Phase 1c: a service registry added out of band to a service that declares none (go-to-k/cdkd#8552)"
REGISTRY_ARN="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '.outputs.RegistryArn // empty')"
if [ -z "${REGISTRY_ARN}" ]; then
  echo "FAIL: go-to-k/cdkd#8552 -- the state records no RegistryArn output" >&2
  exit 1
fi
if [ "$(registries_count)" != "0" ]; then
  echo "FAIL: go-to-k/cdkd#8552 -- premise: the service starts with '$(registries_count)' service registries, expected 0" >&2
  exit 1
fi
aws ecs update-service --cluster "${CLUSTER}" --service "${SVC}" --region "${REGION}" \
  --service-registries "registryArn=${REGISTRY_ARN}" --output json >/dev/null
if [ "$(registries_count)" != "1" ]; then
  echo "FAIL: go-to-k/cdkd#8552 -- the out-of-band update left '$(registries_count)' service registries" >&2
  exit 1
fi
P1C_DRIFTED="$(drift_svc_paths)"
case ",${P1C_DRIFTED}," in
  *,ServiceRegistries,*) ;;
  *)
    echo "FAIL: go-to-k/cdkd#8552 -- drift reports '${P1C_DRIFTED}' after a service registry was added out of band, without ServiceRegistries" >&2
    exit 1
    ;;
esac
echo "    OK: drift reports ${P1C_DRIFTED}"
set +e
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --revert --yes
P1C_REVERT_RC=$?
set -e
if [ "${P1C_REVERT_RC}" != "0" ] || [ "$(registries_count)" != "0" ]; then
  echo "FAIL: go-to-k/cdkd#8552 -- drift --revert exited ${P1C_REVERT_RC} and left '$(registries_count)' service registries, expected 0 and 0" >&2
  exit 1
fi
P1C_AFTER="$(drift_svc_paths)"
case ",${P1C_AFTER}," in
  *,ServiceRegistries,*)
    echo "FAIL: go-to-k/cdkd#8552 -- drift still reports ServiceRegistries ('${P1C_AFTER}') after the revert" >&2
    exit 1
    ;;
esac
echo "    OK: drift --revert cleared the service registry, and drift no longer reports it"

primary_resolution() {
  local svc primary rev
  svc=$(aws ecs describe-services --cluster "${CLUSTER}" --services "${SVC}" --region "${REGION}" --output json) || return 1
  primary=$(echo "${svc}" | jq -r '[.services[0].deployments[] | select(.status == "PRIMARY")] | if length == 1 then .[0].id | split("/") | last else "" end') || return 1
  rev=$(echo "${svc}" | jq -r --arg p "${primary}" '[.services[0].currentServiceRevisions[]?.arn | select(endswith("/" + $p))] | first // ""') || return 1
  if [ -z "${primary}" ] || [ -z "${rev}" ]; then
    echo "FAIL: go-to-k/cdkd#8554 -- no PRIMARY deployment / matching service revision on ${SVC}" >&2
    return 1
  fi
  aws ecs describe-service-revisions --service-revision-arns "${rev}" --region "${REGION}" --output json \
    | jq -r '.serviceRevisions[0].monitoring.metricConfigurations[0].resolutionSeconds // "none"'
}
set_monitoring_out_of_band() {
  aws ecs update-service --cluster "${CLUSTER}" --service "${SVC}" --region "${REGION}" \
    --monitoring '{"metricConfigurations":[{"metricNames":["CPUUtilization"],"resolutionSeconds":20}]}' \
    --output json >/dev/null
}
echo "==> Phase 1d: Monitoring set out of band on a service that declares none (go-to-k/cdkd#8554)"
if [ "$(primary_resolution)" != "none" ]; then
  echo "FAIL: go-to-k/cdkd#8554 -- premise: the service starts with Monitoring resolution '$(primary_resolution)', expected none" >&2
  exit 1
fi
set_monitoring_out_of_band
if [ "$(primary_resolution)" != "20" ]; then
  echo "FAIL: go-to-k/cdkd#8554 -- the out-of-band update left Monitoring resolution '$(primary_resolution)', expected 20" >&2
  exit 1
fi
P1D_DRIFTED="$(drift_svc_paths)"
case ",${P1D_DRIFTED}," in
  *,Monitoring,*) ;;
  *)
    echo "FAIL: go-to-k/cdkd#8554 -- drift reports '${P1D_DRIFTED}' after Monitoring was set out of band, without Monitoring" >&2
    exit 1
    ;;
esac
echo "    OK: drift reports ${P1D_DRIFTED}"
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --revert --yes
if [ "$(primary_resolution)" != "none" ]; then
  echo "FAIL: go-to-k/cdkd#8554 -- after drift --revert the service holds Monitoring resolution '$(primary_resolution)', expected none" >&2
  exit 1
fi
P1D_AFTER="$(drift_svc_paths)"
case ",${P1D_AFTER}," in
  *,Monitoring,*)
    echo "FAIL: go-to-k/cdkd#8554 -- drift still reports Monitoring ('${P1D_AFTER}') after the revert" >&2
    exit 1
    ;;
esac
echo "    OK: drift --revert cleared Monitoring, and drift no longer reports it"
set_monitoring_out_of_band
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --accept --yes
P1D_ACCEPTED="$(drift_svc_paths)"
case ",${P1D_ACCEPTED}," in
  *,Monitoring,*)
    echo "FAIL: go-to-k/cdkd#8554 -- drift reports Monitoring ('${P1D_ACCEPTED}') right after --accept" >&2
    exit 1
    ;;
esac
echo "    OK: Monitoring accepted (resolution 20); Phase 2's update must keep it recorded"

echo "==> Phase 2: set desiredCount 2 out of band, then deploy a new task definition"
aws ecs update-service --cluster "${CLUSTER}" --service "${SVC}" --desired-count 2 \
  --region "${REGION}" --query 'service.desiredCount' --output text
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
SHAPE_P2="$(service_shape "${SVC}")"
echo "    desiredCount|taskDefinition (Phase 2): ${SHAPE_P2}"
if [ "${SHAPE_P2#*|}" = "${TD_P1}" ]; then
  echo "FAIL: the update did not move the service to a new task definition revision (still ${TD_P1})" >&2
  exit 1
fi
if [ "${SHAPE_P2%%|*}" != "2" ]; then
  echo "FAIL: an update omitting DesiredCount must keep the live count 2 (CloudFormation parity), got '${SHAPE_P2%%|*}'" >&2
  exit 1
fi
if [ "$(primary_resolution)" != "20" ]; then
  echo "FAIL: go-to-k/cdkd#8554 -- premise: after Phase 2 the service holds Monitoring resolution '$(primary_resolution)', expected the accepted 20" >&2
  exit 1
fi
P2_DRIFTED="$(drift_svc_paths)"
case ",${P2_DRIFTED}," in
  *,Monitoring,*)
    echo "FAIL: go-to-k/cdkd#8554 -- drift reports the accepted Monitoring ('${P2_DRIFTED}') after Phase 2's in-place update: its capture dropped it" >&2
    exit 1
    ;;
esac
echo "    OK: the accepted Monitoring stays recorded through the in-place update"

echo "==> Phase 2b: Service Connect turned on out of band on a service that declares none (go-to-k/cdkd#8545)"
if [ "$(primary_sc)" != "absent" ]; then
  echo "FAIL: go-to-k/cdkd#8545 -- premise: the service starts with Service Connect '$(primary_sc)', expected absent" >&2
  exit 1
fi
P2B_BEFORE="$(drift_svc_paths)"
case ",${P2B_BEFORE}," in
  *,ServiceConnectConfiguration,*)
    echo "FAIL: go-to-k/cdkd#8545 -- drift reports ServiceConnectConfiguration ('${P2B_BEFORE}') before any out-of-band change" >&2
    exit 1
    ;;
esac
NS_ARN="$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - | jq -r '.outputs.NamespaceArn // empty')"
NS_ID="${NS_ARN##*/}"
if [ -z "${NS_ARN}" ] || [ -z "${NS_ID}" ]; then
  echo "FAIL: go-to-k/cdkd#8545 -- the state records no NamespaceArn output" >&2
  exit 1
fi
aws ecs update-service --cluster "${CLUSTER}" --service "${SVC}" --region "${REGION}" \
  --service-connect-configuration "{\"enabled\":true,\"namespace\":\"${NS_ARN}\",\"services\":[{\"portName\":\"web\",\"clientAliases\":[{\"port\":80}]}]}" \
  --output json >/dev/null
if [ "$(primary_sc)" != "true" ]; then
  echo "FAIL: go-to-k/cdkd#8545 -- the out-of-band update left Service Connect '$(primary_sc)' on the PRIMARY deployment" >&2
  exit 1
fi
P2B_DRIFTED="$(drift_svc_paths)"
case ",${P2B_DRIFTED}," in
  *,ServiceConnectConfiguration,*) ;;
  *)
    echo "FAIL: go-to-k/cdkd#8545 -- drift reports '${P2B_DRIFTED}' after Service Connect was turned on out of band, without ServiceConnectConfiguration" >&2
    exit 1
    ;;
esac
echo "    OK: drift reports ${P2B_DRIFTED}"
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --revert --yes
if [ "$(primary_sc)" != "absent" ]; then
  echo "FAIL: go-to-k/cdkd#8545 -- after drift --revert the PRIMARY deployment's Service Connect is '$(primary_sc)', expected absent" >&2
  exit 1
fi
P2B_AFTER="$(drift_svc_paths)"
case ",${P2B_AFTER}," in
  *,ServiceConnectConfiguration,*)
    echo "FAIL: go-to-k/cdkd#8545 -- drift still reports ServiceConnectConfiguration ('${P2B_AFTER}') after the revert" >&2
    exit 1
    ;;
esac
echo "    OK: drift --revert turned Service Connect off, and drift no longer reports it"

echo "==> Phase 3: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force

STATUS="$(aws ecs describe-clusters --clusters "${CLUSTER}" --region "${REGION}" --query 'clusters[0].status' --output text)"
if [ "${STATUS}" != "INACTIVE" ] && [ "${STATUS}" != "None" ]; then
  echo "FAIL: cluster ${CLUSTER} is still '${STATUS}' after destroy" >&2
  exit 1
fi
echo "    cluster ${CLUSTER} deleted (${STATUS})"
assert_gone "state file ${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    cdkd state removed"
assert_gone "namespace ${NS_ID} (Phase 2b) still exists after destroy" aws servicediscovery get-namespace --id "${NS_ID}" --region "${REGION}"
echo "    namespace ${NS_ID} deleted"
assert_gone "VPC Lattice target group ${LATTICE_TG} (Phase 1b) still exists after destroy" aws vpc-lattice get-target-group --target-group-identifier "${LATTICE_TG}" --region "${REGION}"
echo "    VPC Lattice target group deleted"
assert_gone "ECS infrastructure role ${LATTICE_ROLE##*/} (Phase 1b) still exists after destroy" aws iam get-role --role-name "${LATTICE_ROLE##*/}"
echo "    ECS infrastructure role deleted"
assert_gone "Cloud Map service ${REGISTRY_ARN##*/} (Phase 1c) still exists after destroy" aws servicediscovery get-service --id "${REGISTRY_ARN##*/}" --region "${REGION}"
echo "    Cloud Map service deleted"

echo "[verify] PASS — a service whose template omits DesiredCount is created with 1, and an update omitting it keeps the live count"
