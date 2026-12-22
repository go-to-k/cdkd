#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")"

CDKD="node ../../../dist/cli.js"
PORT=18363
BASE="http://127.0.0.1:${PORT}"
TARGET="CdkdLocalStartCloudFrontFixture/SiteDist"

CDKD_PID=""
OUT_FILE=$(mktemp)
ROOT_BODY=$(mktemp)
MISS_BODY=$(mktemp)
TAMPER_DIR=""

cleanup() {
  echo "==> Cleanup: stopping the server"
  if [[ -n "${CDKD_PID}" ]] && kill -0 "${CDKD_PID}" 2>/dev/null; then
    kill -TERM "${CDKD_PID}" 2>/dev/null || true
    for _ in $(seq 1 40); do
      if ! kill -0 "${CDKD_PID}" 2>/dev/null; then break; fi
      sleep 0.25
    done
    kill -KILL "${CDKD_PID}" 2>/dev/null || true
  fi
  if [[ -f site/index.html.bak ]]; then
    mv -f site/index.html.bak site/index.html
  fi
  rm -f "${OUT_FILE}" "${ROOT_BODY}" "${MISS_BODY}"
  [[ -z "${TAMPER_DIR}" ]] || rm -rf "${TAMPER_DIR}"
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

fail() {
  echo "FAIL: $*" >&2
  echo "----- server output -----" >&2
  cat "${OUT_FILE}" >&2 || true
  exit 1
}

echo "==> Pre-test port sweep (${PORT})"
if lsof -ti "tcp:${PORT}" >/dev/null 2>&1; then
  lsof -ti "tcp:${PORT}" | xargs -r kill -9 || true
fi

echo "==> Installing fixture deps"
if [[ ! -d node_modules ]]; then
  vp install --prefer-offline
fi

echo "==> Booting: cdkd local start-cloudfront ${TARGET} --port ${PORT} --watch"
${CDKD} local start-cloudfront "${TARGET}" --port "${PORT}" --watch > "${OUT_FILE}" 2>&1 &
CDKD_PID=$!

echo "==> Waiting for the server banner"
BOOTED=0
for _ in $(seq 1 120); do
  if grep -q "CloudFront distribution serving on" "${OUT_FILE}"; then BOOTED=1; break; fi
  if ! kill -0 "${CDKD_PID}" 2>/dev/null; then fail "server exited before it was ready"; fi
  sleep 0.5
done
[[ "${BOOTED}" -eq 1 ]] || fail "server did not print its ready banner in time"

echo "==> GET / (default root object + viewer-response header)"
ROOT_HEADERS=$(curl -fsS -D - -o "${ROOT_BODY}" "${BASE}/") || fail "GET / failed"
grep -qi "root page" "${ROOT_BODY}" || fail "GET / did not serve the root index.html"
grep -qi "x-cdkd-fixture: start-cloudfront" <<<"${ROOT_HEADERS}" \
  || fail "viewer-response function header x-cdkd-fixture not present on GET /"

echo "==> GET /foo (viewer-request rewrite -> /foo/index.html)"
FOO_BODY=$(curl -fsS "${BASE}/foo") || fail "GET /foo failed"
grep -qi "foo page" <<<"${FOO_BODY}" \
  || fail "viewer-request rewrite did not resolve /foo to /foo/index.html"

echo "==> GET /does-not-exist (403 -> /404.html (200) SPA fallback)"
MISS_STATUS=$(curl -s -o "${MISS_BODY}" -w '%{http_code}' "${BASE}/does-not-exist") || true
[[ "${MISS_STATUS}" == "200" ]] || fail "missing key did not return the custom-error 200 (got ${MISS_STATUS})"
grep -qi "spa fallback" "${MISS_BODY}" || fail "missing key did not serve the /404.html custom-error page"

echo "==> --watch: edit site/index.html and expect the reload to serve it"
cp site/index.html site/index.html.bak
printf '<!doctype html><html><body><h1>reloaded root</h1></body></html>\n' > site/index.html
RELOADED=0
for _ in $(seq 1 120); do
  if curl -fsS "${BASE}/" 2>/dev/null | grep -qi "reloaded root"; then RELOADED=1; break; fi
  sleep 0.5
done
mv -f site/index.html.bak site/index.html
[[ "${RELOADED}" -eq 1 ]] || fail "--watch did not serve the edited site content after a reload"

echo "==> SIGTERM and verify the port is freed"
kill -TERM "${CDKD_PID}" 2>/dev/null || true
for _ in $(seq 1 40); do
  if ! kill -0 "${CDKD_PID}" 2>/dev/null; then break; fi
  sleep 0.25
done
kill -0 "${CDKD_PID}" 2>/dev/null && fail "server did not exit on SIGTERM"
CDKD_PID=""
sleep 0.5
if lsof -ti "tcp:${PORT}" >/dev/null 2>&1; then fail "port ${PORT} still bound after shutdown"; fi

# `../victim` holds its own page, so an origin that followed the escape would serve it.
echo "==> A BucketDeployment source escaping the assembly is refused"
TAMPER_DIR=$(mktemp -d)
cp -R cdk.out "${TAMPER_DIR}/cdk.out"
mkdir "${TAMPER_DIR}/victim"
printf '<!doctype html><html><body>victim page</body></html>\n' > "${TAMPER_DIR}/victim/index.html"
node -e '
  const fs = require("fs"), path = require("path");
  const dir = process.argv[1];
  let n = 0;
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith(".assets.json"))) {
    const m = JSON.parse(fs.readFileSync(path.join(dir, f), "utf-8"));
    for (const a of Object.values(m.files || {})) {
      if (a.source.packaging !== "zip") continue;
      a.source.path = "../victim";
      n++;
    }
    fs.writeFileSync(path.join(dir, f), JSON.stringify(m));
  }
  if (n === 0) { console.error("no directory file asset to tamper"); process.exit(1); }
' "${TAMPER_DIR}/cdk.out"
: > "${OUT_FILE}"
${CDKD} local start-cloudfront "${TARGET}" -a "${TAMPER_DIR}/cdk.out" --port "${PORT}" > "${OUT_FILE}" 2>&1 &
CDKD_PID=$!
for _ in $(seq 1 120); do
  kill -0 "${CDKD_PID}" 2>/dev/null || break
  if grep -q "CloudFront distribution serving on" "${OUT_FILE}"; then
    if curl -fsS "${BASE}/" 2>/dev/null | grep -qi "victim page"; then
      fail "the S3 origin served a directory outside the assembly"
    fi
    fail "start-cloudfront booted on an assembly whose S3 origin escapes it"
  fi
  sleep 0.5
done
kill -0 "${CDKD_PID}" 2>/dev/null && fail "start-cloudfront neither refused nor booted in time"
TAMPER_RC=0
wait "${CDKD_PID}" || TAMPER_RC=$?
CDKD_PID=""
[[ "${TAMPER_RC}" -ne 0 ]] || fail "start-cloudfront exited 0 on an assembly whose S3 origin escapes it"
grep -Eq "BucketDeployment source asset for bucket .* has source\.path=\.\./victim which resolves to [^ ]*victim, outside" "${OUT_FILE}" \
  || fail "start-cloudfront did not name the escaping S3 origin in its refusal"

echo "PASS: cdkd local start-cloudfront served the viewer-request -> S3 origin -> viewer-response pipeline, the SPA fallback, and a --watch reload, and refused an escaping S3 origin."
