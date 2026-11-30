#!/usr/bin/env bash
# Smoke tests for bughunt-clean-gate.sh + bughunt-track.sh (parallel-safe
# per-owner sentinel + owner-scoped block decision for every verb).
#
# Part 1 sets up a throwaway git repo, arms the bug-hunt sentinel (legacy flat
# file OR the per-owner `.d/` directory — foreign-owner or own-owner files),
# runs the hook against simulated tool input, and asserts the expected
# pass (0) / block (2) behavior, plus the non-blocking stderr notice on the
# foreign-owner path.
#
# Part 2 drives bughunt-track.sh directly with distinct CDKD_BUGHUNT_OWNER
# values to prove the SPOF fix: one owner's `clear` must NOT release another
# owner's pending resources: the gate keeps blocking the owner that still has
# pending stacks, while a tree that owns none passes.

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
# run <name> <arm:none|legacy|dir|owndir|nested|sibling|envowner|emptydir> <cmd> <expect_exit> [<want_stderr_substr>]
#
# Arm modes:
#   legacy   - flat `.markgate-bughunt-pending` file (no owner attribution)
#   dir      - per-owner `.d/` with two FOREIGN owner files (owner_a, owner_b)
#   owndir   - per-owner `.d/` with the COMMITTING repo's OWN owner file
#              (key derived exactly as the hook / bughunt-track.sh derive it)
#   nested   - per-owner `.d/` with a file keyed by the repo's PARENT
#              directory: the caller is a lane tree nested in the owner's tree
#   sibling  - per-owner `.d/` with a file keyed by the repo's path minus its
#              last character: the caller's key extends it, but not at a `/`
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
    nested | sibling)
      local top key
      top="$(git -C "$tmp" rev-parse --show-toplevel)"
      if [ "$arm" = "nested" ]; then top="$(dirname "$top")"; else top="${top%?}"; fi
      key="$(printf '%s' "$top" | sed 's#[^A-Za-z0-9._-]#_#g')"
      mkdir -p "$tmp/.markgate-bughunt-pending.d"
      printf 'CdkdBughuntLane\n' > "$tmp/.markgate-bughunt-pending.d/${key}"
      ;;
    envowner)
      mkdir -p "$tmp/.markgate-bughunt-pending.d"
      printf 'CdkdBughuntEnv\n' > "$tmp/.markgate-bughunt-pending.d/agent-X"
      hook_env="agent-X"
      ;;
    emptydir)
      mkdir -p "$tmp/.markgate-bughunt-pending.d"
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

# Armed via per-owner .d/ with FOREIGN owners only: every guarded verb from a
# non-owning tree PASSES with a non-blocking stderr notice (issue #1615 for
# git commit; the gh verbs followed). Another hunt's live stacks are not this
# caller's to clean up, so they must not hold its commit or PR.
run "foreign owners + git commit passes with notice"   dir "git commit -m x" 0 "[bughunt-clean-gate notice]"
run "foreign owners + gh pr create passes with notice" dir "gh pr create --fill"    0 "[bughunt-clean-gate notice]"
run "foreign owners + gh pr merge passes with notice"  dir "gh pr merge 5 --squash" 0 "[bughunt-clean-gate notice]"
run "foreign owners + commit && pr create passes"      dir "git commit -m x && gh pr create --fill" 0

# Armed via the caller's OWN owner file: every guarded verb blocks.
run "own owner + git commit blocks"       owndir "git commit -m x"        2
run "own owner + gh pr create blocks"     owndir "gh pr create --fill"    2
run "own owner + gh pr merge blocks"      owndir "gh pr merge 5 --squash" 2
run "own owner + commit && pr create blocks" owndir "git commit -m x && gh pr create --fill" 2

# A lane tree NESTED in the owner's tree lands the hunt's fix, so it is gated by
# the hunt's stacks; a sibling whose key only shares a prefix is not.
run "nested lane + gh pr create blocks"   nested "gh pr create --fill"    2
run "nested lane + git commit blocks"     nested "git commit -m x"        2
run "sibling tree + gh pr create passes"  sibling "gh pr create --fill"   0 "[bughunt-clean-gate notice]"

