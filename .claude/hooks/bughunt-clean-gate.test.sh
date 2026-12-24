#!/usr/bin/env bash
# Smoke tests for bughunt-clean-gate.sh + bughunt-track.sh (parallel-safe
# per-owner sentinel + verb-scoped block decision, issue #1615).
#
# Part 1 sets up a throwaway git repo, arms the bug-hunt sentinel (legacy flat
# file OR the per-owner `.d/` directory — foreign-owner or own-owner files),
# runs the hook against simulated tool input, and asserts the expected
# pass (0) / block (2) behavior, plus the non-blocking stderr notice on the
# foreign-owner git-commit path.
#
# Part 2 drives bughunt-track.sh directly with distinct CDKD_BUGHUNT_OWNER
# values to prove the SPOF fix: one owner's `clear` must NOT release another
# owner's pending resources, and the gate must keep blocking `gh pr merge`
# repo-wide while ANY owner has pending stacks (while `git commit` from a
# non-owning tree passes, per issue #1615).

set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
HOOK="${HERE}/bughunt-clean-gate.sh"
# run-tests.sh exports HOOK_BASH so the HOOK, not just this suite, runs under
# each bash it tests (3.2 included).
HOOK_BASH="${HOOK_BASH:-bash}"
TRACK="${HERE}/../skills/hunt-bugs/bughunt-track.sh"
# The tracker records sessions from this; a suite run inside Claude Code has it.
unset CLAUDE_CODE_SESSION_ID
PASS=0
FAIL=0

ok() { PASS=$((PASS + 1)); echo "ok   - $1"; }
bad() { FAIL=$((FAIL + 1)); echo "FAIL - $1"; }

# ---------------------------------------------------------------------------
# Part 1 — gate hook pass/block behavior
#
# run <name> <arm:none|legacy|dir|owndir|envowner|emptydir|blankown> <cmd> <expect_exit> [<want_stderr_substr>]
#
# Arm modes:
#   legacy   - flat `.markgate-bughunt-pending` file (no owner attribution)
#   dir      - per-owner `.d/` with two FOREIGN owner files (owner_a, owner_b)
#   owndir   - per-owner `.d/` with the COMMITTING repo's OWN owner file
#              (key derived exactly as the hook / bughunt-track.sh derive it)
#   envowner - per-owner `.d/` with a file for CDKD_BUGHUNT_OWNER=agent-X;
#              the hook is invoked with that env var set (path-derived key
#              would NOT match, so a block proves the override is honored)
#   emptydir - `.d/` exists but holds no files
# When <want_stderr_substr> is given, the hook's stderr must contain it.
# ---------------------------------------------------------------------------
run() {
  local name="$1" arm="$2" cmd="$3" expect="$4" want_stderr="${5:-}"

  local tmp errfile
  tmp=$(mktemp -d)
  errfile=$(mktemp)
  pushd "$tmp" >/dev/null

  git init -q -b main
  git config user.email t@t
  git config user.name t
  : > seed
  git add -A
  git commit -q -m init

  local hook_env=""
  case "$arm" in
    legacy)
      printf 'CdkdBughuntFoo\nCdkdBughuntBar\n' > "$tmp/.markgate-bughunt-pending"
      ;;
    dir)
      mkdir -p "$tmp/.markgate-bughunt-pending.d"
      printf 'CdkdBughuntFoo\n' > "$tmp/.markgate-bughunt-pending.d/owner_a"
      printf 'CdkdBughuntBar\n' > "$tmp/.markgate-bughunt-pending.d/owner_b"
      ;;
    owndir)
      # Same derivation as the hook: toplevel of the committing tree (git
      # canonicalizes symlinks, e.g. /var -> /private/var on macOS), then the
      # bughunt-track.sh sanitizer.
      local top key
      top="$(git -C "$tmp" rev-parse --show-toplevel)"
      key="$(printf '%s' "$top" | sed 's#[^A-Za-z0-9._-]#_#g')"
      mkdir -p "$tmp/.markgate-bughunt-pending.d"
      printf 'CdkdBughuntOwn\n' > "$tmp/.markgate-bughunt-pending.d/${key}"
      ;;
    envowner)
      mkdir -p "$tmp/.markgate-bughunt-pending.d"
      printf 'CdkdBughuntEnv\n' > "$tmp/.markgate-bughunt-pending.d/agent-X"
      hook_env="agent-X"
      ;;
    emptydir)
      mkdir -p "$tmp/.markgate-bughunt-pending.d"
      ;;
    blankown)
      # Own owner file holding only a blank line (non-empty, zero stacks) beside
      # a foreign owner's stack: the blank file must count as zero.
      local top key
      top="$(git -C "$tmp" rev-parse --show-toplevel)"
      key="$(printf '%s' "$top" | sed 's#[^A-Za-z0-9._-]#_#g')"
      mkdir -p "$tmp/.markgate-bughunt-pending.d"
      printf '\n' > "$tmp/.markgate-bughunt-pending.d/${key}"
      printf 'CdkdBughuntFoo\n' > "$tmp/.markgate-bughunt-pending.d/owner_a"
      ;;
    none) ;;
  esac

  local payload exit_code
  payload="{\"tool_input\":{\"command\":$(printf '%s' "$cmd" | jq -Rs .)},\"cwd\":\"$tmp\"}"
  # An empty CDKD_BUGHUNT_OWNER is treated as unset by the hook's `${...:-}`
  # expansion, so passing it unconditionally both injects the envowner
  # override AND shields the other cases from a value leaked in from the
  # outer environment.
  set +e
  printf '%s' "$payload" | CDKD_BUGHUNT_OWNER="$hook_env" "$HOOK_BASH" "$HOOK" >/dev/null 2>"$errfile"
  exit_code=$?
  set -e

  popd >/dev/null
  rm -rf "$tmp"

  if [ "$exit_code" -ne "$expect" ]; then
    bad "$name (got $exit_code, expected $expect)"
  elif [ -n "$want_stderr" ] && ! grep -qF "$want_stderr" "$errfile"; then
    bad "$name (exit $exit_code ok, but stderr lacks '$want_stderr')"
  else
    ok "$name (exit $exit_code)"
  fi
  rm -f "$errfile"
}

