<!-- /work-issues stage file; stage map in ../SKILL.md. A bare §N points into the file holding that section. READ IN FULL at stage entry. -->

## 4. CLAIM the chosen issues BEFORE editing

With SUBAGENT lanes (stages 5-8's default) the PARENT posts every claim;
its `<ref>` names the branch or worktree the lane agent will create.

**IN-PLACE runs name the tree they are STANDING IN**: the `<ref>` is the branch
§5 will create plus the BASENAME of the opening report's `LANE_TREE`, never
`git rev-parse --show-toplevel` (its cwd may have reset to the main checkout);
a concurrent lane's claim names its sibling tree instead (launch-mode.md row 1).

**Nothing posted to GitHub carries a local ABSOLUTE path** — not a claim, a
comment, a PR body or a commit message: `/Users/<name>/...` or
`/private/tmp/...` discloses the maintainer's username and machine layout.
Name a sibling worktree `.claude/worktrees/<branch>` and the launch tree by its
basename; a lane brief that hands over absolute paths says so too.

**Do NOT claim `LAUNCH_BRANCH` — it is the OUTER TOOL's branch**, to PUT BACK.
Post now: a claim that waits for the branch lands after the first edit. Queue
all but the first (§3):

```bash
gh issue comment <n> --body "QUEUED behind #<the lane running first> in \
<LANE_TREE's basename> — this session starts it only after that lane merges. Not \
started: no branch exists yet and no file is held. If you want this issue, take \
it and say so here; I will stand down."
```

When the run ends before reaching one — or a lane never becomes RUNNABLE because
an open PR holds the lines its fix needs (triage.md §2: its hunks and what
they couple to) — **stand it down**: say it is
unclaimed, carry the four classification fields, and **when the blocker is
EXTERNAL name the query that clears it** via `--body-file` (a backticked query
in `--body` executes). **While the run lives, ARM that query** (a Monitor on
`gh pr view <N> --json state` until not `OPEN`) and resume the issue unasked
when it fires: unarmed, only the maintainer noticed the merge (#7491).

```bash
cat > "$SCRATCH/standdown-<n>.md" <<'EOF'
Standing this down UNCLAIMED — <the session that queued it ended first | open
PR #N holds <file, or the lines of it the fix needs>>. <Resume query, when the
blocker is external.>
Session-fit: next (not this session) — <reason>.
Severity: <v> — <what stays broken>.
Effort: <v> — <cycle>.
Estimate: <t> — <what eats it>.
EOF
gh issue comment <n> --body-file "$SCRATCH/standdown-<n>.md"
```

For EACH issue you start — PROMOTING a QUEUED one included — first re-check
`gh issue view <n> --json state`, §2's open-PR `files` query and "working on
this" claims on OTHER issues (extensions and this run's own too, #4857), and
§3's premise check on CURRENT `origin/main` — in a call BEFORE the claim, never
chained with it: after TRIAGE a peer can close a queued issue, or open a PR or
claim holding its lines, before its turn (#3979). Then:

```bash
gh issue comment <n> --body "Working on this in PR/branch <ref> — touching <files>. \
Claiming to avoid collision with parallel agents."
```

A lane's `Agent` call goes in
a LATER message, after the read-back below: sent beside a refused post, two
lanes launched briefed "claim posted" (#5637). Before it, `git worktree list`
and this run's claims show no live tree or branch on that slice already.
A tests- or scripts-only fix runs every grep below too: #5889 and #5890 missed
a suite and two `.claude/rules` files their fixes made false.
**`<files>` is every file the lane will EDIT, and the lane is dispatched with
that list**: beside the fix, its unit test and (user-visible) its
`changelog.d/entries/` file, each EXISTING suite whose
assertions the fix changes (`grep -rl '<[dir/]basename, no
extension>' tests/unit` hits; suites need not mirror `src/`; a new drift-unknown
path changes the type's `getDriftUnknownPaths` pin, `grep -rl
getDriftUnknownPaths tests/unit | grep '<provider basename>'`), the fixture §8-c
will extend (`grep -rl '<type's last segment>' tests/integration/*/lib`; a NEW
one, a `--<flag>` token no `verify.sh` used before, or a provider wiring a
member, adds `gen:all-matrices`' outputs in `docs/` — a backfill rewrites
`_generated/{drift-readback-coverage,provider-replace-branches,update-path-coverage}.*`,
#6942; a NEW one seeding a secret, e.g. `unsafePlainText`, adds its
name to `integ-secret-fixture-sweep.test.ts`'s audited set, #6505) and, when a
provider gains `context?: UpdateContext`, triage.md §2's checker/test pair, and
every file the fix makes FALSE — a comment, doc or rule stating the old invariant
or calling the issue open, or a `verify.sh` / workflow reading a renamed key
(`grep -rnw '<issue digits>\|<key symbol>\|<each changed flag or cdkd
subcommand>\|<most specific token of a special case the fix widens>'
--exclude-dir={node_modules,cdk.out,_generated} src docs
.claude/rules plugins tests/integration .github`, each hit through §2's
open-PR `files` query; READ each hit's
prose, as a stale sentence may name no symbol (#5944); a `plugins/**` edit adds
check-docs' two `version` files); a NEW `audit:*:check` task adds its `ci.yml`
step or a `NOT_IN_CI` entry in `provider-secret-mask.test.ts`, whose CI-wiring
fence only the full suite runs (#6929); a NEW SDK provider adds
`.claude/rules/providers.md`'s "Adding a New SDK Provider" files, the fenced
tables (`name-keys.ts`,
`reverse-replacement-name-holder.test.ts`, `docs/cli-drift.md`) and, for a new
SDK client, `package.json` + `pnpm-lock.yaml`; a backfill (`_todo-backfill.json`
rows) adds `sdk-unwired-guard-key-disjointness.test.ts`, whose literal floors
fall as keys get wired — to just under the NEW measured count, never a round
number below it — and which no basename grep finds
(#5611), the
type's `sdk-wire-cases-<N>.ts` bag — a basename-grep hit to TAKE, not filter:
the harness fails until it carries or exempts each newly handled key (#6087) —
plus
the file that DECLARES the type's `handledProperties` (`grep -rn "'<Type>'"
src/provisioning/providers/*-provider.ts`: the facade, never the split
module), plus every file of its delegate directory the wiring edits (`ls
src/provisioning/providers/<facade basename minus -provider>/`: ACM's
create/read/update live there, #6942) and, for a `writeOnlyProperties` key,
the drift `neverRead` list; a backfill wiring the LAST open rows adds
`tests/unit/scripts/{diagnose-schema-refresh,umbrella-checklist-no-deps}.test.ts`,
whose cases read the LIVE map's pending rows — re-anchor them on synthetic
maps (#6942); a member
sent off its CFn path (its own command, a renamed field) adds its
`sdk-wire-member-renames.ts` entry, plus `sdk-wire-call-roots.ts` when that
command is sent more than once per resource (#5630); and the
type's `docs/cli-deploy.md` wait-table row plus any `docs/cli-deploy-waits.md`
section or destroy row and `docs/wait-modes.md` `--no-wait` bullet for it, as a
newly sent member may need a wait (providers.md rule 5; #5719, #5780); a
`StateSchemaVersion` bump adds its `schema-v<N>-to-v<N+1>-migration` fixture, a
merge gate (#6198); a file
MOVE or split adds EVERY hit of `grep -rln
--exclude-dir={node_modules,cdk.out,_generated} '<old path>\|<old basename WITH
extension>' src tests scripts .claude docs .github` (a comment naming
the old file is stale; #5947), plus
every importer when no re-export stays behind — a
narrower list stops the lane mid-run to ask (#1160).

**Editing a file another contributor's CLAIM holds** (only on the maintainer's
yes, outside the lines they hold — triage.md §2) owes THEM a comment on their
issue, now and again when the lane merges: what they must do — nothing, rebase,
regenerate generated files rather than hand-merge them, and who resolves a
conflict in their logic (#5632).

**Fix the classification lines in the claim's turn**: rewrite a
legacy packed body to the four-line shape (§3), fill a missing `Severity`, fix
what the evidence contradicts (`Notes` never enters a body).

**Carry `--add-label` on that same `gh issue edit`** (`severity:<v>`,
`effort:<v>`, plus `--remove-label` for the one superseded — else §3's query
picks between TWO), BEFORE the lane's PR exists, so the PR inherits them.

**Then VERIFY the claim stuck** — posting is not winning:

```bash
gh issue view <n> --json comments \
  --jq '.comments[] | select(.body | test("Working on this")) | "\(.createdAt)\t\(.body[0:80])"'
```

**Tie-break: the EARLIEST `createdAt` wins.** If a rival's claim predates yours,
stand down naming the winning branch and pick another issue, unasked. Escalate
when timestamps cannot settle it (#1446).

**A QUEUED comment IS a claim, and its `createdAt` is what the tie-break reads.**
Read the thread to the END first. A missing branch is not
absence (signals show LIFE only, §9); no claim has a TTL: escalate a dead-looking one.

**Nothing makes a tie-break's LOSER re-read**: re-read before you PUSH;
if yours is later, stand down even with code written.

**Claim what you FILE**: a self-filed deferral is invisible to ownership probes. For one THIS run means to pick up
(`Session-fit: now`), claim it in the turn you file it, naming the LANE, not your
current branch, which §9 deletes. One handed off (`next`) gets NO claim until a
later run takes it.

**Verify occupancy live, never from a handoff table** (`gh pr list`, `git
worktree list`, the comments); a stand-down or a close RELEASES (§9).
