#!/usr/bin/env bash
# Smoke test for tla-sync-gate.sh.
#
# Drives the gate with a mocked markgate whose verdict ($MG_VERDICT) and
# `status --explain` scope ($MG_SCOPE) the case pins, so it runs the same
# whatever the local marker state. Run from the repo root:
#   bash .claude/hooks/tla-sync-gate.test.sh

set -u
# gate_target_is_foreign reads GH_REPO from the environment (see
# integ-schema-migration-gate.test.sh).
unset GH_REPO GH_HOST

HOOKS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HOOK="$HOOKS_DIR/tla-sync-gate.sh"
HOOK_RUN="${HOOK_BASH:-bash}"

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

BIN="$TMP/bin"
mkdir -p "$BIN"
MG_LOG="$TMP/mg-log"

# markgate: verify -> MG_VERDICT (fresh|stale|error); status --explain prints a
# `scope:` block of $MG_SCOPE (space-separated; "-" = omit the block).
cat > "$BIN/markgate" <<MG_EOF
#!/usr/bin/env bash
echo "\$PWD|\$*" >> "$MG_LOG"
case "\$1" in
  verify)
    case "\${MG_VERDICT:-stale}" in fresh) exit 0 ;; error) exit 2 ;; *) exit 1 ;; esac ;;
  status)
    if [ "\${MG_SCOPE:-}" != "-" ]; then
      echo "scope:" >&2
      for f in \${MG_SCOPE:-}; do echo "  \$f" >&2; done
    fi
    echo "state: stale (digest differs)"
    exit 0 ;;
esac
exit 1
MG_EOF
cat > "$BIN/mise" <<'MISE_EOF'
#!/usr/bin/env bash
if [ "$1" = "exec" ] && [ "$2" = "--" ]; then shift 2; exec "$@"; fi
exit 1
MISE_EOF
chmod +x "$BIN"/*
export PATH="$BIN:$PATH"

# A repo that declares the gate (the real repo's shape).
REPO="$TMP/repo"
git init -q -b feat/x "$REPO"
git -C "$REPO" -c user.email=t@t -c user.name=t commit -q --allow-empty -m init
printf 'gates:\n  tla-sync:\n    hash: diff\n    base: origin/main\n    include:\n      - "specs/tla/**"\n' \
  > "$REPO/.markgate.yml"

# A repo that declares OTHER gates only: `none` for tla-sync.
OTHER="$TMP/other"
git init -q -b feat/x "$OTHER"
git -C "$OTHER" -c user.email=t@t -c user.name=t commit -q --allow-empty -m init
printf 'gates:\n  check:\n    hash: files\n    include:\n      - "src/**"\n' > "$OTHER/.markgate.yml"

pass=0
fail=0
fail_log=""

payload() { printf '{"cwd":"%s","tool_input":{"command":"%s"}}' "$1" "$2"; }

# run_case <name> <want rc> <cwd> <command> [want text in stderr]
run_case() {
  local name="$1" want="$2" cwd="$3" command="$4" text="${5:-}" out rc
  : > "$MG_LOG"
  out=$(payload "$cwd" "$command" | "$HOOK_RUN" "$HOOK" 2>&1)
  rc=$?
  if [ "$rc" -ne "$want" ]; then
    fail=$((fail + 1)); fail_log="$fail_log\n  FAIL $name: rc=$rc want=$want\n$(printf '%s' "$out" | sed 's/^/      | /')"
    return
  fi
  if [ -n "$text" ] && ! printf '%s' "$out" | grep -qF -- "$text"; then
    fail=$((fail + 1)); fail_log="$fail_log\n  FAIL $name: stderr lacks [$text]\n$(printf '%s' "$out" | sed 's/^/      | /')"
    return
  fi
  pass=$((pass + 1))
}

export MG_VERDICT=stale MG_SCOPE="specs/tla/lock/CdkdLock.tla"
run_case "not a merge passes" 0 "$REPO" "gh pr view 1"
run_case "stale marker, in-scope delta blocks" 2 "$REPO" "gh pr merge 1 --squash" \
  "this branch changes 1 file(s) the TLA+ models cite"
run_case "the refusal names the skill" 2 "$REPO" "gh pr merge 1 --squash" "/tla-sync"
run_case "--auto blocks too" 2 "$REPO" "gh pr merge 1 --auto --squash"
run_case "cd <path> && merge resolves the target" 2 "$TMP" "cd $REPO && gh pr merge 1 --squash"
if grep -q "^$REPO|verify tla-sync" "$MG_LOG"; then pass=$((pass + 1)); else
  fail=$((fail + 1)); fail_log="$fail_log\n  FAIL markgate ran in the resolved target: $(cat "$MG_LOG")"; fi
run_case "gh -C <path> resolves the target" 2 "$TMP" "gh -C $REPO pr merge 1 --squash"
run_case "an unreadable target refuses" 2 "$REPO" "cd \$W && gh pr merge 1 --squash"

MG_SCOPE="" run_case "stale marker, empty scope passes" 0 "$REPO" "gh pr merge 1 --squash"
MG_SCOPE="-" run_case "no scope block refuses" 2 "$REPO" "gh pr merge 1 --squash" "printed no \`scope:\` block"
MG_VERDICT=fresh run_case "fresh marker passes" 0 "$REPO" "gh pr merge 1 --squash"
MG_VERDICT=error run_case "markgate rc 2 refuses as unevaluable" 2 "$REPO" "gh pr merge 1 --squash"

# A sibling repo with no `tla-sync` gate: the gate is cdkd's own, so it passes.
# (cdkd's own .markgate.yml losing the gate is fenced by
# tests/unit/scripts/tla-sync-scope.test.ts, not here.)
run_case "a foreign repo without the gate passes" 0 "$OTHER" "gh pr merge 1 --squash"

# Not a git repository: nothing to gate.
mkdir -p "$TMP/plain"
run_case "outside a git repo passes" 0 "$TMP/plain" "gh pr merge 1 --squash"

echo "tla-sync-gate.test.sh  total: $((pass + fail))  pass: $pass  fail: $fail"
if [ "$fail" -gt 0 ]; then
  printf '%b\n' "$fail_log"
  exit 1
fi
