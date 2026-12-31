#!/usr/bin/env bash

set -euo pipefail

export AWS_PAGER=""
export AWS_CLI_AUTO_PROMPT=off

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

STACK="CdkdIntegPolicyFn"
REGION="${AWS_REGION:-us-east-1}"
export CDK_DEFAULT_REGION="${REGION}"
LOCAL_DIST="${PWD}/../../../dist/cli.js"
KEPT=(root/KeptIf root/KeptRef root/Replaced child/KeptIf child/KeptRef)
DELETED=(root/Dropped root/Replaced-v2 child/Dropped child/Replaced)

strip_ansi() { sed $'s/\x1b\\[[0-9;]*m//g'; }

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ -f "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --force >/dev/null 2>&1
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --yes >/dev/null 2>&1
  fi
  local p
  for p in "${KEPT[@]}" "${DELETED[@]}"; do
    aws ssm delete-parameter --region "${REGION}" --name "/${STACK}/${p}" >/dev/null 2>&1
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

param() { # usage: param <suffix> -> the value, or rc 1
  aws ssm get-parameter --region "${REGION}" --name "/${STACK}/$1" --query Parameter.Value --output text
}

policies() { # usage: policies <record> -> "<id>=<DeletionPolicy>/<UpdateReplacePolicy>" per SSM parameter
  aws s3 cp "s3://${STATE_BUCKET}/cdkd/$1/${REGION}/state.json" - --region "${REGION}" | node -e '
    const r = JSON.parse(require("fs").readFileSync(0, "utf8")).resources;
    const show = (v) => (v === undefined ? "-" : typeof v === "string" ? v : "UNRESOLVED");
    console.log(Object.keys(r).filter((id) => r[id].resourceType === "AWS::SSM::Parameter").sort()
      .map((id) => `${id}=${show(r[id].deletionPolicy)}/${show(r[id].updateReplacePolicy)}`).join(" "));'
}

echo "==> Phase 1: deploy records the resolved policies"
CDKD_TEST_UPDATE='' node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
WANT="Dropped=Delete/- KeptIf=Retain/- KeptRef=Retain/- Replaced=-/Retain"
CHILD="$(aws s3 ls "s3://${STATE_BUCKET}/cdkd/" --region "${REGION}" | awk '{print $2}' | grep -E "^${STACK}~" | tr -d '/')"
for record in "${STACK}" "${CHILD}"; do
  GOT="$(policies "${record}")"
  if [ "${GOT}" != "${WANT}" ]; then
    echo "FAIL: #9901: ${record} records '${GOT}', expected '${WANT}'" >&2
    exit 1
  fi
done
echo "    root and child: ${WANT}"

echo "==> Phase 2: an unchanged diff reports nothing"
DIFF_OUT="$(CDKD_TEST_UPDATE='' node "${LOCAL_DIST}" diff "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --fail 2>&1 | strip_ansi)" || {
  printf '%s\n' "${DIFF_OUT}" >&2
  echo "FAIL: #9901: an unchanged diff reported changes" >&2
  exit 1
}

echo "==> Phase 3: a replacement keeps the old resource its UpdateReplacePolicy retains"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes
if [ "$(param root/Replaced)" != "v" ] || [ "$(param root/Replaced-v2)" != "v" ]; then
  echo "FAIL: #9901: the replaced parameter was not kept beside the new one" >&2
  exit 1
fi

echo "==> Phase 4: destroy keeps what resolves to Retain and deletes the rest"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" destroy "${STACK}" --state-bucket "${STATE_BUCKET}" --region "${REGION}" --force
for p in "${DELETED[@]}"; do
  assert_gone "parameter /${STACK}/${p} still exists after destroy" aws ssm get-parameter --region "${REGION}" --name "/${STACK}/${p}"
done
for p in "${KEPT[@]}"; do
  if [ "$(param "${p}")" != "v" ]; then
    echo "FAIL: #9901: /${STACK}/${p} resolves to Retain, but the destroy deleted it" >&2
    exit 1
  fi
  aws ssm delete-parameter --region "${REGION}" --name "/${STACK}/${p}"
  assert_gone "parameter /${STACK}/${p} still exists after its own delete" aws ssm get-parameter --region "${REGION}" --name "/${STACK}/${p}"
done
for record in "${STACK}" "${CHILD}"; do
  assert_gone "state ${record}/${REGION}/state.json still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "cdkd/${record}/${REGION}/state.json"
done
echo "    ${#KEPT[@]} kept, ${#DELETED[@]} deleted, state gone"

trap - EXIT INT TERM
echo "[verify] PASS — policy-intrinsics"
