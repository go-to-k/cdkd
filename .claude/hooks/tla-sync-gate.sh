#!/usr/bin/env bash
# tla-sync-gate.sh
#
# PreToolUse hook. Blocks `gh pr merge` (including --auto) when this branch
# changes a file the TLA+ models in specs/tla/ cite -- or a model itself --
# and the `tla-sync` markgate marker is stale for that delta.
#
# The marker is set only by the `tla-sync` skill
# (.claude/skills/tla-sync/SKILL.md) after an LLM review finds the models
# still match the changed code. Trace validation in CI checks the lock model
# against the code paths its harness drives; this gate covers what it cannot:
# paths the harness never runs, S3 calls or protocol steps outside the
# recorded vocabulary, and a model's abstraction or invariants going stale.
#
# A MAINTAINER-APPROVED EXCEPTION to .claude/rules/hooks.md's block criterion
# (the harm of a stale model is neither irreversible nor a third party's);
# recorded in that file's roster.
#
# Scope comes from markgate itself: `.markgate.yml`'s `tla-sync.include` is the
# one list (tests/unit/scripts/tla-sync-scope.test.ts keeps it covering every
# cited file), and `markgate status tla-sync --explain` prints the files of
# this branch's delta it digests. An empty scope passes; output this hook
# cannot read refuses.
#
# The gate is cdkd's own: a FOREIGN target (a sibling repo) that declares no
# `tla-sync` gate passes, as integ-schema-migration-gate does.

# shellcheck source=lib/command-match.sh
__hook_dir="${BASH_SOURCE[0]%/*}"
[ "$__hook_dir" = "${BASH_SOURCE[0]}" ] && __hook_dir="."
if ! . "$__hook_dir/lib/command-match.sh" 2>/dev/null \
  || ! declare -F cmd_matches_verb >/dev/null \
  || ! declare -F gate_matches >/dev/null \
  || ! declare -F gate_target_dir_strict >/dev/null \
  || ! declare -F gate_refuse_unresolved_target >/dev/null \
  || ! declare -F gate_resolve_marker_gate >/dev/null \
  || ! declare -F gate_refuse_no_equivalent_marker >/dev/null \
  || ! declare -F gate_refuse_stale_alias_marker >/dev/null \
  || ! declare -F gate_refuse_unevaluable_marker >/dev/null \
  || ! declare -F gate_target_is_foreign >/dev/null \
  || ! declare -F strip_noncommand_spans >/dev/null; then
  echo "Blocked: .claude/hooks/lib/command-match.sh is missing or unloadable," >&2
  echo "so this gate cannot evaluate the command. Restore the file; do not" >&2
  echo "work around the gate." >&2
  exit 2
fi

if ! declare -F gate_require_const >/dev/null 2>&1; then
  echo "Blocked: .claude/hooks/lib/command-match.sh loaded but does not define" >&2
  echo "gate_require_const, so this gate cannot verify the constants it reads." >&2
  exit 2
fi
gate_require_const GATE_RE_GH_PR_MERGE

set -u

input=$(cat 2>/dev/null || true)
cmd=$(printf '%s' "$input" | jq -r '.tool_input.command // ""' 2>/dev/null || echo "")
hook_cwd=$(printf '%s' "$input" | jq -r '.cwd // ""' 2>/dev/null || echo "")

if ! gate_matches "$cmd" "$GATE_RE_GH_PR_MERGE"; then
  exit 0
fi

__verb_ere="$GATE_RE_GH_PR_MERGE"
if ! target_dir=$(gate_target_dir_strict "$cmd" "${hook_cwd:-$PWD}" "$__verb_ere"); then
  gate_refuse_unresolved_target "tla-sync-gate" "${hook_cwd:-$PWD}"
fi

if ! git -C "$target_dir" rev-parse --git-dir >/dev/null 2>&1; then
  exit 0
fi

# Before the `cd`: the foreign test resolves this hook's own repo from a
# relative hook path (see gate_target_is_foreign).
__target_is_foreign=0
if gate_target_is_foreign "$__hook_dir" "$target_dir" "$cmd" "$__verb_ere"; then
  __target_is_foreign=1
