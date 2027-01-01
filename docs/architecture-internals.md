---
title: Architecture internals
description: "Contributor reference for the parts of cdkd's pipeline whose rules are too detailed for the Architecture page: diff propagation, the Outputs diff, secret handling in state, and Cloud Control patches."
unlisted: true
---

# Architecture internals

[Architecture](architecture.md) gives the model: the layers, the deploy
pipeline and where each module lives. This page holds the detailed rules behind
four parts of that pipeline. Read the section for the module you are about to
change; nothing here is needed to find your way around the source.

## How the diff compares state with a template

`src/analyzer/diff-calculator.ts` compares the resolved properties in state
with the template. The sections below are the rules that comparison follows.

### Intrinsic function handling

State stores resolved values while templates hold unresolved intrinsics. When a
`resolveFn` is supplied (always the case from `deploy`/`diff`), desired
properties are resolved against current state before comparison, so changes
buried inside an intrinsic (e.g. a literal like `-value` → `-value2` inside
`Fn::Join`) are detected. If resolution throws for a particular value (e.g.
`Ref` to a not-yet-created resource), that value falls back to the legacy "treat
intrinsic as equal" behavior so CREATE-time diffs don't fail. When no
`resolveFn` is supplied, intrinsics are detected per-value and treated as equal
to the old resolved value.

### AWS default key filtering

AWS APIs often return additional properties not present in the template (e.g.,
`IncludeCookies: false`, `Enabled: true`). During comparison, only keys present
in the template (new) side are compared; extra keys in the state (old) side are
ignored as AWS-added defaults.

### Resource-level `Condition:` exclusion

