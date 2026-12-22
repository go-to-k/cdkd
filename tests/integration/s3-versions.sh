# Flat file on purpose: the coverage-matrix generators treat every directory under
# tests/integration/ as a fixture.

# Safety guard: an unset STACK under `set +eu` must not widen the prefix and delete other stacks'
# live state.
_s3v_check_prefix() {
  local prefix="$1" rest stack region
  case "${prefix}" in
    */) ;;
    *) echo "FAIL: s3-versions: prefix must end in '/' (got '${prefix}')" >&2; return 1 ;;
  esac
  rest="${prefix#cdkd/}"
  if [ "${rest}" = "${prefix}" ]; then
    echo "FAIL: s3-versions: prefix must start with 'cdkd/' (got '${prefix}')" >&2
    return 1
  fi
  stack="${rest%%/*}"
  rest="${rest#*/}"
  region="${rest%%/*}"
  if [ -z "${stack}" ] || [ -z "${region}" ]; then
    echo "FAIL: s3-versions: refusing to sweep '${prefix}' - stack and region segments must both be non-empty" >&2
    return 1
  fi
  return 0
}

# Capture, don't pipe, so a failed LIST is not read as empty; never merge stderr (2>&1) into the
# row stream.
_s3v_rows() {
  local bucket="$1" scope="$2" query="$3" rows err errfile rc
  errfile="$(mktemp 2>/dev/null)" || errfile=""
  if [ -n "${errfile}" ]; then
    rows="$(aws s3api list-object-versions --bucket "${bucket}" \
      --prefix "${scope}" --query "${query}" --output text 2>"${errfile}")"
    rc=$?
    err="$(cat "${errfile}" 2>/dev/null)"
    rm -f "${errfile}"
  else
    rows="$(aws s3api list-object-versions --bucket "${bucket}" \
      --prefix "${scope}" --query "${query}" --output text 2>/dev/null)"
    rc=$?
    err="<stderr unavailable: mktemp failed>"
  fi
  if [ "${rc}" -ne 0 ]; then
    echo "WARN: s3-versions: could not list versions under s3://${bucket}/${scope}: ${err}" >&2
    return 1
  fi
  [ -n "${rows}" ] || return 0
  printf '%s\n' "${rows}"
  return 0
}

# The parentheses in these queries are load-bearing: `[Versions, DeleteMarkers][][?...]` returns
# empty.
_s3v_prefix_query() {
  if [ "${1:-all}" = "noncurrent" ]; then
    printf '%s' '([Versions, DeleteMarkers][])[?IsLatest==`false`][].[Key,VersionId]'
  else
    printf '%s' '([Versions, DeleteMarkers][])[].[Key,VersionId]'
  fi
}

_s3v_key_query() {
  if [ "${2:-all}" = "noncurrent" ]; then
    printf '%s' "([Versions, DeleteMarkers][])[?Key=='$1' && IsLatest==\`false\`][].[Key,VersionId]"
  else
    printf '%s' "([Versions, DeleteMarkers][])[?Key=='$1'][].[Key,VersionId]"
  fi
}

# Keep `--output json`: the "Errors" match below misses failures under an ambient text or yaml
# output format.
_s3v_flush_batch() {
  local bucket="$1" objects="$2" out
  if ! out="$(aws s3api delete-objects --bucket "${bucket}" --output json \
      --delete "{\"Objects\":[${objects}],\"Quiet\":true}" 2>&1)"; then
    echo "WARN: s3-versions: delete-objects batch failed on s3://${bucket}: ${out}" >&2
    return 1
  fi
  case "${out}" in
    *'"Errors"'*)
      echo "WARN: s3-versions: delete-objects reported per-object errors: ${out}" >&2
      return 1
      ;;
  esac
  return 0
}

# Feed with `printf '%s\n'` and keep `|| [ -n "${key}" ]`, or the last row is lost. Quoted keys
# cannot go into the hand-built JSON.
_s3v_delete_rows() {
  local bucket="$1" key vid objects="" n=0 _s3v_out
  while IFS=$'\t' read -r key vid || [ -n "${key}" ]; do
    if [ -z "${key}" ] || [ -z "${vid}" ]; then continue; fi
    if [ "${vid}" = "None" ]; then continue; fi
    case "${key}${vid}" in
      *'"'* | *'\'*)
        if ! _s3v_out="$(aws s3api delete-object --bucket "${bucket}" --key "${key}" \
            --version-id "${vid}" --output json 2>&1)"; then
          echo "WARN: s3-versions: single-object delete failed for a quoted key under s3://${bucket}: ${_s3v_out}" >&2
        fi
        continue
        ;;
    esac
    objects="${objects}${objects:+,}{\"Key\":\"${key}\",\"VersionId\":\"${vid}\"}"
    n=$((n + 1))
    if [ "${n}" -ge 1000 ]; then
      _s3v_flush_batch "${bucket}" "${objects}" || true
      objects=""
      n=0
    fi
  done
  if [ "${n}" -gt 0 ]; then
    _s3v_flush_batch "${bucket}" "${objects}" || true
  fi
  return 0
}