# A FLAG BETWEEN `pr` AND THE VERB (go-to-k/cdkd#3242). `gh` accepts `-R` /
# `--repo` in either slot and resolves the repo from it identically, but
# `GATE_RE_GH_PR_CREATE_OR_MERGE` saw only the slot LEFT of `pr` -- so this
# gate released un-destroyed AWS resources for the price of moving one flag
# three words right. Each of these passes (rc=0) against the pre-#3242 library
# and blocks here; the own-owner create / merge cases above are their unshifted
# controls.
run "own owner + pr -R <slug> merge blocks"      owndir "gh pr -R go-to-k/cdkd merge 5 --squash" 2
run "own owner + pr --repo <slug> create blocks" owndir "gh pr --repo go-to-k/cdkd create --fill" 2
run "own owner + pr -R<slug> merge blocks"       owndir "gh pr -Rgo-to-k/cdkd merge 5 --squash" 2
run "own owner + pr --repo=<slug> merge blocks"  owndir "gh pr --repo=go-to-k/cdkd merge 5 --squash" 2
# POLARITY: a READ verb under the same spelling must still pass -- the absorber
# admits any token after the first flag, so `create|merge` is the only brake.
run "own owner + pr -R <slug> view passes"       owndir "gh pr -R go-to-k/cdkd view 5" 0
run "own owner + pr -R <slug> list passes"       owndir "gh pr -R go-to-k/cdkd list" 0

# CDKD_BUGHUNT_OWNER override: owner file for agent-X + hook invoked with
# CDKD_BUGHUNT_OWNER=agent-X from a repo whose path-derived key differs →
# the override must win and the commit must block.
run "env-owner override + git commit blocks" envowner "git commit -m x" 2

# Armed: non-gated commands still pass.
run "own owner + git status passes"       owndir "git status"            0
run "own owner + git push passes"         owndir "git push origin main"  0

# Armed: quoted-body false positives must NOT block (line-start anchoring).
run "own owner + echo mentioning git commit"  owndir "echo 'run git commit later'"           0
run "own owner + echo mentioning gh pr merge" owndir "echo 'remember to gh pr merge soon'"   0

# ---------------------------------------------------------------------------
# Part 2 — bughunt-track.sh per-owner isolation (the SPOF fix)
#
# Two owners arm the gate from the SAME repo (simulating two parallel agents
# in two worktrees). Owner A clears; the gate must still block owner B's
# `gh pr merge` because B still has a pending stack. This is the regression
# test for the old single-file `clear` that wiped everyone's entries.
#
# The decision is owner-scoped, so each probe names the owner it runs as; a
# probe from the repo tree (which owns neither agent-A nor agent-B) passes —
# asserted explicitly below.
# ---------------------------------------------------------------------------
gate_blocks() {
  # gate_blocks <repo-dir> <cmd> [<owner>] → 0 if the gate blocks (exit 2), 1 otherwise
  local dir="$1" cmd="$2" owner="${3:-}" payload ec
  payload="{\"tool_input\":{\"command\":\"$cmd\"},\"cwd\":\"$dir\"}"
  set +e
  printf '%s' "$payload" | CDKD_BUGHUNT_OWNER="$owner" bash "$HOOK" >/dev/null 2>&1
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

  if gate_blocks "$tmp" "gh pr merge 5 --squash" agent-A; then ok "both owners armed -> A's pr merge blocks"; else bad "both owners armed -> A's pr merge blocks"; fi

  # Owner-scoped: the repo tree owns neither pending file, so its commit and
  # its PR pass even while both agents are armed.
  if gate_blocks "$tmp" "git commit -m x"; then bad "both owners armed -> non-owner git commit passes"; else ok "both owners armed -> non-owner git commit passes"; fi
  if gate_blocks "$tmp" "gh pr merge 5 --squash"; then bad "both owners armed -> non-owner pr merge passes"; else ok "both owners armed -> non-owner pr merge passes"; fi

  # Owner A clears. The dangerous old behavior would wipe B too.
  CDKD_BUGHUNT_OWNER="agent-A" bash "$track" clear >/dev/null

  if gate_blocks "$tmp" "gh pr merge 5 --squash" agent-B; then ok "after A clears, B still pending -> B's pr merge STILL blocks"; else bad "after A clears, B still pending -> B's pr merge STILL blocks (SPOF regression!)"; fi
  if gate_blocks "$tmp" "gh pr merge 5 --squash" agent-A; then bad "after A clears -> A's pr merge passes"; else ok "after A clears -> A's pr merge passes"; fi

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
  if gate_blocks "$tmp" "gh pr merge 5 --squash" agent-B; then bad "after both clear -> gate releases"; else ok "after both clear -> gate releases"; fi

  popd >/dev/null
  rm -rf "$tmp"
}

parallel_test

echo
echo "bughunt-clean-gate: ${PASS} passed, ${FAIL} failed"
[ "$FAIL" -eq 0 ]
