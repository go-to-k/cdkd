#!/usr/bin/env bash
# bughunt-clean-gate.sh
#
# PreToolUse hook. Blocks `git commit`, `gh pr create`, and `gh pr merge` while
# a /hunt-bugs session still has un-destroyed AWS resources tracked in the
# sentinel `.markgate-bughunt-pending` (at the shared main-tree root).
#
# WHY: /hunt-bugs deploys real AWS resources to find latent cdkd bugs. The one
# unacceptable outcome is forgetting to destroy them. Rather than trust the
# operator to remember, the skill records every deployed stack in the sentinel
# via `bughunt-track.sh add`, and this gate makes it physically impossible to
# land any commit / PR until `bughunt-track.sh clear` empties the sentinel —
# which the skill runs ONLY after destroy + orphan-zero verification. This is
# the structural counterpart of the destroy-and-verify step in
# `.claude/skills/hunt-bugs/SKILL.md`: the skill says it, the hook enforces
# it.
#
# SCOPE OF THE BLOCK DECISION (issue #1615 for `git commit`):
#   * `gh pr merge` AGGREGATES across ALL owners (plus the legacy flat
#     sentinel). A hunt lands its fix from a LANE worktree that is not its
#     own tree — `work-issues` creates parallel lanes under the MAIN checkout's
#     `.claude/worktrees/`, not under an IN-PLACE hunt's tree — so no owner key
#     identifies the hunt's lanes, and only a repo-wide merge block keeps a
#     hunt from landing work while its stacks are live.
#   * `gh pr create` and `git commit` are scoped to the CALLER'S OWNER only:
#     neither lands anything on the shared branch, so a lane's PR (and its CI
#     and review) may proceed while a hunt runs; the merge above is where it
#     waits. A commit or PR creates no AWS resources and changes nothing about
#     another owner's orphans, and the destructive release
#     (`bughunt-track.sh clear`) is per-owner BY DESIGN — so a third party
#     must never be handed a remediation it must not follow (destroying stacks
#     it does not own is exactly the cross-session trespass the worktree-owner
#     rules forbid). When a command is allowed while OTHER owners still have
#     pending stacks, a NON-blocking notice is printed to stderr so the
#     information is not lost; a merge held only by other owners' stacks is
#     told to wait, never to destroy or clear.
#   * The legacy flat sentinel `.markgate-bughunt-pending` carries no owner
#     attribution, so it stays conservative and blocks every verb for every
#     caller.
#
# The sentinel is resolved at the SHARED main-tree root (via --git-common-dir)
# so a fix committed from a feature worktree still sees a sentinel armed from
# the main tree.

# Shared command-position matcher (issue #1455): catches the guarded verb
# after ANY chained command (`git push && gh pr create`), not just after an
# optional leading `cd`. See .claude/hooks/lib/command-match.sh.
# shellcheck source=lib/command-match.sh
__hook_dir="${BASH_SOURCE[0]%/*}"
# `%/*` leaves the string unchanged when the path has no slash (invoked as
# `bash <gate>.sh` from inside the hooks dir), which would look for
# `<script-name>/lib/...`. Fall back to the cwd in that case.
[ "$__hook_dir" = "${BASH_SOURCE[0]}" ] && __hook_dir="."
if ! . "$__hook_dir/lib/command-match.sh" 2>/dev/null \
  || ! declare -F cmd_matches_verb >/dev/null \
  || ! declare -F gate_matches >/dev/null \
  || ! declare -F gate_target_dir_strict >/dev/null \
  || ! declare -F gate_refuse_unresolved_target >/dev/null \
  || ! declare -F cmd_last_cd_target >/dev/null \
  || ! declare -F strip_noncommand_spans >/dev/null; then
  # FAIL CLOSED. Without the helper `cmd_matches_verb` is undefined, the
  # `if ! cmd_matches_verb ...` guard below sees exit 127 (truthy for `!`),
  # and the hook would `exit 0` -- silently disabling the gate, which is the
  # exact failure mode this file exists to prevent. Refuse instead.
  echo "Blocked: .claude/hooks/lib/command-match.sh is missing or unloadable," >&2
  echo "so this gate cannot evaluate the command. Restore the file; do not" >&2
  echo "work around the gate." >&2
  exit 2
fi

# go-to-k/cdkd#2729: the load guard above covers the FUNCTIONS this hook calls
# and CANNOT see a missing CONSTANT. Reading one the library does not define
# aborts under `set -u` with exit 1, and per .claude/rules/hooks.md any exit
# that is not 2 propagates as a NON-BLOCKING error -- i.e. a PASS. Refuse
# instead, unconditionally and before the first constant is read, naming every
# GATE_* constant read below. NOT yet fenced as a class -- the fence was split
# out of this change and is tracked by go-to-k/cdkd#2826, so nothing
# mechanical notices a hook that reads a constant without this call.
if ! declare -F gate_require_const >/dev/null 2>&1; then
  # The helper itself is missing, so nothing below can be trusted either.
  echo "Blocked: .claude/hooks/lib/command-match.sh loaded but does not define" >&2
  echo "gate_require_const, so this gate cannot verify the constants it reads." >&2
  exit 2
