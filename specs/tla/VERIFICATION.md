# Working on the verification layers

How to work on cdkd's property tests (PBT), model-based tests (MBT) and trace
validation from the repo alone. What each layer covers and why is in
[README.md](README.md) ("Model-based testing", "Trace validation", "What each
technique covers", "When one technique misses, the next step"). This page is
the how-to.

## File map

Naming, subject first: `<subject>-pbt.test.ts` is a property test
(fast-check), `<model>-mbt.test.ts` is an MBT test, and `*-trace.test.ts`
records traces for trace validation. A leading `_` marks a shared helper,
never a test. (A `*-properties.test.ts` file tests CFn resource *properties*,
not a property-based test.)

| Model (`specs/tla/`) | Property test | Harness (+ hooks) | MBT test | Trace test |
|---|---|---|---|---|
| `lock/` | — | `tests/unit/state/_conditional-s3.ts` | — | `tests/unit/state/lock-trace.test.ts` |
| `journal/` | `tests/unit/state/journal-crash-consistency-pbt.test.ts` | `tests/unit/state/_journal-harness.ts` (`_journal-hooks.ts`, `_journal-s3.ts`, `_journal-trace-data.ts`) | `tests/unit/deployment/journal-mbt.test.ts` | `tests/unit/state/journal-trace.test.ts` (+ the MBT replays) |
| `segments/` | (in the traits property test: the (F) case) | `_traits-harness.ts` | `segments-mbt.test.ts` | — (see README) |
| `traits/` | `tests/unit/deployment/deploy-traits-pbt.test.ts` | `tests/unit/deployment/_traits-harness.ts` (`_traits-hooks.ts`) | `traits-mbt.test.ts` | — |
| `dag/` | `tests/unit/deployment/deploy-engine-save-chain-pbt.test.ts`, `dag-executor-pbt.test.ts` | `tests/unit/deployment/_save-chain-harness.ts` (`_save-chain-hooks.ts`) | `dag-mbt.test.ts` (S10 / S10w only) | — |
| `rollback-order/` | `tests/unit/deployment/rollback-replay-order-pbt.test.ts` | (in the test) | — | — |
| `replacement-holder/` | `tests/unit/deployment/replacement-holder-8236-pbt.test.ts` | (in the test) | — | — |
| `generated-name-order/` | `tests/unit/deployment/generated-name-order-9017-pbt.test.ts` | (in the test) | — | — |
| `destroy-holdback/` | `tests/unit/cli/destroy-holdback-pbt.test.ts` | (in the test) | — | — |
| `throttled-destroy/` | `tests/unit/cli/destroy-throttled-deletes-9576.test.ts`, `tests/unit/provisioning/lambda-policy-turn-9612.test.ts` (InLine) | (in the test) | — | — |
| `destroy-consumer-recheck/` | `tests/unit/cli/destroy-consumer-recheck-9169.test.ts` (exhaustive) | (in the test) | — | — |
| `drift-revert-order/` | `tests/unit/cli/drift-revert-order-9847.test.ts` (generated) | (in the test) | — | — |
| `recorded-cycle/` | `tests/unit/analyzer/recorded-dependency-cycles-9519.test.ts` (generated) | (in the test) | — | — |
| `declared-destroy-order/` | `tests/unit/cli/dependency-by-artifact-9975.test.ts` (generated) | (in the test) | — | — |
| `create-slot/` | `tests/unit/provisioning/create-slot-9005-pbt.test.ts` | (in the test) | — | — |
| `export-index-removal/` | `tests/unit/state/export-index-removal-9202-pbt.test.ts` | (in the test) | — | — |
| `events-index/` | `tests/unit/state/events-index-9293-pbt.test.ts` | (in the test) | — | — |
| `late-supplier/` | `tests/unit/analyzer/moved-attr-reader-edges-9507-pbt.test.ts` | (in the test) | — | — |
| `pool-default/` | `tests/unit/analyzer/pool-default-edges-9979-pbt.test.ts` | (in the test) | — | — |
| `unfinished-nested-create/` | `tests/unit/deployment/unfinished-nested-create-table-9540.test.ts` (exhaustive) | `tests/unit/deployment/_nested-failure-world.ts` | — | — |
| `in-run-consumer-order/` | `tests/unit/cli/deploy-in-run-consumer-ordering-9250.test.ts` (exhaustive), `tests/unit/cli/deploy-consumer-cleanup-hold-7012.test.ts` (the hold) | (in the test) | — | — |
| `nested-cleanup-order/` | `tests/unit/deployment/nested-cleanup-order-9633.test.ts` (generated) | `tests/unit/deployment/_removal-cleanup-harness.ts` | — | — |
| `lost-create-answer/` | `tests/unit/provisioning/appconfig-environment-own-replay-9992.test.ts` (exhaustive) | (in the test) | — | — |

Notes on the map:
- `journal-mbt.test.ts` also feeds trace validation: it records each replay's
  run (`journal-mbt/`).
- The segments model has no `-pbt` file of its own. Its property cases are the
  (F) case in `deploy-traits-pbt.test.ts`.
- These are neither PBT nor MBT: `property-coverage*.test.ts` (CFn property
  coverage) and `tla-mbt-fixtures.test.ts` (a parse check of the MBT fixtures).

MBT shared code: `tests/unit/deployment/_mbt.ts` (`loadTraces`, `VOCABULARY`,
`TRAITS_LABEL`). Fixtures: `tests/fixtures/tla-mbt/<model>.json`, written by
`scripts/tla-mbt.ts` through `specs/tla/run.sh mbt`. The fixture check is
`tests/unit/scripts/tla-mbt-fixtures.test.ts`.

## Harnesses

Each harness drives the real code (`DeployEngine.deploy`, `rollbackCommand`,
`runDestroyForStack`, `replayRollback`) against fakes, and checks the model's
invariants as the effects land.

- **`_journal-harness.ts`**:
  - S3 and AWS: the in-memory S3 `_journal-s3.ts` (conditional writes) and a
    fake AWS whose creates honour the create-token ledger.
  - Kill points: `crashAt` (the k-th landed step) or `killWhen(step)`, where a
    step is an S3 write or an AWS effect.
  - Holds: `Cmd.hold` and `Proc.hold` hold each write and provider call until
    the MBT scheduler releases it. `deps` and `alsoFail` let MBT order and
    fail ops.
  - State views: `World.state()`, `segments()`, `json(key)`, `aws`.
  - Recording: `runWorld(..., record = true)` fills `World.events`
    (`JournalEvent`) for trace validation.
- **`_traits-harness.ts`**:
  - AWS: `FakeAws`, with the measured timing traits per resource (`Traits`:
    prop, pend, asyncDel, inuse, conf) and per-deploy refusals (`refuse`:
    sync, read, create).
  - Logs: `opLog` (each provider call's outcome) and `onEffect`.
  - State and invariants: `World` (P1, P3rb, ReaderOnLiveCopy and the other
    invariants).
  - Runners: `runWorld` and `runCommands`; `cmdLogStarts` marks where each
    command starts.
- **`_save-chain-harness.ts`**: `buildEngine` (scenario: create outcomes,
  failing saves, a lost ack, concurrency). Every create, save, journal write
  and post-create window (`ctl.windows`) waits on a scheduler point: fast-check's
  in the property test, the trace's in MBT.

**The hooks pattern.** `vi.mock` must sit in each test file, and its factory
cannot close over the harness module. So each harness keeps what its mocks
read in a `_*-hooks.ts` module with no imports (the logger, the current
provider, the scheduler), and each test file's factory loads it:
`vi.mock(path, async () => { const { hooks } = await import('./_x-hooks.js'); ... })`.
A new test on a harness copies the property test's `vi.mock` block.

**Adding a resource kind or an AWS effect.**
1. If the model covers the area, change the model first. A new S3 call or AWS
   effect is new vocabulary: a new or changed action in `CdkdX.tla`, with its
   configs re-run (`run.sh one`), the README Configs table, and the `tla-sync`
   review.
2. Add it to the fake:
   - traits harness: a `Kind` and `TYPE_OF` entry;
   - journal harness: a provider method in `providerFor`.
3. Make the effect a landed step: call `world.step(proc, what)` (journal) or
   `onEffect` / `opLog` (traits).
4. Map it for MBT:
   - give the new label its `anchorOf` case in `journal-mbt.test.ts` (or its
     `modelCalls` case in `traits-mbt.test.ts`);
   - give it a `VOCABULARY` entry;
   - refine its label in `LABELLERS` (`scripts/tla-mbt.ts`) when one action
     hides different code effects, such as `RbAct:acted` and
     `RbAct:absent`;
   - then `run.sh mbt <model>` and the MBT test.
5. Record it for trace validation: add it to `JournalEvent` and
   `World.record`, map it in `CdkdJournalTrace.tla`, then record traces and
   run `run.sh trace`.

**Fakes throw what the real code receives**: a `ProvisioningError` wrapping
the AWS error (`awsSdkError(message, name)`), a Cloud Control error with
`ccErrorCode`, never a bare `Error` for an AWS refusal. A classifier that
works on a bare error can miss in production (#7747). A fix that classifies
AWS errors also gets an integ fixture on real AWS.

## Writing a property test

- **Cite the model** in the header, one line per invariant:
  `NoUntrackedOrphan (CdkdJournal.tla:<line>) -> what is checked here`.
- **Seeds and runs**: `CDKD_PBT_SEED` (the default is a fixed seed in the
  file; CI runs that one) and `CDKD_PBT_RUNS` (an absolute count).
  `rollback-replay-order-pbt.test.ts` uses `CDKD_PBT_RUNS_FACTOR`, a
  multiplier on each block's count.
  - Explore other seeds locally, one run at a time with `--maxWorkers=2`.
  - More than 10 repetitions go to a remote runner, not the laptop.
- **Timeouts**: a per-run `timeout` in `fc.assert` (a command that hangs fails
  the property, not the test), and a test timeout that leaves room to shrink
  (`SHRINK_BUDGET_MS`).
- **Tapes**: a generator that draws from a tape of integers uses
  `fc.noBias(...)`. Otherwise fast-check favours the range's ends.
- **Reach floors**: count how often a run reaches each shape a fix guards
  (debug-line markers, or `fc.statistics`), and assert a floor at the CI
  seed. Never narrow a generator to make a failure go away: a shape hidden
  that way is how #7746 survived.
- **Replay a failure**: fast-check prints `{ seed, path, endOnFailure: true }`.
  Paste it into that `fc.assert`'s parameters; the counterexample is already
  shrunk. Then pin it as a fixed `it(...)` case.
- **Which `fc.assert` failed**: identify the failing `it` by its title; the
  `fc.assert` inside it is the one to replay. Replay with the printed seed and path
  at the default run count: changing `CDKD_PBT_RUNS` or the seed changes the
  path.
- **A new invariant**:
  - Put the check in the harness's `World` when every test on that harness
    should keep it, such as NoUntrackedOrphan after each step. Put it in the
    `-pbt` test when only that property states it.
  - Cite it in the header.
  - Add it to the `INVARIANTS` of the CI configs that hold it. A `-prefix`
    witness lists only the invariant it violates
    (`journal/P5-prefix.cfg`), so a new witness gets its own `-prefix`
    config listing only the new invariant. Update the README Configs table.
  - MBT picks it up through the harness when it lives in `World`. A test-only
    check must be added to the `*-mbt.test.ts` assertions too.
  - The Trace spec needs no change for an invariant: it checks behaviors, not
    invariants. A new action or variable does need a change there.
- **Mutation probe**: with the fix reverted (byte-exact, then restored), the
  property test and the fix's MBT traces must fail. A survivor is a gap
  (README, "When one technique misses").

## MBT

- **Add a model or config**: in `specs/tla/run.sh`:
  - add the model to `MBT_MODELS`;
  - name its coverage config(s) in `mbt_coverage_config`;
  - its witnesses are its `-prefix` configs in `BUG_CONFIGS` (dag's are
    listed in `MBT_DAG_WITNESSES`).

  In `scripts/tla-mbt.ts`, add a labeller (`LABELLERS`) and, if needed,
  filters (`FILTERS`, or `filterFor` per config).
- **Anchor**: the harness step that IS a model step's effect. For example,
  `LedgerPut` is the create-tokens.json PUT that adds the resource's intent
  (`anchorOf` in `journal-mbt.test.ts`). A replay must land each step's
  anchor in the model's order.
- **Labels**: every label has an entry in `VOCABULARY` (`_mbt.ts`; for traits,
  `TRAITS_LABEL`). An effect entry names the harness step it is; an abstract
  entry says why it has none. The mapper and the fixture test fail on an
  unknown label: map it, never skip it.
- **Filters**, in three kinds, each with its reason in `targets.rules`:
  - **code order**: the code cannot take the behavior. Cite `file.ts#symbol`
    (e.g. `same-turn`: the executor dispatches in the turn it frees a slot).
  - **harness limitation**: the real code can take it, the harness cannot. Allowed
    only with an issue that tracks lifting it (#7759 lifted the journal's).
  - **model config**: an artifact of one config's constants (e.g. S10's
    `Window = FALSE`). Another config must cover the real behavior (S10w).
- **A target the harness cannot realize**:
  - A `FILTERS` rule applies when the model behavior itself is excluded: code
    order, a model config, or a tracked harness limitation. It removes
    behaviors from the sample, and the targets only they reach become
    `targets.unrealizable` automatically.
  - `UNREALIZABLE` (in the test) applies when the trace is drawn but one
    label's effect has no harness counterpart. The trace still runs, and that
    label is not counted.
- **Floors are the model's targets**: every label and label pair the model
  offers is realized by a trace that took its path, witnesses included. The
  exceptions are named, never counted:
  - the targets only filtered behaviors reach (`targets.unrealizable`);
  - labels no harness step stands for (`BY_DEFINITION`);
  - the named exclusions (`UNREALIZABLE`, `ACT_ORDER_TARGETS`).
- **`act-order`** (journal): a sampled rollback or destroy that makes exactly
  the model's AWS calls as a multiset, in another order. It is replayed with
  its effects matched in any order, its state is still compared, and it is
  counted. A witness never takes it.
- **Witness cut**: a `-prefix` witness is checked up to its violating step. When
  the pre-fix path leaves the fixed code's earlier, its `WITNESS_CUT` entry
  names the step and why. After the cut, the invariant is checked on the
  fixed code.
- **Regenerate**: `specs/tla/run.sh mbt <model>` after any model change, then
  run the model's MBT test. CI's `tla-models` job runs `run.sh mbt all check`,
  which fails on a stale fixture.

## Trace validation

To add a model (the journal is the worked example):

1. **Recorder**: record each effect at the harness's S3 / provider boundary in
   the model's vocabulary (`JournalEvent`, `World.record`), with what the
   object holds after it. Write the traces with `CDKD_TLA_TRACE_DIR`
   (`_journal-trace-data.ts`).
2. **Trace spec**: `CdkdXTrace.tla` instantiates the model and consumes one
   event per step with the action it is, the model's state after it equal to
   the event.
   - Map the code's ids to the model's constants explicitly (fs-N is pid N).
   - List every step that consumes no event in the header, with its reason.
   - Never leave an event to both an action and a stutter: TLC 1.7.4 reports
     any dead-end branch as a deadlock (`IF ENABLED Act THEN Act ELSE
     Stutter`). Where the code splits one model step in two, decide by
     lookahead in the log (`IsFailSave`, `JournalGoesLater`).
3. **Wiring**: add the directory to `run.sh trace` (a missing trace set
   fails) and the recording test to CI's `tla-models` job.
4. **A divergence** is a model error, a code bug or a mapping error. Decide with
   file:line. Fix a model error in the model and re-run its configs. Never
   widen the trace spec to make a divergence pass.

## Running locally

**What a change triggers.**

| Change | Gate or CI | Run locally |
|---|---|---|
| a file a model cites (`.markgate.yml` `tla-sync.include`) | `tla-sync` review before merge | the model's `-pbt`, `-mbt` and trace tests (below); `run.sh one` for touched configs |
| `src/deployment/deploy-engine/**`, `src/cli/commands/destroy-runner.ts` and `destroy-runner/**`, and the other `integ-destroy.include` paths | `integ-destroy` (a real-AWS integ run) before merge. Choose its fixtures with the `pick-integ` skill and run them with `run-integ` | the area's tests |
| `specs/tla/**` (a model or a config) | `tla-models` CI job | `run.sh one`, `run.sh mbt <model>` |
| any PR | CI's jobs. The only required status is the aggregate `ci-ok` job (`ci.yml`) | the changed tests |

| src area | Verification files |
|---|---|
| `src/deployment/deploy-engine/execute*`, `deploy-flow*`, `src/state/**` (journal, ledger, record) | `journal-crash-consistency-pbt`, `journal-mbt`, `journal-trace`, `deploy-engine-save-chain-pbt`, `dag-mbt` |
| `src/deployment/dag-executor.ts`, `src/deployment/deploy-engine/create.ts` and `execute/provision-node.ts` (`dag-mbt`'s S10w replays the post-create window, create.ts#provisionCreate) | `dag-executor-pbt`, `deploy-engine-save-chain-pbt`, `dag-mbt` |
| `src/deployment/rollback-executor/**`, `src/cli/commands/rollback/**` | `deploy-traits-pbt`, `traits-mbt`, `segments-mbt`, `rollback-replay-order-pbt`, `journal-mbt` |
| `src/state/lock-manager*` | `lock-trace` (then `run.sh trace`) |
| a provider's create / delete retry or refusal | `deploy-traits-pbt`, `traits-mbt` |

The full unit suite runs in CI. Locally, run the changed files
(`vp test list --changed`, see `.claude/rules/testing.md`) plus the
verification files above, one file at a time.

Safe on a laptop:

| Command | Typical time |
|---|---|
| `specs/tla/run.sh one <model>/<config>` (Docker when no Java) | 1-10 s per config |
| `specs/tla/run.sh mbt <model>` | 15-30 s per model |
| A property test file (`vp test run <file> --maxWorkers=2`) | 3-10 s at the default runs |
| An MBT test file | 1-6 s |
| `CDKD_TLA_TRACE_DIR=<dir>` on lock-trace, journal-trace and journal-mbt, then `run.sh trace <dir>` | about 10 s |

Not on a laptop:
- `run.sh ci` and `run.sh bugs` (every config);
- the full unit suite or a directory of it;
- more than 10 repetitions of one test.

CI runs these instead. The `tla-models` job runs `run.sh ci` in three
parallel parts (`run.sh ci <i>/4`, split by model in `CI_SPLIT_MODELS`); the
`tla-traces` job runs `run.sh mbt all check` and the lock and journal trace
tests followed by `run.sh trace`. The unit suite runs every property and MBT test at its fixed
seed. `run.sh bugs` runs nowhere: run each witness you touch with
`run.sh one`.

## When a new bug is found

Follow README.md, "When one technique misses, the next step". In short:

- fix the code with a pinned regression test;
- add or extend the model with a `-prefix` witness, and run TLC on the fix;
- give a new invariant a property twin;
- regenerate MBT;
- probe the fix by mutation, which must fail the property test and MBT.

A fix to a file a model cites also passes the `tla-sync` review
(`.claude/skills/tla-sync/SKILL.md`).
