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
#   * `gh pr merge` blocks on the caller's own file, the legacy flat
#     sentinel, and every OTHER owner's file that is this SESSION's, carries no
#     session record, or is stale (go-to-k/cdkd#7473). A hunt lands its fix
#     from a LANE worktree that is not its own tree — `work-issues` creates
#     parallel lanes under the MAIN checkout's `.claude/worktrees/`, not under
#     an IN-PLACE hunt's tree — so no owner key identifies the hunt's lanes;
#     the session does. A peer's fresh, attributed hunt only prints a notice:
#     waiting on it protects nothing, and a forgotten one goes stale.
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
#     information is not lost; a merge held only by an unattributed or stale
#     owner is told to wait or ask, never to destroy or clear.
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
gate_require_const GATE_RE_GH_PR_CREATE_OR_MERGE GATE_RE_GH_PR_MERGE GATE_RE_GIT_COMMIT CMD_MATCH_PLACEHOLDER

set -u

input=$(cat 2>/dev/null || true)

cmd=$(printf '%s' "$input" | jq -r '.tool_input.command // ""' 2>/dev/null || echo "")
hook_cwd=$(printf '%s' "$input" | jq -r '.cwd // ""' 2>/dev/null || echo "")
session_id=$(printf '%s' "$input" | jq -r '.session_id // ""' 2>/dev/null || echo "")