fi
gate_require_const GATE_RE_GH_PR_CREATE_OR_MERGE GATE_RE_GH_PR_MERGE GATE_RE_GIT_COMMIT

set -u

input=$(cat 2>/dev/null || true)

cmd=$(printf '%s' "$input" | jq -r '.tool_input.command // ""' 2>/dev/null || echo "")
hook_cwd=$(printf '%s' "$input" | jq -r '.cwd // ""' 2>/dev/null || echo "")

# Matching goes through the SHARED command-position matcher
# (.claude/hooks/lib/command-match.sh, issue #1455): heredoc bodies and
# quoted spans are stripped, then the verb is matched at line start OR
# after a `&&` / `||` / `;` / `|` operator. That catches chained
# invocations the old line-start anchor missed, while a quoted mention
# still does not fire (it is removed rather than dodged by position).
git_commit_re="$GATE_RE_GIT_COMMIT"
gh_pr_re="$GATE_RE_GH_PR_CREATE_OR_MERGE"

# Record WHICH guarded verb matched — the block decision is verb-scoped (see
# the header). A command containing `gh pr merge` anywhere takes the merge
# path, i.e. the stricter repo-wide aggregation.
is_commit=0
is_pr=0
is_merge=0
cmd_matches_verb "$cmd" "$git_commit_re" && is_commit=1
cmd_matches_verb "$cmd" "$gh_pr_re" && is_pr=1
cmd_matches_verb "$cmd" "$GATE_RE_GH_PR_MERGE" && is_merge=1
if [ "$is_commit" -eq 0 ] && [ "$is_pr" -eq 0 ]; then
  exit 0
fi

# Resolve where the command runs (cwd-aware; mirrors the other gates).
# FAIL CLOSED on a target this parser cannot read (go-to-k/cdkd#2027). The
# previous form read no `-C` at all and fell back to the payload cwd on an
# unresolvable `cd`, so a command aimed at another tree was judged against the
# session's own -- a silent wrong-tree pass rather than a refusal.
__verb_ere="($git_commit_re|$gh_pr_re)"
if ! target_dir=$(gate_target_dir_strict "$cmd" "${hook_cwd:-$PWD}" "$__verb_ere"); then
  gate_refuse_unresolved_target "bughunt-clean-gate" "${hook_cwd:-$PWD}"
fi

# Not a git repo (or git unavailable) → nothing to gate.
git -C "$target_dir" rev-parse --git-dir >/dev/null 2>&1 || exit 0

# Resolve the shared main-tree root (parent of the common .git dir) so the
# sentinel is the same path regardless of which worktree this runs in.
git_common="$(git -C "$target_dir" rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)"
if [ -n "$git_common" ]; then
  main_root="$(dirname "$git_common")"
else
  main_root="$(git -C "$target_dir" rev-parse --show-toplevel 2>/dev/null || echo "$target_dir")"
fi
# Per-owner sentinel files live under this directory (one file per concurrent
# bug-hunt owner — see bughunt-track.sh's PARALLEL-SAFE DESIGN). Only the
# destructive `clear` side is per-owner everywhere (so one agent can never
# release another's gate); the read-only block decision here is repo-wide for
# `gh pr merge` and owner-scoped for `gh pr create` / `git commit` — see the
# header comment.
pending_dir="${main_root}/.markgate-bughunt-pending.d"
# Legacy single-file sentinel (pre per-owner) is still honored so an in-flight
# upgrade or an older bughunt-track.sh writer is not silently un-gated.
legacy="${main_root}/.markgate-bughunt-pending"

# Collect every non-empty sentinel source (per-owner files + legacy flat file).
sources=()
if [ -d "$pending_dir" ]; then
  while IFS= read -r f; do
    [ -s "$f" ] && sources+=("$f")
  done < <(find "$pending_dir" -type f 2>/dev/null)
fi
[ -s "$legacy" ] && sources+=("$legacy")

# No sentinel sources → no pending bug-hunt resources → pass.
[ "${#sources[@]}" -gt 0 ] || exit 0

# Split the sources into the caller's own (its owner file, plus the legacy flat
# sentinel) and other owners'. Derive the caller's owner key EXACTLY the way
# bughunt-track.sh does (explicit $CDKD_BUGHUNT_OWNER override wins, else the
# target worktree's toplevel), sanitized identically, so the gate and the
# tracker agree on the key.
owner_raw="${CDKD_BUGHUNT_OWNER:-}"
if [ -z "$owner_raw" ]; then
  owner_raw="$(git -C "$target_dir" rev-parse --show-toplevel 2>/dev/null || echo "$target_dir")"