# Disarmed: every command passes through.
run "disarmed + git commit passes"        none "git commit -m x"        0
run "disarmed + gh pr merge passes"       none "gh pr merge 5 --squash" 0

# Empty per-owner dir (no files): nothing pending → pass.
run "empty .d/ + git commit passes"       emptydir "git commit -m x"    0

# Armed via LEGACY flat file: no owner attribution → conservative, blocks
# every guarded verb for every caller.
run "legacy + git commit blocks"          legacy "git commit -m x"        2
run "legacy + git -C commit blocks"       legacy "git -C . commit -m x"   2
run "legacy + gh pr create blocks"        legacy "gh pr create --fill"    2
run "legacy + gh pr merge blocks"         legacy "gh pr merge 5 --squash" 2

# Armed via per-owner .d/ with FOREIGN owners only: git commit (issue #1615)
# and gh pr create from a non-owning tree PASS with a non-blocking stderr
# notice — neither lands anything — while gh pr merge keeps blocking
# repo-wide, since a hunt's lane tree carries no owner key of the hunt's.
run "foreign owners + git commit passes with notice"   dir "git commit -m x" 0 "[bughunt-clean-gate notice]"
run "foreign owners + gh pr create passes with notice" dir "gh pr create --fill"    0 "[bughunt-clean-gate notice]"
run "foreign owners + gh pr merge blocks"              dir "gh pr merge 5 --squash" 2
# A merge held only by OTHER owners' stacks is told to wait, never handed the
# destroy / clear remediation for stacks it does not own.
run "foreign owners + gh pr merge says wait"           dir "gh pr merge 5 --squash" 2 "otherwise wait for them"
run "own owner + gh pr merge names the remediation"    owndir "gh pr merge 5 --squash" 2 "bughunt-track.sh clear"
run "blank own file + foreign stack + merge says wait" blankown "gh pr merge 5 --squash" 2 "otherwise wait for them"
run "blank own file + foreign stack + create passes"   blankown "gh pr create --fill" 0
run "foreign owners + gh -R <slug> pr merge blocks"    dir "gh -R go-to-k/cdkd pr merge 5 --squash" 2
run "foreign owners + pr --repo <slug> create passes"  dir "gh pr --repo go-to-k/cdkd create --fill" 0 "[bughunt-clean-gate notice]"

# A chained command takes the merge path whenever it merges.
run "foreign owners + commit && pr create passes"      dir "git commit -m x && gh pr create --fill" 0
run "foreign owners + pr create && pr merge blocks"    dir "gh pr create --fill && gh pr merge 5 --squash" 2

