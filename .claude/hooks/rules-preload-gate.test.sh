#!/usr/bin/env bash
# Smoke test for rules-preload-gate.sh (Codex `apply_patch`, deny-once per
# session per rule). A throwaway repo carries its own `.claude/rules/*.md`, so
# the cases do not move when the real rules corpus does.

set -u
HOOK="$(cd "$(dirname "$0")" && pwd)/rules-preload-gate.sh"
HOOK_RUNNER="${HOOK_BASH:-bash}"
HOOK_RUNNER="$(command -v "$HOOK_RUNNER" 2>/dev/null || printf '%s' "$HOOK_RUNNER")"
case "$HOOK_RUNNER" in /*) ;; *) HOOK_RUNNER="$PWD/$HOOK_RUNNER" ;; esac
pass=0; fail=0
ok(){ echo "  ok: $1"; pass=$((pass+1)); }
no(){ echo "  FAIL: $1"; fail=$((fail+1)); }
chk(){ [ "$1" = "$2" ] && ok "$3" || no "$3 (rc=$1 want $2)"; }

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
repo="$tmp/repo"
mkdir -p "$repo/.claude/rules" "$repo/src/a" "$tmp/state"
git -C "$repo" init -q -b main
cat > "$repo/.claude/rules/alpha.md" <<'EOF'
---
description: alpha
paths:
  - 'src/a/**'
  - "docs/*.md"
---
body mentioning paths:
  - 'tests/**'
EOF
cat > "$repo/.claude/rules/beta.md" <<'EOF'
---
description: beta
paths:
  - 'tests/**'
  - 'lib/**/z.ts'
---
EOF
cat > "$repo/.claude/rules/nopaths.md" <<'EOF'
# no frontmatter
paths:
  - 'src/**'
EOF

