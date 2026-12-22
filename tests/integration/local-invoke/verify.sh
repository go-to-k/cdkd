#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")"

CDKD="node ../../../dist/cli.js"
IMAGE="public.ecr.aws/lambda/nodejs:20"

# `capture` keeps stderr and lets the assertion run on failure; this block must match
# CANONICAL_CAPTURE_BLOCK in scripts/check-integ-capture-shape.ts.
capture() {
  local out err rc=0
  err="$(mktemp)"
  out="$("$@" 2>"${err}")" || rc=$?
  if [ "${rc}" -ne 0 ]; then
    echo "[verify] command exited ${rc}: $*" >&2
    echo "[verify] last stdout line: $(printf '%s\n' "${out}" | tail -1)" >&2
    echo "[verify] captured stderr (last 20 lines):" >&2
    tail -20 "${err}" >&2
    rm -f "${err}"
    return 0
  fi
  rm -f "${err}"
  printf '%s\n' "${out}" | tail -1
}
echo "==> Verifying Docker is available"
docker version --format '{{.Server.Version}}' >/dev/null

echo "==> Pulling ${IMAGE} (one-time, ~600MB)"
docker pull "${IMAGE}"

echo "==> Installing fixture deps"
if [[ ! -d node_modules ]]; then
  vp install --prefer-offline
fi

echo "==> Synthesizing fixture CDK app (and asserting the stdout/stderr split)"
SYNTH_OUT=$(mktemp)
SYNTH_ERR=$(mktemp)
# Each later EXIT `trap` replaces this one, so every temp file must be repeated in all later
# traps.
trap 'rm -f "${SYNTH_OUT}" "${SYNTH_ERR}"' EXIT
${CDKD} synth >"${SYNTH_OUT}" 2>"${SYNTH_ERR}"

grep -q '^Resources:' "${SYNTH_OUT}" || {
  echo "FAIL: cdkd synth stdout does not contain a top-level 'Resources:' key"
  echo "--- stdout ---"; cat "${SYNTH_OUT}"
  exit 1
}
for PROSE in 'Synthesizing CDK app' 'Synthesis complete' 'Output:'; do
  grep -qF "${PROSE}" "${SYNTH_OUT}" && {
    echo "FAIL: cdkd synth leaked prose onto stdout: ${PROSE}"
    echo "--- stdout ---"; cat "${SYNTH_OUT}"
    exit 1
  }
  grep -qF "${PROSE}" "${SYNTH_ERR}" || {
    echo "FAIL: cdkd synth prose missing from stderr (suppressed, not moved): ${PROSE}"
    echo "--- stderr ---"; cat "${SYNTH_ERR}"
    exit 1
  }
done
echo "    stdout: template only ($(wc -l <"${SYNTH_OUT}" | tr -d ' ') lines); stderr: prose ($(wc -l <"${SYNTH_ERR}" | tr -d ' ') lines)"