# A FLAG BETWEEN `pr` AND THE VERB (go-to-k/cdkd#3242). `gh` accepts `-R` /
# `--repo` in either slot and resolves the repo from it identically, but
# `GATE_RE_GH_PR_CREATE_OR_MERGE` saw only the slot LEFT of `pr` -- so this
# gate released un-destroyed AWS resources for the price of moving one flag
# three words right. Each of these passes (rc=0) against the pre-#3242 library
# and blocks here; the foreign-owner merge and own-owner create cases are their
# unshifted controls. A shifted CREATE is probed from the owner's own tree,
# the only tree a create blocks in.
run "foreign owners + pr -R <slug> merge blocks"     dir "gh pr -R go-to-k/cdkd merge 5 --squash" 2
run "own owner + pr --repo <slug> create blocks"     owndir "gh pr --repo go-to-k/cdkd create --fill" 2
run "foreign owners + pr -R<slug> merge blocks"      dir "gh pr -Rgo-to-k/cdkd merge 5 --squash" 2
run "foreign owners + pr --repo=<slug> merge blocks" dir "gh pr --repo=go-to-k/cdkd merge 5 --squash" 2
# POLARITY: a READ verb under the same spelling must still pass -- the absorber
# admits any token after the first flag, so `create|merge` is the only brake.
run "foreign owners + pr -R <slug> view passes"      dir "gh pr -R go-to-k/cdkd view 5" 0
run "foreign owners + pr -R <slug> list passes"      dir "gh pr -R go-to-k/cdkd list" 0

# Armed via the caller's OWN owner file: every guarded verb blocks.
run "own owner + git commit blocks"       owndir "git commit -m x"        2
run "own owner + gh pr create blocks"     owndir "gh pr create --fill"    2
run "own owner + gh pr merge blocks"      owndir "gh pr merge 5 --squash" 2

# CDKD_BUGHUNT_OWNER override: owner file for agent-X + hook invoked with
# CDKD_BUGHUNT_OWNER=agent-X from a repo whose path-derived key differs →
# the override must win and the commit must block.
run "env-owner override + git commit blocks" envowner "git commit -m x" 2

# Armed: non-gated commands still pass.
run "dir + git status passes"             dir "git status"            0
run "dir + git push passes"               dir "git push origin main"  0

# Armed: quoted-body false positives must NOT block (line-start anchoring).
run "dir + echo mentioning git commit"    dir "echo 'run git commit later'"           0
run "dir + echo mentioning gh pr merge"   dir "echo 'remember to gh pr merge soon'"   0

# ---------------------------------------------------------------------------
# Part 2 — bughunt-track.sh per-owner isolation (the SPOF fix)
#
# Two owners arm the gate from the SAME repo (simulating two parallel agents
# in two worktrees). Owner A clears; the gate must still block `gh pr merge`
# because owner B still has a pending stack. This is the regression test for
# the old single-file `clear` that wiped everyone's entries.
#
# The repo-wide probe is `gh pr merge` (NOT `git commit`): since issue #1615
# the commit decision is owner-scoped, so a commit from the repo tree (which
# owns neither agent-A nor agent-B) passes — asserted explicitly below.
# ---------------------------------------------------------------------------
gate_blocks() {
  # gate_blocks <repo-dir> <cmd> → 0 if the gate blocks (exit 2), 1 otherwise
  local dir="$1" cmd="$2" payload ec
  payload="{\"tool_input\":{\"command\":\"$cmd\"},\"cwd\":\"$dir\"}"
  set +e
  printf '%s' "$payload" | CDKD_BUGHUNT_OWNER="" "$HOOK_BASH" "$HOOK" >/dev/null 2>&1
  ec=$?
  set -e
  [ "$ec" -eq 2 ]
}

parallel_test() {
  local tmp
  tmp=$(mktemp -d)
  pushd "$tmp" >/dev/null
  git init -q -b main
  git config user.email t@t
  git config user.name t
  : > seed; git add -A; git commit -q -m init

  # bughunt-track.sh resolves its sentinel root from its OWN location
  # (SCRIPT_DIR -> git-common-dir). To exercise it against THIS temp repo (so
  # the tracker and the cwd-resolving gate agree on the same root), run a COPY
  # of the script placed inside the temp repo's skill path.
  local track="$tmp/.claude/skills/hunt-bugs/bughunt-track.sh"
  mkdir -p "$(dirname "$track")"
  cp "$TRACK" "$track"

  # Owner A and Owner B arm from the same repo (distinct owner keys).
  CDKD_BUGHUNT_OWNER="agent-A" bash "$track" add CdkdBughuntA1 >/dev/null
  CDKD_BUGHUNT_OWNER="agent-B" bash "$track" add CdkdBughuntB1 >/dev/null

  if gate_blocks "$tmp" "gh pr merge 5 --squash"; then ok "both owners armed -> pr merge blocks"; else bad "both owners armed -> pr merge blocks"; fi

  # Owner-scoped commit (issue #1615): the repo tree owns neither pending
  # file, so its commit passes even while both agents are armed.
  if gate_blocks "$tmp" "git commit -m x"; then bad "both owners armed -> non-owner git commit passes"; else ok "both owners armed -> non-owner git commit passes"; fi

  # Owner A clears. The dangerous old behavior would wipe B too.
  CDKD_BUGHUNT_OWNER="agent-A" bash "$track" clear >/dev/null

  if gate_blocks "$tmp" "gh pr merge 5 --squash"; then ok "after A clears, B still pending -> pr merge STILL blocks"; else bad "after A clears, B still pending -> pr merge STILL blocks (SPOF regression!)"; fi

  # A's own list should be empty; B's file must survive.
  if CDKD_BUGHUNT_OWNER="agent-A" bash "$track" list 2>/dev/null | grep -q "CdkdBughuntA1"; then
    bad "A's stacks gone after A clear"
  else
    ok "A's stacks gone after A clear"
  fi
  if [ -s "$tmp/.markgate-bughunt-pending.d/agent-B" ]; then
    ok "B's owner file survived A's clear"
  else
    bad "B's owner file survived A's clear"
  fi

  # Owner B clears -> no owners left -> gate releases.
  CDKD_BUGHUNT_OWNER="agent-B" bash "$track" clear >/dev/null
  if gate_blocks "$tmp" "gh pr merge 5 --squash"; then bad "after both clear -> gate releases"; else ok "after both clear -> gate releases"; fi

  popd >/dev/null
  rm -rf "$tmp"
}

