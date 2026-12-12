#!/usr/bin/env bash
# Smoke test for worktree-owner-gate.sh.
#
# Uses a REAL git repo with a REAL linked worktree, because the hook's whole
# discrimination is "linked worktree vs main tree", which only a real
# `git worktree add` produces (`--git-dir` resolving to
# `<common>/worktrees/<name>`).

set -u
HOOK="$(cd "$(dirname "$0")" && pwd)/worktree-owner-gate.sh"
# `HOOK_BASH=<path>` runs the HOOK under that interpreter, not merely this
# suite -- the same shim the sibling suites carry (see hooks.md, "Running the
# SUITE under 3.2 does not run the HOOK under 3.2"). `run-tests.sh` exports it
# alongside each shell it drives; a bare `bash "$HOOK"` took PATH's bash.
HOOK_RUNNER="${HOOK_BASH:-bash}"
HOOK_RUNNER="$(command -v "$HOOK_RUNNER" 2>/dev/null || printf '%s' "$HOOK_RUNNER")"
case "$HOOK_RUNNER" in /*) ;; *) HOOK_RUNNER="$PWD/$HOOK_RUNNER" ;; esac
pass=0; fail=0
ok(){ echo "  ok: $1"; pass=$((pass+1)); }
no(){ echo "  FAIL: $1"; fail=$((fail+1)); }
chk(){ [ "$1" = "$2" ] && ok "$3" || no "$3 (rc=$1 want $2)"; }

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
main="$tmp/main"
mkdir -p "$main"
git -C "$main" init -q -b main
git -C "$main" config user.email t@t; git -C "$main" config user.name t
# Repo opt-in signal (issue #1259 convention).
touch "$main/.markgate.yml"
echo base > "$main/f.txt"
git -C "$main" add -A; git -C "$main" commit -qm init
wt="$tmp/wt"
git -C "$main" worktree add -q "$wt" -b feat/x >/dev/null 2>&1
WGD=$(git -C "$wt" rev-parse --absolute-git-dir)

# pl <session> <path> [<field> [<cwd>]]
#   $1 session id (empty => omitted from the payload)
#   $2 target path
#   $3 which tool_input key carries it: `file_path` (default, the Edit / Write
#      shape), `notebook_path` (the NotebookEdit shape -- that tool names its
#      target so, and `file_path` is absent), or `none` (neither key, so the
#      hook falls back to the payload cwd). `tool_name` is set to match; the
#      hook does not read it, which is itself a property worth keeping visible.
#   $4 payload cwd (default: the worktree). A case about WHICH path the hook
#      resolves must put the cwd somewhere else, or the cwd fallback answers
#      identically and the case discriminates nothing.
pl(){
  python3 -c "
import json,sys
field=sys.argv[4]
tool={'notebook_path':'NotebookEdit','none':'Edit'}.get(field,'Edit')
ti={} if field=='none' else {field:sys.argv[2]}
d={'tool_name':tool,'tool_input':ti,'cwd':sys.argv[3]}
if sys.argv[1]: d['session_id']=sys.argv[1]
print(json.dumps(d))" "$1" "$2" "${4:-$wt}" "${3:-file_path}"; }

rm -f "$WGD/session-owner"

echo "== claim / re-entry =="
pl sessA "$wt/f.txt" | "$HOOK_RUNNER" "$HOOK" >/dev/null 2>&1; chk $? 0 "first edit allowed"
grep -q sessA "$WGD/session-owner" 2>/dev/null && ok "sentinel records the owner" || no "no sentinel"
pl sessA "$wt/f.txt" | "$HOOK_RUNNER" "$HOOK" >/dev/null 2>&1; chk $? 0 "same session re-edits"

echo "== the incident: a second session =="
pl sessB "$wt/f.txt" | "$HOOK_RUNNER" "$HOOK" 2>"$tmp/err"; chk $? 2 "foreign session BLOCKED"
grep -q "owned by another session" "$tmp/err" && ok "message names the cause" || no "message unclear"
grep -q "session-owner" "$tmp/err" && ok "message gives the release command" || no "no release command"
grep -q "sessA" "$tmp/err" && ok "message names the owner" || no "owner not named"

echo "== fail-open cases =="
pl "" "$wt/f.txt" | "$HOOK_RUNNER" "$HOOK" >/dev/null 2>&1; chk $? 0 "no session_id => pass"
pl sessB "$main/f.txt" | "$HOOK_RUNNER" "$HOOK" >/dev/null 2>&1; chk $? 0 "MAIN tree is not gated here"
pl sessB "$tmp/outside.txt" | "$HOOK_RUNNER" "$HOOK" >/dev/null 2>&1; chk $? 0 "path outside any repo => pass"

echo "== non-opted-in repo (no .markgate.yml) =="
# The opt-in marker is resolved from the TARGET's own toplevel, which for a
# linked worktree is the worktree's checkout — not the main tree's. Removing
# it from `$main` alone leaves `$wt/.markgate.yml` in place and the gate
# (correctly) still fires; the first version of this test made exactly that
# mistake and read as a hook bug.
rm -f "$wt/.markgate.yml"
pl sessB "$wt/f.txt" | "$HOOK_RUNNER" "$HOOK" >/dev/null 2>&1; chk $? 0 "repo without .markgate.yml => pass"
git -C "$wt" checkout -q -- .markgate.yml

echo "== stale owner takeover =="
printf 'sessOLD 2020-01-01T00:00:00Z\n' > "$WGD/session-owner"
pl sessB "$wt/f.txt" | "$HOOK_RUNNER" "$HOOK" >/dev/null 2>&1; chk $? 0 "owner past TTL => allowed"
grep -q sessB "$WGD/session-owner" && ok "ownership transferred" || no "ownership not transferred"

echo "== fresh owner is NOT stolen =="
printf 'sessA %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$WGD/session-owner"
pl sessB "$wt/f.txt" | "$HOOK_RUNNER" "$HOOK" >/dev/null 2>&1; chk $? 2 "recent owner still blocks"

echo "== the sentinel is itself gated (2026-08-10 bypass) =="
# The sentinel lives INSIDE the git dir, which has no work tree, so
# `rev-parse --show-toplevel` fails on it and the repo opt-in check used to
# fall through to a pass. That made the LOCK the one file the lock did not
# protect: a foreign session could take the worktree with a single Write.
printf 'sessA %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$WGD/session-owner"
pl sessB "$WGD/session-owner" | "$HOOK_RUNNER" "$HOOK" 2>"$tmp/err"; chk $? 2 "foreign session cannot WRITE the sentinel"
grep -q "This file IS the lock" "$tmp/err" && ok "message says the write IS a takeover" || no "takeover framing missing"
grep -q "presumed LIVE" "$tmp/err" && ok "message refuses the dead-owner inference" || no "no presume-live guidance"
grep -q "ASK THE MAINTAINER FIRST" "$tmp/err" && ok "message routes to the maintainer" || no "no maintainer escalation"
grep -q sessA "$WGD/session-owner" && ok "sentinel still records the original owner" || no "sentinel was overwritten"

# The owner refreshing its own claim, and claiming a stale/absent one, must
# still work — the guard tailors the message, it does not add a new rule.
pl sessA "$WGD/session-owner" | "$HOOK_RUNNER" "$HOOK" >/dev/null 2>&1; chk $? 0 "owner may write its own sentinel"
printf 'sessOLD 2020-01-01T00:00:00Z\n' > "$WGD/session-owner"
pl sessB "$WGD/session-owner" | "$HOOK_RUNNER" "$HOOK" >/dev/null 2>&1; chk $? 0 "stale sentinel may be claimed by writing it"
rm -f "$WGD/session-owner"
pl sessB "$WGD/session-owner" | "$HOOK_RUNNER" "$HOOK" >/dev/null 2>&1; chk $? 0 "absent sentinel may be claimed by writing it"

# Opt-in still applies on the sentinel path: it is resolved from the linked
# worktree's own checkout via `<git dir>/gitdir`, not from the main tree.
rm -f "$wt/.markgate.yml"
printf 'sessA %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$WGD/session-owner"
pl sessB "$WGD/session-owner" | "$HOOK_RUNNER" "$HOOK" >/dev/null 2>&1; chk $? 0 "non-opted-in repo => sentinel write passes"
git -C "$wt" checkout -q -- .markgate.yml
printf 'sessA %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$WGD/session-owner"

echo "== NotebookEdit: the notebook_path fallback (go-to-k/cdkd#2794) =="
# Every payload above carries `file_path`, so the second branch of
# `.tool_input.file_path // .tool_input.notebook_path // ""` was reached by no
# case: deleting `.tool_input.notebook_path //` from the hook left the suite
# green (measured). Both polarities, with `notebook_path` and NO `file_path`.
#
# The payload cwd is the MAIN tree, deliberately: with the fallback deleted the
# target collapses to the cwd, and a cwd that is itself the worktree makes the
# cwd fallback claim and refuse exactly as the field would -- the first draft
# of these cases sat green over the deleted branch for that reason. The main
# tree is not gated, so a hook that lost the field answers 0 on both.
rm -f "$WGD/session-owner"
pl sessA "$wt/f.ipynb" notebook_path "$main" | "$HOOK_RUNNER" "$HOOK" >/dev/null 2>&1; chk $? 0 "NotebookEdit {notebook_path} from a main-tree cwd claims the FILE's worktree"
grep -q sessA "$WGD/session-owner" 2>/dev/null && ok "sentinel records the notebook writer" || no "notebook write claimed nothing"
pl sessB "$wt/f.ipynb" notebook_path "$main" | "$HOOK_RUNNER" "$HOOK" 2>"$tmp/err"; chk $? 2 "foreign session's NotebookEdit {notebook_path} BLOCKED"
grep -q "sessA" "$tmp/err" && ok "notebook refusal names the owner" || no "notebook refusal did not name the owner"
# The consequence the fallback prevents, pinned as the third shape: with
# NEITHER key the hook resolves the payload CWD. From the worktree that still
# refuses a foreign session (the cwd IS the worktree); from the main tree it
# passes, which is what a NotebookEdit stripped of its field would do -- the
# quiet mis-scoping the issue describes. Both directions, so the fallback is
# pinned to the CWD rather than to a pass or to a refusal.
# The sentinel is seeded EXPLICITLY here rather than inherited from the case
# above: a reviewer measured that this case reddened under the fallback
# mutation only because the previous case had failed to claim, which is state
# dependence, not discrimination. Seeded, it asks its own question.
printf 'sessA %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$WGD/session-owner"
pl sessB "$wt/f.ipynb" none | "$HOOK_RUNNER" "$HOOK" >/dev/null 2>&1; chk $? 2 "neither key, cwd = the worktree => judged against the cwd, refused"
pl sessB "$wt/f.ipynb" none "$main" | "$HOOK_RUNNER" "$HOOK" >/dev/null 2>&1; chk $? 0 "neither key, cwd = the main tree => judged against the cwd, passes"
printf 'sessA %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$WGD/session-owner"

echo "== Codex apply_patch: every patched path is judged =="
# Codex sends ONE `apply_patch` call with no `file_path`; its paths live in the
# patch text (`.tool_input.command`). The cwd is the MAIN tree in each case, so
# a hook that ignored the patch and fell back to the cwd would pass them all.
plcx(){ # <session> <cwd> <path>...
  python3 -c "
import json,sys
s,cwd=sys.argv[1],sys.argv[2]
body=''.join('*** Update File: %s\n@@\n-a\n+b\n' % p for p in sys.argv[3:])
print(json.dumps({'session_id':s,'turn_id':'t1','tool_name':'apply_patch','cwd':cwd,
  'tool_input':{'command':'*** Begin Patch\n'+body+'*** End Patch\n'}}))" "$@"; }
printf 'sessA %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$WGD/session-owner"
plcx sessB "$main" "$wt/f.txt" | "$HOOK_RUNNER" "$HOOK" 2>"$tmp/err"; chk $? 2 "foreign apply_patch on a worktree file (absolute path) BLOCKED"
grep -q "sessA" "$tmp/err" && ok "apply_patch refusal names the owner" || no "apply_patch refusal did not name the owner"
plcx sessB "$main" "f.txt" "$wt/f.txt" | "$HOOK_RUNNER" "$HOOK" >/dev/null 2>&1; chk $? 2 "multi-file patch: a LATER path in a claimed worktree still blocks"
plcx sessB "$wt" "../main/f.txt" | "$HOOK_RUNNER" "$HOOK" >/dev/null 2>&1; chk $? 0 "relative path resolves against the payload cwd (main tree => pass, though the cwd is the worktree)"
plcx sessA "$main" "$wt/f.txt" | "$HOOK_RUNNER" "$HOOK" >/dev/null 2>&1; chk $? 0 "the owner's apply_patch passes"
rm -f "$WGD/session-owner"
plcx sessB "$wt" "f.txt" | "$HOOK_RUNNER" "$HOOK" >/dev/null 2>&1; chk $? 0 "apply_patch on an unclaimed worktree claims it"
grep -q sessB "$WGD/session-owner" 2>/dev/null && ok "apply_patch claim recorded" || no "apply_patch claimed nothing"
printf 'sessA %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$WGD/session-owner"

# Codex's lenient patch parser also accepts indented headers, CRLF line ends and
# a heredoc-wrapped patch; each spelling must still name the path to judge.
plvar(){ # <variant> <session> <cwd> <path>
  python3 -c "
import json,sys
v,s,cwd,p=sys.argv[1:5]
core='*** Begin Patch\n*** Update File: %s\n@@\n-a\n+b\n*** End Patch\n' % p
text={'indent':core.replace('*** Update','   *** Update'),
      'crlf':core.replace('\n','\r\n'),
      'heredoc':\"apply_patch <<'EOF'\n\"+core+'EOF\n',
      'dotdot':core.replace(p, p.replace('/f.txt','/sub/../f.txt'))}[v]
print(json.dumps({'session_id':s,'turn_id':'t1','tool_name':'apply_patch','cwd':cwd,'tool_input':{'command':text}}))" "$@"; }
for v in indent crlf heredoc dotdot; do
  plvar "$v" sessB "$main" "$wt/f.txt" | "$HOOK_RUNNER" "$HOOK" >/dev/null 2>&1; chk $? 2 "apply_patch spelling '$v' is still judged (foreign session BLOCKED)"
done

echo "== a refused patch claims nothing =="
# Two worktrees: wt2 unclaimed, wt owned by sessA. A patch touching wt2 FIRST
# and wt second is refused; it must not have claimed wt2 on the way.
wt2="$tmp/wt2"
git -C "$main" worktree add -q "$wt2" -b feat/y >/dev/null 2>&1
WGD2=$(git -C "$wt2" rev-parse --absolute-git-dir)
rm -f "$WGD2/session-owner"
plcx sessB "$main" "$wt2/f.txt" "$wt/f.txt" | "$HOOK_RUNNER" "$HOOK" 2>"$tmp/err"; chk $? 2 "patch reaching a claimed worktree is refused"
grep -q "sessA" "$tmp/err" && ok "the refusal message is printed" || no "refusal message missing"
[ -f "$WGD2/session-owner" ] && no "refused patch claimed the other worktree" || ok "refused patch claimed nothing"
printf 'sessOLD 2020-01-01T00:00:00Z\n' > "$WGD2/session-owner"
plcx sessB "$main" "$wt2/f.txt" "$wt/f.txt" | "$HOOK_RUNNER" "$HOOK" >/dev/null 2>&1
grep -q sessOLD "$WGD2/session-owner" && ok "refused patch took over no stale claim" || no "refused patch took over a stale claim"
rm -f "$WGD2/session-owner"
plcx sessB "$main" "$wt2/f.txt" | "$HOOK_RUNNER" "$HOOK" >/dev/null 2>&1; chk $? 0 "an allowed patch passes"
grep -q sessB "$WGD2/session-owner" 2>/dev/null && ok "an allowed patch claims" || no "an allowed patch claimed nothing"

echo "== cross-review cases (new dirs, quoted patches, symlinks, many files) =="
printf 'sessA %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$WGD/session-owner"
pl sessB "$wt/new-dir/deeper/a.ts" file_path "$main" | "$HOOK_RUNNER" "$HOOK" >/dev/null 2>&1; chk $? 2 "Write into a NEW directory of a claimed worktree is judged (nearest existing ancestor)"
plcx sessB "$main" "$wt/new-dir/a.ts" | "$HOOK_RUNNER" "$HOOK" >/dev/null 2>&1; chk $? 2 "apply_patch into a new directory of a claimed worktree BLOCKED"
python3 -c "
import json,sys
print(json.dumps({'session_id':'sessB','tool_name':'apply_patch','cwd':sys.argv[1],'tool_input':{'command':
  '*** Begin Patch\n*** Update File: f.txt\n@@\n *** Update File: %s/f.txt\n-a\n+b\n*** End Patch\n' % sys.argv[2]}}))" "$main" "$wt" \
  | "$HOOK_RUNNER" "$HOOK" >/dev/null 2>&1; chk $? 0 "a hunk CONTEXT line quoting a header names no target"
ln -s "$wt/sub" "$main/link-into-wt"; mkdir -p "$wt/sub"
plcx sessB "$main" "link-into-wt/../f.txt" | "$HOOK_RUNNER" "$HOOK" >/dev/null 2>&1; chk $? 2 "symlink then '..' is judged where the write lands (the claimed worktree)"
rm -f "$main/link-into-wt"
# A link INSIDE the claimed worktree pointing at the main tree: Delete removes
# the link itself (in the worktree), so the worktree is judged too.
ln -s "$main/f.txt" "$wt/link-to-main"
python3 -c "
import json,sys
print(json.dumps({'session_id':'sessB','tool_name':'apply_patch','cwd':sys.argv[1],'tool_input':{'command':
  '*** Begin Patch\n*** Delete File: %s/link-to-main\n*** End Patch\n' % sys.argv[2]}}))" "$main" "$wt" \
  | "$HOOK_RUNNER" "$HOOK" >/dev/null 2>&1; chk $? 2 "deleting a symlink in a claimed worktree is judged where the LINK lives"
rm -f "$wt/link-to-main"
# Claude Code's Edit of a symlink writes its TARGET: a link in the main tree
# pointing into the claimed worktree is judged there.
ln -s "$wt/f.txt" "$main/link-to-wt"
pl sessB "$main/link-to-wt" file_path "$main" | "$HOOK_RUNNER" "$HOOK" >/dev/null 2>&1; chk $? 2 "Claude Edit through a symlink into a claimed worktree BLOCKED"
rm -f "$main/link-to-wt"
many=$(i=0; while [ $i -lt 300 ]; do printf '%s ' "$wt/d$((i % 3))/f$i.txt"; i=$((i+1)); done)
start=$(date +%s)
# shellcheck disable=SC2086
plcx sessA "$main" $many | "$HOOK_RUNNER" "$HOOK" >/dev/null 2>&1; rc=$?
elapsed=$(( $(date +%s) - start ))
chk "$rc" 0 "the owner's 300-file patch passes (both passes run)"
[ "$elapsed" -lt 8 ] && ok "a 300-file patch is judged in ${elapsed}s (< 8s, timeout 10s)" || no "a 300-file patch took ${elapsed}s"

echo "== explicit bypass =="
CDKD_SKIP_WORKTREE_OWNER_GATE=1 bash -c "printf '%s' '$(pl sessB "$wt/f.txt")' | '$HOOK_RUNNER' '$HOOK'" >/dev/null 2>&1
chk $? 0 "CDKD_SKIP_WORKTREE_OWNER_GATE=1 bypasses"

echo ""
echo "worktree-owner-gate.test: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
