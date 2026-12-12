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
# `<<'EOF' ... EOF` heredoc, so an indented or wrapped header still edits that
# file. So the patch is recognised by a `*** Begin Patch` line anywhere, CRs are
# dropped, and a header may be indented -- EXCEPT inside an `*** Update File:`
# section, where a line opening with a space is hunk CONTEXT: a Markdown file
# quoting a patch must not name the paths it quotes (a false path would claim
# another worktree, or lint a tree nobody edited). Add File content lines open
# with `+`, so they never read as headers.
#
# Paths are normalised as the kernel would resolve them: `.`/`..` folded, and
# an existing symlink (directory or file) followed, so `link/../f` is judged
# where the write lands. A not-yet-existing tail is folded lexically.

# hook_norm_path <absolute path> -> physical path; see above.
hook_norm_path() {
  local rest="${1#/}" out="" seg t hops=0
  while [ -n "$rest" ]; do
    case "$rest" in
      */*) seg="${rest%%/*}"; rest="${rest#*/}" ;;
      *) seg="$rest"; rest="" ;;
    esac
    case "$seg" in
      ''|.) continue ;;
      ..) out="${out%/*}"; continue ;;
    esac
    out="$out/$seg"
    # `out` was physical before this segment, so only the new one can be a
    # link; its target restarts the walk with the remaining segments.
    if [ -L "$out" ] && [ "$hops" -lt 40 ]; then
      hops=$((hops + 1))
      t=$(readlink "$out" 2>/dev/null) || break
      case "$t" in
        /*) ;;
        *) t="${out%/*}/$t" ;;
      esac
      rest="${t#/}${rest:+/$rest}"
      out=""
    fi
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
      awk '
        {
          line = $0; t = line
          sub(/^[[:space:]]+/, "", t); sub(/[[:space:]]+$/, "", t)
          if (in_update && line ~ /^[ \t]/) next
          if (t ~ /^\*\*\* (Add File|Update File|Delete File|Move to):/) {
            p = t; sub(/^\*\*\* [A-Za-z ]+:[[:space:]]*/, "", p)
            if (p != "") print p
            if (t ~ /^\*\*\* Update File:/) in_update = 1
            else if (t !~ /^\*\*\* Move to:/) in_update = 0
          } else if (t ~ /^\*\*\* (Begin|End) Patch$/) in_update = 0
        }'
  } | while IFS= read -r p; do
    [ -n "$p" ] || continue
    case "$p" in /*) ;; *) p="${cwd%/}/$p" ;; esac
    hook_norm_path "$p"
    # A final-component symlink: a write lands at its target (above), but a
    # Delete or a Move removes the LINK itself, in its own tree -- judge both.
    if [ -L "$(hook_norm_path "${p%/*}")/${p##*/}" ]; then
      printf '%s/%s\n' "$(hook_norm_path "${p%/*}")" "${p##*/}"
    fi
  done
}

# hook_tree_of <absolute path> -> the git toplevel the path's nearest EXISTING
# ancestor directory belongs to (a write may create directories), or nothing.
hook_tree_of() {
  local d="$1"
  while [ ! -d "$d" ] && [ "$d" != / ] && [ -n "$d" ]; do d="${d%/*}"; [ -n "$d" ] || d=/; done
  git -C "$d" rev-parse --show-toplevel 2>/dev/null || true
}