parallel_test

# ---------------------------------------------------------------------------
# Part 3 — session attribution on the merge path (go-to-k/cdkd#7473)
#
# The gate records the STACK NAMES each session's `bughunt-track.sh add` arms
# (`.markgate-bughunt-sessions.d/<session key>`). On `gh pr merge` another
# owner's file holds when it lists a stack THIS session armed, a stack NO
# session recorded, or when the payload has no session id / the session is
# `+unreadable`; it also holds once stale (CDKD_BUGHUNT_STALE_MINUTES, default
# 720). A fresh file whose stacks other sessions armed passes with a notice.
# ---------------------------------------------------------------------------
session_repo() { # session_repo -> a fresh repo with one foreign owner file "peer"
  local tmp
  tmp=$(mktemp -d)
  git -C "$tmp" init -q -b main
  git -C "$tmp" -c user.email=t@t -c user.name=t commit -q --allow-empty -m init
  mkdir -p "$tmp/.markgate-bughunt-pending.d" "$tmp/.claude/skills/hunt-bugs"
  cp "$TRACK" "$tmp/.claude/skills/hunt-bugs/"
  printf 'CdkdBughuntPeer\n' >"$tmp/.markgate-bughunt-pending.d/peer"
  printf '%s' "$tmp"
}
armed() { # armed <repo> <session> <stack>...: record what a session armed
  local r="$1" sess="$2"
  shift 2
  mkdir -p "$r/.markgate-bughunt-sessions.d"
  printf '%s\n' "$@" >>"$r/.markgate-bughunt-sessions.d/$sess"
}
gate_s() { # gate_s <repo> <cmd> <session> [stale-minutes] -> rc; stderr in $GATE_ERR
  local payload rc
  payload=$(jq -nc --arg c "$2" --arg d "$1" --arg s "$3" \
    '{tool_input:{command:$c},cwd:$d} + (if $s == "" then {} else {session_id:$s} end)')
  GATE_ERR=$(mktemp)
  set +e
  printf '%s' "$payload" | CDKD_BUGHUNT_OWNER="" CDKD_BUGHUNT_STALE_MINUTES="${4:-}" \
    "$HOOK_BASH" "${GATE_HOOK:-$HOOK}" >/dev/null 2>"$GATE_ERR"
  rc=$?
  set -e
  return "$rc"
}
expect_s() { # expect_s <name> <want rc> <got rc> [stderr substring]
  if [ "$3" -ne "$2" ]; then
    bad "$1 (got $3, expected $2)"
  elif [ -n "${4:-}" ] && ! grep -qF "$4" "$GATE_ERR"; then
    bad "$1 (rc ok, but stderr lacks '$4')"
  else
    ok "$1"
  fi
  rm -f "$GATE_ERR"
}
recorded() { # recorded <repo> <session> <stack>: did the gate record it?
  grep -qxF -- "$3" "$1/.markgate-bughunt-sessions.d/$2" 2>/dev/null
}
run_quiet() { gate_s "$@" || true; rm -f "$GATE_ERR"; }

