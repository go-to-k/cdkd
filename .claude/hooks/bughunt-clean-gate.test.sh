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
TRACK="${HERE}/../skills/hunt-bugs/bughunt-track.sh"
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
  printf '%s' "$payload" | CDKD_BUGHUNT_OWNER="$hook_env" bash "$HOOK" >/dev/null 2>"$errfile"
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
run "foreign owners + gh pr merge says wait"           dir "gh pr merge 5 --squash" 2 "A fresh one is a hunt still running"
run "own owner + gh pr merge names the remediation"    owndir "gh pr merge 5 --squash" 2 "bughunt-track.sh clear"
run "blank own file + foreign stack + merge says wait" blankown "gh pr merge 5 --squash" 2 "A fresh one is a hunt still running"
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
  printf '%s' "$payload" | CDKD_BUGHUNT_OWNER="" bash "$HOOK" >/dev/null 2>&1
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
# A foreign owner file blocks `gh pr merge` when it is THIS session's (its
# sessions sidecar lists the payload's session_id), UNATTRIBUTED (no sidecar,
# or no session_id in the payload), or STALE (older than
# CDKD_BUGHUNT_STALE_MINUTES, default 720). A fresh file attributed to another
# session only passes with a notice. The gate also WRITES the sidecar on a
# `bughunt-track.sh add` and on any call made in a tree holding an owner file.
# ---------------------------------------------------------------------------
session_repo() { # session_repo -> path of a fresh repo with one foreign owner file
  local tmp
  tmp=$(mktemp -d)
  git -C "$tmp" init -q -b main
  git -C "$tmp" -c user.email=t@t -c user.name=t commit -q --allow-empty -m init
  mkdir -p "$tmp/.markgate-bughunt-pending.d"
  printf 'CdkdBughuntPeer\n' >"$tmp/.markgate-bughunt-pending.d/peer"
  printf '%s' "$tmp"
}
gate_s() { # gate_s <repo> <cmd> <session> [stale-minutes] -> rc; stderr in $GATE_ERR
  local payload rc
  payload=$(jq -nc --arg c "$2" --arg d "$1" --arg s "$3" \
    '{tool_input:{command:$c},cwd:$d} + (if $s == "" then {} else {session_id:$s} end)')
  GATE_ERR=$(mktemp)
  set +e
  printf '%s' "$payload" | CDKD_BUGHUNT_OWNER="" CDKD_BUGHUNT_STALE_MINUTES="${4:-}" \
    bash "$HOOK" >/dev/null 2>"$GATE_ERR"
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

session_test() {
  local r rc
  # A peer's live hunt (sidecar names another session): merge passes, noting it.
  r=$(session_repo); mkdir -p "$r/.markgate-bughunt-sessions.d"
  printf 'sess-peer\n' >"$r/.markgate-bughunt-sessions.d/peer"
  rc=0; gate_s "$r" "gh pr merge 5 --squash" "sess-me" || rc=$?
  expect_s "peer's fresh hunt -> merge passes with a notice" 0 "$rc" "[bughunt-clean-gate notice]"
  # ...but not without a session id in the payload (fail closed).
  rc=0; gate_s "$r" "gh pr merge 5 --squash" "" || rc=$?
  expect_s "no session_id in payload -> merge blocks" 2 "$rc"
  # ...and not once it is stale (default threshold and an override).
  touch -t 202001010000 "$r/.markgate-bughunt-pending.d/peer"
  rc=0; gate_s "$r" "gh pr merge 5 --squash" "sess-me" || rc=$?
  expect_s "peer's stale hunt -> merge blocks, ask the maintainer" 2 "$rc" "ask the"
  # Two hours old: fresh under the default 720, stale under an override of 60.
  perl -e 'my $t = time - 7200; utime($t, $t, $ARGV[0])' "$r/.markgate-bughunt-pending.d/peer"
  rc=0; gate_s "$r" "gh pr merge 5 --squash" "sess-me" || rc=$?
  expect_s "2h-old peer file, default threshold -> merge passes" 0 "$rc"
  rc=0; gate_s "$r" "gh pr merge 5 --squash" "sess-me" 60 || rc=$?
  expect_s "2h-old peer file, threshold 60 -> merge blocks" 2 "$rc"
  rm -rf "$r"

  # This session's own hunt in another tree: merge blocks, naming it as ours.
  r=$(session_repo); mkdir -p "$r/.markgate-bughunt-sessions.d"
  printf 'sess-other\nsess-me\n' >"$r/.markgate-bughunt-sessions.d/peer"
  rc=0; gate_s "$r" "gh pr merge 5 --squash" "sess-me" || rc=$?
  expect_s "own session's hunt in another tree -> merge blocks" 2 "$rc" "a /hunt-bugs run this session armed"
  # ...while gh pr create / git commit stay owner-scoped (the tree's own key).
  rc=0; gate_s "$r" "gh pr create --fill" "sess-me" || rc=$?
  expect_s "own session's hunt elsewhere -> pr create passes" 0 "$rc"
  rm -rf "$r"

  # Unattributed foreign file (no sidecar): merge blocks.
  r=$(session_repo)
  rc=0; gate_s "$r" "gh pr merge 5 --squash" "sess-me" || rc=$?
  expect_s "unattributed foreign file -> merge blocks" 2 "$rc" "carry no session record"
  rm -rf "$r"

  # Recording (1): `bughunt-track.sh add` binds the owner to the session --
  # the inline CDKD_BUGHUNT_OWNER, else the tree holding the script.
  r=$(session_repo)
  mkdir -p "$r/.claude/skills/hunt-bugs"; cp "$TRACK" "$r/.claude/skills/hunt-bugs/"
  gate_s "$r" "CDKD_BUGHUNT_OWNER=run-42 .claude/skills/hunt-bugs/bughunt-track.sh add CdkdX" "sess-add" || true
  rm -f "$GATE_ERR"
  if grep -qxF sess-add "$r/.markgate-bughunt-sessions.d/run-42" 2>/dev/null; then ok "add with inline owner records the session"; else bad "add with inline owner records the session"; fi
  local key
  key="$(printf '%s' "$(git -C "$r" rev-parse --show-toplevel)" | sed 's#[^A-Za-z0-9._-]#_#g')"
  gate_s "$r" "bash .claude/skills/hunt-bugs/bughunt-track.sh add CdkdY" "sess-add2" || true
  rm -f "$GATE_ERR"
  if grep -qxF sess-add2 "$r/.markgate-bughunt-sessions.d/${key}" 2>/dev/null; then ok "add without owner records the script tree's key"; else bad "add without owner records the script tree's key"; fi

  # No other call binds: an unrelated session working in the hunt's tree must
  # not attribute (and so release) an owner file it did not arm.
  rm -rf "$r/.markgate-bughunt-sessions.d"
  printf 'CdkdBughuntTree\n' >"$r/.markgate-bughunt-pending.d/${key}"
  gate_s "$r" "ls" "sess-bystander" || true
  rm -f "$GATE_ERR"
  if [ -e "$r/.markgate-bughunt-sessions.d" ]; then bad "a plain call in the hunt tree records nothing"; else ok "a plain call in the hunt tree records nothing"; fi

  # A mention outside command position records nothing.
  rm -rf "$r/.markgate-bughunt-sessions.d" "$r/.markgate-bughunt-pending.d/${key}"
  gate_s "$r" "echo 'later: bughunt-track.sh add CdkdZ'" "sess-text" || true
  rm -f "$GATE_ERR"
  if [ -e "$r/.markgate-bughunt-sessions.d" ]; then bad "a quoted mention of add records nothing"; else ok "a quoted mention of add records nothing"; fi
  # A quoted owner value is unreadable: no owner key is recorded, the SESSION
  # is marked unreadable instead.
  gate_s "$r" "CDKD_BUGHUNT_OWNER=\"q x\" .claude/skills/hunt-bugs/bughunt-track.sh add CdkdQ" "sess-q" || true
  rm -f "$GATE_ERR"
  if [ "$(ls -A "$r/.markgate-bughunt-sessions.d" 2>/dev/null)" = "+unreadable" ] \
    && grep -qxF sess-q "$r/.markgate-bughunt-sessions.d/+unreadable"; then
    ok "a quoted owner records only the session as unreadable"
  else
    bad "a quoted owner records only the session as unreadable"
  fi
  # ...and that session's merge holds even on a file a PEER is recorded for
  # (a shared key), which would otherwise read as the peer's live hunt.
  printf 'CdkdBughuntShared\n' >"$r/.markgate-bughunt-pending.d/shared"
  printf 'sess-peer\n' >"$r/.markgate-bughunt-sessions.d/shared"
  rm -f "$r/.markgate-bughunt-pending.d/peer"
  rc=0; gate_s "$r" "gh pr merge 5 --squash" "sess-q" || rc=$?
  expect_s "an unreadable-add session's merge holds on a peer-recorded file" 2 "$rc" "could not read"
  rc=0; gate_s "$r" "gh pr merge 5 --squash" "sess-other" || rc=$?
  expect_s "...while another session's merge passes it as a peer's live hunt" 0 "$rc"
  rm -f "$r/.markgate-bughunt-pending.d/shared"
  printf 'CdkdBughuntPeer\n' >"$r/.markgate-bughunt-pending.d/peer"
  rm -rf "$r/.markgate-bughunt-sessions.d"
  # The owner is read from the add segment's own assignment, not an echo.
  gate_s "$r" "echo CDKD_BUGHUNT_OWNER=zz && .claude/skills/hunt-bugs/bughunt-track.sh add CdkdE" "sess-echo" || true
  rm -f "$GATE_ERR"
  if [ "$(ls -A "$r/.markgate-bughunt-sessions.d" 2>/dev/null)" = "+unreadable" ]; then ok "an echoed owner makes the add unreadable"; else bad "an echoed owner makes the add unreadable"; fi
  rm -rf "$r/.markgate-bughunt-sessions.d"
  # Other shapes the gate cannot resolve to the tracker's key: an unexpanded
  # owner, an unresolvable `cd` before a relative script, and a script path
  # whose directory does not exist. Each marks the session unreadable.
  local shape
  for shape in "CDKD_BUGHUNT_OWNER=\$X .claude/skills/hunt-bugs/bughunt-track.sh add CdkdV" \
    "cd \$WT && .claude/skills/hunt-bugs/bughunt-track.sh add CdkdW" \
    "/nonexistent-dir-7473/bughunt-track.sh add CdkdN"; do
    gate_s "$r" "$shape" "sess-shape" || true
    rm -f "$GATE_ERR"
    if [ "$(ls -A "$r/.markgate-bughunt-sessions.d" 2>/dev/null)" = "+unreadable" ]; then
      ok "unresolvable add marks the session unreadable: ${shape%% *}"
    else
      bad "unresolvable add marks the session unreadable: ${shape%% *} (got: $(ls -A "$r/.markgate-bughunt-sessions.d" 2>/dev/null | tr '\n' ' '))"
    fi
    rm -rf "$r/.markgate-bughunt-sessions.d"
  done
  # ...while an `export` earlier in the command is what the tracker reads.
  gate_s "$r" "export CDKD_BUGHUNT_OWNER=ex1 && .claude/skills/hunt-bugs/bughunt-track.sh add CdkdX1" "sess-export" || true
  rm -f "$GATE_ERR"
  if grep -qxF sess-export "$r/.markgate-bughunt-sessions.d/ex1" 2>/dev/null; then ok "an exported owner is recorded"; else bad "an exported owner is recorded"; fi
  rm -rf "$r/.markgate-bughunt-sessions.d"

  # A second worktree of the same repo: scripts called across trees.
  local w wkey
  w="$(mktemp -d)/w"
  git -C "$r" worktree add -q "$w" 2>/dev/null
  mkdir -p "$w/.claude/skills/hunt-bugs"; cp "$TRACK" "$w/.claude/skills/hunt-bugs/"
  wkey="$(printf '%s' "$(git -C "$w" rev-parse --show-toplevel)" | sed 's#[^A-Za-z0-9._-]#_#g')"
  # `cd <w> && <relative script>`: keyed on w's tree, not the payload cwd's.
  gate_s "$r" "cd $w && .claude/skills/hunt-bugs/bughunt-track.sh add CdkdC" "sess-cd" || true
  rm -f "$GATE_ERR"
  if grep -qxF sess-cd "$r/.markgate-bughunt-sessions.d/${wkey}" 2>/dev/null; then ok "cd <tree> && add records that tree's key"; else bad "cd <tree> && add records that tree's key"; fi

  # An inline owner armed from tree r; a RESUMED session (new id) re-runs the
  # idempotent add, which re-binds it, so a merge from the other tree w is
  # held as this session's.
  rm -rf "$r/.markgate-bughunt-sessions.d"
  rm -f "$r/.markgate-bughunt-pending.d/peer"   # an unattributed file would hold the merge
  printf 'CdkdBughuntInline\n' >"$r/.markgate-bughunt-pending.d/hunt-x"
  gate_s "$r" "CDKD_BUGHUNT_OWNER=hunt-x .claude/skills/hunt-bugs/bughunt-track.sh add CdkdI" "sess-before" || true
  rm -f "$GATE_ERR"
  rc=0; gate_s "$w" "gh pr merge 5 --squash" "sess-after" || rc=$?
  expect_s "before the re-add, the resumed session sees a peer's hunt (notice)" 0 "$rc" "Re-run bughunt-track.sh add"
  gate_s "$r" "CDKD_BUGHUNT_OWNER=hunt-x .claude/skills/hunt-bugs/bughunt-track.sh add CdkdI" "sess-after" || true
  rm -f "$GATE_ERR"
  rc=0; gate_s "$w" "gh pr merge 5 --squash" "sess-after" || rc=$?
  expect_s "after the re-add, the resumed session's hunt holds a merge from another tree" 2 "$rc" "a /hunt-bugs run this session armed"
  git -C "$r" worktree remove --force "$w" 2>/dev/null || true

  # The tracker's clear drops the owner's session record with its file.
  mkdir -p "$r/.markgate-bughunt-sessions.d"; printf 'sess-add\n' >"$r/.markgate-bughunt-sessions.d/run-42"
  (cd "$r" && CDKD_BUGHUNT_OWNER=run-42 bash .claude/skills/hunt-bugs/bughunt-track.sh clear >/dev/null)
  if [ -e "$r/.markgate-bughunt-sessions.d/run-42" ]; then bad "clear drops the owner's session record"; else ok "clear drops the owner's session record"; fi
  rm -rf "$r"
}

session_test

echo
echo "bughunt-clean-gate: ${PASS} passed, ${FAIL} failed"
[ "$FAIL" -eq 0 ]