(Issue #840.) CloudFormation does not strip condition-gated resources at synth
time — CDK emits a resource carrying a `Condition:` key into `Resources`
regardless of the condition's value, and the deploy engine excludes it when the
condition evaluates false.

After evaluating the `Conditions` section (used for `Fn::If` resolution) the
deploy engine prunes every resource whose `Condition:` key resolved to `false`
via `TemplateParser.filterResourcesByCondition`, so the whole downstream
pipeline (type/property validation, DAG build, diff) sees the CFn-effective
resource set.

A condition-false resource is therefore never created, and one that exists in
prior state but whose condition flipped `true → false` on a redeploy falls
through the diff's "present in state, absent from the desired template → DELETE"
path — exactly as CloudFormation removes it. A resource whose `Condition:` names
an unevaluated/unknown condition is kept (treated as present rather than
silently dropped).

**Outputs get the same treatment** (issue #1028): an `Outputs` entry carrying a
`Condition:` key that evaluated false is skipped silently by `resolveOutputs` —
not resolved, not warned about, not persisted to state, not published as an
export — mirroring CloudFormation, which never creates a condition-false output.

**The standalone `cdkd diff` command mirrors this preprocessing too** (issue
#1027): `computeStackDiff` binds template `Parameters` defaults, evaluates
`Conditions`, and prunes condition-false resources best-effort before diffing,
so a raw CloudFormation template (e.g. ingested via CDK's `CfnInclude`) gets the
same parameter/condition-resolved comparison from `cdkd diff` that `cdkd deploy`
performs — no phantom `to create` for condition-false resources and no spurious
`[requires replacement]` from comparing an unresolved intrinsic against its
resolved prior value.

### Replacement detection (immutable / createOnly properties)

A property change is classified as a replacement (`requiresReplacement: true` →
DELETE+CREATE, matching CloudFormation's "Update requires: Replacement") two
ways. First, the hand-authored `ReplacementRulesRegistry`
(`src/analyzer/replacement-rules.ts`) lists the immutable / updateable /
conditional properties for ~25 common types.

Second — for any property the registry does NOT explicitly classify — the diff
falls back to the type's CFn **registry schema** `createOnlyProperties`,
resolved at diff time via `cloudformation:DescribeType`
(`src/provisioning/create-only-properties.ts`, cached per type for the run; a
failed lookup falls back to cdkd's bundled schema snapshot, which holds every
registry type, else — a type newer than the snapshot — to the registry-only
behavior).

The fallback only fills the gap (`ReplacementRulesRegistry.isClassified` guards
it) so a deliberate `updateableProperties` decision is never overridden, but it
means an immutable change on ANY type — not just the ~25 with a rule — is now
correctly shown as a replacement by `cdkd diff` instead of mis-classified as an
in-place UPDATE.

The deploy engine applies the **stateful-replacement guard** to this
property-driven path: a replacement of a stateful type (RDS / EFS / Secret / SSM
Parameter / Kinesis / S3-with-data / etc., per `STATEFUL_TYPES`) requires
`--force-stateful-recreation` (it throws `STATEFUL_REPLACE_BLOCKED` otherwise),
the same protection the `--replace` / `--recreate-via-*` flags carry — so a
template immutable-property change can no longer silently DELETE+CREATE a
stateful resource's data without confirmation.

The Cloud Control auto-fallback — which catches an `UnsupportedActionException`
rejection mid-deploy (classified by exception NAME down the cause chain since
issue [#2520](https://github.com/go-to-k/cdkd/issues/2520), with AWS's prose
kept as a top-level fallback) and replaces the resource with no flag at all —
consults the SAME guard (issue
[#2514](https://github.com/go-to-k/cdkd/issues/2514)), under the same
`UpdateReplacePolicy: Retain` exemption the property-driven path carries (issue
[#2518](https://github.com/go-to-k/cdkd/issues/2518) — under `Retain` both paths
leave the old resource in place, so there is no data loss for the flag to
confirm); it used to be the one replacement path that skipped it, which made the
guard's presence depend on which provisioning layer a type happened to route
through, a decision cdkd re-makes every deploy.

Because that path is the Cloud-Control one, the guard list's coverage of types
with NO SDK provider became load-bearing, and it had never been swept: both of
its mechanical lower bounds are derived from `src/provisioning/providers/**`.
`scripts/audit-stateful-candidates.ts` is the third bound and the first to read
that population, proposing tier-2 types whose registry schema declares a
createOnly property and that look data-bearing; every proposal must land on the
guard list or be written off with a reason (issue
[#2553](https://github.com/go-to-k/cdkd/issues/2553)).

### Replacement propagation to dependents

(Issue #807.) After per-resource diffs are computed, the calculator walks
reverse reference edges (`Ref` / `Fn::GetAtt` / `Fn::Sub` and intrinsics nesting
them) from every resource whose `propertyChanges` include `requiresReplacement:
true`, and from each of the stack's own `--recreate-via-*` targets that has a
record to recreate (issue #4383; the deploy engine passes them in, since the
flag is no template edit), and promotes transitive `NO_CHANGE` dependents to
`UPDATE` — mirroring CloudFormation's new-physical-ID propagation (e.g. an
`AWS::ECS::Service` whose only "change" is the `Ref` to a replaced
`AWS::ECS::TaskDefinition` revision still gets `UpdateService`).

Each promoted referencing property is re-evaluated against the replacement
rules, so a promoted dependent whose referencing property is itself immutable
becomes a replacement seed for *its* dependents in turn.

The synthetic change's `requiresReplacement` is evaluated with `undefined`
old/new values: the referencing property's template value did not actually
change (only its resolved physical ID / ARN will), so unconditional
`replacementProperties` (which match on the property name) still fire while
`conditionalReplacements` are not fed a phantom resolved-string →
unresolved-intrinsic delta that would spuriously report "changed".

Where the registry does not classify the property, the same CFn-schema
`createOnlyProperties` fallback as the ordinary diff decides (issue #3803), for
this pass and for the in-place pass below.

A whole-property create-only path raises a ceiling. A nested one
(`AutoScalingGroupProvider.AutoScalingGroupArn`) raises one only when the
template value AT that path references the upstream it was promoted for
(issue #8609), marked `nestedCreateOnlyCeiling`: the engine then compares the
resolved value at the type's nested create-only paths, never the whole
property, so a mutable sibling moving keeps the in-place update. A nested path
the template value cannot be walked to (an intrinsic above it, a `*` list)
raises none; the engine's resolved check below decides it.

AWS never returns a write-only property, so a fresh `NoEcho` value there could
not be confirmed, while a public reference resolves to a value the engine
compares with the record. A write-only path below a replaced resource raises a
ceiling when the value holds that resource through public references alone: it is exactly a `Ref` or `Fn::GetAtt` of it
(issue #4701), or a literal object or list, a `Fn::Join` or a `Fn::Sub` (a
`Stack.formatArn` ARN, issue #8609) whose every part is a literal with no
`{{resolve:` reference, a pseudo parameter, or a `Ref` / `Fn::GetAtt` /
`${Id}` / `${Id.Attr}` of a template resource, one of them the replaced one
(issue #8603, a Firehose `KinesisStreamSourceConfiguration`). A `Fn::GetAtt`
of a custom resource or nested stack never counts, nor does a credential
attribute (`SecretAccessKey`, `ClientSecret`) or a `NoEcho` parameter.

Any other write-only value, and every one an in-place pass finds, is judged
part by part (issue #9079). Only the parts the deploy uses count: the taken
`Fn::If` arm, the selected list item, the `Fn::Sub` variables the text names. A
part raises a ceiling when it reads a value that may move and holds nothing
hidden: no `NoEcho` parameter, secret reference, credential attribute, or
attribute that repeats one. The engine settles such a ceiling by comparing the
resolved values, never by a readback. The schema is read only for resource types a changed resource, a
recreate target or a fresh parameter can reach through references, so an
unchanged stack makes no `DescribeType` call for it.

When `DescribeType` fails (denied, or throttled past its retries), the
write-only list comes from the committed write-only snapshot the Cloud Control
update also falls back to (issue #8015). Only a type that snapshot lacks has an
unknown list, and it raises a schema ceiling only for a property that is a
plain reference to the replaced resource. Promotion is safe even when speculative: the
deploy engine re-resolves the promoted resource's properties against the
in-flight state map (which by DAG order already carries the dependency's new
physical ID) and skips the provider call when nothing actually changed.

Each synthetic change carries `replacementPropagated: true` so `cdkd diff`
annotates the property line `[replacement propagated]` — the apparent old-value
→ `{Ref}` delta in the display reads as a propagated replacement, not a literal
value edit.

That synthetic `requiresReplacement` is a ceiling, not a verdict (issue #3662):
once the deploy engine has resolved the dependent, it drops the replacement for
a property whose resolved value equals the record, so a dependent whose
referenced value did not in fact move is updated in place rather than destroyed
and re-created.

The engine also judges what the diff could not (issue #8609): after
resolution, an in-place `UPDATE` that nothing else replaces is checked key by
key. A key whose template value holds an intrinsic, that no ceiling or
`NoEcho` block already judged, and whose resolved value moved against the
record is decided as the diff decides a template edit, over the resolved
values (`resolved-create-only-move.ts`): the registry's rule with those
values, else every schema create-only path under the key compared at that
path, the `UpdatePolicy` keeps included. A move found there is a replacement,
asked about late under `--require-approval` (one question naming every moved
key) and then guarded as any other (stateful, `Retain`, name holders). The plan
promoted none of its readers, so they are promoted when its node completes, as
for an in-place row that ended under a new id: an updatable reader is
re-pointed, a create-only one replaced in turn. A `NoEcho` value a readback
proves changed (issue #4656) is handled the same way. Both bags pass through
the provider's `canonicalizeDesiredProperties` first, as in the diff. A difference only a `***` mask or a
`{{resolve:` reference could explain is warned and kept in place. This covers
what the diff cannot preview: a conditional rule's member (a Batch Spot
compute environment's `ComputeResources.SpotIamFleetRole`), a nested path under
an intrinsic.

The one exception is a dependent AWS stores INSIDE the replaced resource (a
Lambda function's `Permission` / `Version` / `Alias`, a layer's `LayerVersion`, a Customer Profiles
domain's `IntentDefinition`, an SNS topic's
`Subscription` (the topic's delete unsubscribes it first) / `TopicPolicy`, a queue or bucket policy, a log
group's filters, a role's inline policies, a scalable target's `ScalingPolicy`,
listed in `src/deployment/child-of-recreated-parent.ts`): when the replacement
destroyed the old resource and the new one holds the same physical id, such a
dependent went with the old one, so the engine re-creates it, without a delete,
whatever its resolved value (issue #4411). Each entry rests on a live
same-name delete-then-re-create measurement (issue #8229).

### In-place attribute propagation to dependents

An in-place `UPDATE` also promotes a `NO_CHANGE` dependent that reads one of the
updated resource's attributes through `Fn::GetAtt` / `Fn::Sub` when that
attribute can move with the update — it names a property that changed, it is a
derived attribute of the type (`AWS::EC2::LaunchTemplate`'s
`LatestVersionNumber` / `DefaultVersionNumber`, issue #985), it moves only
with a named property (a DynamoDB table's `StreamArn` with its
`StreamSpecification`, issue #6999), it is a nested
stack's `Outputs.<Key>` (issue #3631), or the upstream is a custom resource,
every attribute of which is its handler's response `Data` (issue #3662) and
whose `Ref` its handler may move by answering an Update with a new
`PhysicalResourceId` (issue #3722).

A revert does not count as such an update for a version number. AWS has no way
back to an earlier version, so a rollback or `cdkd drift --revert` of a launch
template makes one more version with the earlier content. The record takes the
new version, and `sameContentVersions` names the earlier ones when the content
the revert sent is exactly the content the earlier record describes. The diff,
the deploy and the outputs then keep an unchanged reader on the version it was
given (`src/deployment/same-content-versions.ts`). A new reader, a reader that is
replaced, and a literal version take what the template gives now. The next update
that makes a version drops the field and moves every reader (issue #9140). The
attributes this covers are `OWNER_VERSION_ATTRS` in
`src/analyzer/diff-calculator/moved-attr-lifetime.ts`.

Which read-only attributes an in-place update moves is classified, not
guessed. Every attribute the pinned spec lists for a type with an SDK provider
has a hand verdict, and the attributes of a Cloud-Control-only type are settled
by rule or held in a committed baseline. A baseline attribute, and any the audit
does not list (a private registry type, an attribute newer than the pinned
spec), counts as one that may move: its readers are promoted. The rows only it
brings carry `unmeasuredMove`, and the strong-reference check judges the plan
without them (issue #9627). The
[in-place attribute coverage](_generated/in-place-attr-coverage.md) table lists
each verdict, and CI's `audit:in-place-attr-coverage:check` fails on an
attribute with none (issue #7001).

A nested stack's outputs are decided by the child's own deploy, which runs after
the parent's diff, so every reader of an updated `AWS::CloudFormation::Stack`'s
outputs is promoted, and the deploy engine skips the provider call for each one
whose output did not move. Other `Ref` readers are not promoted, since an
in-place update of any other type keeps the physical ID.

A nested child's engine also promotes every reader of a stack parameter whose
value carries a `NoEcho` value the parent supplied in the same deploy: its diff
side binds the redacted parameter, `***` like the record, so it cannot see the
change (issue #3717). The replacement and in-place passes run until neither
promotes anything more, so a promotion that is itself a replacement, or a nested
stack whose `Parameters` read a moved output, carries on to its own readers. A
custom resource's readers are promoted on the same terms: the handler runs again
on the update, and cdkd cannot know what it returns. A reader of a persisted
`***` mask (a `NoEcho` custom resource's value, issue #2274) is promoted like
any other (issue #3662).

The engine takes its no-change skip before it refuses a masked read, so a reader
whose value did not move sends nothing. A reader holding a `NoEcho` value that
the upstream returned again in this deploy never takes the skip, because `***`
equal to a recorded `***` says nothing about the value underneath. A reader
whose other reads moved while the masked value was not returned again is
refused, as any update of it already was.

Each in-place promotion carries `inPlacePropagated: true`, which `cdkd diff`
renders as `[attribute propagated]`, and its `requiresReplacement` is the same
kind of ceiling: the engine replaces the reader only if a value that cannot
change in place actually moved. For a `NoEcho` value returned in this deploy,
the record holds only `***`, so the engine reads the reader back from AWS
(`readCurrentState`, routed by the record and handed the masked record rather
than the resolved bag). It lowers the ceiling only when AWS holds exactly that
value at every such position, and keeps the replacement on any readback that
cannot confirm it (issue #3729). A write-only property has no readback: the
engine compares its resolved value instead, and a part only a hidden value could
have moved is left alone with a warning (issues #9079, #9085). The same readback settles a create-only
consumer of a recovered cross-stack `NoEcho` output, whose change the diff
reports only because it compares the plaintext with the mask. Nothing from the
readback is stored.

### Diff display

When showing property changes, only the actually changed sub-properties are
displayed. Unchanged sibling values and intrinsic-containing values are stripped
from the output to reduce noise.

## The Outputs diff (`outputs-diff.ts`)

`diff-calculator.ts` compares `Resources` only. The template's `Outputs`
section is compared separately by `outputs-diff.ts`, called from
`computeStackDiff` in `src/cli/commands/diff-recursive.ts` (issue
[#1921](https://github.com/go-to-k/cdkd/issues/1921)).

This exists because an **Outputs-only** change — one whose `Resources` section
is byte-identical — is a real change the deploy performs: `cdkd deploy` persists
it and republishes the exports index (issue #875, see the no-change branch of
`deploy-engine/deploy-flow.ts`). Without the preview half, such a stack printed
`No changes detected` and `cdkd diff --fail` exited `0` while the apply did
write new outputs. The motivating chain is a producer that gains an
`Export.Name` because a downstream stack started referencing it: the diff
steered the user away from the very deploy that would let the consumer's
`Fn::ImportValue` resolve. The reverse — an export being REMOVED, which can
break a consumer — was hidden the same way.

- `resolveTemplateOutputs` reproduces the bag shape
  `resolveOutputs` (`deploy-engine/outputs/resolve.ts`) persists to `StackState.outputs`: a
  condition-false output is skipped (CFn never creates it), and an
  `Export.Name` is stored as a **second key** holding the same value, since
  `Fn::ImportValue` resolves by export name. An output the last deploy
  skipped — its `skippedOutputs` digest still matching today's template, the
  key still absent from state, and no resource it references changing on this
  run — is previewed as absent too (`src/analyzer/skipped-outputs.ts`), so the
  deploy's own skip does not read as a phantom `ADD`.
- The unresolved detector is deliberately **wider** than the deploy side's
  `v === undefined`, because the diff's best-effort resolver fails in more ways.
  It flags `undefined` (the same signal — `resolve` returns it *without*
  throwing for a constructible-but-unknown attribute such as
  `AWS::DynamoDB::Table.StreamArn`), a symbol (`Ref: AWS::NoValue` selected at
  top level), a surviving intrinsic object, and — only for a value whose raw
  template source actually used `Fn::Sub` — an unsubstituted `${...}` string
  (`resolveSub` keeps the literal placeholder on a genuine miss rather than
  throwing). Each would otherwise be a PERMANENT phantom change on a stack the
  deploy considers clean, with `--fail` exiting 1 forever. The `Fn::Sub` scoping
  matters: applied to every string, the placeholder test would also match an IAM
  policy body's `${aws:username}` or a UserData shell `${VAR}`, and a single such
  key suppresses the whole Outputs section for that stack forever.
- `computeOutputsDiff` compares **bag key by bag key**, which is exactly the
  `outputMapsEqual` predicate the deploy engine gates its persist on, so a fully
  resolved preview compares the same bags the apply does.
- A partially-resolved bag on a stack with **no resource change**, bound
  parameters, conditions that were evaluated (not skipped for depending on a
  secret-valued parameter), and no condition verdict that can reach an output (an output's
  own `Condition`, or `Fn::If` / `{Condition: ...}` outside `Resources` and
  `Conditions`) is previewed
  through the deploy engine's own NO-CHANGE merge (`mergeNoChangeOutputs`),
  which persists the outputs that did resolve and keeps each failed output's
  stored value, or keeps the previous outputs whole in the two cases it cannot
  merge safely (an intrinsic `Export.Name` on a failed output with a stored
  value, and a first secret reference beside a kept value). It does so only
  when every failure is one the deploy records too — the resolver threw, or
  returned `undefined` at the top level — named by output key; a failure only
  the wider detector reports (a nested `undefined` included), or an
  `Export.Name` the preview cannot resolve or decide,
  cannot be handed to the merge. A warning names the failed outputs, split into
  those compared at their stored values and those with no stored value under
  their own name, since the deploy can still resolve one the diff could not (a secret the
  diff never fetches, used as a mapping key), and says when previous values are
  withheld for that reason.
  The deploy's save-time re-check of the mixed-generation refusal, run after
  its observed-capture drain, is not reproduced, so a row shown here can still
  be kept back by the deploy.
- An output that fails and reads what the plan moves (decided by
  `movedValueReader`, the rule every reader outside the stack's own resources
  uses) is not a failure: it is an ADD or MODIFY row marked
  `newValueKnownAfterDeploy`, settled again once the nested stacks are walked.
  Its stored value is never shown: every mask on that side needs a desired value.
- Everywhere else a partially-resolved bag reports no delta at all. A
  suppressed delta is WARNED about when a difference survives the failed-key
  filter, or when a stored output reads what the plan moves; otherwise an
  absent Outputs section is silent.
- Because this is the first code path that **displays** a stored output value,
  it withholds an `oldValue` that is legacy secret plaintext. Two signals
  identify such a record: the desired side still being a secret-bearing dynamic
  reference (`{{resolve:secretsmanager:` / `{{resolve:ssm-secure:`, or a plain
  `{{resolve:ssm:` token the diff's resolution kept — per issue #1901 it is
  classified by the parameter's type, and only a `SecureString` keeps its
  token while a public `String` resolves to its value, issue #4056) while the
  stored side is not (the condition `cdkd scrub` repairs; a stored value counts
  as the expression only as one whole token (where the desired value is one
  whole token too, or absent) or under exactly the desired value's literal text, never as a token beside other text, issue #4101; a stored
  value failing that shape, or a container with such a leaf, is itself withheld
  per key, whatever else the record holds),
  and the template itself declaring the key's value as a dynamic reference —
  the latter collected for *every* declared output, including condition-skipped
  ones, because those have no desired side at all and would otherwise print in
  full as a `REMOVE` row. A hit on either makes the whole record suspect (it was
  written by a pre-GHSA binary), so the withholding is record-level; the change
  is still reported, only the value is withheld. The no-change merge preview
  above forces the same record-level verdict whenever a value it carried from
  state for a failed output, an export alias included, is not itself a secret
  expression: a carried key's desired side is then the stored value, so
  evidence only its resolved value held is gone, and where such an expression
  can come from is not enumerable.
- Neither signal reaches an output **deleted** from the template — both are built
  from what the template declares, and a deleted output declares nothing (issue
  [#1948](https://github.com/go-to-k/cdkd/issues/1948)). A third signal answers
  that from the stored bag, and as a *refusal* rather than a detection, because
  it is undecidable there: a stored plaintext is indistinguishable from an
  ordinary string. A stored key present in neither the declared keys (every
  output name plus every literal `Export.Name`) nor the resolved bag has its
  value withheld — gated on the template still proving a secret reference
  *anywhere*, `Resources` included, and exonerated when any stored value is
  itself a plain `ssm` secret expression in the shape above (a
  `secretsmanager` / `ssm-secure` one proves only a write after the GHSA fix,
  and a binary before issue #1901 stored a `SecureString` plaintext beside it,
  issue #4108) — never a reference beside
  other text, issue #4101 — (read as evidence the last write redacted the
  whole bag; a no-change deploy that carries a failed output's stored value
  refuses to create the one shape that breaks that reading, though a deploy
  that keeps the whole previous set can still produce it). This arm withholds per KEY
  rather than record-wide: unlike the two above it concludes only that one key
  is undecidable, not that the record predates redaction. A stack whose only
  secret reference *was* the deleted output leaves nothing to gate on, and
  withholding every `REMOVE` value on every stack would be the worse trade.
  A nested child REMOVED from its parent's template is the same case one level
  up — it diffs against an *empty* template, so nothing is declared and nothing
  is resolved — and it takes the parent's answer, propagated unchanged to a
  deleted grandchild.
- Rows the preview cannot decide from the template alone come from state.
  One is an output whose resolution failed inside a secret lookup at the last
  deploy — the diff never makes that lookup, so it trusts the deploy's
  `skippedOutputs` record while the digested template inputs are unchanged and
  no resource the output references is changing on this run.
  Another is a **literal**
  `Export.Name` in a stack that resolves a secret: the deploy refuses such a
  name when it contains a resolved plaintext, and the preview never substitutes
  one. It reads the verdict the apply already recorded (issue
  [#1942](https://github.com/go-to-k/cdkd/issues/1942)): state holding that
  alias key proves a previous deploy published it over the same literal name, so
  the preview publishes the same key with today's value — which is what keeps a
  genuine export change visible instead of suppressing the whole section. An
  absent key records no verdict (a first deploy of the alias, or of the stack)
  and still suppresses. A third is a failed output on a stack with no resource
  change: the no-change merge preview above carries its stored value, and its
  literal alias's, from state instead of resolving them.
- It also strips control and bidi characters from template-controlled output /
  export names and rendered values before they reach the terminal — an
  `Export.Name` is a value cdkd *resolved*, so unlike a CFn logical ID it never
  passed a validator. The `--json` payload is not stripped on purpose: it is a
  machine interface where mutating a name a consumer matches on would be a
  correctness regression. It is escaped instead (`stringifyJsonPayload`), so it
  parses back to the same values ([#4045](https://github.com/go-to-k/cdkd/issues/4045)).

The module is a deliberate SECOND implementation rather than shared code: the
deploy-side block lives in `deploy-engine/`, which is in the `integ-destroy`
merge-gate scope. `tests/unit/analyzer/outputs-diff.test.ts`
pays for that trade with an anti-drift fence asserting the mirrored
deploy-side semantics still hold.

## Intrinsic resolver

### Module map

Intrinsic function resolution (shared with Analysis Layer). The class lives
here with its options interface; its other module-scope helpers and types,
including `ResolverContext`, live in
`intrinsic-resolver/support.ts` and the `ref-values.ts`, `context.ts` and
`account-drain.ts` it re-exports; the method groups live beside them in
`intrinsic-resolver/` (`getatt.ts` with `getatt-heal.ts`, `getatt-refusals.ts` and
the `getatt-construct-*.ts` per-type handlers, `cross-stack.ts`, `cfn-fallback.ts` with `cfn-record-name.ts`,
`stack-output.ts`, `stack-state.ts`, `dynamic-refs.ts` with `dynamic-ref-lookups.ts`,
`string-functions.ts` with `sub.ts`, `functions.ts`, `masking.ts` with
`masking-display.ts`, `params-conditions.ts`, `parameter-secrets.ts`,
`refs.ts`, `clients.ts`).

### Pseudo parameters

- `AWS::AccountId`: Retrieved from STS `GetCallerIdentity`, else from a
  12-digit `AWS_ACCOUNT_ID`; with neither, resolution REFUSES rather than
  substituting a placeholder account (issue
  [#1730](https://github.com/go-to-k/cdkd/issues/1730))
- `AWS::Region`: From CLI options, CANONICALIZED (issue
  [#1882](https://github.com/go-to-k/cdkd/issues/1882)) — folded to lower
  case at its source so a user `Fn::Sub` cannot inherit a spelling AWS
  itself refuses; SigV4 compares a credential's region scope
  case-sensitively, so a non-canonical region never reaches CloudFormation
- `AWS::Partition`: Derived from the region (`aws` / `aws-cn` / `aws-us-gov` /
  `aws-iso` / `aws-iso-b` / `aws-iso-e` / `aws-iso-f` / `aws-eusc`) via
  `derivePartitionAndUrlSuffix` — issues #1730 / #1764
- `AWS::StackId`: `arn:<partition>:cloudformation:<region>:<account>:stack/<name>/<tail>`.
  The tail is a UUID derived from the stack's `stackInstanceId` on a stack
  first deployed with state schema v16+, and the constant `cdkd` on every
  older stack, which keeps the value its resources were named from (#6170).
  A stack migrated from CloudFormation, root or nested child, keeps its
  CloudFormation StackId whole, recorded as `migratedStackId` (#9363).
  A custom resource's request `StackId` is this value at its create, recorded
  on its state record and re-sent verbatim on its update and delete; one an
  older cdkd created keeps the legacy `stack/cdkd-<logicalId>/cdkd` (#7400)
- `AWS::StackName`: the stack's name. A nested child's is CloudFormation's
  shape, `<parent's AWS::StackName>-<row logical id>-<SUFFIX>`, its 12-character
  suffix derived from the child's `stackInstanceId` (from its record name on a
  legacy child), cut to 128 characters at the prefix; its `AWS::StackId` embeds
  that name. A child migrated from CloudFormation keeps its CloudFormation name,
  recorded as `migratedStackName`. The state record keeps `<parent>~<logicalId>`
- `AWS::URLSuffix`: Derived from the region (`amazonaws.com` /
  `amazonaws.com.cn` / `c2s.ic.gov` / `sc2s.sgov.gov` / `cloud.adc-e.uk` /
  `csp.hci.ic.gov` / `amazonaws.eu`) — issues #1730 / #1764
- `AWS::NoValue`: For conditional property omission
- `AWS::NotificationARNs`: an empty list; cdkd sends no notification ARNs

Each value comes from `src/deployment/intrinsic-resolver/pseudo-parameter-values.ts`.
The ratchet in `tests/unit/deployment/pseudo-parameter-values-9324.test.ts`
refuses a new src site that derives one on its own and lists, with a reason,
the sites still allowed (#9324).

## Cloud Control updates and write-only properties

`CloudControlProvider.update` sends a JSON Patch (RFC 6902) built by
`src/provisioning/json-patch-generator.ts`. A changed top-level property is an
`add`, never a `replace`: Cloud Control applies the patch to its read model,
which can leave out a key the record holds (an empty list), and a `replace` of
a missing path fails the whole update (issue #7658).

Write-only properties (per the type's registry schema `writeOnlyProperties`,
resolved via `cloudformation:DescribeType` and cached per type) are stripped
from the previous-properties side before patch generation, so the patch
always carries `add` ops for write-only properties present in the desired
properties. Cloud Control applies patches read-modify-write and read handlers
cannot return write-only properties, so any write-only property absent from
the patch would be dropped from the desired state on every UPDATE (issue #809;
e.g. `AWS::ECS::Service.VolumeConfigurations`). The exception is an
unchanged write-only property whose value holds a create-only path
overlapping a write-only one (`AWS::Cognito::ManagedLoginBranding.ClientId`,
`AWS::CodePipeline::CustomActionType.Settings`): Cloud Control refuses any
patch bringing such a value in, even unchanged, so it stays on the
previous side and sends no op (issue #4416). A second exception is an
unchanged write-only property the type's handler keeps when the patch omits
it and acts on when the patch re-sends it: a Lambda function's `Code`, whose
unchanged re-send made the handler call `UpdateFunctionCode` (issue #6709).
`Code` is still re-added when the same update changes `Architectures`, which
Lambda takes on `UpdateFunctionCode`. Issue #6788 measured more: passwords
and tokens the handler re-sets (a Redshift cluster's `MasterUserPassword`),
a Synthetics canary's `Code`, and re-sends the handler refuses (a CloudFront
KeyValueStore's `ImportSource`). Issue #8749 added the keys a handler reads as
an immutable change when the read model lacks them: an RDS DB instance's
replica source and restore inputs, and an SSM document's `Attachments`
(`write-only-kept-immutable.ts`), and issue #9953 the `Users` of a RabbitMQ
broker, which AWS refuses on any update (`write-only-refused-on-update.ts`).
When AWS refuses a patch as invalid because it may not hold an unchanged key of
these rows, and the changed key was not shown to need it, the patch is sent once
more without it (`unchanged-write-only-resend.ts`).
A third exception is an unchanged property that is write-only only through
a nested member (`AWS::S3::Bucket.LifecycleConfiguration`, through a rule's
`ExpiredObjectDeleteMarker`) whose value sets none of those members: it
carries nothing the read model lacks, so it is left out once the snapshot
read after the previous deploy shows the read model returns it, and the
handler sees its own value on both sides (issue #8485). A value setting such
a member is still re-sent, unless that type's handler was measured to keep it
omitted and act on the re-send (a multi-region keyspace's `RegionList`, whose
re-send fails every update; a backup vault's `ChangeableForDays`, whose
re-send restarts the lock's grace window): such a key stays out while the
update changes nothing but the tags (or a sibling measured beside it).
A password passed as a `{{resolve:...}}` reference is left out too, but only
when the secret version this deploy resolved is the one the state record
attests was last sent (issue #6824). Before any update sends another version,
cdkd saves the record without that version, so a failed or interrupted update
leaves nothing to trust and the next deploy sends the password again; so does
any deploy after a failed one, until a deploy succeeds. The `Users` of a
RabbitMQ broker is the exception: AWS takes it only at create, so it stays out
unless the template changed it, whatever version the reference resolves to.
These are listed per type in `getWriteOnlyKeysKeptWhenOmitted`, each from a
measurement of that handler. If `DescribeType` is
unavailable (missing permission, throttling past its retries), cdkd warns and
takes the write-only paths from its committed snapshot of the public registry
schemas (`write-only-snapshot.generated.ts`, issue #7253); the live answer wins
once a later lookup returns. A type the snapshot does not carry is refused
before any Cloud Control call, since a minimal patch would drop its write-only
values or let the handler apply defaults there.

## Asset storage

### cdkd-owned asset storage and the template rewrite

(Issue #1002.) `asset-storage.ts` owns the storage naming, the per-region bootstrap marker
(`s3://{stateBucket}/cdkd-bootstrap/{region}.json`, written by `cdkd
bootstrap`), and the deploy-time `AssetModeResolver` (marker absent → legacy
mode, byte-identical to pre-#1002; present → cdkd-assets mode).

`asset-redirect.ts` owns what happens in cdkd-assets mode: the
destination-driven mapping table built from the stack's `*.assets.json` (only
default-bootstrap-shaped destinations for the deploy account+region are
redirected — user-chosen storage and cross-region destinations stay verbatim),
the boundary-aware template rewrite (plain strings, `Fn::Sub` template strings,
and folded pseudo-parameter-only `Fn::Join` runs), the post-resolution audit the
deploy engine runs on every resolved resource (any surviving CDK-bootstrap
reference fails the resource loudly), and the publish-time destination
redirection the publishers consume — the SAME table feeds both sides so they
cannot diverge.

Applied by `deploy` (incl. nested-child templates via `NestedStackProvider`),
`diff` (incl. `--recursive` children), `import` (incl. the recursive
CFn-migration walk), and `publish-assets`; `synth` / `export` stay unrewritten
by design.

### Publish destinations

- Legacy mode (no bootstrap marker for the region — bootstrapped by
  cdkd < 0.232.0 or with `--no-assets`): S3
  `cdk-hnb659fds-assets-${AccountId}-${Region}/`,
  ECR `cdk-hnb659fds-container-assets-${AccountId}-${Region}`
- cdkd-assets mode (region opted in via `cdkd bootstrap`): S3
  `cdkd-assets-${AccountId}-${Region}/`, ECR
  `cdkd-container-assets-${AccountId}-${Region}` — out of `cdk gc`'s reach

### Docker registry login

- Pushes first and logs in only when the push fails auth: a credential left in
  docker's store by an earlier login lets a repeat push to the same registry
  skip `GetAuthorizationToken` and `docker login` entirely (#1193).
- The login targets the registry host the push uses
  (`<accountId>.dkr.ecr.<region>.<urlSuffix>`, the suffix derived from the
  region so `aws-cn` / `us-iso*` registries resolve — issue #1745), never the
  token's `proxyEndpoint`, which names the caller's own registry (issue #3681).

## Secrets and `NoEcho` values in state

- A reference is resolved in **the region it names**, not the region of the
  stack that holds it. A `SECRET_ID` / parameter name spelled as a full ARN
  carries its own region, and cdkd routes the lookup to a client pinned there
  (issue [#2134](https://github.com/go-to-k/cdkd/issues/2134)). This is decided
  AFTER the reference is assembled, so it holds for one built by `Fn::Sub` /
  `Fn::Join` / `Ref` / `Fn::FindInMap` as well as for a literal one. A
  region-LESS reference resolves in the stack's own region, which is the
  CloudFormation behaviour; if that is not what you want, spell it as an ARN.
- SECRET-bearing references are resolved for the AWS call but persisted as the
  UNRESOLVED expression, which is what keeps plaintext out of `state.json`, the
  rollback journal and CLI output on the ordinary path. It is a redaction pass,
  not an invariant: the substitution happens only at positions it can certify
  against the source bag, and where it cannot — a readback whose elements were
  reordered or normalised, an unpaired element beside a paired one, an observed
  key the source does not carry — it persists what it was handed. Those three
  are measured LEAKs reachable by a plain `cdkd deploy`, whose
  `drainObservedCaptures` baseline hits the persist choke point with an empty
  secrets map; they are tracked as issue
  [#2012](https://github.com/go-to-k/cdkd/issues/2012) and the per-row table
  lives in `src/deployment/secret-redaction/readback-certification.ts`. In a
  property with a secret, a deploy's or a rollback's read back can hold the value
  of before a rotation, or one set outside cdkd. So it is stored as read only
  where this run sent the property and the read holds each secret, or where each
  text is the template's or the earlier `observedProperties`'. Else the earlier
  value of that property is kept, less what an older
  cdkd can have stored of the other value: in the place of a secret, or in a list
  with one, only the template's own text stays. Without a usable one, the
  reference text or `***` stands in for each text that is not known. `cdkd drift`
  names such a `***`, which no list of the record holds, as
  `uncertifiedBaseline`. A value
  that is exactly the template's own plain string is stored as written, even
  when a secret's text occurs inside it (the generated username `postgres` in
  `Engine: aurora-postgresql`) or IS it (`Engine: postgres`): nothing was
  substituted into it, and the template already holds that text. A separate floor,
  `MIN_NEEDLE_LENGTH`, bounds the SUBSTRING and derived arms only: an
  expression-bearing needle below it is still substituted on the whole-value
  arm, and masking still replaces an exact whole-value match at any length —
  what a very short secret escapes is the substring SCAN, so it can survive
  inside a larger string such as an echoed AWS error. Treat a value ever
  persisted in plaintext as compromised and rotate it. Which references count
  as secret-bearing is decided by
  TYPE, not spelling: every `secretsmanager` reference, plus an `ssm` reference
  whose parameter is a `SecureString` (issue
  [#1901](https://github.com/go-to-k/cdkd/issues/1901)). A `String` /
  `StringList` parameter is public config and stays resolved in state. See
  [`cdkd scrub`](cli-scrub.md#check-clean-and-gate-in-ci).
- A **custom-resource `Data` value has no reference behind it**, so it takes a
  second channel: a handler that sets `NoEcho: true` on its cfn-response has
  every value in its `Data` persisted as `***` — in the custom resource's own
  `attributes`, in the resolved `properties` of everything that consumed it via
  `Fn::GetAtt`, and in `state.outputs` (a string EMBEDDING it is stored as `***`
  whole, issue [#2453](https://github.com/go-to-k/cdkd/issues/2453)) — while `Fn::GetAtt` keeps resolving to
  the REAL value, which is what CloudFormation delivers to a dependent (issue
  [#2274](https://github.com/go-to-k/cdkd/issues/2274)). Because the value
  cannot be re-derived, a later deploy that has to WRITE a position holding the
  mask is refused rather than sending it. ACROSS STACKS the value is bridged
  only within ONE run: a nested-stack child or a same-run `cdkd deploy --all`
  producer still has the plaintext in memory and hands it to the consumer,
  while a producer deployed by an earlier run has none and the consumer is
  refused. See
  [State Store](state-management-secrets.md#custom-resource-responses-marked-noecho)
  and [Cross-stack reference internals](cross-stack-internals.md#a-redaction-mask-is-not-re-resolvable-and-only-one-run-can-bridge-it).
- A **`NoEcho: true` template parameter's value** is persisted as `***` too
  (state schema `version: 11`): wherever it equals or is embedded in a stored
  string, and at every position the template fills from the parameter, whatever
  the value's type or length. Each such position is listed in the record's
  `noEchoLeaves`, and an attribute a producer declares `NoEcho` in
  `noEchoAttributeNames`. The deploy still sends the real value; to decide
  whether it changed it reads the resource back from AWS. Where a record still
  holds the plaintext (one written before `version: 11`, or one written before
  the parameter was declared `NoEcho`), that stored value is compared instead,
  and an equal one is then stored masked. A create-only
  property such a value feeds is replaced on a readback only where an earlier
  readback, handed the masked record, proved AWS reports it exactly
  (`noEchoExactEchoLeaves`, issue #4656); otherwise the deploy warns and names
  `--recreate-via-cc-api` / `--recreate-via-sdk-provider`. A custom
  resource's `Delete` is sent the real value only where cdkd holds the
  template (`cdkd destroy` with the app, or `cdkd deploy --recreate-via-cc-api`
  naming the resource): it re-resolves each position from
  today's template (issue #4682), in memory only; elsewhere that delete is
  skipped.
  See [State Store](state-management-secrets.md#noecho-parameters).

## CloudFormation macros and nested stacks

### CloudFormation macros

Supported via a transient CloudFormation changeset round-trip (issue
[#463](https://github.com/go-to-k/cdkd/issues/463) — `CreateChangeSet` type
CREATE, `GetTemplate --template-stage Processed`, cleanup; see the
[CloudFormation macros design note](design/463-cfn-macros.md)).

Expansion is selection-aware (issue
[#1150](https://github.com/go-to-k/cdkd/issues/1150)): `cdkd deploy` / `cdkd
diff` expand only the stacks they target, `cdkd list` / `cdkd destroy` never
expand (names and destroy both come from the manifest / cdkd state). An
`AWS::EarlyValidation::*` hook rejection of the transient changeset — which
fires on every run after the first deploy when the template names a resource
that now exists — does not block expansion: the hook runs after the transform,
so cdkd reads the Processed template from the failed changeset (issue
[#6077](https://github.com/go-to-k/cdkd/issues/6077)), and retries with a
fresh transient stack only when that changeset serves none. Multi-stage macros
(expansion output that itself contains a macro) remain out of scope.

Each stack is expanded in the region it deploys to: its own `env.region` when
it has one, otherwise the `--region`, `AWS_REGION` or profile region. A transform such as
`AWS::LanguageExtensions` writes `AWS::Region`, `AWS::Partition` and
`AWS::URLSuffix` in as literals of the region the changeset ran in.

`AWS::LanguageExtensions` also chooses `Fn::If` branches, mapping rows and list
members during the transform, from the values the changeset holds. The
changeset does not hold the stack's own name and ID, a `NoEcho` value, or what
a parent stack passes. `src/synthesis/hidden-decisions.ts` keeps each choice
that reads one of those out of the transform, and the deploy resolves it with
the real value. What only the transform can evaluate (an `Fn::ForEach`
collection, `Fn::Length`, a list, or a number or boolean picked by
`Fn::Select` or `Fn::FindInMap` inside `Fn::ToJsonString`, or a `{{resolve:...}}`
reference picked there) works when the parent passes a literal, and is refused
otherwise. A choice counts as a possible number or boolean unless every value it
can yield is text, a mapping's `DefaultValue` included. A loop over the
top-level stack's own name is settled, because that name is known.

A value that `Fn::ToJsonString` places inside a JSON string and that only the
deploy knows is escaped when the deploy resolves it, and the escaped spelling of
a secret is masked like the secret. As in CloudFormation, a `NoEcho` parameter
and a resource's attribute are inserted without escaping. cdkd refuses a
document when a condition that combines a `NoEcho` parameter with others through
`Fn::And` or `Fn::Or` decides what is escaped in it, unless the parent passes
literals for the document's other parameters.

State keeps a JSON document with the secret references in it, but not whether
`Fn::ToJsonString` wrote it. So `cdkd drift`, a rollback and a cross-stack read
refuse to fill such a document, or one inside a longer text, with
[a value that needs escaping](cli-drift-secrets.md#a-rotated-secret-inside-a-json-document),
unless it is the version the deploy used. `cdkd export` refuses
[a template that still holds a value cdkd escapes itself](cli-export-blocks.md#a-value-cdkd-escapes-inside-json-text).

Every transform receives the literal values a parent stack passes. A value cdkd
does not know goes as a stand-in, under a declaration without the constraints
that would refuse it. An SSM parameter type is looked up during the expansion
only when the deploy uses the same name: the template's own `Default`. A name
from a parent stack is read when the child deploys.

When another transform runs with `AWS::LanguageExtensions`, it sees what
CloudFormation shows it. One that runs first receives the template as written.
For one that runs later, the top-level stack name is known, so a condition on it
is settled before `AWS::Serverless` reads the template. A decision on a value
passed by a parent stack cannot be settled there unless it is a literal: the
transform gets a stand-in for it, and if it refuses that, the error names the
value. When the transform accepts the stand-in, it may still have generated
something else than it would for the real value. So cdkd warns when a custom
macro met one, or when `AWS::Serverless` met one in a property it reads to choose
what it generates or to name it, such as `Tracing`, `DeploymentPreference.Type`
or a layer's `LayerName`. A value that is only copied
gives no warning. A stand-in is also refused when transforms run on both sides of
`AWS::LanguageExtensions`.

A stand-in could make `AWS::Serverless` leave an endpoint open. So cdkd refuses
one, and a `NoEcho` parameter, at `FunctionUrlConfig.AuthType` and under `Auth`
of an API, of a function's event or of `Globals`. Pass a literal from the parent
stack to a parameter without `NoEcho`, or write the value in the template. A
function or an `AWS::Include` snippet above these settings, a computed `Ref` in them, or a
key `Fn::ForEach` writes that can be one of them, is refused the same way when it
can bring such a value in. A `NoEcho` parameter does not count for a snippet:
CloudFormation hides it from the snippet too.

Members under `Auth` that `AWS::Serverless` only copies take any value, so an
authorizer can name a user pool or function the parent stack creates in the same
deploy: `UserPoolArn`, `FunctionArn`, `FunctionInvokeRole`, `IdentitySource`,
`InvokeRole`, `JwtConfiguration`, `Identity.Header`, `ValidationExpression`,
`ReauthorizeEvery`, scopes, the entries of `ResourcePolicy` lists other than
`SourceVpcWhitelist` and `SourceVpcBlacklist`, custom policy statements, the
name, tags and numbers of a usage plan, and the user pool, issuer or function of
a GraphQL API. A whole list passed through one parameter, and the `Headers` or
`QueryStrings` of an `Identity`, work where `AWS::Serverless` is the first
transform. A condition on an unknown value may choose between two values of such
a member, not whether the member is there.

`AWS::Serverless` derives the logical ID of an API deployment or a published
version from what it reads. The stand-in for a parameter differs on each run, so
such an ID differs too: a nested stack that puts a value only the deploy knows
into a function's code location publishes a version on each deploy (as does one
in its `Environment`, `MemorySize` or `SnapStart` where another transform runs
before `AWS::Serverless`; cdkd warns of both), and never
keeps an old one live. Pass a literal from the parent stack to publish only on a
change. The stack's own name and ID never change, and neither does an ID derived
from them.

A custom domain and its Route 53 records must outlive a deploy, so what
`AWS::Serverless` reads under `Domain` of an API gets a stand-in that is the same
on every run. The logical IDs stay, and a new `HostedZoneId` or certificate
reaches the resource as an ordinary property change. `BasePath` is the exception:
`AWS::Serverless` would map the API to the root of the domain, or name a resource
after the stand-in, so cdkd refuses an unknown value there. Pass a literal value
from the parent stack.

### Nested stacks

Fully supported in both directions. Fresh `cdkd deploy` of nested-stack-bearing
CDK apps uses the recursive `NestedStackProvider` (issue
[#459](https://github.com/go-to-k/cdkd/issues/459)).

The exception is a nested stack whose template is not in the cloud assembly: a
remote `TemplateURL`, such as the one a CDK `HostedRotation` generates through
the `AWS::SecretsManager-2024-09-16` transform, or a `cdk.NestedStack`
synthesized with asset metadata disabled. `cdkd deploy` refuses it after
macro expansion, before anything is published or provisioned (issue
[#6385](https://github.com/go-to-k/cdkd/issues/6385)).

A nested stack's cleanup phase runs at the end of the whole stack tree's
deploy, as CloudFormation's does. A child's replaced resources stay recorded
in its state while the rest of the tree deploys, because a sibling or the
parent may still reference them through a parameter. Once its outputs
resolved, the top-level stack runs the cleanup passes, each under
its stack's lock, up to `--concurrency` at once (issue
[#7209](https://github.com/go-to-k/cdkd/issues/7209)). A nested stack's pass
runs inside its parent's, at the place its row has in the old template's
dependencies: after the parent's old resources that used the nested stack, and
before those it used (issues
[#6398](https://github.com/go-to-k/cdkd/issues/6398),
[#9633](https://github.com/go-to-k/cdkd/issues/9633)). An old resource with no
such relation goes after every nested pass, since a nested stack may still
hold an old user of it. Within a pass, the
stack's old copies (this deploy's and those an earlier deploy recorded) are
deleted in one dependency-ordered `DagExecutor` pass, ordered by each old
copy's own record (its recorded dependencies, and the per-resource rules such
as a composite alarm before an alarm its rule names) and by the delete phase's
type rules. A carried old copy that none of these touches goes after every
one of this deploy's, as before. A dependency cycle first drops the type-rule
edges inside it. Old copies still in a cycle delete side by side. Each pass
bounds its own deletes by `--concurrency`, as each stack's creates and updates
are bounded, so a tree of nested stacks deletes its removals as fast as each
stack deleted them inline. The same pass deletes the stack's resources removed from the template
(issue [#7209](https://github.com/go-to-k/cdkd/issues/7209)): two removals
are ordered as the removal deletes always were (`buildDeletionDependencies`),
and a removal and an old copy by their records, so an old alias goes before
the removed version it points at (issue
[#6977](https://github.com/go-to-k/cdkd/issues/6977)) and a removed resource
before the old copy of a replaced one it used. A top-level deploy that fails
sends none of these deletes: its rollback takes the old resources back and
leaves the removed ones, which it has no operation for, alive and recorded.
Before its first removal delete a pass records those removals in the stack's
state, so a deploy killed mid-delete leaves their records marked for the next
deploy's existence reads (issue [#9207](https://github.com/go-to-k/cdkd/issues/9207)).
A replacement that deletes the old resource while its record still names it
saves the same marker first, batching replacements whose deletes are ready
together, and the save holding the new record drops it
(`replacement/delete-marker.ts`, issue [#9227](https://github.com/go-to-k/cdkd/issues/9227)).
A child's queued pass deletes its removals in the child's name scope and
nested-stack context, and its one conditional write also drops each deleted
removal's record (while the fresh read still records it as deleted) and
retires its name generation. The child's row in its parent records the
queued removals as pending (`cdkd:PendingChildDeletes`), so one the cleanup
keeps is retried by the next deploy, and with them the old copies the child's
state still owes a delete (issue
[#7243](https://github.com/go-to-k/cdkd/issues/7243)): only the child's own
engine retries one, and an unchanged row runs none. Once they are deleted every ancestor's
row takes its share back off: the root's in memory, any other in that stack's
own queued pass, which a stack with such descendants queues even with nothing
of its own to delete. A removal that an old resource kept for a consumer
(below) uses is kept with it, its delete not sent (issue
[#7204](https://github.com/go-to-k/cdkd/issues/7204)). An interrupt or a
failed delete during the pass rolls nothing back, as CloudFormation never
rolls a cleanup back: what is left stays recorded, and the deploy exits 2.

A top-level stack whose outputs another stack of the same `cdkd deploy` run
imports holds its cleanup phase (its removed resources included), with its
children's queued passes, in the same kind of queue (`consumerCleanupQueue`, built by
`src/cli/commands/deploy/consumer-cleanup-hold.ts`). Its state is saved with
the old resources still listed, its work-graph node completes so the
consumers can start, and its deploy then waits: once every consumer deployed,
the queue runs under the producer's lock, as a nested child's does; if one did
not, the queue is abandoned and the old resources stay listed for the next
deploy (issue [#7012](https://github.com/go-to-k/cdkd/issues/7012)). A stack
with nothing to delete queues nothing. Each held entry is saved marked
`heldForConsumers`; a later deploy's cleanup sends one only once no stack
importing the producer's outputs names its physical id or a recorded string
attribute (8+ characters, not numeric, carried by no live record of the
producer) in its resources' properties (`consumer-held-superseded.ts`, issue
[#7017](https://github.com/go-to-k/cdkd/issues/7017)). An unmarked entry reads
nothing.

Adoption of an existing CFn-managed nested-stack hierarchy uses `cdkd import
--migrate-from-cloudformation` (issue
[#464](https://github.com/go-to-k/cdkd/issues/464) PR A — recursive
`DescribeStackResources` walk, per-child v6-keyed state writes, recursive
`DeletionPolicy: Retain` injection, single parent-side `DeleteStack` cascade).

Handing a cdkd-managed nested-stack tree back to CloudFormation uses `cdkd
export` (issue [#464](https://github.com/go-to-k/cdkd/issues/464) PR B2 — the
orchestrator runs `runPerStackImportLoop` which submits one CFn IMPORT changeset
per cdkd-managed stack in the tree in leaf-first order; non-leaf parents adopt
their just-imported children via the AWS-docs "Nest an existing stack" pattern
(`DeletionPolicy: Retain` plus `ResourceIdentifier: { StackId: <child-arn> }`
plus a `TemplateURL` rewritten to point at the child's `GetTemplate(Processed)`
output). The original "one atomic `--include-nested-stacks` IMPORT changeset"
design was found infeasible by the 2026-05-24 AWS spike — AWS rejects that flag
combination with `ValidationError: IncludeNestedStacks is not supported for
changeSet type: IMPORT`; see the [nested-stack export/import design
note](design/464-nested-stacks-export-import.md) §4.0 / §4.3 for the
per-stack-loop algorithm.

## What installing cdkd puts in `node_modules`

cdkd's own source imports no `@aws-cdk/*` package, and `aws-cdk-lib` is a
`devDependency` used by the test suite only. That is a statement about cdkd's
code, and the installed tree looks different.

At run time, every command synthesizes the CDK app through cdkd's own
synthesizer, the `local` commands included: the six that embed a cdk-local
serve (`start-agentcore`, `start-cloudfront`, `start-web-function`,
`start-microvm`, `start-service`, `start-alb`) hand it cdkd's synthesizer through cdk-local's `synthesizer` option. cdk-local's
own toolkit-lib synthesizer, and with it `@aws-cdk/toolkit-lib`, is never loaded
by cdkd.

Installing cdkd does bring `@aws-cdk/*` packages in, all of them through [`cdk-local`](https://www.npmjs.com/package/cdk-local) — the
local-emulation engine cdkd depends on at runtime. It depends on
`@aws-cdk/toolkit-lib` and `@aws-cdk/cloud-assembly-api` directly, reaches
`@aws-cdk/cdk-assets-lib` through the former, and declares `aws-cdk-lib` /
`constructs` as optional peers, which npm and pnpm do not install. So a tree
inspected after `npm install @cdkd/cli` contains those three `@aws-cdk/*`
packages (and their own `@aws-cdk/*` dependencies) but no `aws-cdk-lib`, and
`npm explain <package>` names `cdk-local` at the root of every chain.

Re-derive the set rather than trusting this paragraph — it moves with
cdk-local's own dependencies, and the hop count is what goes stale first:

```bash
ls node_modules/@aws-cdk/

# prints the whole chain, not just the parent
npm explain @aws-cdk/cdk-assets-lib
```

Note that a strict-layout `pnpm` checkout of THIS repo shows none of them,
because they are cdk-local's dependencies rather than cdkd's; `ls
node_modules/@aws-cdk/` here is not the user's view and cannot settle this
question.

## Related

- [Architecture](architecture.md)
- [State Store](state-management.md)
- [Cross-stack reference internals](cross-stack-internals.md)
- [Provider implementation rules](provider-rules.md)