session_test() {
  local r rc shape
  # A peer's live hunt (another session armed its stack): merge passes, noting it.
  r=$(session_repo); armed "$r" sess-peer CdkdBughuntPeer
  rc=0; gate_s "$r" "gh pr merge 5 --squash" "sess-me" || rc=$?
  expect_s "peer's fresh hunt -> merge passes with a notice" 0 "$rc" "[bughunt-clean-gate notice]"
  rc=0; gate_s "$r" "gh pr merge 5 --squash" "" || rc=$?
  expect_s "no session_id in payload -> merge blocks" 2 "$rc"
  touch -t 202001010000 "$r/.markgate-bughunt-pending.d/peer"
  rc=0; gate_s "$r" "gh pr merge 5 --squash" "sess-me" || rc=$?
  expect_s "peer's stale hunt -> merge passes, naming it possibly forgotten" 0 "$rc" "possibly forgotten"
  # Two hours old: fresh under the default 720, stale under an override of 60.
  perl -e 'my $t = time - 7200; utime($t, $t, $ARGV[0])' "$r/.markgate-bughunt-pending.d/peer"
  rc=0; gate_s "$r" "gh pr merge 5 --squash" "sess-me" || rc=$?
  if grep -qF "possibly forgotten" "$GATE_ERR"; then bad "2h-old peer file is not called stale"; else ok "2h-old peer file is not called stale"; fi
  expect_s "2h-old peer file, default threshold -> merge passes" 0 "$rc"
  rc=0; gate_s "$r" "gh pr merge 5 --squash" "sess-me" 60 || rc=$?
  expect_s "2h-old peer file, threshold 60 -> merge passes, naming it possibly forgotten" 0 "$rc" "possibly forgotten"
  # A stack nobody recorded (another session's unreadable add) is a peer's too.
  printf 'CdkdBughuntNobody\n' >>"$r/.markgate-bughunt-pending.d/peer"
  rc=0; gate_s "$r" "gh pr merge 5 --squash" "sess-me" || rc=$?
  expect_s "a file with an unrecorded stack -> merge passes with a notice" 0 "$rc" "CdkdBughuntNobody"
  rm -rf "$r"

  # This session armed a stack in ANOTHER owner's file (its hunt's tree is not
  # the merging tree): the merge holds as its own; pr create stays owner-scoped.
  r=$(session_repo); armed "$r" sess-other CdkdBughuntOther; armed "$r" sess-me CdkdBughuntPeer
  rc=0; gate_s "$r" "gh pr merge 5 --squash" "sess-me" || rc=$?
  expect_s "own session's stack in another tree -> merge blocks" 2 "$rc" "a /hunt-bugs run this session armed"
  rc=0; gate_s "$r" "gh pr create --fill" "sess-me" || rc=$?
  expect_s "own session's stack elsewhere -> pr create passes" 0 "$rc"
  rm -rf "$r"

  # Recording: the add's stack names, whatever the tree, owner, cd or path.
  r=$(session_repo)
  run_quiet "$r" ".claude/skills/hunt-bugs/bughunt-track.sh add CdkdA CdkdB" "sess-add"
  if recorded "$r" sess-add CdkdA && recorded "$r" sess-add CdkdB; then ok "add records every stack name"; else bad "add records every stack name"; fi
  for shape in "(cd \$W && .claude/skills/hunt-bugs/bughunt-track.sh add CdkdC)" \
    "{ cd \$W; bash .claude/skills/hunt-bugs/bughunt-track.sh add CdkdC; }" \
    "if cd /x; then CDKD_BUGHUNT_OWNER=o /abs/bughunt-track.sh add CdkdC >/dev/null 2>&1; fi" \
    "pushd /x && CDKD_BUGHUNT_OWNER=\"q x\" ./bughunt-track.sh add CdkdC # tracked"; do
    rm -rf "$r/.markgate-bughunt-sessions.d"
    run_quiet "$r" "$shape" "sess-shape"
    if [ "$(cat "$r/.markgate-bughunt-sessions.d/sess-shape" 2>/dev/null)" = "CdkdC" ] &&
      [ "$(ls -A "$r/.markgate-bughunt-sessions.d")" = "sess-shape" ]; then
      ok "records CdkdC alone from: ${shape%% *}"
    else
      bad "records CdkdC alone from: ${shape%% *} (got: $(cat "$r/.markgate-bughunt-sessions.d/"* 2>/dev/null | tr '\n' ' '))"
    fi
  done
  # A cd inside a subshell, substitution, pipe stage or background job never
  # moves the add's shell: the tracker writes under the cwd's repo, so must the
  # record (go-to-k/cdkd#7622).
  local other
  other=$(session_repo)
  for shape in "(cd $other && true) && .claude/skills/hunt-bugs/bughunt-track.sh add CdkdC" \
    "x=\$(cd $other) && .claude/skills/hunt-bugs/bughunt-track.sh add CdkdC" \
    "cd $other | true; .claude/skills/hunt-bugs/bughunt-track.sh add CdkdC" \
    "cd $other & .claude/skills/hunt-bugs/bughunt-track.sh add CdkdC"; do
    rm -rf "$r/.markgate-bughunt-sessions.d" "$other/.markgate-bughunt-sessions.d"
    run_quiet "$r" "$shape" "sess-sub"
    if recorded "$r" sess-sub CdkdC && [ ! -e "$other/.markgate-bughunt-sessions.d" ]; then
      ok "a cd that does not reach the add moves nothing: ${shape//$other/A}"
    else
      bad "a cd that does not reach the add moves nothing: ${shape//$other/A}"
    fi
  done
  rm -rf "$other"
  # A mention outside command position records nothing.
  rm -rf "$r/.markgate-bughunt-sessions.d"
  run_quiet "$r" "echo 'later: bughunt-track.sh add CdkdZ'" "sess-text"
  if [ -e "$r/.markgate-bughunt-sessions.d" ]; then bad "a quoted mention of add records nothing"; else ok "a quoted mention of add records nothing"; fi
  # Stack arguments this parse cannot read mark the SESSION unreadable.
  for shape in ".claude/skills/hunt-bugs/bughunt-track.sh add \"\$S\"" \
    ".claude/skills/hunt-bugs/bughunt-track.sh add \$S" \
    ".claude/skills/hunt-bugs/bughunt-track.sh add CdkdBug*"; do
    rm -rf "$r/.markgate-bughunt-sessions.d"
    run_quiet "$r" "$shape" "sess-q"
    if [ "$(ls -A "$r/.markgate-bughunt-sessions.d" 2>/dev/null)" = "+unreadable" ] &&
      grep -qxF sess-q "$r/.markgate-bughunt-sessions.d/+unreadable"; then
      ok "unreadable stack args mark the session: ${shape##* }"
    else
      bad "unreadable stack args mark the session: ${shape##* }"
    fi
  done
  # ...and that session's merge holds even on a file only a peer armed.
  armed "$r" sess-peer CdkdBughuntPeer
  rc=0; gate_s "$r" "gh pr merge 5 --squash" "sess-q" || rc=$?
  expect_s "an unreadable session's merge holds on a peer-armed file" 2 "$rc" "could not read"
  rc=0; gate_s "$r" "gh pr merge 5 --squash" "sess-other" || rc=$?
  expect_s "...while another session's merge passes it as a peer's live hunt" 0 "$rc"
  rm -rf "$r"

  # The tracker records the EXPANDED names under CLAUDE_CODE_SESSION_ID, which
  # lifts the session's `+unreadable` hold: its own stacks hold its merge, a
  # peer's only notes.
  r=$(session_repo); armed "$r" sess-peer CdkdBughuntPeer
  run_quiet "$r" ".claude/skills/hunt-bugs/bughunt-track.sh add \"CdkdBughunt\${R}Mine\"" "sess-env"
  (cd "$r" && CDKD_BUGHUNT_OWNER=hunt-env CLAUDE_CODE_SESSION_ID=sess-env \
    .claude/skills/hunt-bugs/bughunt-track.sh add CdkdBughuntR1Mine >/dev/null)
  if recorded "$r" sess-env CdkdBughuntR1Mine && grep -qxF sess-env "$r/.markgate-bughunt-sessions.d/+recorded"; then
    ok "add records its expanded names under CLAUDE_CODE_SESSION_ID"
  else
    bad "add records its expanded names under CLAUDE_CODE_SESSION_ID"
  fi
  rc=0; gate_s "$r" "gh pr merge 5 --squash" "sess-env" || rc=$?
  expect_s "a recorded session's own stacks hold its merge" 2 "$rc" "a /hunt-bugs run this session armed"
  if grep -qF CdkdBughuntPeer "$r/.markgate-bughunt-pending.d/hunt-env"; then bad "the peer's stack stays out of the owner file"; else ok "the peer's stack stays out of the owner file"; fi
  : >"$r/.markgate-bughunt-pending.d/hunt-env"
  rc=0; gate_s "$r" "gh pr merge 5 --squash" "sess-env" || rc=$?
  expect_s "...and once cleared, a peer's file only notes" 0 "$rc" "[bughunt-clean-gate notice]"
  (cd "$r" && env -u CLAUDE_CODE_SESSION_ID CDKD_BUGHUNT_OWNER=hunt-x \
    .claude/skills/hunt-bugs/bughunt-track.sh add CdkdBughuntX >/dev/null)
  if [ "$(cat "$r/.markgate-bughunt-sessions.d/+recorded")" = "sess-env" ]; then
    ok "add without CLAUDE_CODE_SESSION_ID records no session"
  else
    bad "add without CLAUDE_CODE_SESSION_ID records no session"
  fi
  rm -rf "$r"

  # A RESUMED session (new id) sees its old stacks as a peer's until it re-runs
  # the idempotent add, which re-binds them.
  r=$(session_repo); rm -f "$r/.markgate-bughunt-pending.d/peer"
  printf 'CdkdBughuntI\n' >"$r/.markgate-bughunt-pending.d/hunt-x"
  run_quiet "$r" "CDKD_BUGHUNT_OWNER=hunt-x .claude/skills/hunt-bugs/bughunt-track.sh add CdkdBughuntI" "sess-before"
  rc=0; gate_s "$r" "gh pr merge 5 --squash" "sess-after" || rc=$?
  expect_s "before the re-add, the resumed session sees a peer's hunt (notice)" 0 "$rc" "Re-run bughunt-track.sh add"
  run_quiet "$r" "CDKD_BUGHUNT_OWNER=hunt-x .claude/skills/hunt-bugs/bughunt-track.sh add CdkdBughuntI" "sess-after"
  rc=0; gate_s "$r" "gh pr merge 5 --squash" "sess-after" || rc=$?
  expect_s "after the re-add, the resumed session's hunt holds the merge" 2 "$rc" "a /hunt-bugs run this session armed"
  rm -rf "$r"
}