# The trailing '/' stops CdkdFoo matching CdkdFooBar. Nested children, the exports index and CR
# responses are sibling prefixes, not covered.
s3_stack_prefix() {
  printf 'cdkd/%s/%s/\n' "${1:-}" "${2:-}"
}

# Use `all` only after the destroy itself succeeded (PIPESTATUS[0] if piped); otherwise
# `noncurrent`, which keeps live state.
s3_purge_prefix_versions() {
  local bucket="$1" prefix="$2" mode="${3:-all}" query pass rows
  [ -n "${bucket}" ] || return 0
  _s3v_check_prefix "${prefix}" || return 1
  query="$(_s3v_prefix_query "${mode}")"
  for pass in 1 2 3 4 5; do
    rows="$(_s3v_rows "${bucket}" "${prefix}" "${query}")" || return 1
    [ -n "${rows}" ] || return 0
    printf '%s\n' "${rows}" | _s3v_delete_rows "${bucket}"
  done
  return 0
}

s3_purge_key_versions() {
  local bucket="$1" key="$2" mode="${3:-all}" query pass rows
  [ -n "${bucket}" ] || return 0
  if [ -z "${key}" ]; then
    echo "FAIL: s3-versions: s3_purge_key_versions needs a key" >&2
    return 1
  fi
  query="$(_s3v_key_query "${key}" "${mode}")"
  for pass in 1 2 3 4 5; do
    rows="$(_s3v_rows "${bucket}" "${key}" "${query}")" || return 1
    [ -n "${rows}" ] || return 0
    printf '%s\n' "${rows}" | _s3v_delete_rows "${bucket}"
  done
  return 0
}

# Count rows, never length() (--query is per page). Keep the prefix check: a malformed prefix
# would count as a clean 0.
s3_count_versions() {
  local bucket="$1" prefix="$2" mode="${3:-all}" rows
  _s3v_check_prefix "${prefix}" || return 1
  rows="$(_s3v_rows "${bucket}" "${prefix}" "$(_s3v_prefix_query "${mode}")")" || return 1
  printf '%s\n' "${rows}" | awk 'NF{n++} END{print n+0}'
  return 0
}

s3_count_key_versions() {
  local bucket="$1" key="$2" mode="${3:-all}" rows
  if [ -z "${key}" ]; then
    echo "FAIL: s3-versions: s3_count_key_versions needs a key" >&2
    return 1
  fi
  rows="$(_s3v_rows "${bucket}" "${key}" "$(_s3v_key_query "${key}" "${mode}")")" || return 1
  printf '%s\n' "${rows}" | awk 'NF{n++} END{print n+0}'
  return 0
}

# Defaults to `noncurrent`: a shared key's current object may belong to another writer and must
# survive.
s3_assert_key_versions_swept() {
  local bucket="$1" key="$2" mode="${3:-noncurrent}" desc="${4:-key teardown}" n
  if ! n="$(s3_count_key_versions "${bucket}" "${key}" "${mode}")"; then
    echo "FAIL: ${desc}: could not count ${mode} versions of s3://${bucket}/${key}." >&2
    echo "      An unverified sweep is not a clean teardown - failing rather than assuming." >&2
    exit 1
  fi
  if [ "${n}" -ne 0 ]; then
    echo "FAIL: ${desc}: ${n} ${mode} version(s) survive for s3://${bucket}/${key}." >&2
    echo "      Inspect with:" >&2
    echo "        aws s3api list-object-versions --bucket ${bucket} --prefix ${key}" >&2
    exit 1
  fi
  echo "    OK: ${desc}: 0 ${mode} versions for s3://${bucket}/${key}"
}

s3_assert_versions_swept() {
  local bucket="$1" prefix="$2" desc="${3:-state teardown}" n
  if ! _s3v_check_prefix "${prefix}"; then
    echo "FAIL: ${desc}: refusing to certify a teardown against the malformed prefix '${prefix}'." >&2
    echo "      A prefix that names no stack lists nothing, so the count would be a truthful 0" >&2
    echo "      about the wrong key space - a vacuous pass, which is the failure this assertion exists to catch." >&2
    exit 1
  fi
  if ! n="$(s3_count_versions "${bucket}" "${prefix}")"; then
    echo "FAIL: ${desc}: could not list object versions under s3://${bucket}/${prefix}." >&2
    echo "      An unverified sweep is not a clean teardown - failing rather than assuming." >&2
    exit 1
  fi
  if [ "${n}" -ne 0 ]; then
    echo "FAIL: ${desc}: ${n} object version(s)/delete marker(s) survive under s3://${bucket}/${prefix}." >&2
    echo "      The state bucket is VERSIONED, so 'aws s3 rm' only wrote a delete marker: everything" >&2
    echo "      this fixture ever put in state - including any seeded secret plaintext - is still" >&2
    echo "      readable via GetObjectVersion. Inspect with:" >&2
    echo "        aws s3api list-object-versions --bucket ${bucket} --prefix ${prefix}" >&2
    exit 1
  fi
  echo "    OK: ${desc}: 0 surviving object versions under s3://${bucket}/${prefix}"
}
