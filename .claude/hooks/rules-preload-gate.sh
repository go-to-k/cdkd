#!/usr/bin/env bash
# rules-preload-gate.sh
#
# Codex-only PreToolUse (`apply_patch`), registered in .codex/hooks.json.
#
# Claude Code loads a `.claude/rules/*.md` file on its own when a file matching
# the rule's `paths:` frontmatter is touched; Codex has no path-scoped loading.
# This gate reproduces it deterministically: the FIRST patch in a session that
# touches a file a rule's `paths:` glob matches is refused ONCE, naming the rule
# files to read; the retry passes, because those rules are recorded as surfaced
# for that session under $TMPDIR. A later patch is refused again only for a rule
# not surfaced yet.
#
# Glob semantics follow the rules corpus: `**` spans directories (`a/**/b`
# includes `a/b`), `*` and `?` stay within one segment.
#
# Fails OPEN on anything unresolvable (no session id, no patch paths, outside a
# git tree, no rules directory, unwritable state): the harm it prevents is an
# uninformed edit, not an irreversible one, so it never blocks without being
# able to record that it did -- a refusal it cannot remember would repeat
# forever. The rules are recorded BEFORE the refusal prints, so a refusal
# another gate in the same PreToolUse group pre-empts still counts as surfaced.

set -u

input=$(cat 2>/dev/null || true)
session=$(printf '%s' "$input" | jq -r '.session_id // ""' 2>/dev/null || echo "")
[ -n "$session" ] || exit 0

. "$(dirname "${BASH_SOURCE[0]}")/lib/edit-paths.sh" 2>/dev/null || exit 0
paths=$(hook_edit_paths "$input")
[ -n "$paths" ] || exit 0

cwd=$(printf '%s' "$input" | jq -r '.cwd // ""' 2>/dev/null || echo "")
[ -n "$cwd" ] && [ -d "$cwd" ] || cwd=$PWD
here=$(hook_tree_of "$(cd "$cwd" 2>/dev/null && pwd -P)")

# Each path is matched against the rules of the tree it LIVES in (a patch from
# the main checkout may edit a worktree under it, or a sibling one), relative
# to that tree's root. Paths are physical, and so is git's toplevel.
# Fields are joined with US (0x1f), which no real path carries; a TAB can.
US=$(printf '\037')
pairs=""
while IFS= read -r p; do
  tree=$(hook_tree_of "$p")
  [ -n "$tree" ] && [ -d "$tree/.claude/rules" ] || continue
  case "$p" in "$tree"/*) ;; *) continue ;; esac
  pairs="$pairs$tree$US${p#"$tree"/}
"
done <<EOF
$paths
EOF
[ -n "$pairs" ] || exit 0

# `<rule file>\t<first matching path>` for every rule some path matches.
match_tree() { # <tree> <newline-separated rels> -> `<rule file>$US<path>` lines
RELS="$2" awk '
  function glob2re(g,   r, i, c, n) {
    r = "^"; n = length(g)
    for (i = 1; i <= n; i++) {
      c = substr(g, i, 1)
      if (c == "*") {
        if (substr(g, i + 1, 1) == "*") {
          if (substr(g, i + 2, 1) == "/") { r = r "(.*/)?"; i += 2 } else { r = r ".*"; i++ }
        } else r = r "[^/]*"
      } else if (c == "?") r = r "[^/]"
      else if (index(".+()|^$[]{}\\", c)) r = r "\\" c
      else r = r c
    }
    return r "$"
  }
  BEGIN { nrel = split(ENVIRON["RELS"], rel, "\n"); q = sprintf("%c", 39) }
  FNR == 1 { infront = ($0 == "---"); inpaths = 0; next }
  !infront { next }
  $0 == "---" { infront = 0; next }
  /^paths:[[:space:]]*$/ { inpaths = 1; next }
  inpaths && /^[[:space:]]+-[[:space:]]/ {
    g = $0
    sub(/^[[:space:]]+-[[:space:]]+/, "", g); sub(/[[:space:]]+$/, "", g)
    f = substr(g, 1, 1)
    if ((f == q || f == "\"") && substr(g, length(g), 1) == f) g = substr(g, 2, length(g) - 2)
    re = glob2re(g)
    if (!(FILENAME in hit))
      for (k = 1; k <= nrel; k++) if (rel[k] != "" && rel[k] ~ re) { hit[FILENAME] = rel[k]; break }
    next
  }
  /^[^[:space:]]/ { inpaths = 0 }
  END { for (f in hit) print f "\037" hit[f] }
' "$1"/.claude/rules/*.md 2>/dev/null
}
matches=$(printf '%s' "$pairs" | awk -F "$US" '{ print $1 }' | sort -u | while IFS= read -r tree; do
  match_tree "$tree" "$(printf '%s' "$pairs" | awk -F "$US" -v t="$tree" '$1 == t { print $2 }')"
done | sort)
[ -n "$matches" ] || exit 0

state_dir="${TMPDIR:-/tmp}"
state_dir="${state_dir%/}/cdkd-codex-rules"
state="$state_dir/$(printf '%s' "$session" | sed 's#[^A-Za-z0-9._-]#_#g')"
mkdir -p "$state_dir" 2>/dev/null || exit 0
touch "$state" 2>/dev/null || exit 0

new=$(printf '%s\n' "$matches" | while IFS="$US" read -r rule hitpath; do
  grep -qxF -- "$rule" "$state" 2>/dev/null || printf '%s%s%s\n' "$rule" "$US" "$hitpath"
done)
[ -n "$new" ] || exit 0

printf '%s\n' "$new" | awk -F "$US" '{ print $1 }' >> "$state" 2>/dev/null || exit 0

echo "Blocked ONCE by rules-preload-gate: this patch touches files that cdkd rule files govern." >&2
echo "Claude Code loads these automatically; Codex does not. Read each one now, then re-apply" >&2
echo "the same patch -- it will pass (they are recorded as read for this session)." >&2
echo "" >&2
printf '%s\n' "$new" | while IFS="$US" read -r rule hitpath; do
  [ -n "$here" ] && case "$rule" in "$here"/*) rule="${rule#"$here"/}" ;; esac
  printf '  %s   (matches %s)\n' "$rule" "$hitpath" >&2
done
exit 2