# pl <session> <cwd> <tool> <path>...   (an apply_patch payload)
pl(){
  python3 -c "
import json,sys
s,cwd,tool=sys.argv[1],sys.argv[2],sys.argv[3]
body=''.join('*** Update File: %s\n@@\n-a\n+b\n' % p for p in sys.argv[4:])
d={'turn_id':'t1','tool_name':tool,'cwd':cwd,
   'tool_input':{'command':'*** Begin Patch\n'+body+'*** End Patch\n'}}
if s: d['session_id']=s
print(json.dumps(d))" "$@"; }
run(){ TMPDIR="$tmp/state" "$HOOK_RUNNER" "$HOOK"; }

echo "== deny once, then allow =="
pl s1 "$repo" apply_patch src/a/x.ts | run 2>"$tmp/err"; chk $? 2 "first patch under a rule's glob is refused"
grep -q '\.claude/rules/alpha\.md' "$tmp/err" && ok "refusal names the rule file" || no "rule file not named"
grep -q 'matches src/a/x.ts' "$tmp/err" && ok "refusal names the matching path" || no "matching path not named"
grep -q 'beta\|nopaths' "$tmp/err" && no "refusal names a rule that does not match" || ok "only matching rules named"
pl s1 "$repo" apply_patch src/a/x.ts | run >/dev/null 2>&1; chk $? 0 "the retry passes"
pl s1 "$repo" apply_patch src/a/y.ts | run >/dev/null 2>&1; chk $? 0 "a later patch under an already-surfaced rule passes"

echo "== a new rule is surfaced, an old one is not repeated =="
pl s1 "$repo" apply_patch src/a/x.ts tests/t.test.ts | run 2>"$tmp/err"; chk $? 2 "a patch reaching a NEW rule is refused"
grep -q 'beta\.md' "$tmp/err" && ok "names the new rule" || no "new rule not named"
grep -q 'alpha\.md' "$tmp/err" && no "repeats an already-surfaced rule" || ok "does not repeat the surfaced rule"

echo "== per session =="
pl s2 "$repo" apply_patch src/a/x.ts | run >/dev/null 2>&1; chk $? 2 "another session is refused on its own first patch"

echo "== glob semantics =="
pl s3 "$repo" apply_patch lib/z.ts | run >/dev/null 2>&1; chk $? 2 "'**/' matches zero directories (lib/**/z.ts ~ lib/z.ts)"
pl s4 "$repo" apply_patch lib/q/r/z.ts | run >/dev/null 2>&1; chk $? 2 "'**/' matches several directories"
pl s5 "$repo" apply_patch docs/sub/x.md | run >/dev/null 2>&1; chk $? 0 "'*' does not cross '/' (docs/*.md !~ docs/sub/x.md)"
pl s5 "$repo" apply_patch docs/x.md | run >/dev/null 2>&1; chk $? 2 "a double-quoted glob is read too"
pl s6 "$repo" apply_patch other/x.ts | run >/dev/null 2>&1; chk $? 0 "a path no rule matches passes"
pl s7 "$repo" apply_patch src/b/x.ts | run >/dev/null 2>&1; chk $? 0 "a paths: list outside the frontmatter is ignored"

echo "== path resolution =="
pl s8 "$repo/src" apply_patch a/x.ts | run >/dev/null 2>&1; chk $? 2 "a relative path resolves against a SUBDIR cwd"
pl s9 "$repo" apply_patch "$repo/src/a/x.ts" | run >/dev/null 2>&1; chk $? 2 "an absolute path is read"
phys=$(cd "$repo" && pwd -P)
pl s10 "$phys" apply_patch src/a/x.ts | run >/dev/null 2>&1; chk $? 2 "a physical-path cwd is read"

echo "== lenient patch spellings =="
mk(){ python3 -c "
import json,sys
v,s,cwd=sys.argv[1:4]
core='*** Begin Patch\n*** Update File: src/a/x.ts\n@@\n-a\n+b\n*** End Patch\n'
text={'indent':core.replace('*** Update','  *** Update'),
      'crlf':core.replace('\n','\r\n'),
      'heredoc':\"apply_patch <<'EOF'\n\"+core+'EOF\n',
      'dotdot':core.replace('src/a/x.ts','other/../src/a/x.ts')}[v]
print(json.dumps({'session_id':s,'tool_name':'apply_patch','cwd':cwd,'tool_input':{'command':text}}))" "$@"; }
for v in indent crlf heredoc dotdot; do
  mk "$v" "sv-$v" "$repo" | run >/dev/null 2>&1; chk $? 2 "spelling '$v' still reaches the rule"
done

echo "== a path is matched against the rules of the tree it lives in =="
git -C "$repo" -c user.email=t@t -c user.name=t commit -q --allow-empty -m i
git -C "$repo" add -A >/dev/null 2>&1; git -C "$repo" -c user.email=t@t -c user.name=t commit -qm rules
git -C "$repo" worktree add -q "$repo/.claude/worktrees/feat" -b feat >/dev/null 2>&1
pl sw1 "$repo" apply_patch .claude/worktrees/feat/src/a/x.ts | run 2>"$tmp/err"; chk $? 2 "main-checkout cwd editing a nested worktree's file reaches that tree's rule"
grep -q 'worktrees/feat/.claude/rules/alpha.md' "$tmp/err" && ok "names the worktree's own rule file" || no "rule file not the worktree's: $(cat "$tmp/err")"
git -C "$repo" worktree add -q "$tmp/sibling" -b sib >/dev/null 2>&1
pl sw2 "$repo" apply_patch "$tmp/sibling/tests/t.test.ts" | run >/dev/null 2>&1; chk $? 2 "a sibling worktree's file reaches its rule"

pl stab "$repo" apply_patch "$(printf 'src/a/x\ty.ts')" | run >/dev/null 2>&1; chk $? 2 "a path containing a TAB still reaches its rule"

echo "== fail-open =="
pl "" "$repo" apply_patch src/a/x.ts | run >/dev/null 2>&1; chk $? 0 "no session_id => pass"
pl s11 "$repo" Bash src/a/x.ts | run >/dev/null 2>&1; chk $? 0 "a Bash payload printing a patch is not an edit"
mkdir -p "$tmp/norepo"
pl s12 "$tmp/norepo" apply_patch src/a/x.ts | run >/dev/null 2>&1; chk $? 0 "outside a git tree => pass"
: > "$tmp/state-file"
pl s13 "$repo" apply_patch src/a/x.ts | TMPDIR="$tmp/state-file" "$HOOK_RUNNER" "$HOOK" >/dev/null 2>&1
chk $? 0 "unwritable state => pass (a refusal it cannot record would repeat forever)"

echo ""
echo "rules-preload-gate.test: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
