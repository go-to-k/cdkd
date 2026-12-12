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
# Lint ONLY the session's own tree (the hook cwd's toplevel), and only when an
# edited .ts / .tsx file lives in it. `vp run` executes the target tree's own
# task definition, so another tree -- even a worktree of this repo holding an
# external PR -- never runs.
cwd=$(printf '%s' "$input" | jq -r '.cwd // ""' 2>/dev/null || echo "")
[ -n "$cwd" ] && [ -d "$cwd" ] || cwd=$PWD
root=$(hook_tree_of "$(cd "$cwd" 2>/dev/null && pwd -P)")
[ -n "$root" ] || exit 0
hook_edit_paths "$input" | grep -E '\.(ts|tsx)$' | while IFS= read -r ts; do
  hook_tree_of "$ts"
done | grep -qxF -- "$root" || exit 0
(cd "$root" 2>/dev/null && vp run lint:fix >/dev/null 2>&1) || true
exit 0
