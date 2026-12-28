---
title: Cross-stack reference internals
description: "How cdkd resolves Fn::ImportValue and Fn::GetStackOutput — the exports index, the state schema that backs it, the resolver flow, and the measured cost of each path."
unlisted: true
---

# Cross-stack reference internals

How the two cross-stack mechanisms are implemented: the exports index and its
lifecycle, the state schema that backs it, the resolver's decision flow, and
what each path costs.

For what a user sees — which intrinsic to reach for, what a refused destroy
means, and how to resolve one — see
[Use Another Stack's Outputs](cross-stack-references.md).

## Architecture

```text
┌─────────────────────────────────────────────────────────────┐
│  Source of truth: per-stack state.json                       │
│  s3://{bucket}/{prefix}/{stackName}/{region}/state.json      │
│                                                              │
│   {                                                          │
│     "version": 4,                                            │
│     "stackName": "Consumer",                                 │
│     "region": "us-east-1",                                   │
│     "resources": { ... },                                    │
│     "outputs": { "ConsumerEndpoint": "..." },                │
│     "imports": [                                             │
│       { "sourceStack": "Producer",                           │
│         "sourceRegion": "us-east-1",                         │
│         "exportName": "BucketArn" }                          │
│     ],                                                       │
│     "lastModified": 1234567890                               │
│   }                                                          │
└─────────────────────────────────────────────────────────────┘
                          ▲
                          │ (canonical, atomic per-stack writes)
                          │
┌─────────────────────────────────────────────────────────────┐
│  Derived view: per-region exports index                      │
│  s3://{bucket}/{prefix}/_index/{region}/exports.json         │
│                                                              │
│   {                                                          │
│     "indexVersion": 1,                                       │
│     "region": "us-east-1",                                   │
│     "exports": {                                             │
│       "BucketArn": {                                         │
│         "value": "arn:aws:s3:::my-bucket",                   │
│         "producerStack": "Producer",                         │
│         "producerRegion": "us-east-1"                        │
│       },                                                     │
│       "ApiKey": {                                            │
│         "value": "da2-...",                                  │
│         "producerStack": "Producer",                         │
│         "producerRegion": "us-east-1",                       │
│         "credential": true                                   │
│       }                                                      │
│     },                                                       │
│     "lastModified": 1234567890                               │
│   }                                                          │
└─────────────────────────────────────────────────────────────┘
```

### Roles

- **`state.json` (per-stack)** is the canonical source of truth for
  outputs and imports. Always written / read with optimistic locking.
  Strong-reference safety checks read from here directly.

- **`exports.json` (per-region, index)** is a derived view: a performance
  hint for `Fn::ImportValue` resolution (O(1) per lookup), rebuildable from
  state.json at any time. It also carries one masking fact:
  `credential: true` on an entry whose value holds one of the producer's
  credentials (go-to-k/cdkd#7831), judged when the entry is written (the
  producer's deploy, a rebuild, the scan arm's patch, `cdkd scrub`'s
  convergence) from the producer's record and from the credentials its
  outputs pass imported (a re-export). A consumer records a marked value as a
  log-only needle with no read of the producer's state. The field is optional;
  an entry without it is unmarked, never refused.

The asymmetry matches user priorities: deploy speed must be fast
(perf-hot via index), destroy correctness must be safe (canonical scan
without index trust).

### Two consumers of the exports index

| Caller | Trust the index? | Why |
|---|---|---|
| The resolver's `resolveImportValue` | **Yes**, with state.json fallback on miss | Deploy hot path. A MISSING entry only costs a scan; an entry nobody updates is read as current |
| `runDestroyForStack` strong-ref check | **No**, always scan state.json | Safety boundary; a stale index could let a destructive destroy through |

The index can disappear entirely without affecting cdkd's safety
guarantees, only its performance. The reverse does not hold: an entry that
outlives its producer's record is silently trusted.

### An entry leaves with its producer's record

Every path that deletes a stack's record goes through `removeStackRecord`
(`src/state/stack-record-removal.ts`): `cdkd destroy`, `cdkd state destroy`,
`cdkd state orphan`, `cdkd export`, and the rollback of a first deploy. A
destroy that fails part-way keeps its record but empties the outputs in it, so
it drops the entries too; the next deploy publishes them again.

- **The entries go first, then the record.** A kill in between leaves a
  record without entries, which an import finds by scanning.
- **The entries go once more after the record.** Another process may have
  scanned the record before it was deleted and be about to write the entry
  back. This second pass reads each file anew. It rewrites the files that held
  an entry, and the file of the stack's own region, even with nothing to drop:
  their ETag changes, and an import does not write back what it read before
  the file changed. The other files are written only when an entry is there. A
  destroy runs the first pass beside its deletes and the second beside its
  other last writes. It skips the second when the record held no outputs and
  the first pass succeeded.
- **Every region's index file is cleaned.** A command names its index file
  after its own region, not the stack's. Only the entries whose
  `producerStack` and `producerRegion` both match are dropped. A missing file
  is never created.
- **A failed removal is a warning.** For a deleted record it prints the
  `cdkd state orphan` command that finishes it; for the record a failed destroy
  kept it says to run the destroy again. `cdkd state orphan` also drops entries an older cdkd left, those
  of nested children with no record of their own included.

Some entries can still stay behind, all cleared by `cdkd state orphan <stack>`:

- The removal is killed right after it deleted the record, while another
  process is importing from it.
- The first pass could not write the index, and the removal is killed before
  the second.
- The index file is missing, and another process rebuilds it from records it
  read before the removal.
- Another process imports the export through the index file of a region that is
  not the stack's own and held no entry.
- A destroy is killed after it saved a record with the outputs emptied, and
  before it dropped the entries. Running the destroy again drops them too.

The model is `specs/tla/export-index-removal/`
([#9202](https://github.com/go-to-k/cdkd/issues/9202)).

### Export names share one namespace with output names

`state.outputs` — the bag the index is built from — is keyed by output
NAME, and an output carrying `Export:` is additionally aliased under its
export name in that same bag. The two key spaces are therefore ONE
namespace, unlike CloudFormation, where exports live in a namespace of
their own. Two consequences follow, both of them cdkd behavior a
CloudFormation user would not predict.

**An `Export.Name` equal to another published output's name is skipped.**
The template is asking cdkd to store two different values under one key.
cdkd keeps the output's own value, drops the export alias, and warns on
the producer's deploy naming both outputs. Before this the winner
depended on template ORDER, and the secret redaction, which positions
each persisted leaf by its own unresolved template value, could then
store one output's `{{resolve:...}}` reference as the other's value.

This is a **consumer-visible change, and the warning does not reach the
person who feels it**. Where the alias previously won the key, an
`Fn::ImportValue` on that name now resolves to the colliding OUTPUT's
value instead of the exporting one's — silently, on the CONSUMER's next
deploy, while the warning was printed on the PRODUCER's. It is also a
deliberate **CloudFormation-parity divergence**: CFn publishes both,
because its export namespace is separate; cdkd's exports index is derived
from the outputs bag and cannot hold two values under one key, so it
fails closed on the one it can prove is ambiguous. (The CROSS-stack
version of the same collision — a plain output in one stack shadowing an
export of the same name in another — is closed by schema v9's
`exportNames`, which narrows what the index derives from the bag to the
aliases the producer actually declared; see the v9 section in
[State Store](state-management-schema-versions.md#exportnames-which-outputs-are-exports).) Rename the export (or
the colliding output) and redeploy the producer — there is no
configuration that restores the old behavior, and the old behavior was
order-dependent anyway.

**A condition-suppressed output does NOT reserve its name.** It publishes
no value on this deploy, so an export alias may take the name and is
positioned by its own template value. Reserving names for suppressed
outputs would DROP a working export because an unrelated condition went
false — and the next producer deploy would then delete that export's
index entry, leaving the consumer with `export 'X' not found in any
stack`. An output exporting under its OWN name is not a collision either:
the alias is the same key holding the same value.

**An `Export.Name` that resolves to secret plaintext is refused.**
`Export.Name` may be an intrinsic (`Fn::Sub` / `Fn::Join`), and those
substitute dynamic references — so the resolved name can contain a
resolved secret. That name would become a KEY in `state.json` and in the
exports index, and redaction rewrites VALUES only, so nothing downstream
would ever scrub it. cdkd skips such an alias and warns with the name
masked. "Contains" means as a reader sees it: the name is also tested with
invisible characters and combining marks removed and with compatibility
characters (full-width, superscript, ligature) folded by Unicode NFKC, so a
secret spelled that way is refused too, and its name withheld from the
warning. Cross-script look-alikes (Cyrillic small a, `U+0430`, standing
for a Latin `a`) are not folded, nor is a secret with a Hangul jamo at
either edge, or ending in an open Hangul syllable, whose other letters are
spelled in compatibility characters (the edge can recompose with its
neighbour in the name).

**An `Export.Name` holding a `NoEcho: true` parameter's value is refused the
same way** ([#4043](https://github.com/go-to-k/cdkd/issues/4043)). The alias
is not published to `state.outputs`, `exportNames` or the exports index. The
deploy warns with the name masked, or withheld when its only hit is a spelling
the Unicode folding above finds. The next deploy that re-resolves the outputs
drops an alias an earlier deploy published. A consumer's `Fn::ImportValue` on that
name stops resolving. CloudFormation publishes such a name, so this is a
deliberate divergence, the same one the secret refusal takes.

- **Which values count.** Every `NoEcho` parameter value of the stack counts,
  whether or not an output reads it, both as bound and as the operator wrote
  it (a `Number` given as `0x1F2A` binds as `7978`). For an
  `AWS::SSM::Parameter::Value<...>` parameter only the looked-up value counts,
  not the SSM parameter name it is given (nor a supplied name cdkd binds
  without a lookup). In a nested child, so does a parent's
  `NoEcho` value that one of the child's parameters carries. Every
  `Export.Name` is resolved before any alias is decided, so declaration order
  does not matter.
- **When a name is refused.** An `Export.Name` intrinsic that reads a
  `NoEcho` parameter (a `Ref`, an `Fn::Sub` variable, or an `Fn::Join` /
  `Fn::Select` / other intrinsic over one, at any depth) is refused whatever
  the value's length ([#4657](https://github.com/go-to-k/cdkd/issues/4657)),
  and the warning names the output and the parameter. An `Fn::If` reads only
  the branch its condition selects. Otherwise the name is refused when it
  equals the value. It is also refused when it contains the value and the
  value is 4 or more characters long. The same holds for a piece of the value that an
  `Fn::Split` over it produced, and in a nested child for an element of a list
  parameter split out of it
  ([#4049](https://github.com/go-to-k/cdkd/issues/4049)), so a name built
  from `Fn::Select` over that split is refused too. The Unicode folding above
  applies.
- **What is still published:**
  - a value that is not this stack's own `NoEcho` value, such as another
    stack's value read through `Fn::ImportValue`;
  - a piece or an `Fn::Base64` encoding of the value that a resource or a
    nested stack computes and an attribute or output then echoes into the
    name;
  - in a nested stack, a parent's `NoEcho` value that reached a child
    parameter through an attribute rather than a `Ref` (`cdkd diff` refuses
    this alias, so its preview differs from the deploy);
  - a 1-3 character value, `Fn::Split` piece or list element inside a longer
    name that does not read the parameter: a literal name, or one reaching
    the value through an attribute or another stack;
  - on a deploy with no resource change that keeps the previous outputs whole
    because an output failed to resolve, the aliases that bag already holds.
    When it instead carries a failed output's alias forward from the previous
    record, the alias is decided again and a refused one is dropped
    ([#4657](https://github.com/go-to-k/cdkd/issues/4657)).
- **Preview.** `cdkd diff` previews the same verdict, so a refused alias is
  not shown as an addition. An alias an earlier deploy published under a name
  now refused shows as a removal with its name withheld. So does any stale
  alias the template no longer accounts for while some declared `Export.Name`
  reads a `NoEcho` parameter or custom-resource attribute in any `Fn::If`
  branch, since one published
  before the value rotated, or under another verdict, spells a value the diff
  does not know
  ([#4723](https://github.com/go-to-k/cdkd/issues/4723)).
- **The warning** says when the name was refused only because it contains a
  `NoEcho` value, since that can be a coincidence: an export named
  `prod-VpcId` is refused when some `NoEcho` parameter is `prod`. Rename the
  export or change the value.

An alias published before this refusal keeps the value in earlier versions of
`state.json` and of the exports index, because the bucket is versioned.
Rotate the value.

**Two outputs sharing ONE `Export.Name`** (with no output of that name) is
NOT guarded, deliberately. Both bags stay consistent there — one iteration
writes the value and its source together — so it is not the corruption
above; the later output simply wins the key, where CloudFormation would
reject the template outright. cdkd is not a template validator and a
warning here would fire on a shape that cannot reach a real CFn deploy,
so it is documented rather than diagnosed.

`cdkd scrub` applies the same collision rule to the source it rebuilds
from the template, with two deliberate differences, both forced by what it
can know about state an EARLIER binary wrote:

- It drops the position source for the colliding key entirely, rather than
  letting the owning output keep it. The alias may have WON that key, so
  "the owner's template value positions it" is an assumption that is wrong
  exactly when the state is corrupted — the case scrub exists for. The key
  is redacted by value match instead. That is exact unless two DISTINCT
  secrets resolve to the same value, in which case the key can end up
  holding a reference naming the other one: a smaller blast radius than
  the alternative (one key, and only when two secrets coincide) but the
  same kind of error, so it is stated rather than glossed.
- It tests collisions against every DECLARED output name, ignoring
  conditions, and resolves an intrinsic `Export.Name` best-effort for that
  test alone. Scrub re-evaluates conditions best-effort from template
  defaults (it takes no parameters) and assumes false on failure, so
  trusting them would let it miss a collision the deploy really made — and
  a missed collision writes a wrong-secret reference, while an
  over-approximated one costs a spurious warning and one key redacted by
  value instead of by position.
- If an intrinsic `Export.Name` does not fully resolve, scrub redacts that
  stack's outputs by value match ENTIRELY and warns. "Not fully" covers
  three shapes, not just a throw: a resolution error, a non-string result,
  and — the common one — a returned string that still contains an
  unsubstituted `${Placeholder}`, because `Fn::Sub` warns and keeps the
  placeholder rather than throwing, and scrub takes no parameters. In all
  three the deploy keyed state under a name this run cannot reproduce, and
  that name could be any output's, so there is no single key to distrust. A
  name that resolves to a DIFFERENT but complete string than the deploy
  produced remains undetectable and is a known residual.

`cdkd diff` previews this same bag through `src/analyzer/outputs-diff.ts`,
the fourth writer of the key space, and it has to agree ROW BY ROW: an
alias the preview publishes and the deploy refuses (or the reverse) is a
phantom change on every run and `cdkd diff --fail` red forever. Two rows
are worth naming because they read as inconsistent otherwise. A LITERAL
`Export.Name` spelled as a `{{resolve:...}}` token is PUBLISHED by both in a
stack that resolves no secret — the deploy never substitutes a string name,
so the key holds the expression, which is what state stores anyway. (In a
stack that DOES resolve one, such a name takes the second row's branch
instead; the two rows overlap there, and the second one decides.) And a
LITERAL name in a
stack that resolves a secret makes `cdkd diff` omit its Outputs section
entirely for that run — but only while state does NOT already hold the
alias key. The deploy refuses such a name only when it contains, or renders, the
resolved plaintext, which the preview never resolves, so with no stored
verdict it declines to guess rather than print a row whose key may hold
that plaintext; the omission is reported as the usual could-not-resolve
notice, and the alias key is recorded so that notice does not fire on the
alias alone. State HOLDING the key is the verdict: a previous deploy
already evaluated the same literal name and published, so the preview
publishes that key with today's value and the section renders.

**A state KEY that already holds plaintext cannot be scrubbed.** State
written by a pre-fix binary can carry `state.outputs["pre-<secret>"]`, and
every redaction pass rewrites values only. `cdkd scrub` REPORTS such a key
(and `--fail` exits 1 on it — under `--dry-run` as part of the standing CI
gate, and on a REAL run too, since that is the one finding class a real run
cannot fix) but never rewrites it: the key is
the export name consumers resolve by, so renaming it would silently retire
a live export. The remedy is a template change — give the output a
non-secret `Export.Name` and redeploy, which replaces `state.outputs` and
the exports index wholesale — plus rotating the exposed secret. Such a
finding is counted and reported SEPARATELY from the stacks scrub actually
rewrote, so the summary never claims to have removed a value it could not
reach. Reporting is bounded the same way cdkd's substring redaction is: a
secret of three characters or fewer is matched only as a whole key, since
an unbounded scan over so short a value flags unrelated keys and fails the
CI gate everywhere.

CDK's AUTO-generated export names cannot collide — they are of the form
`StackName:ExportsOutputRefResourceABC123` and a `:` is not legal in a
logical id — but `Stack.exportValue(value, { name })` takes a
caller-chosen name, so a CDK app can produce this shape just as a
hand-written template can.

---

## State schema v4

[`src/types/state.ts`](https://github.com/go-to-k/cdkd/blob/main/src/types/state.ts) bumps the schema from
v3 to v4 to add the optional `imports?` field:

```typescript
export interface StackState {
  version: 1 | 2 | 3 | 4;
  stackName: string;
  region?: string;
  resources: Record<string, ResourceState>;
  outputs: Record<string, unknown>;
  imports?: StateImportEntry[];   // NEW in v4
  lastModified: number;
}

export interface StateImportEntry {
  sourceStack: string;
  sourceRegion: string;
  exportName: string;
}
```

### Migration: v3 → v4

| Reader → State | Behavior |
|---|---|
| v4 cdkd → v3 state | `imports` is undefined → treated as empty. Works transparently. |
| v4 cdkd → v4 state | Full v4 semantics. |
| v3 cdkd → v3 state | Unchanged. |
| v3 cdkd → v4 state | `Upgrade cdkd` error (matches every prior schema bump). |

Migration is **fully transparent for forward upgrades**: the next
deploy of a stack rewrites it as v4 automatically.

### Gradual strong-reference activation

A consumer deployed under v3 has no `imports[]` field. After upgrading
to v4 cdkd:

1. Producer destroy attempts before the consumer is re-deployed see
   no `imports[]` for that consumer → strong-ref check finds nothing
   → producer destroy proceeds (= the previous behavior, no regression).
2. Once the consumer is re-deployed under v4, its `imports[]` is
   populated. A diff-clean deploy counts: the no-change save fires
   whenever the deploy resolved a cross-stack read (`Fn::ImportValue` or
   `Fn::GetStackOutput`) the record does not list. A nested child's record
   is reached only by a deploy that runs the child, since a parent skips an
   unchanged nested-stack row.
3. Subsequent producer destroy attempts correctly refuse.

This means the enforcement activates **gradually as consumers are
re-deployed**, with no explicit migration step from the user.

### `cdkd import` records the same reads

`cdkd import` resolves the imported resources' properties and the template's
Outputs with the same recording bags a deploy uses, so the record it writes
lists every `Fn::ImportValue` (and `Fn::GetStackOutput`) it resolved. The
names are redacted the way a deploy's are. An import into an existing record,
a `--force` rebuild and a nested child's re-import included, keeps the reads
that record already held and adds this run's, never dropping one: a read the
template no longer makes stays until the next successful deploy replaces the
list, the fail-closed direction of every non-final save. In the Outputs, and
in a resource whose properties failed to resolve, each `Fn::ImportValue` /
`Fn::GetStackOutput` is resolved on its own, so a read sitting next to a
reference to an unimported resource is still recorded; an `Fn::If` branch whose
condition is known false is not read. A record an older binary imported without them is repaired by the
consumer's next deploy, as in step 2 above.

The import also records the stack's own Outputs, as a deploy does. It resolves
the template's Outputs against the imported resources through the deploy's
outputs pass, so its export-name refusals (a name built from a secret or a
`NoEcho` parameter, an alias colliding with an output name) apply unchanged.
The record gets `outputs` and `exportNames`, and the exports index gets the
stack's exports after the state is saved. An import into an existing record
keeps a stored output the pass did not resolve, and one the template no longer
produces: the next deploy removes it, refusing first while a consumer imports
it. When the record ends with an empty `outputs` bag and the import cannot be
sure the stack exports nothing, the record leaves `exportNames` out (the export
set is unknown) and a destroy of the stack scans for consumers. That happens
when:

- the outputs pass could not run;
- a declared export did not resolve and the record does not carry it;
- an export is suppressed by a condition that reads a parameter, which an
  import binds only from its `Default`;
- the deployed CloudFormation template still declares an export.

A non-empty `outputs` bag makes the destroy scan anyway. The exports index gets
the stack's entries as the record holds them, so an empty bag retires them.

A migration runs the same pass over each nested child's record
([#9198](https://github.com/go-to-k/cdkd/issues/9198)). The child's
parameters are the values the parent's record holds for the nested-stack row's
`Parameters`, as a deploy passes them; one the parent passes as a secret, a
masked value or an unresolved intrinsic stays unbound and loses its `Default`,
so the child's pass fails (no outputs, export set unknown) instead of taking
the `Default`. A stack whose Outputs read a nested stack's (`Fn::GetAtt
[<child>, Outputs.<key>]`, CDK's export of a nested resource another stack
references) runs its pass after the children's records are written, over their
plain outputs, and is saved again; an output it reads that is masked or names
a secret is left out, which leaves the export set unknown.

A migration under another name than CloudFormation's (`cdkd import <name>
--migrate-from-cloudformation <cfn-name>`) cannot move a read already recorded
under `<cfn-name>` (or `<cfn-name>~<logicalId>`): no record carries that name
afterwards, so a destroy of `<name>` is not refused for an `Fn::ImportValue`
until the consumer deploys again and records the new name
([#9199](https://github.com/go-to-k/cdkd/issues/9199)). Before the prompt, the
import lists every cdkd record and warns about each whose `imports[]` (or,
in a second warning, only `outputReads[]`) names `<cfn-name>` in this region,
naming the top-level stack to `cdkd deploy`. It warns rather than refuses: the
consumer can only record the new name once the migrated record exists.

### A FAILED consumer deploy used to leave the same hole

Until 2026-08-20 the gap above had a second, permanent instance. Only the
terminal SUCCESS save persisted the imports this session recorded. Every other
save in the deploy engine wrote the PRE-deploy `imports[]` / `outputReads[]`
snapshot beside the POST-deploy resource records -- the diff-clean no-change
save, the per-resource partial save, the pre-rollback save, the two
post-rollback saves (primary and ETag retry) and
`persistStateAfterOutputFailure`, which looked like a success save because
provisioning WAS clean, yet writes a rollback journal segment and rethrows.

So a consumer deploy that ADDED an `Fn::ImportValue` and then failed persisted
the consumer's new resources while recording no import for them. The producer's
strong-ref pre-flight (`findActiveImportConsumers`) then found nothing and
`cdkd destroy '<producer>'` proceeded -- deleting a producer whose consumer was
live and importing from it. Unlike the v3-to-v4 case above this never healed on
its own, because nothing re-recorded the import until the consumer's next
SUCCESSFUL deploy.

Every save except the terminal success one now UNIONS this session's recorded
reads with the snapshot; only that one replaces the list wholesale. The
enumeration above is history, not a maintained list: it drifted twice while
this lane was open (once undercounting the saves, once overcounting the
post-rollback ones), so the live rule is enforced by
`tests/unit/deployment/deploy-engine-cross-stack-read-writers.test.ts`, which
scans the engine (`deploy-engine.ts` and `deploy-engine/*.ts`) for direct `imports:` / `outputReads:` writes and
fails on any that is not allow-listed. Two kinds are: the success-path save,
and — since issue [#3289](https://github.com/go-to-k/cdkd/issues/3289) — the
REDACTION that rewrites the template-derived names inside entries that already
exist, which cannot drop an entry or erase a producer region. A union never
drops, so a stack that stops reading cross-stack keeps a stale entry until its
next successful deploy -- refusing a destroy that would in fact be safe. That
direction is deliberate: a refusal names the consumer and is overridable, while
the other direction deletes a producer out from under a live consumer.

`state.outputReads[]` (`Fn::GetStackOutput`, v8) is unioned by the same rule,
though it is informational and never destroy-blocking -- see the section above.

---

## Resolver flow: `Fn::ImportValue`

```text
resolveImportValue(exportName):
  if exportIndex:
    entry = await exportIndex.lookup(exportName)
    if entry is from ANOTHER region:                   ← cross-region only
      read every consumer-region record (any stack name)
      if one exports exportName: entry = its export
      else if a read failed: entry = none              ← scan decides
      else if cfnFallback and CFn exports it here: return that
    if entry and entry.producerStack != context.stackName:
      recordImport(exportName, entry.producerStack, entry.producerRegion)
      if entry.credential:                             ← #7831, no read
        record entry.value's leaves as log-only needles
      return reresolve(entry.value, entry.producerRegion)  ← O(1) hot path
             // reresolve also judges a producer state it holds or reads
             // anyway (scan arm, the #4819 physical-id read)
    // else fall through to scan (cache miss or self-ref)

  allStacks = await stateBackend.listStacks()          ← O(N) cold path
  for ref in allStacks, consumer-region records first:
    if ref.stackName == context.stackName: continue
    state = await stateBackend.getState(ref.stackName, ref.region)
    if state.outputs[exportName]:
      if ref is in ANOTHER region:
        if cfnFallback and CFn exports it here: return that
        if a consumer-region read failed: throw         ← never the other region's
      value = state.outputs[exportName]
      if exportIndex:
        exportIndex.patchEntry(exportName, ...)        ← write-through
      recordImport(exportName, ref.stackName, ref.region)
      return reresolve(value, ref.region)

  if cfnFallback:                                      ← CFn fallback (default on)
    export = await cloudformation.ListExports().find(exportName)
    if export:
      recordImport(exportName, stackNameOf(export.ExportingStackId), region)
      return export.value        ← WEAK reference: recorded, but
                                   NOT re-resolved (see below)

  throw "export not found"
```

### Same region first

A producer in the consumer's own region wins over an export of the same name
in another region, whatever the two stacks are called, as CloudFormation
scopes an export to its region
([#5176](https://github.com/go-to-k/cdkd/issues/5176),
[#9249](https://github.com/go-to-k/cdkd/issues/9249)). The run's one index is
keyed by export name, so a later deploy's entry replaces an earlier one's
from another region. A cross-region index entry therefore makes the consumer
list the bucket and read its own region's records, on each such resolution; a
same-region entry, which is every single-region app's case, costs nothing. A
CloudFormation export in the consumer's region also outranks another region's
cdkd export, and a consumer-region record that cannot be read refuses the
import rather than take the other region's value.
With no producer in its own region, a cross-region import still resolves as
before, in the producer's region. The index-miss scan reads the consumer's
region (and region-less legacy records) first, so it reads the same records in
a different order. `cdkd local --from-state` applies the same preference.

### `reresolve` — a redacted secret is resolved before the consumer sees it

A secret-bearing output is PERSISTED as its unresolved
`{{resolve:secretsmanager:...}}` expression (the GHSA-p5qg-v9gv-hc7w
fix), so what the index / `state.outputs` hands back for such
an export is the expression, not the value. Returning it verbatim made
the consumer stack ship the literal token to AWS as a property value, so
the three cross-stack reads the intrinsic resolver owns — `Fn::ImportValue`'s
index arm and its state-scan arm, and `Fn::GetStackOutput` — now run the value
back through dynamic-reference resolution first:

- **Resolved in the PRODUCER's region** (`entry.producerRegion` / the
  state ref's region / `Fn::GetStackOutput`'s `Region`). A Secrets
  Manager secret or an SSM parameter of the same NAME in two regions is
  two independent values, so only the producer's region reproduces what
  the producer exported. **One case does fall back to a guess**: a
  pre-v2 state record carries no `region`, so the index-miss scan reads
  it as the consumer's own region (itself defaulted from `AWS_REGION`,
  then `us-east-1`). That is the same region the state READ used, so the
  re-resolution cannot disagree with the record it was handed — but if
  the producer really lived elsewhere the lookup asks the wrong region
  and fails loudly (or resolves a same-named secret in the consumer's
  region). Every record written since schema v2 carries its region.
- **Under the consumer's credentials**, which are the producer's too:
  the exports index and the state bucket are account-scoped, so a
  producer cdkd can see on this path is in the same account.
- **The consumer's own state stays redacted.** The resolved plaintext is
  recorded as a secret for the deploy's redaction pass, so the
  consumer's `state.json` stores the same expression the producer's
  does.
- **`cdkd diff` still compares expression-vs-expression** — the
  comparison path leaves secret references unresolved, so no value is
  fetched or printed there.
- **The CloudFormation fallbacks are NOT re-resolved** (`ListExports`
  for `Fn::ImportValue`, `DescribeStacks` outputs for
  `Fn::GetStackOutput`). Those values never passed through cdkd's
  redaction, so a token there is a literal the producer chose to
  publish, and resolving it would diverge from what a CloudFormation
  consumer of the same export receives.
- **Cross-account `Fn::GetStackOutput` REFUSES** a redacted value rather
  than resolving it — see the cross-account section below.

`recordImport` pushes a `StateImportEntry` into the resolver context's
`recordedImports` bag — the DeployEngine reads this after resource
provisioning and persists it to `state.imports`.

#### A REDACTION MASK is not re-resolvable, and only ONE run can bridge it

The re-resolution above works because a secret-bearing output persists
its EXPRESSION, which names
a value cdkd can fetch again. A `NoEcho` custom resource's `Data` has no
expression — the handler minted the value — so an output carrying one persists
the literal mask `***` instead, and there is nothing to re-resolve. Since state
schema `version: 11` the same holds for an output a `NoEcho: true` template
parameter serves: it persists `***`, and the rules below apply to it alike.

All three cross-stack reads land on that mask, plus a nested stack's
`Fn::GetAtt [<Child>, 'Outputs.<Key>']`, which reads the child's persisted
outputs the same way. cdkd bridges exactly the case where the plaintext still
exists:

- **Same run → the real value.** While the producer was deployed by the SAME
  cdkd process — a nested-stack child, or another stack in the same
  `cdkd deploy --all` — the plaintext behind the mask is still in memory, keyed
  by `(producer stack, region, output key)`, and the consumer is given it. The
  consumer then records it as a mask-only needle in its OWN bag, so its
  `state.json` stores `***` too. Nothing is keyed by the bare value: keyed that
  way, one stack's answer would be served to another stack's identically
  spelled read.
- **Any other run → REFUSED.** A consumer deploy whose producer was deployed
  earlier reads the mask and cdkd fails that resource rather than writing `***`
  to the live resource.
- **Re-deploying the producer alone does not help.** It re-masks the value on
  the way into its own state, so the consumer's next run reads the mask again.
  Deploy producer and consumer in ONE run with the producer's custom resource
  actually running (force it to update), or stop marking that response
  `NoEcho`. For a `NoEcho` parameter's output, deploying the two stacks in one
  run is enough: the producer resolves the parameter on every deploy.

The values themselves are still delivered to AWS in the clear on the runs that
succeed; only what cdkd writes down changes. See
[State Store](state-management-secrets.md#custom-resource-responses-marked-noecho).

### `Fn::GetStackOutput` does NOT recordImport — it records to a separate bag

Weak-reference by design. The producer stays deletable independently;
recording the consumer's reference into `recordedImports` would defeat
that (and `state.imports` IS the destroy-time refusal source). However,
schema v8 adds a SEPARATE
`recordedOutputReads` bag that the resolver pushes into on every
successful **same-account** `Fn::GetStackOutput` resolution. The
DeployEngine persists this bag to `state.outputReads` at save time.

`state.outputReads` is **informational only** — used by
`findDownstreamConsumers` to name `Fn::GetStackOutput` consumers in
the `--recreate-via-cc-api` / `--recreate-via-sdk-provider` warn
block. There is NO destroy-time refusal for these references; the
producer remains deletable independently, matching the v1 weak-ref
contract. Cross-account `RoleArn`-based reads do NOT push entries
into `state.outputReads` in v8 (deferred to a future schema bump
alongside a `sourceAccountId` field).

### Cross-account `Fn::GetStackOutput` (`RoleArn` argument)

`Fn::GetStackOutput` accepts an optional `RoleArn` to read outputs from
a producer stack in a sibling AWS account — the canonical multi-account
pattern (shared-services account exporting platform outputs consumed by
workload accounts).

```json
{
  "Fn::GetStackOutput": {
    "StackName": "PlatformVpc",
    "OutputName": "SharedVpcId",
    "Region": "us-east-1",
    "RoleArn": "arn:aws:iam::111122223333:role/cdkd-state-reader"
  }
}
```

When `RoleArn` is set, cdkd's resolver:

1. **Parses the role ARN** for the producer's account id via
   [`parseIamRoleArn`](https://github.com/go-to-k/cdkd/blob/main/src/utils/role-arn.ts). The regex accepts every
   published AWS partition (`aws`, `aws-us-gov`, `aws-cn`, `aws-iso`,
   `aws-iso-b`, `aws-iso-e`, `aws-iso-f`, `aws-eusc` — matched loosely as
   `aws[a-z0-9-]*`, so a partition added upstream needs no code change here)
   and role-name path shapes including service-linked roles.
   Malformed ARNs / IAM user ARNs / non-12-digit account ids are rejected
   up front with a clear error.
2. **Calls `sts:AssumeRole`** via
   [`assumeRoleForCrossAccountStateRead`](https://github.com/go-to-k/cdkd/blob/main/src/utils/role-arn.ts).
   Credentials are cached per RoleArn (and per source identity, #3588)
   for the deploy lifetime, so a
   stack with many `Fn::GetStackOutput` sites against the same producer
   pays exactly one STS hop. Concurrent first-time callers collapse to
   the same in-flight promise.
3. **Derives the producer's state bucket name** as
   `cdkd-state-{producerAccountId}` (the canonical region-free
   convention since v0.10.0) via
   [`resolveCrossAccountStateBucket`](https://github.com/go-to-k/cdkd/blob/main/src/utils/aws-region-resolver.ts).
   The bucket's actual region is auto-detected via
   `s3:GetBucketLocation` using the assumed credentials.
4. **Reads the producer's state** through a fresh, ephemeral
   `S3StateBackend` pointed at the producer's bucket with the assumed
   credentials. Reuses the full state-parsing + schema-version-tolerance
   machinery (legacy v1 keys, migration warnings, region key layout).
5. **Returns the requested output value**.

#### Constraints

- **`RoleArn` must be a LITERAL string in the template.** `Ref` /
  `Fn::GetAtt` / `Fn::Sub` chains are intentionally rejected at the
  resolver layer: the context isn't guaranteed to have the producer's
  account id available at intrinsic-resolution time, and a typo'd role
  lookup is far worse than a clear template-author-time error. Inline
  the ARN. The one exception is the reference CDK generates, described
  after this list.
- **Producer must be on the canonical region-free bucket layout**
  (`cdkd-state-{accountId}`). Legacy region-suffixed buckets
  (`cdkd-state-{accountId}-{region}`) are not consulted on the
  cross-account read path because account-wide `s3:ListAllMyBuckets` in
  the assumed role would be required to disambiguate, for no
  real-world benefit on long-since-migrated accounts.
- **Assumed credentials are scoped to the state read.** The consumer's
  normal provisioning credentials are untouched — unlike the CLI-wide
  `--role-arn` flag, which publishes its assumed credentials to
  `awsClientDefaults()` as an explicit `credentials` value that every
  later SDK client under `src/**` receives (and, for the subprocesses
  that helper cannot reach, into the `AWS_*` env vars). Cross-account
  `Fn::GetStackOutput` is a narrow read-only operation, and the
  spread-defaults-first order is what keeps this client's own explicit
  credentials winning over that publication.

#### The cross-account reference CDK generates

For a producer in another account, aws-cdk-lib writes the consumer's
`RoleArn` as
`{"Fn::Join":["",["arn:",{"Ref":"AWS::Partition"},":iam::<producer>:role/<name>"]]}`
(a literal ARN under `@aws-cdk/core:enablePartitionLiterals`), and adds that
role to the producer stack. The role trusts only the consumer account's
CloudFormation execution role, so cdkd cannot assume it. cdkd recognizes the
reference when BOTH hold:

| Check | Holds when |
| --- | --- |
| Shape | The `RoleArn` is a literal role ARN, or exactly the `Fn::Join` above |
| Producer | The producer stack in the same cloud assembly (by name, account and region) declares an `AWS::IAM::Role` with that `RoleName`, trusting only CloudFormation execution roles |

It then assumes the producer stack artifact's CDK lookup role
(`lookupRole.arn`, its partition taken from the producer region) instead, and
reads the state as in steps 2 to 5 above. The secret refusal and the
weak-reference semantics below apply unchanged. Only `cdkd deploy` and
`cdkd diff` recognize it; they hold the cloud assembly, and the check runs
only for a reference that carries a `RoleArn`.

The lookup role must trust the identity running cdkd: bootstrap the producer
account with `cdk bootstrap --trust-for-lookup <consumer-account>` (or
`--trust`). When the producer artifact names no lookup role, or the
`sts:AssumeRole` or the state read is denied, cdkd refuses the reference and
names that remedy and the other: a `cdk.Fn.getStackOutput()` whose role is set
up as under [IAM permissions](#iam-permissions). It never falls back to its own
credentials. For a top-level stack's resource that every deploy resolves (no
`Condition`, no enclosing `Fn::If`), `cdkd deploy` refuses what it can tell
without credentials (no producer stack in the assembly for the `Fn::Join`
form, or no lookup role) before anything is published or provisioned. A
reference anywhere else, a nested stack's included, is refused when it is
resolved.

A reference that matches the shape but not the producer check (a role you
wrote) keeps the literal-string rule under Constraints: a literal ARN is assumed as written, and the
`Fn::Join` form is rejected.

#### IAM permissions

The assumed role in the producer account needs:

- `s3:GetBucketLocation` on the producer's state bucket.
- `s3:GetObject` on `cdkd/{stackName}/{region}/state.json` keys for any
  stack the consumer references.

A minimal producer-side policy:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": "s3:GetBucketLocation",
      "Resource": "arn:aws:s3:::cdkd-state-111122223333"
    },
    {
      "Effect": "Allow",
      "Action": "s3:GetObject",
      "Resource": "arn:aws:s3:::cdkd-state-111122223333/cdkd/*"
    }
  ]
}
```

The role's trust policy must allow whichever principal the consumer-side cdkd
run is issuing calls as, to `sts:AssumeRole`. Standard cross-account
trust-policy setup applies, with one thing to get right: that principal is the
`--role-arn` / `CDKD_ROLE_ARN` role when the consumer run passes one, and the
consumer account's own principal (or a specific consumer role) otherwise. This
hop is built from the active `AwsClients`' credential configuration on top of
`awsClientDefaults()`, like every other client, so it inherits the assumed role
rather than the profile that answered the original `AssumeRole` (a library
caller's explicit `AwsClientConfig.credentials` outranks both, and the assumed
credentials are cached per role AND per that source identity). A trust policy still naming the profile's principal fails here
with `AccessDenied`.

#### A redacted secret output is refused, not resolved

When the requested output is stored as a `{{resolve:...}}` expression (what cdkd
persists for a secret-bearing output), the same-account path re-resolves
it before handing it to the consumer — but the cross-account path
REFUSES with an `IntrinsicResolutionRefusalError` naming the output and
the `RoleArn`. The expression names a secret in the PRODUCER's account,
and the only credentials available for a lookup are the consumer's, so
resolving would silently answer from a same-named secret in the WRONG
account. (The assumed role is scoped to the state read and carries no
promise of `secretsmanager:GetSecretValue` / `ssm:GetParameter`;
widening it is a permission-model change, not a silent fallback.)

Workaround: export a non-secret value — typically the secret's ARN —
and resolve it inside the consumer stack, or reference the producer
from within its own account.

#### Strong-reference semantics

`Fn::GetStackOutput` is a weak reference, including in the
cross-account case. A `cdkd destroy` against the producer succeeds even
while a consumer in another account holds an outstanding reference —
the next consumer deploy will surface the broken reference. This
matches CFn's behavior for cross-account references (no shared
ListExports across accounts; no strong-reference protection).

#### What's not supported (yet)

- A cross-account integration test (`tests/integration/cross-stack-cross-account/`)
  is gated by `CDKD_INTEG_CROSS_ACCOUNT=1` + `CDKD_PRODUCER_ACCOUNT_ID=<id>` +
  `CDKD_PRODUCER_ROLE_ARN=<arn>` env vars and ships in a follow-up.
- `Fn::ImportValue` does NOT accept a `RoleArn` argument. Cross-account
  strong references are not a CFn-supported pattern — CFn's
  `Fn::ImportValue` is same-account only — so cdkd does not extend
  beyond that. Use `Fn::GetStackOutput` with `RoleArn` for cross-account
  reads.

---

## Exports index lifecycle

Implemented in [`src/state/export-index-store.ts`](https://github.com/go-to-k/cdkd/blob/main/src/state/export-index-store.ts).

### Cross-region state bucket

The index store tolerates a state bucket that lives in a different AWS
region from the CLI's base region. Before its first S3 read or write it
resolves the bucket's actual region via `GetBucketLocation` (cached
process-wide, shared with the state backend's / lock manager's resolution)
and, if it differs from the supplied client's region, builds a private
replacement S3 client for the bucket's region — reusing the caller's
credentials and leaving the shared client untouched. Without this, every index write /
remove against a cross-region bucket hit S3's 301 PermanentRedirect
(`Exports index ... failed (non-retryable): ... must be addressed using
the specified endpoint`) — non-fatal (the canonical `state.json` was
unaffected and the index self-heals), so the index was silently never
maintained cross-region. This mirrors the same region resolution
`S3StateBackend` and `LockManager` already perform.

### Triggers

| Operation | Trigger | Cost |
|---|---|---|
| Initial build | First `lookup()` call after the index file is absent (404) | 1 `listStacks` + N parallel `getState`, persisted as 1 PUT |
| Patch on miss | `lookup()` miss → fallback scan succeeds → patches single entry | 1 PUT |
| Update for stack | After successful deploy save — including a no-resource-diff deploy whose only change is an added/removed Output, so a producer that gains an export because a downstream stack started referencing it still publishes it | 1 PUT (read-modify-write with If-Match) |
| Remove for stack | Before and after the delete of its record; also after a destroy that failed part-way | Per index file 1 GET (once per command) and, when it held an entry, 1 PUT; then, for a stack with outputs, 1 GET, and 1 PUT for the files that held an entry and the stack's own region's. 1 LIST per command |
| Rebuild on corruption | Index file JSON parse fails | Same as initial build |

There is **no periodic rebuild, defrag, or vacuum**. The only events
that trigger a full rebuild are the absence or corruption of the
index file — both essentially one-time events.

### Concurrency: optimistic locking

Two concurrent deploys (`--stack-concurrency > 1`) might both attempt
to write the index after their respective state saves. Each writer
uses `S3 PutObject` with `If-Match` against the etag observed at
read-time:

1. Reader A: GET → etag=X
2. Reader B: GET → etag=X
3. A: PutObject IfMatch=X → etag=Y, succeeds
4. B: PutObject IfMatch=X → **412 Precondition Failed**
5. B: re-reads (etag=Y), applies its update, PutObject IfMatch=Y → etag=Z

Up to 5 retries with exponential backoff. After exhaustion the writer
logs a warning and continues — the canonical `state.json` is
unaffected. A missing entry heals on the next `lookup()` miss-and-patch; an
old value stays until that stack's next deploy that changes something in it.

### Failure modes

| Failure | Effect | Recovery |
|---|---|---|
| Index file absent | `lookup()` 404 | Auto-rebuild on first access |
| Index file corrupt (JSON parse) | `lookup()` errors | Auto-rebuild on first access |
| Index stale (post-deploy update failed) | A missing entry costs a scan; an old value is returned as current. The deploy warns | A missing entry is patched by the scan. An old value stays until that stack's next deploy that changes something in it |
| Entry whose producer has no record (left by an older cdkd, or by a removal that failed) | `lookup()` returns the old value | `cdkd state orphan <stack>` |
| Index drift from out-of-band edit (`aws s3 cp` against `state.json` directly) | `lookup()` may return stale value | Next deploy of any affected stack repopulates correctly |
| Producer record whose `outputs` map or `exportNames` list cannot be read | That producer contributes NO exports; every other producer in the region is indexed as usual, and a warning names the record | Repair or remove the record, then redeploy that stack |

The drift case (out-of-band edits) is an accepted limitation;
production cdkd usage does not modify `state.json` directly.

### An unreadable producer record contributes nothing, and says so

A state record is an unchecked cast, so a hand-edited or truncated one can
hold a string, a list, a number, a boolean or `null` where the `outputs` map
belongs — and `Object.entries` walks a string as readily as a map. Enumerating
a six-character value would publish **six fabricated exports**, keyed `"0"` …
`"5"` and valued with the record's own characters, into the region-wide
`exports.json` that every stack's `Fn::ImportValue` resolves against. The same
holds for a non-array `exportNames`.

The rebuild therefore fails **closed** for such a record: it publishes nothing
from it and carries on with the other producers. Refusing the rebuild outright
would take every stack's `Fn::ImportValue` resolution in the region down over
one damaged file, and the index is best-effort by design.

Contributing nothing is indistinguishable from a stack that genuinely exports
nothing, so the drop is never silent — a warning names the producer stack and
region. Without it the only symptom would be an `Fn::ImportValue` failing
later in a **different** stack, naming the consumer rather than the record that
is actually broken.

The record itself is left exactly as stored. The commands that would otherwise
rewrite the `outputs` map — `cdkd deploy`, `cdkd orphan`, `cdkd import` and
`cdkd scrub` — refuse it by name instead, and so does `cdkd destroy`, which
would otherwise delete the record on the strength of it (see
[`cdkd scrub`](cli-scrub.md#exit-codes)), so the evidence survives for whoever
repairs it. A non-array `exportNames` is refused by none of them: it reads as an
empty export set, which costs the bindings that field carried and nothing else.

### `Fn::GetStackOutput` refuses such a producer; `Fn::ImportValue` never reached it

The two intrinsics fail differently here, and the asymmetry is the point.

`Fn::ImportValue` binds through the export-set predicate above, which answers
"this record exports nothing" for an unreadable bag — so the reference simply
does not resolve, exactly as it would against a producer that publishes no such
name.

`Fn::GetStackOutput` consults no such predicate. It asks the producer's bag
directly, and `Object.hasOwn("abcdef", "0")` is **true**, so an
`OutputName: "0"` against a six-character record used to resolve the single
character `a` — a value the deploy then sent to AWS as a live resource's
property — while the "output not found" error beside it listed `0, 1, 2, 3, 4,
5` back to the operator as the producer's available outputs. It now **refuses
the reference**, naming the producer's record as malformed, and the refusal
propagates out of an enclosing `Fn::Sub` rather than degrading into a literal
`${...}`.

`cdkd scrub` is the one consumer that does not treat that refusal as fatal: a
consumer stack importing from a damaged producer is still scrubbed for
everything else, the unverifiable read is counted, and the run exits `2`
rather than reporting the stack clean. Refusing the whole stack there would
strand the consumer's own plaintext over a record its owner may not be able to
repair.

---

## CloudFormation fallback

What a user sees of the fallback is in [Run Beside CloudFormation](mixed-estates.md).
The design points behind it:

- **`Fn::ImportValue`**: when the export is in no cdkd state record, the
  resolver falls back to CloudFormation `ListExports` (paginated) in the
  consumer's region. CloudFormation's own semantic for `Fn::ImportValue` is
  `ListExports`.
- **`Fn::GetStackOutput`** (same-account only): when the producer has no
  cdkd state record at `cdkd/{StackName}/{Region}/state.json`, or one that
  holds nothing (what a rolled-back first deploy leaves), the resolver
  falls back to CloudFormation `DescribeStacks` and reads the stack's
  `Outputs` in the target region. The `RoleArn` path never takes the
  fallback.
- **cdkd-first precedence within a region.** The fallback runs after a
  cdkd-state miss, so a name collision between a cdkd export and a
  CloudFormation export of one region resolves to the cdkd one. It also runs
  before cdkd takes another region's export, since CloudFormation scopes an
  export to its region: there the consumer region's CloudFormation export wins.
- **CloudFormation-sourced resolutions are weak references, and they are
  recorded.** cdkd cannot stop CloudFormation deleting the producer, but the
  read is written to `state.imports` (`Fn::ImportValue`) or
  `state.outputReads` (`Fn::GetStackOutput`) like a cdkd-sourced one. The
  entry names the cdkd record the CloudFormation stack takes when
  `cdkd import --migrate-from-cloudformation` migrates it: its own stack name
  at the root (from the export's `ExportingStackId`, or the `StackName` the
  template passed), or `<root>~<logicalId>` for a nested stack, in the region
  of the lookup. `cfn-record-name.ts` derives it: a `DescribeStacks` of the
  stack (for `Fn::ImportValue` an extra call per exporting stack, cached per
  resolver; `Fn::GetStackOutput` reuses its outputs read) and, only when it has
  a `ParentId`, a `DescribeStackResources` of each parent. A failed walk warns
  and records the stack's own name. An export whose `ExportingStackId` is
  missing or is not a stack ARN records nothing. Once that stack moves to
  cdkd under the same name, the
  destroy-time scan below finds an `Fn::ImportValue` consumer
  (`state.outputReads` stays informational: it never blocks a destroy). No
  state schema change is involved.
- **Graceful degradation.** A fallback lookup failure (most commonly a
  caller lacking `cloudformation:ListExports` /
  `cloudformation:DescribeStacks`) logs a warning and surfaces the original
  not-found error. Beside another region's cdkd export, the warning names that
  producer (once per stack), and the import takes it unless a record of the
  consumer's region could not be read.
- **`--no-cfn-fallback`** (on `deploy` and `diff`) disables the fallback. The
  diff resolvers honor the same flag so preview and apply resolve
  identically.
- The fallback relaxes the `cdkd export` leaf-first ordering constraint:
  after a producer is exported to CloudFormation, remaining cdkd consumers
  resolve its outputs through it.

---

## Strong-reference scan at destroy

`cdkd destroy '<producer>'` refuses with `StackHasActiveImportsError` when a
consumer still imports from the producer. The check is `scanActiveConsumers`
in [`src/state/active-import-consumers.ts`](https://github.com/go-to-k/cdkd/blob/main/src/state/active-import-consumers.ts):

1. It runs unless the producing stack's record is known to export nothing:
   an empty `state.outputs` AND an `exportNames` list that is present and
   empty. A record whose export set is unknown (no `exportNames`) or
   unreadable is scanned. It runs on the record read before the
   confirmation prompt, and again under the stack lock when either that
   record or the one read under the lock may publish an export: a deploy
   can add an export while the prompt waits. A record with no resources is
   scanned under its lock too.
2. `stateBackend.listStacks()` enumerates every stack in the bucket.
3. `getState` runs in parallel for each, excluding the producer itself.
4. Each consumer's `imports[]` is filtered for entries matching
   `(sourceStack=producerStack, sourceRegion=producerRegion)`.
5. A match whose record is empty goes through `consumerHoldsNothing`
   ([`src/state/empty-consumer-record.ts`](https://github.com/go-to-k/cdkd/blob/main/src/state/empty-consumer-record.ts)),
   which drops the consumer only when its first deploy was rolled back and
   nothing of it is left: no lock, no unsettled journal or create-token ledger
   entry, no nested stack holding anything. What it cannot prove or read counts.
6. Any remaining match throws `StackHasActiveImportsError` with the full
   consumer list. A record the scan cannot read (an S3 read that fails after
   retries, a malformed body, a schema newer than this cdkd) throws it too,
   naming each such stack and region: it may hold an importer. Every destroy
   scan goes through `refuseDestroyOfImportedProducer`.

The scan is not delegated to the exports index. The index does not store the
consumer-side reverse mapping (a `ListImports` equivalent), and trusting a
stale index here could let a destructive destroy through. Destroy is not the
performance-critical path, so the O(N) scan is accepted.

CloudFormation offers no force flag for this refusal and cdkd matches that.
A producer that must be destroyable independently uses `Fn::GetStackOutput`
at template-authoring time.

The scan sees only imports a consumer record already lists, so the consumer
side closes the race with a deploy that records the import later
([`src/deployment/deploy-engine/import-producer-recheck.ts`](https://github.com/go-to-k/cdkd/blob/main/src/deployment/deploy-engine/import-producer-recheck.ts)).
After the save that persists a new import of a cdkd producer, the deploy
reads that producer's `lock.json` (and the top-level stack's for a nested
producer) and, only after that read returns, its `state.json`. An unexpired
lock with `operation: 'destroy'`, an unexpired lock whose `retiringExports`
lists the name (a producer deploy that removes or changes it, below), a
record that is gone, a record that no longer exports the name, or a read that
fails stops the deploy with
`ImportedProducerRetiredError`. Because the destroy deletes the record before
it releases the lock, one of the two reads sees it; read at the same time,
both could miss it. During provisioning the refusal halts the DAG and the
deploy is rolled back as any failed deploy; an import that only an Output or
a no-change deploy records is checked after the final save, which then stays.
Every cdkd import the deploy records is checked once, even one the record
already lists: a refused deploy leaves it listed. An import a CloudFormation
export answered is not checked, as no cdkd lock stands behind it, and neither
is one `cdkd import` records, which sends nothing to AWS. A deploy that
records no cdkd import makes no extra call.

## Strong-reference check at deploy

`cdkd deploy '<producer>'` refuses with `ExportInUseError`
([#6088](https://github.com/go-to-k/cdkd/issues/6088)) when its plan would
change or remove an export a consumer outside the run imports. The check runs
in the plan checks, after the diff and before any provider call, in two halves:

1. `findAffectedExports` in
   [`src/deployment/export-change-guard.ts`](https://github.com/go-to-k/cdkd/blob/main/src/deployment/export-change-guard.ts)
   reads no state bucket. It compares the published exports (`exportNames`)
   with the template's outputs and the plan: a removed name, an output
   reading a created, deleted or replaced resource, an attribute an in-place
   update may move (the diff's promotion rule), or a resolved value that
   differs. A stack that exports nothing returns at once. An output reading a
   custom resource updated in place is `deferred`
   ([#6865](https://github.com/go-to-k/cdkd/issues/6865)), unless its
   published value is a `***` mask, it holds a dynamic reference, or it already
   resolves differently. It is deferred only when `deferralIsReversible`
   holds for the whole plan: no DELETE, no replacement (a `--recreate-via-*`
   target included, and an in-place propagation's replacement ceiling), no
   created or updated nested stack, and neither `--replace` nor
   `--force-stateful-recreation` (each unlocks a delete-first replacement
   inside the create / update phase). A replacement
   deletes its old copy inside the create / update phase, and a nested child
   runs its own DELETE phase there, so a refusal after either would leave the
   rollback re-creating a deleted resource (a stateful one empty). Otherwise
   the export stays `changed` and is refused before anything is touched.
   The plan here is the one `withoutUnmeasuredMoves` returns: what only an
   attribute no audit settled brings is left out, so it refuses nothing. An
   export reading such an attribute is deferred too, with `unmeasured`; where
   the whole plan is not reversible it only warns when the value moved
   ([#9627](https://github.com/go-to-k/cdkd/issues/9627)).
2. Only when that list is non-empty does it call `scanActiveConsumers`, the
   same O(N) scan destroy uses. A consumer this `cdkd deploy` also deploys is
   exempt only when `DeployEngineOptions.inRunConsumers` says so: the work
   graph orders it after the producer, or its template imports none of the
   changed exports (`src/deployment/in-run-consumers.ts`). As at destroy, a
   record the scan cannot read refuses the deploy, unless its stack is exempt
   by the same rule.

A deferred export is judged by `refuseDeferredExportChanges`
(`deploy-flow/plan-checks.ts`), which `execute.ts` calls after the create /
update phase and before any DELETE. It resolves the output against the
updated records. Only a value that moved (or no longer resolves) triggers the
consumer scan. The refusal is thrown inside the deploy's failure path, so the
automatic rollback re-sends each custom resource's previous properties and
`--no-rollback` journals the update. This is CloudFormation's order, measured:
update the custom resource, compare the export, roll back on a change.

A replacement the plan did not judge is checked when the deploy decides it
([#8949](https://github.com/go-to-k/cdkd/issues/8949)): a value settled during
the deploy, an update AWS refuses and `--replace` replaces instead, or a
provider that replaces inside `update()` (it awaits `UpdateContext.beforeReplace`
first). `clearExportsForReplacement` (`deploy-engine/late-export-check.ts`)
refuses before the resource is touched if an imported export reads it, or reads
a child AWS deletes with it. The other exports the plan left alone are then
compared after the create / update phase, as a deferred one is, unless the
published value is masked or holds a dynamic reference. Without such a
replacement neither step resolves or reads anything. CloudFormation creates
the new resource first and then refuses; both roll back to the old one.

Every one of these scans runs in `refuseInUseExports`, which first writes the
names it is about to check into the producer's held `lock.json` as
`retiringExports` ([#9308](https://github.com/go-to-k/cdkd/issues/9308)):
one conditional write on the lock's ETag, made through the lock renewal, and
none when every name is already listed or under `--dry-run`. Each later
renewal keeps the list, and it goes with the lock at release, after the final
save that drops the export. A consumer deploy that saves its import after the
scan then reads the name in the lock (the consumer check above); one that
saved before is seen by the scan. A write that fails twice, a lost lock, or a
bucket that returns no ETag for the lock stops the deploy before the scan. The
consumer's refusal names the lock's expiry and the `cdkd force-unlock` command
for a lock a crashed run left behind. The names come from the producer's own record, so the lock carries
nothing its `state.json` does not. An older cdkd writes no list, and its
deploys keep the race.

Not seen: a change inside a dynamic reference's text, which the check never
resolves, and an export name that is itself computed from a resource
(CloudFormation rejects one).

## Source map

- Schema: [`src/types/state.ts`](https://github.com/go-to-k/cdkd/blob/main/src/types/state.ts) (version constants) and [`src/types/state/`](https://github.com/go-to-k/cdkd/tree/main/src/types/state) (the state-shape interfaces)
- Index store: [`src/state/export-index-store.ts`](https://github.com/go-to-k/cdkd/blob/main/src/state/export-index-store.ts)
- Resolver: [`src/deployment/intrinsic-function-resolver.ts`](https://github.com/go-to-k/cdkd/blob/main/src/deployment/intrinsic-function-resolver.ts); `Fn::ImportValue` in [`src/deployment/intrinsic-resolver/cross-stack/import-value.ts`](https://github.com/go-to-k/cdkd/blob/main/src/deployment/intrinsic-resolver/cross-stack/import-value.ts), `Fn::GetStackOutput` in [`stack-output.ts`](https://github.com/go-to-k/cdkd/blob/main/src/deployment/intrinsic-resolver/stack-output.ts), the CloudFormation fallback in [`cfn-fallback.ts`](https://github.com/go-to-k/cdkd/blob/main/src/deployment/intrinsic-resolver/cfn-fallback.ts)
- Consumer scan (destroy and deploy): [`src/state/active-import-consumers.ts`](https://github.com/go-to-k/cdkd/blob/main/src/state/active-import-consumers.ts)
- Deploy check: [`src/deployment/export-change-guard.ts`](https://github.com/go-to-k/cdkd/blob/main/src/deployment/export-change-guard.ts)
- Error class: [`src/utils/error-handler.ts`](https://github.com/go-to-k/cdkd/blob/main/src/utils/error-handler.ts)

---

## Performance characteristics

Workload: `Fn::ImportValue` resolution during `cdkd deploy` /
`cdkd diff` at varying scale (N = number of stacks in the bucket).

### Cold-start (first invocation after binary upgrade)

| N (stacks) | Without the index (older cdkd) | With the index (rebuild required) |
|---|---|---|
| 10 | ~200ms × K imports | ~200ms (one-time rebuild) |
| 50 | ~1s × K imports | ~500ms |
| 200 | ~5s × K imports | ~2s |
| 1000 | ~25s × K imports | ~8s |

Where K is the number of `Fn::ImportValue` references in the template.
Without the index, resolution paid K×N because each import re-scanned the bucket.

### Warm (index file already exists)

| N (stacks) | Cold-start of new cdkd process | Per-resolve cost |
|---|---|---|
| Any | 1 GET of index file (~100-300ms) | 0ms (in-memory hit after first lookup) |

Subsequent cdkd invocations against the same state bucket pay only
the single index GET, regardless of N.

### Destroy (strong-ref scan)

| N (stacks) | Wall time |
|---|---|
| 10 | ~200ms |
| 200 | ~1-3s |
| 1000 | ~5-10s |

Linear with N. Acceptable because destroy is not the perf-critical
path and is dominated by AWS-side resource deletion latency anyway.

---

## Related

- [Use Another Stack's Outputs](cross-stack-references.md) — the user-facing guide
- [State Store](state-management.md) — the state record these mechanisms
  read and write
- [Run Beside CloudFormation](mixed-estates.md) — referencing a CloudFormation-managed stack