# Parts 3-4 send session ids, so the gate may RECORD: run a COPY of the hooks
# inside a decoy repo, so no fallback can ever reach this checkout's live
# sessions dir (go-to-k/cdkd#7622).
DECOY=$(session_repo)
mkdir -p "$DECOY/.claude/hooks"
cp -R "$HERE/." "$DECOY/.claude/hooks/"
GATE_HOOK="$DECOY/.claude/hooks/bughunt-clean-gate.sh"

session_test

# ---------------------------------------------------------------------------
# Part 4 — where the record lands when the payload cwd is not a git tree
# (go-to-k/cdkd#7622). A hunt's shell sits in its non-git /tmp app dir, so the
# record follows the TRACKER's root: an absolute script path's own repo, else
# the command's cd target, else the payload cwd, else the hook's own repo.
# The decoy (the hook copy's repo) must stay empty unless the case is that
# fallback.
# ---------------------------------------------------------------------------
root_test() {
  local r decoy nogit name want cmd
  nogit=$(mktemp -d)
  decoy="$DECOY"
  while IFS='|' read -r name want cmd; do
    r=$(session_repo)
    rm -rf "$decoy/.markgate-bughunt-sessions.d"
    cmd="${cmd//@R@/$r}"
    run_quiet "$nogit" "$cmd" "sess-root"
    if [ "$want" = unreadable ]; then
      grep -qxF sess-root "$r/.markgate-bughunt-sessions.d/+unreadable" 2>/dev/null
    else
      recorded "$r" sess-root CdkdBughuntr1A && recorded "$r" sess-root CdkdBughuntr1B
    fi && [ ! -e "$decoy/.markgate-bughunt-sessions.d" ] && ok "non-git cwd records in the tracker's repo: $name" ||
      bad "non-git cwd records in the tracker's repo: $name"
    rm -rf "$r"
  done <<'CASES'
the hunt's cd + relative path|names|cd @R@ && .claude/skills/hunt-bugs/bughunt-track.sh add CdkdBughuntr1A CdkdBughuntr1B
cd + absolute path|names|cd @R@ && R=r1 && @R@/.claude/skills/hunt-bugs/bughunt-track.sh add CdkdBughuntr1A CdkdBughuntr1B
cd + $-expanded names|unreadable|cd @R@ && R=r1 && .claude/skills/hunt-bugs/bughunt-track.sh add CdkdBughunt${R}A CdkdBughunt${R}B
absolute path, no cd|names|bash @R@/.claude/skills/hunt-bugs/bughunt-track.sh add CdkdBughuntr1A CdkdBughuntr1B
quoted cd path|names|cd "@R@" && .claude/skills/hunt-bugs/bughunt-track.sh add CdkdBughuntr1A CdkdBughuntr1B
cd -- path|names|cd -- @R@ && .claude/skills/hunt-bugs/bughunt-track.sh add CdkdBughuntr1A CdkdBughuntr1B
a quote inside another quote stays quoted|names|cd '@R@"x' ; cd @R@ && .claude/skills/hunt-bugs/bughunt-track.sh add CdkdBughuntr1A CdkdBughuntr1B
CASES
  # The cd target outranks a cwd in ANOTHER repo (here the decoy).
  rm -rf "$decoy/.markgate-bughunt-sessions.d"
  r=$(session_repo)
  run_quiet "$decoy" "cd $r && .claude/skills/hunt-bugs/bughunt-track.sh add CdkdBughuntr1A" "sess-root"
  if recorded "$r" sess-root CdkdBughuntr1A && [ ! -e "$decoy/.markgate-bughunt-sessions.d" ]; then ok "the cd target outranks a git cwd elsewhere"; else bad "the cd target outranks a git cwd elsewhere"; fi
  rm -rf "$r"
  # An absolute script path outranks a cd into ANOTHER repo (the tracker's rule).
  rm -rf "$decoy/.markgate-bughunt-sessions.d"
  r=$(session_repo)
  run_quiet "$nogit" "cd $decoy && $r/.claude/skills/hunt-bugs/bughunt-track.sh add CdkdBughuntr1A" "sess-root"
  if recorded "$r" sess-root CdkdBughuntr1A && [ ! -e "$decoy/.markgate-bughunt-sessions.d" ]; then ok "an absolute script path outranks the cd target"; else bad "an absolute script path outranks the cd target"; fi
  # A relative script path resolves against a NON-git cd target; `~/` against $HOME.
  rm -rf "$decoy/.markgate-bughunt-sessions.d"
  run_quiet "$decoy" "cd $nogit && ../${r##*/}/.claude/skills/hunt-bugs/bughunt-track.sh add CdkdBughuntr1B" "sess-rel"
  if recorded "$r" sess-rel CdkdBughuntr1B && [ ! -e "$decoy/.markgate-bughunt-sessions.d" ]; then ok "a relative script path resolves against the cd target"; else bad "a relative script path resolves against the cd target"; fi
  HOME="${r%/*}" run_quiet "$nogit" "bash ~/${r##*/}/.claude/skills/hunt-bugs/bughunt-track.sh add CdkdBughuntr1C" "sess-home"
  if recorded "$r" sess-home CdkdBughuntr1C && [ ! -e "$decoy/.markgate-bughunt-sessions.d" ]; then ok "a ~/ script path resolves against HOME"; else bad "a ~/ script path resolves against HOME"; fi
  # A QUOTED `~` is not expanded by the shell, so it names no repo here.
  HOME="${r%/*}" run_quiet "$nogit" "cd \"~/${r##*/}\" && .claude/skills/hunt-bugs/bughunt-track.sh add CdkdBughuntr1G" "sess-qhome"
  if ! recorded "$r" sess-qhome CdkdBughuntr1G; then ok "a quoted ~ in a cd path is never expanded"; else bad "a quoted ~ in a cd path is never expanded"; fi
  # Each add resolves at its OWN position: two repos, one command.
  local r2
  r2=$(session_repo)
  run_quiet "$nogit" "cd $r && .claude/skills/hunt-bugs/bughunt-track.sh add CdkdBughuntr1E && cd $r2 && .claude/skills/hunt-bugs/bughunt-track.sh add CdkdBughuntr1F" "sess-two"
  if recorded "$r" sess-two CdkdBughuntr1E && recorded "$r2" sess-two CdkdBughuntr1F &&
    ! recorded "$r" sess-two CdkdBughuntr1F && ! recorded "$r2" sess-two CdkdBughuntr1E; then
    ok "two adds in one command each record at their own repo"
  else
    bad "two adds in one command each record at their own repo"
  fi
  rm -rf "$r" "$r2"
  # A script at `/` has an EMPTY dir: never let `git -C ""` read the hook
  # process's own cwd (here another repo).
  r=$(session_repo)
  (cd "$r" && run_quiet "$nogit" "/bughunt-track.sh add CdkdBughuntr1D" "sess-slash")
  if [ ! -e "$r/.markgate-bughunt-sessions.d" ] && recorded "$decoy" sess-slash CdkdBughuntr1D; then ok "a script at / never reads the process cwd"; else bad "a script at / never reads the process cwd"; fi
  rm -rf "$r"
  # Neither the command nor the cwd names a repo: the hook's own repo.
  rm -rf "$decoy/.markgate-bughunt-sessions.d"
  run_quiet "$nogit" "bughunt-track.sh add CdkdBughuntr1A" "sess-root"
  if recorded "$decoy" sess-root CdkdBughuntr1A; then ok "no repo in command or cwd -> the hook's own repo"; else bad "no repo in command or cwd -> the hook's own repo"; fi
  rm -rf "$nogit"
}

root_test
rm -rf "$DECOY"

echo
echo "bughunt-clean-gate: ${PASS} passed, ${FAIL} failed"
[ "$FAIL" -eq 0 ]
