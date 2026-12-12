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

# Codex's patch parser is LENIENT: it trims marker lines and unwraps a
# `<<'EOF' ... EOF` heredoc, so a header indented or wrapped still edits that
# file. Reading only column-0 headers let such a patch name no path and pass the
# gates, so every line is trimmed (CR included) before matching, and the patch
# is recognised by a `*** Begin Patch` line ANYWHERE, not only first. Trimming
# can also lift a hunk's context line into a header: that only ADDS a path to
# judge, the safe direction.
#
# `.` and `..` segments are folded lexically, so `src/../.claude/x` is judged as
# `.claude/x` by a glob as well as by git.

# hook_norm_path <absolute path> -> the same path with `.`, `..`, `//` folded.
hook_norm_path() {
  local in="$1" out="" seg rest
  rest="${in#/}"
  while [ -n "$rest" ]; do
    case "$rest" in
      */*) seg="${rest%%/*}"; rest="${rest#*/}" ;;
      *) seg="$rest"; rest="" ;;
    esac
    case "$seg" in
      ''|.) ;;
      ..) out="${out%/*}" ;;
      *) out="$out/$seg" ;;
    esac
  done
  printf '%s\n' "${out:-/}"
}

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
        and ((.tool_input.command // "") | test("(^|\\n)[ \\t]*\\*\\*\\* Begin Patch[ \\t\\r]*(\\n|$)"))
      then .tool_input.command else empty end
    ' 2>/dev/null |
      tr -d '\r' |
      sed -n -E 's/^[[:space:]]*\*\*\* (Add File|Update File|Delete File|Move to):[[:space:]]*(.*[^[:space:]])[[:space:]]*$/\2/p'
  } | while IFS= read -r p; do
    [ -n "$p" ] || continue
    case "$p" in
      /*) hook_norm_path "$p" ;;
      *) hook_norm_path "${cwd%/}/$p" ;;
    esac
  done
}
