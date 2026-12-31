<!-- /work-issues stage file; stage map in ../SKILL.md. A bare §N points into the file holding that section. READ IN FULL at stage entry. -->

## 5. One tree per lane, then implement

Stages 5–8 run in a lane agent per issue; real-AWS integ and merge (§9)
stay with the parent, so a lane stops at its push.

### 5-a. The tree

Never edit in the main checkout. Per lane:

```bash
# MAIN-CHECKOUT only; an IN-PLACE lane in the launch tree skips these two lines,
# a CONCURRENT one runs launch-mode.md row 1's absolute-path form instead.
git worktree add .claude/worktrees/<branch> -b <branch> origin/main
cd .claude/worktrees/<branch>
mise trust && mise install   # untrusted .mise.toml: vp will not resolve
vp install
vp run build                 # ...and no dist/ for CLI-spawning tests
```

**IN-PLACE: confirm the tree is YOURS before adopting it** — a signal shows
LIFE, never absence: "someone is here" means STOP.

```bash
# FIRST line: a silently reset cwd (gotchas.md) shows here.
git rev-parse --show-toplevel   # STOP unless you meant to adopt this tree
git status --porcelain          # non-empty: someone's uncommitted work
git branch --show-current
git log --oneline -3
cat "$(git rev-parse --git-dir)/session-owner" 2>/dev/null   # owner sentinel
```

A claim naming this branch marks a live lane's tree: instruct, never edit.

**Take a fresh branch here — ALWAYS, and WITHOUT leaving the tree.** The branch
this tree arrived on is the OUTER TOOL's: committing onto it would DELETE that
branch, and §9 puts it back untouched (`references/launch-mode.md`).

```bash
git status --porcelain   # empty FIRST: `git switch` carries changes over
git fetch origin && git switch -c <branch> origin/main
```

