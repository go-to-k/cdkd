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
# several), each once, not the hook's cwd.
hook_edit_paths "$input" | grep -E '\.(ts|tsx)$' | while IFS= read -r ts; do
  hook_tree_of "$ts"
done | sort -u | while IFS= read -r root; do
  [ -n "$root" ] || continue
  (cd "$root" 2>/dev/null && vp run lint:fix >/dev/null 2>&1) || true
done
exit 0
