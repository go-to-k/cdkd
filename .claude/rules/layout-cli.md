---
description: cdkd CLI layer layout (command tree, config/stack matching, events, gc, rollback)
paths:
  - 'src/cli/**'
---

# Key Files and Directories - src/cli

Per-command detail: [layout-cli-diff.md](layout-cli-diff.md) (`cdkd diff`),
[layout-cli-state.md](layout-cli-state.md) (`cdkd state` / `cdkd orphan`),
[layout-cli-import-export.md](layout-cli-import-export.md),
[layout-drift.md](layout-drift.md),
[layout-deployment-secrets.md](layout-deployment-secrets.md) (`cdkd scrub`).
Index of every area: [code-layout.md](code-layout.md).

## The split that decides where a command belongs

- **Top-level commands** (`deploy`, `destroy`, `diff`, `synth`, `list`,
  `import`, `orphan`) require a CDK app — they synthesize a template to know
  what they operate on.
- **`cdkd state ...`**, `cdkd drift`, `cdkd events` and `cdkd rollback` are
  STATE-driven: no synth, so they still work when the CDK app is missing.
  Only `events` / `diagnose` with no stack named synthesize, to find it
  (`src/cli/commands/sole-app-stack.ts`).
  `drift` compares state-recorded properties against each provider's optional
  `readCurrentState` (Cloud Control covers the rest).
- `cdkd orphan <constructPath>...` and `cdkd state orphan <stack> --resource
  <id>` are per-resource and rewrite every sibling `Ref` / `Fn::GetAtt` /
  `Fn::Sub` / dependency; bare `cdkd state orphan <stack>...` drops the whole
  record. All delete ONLY cdkd state — the AWS resources stay.

## Important files

- **src/cli/config-loader.ts** - config resolution (cdk.json, env vars for
  `--app` and `--state-bucket`).