fi

cd "$target_dir" 2>/dev/null || exit 0

if command -v mise >/dev/null 2>&1; then
  markgate=(mise exec -- markgate)
elif command -v markgate >/dev/null 2>&1; then
  markgate=(markgate)
else
  echo "Blocked by tla-sync-gate: markgate is not installed. Run 'mise install' at the repo root (see CONTRIBUTING.md)." >&2
  exit 2
fi

__plan=$(gate_resolve_marker_gate "$target_dir" tla-sync)
__mode=$(printf '%s' "$__plan" | cut -f1)
__gate=$(printf '%s' "$__plan" | cut -f2)
__gate_fix=$(printf '%s' "$__plan" | cut -f3)

if [ "$__mode" = "none" ]; then
  if [ "$__target_is_foreign" -eq 1 ]; then
    exit 0
  fi
  if [ -n "${GATE_FOREIGN_RETRACT:-}" ]; then
    printf 'tla-sync-gate: this target was NOT treated as a separate repository, because %s.\n' \
      "$GATE_FOREIGN_RETRACT" >&2
  fi
  gate_refuse_no_equivalent_marker "tla-sync-gate" "tla-sync" "$target_dir" \
    "the TLA+ models (specs/tla/) and the code they cite"
fi

"${markgate[@]}" verify "$__gate" >/dev/null 2>&1
status=$?

if [ "$status" -eq 0 ]; then
  exit 0
fi

if [ "$status" -eq 2 ]; then
  gate_refuse_unevaluable_marker "tla-sync-gate" "$__gate" "$target_dir"
fi

if [ "$__mode" = "alias" ]; then
  gate_refuse_stale_alias_marker "tla-sync-gate" "tla-sync" "$target_dir" \
    "$__gate" "$__gate_fix" \
    "the TLA+ models (specs/tla/) and the code they cite"
fi

# Stale. Does this branch's delta touch the scope at all? `--explain` writes
# the digested file list under `scope:` (stderr) and `state:` after it.
explain=$("${markgate[@]}" status "$__gate" --explain 2>&1)
scope_files=$(printf '%s\n' "$explain" | awk '
  /^scope:/ { seen = 1; in_scope = 1; next }
  in_scope && /^[ \t]+[^ \t]/ { n++; next }
  in_scope { in_scope = 0 }
  END { if (!seen) print "unreadable"; else print n + 0 }')

if [ "$scope_files" = "0" ]; then
  exit 0
fi

reason=$(printf '%s\n' "$explain" \
  | awk '/^state:/ { if (match($0, /\([^)]+\)/)) print substr($0, RSTART, RLENGTH); exit }')

if [ "$scope_files" = "unreadable" ]; then
  printf 'Blocked by tla-sync-gate: the `tla-sync` marker is stale %s, and `markgate status --explain` printed no `scope:` block, so this gate cannot tell whether the branch touches the models'"'"' scope.\n\n' "$reason" >&2
else
  printf 'Blocked by tla-sync-gate: this branch changes %s file(s) the TLA+ models cite (or a model), and the `tla-sync` marker is stale %s.\n\n' "$scope_files" "$reason" >&2
fi

cat >&2 <<'EOF'
Required action:
  /tla-sync      # .claude/skills/tla-sync/SKILL.md

The skill reviews each changed in-scope file against specs/tla/ (is the change
reflected in the model? does it add a path the trace harness never runs? an S3
key or protocol step outside the model's vocabulary? are the invariants still
the intended ones?), updates the models when they are behind, and runs
`markgate set tla-sync` ONLY on a PASS verdict.

Do NOT call `markgate set tla-sync` by hand to get past this hook. If a file in
scope is genuinely unrelated to every model, remove its citation from the model
and its line from `.markgate.yml`'s `tla-sync.include` in a reviewed change.

The files in scope:
EOF
printf '  cd %q && %s status tla-sync --explain\n' "$target_dir" "${markgate[*]}" >&2
exit 2