**A STACKED lane** (on an unmerged lane's branch) branches off that branch;
its claim names the base branch and sha. No PR until the base merges, then
`git rebase --onto origin/main <recorded base sha>`: the squash-merge rewrote
the base, and a plain rebase replays it. Take that sha from the claim (`origin/<base>`
is auto-deleted) and assert it first: `[ -n "$OLD" ] && git merge-base --is-ancestor "$OLD" HEAD` — an empty
`$OLD` drops every commit of the branch.

### 5-b. Sweep the class, not the instance

**Ask whether the defect has SIBLING SITES; sweep them in THIS lane.** The
class ends where hunt-bugs §6's three questions fail, and issues with separate
causes get separate PRs.

```bash
# PRECONDITION minus REMEDY: grepping the remedy finds only fixed sites.
grep -rln "validateDesiredProperties" src/provisioning/providers/   # WRONG
for f in $(grep -rln "implements ResourceProvider" src/provisioning/providers/); do
  grep -q "validateDesiredProperties" "$f" || echo "NO VALIDATION: $f"
done                                                               # RIGHT
```

- A fix round owes the same sweep, over the CODE not the diff's files:
  `grep -rn "<field / helper / message changed>" src/ tests/integration/` —
  `verify.sh` pins wording no unit test sees. A change
  REFUSING what it accepted greps `tests/integration/*/{lib,verify.sh}` for the
  property: fixtures deploy malformed values ON PURPOSE.
- **Count the population BEFORE the fix, assert it afterwards** — a checker's
  UNGATED class (`unresolved`) included, asserted by the END STATE, not its
  verdict. A fix REMOVING
  a behaviour also counts the assertions that it happens (§8-d). A gate on a
  PLANNED change (plan-time refusal, ceiling) settles every `PropertyChange`
  flag as sent / maybe / not-sent before review 1.
  A fix to a state field with several writers (a drift baseline, its markers)
  tables, before review 1, writer × value shape (absent, partial,
  masked, unread, reset to `''` / `0` / `false` / `{}`) × reader with the
  expected result, driven by one table or generated test. A masked or unresolved
  value is not comparable: expect main's result, unless that is the bug. If
  review adds a row, redo it all.
  A masking fix's population is every SINK the value reaches, each `warn` that
  names the error CLASS included (a test puts the secret IN the class), and the
  lane prompt NAMES each one.
- **A recurrence or sibling found in a fix or review proves a class.**
  `gh issue list --state all --search '<cause>'`: check closing code and
  tests against all input sources and consumers. Lists based on names or
  wording must fail on new inputs until reviewed. For a missed input, derive
  the audit population independently of registered rows. Fail on missing rows.
  List unmeasured inputs. The PR owes three things, named in its body, item 3
  as its own `Class-closure-test: <path>` line, never inside a numbered
  item; only item 3 may move, to a same-run PR
  (`Class-closure-test: none — <that PR>`), never `next` reason (b) (#8215):
  1. **The mechanism changed**, so the class cannot occur: decide on the
     property that separates the cases (provenance, not value), not on a
     list of known bad inputs.
  2. **Both comparison sides normalized** wherever an artifact of the
     mechanism could still surface, through ONE shared helper.
  3. **A generated invariant test over the class's input space** (write
     sites: a fence over all), in its own file, never the known instances
     alone; a broken mechanism must fail cases neither instance covered. Several
     entry points: drive EACH one's input selection, not the core (#7339). A
     rollback case runs `replayRollback` (`replayFailedOperations` for the failed
     resource), as a guessed provider call can be the wrong one: a Route 53
     record rename is undone by a create, not an update (#9727).
- A defect this lane is NOT fixing gets FILED (§5-f).

### 5-c. The fix itself

Fix in the lane's tree, matching the existing pattern. Make the unit test **fail without the fix and pass with it**. An
upgrade test starts from a record main's code WROTE, never a hand-edited one,
and each deploy in it clears module-level registries, as a new process does. A
`cdkd diff` change is tested against what the next deploy SENDS, on an
unchanged app too (#9740). An
integ-found regression is bisected on that test (`git bisect run`), not on
AWS (#7230). A hook's harness is `.claude/hooks/<name>.test.sh`, run by
`run-tests.sh` from BESIDE its subject. A src file near `src-file-size-cap.test.ts`'s 1000
lines splits BEFORE it grows (#6255).

**Classify the bug before closing the design.** A value or shape mismatch
gets the unit test alone. A BEHAVIORAL one — ordering, timing, a crash or
interrupt window, concurrency, an AWS async trait (async delete, name hold,
pending-after-create, in-use, principal propagation) — also lands its
counterexample in the relevant `specs/tla/` model in the SAME PR (a new action,
trait flag or invariant): show the pre-fix config violates, the fixed config
holds, each by `specs/tla/run.sh one <model>/<config>` (never `ci` / `bugs`
here; CI runs `ci`), and add the fixed config to `run.sh`'s `CI_CONFIGS` (MOVE it there
when its issue already has a bug config in `BUG_CONFIGS`, leaving a `-prefix`
copy with the fix off as the witness)
([specs/tla/README.md](../../../../specs/tla/README.md)). Then follow
[VERIFICATION.md](../../../../specs/tla/VERIFICATION.md), "When a new bug is
found": a property twin for a new invariant, `run.sh mbt <model>` regenerated
when the model changed, and the fix's mutation failing both the property test
and MBT.

**A fix to a value cdkd CAPTURES into state** (a drift baseline, a recorded
attribute) also heals, or compares around, records written before it, in
the SAME issue: old state keeps the bad value, and a no-change deploy re-reads
nothing (#5749).

### 5-d. Measurement audits

**When the audit is a MEASUREMENT, the sample's shape is the finding** — run it
on a KNOWN-dirty case before trusting a zero; deploy each type CDK-DEFAULT, no
optional names (#6676). Watch for newest-N not the RANGE, one needle for
subjects spelling their own. A/Bs drop
ONE member per v2 step (CFn rolls back on one refusal, #7777); a struct whose
ONLY member is optional is v2 `{}` (#7770); one with NO optional member is
measured too, by dropping a REQUIRED one: CFn ignores nested `required` on most
types, and a refusal is verdict CFN-ENFORCES (`CFN_ENFORCED_PATHS`,
#7950). In a top-level removal batch (#8040, `CC_TOP_LEVEL_REMOVALS`), a
one-member refusal is a PER-PROPERTY verdict only when no sibling can lift
it: name the CFn message's sibling, re-measure the COMBINED removal, and
record it conditioned (`onlyWhileDeclared` / `onlyWhileUndeclared`) or, when
a sibling's VALUE decides, leave the row unrecorded — refusing per property
refuses what CFn accepts. A lifted
refusal gets an integ arm on the newly allowed shape (#8055).
Record a refusal only from a cdkd log with AWS's error (a dropped required
member fails `CfnInclude`'s synth — deploy a pre-synthesized assembly via
`--app <dir>`; the parent greps all lanes' logs for `CfnSynthesisError`, #7810). Pin a CURRENT
`aws-cdk-lib` and QUOTE into each brief: assert synthesized Properties == input
before EVERY deploy, else use the pre-synthesized assembly. Any L1 drops nested
members it does not model, stale (#7883) or current (false DIVERGE).
A row stays unmeasured only on a HARD blocker, an account-level or
external prerequisite AWS alone cannot supply; cost, run time, a buildable
prerequisite (Managed AD, LDAP, a token) or an unmeasured sibling is none (#8550).
`MAX_NESTED_UNMEASURED` is an exact count every row change moves: merge the
batch ledger PR FIRST; a fix lane records its own row after that merge and
rebases to the actual count. The batch's new refusals are §5-b's REFUSING
change: grep each property through `tests/integration` first (#8670). A brief
inserting `cfn-verdict:` markers puts each at the END of a comment block (#8006).

### 5-e. Mutation probes

A lane LISTS sites as a TSV (file, the break as an exact old→new text unique
in that file (one line: `grep -oF -- '<old>' <file> | wc -l` prints 1), never a line number
or a prose edit, and the test that must fail); the prober applies it verbatim.

- **COMMIT the round's real fixes BEFORE any probe**: a probe restore reverts
  anything committed nowhere. Afterwards `git diff` is the separator, and the
  probe restores from a BYTE-EXACT COPY (`cp` out, `cp` back).
- **A probe proves discrimination only if it changes the value the test READS**:
  name the discriminator (which client, which region) and assert THAT.
  `.claude/rules/testing.md` → "Mutation probes" owns the rest.
- **NO discrimination is a claim about the FENCE — check three things first.**
  The edit landed in the PRODUCTION file (`cmp` against the byte copy; `perl
  -0pi` without `/g` hits only the first match); a
  case REACHES the line by EVERY arm, degenerate ones too (empty map, shape
  divergence; #5049), licensing a case per arm, never a fence change nor
  DELETING a guard as "implied"; and the command ran where you think
  (gotchas.md), over EVERY test file the PR adds or changes, not only the TSV's
  named one.

### 5-f'. Scanner/fence calibration (when the fix ships a repo-wide check)

**Calibrate against the PRE-FIX tree, not the issue's wording** — run it
over the still-broken tree, read every hit, tighten until all are
genuine. Then probe the real tree, spelling the injected defect the way its
SOURCE would. A fence reading another tool's CONFIG parses it with a real
parser and fails CLOSED on anything unmodelled.

- **Delete what the fence REQUIRES and watch it fail.** A population or floor
  derived from the DEFECT itself, from an OPTIONAL language feature, or from
  the pool it guards drops the subject out instead of failing: derive from a
  relation the write CANNOT omit, and take a count as a LITERAL the fence does
  not read. Commit the fence's population function FIRST, generate lanes'
  lists FROM it, then read each type excluded by a single verb or name-prefix rule (#8118).
- **A CLASSIFIER change cannot be fenced by hand-picked cases** — walk an
  enumerated input space against a transcription of the old implementation
  (`git show origin/main:<path>`), failing on any difference outside the
  intended classes, with a floor per class (#2001).

### 5-g. Fan-out mechanics

You may fan out **one subagent per lane** (disjoint files): give each its
tree, allowed files, "do NOT touch other lanes' files; STOP and report
if the fix needs a forbidden one or hits a design branch (options plus what
CFn does, never a lenient pick of its own; #5109)", any premise you
did not measure as a hypothesis for it to measure, never as fact (#5664; one it
refutes is corrected on the issue before the PR closes it, #8175) — an
AWS precondition (call ORDER, a value AWS may refuse, which list or key a
response puts an item under, #7937) too: probe it on ONE throwaway resource or
copy it from a passing fixture before a mock or fixture arm encodes it, and SHIP
those literals verbatim (#5830), so a pattern
ANCHORS on AWS's documented constraint or ≥2 samples, `+` where no length is
documented (#6512); and a fixture passing `--recreate-via-cc-api` a
`STATEFUL_TYPES` type adds `--force-stateful-recreation` (#6512), and **the REPORT
SHAPE — the FINAL report IS the deliverable, sent ONCE**, as a lane's tool output
never reaches you; it names each fix's WRITTEN integ arm (fixture, commit) or
the empty `verify.md` §8-c grep ruling one out, and its §5-c class, a
BEHAVIORAL one with its `specs/tla/` config pair (#7624). **Name the parent's `SendMessage` address, `main`**, and say a
mid-task report ends NOTHING: the lane goes on unless the parent SAYS stop.
Never wait on quiet lanes: list the agents; send "REPORT ONLY" to any
`completed`, or running with a frozen tool count and its PR green (#5593); ask
any lane silent past 30 min what is pending and an ETA (#6282), and
relay it to the user unasked. Check the PR and tree before believing a completion;
a table's verdict is its ROWS, not its headline (#6628).

**Guardrails every lane prompt must carry:**

- **Name the §5-8 stage files and `/check` minus step 4's full suite, never your own
  command list** — fix rounds too (#4561). **Forbid the FULL SUITE (`tests` /
  `tests/unit` too), to the lane AND, verbatim,
  to every reviewer it dispatches; run it yourself, serially, and start ANY vitest of yours only while
  no lane's is running** (#6871).
  rx takes only the full suite before a push,
  once per SHA (#8176); once it refuses, push and read `gh pr checks <N> --watch`. **ONE rx per lane at a
  time**: stop the previous sha's run before starting the next; never pass
  `--allow-local` (#7006). **Stop a hung test by its process GROUP**, then check
  `ps -eo pid,ppid,command | grep vitest` for PPID-1 workers.
  Each runs `vp test run <its own suite>` in gotchas.md's guarded form: quote
  that EMPTY-or-UNSPLIT bullet VERBATIM into the prompt and
  each reviewer's (#7683). `--changed` misses fences that READ files
  (#7538): before the first rx, or that push, run (at most 20 files per run) `tests/unit/scripts/{src-file-size-cap,raw-log-interpolation,rule-file-module-citations,cfn-verdicts,recorded-secrecy-readers-7061,template-keyed-bag-reads,changelog-entry-uniqueness,observed-properties-redaction,integ-verify-probe-not-found,async-operation-waits,sdk-dependency-floors}.test.ts`,
  `tests/unit/{cli/{commands/rollback,drift-whole-record-map-reads-8605},deployment/{secret-redaction-dynamic-reference-pattern,deadline-loop-population,deploy-engine-cross-stack-read-writers,fresh-read-baseline-writers-9580,fresh-read-save-output-provenance-7110,kept-key-sites-8841,nested-row-decision-sites-population,orphan-record-persist-fences,pseudo-parameter-values-9324,split-host-internal-callers},state/{malformed-resources-bag,resource-properties-writer-population,stack-instance-id-carriers,state-writer-choke-point-7061}}.test.ts`
  `tests/unit/provisioning/{verbatim-readback-population-9238,boolean-literal-readers-8038,cc-tag-notes-class-9634,inner-wait-cap-8728,cc-write-only-removals-population,cc-read-model-keys-writers-8171,cc-unset-keys-writers-8224}.test.ts`
  (#9819), `tests/unit/scripts/integ-*.test.ts` if a `verify.sh` is new or changed, and every test naming a changed `src/` path, any ANCESTOR directory
  of it, or a function it changes or calls more (`grep -rlF` over `tests/unit`, then each
  test importing a hit `_*.ts` helper: path-pinning fences; #9294). Before
  EVERY push run `vp run gen:all-matrices` and
  `vp run integ-ledger-normalize`, committing until `git status --porcelain`
  is empty, then `gates-and-pr.md` §6's `:check` one-liner — fix rounds and
  `verify.sh`-only edits too (#7683).
- **Quote `filing.md` §5-f's whole NOT-external paragraph into the prompt**:
  none of its cases is reason (a) (#7462).
- A lane is killed at 600s of silence inside a tool call: background long runs
  via `run_in_background` with a log redirect and wake on ITS exit, never a per-line `tail -F` or `Monitor`.
  A turn ended with nothing in the background is final: a lane's last
  message is its push or a blocker, never "waiting", leaving nothing
  there, CI watchers included: the parent's integ takes that tree (#5114).
- **Every ad hoc `aws` call, probes included, carries
  `AWS_CLI_AUTO_PROMPT=off AWS_PAGER=`**: the profile's auto-prompt hangs on a
  rejected command, and `/run-integ` sets them on `verify.sh` alone. Make
  no account-level change, nor an out-of-stack one beyond the lane's own
  throwaway probe, cleanup included: if one seems needed, STOP and report (#6628). Measuring a region-level SETTING: use a region at
  defaults, save its FULL read to a file, restore from it — a CC delete
  writes the handler's default, not the prior state (#8105).
- Never force-push over a commit you did not author: `git fetch`, inspect, and
  STOP on work that is not yours. **Never a bare `git stash` / `pop`**: the
  stack is shared by every worktree and session, so a `pop` applies a PEER's
  entry (#7538); restore by a byte-exact `cp` copy (§5-e). gotchas.md's
  labeled, path-scoped push is the one exception.
- **A reviewer's mutation probe never touches the lane tree**.
  Commit the lane before dispatching any and name the sha in each prompt: it
  probes an extract in its own scratch dir (`.claude/agents/pr-code-reviewer.md`
  holds the recipe). Leave the tree alone until the round ends: a dirty END
  `git status --porcelain` stops a reviewer.
- Give each agent a unique scratch dir IN ITS PROMPT, the
  parent's reviewers too (`$SCRATCHPAD/lane<issue><slice>-<role>/`): same-named
  files overwrite, helper scripts too (#5268).
  A lane's OWN files take the issue number too (`pr<issue>-body.md`,
  `lane<issue>-suite.log`): sibling lanes share one session scratchpad.
