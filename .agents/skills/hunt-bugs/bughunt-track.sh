#!/usr/bin/env bash
# One sentinel file per owner; run add/verify/clear in one working tree, or set
# CDKD_BUGHUNT_OWNER, so they agree on the owner.

set -euo pipefail

# Sentinel dir sits at the main-tree root (via --git-common-dir) so this script and the gate hook
# agree from any worktree.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
GIT_COMMON_DIR="$(git -C "${SCRIPT_DIR}" rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)"
if [ -n "${GIT_COMMON_DIR}" ]; then
  REPO_ROOT="$(dirname "${GIT_COMMON_DIR}")"
else
  REPO_ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
fi
PENDING_DIR="${REPO_ROOT}/.markgate-bughunt-pending.d"
# Legacy single-file sentinel: the gate still honors it, so `clear` must remove it too.
LEGACY_SENTINEL="${REPO_ROOT}/.markgate-bughunt-pending"

owner_raw="${CDKD_BUGHUNT_OWNER:-}"
if [ -z "${owner_raw}" ]; then
  owner_raw="$(git -C "${SCRIPT_DIR}" rev-parse --show-toplevel 2>/dev/null || pwd)"
fi
OWNER_KEY="$(printf '%s' "${owner_raw}" | sed 's#[^A-Za-z0-9._-]#_#g')"
OWNER_FILE="${PENDING_DIR}/${OWNER_KEY}"

cmd="${1:-}"
shift || true

case "${cmd}" in
  add)
    if [ "$#" -eq 0 ]; then
      echo "usage: bughunt-track.sh add <Stack> [<Stack> ...]" >&2
      exit 2
    fi
    # The gate cannot read `$`-expanded names from the command text, so record
    # this session's stacks here; `+recorded` lifts its `+unreadable` hold.
    # Before the owner file, so no merge sees a pending stack it cannot attribute.
    if [ -n "${CLAUDE_CODE_SESSION_ID:-}" ]; then
      SESSIONS_DIR="${REPO_ROOT}/.markgate-bughunt-sessions.d"
      SESSION_FILE="${SESSIONS_DIR}/$(printf '%s' "${CLAUDE_CODE_SESSION_ID}" | sed 's#[^A-Za-z0-9._-]#_#g')"
      mkdir -p "${SESSIONS_DIR}"
      for stack in "$@"; do
        grep -qxF -- "${stack}" "${SESSION_FILE}" 2>/dev/null || echo "${stack}" >>"${SESSION_FILE}"
      done
      grep -qxF -- "${CLAUDE_CODE_SESSION_ID}" "${SESSIONS_DIR}/+recorded" 2>/dev/null \
        || echo "${CLAUDE_CODE_SESSION_ID}" >>"${SESSIONS_DIR}/+recorded"
    fi
    mkdir -p "${PENDING_DIR}"
    for stack in "$@"; do
      if ! grep -qxF "${stack}" "${OWNER_FILE}" 2>/dev/null; then
        echo "${stack}" >>"${OWNER_FILE}"
      fi
    done
    echo "tracked $# stack(s) under owner '${OWNER_KEY}'; bughunt-clean gate is now ARMED"
    ;;

  list)
    if [ "${1:-}" = "--all" ]; then
      found=0
      if [ -d "${PENDING_DIR}" ]; then
        for f in "${PENDING_DIR}"/*; do
          [ -e "${f}" ] || continue
          [ -s "${f}" ] || continue
          found=1
          while IFS= read -r stack; do
            [ -z "${stack}" ] && continue
            echo "$(basename "${f}")	${stack}"
          done <"${f}"
        done
      fi
      if [ -s "${LEGACY_SENTINEL}" ]; then
        found=1
        while IFS= read -r stack; do
          [ -z "${stack}" ] && continue
          echo "(legacy)	${stack}"
        done <"${LEGACY_SENTINEL}"
      fi
      [ "${found}" -eq 0 ] && echo "(no tracked stacks)"
    else
      if [ -s "${OWNER_FILE}" ]; then
        cat "${OWNER_FILE}"
      else
        echo "(no tracked stacks for owner '${OWNER_KEY}')"
      fi
    fi
    ;;

  verify)
    state_bucket=""
    region="${AWS_REGION:-us-east-1}"
    while [ "$#" -gt 0 ]; do
      case "$1" in
        --state-bucket) state_bucket="$2"; shift 2 ;;
        --region) region="$2"; shift 2 ;;
        *) echo "unknown arg: $1" >&2; exit 2 ;;
      esac
    done
    if [ -z "${state_bucket}" ]; then
      account="$(aws sts get-caller-identity --query Account --output text)"
      state_bucket="cdkd-state-${account}"
    fi
    if [ ! -s "${OWNER_FILE}" ]; then
      echo "no tracked stacks for owner '${OWNER_KEY}' — nothing to verify"
      exit 0
    fi
    fail=0
    err_file=$(mktemp)
    trap 'rm -f "${err_file}"' EXIT
    while IFS= read -r stack; do
      [ -z "${stack}" ] && continue
      key="cdkd/${stack}/${region}/state.json"
      if aws s3api head-object --bucket "${state_bucket}" --key "${key}" >/dev/null 2>&1; then
        echo "STILL PRESENT: s3://${state_bucket}/${key} — stack ${stack} not destroyed" >&2
        fail=1
      else
        echo "ok: ${stack} state.json is gone"
      fi
      # destroy leaves run-time Lambda log groups and a failed listing proves nothing; A/B stack
      # functions carry only the stack name's first 25 chars.
      # Nested state keys keep "~", but generated Lambda names use "-".
      log_stack="${stack//\~/-}"
      scopes=("${log_stack}")
      [ "${#log_stack}" -gt 25 ] && scopes+=("${log_stack:0:25}")
      for scope in "${scopes[@]}"; do
        for prefix in "/aws/lambda/${scope}-" "/aws/lambda/capacity-provider/${scope}-"; do
          if ! left=$(aws logs describe-log-groups --region "${region}" --log-group-name-prefix "${prefix}" \
            --query 'logGroups[].logGroupName' --output text 2>"${err_file}"); then
            echo "COULD NOT LIST log groups under ${prefix}: $(cat "${err_file}")" >&2
            fail=1
          elif [ -n "${left}" ] && [ "${left}" != "None" ]; then
            hint="run: bash tests/integration/cr-log-groups.sh ${region} ${scope}"
            [ "${scope}" != "${stack}" ] && hint="${hint}, once no other stack name starts with '${scope}' (it may own them)"
            echo "STILL PRESENT: log groups under ${prefix} — ${hint}" >&2
            fail=1
          fi
        done
      done
    done <"${OWNER_FILE}"
    if [ "${fail}" -ne 0 ]; then
      echo "verify FAILED — destroy the remaining stacks before clearing the gate" >&2
      exit 1
    fi
    echo "verify OK — every tracked stack's state.json and Lambda log groups (and an A/B stack's 25-character ones) are gone for owner '${OWNER_KEY}'"
    ;;

  clear)
    rm -f "${OWNER_FILE}" "${LEGACY_SENTINEL}"
    if [ -d "${PENDING_DIR}" ] && [ -z "$(ls -A "${PENDING_DIR}" 2>/dev/null)" ]; then
      rmdir "${PENDING_DIR}" 2>/dev/null || true
    fi
    echo "cleared owner '${OWNER_KEY}'; your commit, gh pr create and gh pr merge are released (a merge still waits on this session's stacks in other trees)"
    ;;

  *)
    echo "usage: bughunt-track.sh {add|verify|clear|list} ..." >&2
    exit 2
    ;;
esac
