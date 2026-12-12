#!/usr/bin/env bash
# Smoke test for lint-fix-on-edit.sh: runs `vp run lint:fix` exactly when an
# edit payload -- Claude Code's Write/Edit or Codex's apply_patch -- touched a
# .ts / .tsx file, never blocks, and prints nothing. `vp` is a PATH shim that
# records its argv.

set -u
HOOK="$(cd "$(dirname "$0")" && pwd)/lint-fix-on-edit.sh"
HOOK_RUNNER="${HOOK_BASH:-bash}"
HOOK_RUNNER="$(command -v "$HOOK_RUNNER" 2>/dev/null || printf '%s' "$HOOK_RUNNER")"
case "$HOOK_RUNNER" in /*) ;; *) HOOK_RUNNER="$PWD/$HOOK_RUNNER" ;; esac
pass=0; fail=0
ok(){ echo "  ok: $1"; pass=$((pass+1)); }
no(){ echo "  FAIL: $1"; fail=$((fail+1)); }

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/bin" "$tmp/repo"
git -C "$tmp/repo" init -q -b main
cat > "$tmp/bin/vp" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$tmp/vp.log"
pwd -P >> "$tmp/vp.pwd"
echo "vp output that must not reach the hook's stdout"
exit 1
EOF
chmod +x "$tmp/bin/vp"

# case <label> <want: run|skip> <json>
case_(){
  : > "$tmp/vp.log"; : > "$tmp/vp.pwd"
  out=$(printf '%s' "$3" | (cd "$tmp/repo" && PATH="$tmp/bin:$PATH" "$HOOK_RUNNER" "$HOOK"))
  rc=$?
  [ "$rc" = 0 ] || no "$1: exit $rc, want 0"
  [ -z "$out" ] || no "$1: printed to stdout"
  if [ "$2" = run ]; then
    grep -qx 'run lint:fix' "$tmp/vp.log" && ok "$1" || no "$1: lint:fix did not run"
  else
    [ -s "$tmp/vp.log" ] && no "$1: lint:fix ran" || ok "$1"
  fi
}
patch(){ python3 -c "
import json,sys
print(json.dumps({'tool_name':'apply_patch','cwd':sys.argv[1],'tool_input':{'command':
  '*** Begin Patch\n'+''.join('*** Add File: %s\n+x\n' % p for p in sys.argv[2:])+'*** End Patch\n'}}))" "$@"; }

case_ "Claude Edit of a .ts file" run '{"tool_name":"Edit","tool_input":{"file_path":"'"$tmp/repo"'/src/a.ts"}}'
case_ "Claude Write via tool_response.filePath" run '{"tool_name":"Write","tool_input":{},"tool_response":{"filePath":"'"$tmp/repo"'/a.tsx"}}'
case_ "Claude Edit of a .md file" skip '{"tool_name":"Edit","tool_input":{"file_path":"'"$tmp/repo"'/README.md"}}'
case_ "Codex apply_patch with a .ts path" run "$(patch "$tmp/repo" docs/a.md src/b.ts)"
case_ "Codex apply_patch without one" skip "$(patch "$tmp/repo" docs/a.md)"
case_ "Bash payload is not an edit" skip '{"tool_name":"Bash","tool_input":{"command":"*** Begin Patch\n*** Add File: a.ts\n*** End Patch"}}'
case_ "empty payload" skip ''

# The edited file's tree is linted, not the hook's cwd: a WORKTREE of the
# session's repo (repoB) is; an unrelated repository (other) never is, since
# `vp run` would execute that repository's own task.
git -C "$tmp/repo" -c user.email=t@t -c user.name=t commit -q --allow-empty -m i
git -C "$tmp/repo" worktree add -q "$tmp/repoB" -b b >/dev/null 2>&1
mkdir -p "$tmp/repoB/src" "$tmp/other"
git -C "$tmp/other" init -q -b main
case_ "edit in a worktree of the session's repo" run "{\"tool_name\":\"Edit\",\"cwd\":\"$tmp/repo\",\"tool_input\":{\"file_path\":\"$tmp/repoB/src/new/a.ts\"}}"
[ "$(cat "$tmp/vp.pwd")" = "$(cd "$tmp/repoB" && pwd -P)" ] && ok "lint:fix ran in the edited file's tree" || no "lint:fix ran in $(cat "$tmp/vp.pwd")"
case_ "edit in an unrelated repository" skip "{\"tool_name\":\"Edit\",\"cwd\":\"$tmp/repo\",\"tool_input\":{\"file_path\":\"$tmp/other/a.ts\"}}"

case_ "a .ts path in no git tree" skip '{"tool_name":"Edit","tool_input":{"file_path":"/nonexistent-cdkd-x/a.ts"}}'

# One patch spanning two trees lints each, once.
case_ "patch spanning two trees" run "$(patch "$tmp/repo" src/c.ts src/d.ts "$tmp/repoB/src/e.ts" "$tmp/other/f.ts")"
[ "$(sort "$tmp/vp.pwd" | tr '\n' ' ')" = "$( (cd "$tmp/repo" && pwd -P; cd "$tmp/repoB" && pwd -P) | sort | tr '\n' ' ')" ] \
  && ok "each edited tree linted exactly once" || no "linted: $(tr '\n' ' ' < "$tmp/vp.pwd")"

# A Markdown file quoting a patch: its hunk CONTEXT names no edit target.
case_ "quoted patch in hunk context" skip "$(python3 -c "
import json,sys
print(json.dumps({'tool_name':'apply_patch','cwd':sys.argv[1],'tool_input':{'command':
  '*** Begin Patch\n*** Update File: doc.md\n@@\n *** Add File: other/a.ts\n-x\n+y\n*** End Patch\n'}}))" "$tmp/repo")"

echo ""
echo "lint-fix-on-edit.test: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
