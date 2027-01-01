---
description: cdkd analyzer layer layout (DAG builder, template parser, Outputs diff)
paths:
  - 'src/analyzer/**'
---

# Key Files and Directories - src/analyzer

DAG builder, template parser. `drift-*` normalizers:
[layout-drift.md](layout-drift.md); every area: [code-layout.md](code-layout.md).

- **anomaly-band-delete-edges.ts** — band alarms before anomaly detectors (#8608).
- **connect-campaign-delete-edges.ts** — offboard by instance ID (#8313).
- **ecs-service-runtime-edges.ts** — ECS services on instances before the
  network path and instance roles (#9128); held by type, never traced.
- **diff-calculator.ts** — [malformed properties](state-malformed-properties.md).
- **skipped-outputs.ts** — `skippedOutputs`.
- **replacement-rules/evidence.ts** — each hand-made or disputed verdict's
  CloudFormation evidence (#7038); rows in `evidence-rows.ts`, FSx in
  `evidence-fsx.ts`, #8058 in `evidence-docs-not-supported.ts`; removals:
  `removal-arm.ts` (#8079).
- **cross-stack-preview.ts** — diff's same-run producer exports (#6796).
- **replacement-certainty.ts** — a ceiling is never certain (#7851): labels and routing ask
  `updateReplacesForCertain`, plan refusals `planReplacesForCertain`.
- **diff-calculator/sibling-moved-attrs.ts** — readers of an attribute another
  resource moves (#8032); a new `isAlwaysLiveAttribute` entry must be listed
  there (fenced), with its movers or as owner-only. A member's port follows its
  cluster at deploy too (`provisioning/db-cluster-member-port.ts`): AWS can
  report the old one for minutes, so never prefer a live read over a moved port.
- **diff-calculator/in-place-promotion.ts** — `inPlaceMoveVerdict` is the ONE
  in-place move rule for the diff, its cross-stack preview and the deploy's
  export guard (#8790, parity PBT); never re-write its arms in a caller.
- **read-provenance-promotion.ts** — v12 #4852: [state-schema.md](state-schema.md).

## `outputs-diff.ts`

The `Outputs` resolution and comparison behind `cdkd diff`'s Outputs section
(#1921).

- `resolveTemplateOutputs` builds the exact bag shape
  `resolveOutputs` (`deployment/deploy-engine/outputs/resolve.ts`) writes to `StackState.outputs`: a condition-false
  output is SKIPPED, and an `Export.Name` is stored as a SECOND key holding the
  same value (what `Fn::ImportValue` resolves against).
- Values resolve into the `outputsPass` bag, each `Export.Name` into a bag
  sharing its log-only set (deploy pass 2); each alias is then decided (pass
  3) against those plus `noEchoParameterValueSeed` (#4043), after a name
  READING a `NoEcho` parameter is refused from the template (#4657).
  `diffSecrets` is print-only: its resource-pass needles would refuse an
  alias the deploy publishes.
- It reads the STORED bag for two decisions: the `skippedOutputs` record, and a
  LITERAL `Export.Name` in a stack resolving a secret. Deploy refuses a name
  CONTAINING a resolved plaintext; the preview never substitutes one, so it
  cannot evaluate that predicate. State holding the alias KEY is proof a
  previous deploy evaluated it over the same name, so the preview republishes
  that key with TODAY's value (the stored VALUE is not evidence). An ABSENT key
  records no verdict and keeps suppressing the delta.
- **`isUnresolvedValue` is deliberately WIDER than the deploy side's
  `v === undefined`**, because this resolver fails in more ways: `undefined`, a
  SYMBOL (a top-level `Fn::If` selecting `Ref: AWS::NoValue`), a surviving
  intrinsic OBJECT, and — ONLY for a value whose raw template source contained
  an `Fn::Sub` (`templateUsesSub`) — an unsubstituted `${...}` STRING, which
  `resolveSub` warns about and keeps. The first three would otherwise be
  PERMANENT phantoms (`--fail` exits 1 forever). The `Fn::Sub` SCOPING keeps the
  last one safe: unscoped, it would match an IAM `${aws:username}` or a UserData
  `${VAR}` and suppress the section forever.
- Failed keys come back as `failedKeys` because this resolver DROPS them while
  deploy keeps them as `undefined`; without the list every failure reads as a
  phantom REMOVE.
- `computeOutputsDiff` compares bag KEY by bag KEY — the `outputMapsEqual`
  predicate deploy gates its persist on. Its caller, `computeStackDiff`
  (`diff-recursive.ts`), previews the no-change merge through
  `mergeNoChangeOutputs` when the resource diff is empty and its other
  conditions hold, and WARNS when a delta was suppressed, which disambiguates
  "no Outputs section" between unchanged and uncomputable.

### Withholding legacy secret plaintext

This is the first path that DISPLAYS a stored output value, and `cdkd diff` runs
in CI. THREE signals, each concluding something different:

1. The desired side is still a SECRET-BEARING dynamic reference while the stored
   side is not, AND `secretSourceKeys` (keys the TEMPLATE declares as such, over
   every declared output including condition-skipped ones). Both are needed; a
   hit means the record was written by a pre-GHSA binary, so the withholding is
   RECORD-level.
2. `templateHasSecretDynamicReference`, armed by `diff-recursive.ts` from the
   PARENT's template, for a removed nested child whose whole bag becomes REMOVEs
   against an empty template.
3. A stored key in neither `declaredKeys` nor the resolved bag has its value
   withheld — a REFUSAL, not a detection, since a plaintext is indistinguishable
   from an ordinary string there. Gated by `templateHasSecretReference` (does
   the template still prove a secret reference ANYWHERE, `Resources` included)
   and EXONERATED when any stored value is itself a plain `ssm` secret
   expression — in the shape the per-key veto below accepts, never on a
   substring hit (#4101). Only a plain `ssm` token proves the bag redacted: it
   is stored only after #1901, while a `secretsmanager` / `ssm-secure` one
   proves only post-GHSA, and a binary between the two stored a `SecureString`
   plaintext beside it (#4108). Not the state schema version either: a
   non-deploy rewrite restamps it while keeping the old bag. This arm
   withholds PER KEY, because it claims only that one key is undecidable.

On RAW template text, "secret-bearing" is only the spellings that are secret regardless of target:
`{{resolve:secretsmanager:` and `{{resolve:ssm-secure:`. A plain
`{{resolve:ssm:` is EXCLUDED there — a `String` parameter is public and
legitimately persisted resolved, and the verdict is record-wide. On RESOLVED
text (signal 1's desired side, and an intrinsic `Export.Name`'s alias refusal)
a surviving plain `ssm` token counts too: the skip pass keeps one only for a
`SecureString` (#4056). The STORED-text readers — signal 1's per-key veto and the #1948 exoneration
(both `storedSecretTokenIsExpression`), and the no-change merge's carried-value
check in `diff-recursive.ts` — accept a secret token of any spelling (the
exoneration: a plain `ssm` one only, see above) only as one
whole token (for the veto and exoneration, where the desired side is one whole
token too or has no string), or under exactly the desired side's literal parts
(not the carried check); never on a substring hit, which a pre-#1901 deploy
wrote beside a plaintext (#4101). A stored value failing that shape is also
withheld PER KEY on its own (`ownValueHidesSecret`), declared or not, whatever
the record verdict, the exoneration or `templateHasSecretReference` say (a
container by any string leaf; one whole token never, it has no room for one): a
declared key's template value may have turned public, leaving pass 1 no
desired-side signal, and a `cdkd scrub` residual can exonerate the record.

Outputs ROW names print only `secretSafeKeyDisplay`'s verdict (#4015): an
older binary may store an `Export.Name` holding a secret. The diff fetches
none. Its corpus: the proving keys' values (the whole bag when the merge
FORCES the verdict), plus for an unaccountable name, unaccountable values
and `secretSpanInStoredKey`. A removed non-alphanumeric ALIAS (listed in
`exportNames` when recorded) is withheld in a secret-referencing stack, and any
unaccounted one while an `Export.Name` reads a `NoEcho` parameter or CR attribute
(#4723);
other names are control-stripped.

**A deliberate SECOND implementation, not shared code**: extracting the
deploy-side block would edit `src/deployment/deploy-engine/` and pull a
diff-only fix into the `integ-destroy` gate scope.
`tests/unit/analyzer/outputs-diff.test.ts` pays with an anti-drift fence.
- **parameter-dependence.ts** - which RAW-template resources depend on which parameters (#2854). `cdkd import`'s ARM 4 and `cdkd deploy`'s fail-closed reading of a reason-less `observedBaselineRefused` marker (`resourcesNamingDeclaredParameter`, #3468) must agree. An `Fn::` key outside `KNOWN_INTRINSICS` refuses; add a new resolver intrinsic there.
