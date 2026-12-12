#!/usr/bin/env bash
# edit-paths.sh -- sourced, not run. The file paths a file-edit hook payload
# targets, for both clients that run these hooks:
#
#   Claude Code  Edit / Write / NotebookEdit: `.tool_input.file_path` or
#                `.tool_input.notebook_path`; PostToolUse also carries
#                `.tool_response.filePath`.
#   Codex        ONE tool, `apply_patch`, whose patch text is
#                `.tool_input.command`; every `*** Add File:`, `*** Update File:`,
#                `*** Delete File:` and `*** Move to:` line names a path.
#
# hook_edit_paths <payload json> prints each path on its own line, absolute: a
# relative one resolves against the payload's `.cwd`, else $PWD. A Bash payload
# also carries `.tool_input.command`, so the patch branch reads only a non-Bash
# payload whose text opens with `*** Begin Patch` -- a shell command that merely
# prints a patch names no edit target.
#
# bash 3.2 compatible (see .claude/rules/hooks.md).

hook_edit_paths() {
  local json="$1" cwd p
  cwd=$(printf '%s' "$json" | jq -r '.cwd // ""' 2>/dev/null || echo "")
  [ -n "$cwd" ] || cwd=$PWD
  {
    printf '%s' "$json" | jq -r '
      .tool_input.file_path // .tool_input.notebook_path // .tool_response.filePath // empty
    ' 2>/dev/null
    printf '%s' "$json" | jq -r '
      if (.tool_name // "") != "Bash"
        and ((.tool_input.command // "") | type) == "string"
        and ((.tool_input.command // "") | test("^\\s*\\*\\*\\* Begin Patch"))
      then .tool_input.command else empty end
    ' 2>/dev/null |
      sed -n -E 's/^\*\*\* (Add File|Update File|Delete File|Move to): (.*[^[:space:]])[[:space:]]*$/\2/p'
  } | while IFS= read -r p; do
    [ -n "$p" ] || continue
    case "$p" in
      /*) printf '%s\n' "$p" ;;
      *) printf '%s/%s\n' "${cwd%/}" "$p" ;;
    esac
  done
}