# Deep equality, since a scalar that changed type still parses. `yaml` resolves from the repo
# root's node_modules.
echo "==> Asserting cdkd synth stdout parses back to the template"
TEMPLATE_JSON=$(ls cdk.out/*.template.json 2>/dev/null | head -1 || true)
[ -n "${TEMPLATE_JSON}" ] || {
  echo "FAIL: no cdk.out/*.template.json to compare against -- the arm cannot run"
  exit 1
}
node --input-type=module -e "
import { readFileSync } from 'node:fs';
const YAML = await import('yaml');
const text = readFileSync(process.argv[1], 'utf8');
const json = JSON.parse(readFileSync(process.argv[2], 'utf8'));
// BOTH readers, because that is the guarantee: the emitter quotes anything
// either resolver would hand back changed, and \`yq\` is the 1.1 one. A
// default-reader-only arm cannot see a 1.1-specific hazard -- the \`<<\` merge
// key shipped past a whole review round for exactly that reason.
for (const schema of ['core', 'yaml-1.1']) {
  let parsed;
  try {
    parsed = YAML.parse(text, { schema });
  } catch (err) {
    console.error('FAIL: cdkd synth stdout is not valid YAML under the ' + schema + ' reader: ' + err.name + ' ' + (err.code ?? '') + ' -- ' + err.message.split('\n')[0]);
    process.exit(1);
  }
  if (JSON.stringify(parsed) !== JSON.stringify(json)) {
    console.error('FAIL: cdkd synth stdout parses under ' + schema + ' but does not equal the assembly template');
    console.error('--- parsed YAML ---'); console.error(JSON.stringify(parsed, null, 2).slice(0, 2000));
    console.error('--- template JSON ---'); console.error(JSON.stringify(json, null, 2).slice(0, 2000));
    process.exit(1);
  }
}
console.log('    stdout parses under both readers and deep-equals ' + process.argv[2]);
" "${SYNTH_OUT}" "${TEMPLATE_JSON}"

echo "==> Asserting cdkd list keeps stdout to the payload"
LIST_OUT=$(mktemp)
LIST_ERR=$(mktemp)
trap 'rm -f "${SYNTH_OUT}" "${SYNTH_ERR}" "${LIST_OUT}" "${LIST_ERR}"' EXIT
${CDKD} list --verbose >"${LIST_OUT}" 2>"${LIST_ERR}"

# `--verbose` guarantees log lines exist, so any leak onto stdout is detected.
while IFS= read -r LINE; do
  [[ -n "${LINE}" ]] || continue
  [[ "${LINE}" == "CdkdLocalInvokeFixture" ]] || {
    echo "FAIL: cdkd list stdout carried a non-payload line: ${LINE}"
    echo "--- stdout ---"; cat "${LIST_OUT}"
    exit 1
  }
done <"${LIST_OUT}"
grep -q 'DEBUG' "${LIST_ERR}" || {
  echo "FAIL: cdkd list --verbose produced no debug output on stderr, so this assertion proves nothing"
  echo "--- stderr ---"; cat "${LIST_ERR}"
  exit 1
}
echo "    stdout: ids only ($(wc -l <"${LIST_OUT}" | tr -d ' ') lines); stderr: debug ($(wc -l <"${LIST_ERR}" | tr -d ' ') lines)"

echo "==> [1/7] Invoking EchoHandler with default empty event"
RESULT_1=$(capture ${CDKD} local invoke CdkdLocalInvokeFixture/EchoHandler --no-pull)
echo "    response: ${RESULT_1}"
grep -q '"greeting":"hello"' <<<"${RESULT_1}" || {
  echo "FAIL: expected greeting=hello in response, got: ${RESULT_1}"
  exit 1
}
grep -q '"protoEnv":"unset"' <<<"${RESULT_1}" || {
  echo "FAIL: expected protoEnv=unset without --env-vars, got: ${RESULT_1}"
  exit 1
}

echo "==> [2/7] Invoking EchoHandler with --event payload"
EVENT_FILE=$(mktemp)
trap 'rm -f "${SYNTH_OUT}" "${SYNTH_ERR}" "${LIST_OUT}" "${LIST_ERR}" "${EVENT_FILE}"' EXIT
echo '{"key":"value","n":42}' > "${EVENT_FILE}"
RESULT_2=$(capture ${CDKD} local invoke CdkdLocalInvokeFixture/EchoHandler --event "${EVENT_FILE}" --no-pull)
echo "    response: ${RESULT_2}"
grep -q '"key":"value"' <<<"${RESULT_2}" || {
  echo "FAIL: expected echoed key=value, got: ${RESULT_2}"
  exit 1
}

echo "==> [3/7] Invoking EchoHandler with --env-vars Parameters block"
ENV_FILE=$(mktemp)
trap 'rm -f "${SYNTH_OUT}" "${SYNTH_ERR}" "${LIST_OUT}" "${LIST_ERR}" "${EVENT_FILE}" "${ENV_FILE}"' EXIT
# `__proto__` is deliberate: an env var with that name must reach the container.
echo '{"Parameters":{"GREETING":"overridden","__proto__":"proto-parameters"}}' > "${ENV_FILE}"
RESULT_3=$(capture ${CDKD} local invoke CdkdLocalInvokeFixture/EchoHandler --env-vars "${ENV_FILE}" --no-pull)
echo "    response: ${RESULT_3}"
grep -q '"greeting":"overridden"' <<<"${RESULT_3}" || {
  echo "FAIL: expected greeting=overridden, got: ${RESULT_3}"
  exit 1
}
grep -q '"protoEnv":"proto-parameters"' <<<"${RESULT_3}" || {
  echo "FAIL: expected the --env-vars __proto__ key delivered (issue #3515), got: ${RESULT_3}"
  exit 1
}

echo "==> [4/7] Invoking EchoHandler with --env-vars display-path key"
DP_ENV_FILE=$(mktemp)
trap 'rm -f "${SYNTH_OUT}" "${SYNTH_ERR}" "${LIST_OUT}" "${LIST_ERR}" "${EVENT_FILE}" "${ENV_FILE}" "${DP_ENV_FILE}"' EXIT
echo '{"CdkdLocalInvokeFixture/EchoHandler":{"GREETING":"path-key-overridden","__proto__":"proto-path-key"}}' > "${DP_ENV_FILE}"
RESULT_4=$(capture ${CDKD} local invoke CdkdLocalInvokeFixture/EchoHandler --env-vars "${DP_ENV_FILE}" --no-pull)
echo "    response: ${RESULT_4}"
grep -q '"greeting":"path-key-overridden"' <<<"${RESULT_4}" || {
  echo "FAIL: expected greeting=path-key-overridden, got: ${RESULT_4}"
  exit 1
}
grep -q '"protoEnv":"proto-path-key"' <<<"${RESULT_4}" || {
  echo "FAIL: expected the function-specific __proto__ key delivered (issue #3515), got: ${RESULT_4}"
  exit 1
}

echo "==> [5/7] Invoking InlineHandler (Code.ZipFile)"
INLINE_EVENT=$(mktemp)
trap 'rm -f "${SYNTH_OUT}" "${SYNTH_ERR}" "${LIST_OUT}" "${LIST_ERR}" "${EVENT_FILE}" "${ENV_FILE}" "${DP_ENV_FILE}" "${INLINE_EVENT}"' EXIT
echo '{"hi":"there"}' > "${INLINE_EVENT}"
RESULT_5=$(capture ${CDKD} local invoke CdkdLocalInvokeFixture/InlineHandler --event "${INLINE_EVENT}" --no-pull)
echo "    response: ${RESULT_5}"
grep -q '"inlineEcho":{"hi":"there"}' <<<"${RESULT_5}" || {
  echo "FAIL: expected inlineEcho={hi:there}, got: ${RESULT_5}"
  exit 1
}

echo "==> [6/7] Invoking EchoHandler with an UPPER-CASED AWS_REGION (region-case fold)"
RESULT_6=$(AWS_REGION=US-EAST-1 AWS_DEFAULT_REGION=US-EAST-1 capture ${CDKD} local invoke CdkdLocalInvokeFixture/EchoHandler --no-pull)
echo "    response: ${RESULT_6}"
grep -q '"awsRegion":"us-east-1"' <<<"${RESULT_6}" || {
  echo "FAIL: expected the container AWS_REGION to arrive canonical (us-east-1), got: ${RESULT_6}"
  exit 1
}
grep -q '"awsRegion":"US-EAST-1"' <<<"${RESULT_6}" && {
  echo "FAIL: container AWS_REGION carried the raw upper-cased spelling: ${RESULT_6}"
  exit 1
}
RESULT_6B=$(AWS_REGION=us-east-1 AWS_DEFAULT_REGION=us-east-1 capture ${CDKD} local invoke CdkdLocalInvokeFixture/EchoHandler --no-pull)
echo "    counter-case response: ${RESULT_6B}"
[ "${RESULT_6}" = "${RESULT_6B}" ] || {
  echo "FAIL: an already-canonical AWS_REGION must be byte-identical to the folded one"
  echo "  upper: ${RESULT_6}"
  echo "  lower: ${RESULT_6B}"
  exit 1
}

echo "==> [7/7] Handler log lines go to stderr, stdout is the payload alone"
INVOKE_OUT=$(mktemp)
INVOKE_ERR=$(mktemp)
trap 'rm -f "${SYNTH_OUT}" "${SYNTH_ERR}" "${LIST_OUT}" "${LIST_ERR}" "${EVENT_FILE}" "${ENV_FILE}" "${DP_ENV_FILE}" "${INLINE_EVENT}" "${INVOKE_OUT}" "${INVOKE_ERR}"' EXIT
${CDKD} local invoke CdkdLocalInvokeFixture/EchoHandler --no-pull >"${INVOKE_OUT}" 2>"${INVOKE_ERR}" || {
  echo "FAIL: cdkd local invoke exited non-zero"
  echo "--- stdout ---"; cat "${INVOKE_OUT}"
  echo "--- stderr (last 20 lines) ---"; tail -20 "${INVOKE_ERR}"
  exit 1
}
echo "    stdout: $(wc -l <"${INVOKE_OUT}" | tr -d ' ') line(s); stderr: $(wc -l <"${INVOKE_ERR}" | tr -d ' ') line(s)"
for LEAK in CDKD-2419-HANDLER-STDOUT-MARKER CDKD-2419-HANDLER-STDERR-MARKER 'START RequestId' 'REPORT RequestId'; do
  grep -qF "${LEAK}" "${INVOKE_OUT}" && {
    echo "FAIL: container output leaked onto the payload stream: ${LEAK}"
    echo "--- stdout ---"; cat "${INVOKE_OUT}"
    exit 1
  }
done
for MARKER in CDKD-2419-HANDLER-STDOUT-MARKER CDKD-2419-HANDLER-STDERR-MARKER; do
  grep -qF "${MARKER}" "${INVOKE_ERR}" || {
    echo "FAIL: handler log line ${MARKER} did not arrive on stderr (suppressed, or the handler stopped printing)"
    echo "--- stderr ---"; cat "${INVOKE_ERR}"
    exit 1
  }
done
[ "$(wc -l <"${INVOKE_OUT}" | tr -d ' ')" = "1" ] || {
  echo "FAIL: expected exactly one stdout line (the response payload)"
  echo "--- stdout ---"; cat "${INVOKE_OUT}"
  exit 1
}
node -e '
const text = require("node:fs").readFileSync(process.argv[1], "utf8");
const payload = JSON.parse(text);
if (payload.greeting !== "hello") {
  console.error("FAIL: stdout parsed but is not the EchoHandler response: " + text);
  process.exit(1);
}
console.log("    stdout parses as the response payload on its own");
' "${INVOKE_OUT}"

echo ""
echo "==> All 7 local-invoke tests passed"
