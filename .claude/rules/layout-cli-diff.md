---
description: cdkd diff and its nested-stack walk
paths:
  - 'src/cli/commands/diff.ts'
  - 'src/cli/commands/validate.ts'
  - 'src/cli/commands/diff-recursive.ts'
  - 'src/cli/commands/diff-recursive/**'
---

# `cdkd diff`

`cdkd validate` (`validate.ts`) prints the refusals only, over the same
`createStackTreeReader` (`stack-trees.ts`), with `NodePreflight.withoutFlags`:
a refusal only a flag lifts blocks. It never expands a macro (a change set).
`stack-trees.ts` diffs producers first; a ROOT node records the exports its deploy
changes into the run's `CrossStackPreview`, which every resolver reads before
state (#6796).
`diff-recursive.ts` re-exports the recursive helpers, which live in
`diff-recursive/*.ts` (`computeStackDiff` in `compute-stack-diff.ts`,
`buildDiffTree` in `build-tree.ts`, `loadStateOrEmpty` in `load-state.ts`, `producerStatesFrom` in `producer-states-from.ts`).
`withReadOnceStateReads` (`read-once-backend.ts`, #7409) copies each read
before repairs. `kept-old-copies.ts`: copies a deploy keeps (#8666). `previewed-stacks.ts`: diff and validate choose stacks through the deploy's `selectDeployStacks`. `preflight-refusals.ts`: the deploy's `TEMPLATE_PREFLIGHT_STEPS`, a verdict per check id, run only where the deploy runs that node's engine (`node-refusals.ts`, #8796); `binding-refusals.ts`: its `BINDING_CHECKS`; `run-written-ssm.ts`: SSM paths the run may write first (never a refusal); `src/analyzer/run-ssm-writes.ts`: the values it writes, scoped to what a stack is ordered after (`ssm-readers.ts`: who reads them). `ownNameHolders`: a replacement asking for a name its state holds, a WARNING (#8751), never `blocking`: only the deploy reads whether the holder exists.
`destructive` and `broadening` (`src/analyzer/security-diff.ts`) walk nested stacks. `src/cli/commands/allow-change.ts` loads rules,
`src/cli/commands/diff-recursive/allow-change.ts` applies `src/analyzer/allow-change.ts`
only to checks. Plain
`cdkd diff` exits 0, **or 3** when the preview finds a condition
that would make `cdkd deploy` refuse to start (`DeployRefusalPreviewError`, on
`blockingCount > 0`, ranked ABOVE `--fail-on`).

`buildDiffTree` walks each `AWS::CloudFormation::Stack` row to the child
template and its state at
`cdkd/<parent>~<childId>/<region>/state.json`. Children are the **union**
of CONDITION-PRUNED template nested rows (CREATE/UPDATE) and state-only rows
(DELETE, diffed against an empty template).

**It refuses a nested template already on the root-to-node path** — a REFUSAL,
not a depth cap, since a cyclic assembly has no correct diff; keyed on the
ANCESTOR CHAIN, not a global visited set, since two siblings may name one child
(#3239). That check sees only
PRUNED rows, so the root also runs `findNestedTemplateTreeDefect` over the RAW
tree after its template loop — the walk `cdkd deploy` refuses on, which must
agree (#3815).

`loadStateOrEmpty` holds the read-only container repairs
([state-malformed-properties.md](state-malformed-properties.md)). Every
container it repairs or drops is a refusal on the deploy, so each returns a
`deployRefusals` reason; a DROPPED one (the `resources` bag or an entry, the
`orphans` container, and in `computeStackDiff` an `orphans` row) ALSO keeps its
unreadable entry — in `unreadable`, `unreadableContainers` or
`unreadableOrphans`, never a stand-in an entry key could spell
(#3339) — so `--fail` and exit 3 overlap and exit 3 wins
(#3512). `computeStackDiff`'s SECOND
`properties` repair, over the records the rollback-orphan splice brought in,
returns its own under the same name. The TOP-LEVEL node puts one reason per
(REPAIR PASS × damaged container) on `blocking`, and `countBlocking` sums them:
a record whose `properties` maps and whose `outputs` bag are both torn reports
two from the load alone, and a record torn in both the load and the splice
reports two `properties` reasons. Each carries its own pass's record COUNT, so
two `properties` reasons read alike only when those counts match. That count is
what makes exit 3 rather than a silent 0
when the template declares nothing in the damaged container
(#3335). The splice arm is
returned rather than appended to `blocking` in place precisely so that ONE gate
governs both, and the root test is the explicit `isNestedChild` argument rather
than `ancestorTemplatePaths` being empty — that set is for CYCLE detection, and
keying the exit code on it would let a future caller unset exit 3 by seeding a
parameter that has nothing to do with the decision. Nested nodes are excluded as a CONSERVATIVE choice rather than because
reachability is unknowable: the deploy skips an unchanged nested-stack row and
an attribute-only UPDATE, so a reason there would report a refusal over a deploy
that succeeds — while a CREATE row, a DELETE row or a property-changing UPDATE
does say the child is reached, which is where a later lane should start.
`readNestedTemplate` / `indexNestedChildTemplates` duplicate
`NestedStackProvider`'s copies to keep the CLI off provisioning; their refusals
use `displaySafe`, as does the synth-time twin in `assembly-reader.ts`
(#3277). Both twins run
`resolveAssemblyPath` beside their absolute-path tripwire, against the PARENT
TEMPLATE's directory — CDK emits nested templates as siblings, so the base is
that directory and not the assembly root
([#3489](https://github.com/go-to-k/cdkd/issues/3489)). `build-tree.ts`'s OWN
`Nested template file not found` throw does not yet.

`indexNestedChildTemplates` builds onto `nullPrototypeRecord()`, never a `{}`
literal, as does `stack-trees.ts`'s `??` fallback for a stack with no indexable row: a
plain object drops a row named `__proto__` AND answers `buildDiffTree`'s
`if (!childTemplatePath)` with an inherited member, which `defineOwnKey` would
not fix ([own-keys.md](own-keys.md),
[#3480](https://github.com/go-to-k/cdkd/issues/3480)).

`computeStackDiff` is the per-stack state-vs-template diff shared by the
top-level loop and the walker. Its `Outputs` delta is computed HERE, not behind
a second entry point, because parameter binding and condition evaluation issue
SSM calls a second pass repeats. It mirrors the deploy engine's
preprocessing best-effort, else the raw template.

- `nodeHasChanges` / `treeHasChanges` power `--fail`, and are true for an
  Outputs-ONLY delta too — else it prints `No changes detected` while the apply
  persists it.
- `renderOutputChangeLines` draws one row per PERSISTED bag key, so an
  `Export.Name` adds an `[export]` row; its counts get their OWN summary line,
  as an Outputs write drives no resource op.
- A property side whose WHOLE value is an unresolved intrinsic renders as that
  raw intrinsic marked `(known after deploy)`, not `undefined`.
- A `NoEcho` parameter's value is masked at the VALUE, at the END of
  `computeStackDiff`, so both renderers and `--json` read masked copies while
  every consumer above still reads resolved ones
  ([#4049](https://github.com/go-to-k/cdkd/issues/4049)). The corpus
  (`printingSecrets`) is the resolver's two bags, the resource pass's (every
  `NoEcho` value) and the Outputs pass's own (#4043), plus the parent's corpus. A child inherits it, deleted subtrees included, for
  every resolver pass of the child and the parent's child-parameter resolver. That INHERITED corpus is LOG-ONLY
  needles over an EMPTY map (`diffPrintingSecrets`), since every resolver
  reader that decides reads the map. The one verdict reading it is the
  export-name seed (`noEchoParameterValueSeed`, #4043).
- Nested-object changes are pruned to the changed keys JOINTLY over both sides
  (`stripUnchangedValuePair`), so a key addition renders `old: {}` /
  `new: {AddedKey}`, not as a removal.