fi
owner_key="$(printf '%s' "$owner_raw" | sed 's#[^A-Za-z0-9._-]#_#g')"
own_sources=()
other_sources=()
for f in "${sources[@]}"; do
  if [ "$f" = "${pending_dir}/${owner_key}" ]; then
    own_sources+=("$f")
  elif [ "$f" = "$legacy" ]; then
    # The legacy flat sentinel carries no owner attribution — it may well be
    # this caller's own pre-upgrade hunt. Stay conservative: block.
    own_sources+=("$f")
  else
    other_sources+=("$f")
  fi
done

# pr merge blocks on every source (repo-wide); git commit / pr create on the
# caller's own only, the rest being informational.
block_sources=()
if [ "$is_merge" -eq 1 ]; then
  block_sources=("${sources[@]}")
elif [ "${#own_sources[@]}" -gt 0 ]; then
  block_sources=("${own_sources[@]}")
fi

# Count non-blank stack lines across the blocking sources. cat is guarded by
# the non-empty check so it never reads stdin.
pending=0
if [ "${#block_sources[@]}" -gt 0 ]; then
  pending=$(cat "${block_sources[@]}" 2>/dev/null | grep -cvE '^[[:space:]]*$' || echo 0)
fi

if [ "$pending" -eq 0 ]; then
  # Allowed. On the commit / create paths, if OTHER owners still have pending
  # stacks, surface them as a NON-blocking informational notice (exit 0) so
  # the information is not lost — but hand out NO remediation: destroying or
  # clearing another owner's stacks is exactly what the caller must not do.
  if [ "${#other_sources[@]}" -gt 0 ]; then
    other_pending=$(cat "${other_sources[@]}" 2>/dev/null | grep -cvE '^[[:space:]]*$' || echo 0)
    if [ "$other_pending" -gt 0 ]; then
      {
        echo "[bughunt-clean-gate notice] informational only — this command is ALLOWED."
        echo "Other bug-hunt owner(s) still have ${other_pending} un-destroyed stack(s):"
        for f in "${other_sources[@]}"; do
          ob="$(basename "$f")"
          grep -vE '^[[:space:]]*$' "$f" 2>/dev/null | sed "s|^|  - |;s|\$| (owner file: ${ob})|"
        done
        echo "These are NOT yours to act on: only the owning session (or a human) may"
        echo "destroy those stacks and run bughunt-track.sh clear. gh pr merge"
        echo "will remain blocked repo-wide until every owner is clean."
      } >&2
    fi
  fi
  exit 0
fi

# Held only by OTHER owners' stacks (the merge path): those are not the
# caller's to destroy or clear, so the remediation below must not be handed
# out. Wait for that hunt instead.
own_pending=0
if [ "${#own_sources[@]}" -gt 0 ]; then
  own_pending=$(cat "${own_sources[@]}" 2>/dev/null | grep -cvE '^[[:space:]]*$' || echo 0)
fi
if [ "$own_pending" -eq 0 ]; then
  {
    echo "Blocked by bughunt-clean-gate: gh pr merge waits while ANY /hunt-bugs"
    echo "owner has un-destroyed stacks, and other owner(s) still have ${pending}:"
    for f in "${other_sources[@]}"; do
      ob="$(basename "$f")"
      grep -vE '^[[:space:]]*$' "$f" 2>/dev/null | sed "s|^|  - |;s|\$| (owner file: ${ob})|"
    done
    echo
    echo "These are NOT yours to act on: do not destroy them or run"
    echo "bughunt-track.sh clear. Wait for the owning hunt to finish (poll"
    echo "${pending_dir}/ until it is empty or missing), then retry the merge."
  } >&2
  exit 2
fi

{
  echo "Blocked by bughunt-clean-gate: your /hunt-bugs session still has"
  echo "${own_pending} un-destroyed stack(s) tracked under:"
  echo "  ${pending_dir}/"
  echo
  echo "Pending stacks:"
  cat "${own_sources[@]}" 2>/dev/null | grep -vE '^[[:space:]]*$' | sed 's/^/  - /'
  echo
  echo "Required action — destroy every tracked stack, verify zero orphans,"
  echo "then release the gate (run clear from the SAME worktree you armed from,"
  echo "or set CDKD_BUGHUNT_OWNER to the same value):"
  echo "  node dist/cli.js destroy <Stack> --state-bucket <bucket> --force   # each stack"
  echo "  .claude/skills/hunt-bugs/bughunt-track.sh verify --state-bucket <bucket>"
  echo "  .claude/skills/hunt-bugs/bughunt-track.sh clear"
  echo
  echo "Do NOT delete the sentinel by hand to bypass this — the whole point is"
  echo "that bug-hunt resources cannot be forgotten. Clear it only after the"
  echo "destroy + orphan-zero verification actually passed."
} >&2
exit 2
