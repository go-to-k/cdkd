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
root=$(git -C "$cwd" rev-parse --show-toplevel 2>/dev/null || echo "")
[ -n "$root" ] && [ -d "$root/.claude/rules" ] || exit 0

# The payload cwd may be a LOGICAL spelling (`/tmp/...`) of the physical root
# git prints (`/private/tmp/...`); strip whichever prefix a path carries.
prefix=$(git -C "$cwd" rev-parse --show-prefix 2>/dev/null || echo "")
lroot="${cwd%/}"
pfx="${prefix%/}"
[ -n "$pfx" ] && lroot="${lroot%/$pfx}"

rels=""
while IFS= read -r p; do
  case "$p" in
    "$root"/*) rel="${p#"$root"/}" ;;
    "$lroot"/*) rel="${p#"$lroot"/}" ;;
    *) continue ;;
  esac
  rels="$rels$rel
"
done <<EOF
$paths
EOF
[ -n "$rels" ] || exit 0

# `<rule file>\t<first matching path>` for every rule some path matches.
matches=$(RELS="$rels" ROOT="$root" awk '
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
  END {
    for (f in hit) {
      name = f
      if (index(name, ENVIRON["ROOT"] "/") == 1) name = substr(name, length(ENVIRON["ROOT"]) + 2)
      print name "\t" hit[f]
    }
  }
' "$root"/.claude/rules/*.md 2>/dev/null | sort)
[ -n "$matches" ] || exit 0

state_dir="${TMPDIR:-/tmp}"
state_dir="${state_dir%/}/cdkd-codex-rules"
state="$state_dir/$(printf '%s' "$session" | sed 's#[^A-Za-z0-9._-]#_#g')"
mkdir -p "$state_dir" 2>/dev/null || exit 0
touch "$state" 2>/dev/null || exit 0

new=$(printf '%s\n' "$matches" | while IFS="$(printf '\t')" read -r rule hitpath; do
  grep -qxF -- "$rule" "$state" 2>/dev/null || printf '%s\t%s\n' "$rule" "$hitpath"
done)
[ -n "$new" ] || exit 0

printf '%s\n' "$new" | cut -f1 >> "$state" 2>/dev/null || exit 0

echo "Blocked ONCE by rules-preload-gate: this patch touches files that cdkd rule files govern." >&2
echo "Claude Code loads these automatically; Codex does not. Read each one now, then re-apply" >&2
echo "the same patch -- it will pass (they are recorded as read for this session)." >&2
echo "" >&2
printf '%s\n' "$new" | while IFS="$(printf '\t')" read -r rule hitpath; do
  printf '  %s   (matches %s)\n' "$rule" "$hitpath" >&2
done
exit 2
