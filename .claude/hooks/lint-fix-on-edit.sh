#!/usr/bin/env bash
# lint-fix-on-edit.sh
#
# PostToolUse, NON-BLOCKING: after an edit that touched a `.ts` / `.tsx` file,
# run `vp run lint:fix` from the repo root. Registered for Claude Code's
# `Write|Edit` in .claude/settings.json and for Codex's `apply_patch` in
# .codex/hooks.json; lib/edit-paths.sh reads both payload shapes.
#
# Always exits 0 and prints nothing: a formatter failing must never fail the
# edit, and Codex parses a hook's stdout as its JSON verdict.

set -u

input=$(cat 2>/dev/null || true)
. "$(dirname "${BASH_SOURCE[0]}")/lib/edit-paths.sh" 2>/dev/null || exit 0
# Lint every tree an edited .ts / .tsx file lives in (one patch may span
# several), each once -- but only trees of the SESSION's repository (same git
# common dir as the hook's cwd: its checkout or a worktree of it). `vp run`
# executes the target's own task definition, so editing a file in some other
# repository must not run that repository's code.
common_of() { (cd "$1" 2>/dev/null && cd "$(git rev-parse --git-common-dir 2>/dev/null)" 2>/dev/null && pwd -P); }
cwd=$(printf '%s' "$input" | jq -r '.cwd // ""' 2>/dev/null || echo "")
[ -n "$cwd" ] && [ -d "$cwd" ] || cwd=$PWD
mine=$(common_of "$cwd")
[ -n "$mine" ] || exit 0
hook_edit_paths "$input" | grep -E '\.(ts|tsx)$' | while IFS= read -r ts; do
  hook_tree_of "$ts"
done | sort -u | while IFS= read -r root; do
  [ -n "$root" ] && [ "$(common_of "$root")" = "$mine" ] || continue
  (cd "$root" 2>/dev/null && vp run lint:fix >/dev/null 2>&1) || true
done
exit 0