- **src/cli/stack-matcher.ts** - shared stack-name matcher for deploy / diff /
  destroy / list / synth, CDK-compatible
  (#4474): a pattern is matched
  against the hierarchical id with `pathGlobMatches` (`*` within a segment,
  `**` across), plus the EXACT physical name as a cdkd extension — never a glob
  over it, or `'*'` would reach every Stage's stacks — and consulted only when
  no id matches. `partitionTopLevel` is what deploy / destroy / diff `--all`
  selects (stacks without a `stagePath`); publish-assets and scrub `--all` keep
  every stack (CDK's ALL_STACKS; scrub is a secret gate).
  `renderNoStackMatch` owns the empty-selection message for deploy / diff /
  list / publish-assets / scrub / import / export / synth. Each of the first
  seven also throws it on a ZERO-stack assembly BEFORE its branch chain, which
  otherwise answers `Multiple stacks found: .`. A Stage that failed to load
  never reaches selection: synthesis fails for every command, as in the AWS CDK
  CLI, so do NOT add selection-time tolerance or refusals for it
  ([#3507](https://github.com/go-to-k/cdkd/issues/3507)). A partly-unmatched
  selection stays silent except in `destroy`, which warns per unmatched
  pattern (`renderUnmatchedPatternsWarning`) — both CDK parity — and, for a
  name in state that is not a stack of this app, with `renderNotInAppWarning`
  whenever something else matched (the by-name nested-child refusal runs only
  when nothing did, so a filter there would drop the name silently).
  **`synth` reaches the same message by a different route and has no branch
  chain to sit before** ([#3550](https://github.com/go-to-k/cdkd/issues/3550)):
  its selection is unconditional, so a zero-stack assembly and a pattern
  matching nothing are one empty-selection check. `synth` is also the one
  consumer whose selection does NOT narrow synthesis — it runs after, matching
  `cdk`, and narrows only stdout, annotations and the `--verbose` dump.
  `describeStack` renders both names through `displayIdent`, which is right for
  the PROSE it serves and wrong for a PAYLOAD: **`list.ts` deliberately does not
  route through it** ([#3479](https://github.com/go-to-k/cdkd/issues/3479)) —
  its display id puts `displayName` FIRST, and `displayIdent` would quote a
  legitimate `My Stack` into a stream a shell loop reads, so `formatDisplayId`
  sanitizes locally with `displaySafe`. `toLongRecord` does too:
  `yaml` does not escape DEL, C1, `U+2028` or the bidi overrides, so the
  encoder is not the boundary for the `--long` / `--show-dependencies`
  payloads; the `--json` arm goes through `stringifyJsonPayload`
  ([#4045](https://github.com/go-to-k/cdkd/issues/4045)), which escapes only
  what `displaySafe` leaves. Residuals (#4045): a control-only name sanitizes
  to EMPTY, and sanitizing is MANY-TO-ONE. Selection matches the RAW name.
- **src/cli/options/stack-tags.ts** - `--tags` / cdk.json `tags` parsing (#6886).
- **src/cli/region-options.ts** - shared region normalization
  (#2065). `foldRegionOption`
  canonicalizes `--region` AND the `AWS_REGION` / `AWS_DEFAULT_REGION` env vars
  — the env half is what the AWS SDK's own chain reads. `namedCliRegion` answers "which region did the
  user NAME" (`undefined` when none); `rawCliRegion` preserves the spelling for
  the bootstrap marker's second probe alone. A region VALUE comes from
  `resolveEffectiveRegion`, held per stack by `stackRegionResolver` (#2100).
  `adoptRegionFlag(cmd)`
  serves the six `cdkd local start-*` ENGINE shims whose handler belongs to
  cdk-local: it splices cdk-local's `--region` out, adds cdkd's
  `regionOption`, and folds in a `preAction` hook, which runs BEFORE
  cdk-local builds an SDK client. `cli-region-fold.test.ts` fences it.
- **src/cli/program.ts** - `buildProgram()`, the whole Commander tree (apart
  from `index.ts`, whose import runs `main()`).
- **src/cli/aws-emulator.ts** - `--aws-emulator` on every `--profile` command
  (#6138): drops real identity (not in local mixed mode, #6150), points
  the env at the emulator, activates via `aws-emulator-activation.ts`. A client
  setting `credentials` / `endpoint` past `awsClientDefaults` needs a reviewed
  entry in `aws-emulator-client-factories.test.ts`.
- **src/cli/pipe-close-handler.ts** - `installPipeCloseHandler()` exits 0 on
  EPIPE unless the run took a stack lock, ignores EIO (a hung-up terminal, #6894); other errors re-throw.
- **src/cli/run-cli.ts** - `runCli(main)`, the ONE top-level runner: a `main()`
  rejection prints `Fatal error:` and exits 1, and a `beforeExit` with `main()`
  still PENDING (the event loop drained under an await) exits 70, replacing
  any code the command set, with a message instead of Node's silent 0
  ([#3939](https://github.com/go-to-k/cdkd/issues/3939)).
- **src/cli/commands/events.ts** (+ `src/state/deployment-events-store.ts`,
  `src/types/deployment-events.ts`) - structured deployment events, cdkd's
  `DescribeStackEvents` equivalent. The store is a buffering JSONL recorder with
  a best-effort async flush that NEVER blocks the run; the reader discovers
  regions by raw key listing so it survives a destroy. S3 layout
  `cdkd/{stack}/{region}/deployments/{runId}.jsonl` + `deployments/index.json`
  (last N runs) — a SEPARATE key family from `state.json`, so
  no state-schema bump. **Events carry error + metadata only, never resource
  properties.** Per-resource and rollback events come from `DeployEngine` /
  `rollback-executor.ts` / `destroy-runner.ts`; the run-level RUN_STARTED /
  RUN_FINISHED bracket lives in `deployment-events-run.ts` (`startRunRecorder`
  returns `undefined` under `--dry-run`, so a dry run records nothing). Only
  `finalize()` indexes a run, so `listRuns` also lists the JSONL files and
  summarizes each the index lacks (a killed run, #9293) from its last
  `RUN_FINISHED`, `UNKNOWN` without one — never `FAILED`. Retention has three arms
  ([#885](https://github.com/go-to-k/cdkd/issues/885)): the writer self-bounds at
  `finalize()`, `cdkd events prune <stack>` is the explicit purge, and
  `cdkd destroy --purge-events` runs only after a CLEAN, non-interrupted destroy
  (a failed one keeps its events as post-mortem). Guide:
  [docs/deployment-events.md](../../docs/deployment-events.md).
- **src/cli/commands/rollback.ts** (+ `rollback/`) - `cdkd rollback [STACK]`
  ([#1183](https://github.com/go-to-k/cdkd/issues/1183)): synth-free revert after
  a failed `--no-rollback` or interrupted deploy. Replays
  `rollback-journal.json` newest-first through `rollback-executor.ts`, saving
  state per op and popping each clean segment; a first-ever deploy's segment
  emptying state deletes `state.json`. `--revert-failed` replays the journaled
  `failedOperations` BEFORE its completed ops (a failed CREATE is deleted only
  when a state record matches, or as a provider-proven orphan (#1710) no later
  entry or record owns; then per its `DeletionPolicy`); it is off by default,
  but `isJournaledOrphan` ops replay without it: no path may drop their only
  record unacted (#4584). Exits 0 clean, 2 partial, 1 hard error.
  Each segment replays inside `withNestedRevertRun(segment.runId)`, so a nested
  row reverts from its child's journal with no templates, and a popped segment
  drops the child segments of its run (#3754); run without a stack, a child
  journal its parent's covers is not offered.
- **src/cli/commands/rollback-drop-failed.ts** - `--drop-failed` (#4633): the
  one confirmed exception, drops one orphan entry; never AWS.
- **src/cli/commands/refused-baseline-remedy.ts** - a refused import baseline's
  remedy text; see [state-schema.md](state-schema.md).
- **src/cli/commands/gc.ts** (+ `gc/`) - `cdkd gc` garbage-collects unreferenced objects /
  images from ONE region's cdkd-owned asset storage, names read from the
  bootstrap marker. It scans EVERY state file and pending rollback journal in the bucket for asset
  references (`STACK_OBJECT_ASSET_SOURCES` in `state-file-keys.ts`, shared with
  bootstrap --destroy's in-use check);
  guards are lock.json and malformed-state aborts, a scan a deploy or rollback
  overlapped (`unsettledDuringScan`: locks, or a source's ETag, across two
  listings), the `--older-than` age
  guard (default 30d, inclusive-KEEP at the boundary) and `ExpectedBucketOwner`
  on every S3 call. Its deletion, and `bootstrap --destroy`'s, runs inside
  `src/cli/commands/gc/deletion-window.ts`: the `_cdkd-gc/<region>.json` marker goes `running`
  BEFORE the re-list (a deploy using that storage reads it after its lock), then
  `done` on every path (#8870). It also sweeps abandoned
  `custom-resource-responses/{requestId}.json` placeholders; that arm runs BEFORE
  the bootstrap-marker check, because the placeholders live in the STATE bucket,
  which exists whether or not the region opted in to asset storage. The prefix is
  ONE binding shared with the producer (`CUSTOM_RESOURCE_RESPONSE_PREFIX` in
  `src/state/state-prefix.ts`) — a drifted prefix sweeps nothing and exits 0.
- **src/cli/commands/state-bucket-ownership.ts** - which state-bucket versions cdkd
  wrote: `STATE_BUCKET_KEY_SHAPES`, built from `src/state/state-key-layout.ts`. Every
  whole-bucket delete calls `assertStateBucketHoldsOnlyCdkdObjects` first; a new key
  goes in the layout and the shapes, or teardowns refuse buckets holding it.
- **`isPasteableIdent`** (with `parseStateKey` / `displayIdent`) is the repo's
  answer for any value cdkd renders into a command it tells an operator to RUN,
  not just a state-key segment: `--state-bucket=attacker` is plain-identifier
  clean and still an option when pasted. Its second consumer is
  `resolveProfileCredentials` in `cli/commands/local-start-api/credentials.ts`, gating an
  `aws sso login --profile <name>` hint, so tightening either half must ask what
  it costs that caller (go-to-k/cdkd#3377).
- **src/cli/commands/synth.ts** - `resolveVerboseTemplatePath` turns an
  assembly-supplied string into a path cdkd WRITES (`--verbose`
  dumps `<stackName>.template.json`, `<stackName>.<region>.template.json` for a
  shared name, #5176). Both parts come from the manifest, so the path is
  containment-checked like every read site, **and then `lstat`ed**
  ([#3489](https://github.com/go-to-k/cdkd/issues/3489)): `resolveAssemblyPath`
  is exact only for a path that fully resolves, and a file about to be CREATED
  never does. `lstat` does not follow the link, so a symbolic link is refused
  whatever it points at. Do not relax it to a containment test on the target.
- **src/cli/commands/nested-template-preflight.ts** - `cdkd deploy`'s refusal
  of a malformed nested tree (#3449) BEFORE macro expansion, of a remote
  `TemplateURL` row (#6385) AFTER it; both before the work graph.
  `NestedStackProvider` is the backstop. Not in `AssemblyReader`: diff owns
  its refusal.
- **src/cli/commands/pin-cc-api-reachability.ts** - the pure decision behind
  `--pin-cc-api`'s pre-flight: which pinned logical ids match NO stack (an
  error, else invisible) and which match some but not all (normal under
  `--all`, reported ONCE naming the stacks).
