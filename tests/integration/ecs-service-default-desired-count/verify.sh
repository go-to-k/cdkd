#!/usr/bin/env bash
# verify.sh — cdkd ECS Service created without DesiredCount (issue #7365).
#
# `@aws-cdk/aws-ecs:removeDefaultDesiredCount` (on in every `cdk init` app)
# synthesizes a service with no `desiredCount` without `DesiredCount`.
# CloudFormation creates it with 1; cdkd sent none and the ECS API refused the
# create ("DesiredCount is missing").
#
# Phases:
#   1. Deploy. Assert the synthesized service declares no DesiredCount
#      (sentinel: the fixture still exercises the omitted case) and the live
#      service was created with desiredCount 1, and `cdkd diff --fail` is clean.
#   1b. (go-to-k/cdkd#8545) Add a VPC Lattice configuration out of band to
#      the service, whose template declares none. Assert `cdkd drift` reports
#      VpcLatticeConfigurations (a build before #8545 does not: it skipped
#      the `[]` it captured) and `drift --revert` removes it.
#   1c. (go-to-k/cdkd#8552) Register the service in a Cloud Map service out
#      of band. Assert drift reports ServiceRegistries and `drift --revert`
#      clears it (a build before #8552 refuses that revert).
#   1d. (go-to-k/cdkd#8554) Set Monitoring out of band on the service, whose
#      template declares none. Assert drift reports it (a build before #8554
#      never compared it), `drift --revert` clears it, then set it again and
#      `--accept` it; Phase 2 asserts the accepted value survives the in-place
#      update's capture.
#   2. Set the desired count to 2 out of band (as Application Auto Scaling
#      would), then deploy a new task definition revision with DesiredCount
#      still omitted. Assert the service moved to the new revision and kept 2.
#   2b. (go-to-k/cdkd#8545, regression arm) Turn Service Connect on out of band on the
#      service, whose template declares none. Assert `cdkd drift` reports
#      ServiceConnectConfiguration on it (and did not before), and that
#      `cdkd drift --revert` turns it off (absent on the PRIMARY deployment)
#      and drift no longer reports it.
#   3. Destroy + assert the cluster and the cdkd state are gone.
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
# "<desiredCount>|<task definition family:revision>"
service_shape() {
  aws ecs describe-services --cluster "${CLUSTER}" --services "$1" --region "${REGION}" \
    --query 'services[0].[desiredCount, taskDefinition]' --output text \
    | sed -E 's#\t.*task-definition/#|#'
}

# --- Phase 1: create without DesiredCount --------------------------------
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
# The record keeps the template's bag (no DesiredCount), so the unchanged
# template diffs clean: the default sent on create is not a change.
if ! env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" diff "${STACK}" --fail \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}"; then
  echo "FAIL: cdkd diff reports a change for the unchanged template after the create" >&2
  exit 1
fi

# drift_svc_paths prints the service's drifted top-level keys, sorted,
# comma-joined ("" when clean); an exit other than drift's verdicts, or a
# payload in which the service is neither drifted nor clean (not compared),
# fails.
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
# The PRIMARY deployment's Service Connect `enabled` ("absent" when it holds none).
primary_sc() {
  aws ecs describe-services --cluster "${CLUSTER}" --services "${SVC}" --region "${REGION}" --output json \
    | jq -r '[.services[0].deployments[] | select(.status == "PRIMARY")] | if length == 1 then (.[0].serviceConnectConfiguration.enabled // "absent" | tostring) else "no-primary" end'
}
# --- Phase 1b: an undeclared VPC Lattice configuration set out of band (go-to-k/cdkd#8545) ---
# Before #8545 the read reported `VpcLatticeConfigurations: []` for a service
# with none, and drift skips an undeclared key captured empty (#1498), so a
# configuration added out of band was never reported. The read now leaves it
# out while unset, the capture lists it unset, and drift compares it.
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
# The assertion a build before #8545 fails: it never compared the key.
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

# --- Phase 1c: an undeclared service registry set out of band (go-to-k/cdkd#8552) ---
# Since #8545 drift reports a ServiceRegistries entry added out of band to a
# service that declares none, but `drift --revert` refused it before any
# write: no measured reset. #8552 measured `[]` clearing it, so the revert
# now sends `[]` (a removal alone keeps the list, CloudFormation parity).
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
# The assertion a build before #8552 fails: its revert refused the resource
# (exit non-zero, no UpdateService), so the registry stayed.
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

# --- Phase 1d: an undeclared Monitoring set out of band (go-to-k/cdkd#8554) ---
# Monitoring lives on the service REVISION, which a build before #8554 read
# only for a template declaring it: an undeclared one was drift-unknown, so
# one set out of band was never reported. Drift now reads it (drift only, no
# deploy call) and compares it against unset; `--revert` clears it.
# primary_resolution prints the PRIMARY deployment's revision's first metric
# resolution ("none" when it holds no metric configuration).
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
# The assertion a build before #8554 fails: it never compared the key.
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
# The carry: an ACCEPTED out-of-band Monitoring must survive Phase 2's
# in-place update, whose capture does not read the revision (no deploy call).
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

# --- Phase 2: an update omitting DesiredCount keeps the live count -------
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
# go-to-k/cdkd#8554: the accepted Monitoring is still live and still recorded
# after the in-place update (the drift-only key's carry): drift is clean on it.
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

# --- Phase 2b: an undeclared Service Connect set out of band (go-to-k/cdkd#8545) ---
# A regression arm, not #8545's proof (Phase 1b is): a build before #8545
# recorded `{Enabled: false}` for a service with none and compared that; the
# read now leaves it out, the capture lists it unset, and drift compares it.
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

# --- Phase 3: destroy ----------------------------------------------------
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
# go-to-k/cdkd#8545: the namespace Phase 2b enabled Service Connect in (ECS
# registered a Cloud Map service there) is gone too.
assert_gone "namespace ${NS_ID} (Phase 2b) still exists after destroy" aws servicediscovery get-namespace --id "${NS_ID}" --region "${REGION}"
echo "    namespace ${NS_ID} deleted"
assert_gone "VPC Lattice target group ${LATTICE_TG} (Phase 1b) still exists after destroy" aws vpc-lattice get-target-group --target-group-identifier "${LATTICE_TG}" --region "${REGION}"
echo "    VPC Lattice target group deleted"
assert_gone "ECS infrastructure role ${LATTICE_ROLE##*/} (Phase 1b) still exists after destroy" aws iam get-role --role-name "${LATTICE_ROLE##*/}"
echo "    ECS infrastructure role deleted"
assert_gone "Cloud Map service ${REGISTRY_ARN##*/} (Phase 1c) still exists after destroy" aws servicediscovery get-service --id "${REGISTRY_ARN##*/}" --region "${REGION}"
echo "    Cloud Map service deleted"

echo "[verify] PASS — a service whose template omits DesiredCount is created with 1, and an update omitting it keeps the live count"