# go-to-k/cdkd#7473: record which STACKS each session armed, so the merge
# decision below can tell this session's own hunt in ANOTHER tree (a lane
# worktree landing the hunt's fix) from an unrelated peer's hunt. A
# `bughunt-track.sh add <stacks>` in command position appends its stack names
# to `.markgate-bughunt-sessions.d/<session key>`. Attribution is by stack
# NAME (each carries the hunt's run id), never by owner key: the key depends
# on cwd, `cd`, the script path and CDKD_BUGHUNT_OWNER, which no parse of the
# command text can follow in general. Stack arguments this parse cannot read
# (quoted, `$`-expanded, globbed) list the SESSION in `+unreadable` instead
# (`+` is outside the key charset), which holds that session's merges on
# every other owner file; it lapses only with the session id. A resumed
# session (`claude -r` / `-c`) gets a NEW id: re-running the idempotent `add`
# of its stacks re-binds them (hunt-bugs SKILL.md).
_bh_key() { printf '%s' "$1" | sed 's#[^A-Za-z0-9._-]#_#g'; }
_bh_append() { # _bh_append <file> <line>: add the line once
  grep -qxF -- "$2" "$1" 2>/dev/null && return 0
  mkdir -p "$(dirname "$1")" 2>/dev/null && printf '%s\n' "$2" >>"$1" 2>/dev/null
  return 0
}
_bh_root() { # _bh_root <dir> -> the shared main-tree root, or nothing
  local common
  [ -n "$1" ] || return 0   # `git -C ""` would read this process's cwd
  common="$(git -C "$1" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" || return 0
  [ -n "$common" ] && dirname "$common"
}
_bh_ere='(bash[[:space:]]+)?([^[:space:]]*/)?bughunt-track\.sh[[:space:]]+add([[:space:]]|$)'
# go-to-k/cdkd#7622: each add is recorded at the root its TRACKER writes to,
# which bughunt-track.sh derives from its OWN location -- not at the payload
# cwd's root (a hunt's shell sits in its non-git /tmp app dir). Per add, the
# first root found: the script path when absolute; the cwd the shell has at
# that add (the payload cwd moved by each literal `cd` before it; a `cd` in
# `( )`, `$( )`, a pipe stage or the background lasts only there), a relative
# script path resolved against it; the payload cwd; this hook's own repo.
#
# _bh_cwds prints "<cwd>TAB<segment>" for every segment naming the tracker;
# <cwd> is "?" after a `cd` this parse cannot read ($-expanded, a quoted path
# with spaces, ...). Known miscount: a `case` arm's `x)` closes a `( )` early.
_bh_cwds() { # _bh_cwds <stripped command> <start cwd>
  printf '%s\n' "$1" | awk -v start="$2" -v home="${HOME:-}" -v ph="$CMD_MATCH_PLACEHOLDER" '
    function flush(term,   s, n, a, t) {
      s = seg; seg = ""
      sub(/^[ \t]+/, "", s); sub(/[ \t]+$/, "", s)
      while (match(s, /^(if|then|else|elif|do|while|until|time|!|\{)[ \t]+/)) s = substr(s, RLENGTH + 1)
      if (s ~ /^cd([ \t]|$)/) {
        if (term == "&" || term == "|") return   # a background job or pipe stage is a child
        n = split(s, a, /[ \t]+/); t = a[2]
        if (t == "--") { n--; t = a[3] }
        if (n < 2) cwd[d] = (home != "" ? home : "?")
        else if (t ~ /[$`*?{[]/ || t ~ /^-/ || index(t, ph)) cwd[d] = "?"
        else if (t ~ /^~\//) cwd[d] = (home != "" ? home substr(t, 2) : "?")
        else if (t ~ /^~/) cwd[d] = "?"
        else if (t ~ /^\//) cwd[d] = t
        else if (cwd[d] != "?") cwd[d] = cwd[d] "/" t
        return
      }
      if (index(s, "bughunt-track.sh")) print cwd[d] "\t" s
    }
    BEGIN { d = 0; cwd[0] = (start != "" ? start : "?") }
    {
      n = length($0); i = 1
      while (i <= n) {
        c = substr($0, i, 1); c2 = substr($0, i, 2)
        if (c == "#" && (i == 1 || substr($0, i - 1, 1) ~ /[ \t]/)) break
        if (c2 == "&&" || c2 == "||") { flush(c2); i += 2; continue }
        if (c == "&" && (substr($0, i - 1, 1) == ">" || substr($0, i + 1, 1) == ">")) { seg = seg c; i++; continue }
        if (c == ";" || c == "|" || c == "&") { flush(c); i++; continue }
        if (c == "(") { flush(c); d++; cwd[d] = cwd[d - 1]; i++; continue }
        if (c == ")") { flush(c); if (d > 0) d--; i++; continue }
        seg = seg c; i++
      }
      flush("\n")
    }'
}
_bh_record() { # _bh_record <cwd or ?> <add segment>: record one add's stacks
  local cwd="$1" seg="$2" script r tok args ok=1 names=""
  script="$(printf '%s\n' "$seg" | sed -n -E '1s#^(.*[[:space:]])?([^[:space:]]*bughunt-track\.sh)[[:space:]]+add([[:space:]].*)?$#\2#p')"
  case "$script" in "~/"*) script="${HOME:-}/${script#\~/}" ;; esac
  r=""
  case "$script" in /*) r="$(_bh_root "${script%/*}")" ;; esac
  if [ -z "$r" ] && [ "$cwd" != "?" ]; then
    case "$script" in
      /*) ;;
      */*) r="$(_bh_root "$cwd/${script%/*}")" ;;
    esac
    [ -n "$r" ] || r="$(_bh_root "$cwd")"
  fi
  [ -n "$r" ] || r="$(_bh_root "$hook_cwd")"
  [ -n "$r" ] || r="$(_bh_root "$__hook_dir")"
  [ -n "$r" ] || return 0
  args="$(printf '%s\n' "$seg" | sed -E 's/.*bughunt-track\.sh[[:space:]]+add([[:space:]]+|$)//')"
  set -f   # split the arguments, never glob them against the cwd
  for tok in $args; do
    case "$tok" in
      '#'*) break ;;                              # a comment ends the args
      *'<'* | *'>'*) continue ;;                  # a redirection
      *"$CMD_MATCH_PLACEHOLDER"* | *'$'* | *'`'* | *'*'* | *'?'* | *'['*) ok=0 ;;
    esac
    tok="${tok%%[)\}]*}"
    [ -n "$tok" ] && names="$names $tok"
  done
  if [ "$ok" -eq 1 ]; then
    for tok in $names; do
      _bh_append "$r/.markgate-bughunt-sessions.d/$(_bh_key "$session_id")" "$tok"
    done
  else
    _bh_append "$r/.markgate-bughunt-sessions.d/+unreadable" "$session_id"
  fi
  set +f
}
if [ -n "$session_id" ] && cmd_matches_verb "$cmd" "$_bh_ere"; then
  # Quoted spans and heredoc bodies are neutralised to the matcher's
  # placeholder byte first, so a separator inside one splits nothing.
  # A quoted `cd` path holding nothing special (no quote, `$`, backtick,
  # backslash, space or leading `~`) is unquoted first: the stripper would
  # turn it into one unreadable placeholder byte.
  _bh_unq="$(printf '%s\n' "$cmd" | sed -E \
    -e "s/(^|[;&|({[:space:]])cd([[:space:]]+--)?[[:space:]]+\"([^~\"\$\`\\\\'[:space:]][^\"\$\`\\\\'[:space:]]*)\"/\\1cd\\2 \\3/g" \
    -e "s/(^|[;&|({[:space:]])cd([[:space:]]+--)?[[:space:]]+'([^~'\"[:space:]][^'\"[:space:]]*)'/\\1cd\\2 \\3/g")"
  _bh_lines="$(_bh_cwds "$(strip_noncommand_spans "$_bh_unq")" "$hook_cwd")"
  _bh_tab="$(printf '\t')"
  while IFS="$_bh_tab" read -r _bh_cwd _bh_seg; do
    printf '%s\n' "$_bh_seg" | grep -qE "$_bh_ere" || continue
    _bh_record "$_bh_cwd" "$_bh_seg"
  done <<<"$_bh_lines"
fi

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
# path, i.e. the session- and staleness-aware decision.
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
# release another's gate); the read-only block decision here is session-aware
# for `gh pr merge` and owner-scoped for `gh pr create` / `git commit` — see
# the header comment.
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

# go-to-k/cdkd#7473: pr merge blocks on the caller's own sources and, among
# OTHER owners' files, on the ones this merge must not land past:
#   * a file listing a stack THIS SESSION armed (its stack list above) -- a
#     hunt lands its fix from a lane worktree with no owner key of its own, so
#     the session's stack names are what tie the lane to the hunt;
#   * a file listing a stack NO session recorded, any file when this payload
#     has no session id, and every file for an `+unreadable` session: nothing
#     says whose it is, so it may be this session's -- fail closed;
#   * a STALE file (unchanged for CDKD_BUGHUNT_STALE_MINUTES, default 720 =
#     12h; `bughunt-track.sh add` touches it only when it appends a NEW stack):
#     a forgotten hunt, which any session's merge keeps surfacing.
# A FRESH file whose stacks other sessions armed is a peer's live hunt: the
# merge proceeds with a notice, since waiting on it protects nothing.
# git commit / pr create block on the caller's own sources only.
stale_min="${CDKD_BUGHUNT_STALE_MINUTES:-720}"
case "$stale_min" in '' | *[!0-9]*) stale_min=720 ;; esac
sessions_dir="${main_root}/.markgate-bughunt-sessions.d"
session_sources=()
held_sources=()
live_sources=()
# A session whose `add` arguments could not be read holds on every file.
unreadable=0
[ -n "$session_id" ] && grep -qxF -- "$session_id" "${sessions_dir}/+unreadable" 2>/dev/null && unreadable=1
my_list="${sessions_dir}/$(printf '%s' "$session_id" | sed 's#[^A-Za-z0-9._-]#_#g')"
peer_lists=()
if [ -d "$sessions_dir" ]; then
  while IFS= read -r l; do
    [ "$l" = "$my_list" ] || peer_lists+=("$l")
  done < <(find "$sessions_dir" -maxdepth 1 -type f ! -name '+unreadable' 2>/dev/null)
fi
for f in ${other_sources[@]+"${other_sources[@]}"}; do
  # Per stack: this session armed it (mine), another session did (peer), or
  # nobody is recorded for it (unrecorded).
  mine=0
  unrecorded=0
  while IFS= read -r stack; do
    # A blank line is no stack; any other line no list can match exactly
    # (whitespace included) counts as unrecorded below.
    case "$stack" in '' | *[![:space:]]*) ;; *) continue ;; esac
    [ -n "$stack" ] || continue
    if [ -n "$session_id" ] && grep -qxF -- "$stack" "$my_list" 2>/dev/null; then
      mine=1
    elif [ "${#peer_lists[@]}" -eq 0 ] || ! grep -qxF -- "$stack" "${peer_lists[@]}" 2>/dev/null; then
      unrecorded=1
    fi
  done <"$f"
  if [ "$mine" -eq 1 ]; then
    session_sources+=("$f")
  elif [ -z "$session_id" ] || [ "$unrecorded" -eq 1 ] || [ "$unreadable" -eq 1 ]; then
    held_sources+=("$f")
  elif [ -n "$(find "$f" -mmin +"$stale_min" 2>/dev/null)" ]; then
    held_sources+=("$f")
  else
    live_sources+=("$f")
  fi
done

block_sources=()
if [ "$is_merge" -eq 1 ]; then
  block_sources=(
    ${own_sources[@]+"${own_sources[@]}"}
    ${session_sources[@]+"${session_sources[@]}"}
    ${held_sources[@]+"${held_sources[@]}"}
  )
  # What stays informational on this path is the peers' live hunts only.
  other_sources=(${live_sources[@]+"${live_sources[@]}"})
elif [ "${#own_sources[@]}" -gt 0 ]; then
  block_sources=("${own_sources[@]}")
fi

# Count non-blank stack lines across the blocking sources. cat is guarded by
# the non-empty check so it never reads stdin.
pending=0
if [ "${#block_sources[@]}" -gt 0 ]; then
  pending=$(cat "${block_sources[@]}" 2>/dev/null | grep -cvE '^[[:space:]]*$' || true)
fi

if [ "$pending" -eq 0 ]; then
  # Allowed. On the commit / create paths, if OTHER owners still have pending
  # stacks, surface them as a NON-blocking informational notice (exit 0) so
  # the information is not lost — but hand out NO remediation: destroying or
  # clearing another owner's stacks is exactly what the caller must not do.
  if [ "${#other_sources[@]}" -gt 0 ]; then
    other_pending=$(cat "${other_sources[@]}" 2>/dev/null | grep -cvE '^[[:space:]]*$' || true)
    if [ "$other_pending" -gt 0 ]; then
      {
        echo "[bughunt-clean-gate notice] informational only — this command is ALLOWED."
        echo "Other bug-hunt owner(s) still have ${other_pending} un-destroyed stack(s):"
        for f in "${other_sources[@]}"; do
          ob="$(basename "$f")"
          grep -vE '^[[:space:]]*$' "$f" 2>/dev/null | sed "s|^|  - |;s|\$| (owner file: ${ob})|"
        done
        echo "Unless one is your OWN hunt from before a session resume, these are NOT"
        echo "yours to act on: only the owning session (or a human) may destroy them."
        echo "Resumed your own hunt? Re-run bughunt-track.sh add <its stacks> from the"
        echo "tree that armed it, so the merge gate knows this session again."
      } >&2
    fi
  fi
  exit 0
fi

# Held only by OTHER owners' files (the merge path).
own_pending=0
if [ "${#own_sources[@]}" -gt 0 ]; then
  own_pending=$(cat "${own_sources[@]}" 2>/dev/null | grep -cvE '^[[:space:]]*$' || true)
fi
if [ "$own_pending" -eq 0 ] && [ "${#session_sources[@]}" -gt 0 ]; then
  # This session's own hunt, armed from another tree: its stacks ARE the
  # caller's to destroy, from the owner that armed them.
  {
    echo "Blocked by bughunt-clean-gate: a /hunt-bugs run this session armed"
    echo "(bughunt-track.sh add) still has un-destroyed stack(s), from another tree:"
    for f in "${session_sources[@]}"; do
      ob="$(basename "$f")"
      grep -vE '^[[:space:]]*$' "$f" 2>/dev/null | sed "s|^|  - |;s|\$| (owner file: ${ob})|"
    done
    echo
    echo "Confirm each is yours by the run id in its stack name (a shared owner key"
    echo "can hold a peer's too), then destroy yours, verify zero orphans, and run"
    echo "bughunt-track.sh clear from the tree that armed them (or with"
    echo "CDKD_BUGHUNT_OWNER set to that owner)."
    if [ "${#held_sources[@]}" -gt 0 ]; then
      echo
      echo "The merge also waits on other owners' stacks with no session record or"
      echo "unchanged for ${stale_min} minutes (NOT yours to destroy):"
      for f in "${held_sources[@]}"; do
        ob="$(basename "$f")"
        grep -vE '^[[:space:]]*$' "$f" 2>/dev/null | sed "s|^|  - |;s|\$| (owner file: ${ob})|"
      done
    fi
  } >&2
  exit 2
fi
if [ "$own_pending" -eq 0 ] && [ "$unreadable" -eq 1 ]; then
  {
    echo "Blocked by bughunt-clean-gate: this session ran a bughunt-track.sh add"
    echo "whose owner this gate could not read, so every other owner's stacks hold"
    echo "its merges (${pending} stack(s)):"
    for f in "${held_sources[@]}"; do
      ob="$(basename "$f")"
      grep -vE '^[[:space:]]*$' "$f" 2>/dev/null | sed "s|^|  - |;s|\$| (owner file: ${ob})|"
    done
    echo
    echo "Check each stack's run id: destroy, verify and clear YOUR run's stacks;"
    echo "leave the rest to their owners and wait for them."
  } >&2
  exit 2
fi
if [ "$own_pending" -eq 0 ]; then
  {
    echo "Blocked by bughunt-clean-gate: gh pr merge waits on another owner's"
    echo "bug-hunt stacks that carry no session record or have not changed for"
    echo "${stale_min} minutes (${pending} stack(s)):"
    for f in "${held_sources[@]}"; do
      ob="$(basename "$f")"
      grep -vE '^[[:space:]]*$' "$f" 2>/dev/null | sed "s|^|  - |;s|\$| (owner file: ${ob})|"
    done
    echo
    echo "These are NOT yours to act on: do not destroy them or run"
    echo "bughunt-track.sh clear. A fresh one is a hunt still running: wait for"
    echo "it (poll ${pending_dir}/). A stale one may be forgotten: ask the"
    echo "maintainer before anyone destroys it."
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
