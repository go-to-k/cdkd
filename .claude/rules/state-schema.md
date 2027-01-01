---
description: cdkd S3 state schema - StackState v1-v19 and per-field semantics
paths:
  - 'src/state/**'
  - 'src/types/state.ts'
  - 'src/types/state/**'
---

# State Schema

**Migration is transparent**: readers tolerate every older shape.

```typescript
interface StackState {
  version: 1 | 2 | ... | 19; // each bump is its fields' `vN+`; 17 only with `noEchoValueMacs`, 18 only with `versionsSent`, 19 only with `heldForCredentialReaders` (a superseded entry)
  minReaderVersion?: StateSchemaVersion; // no bump (#6440): absent = version; bump rule: state-schema-internals
  stackName: string;
  region?: string; // required on v2+ (the S3 key); on READ the KEY wins and a disagreeing body warns
  resources: Record<string, ResourceState>;
  outputs: Record<string, unknown>; // see `outputs` below
  imports?: StateImportEntry[]; // v4+: Fn::ImportValue refs; block the producer's destroy
  outputReads?: StateOutputReadEntry[]; // v8+: Fn::GetStackOutput refs; see below
  exportNames?: string[]; // v9+: see below
  skippedOutputs?: Record<string, string>; // no bump
  orphans?: StackOrphanRecord[]; // no bump: rollback-orphaned Retain records, verbatim; re-adopted on legacy stacks only
  supersededResources?: SupersededResourceRecord[]; // no bump: a replaced old copy to delete (scrubbed like orphans); retried at cleanup, deleted by destroy, dropped for good once a record holds it (#5111; `dropHeldSuperseded` before a record goes or moves, #8842); `heldForConsumers`: kept while an importer names it (#7017); `heldForCredentialReaders` (v19): a rotated key a started reader may hold, never deleted by a deploy, dropped unsent once IAM reports it gone (`credential-held-superseded.ts`, #8841); diff / `--require-approval` count each other entry as an `oldCopy` destructive change (#7235) unless an outside importer names it (#8666)
  conditionVerdicts?: Record<string, { verdict: boolean; fingerprint: string }>; // no bump: see below
  parentStack?: string; // v6+: nested-stack CHILD records only (absent = top-level); key cdkd/{parentStack}~{parentLogicalId}/{region}/state.json
  parentLogicalId?: string; // v6+: the child's row logical id in the parent
  parentRegion?: string; // v6+: = `region`
  outputReferenceProvenance?: Record<string, Record<string, ReferenceProvenance>>; // v12+: key -> token
  stackInstanceId?: string; // v13+: this lifetime's id; absent = legacy
  stackIdFromInstance?: true; // v16+: see stackIdTailOf
  migratedStackName?: string; migratedStackId?: string; // no bump: migrated child's CFn AWS::StackName (#9357); migrated stack's CFn StackId = AWS::StackId (#9363)
  retiredNameGenerations?: Record<string, number>; // v13+: logical id -> generation at exit
  pendingMovesOut?: PendingMoveOut[]; // no bump: unfinished `cdkd refactor` move out (ids); deploy/destroy refuse (#5212)
  terminationProtection?: true; // no bump: from synth (root only); destroy/state destroy refuse (#5238)
  nestedSsmNamesChecked?: true; // no bump: children checked for a pre-#6272 SSM name (#6282)
  nestedStackTags?: Record<string, Record<string, string>>; // no bump: row -> child's applied stack tags (#6871)
  signalReceiverStackId?: string; // no bump: CFn signal receiver's StackId = AWS::StackId; destroy deletes it (#6705)
  supersededJournalSegments?: { timestamp: number; runId?: string }[]; // no bump: journal segments a SUCCESS save superseded; only success saves write it; `cdkd rollback` keeps only their proven orphans (#7524)
  destroyUnsettled?: { since: number; inFlight?: string[]; checkedAt?; by?: 'deploy'; markedAt? }; // no bump (#9194): any unfinished delete; all carry it; its end, a deploy's read or a rollback re-create settles one
  lastModified: number;
}

// sourceRegion is the producer's state key; REDACTED fields may hold a {{resolve:}} a MATCH must handle
interface StateImportEntry { sourceStack: string; sourceRegion: string; exportName: string /* REDACTED */ }
interface StateOutputReadEntry { sourceStack: string /* REDACTED */; sourceRegion: string; outputName: string /* Outputs.<Name>, NOT Export.Name; REDACTED */ }

interface ResourceState {
  physicalId: string;
  resourceType: string;
  properties: Record<string, unknown>; // resolved values cdkd SENT (narrowed or dropped = absent)
  observedProperties?: Record<string, unknown>; // v3+: AWS snapshot (drift baseline)
  ccReadModelOmittedKeys?: string[]; // no bump: sent keys CC's read lacked; capture or same-value rollback keep (#8171, #8184)
  ccUnsetKeysAtCapture?: string[]; acceptedRemovedKeys?: string[]; // no bump: keys a read lacked (#8224); declared keys whose removal --accept took (#9582)
  undeclaredWrittenKeys?: string[]; // no bump: drift skips most (#8255)
  sameContentVersions?: Record<string, { current: string; earlier: string[] }>; // no bump: versions a revert proved equal to the recorded one; void unless `current` is the attribute (#9140)
  ccRemovalShownKeys?: string[]; // no bump: removed keys the CC read right after still showed; a re-add confirms (#8509); twins `sdkRemovalShownKeys`, `sentUnshownKeys` (#9108)
  awsReadRecordedKeys?: string[]; // no bump: keys whose `properties` value came from AWS's read (import #8212, rollback live keep); no nested removal on their re-send (#8724); `[]` beside no baseline = an import refused it (#9001)
  lateReadPathsUnsetAtCapture?: string[]; // no bump: late-read paths a read left unset (#8456)
  unreadKeysAtCapture?: string[]; // no bump: keys the capture's read failed to get (#9150)
  provenDefinitionHash?: string; // no bump: sha256 of the MASKED observed definition; absent or unequal = secrets' places unproven, readers mask it whole (#9221)
  observedCaptureMissed?: true; // no bump: no post-write baseline; drift partial (#8569, #8575)
  attributes?: Record<string, unknown>; // Fn::GetAtt values
  attributesReadAfterApply?: string; // no bump: stale-shape input hash; persist merge only (#7015)
  dependencies?: string[]; // for deletion order
  metadata?: Record<string, unknown>;
  deletionPolicy?: 'Delete' | 'Retain' | 'Snapshot' | 'RetainExceptOnCreate'; // v5+
  updateReplacePolicy?: 'Delete' | 'Retain' | 'Snapshot' | 'RetainExceptOnCreate'; // v5+
  provisionedBy?: 'sdk' | 'cc-api'; // v7+: routing layer (absent = SDK; NOT pinned: re-decided)
  observedBaselineRefused?: true; // v10+: import refused a baseline; no writer may synthesize one from `properties`
  observedBaselineRefusalReason?: 'unverifiable-parameter' | 'incomplete-resolution'; // no bump: only the first survives an in-place UPDATE
  noEchoLeaves?: (string | number)[][]; // v11+: coordinates in `properties` stored `***` for a NoEcho parameter / declared-NoEcho GetAtt
  noEchoAttributeNames?: string[]; // v11+: own `attributes` declared NoEcho, each stored `***`
  referenceProvenance?: Record<string, ReferenceProvenance>; // v12+: token -> { region?, versions?, readVersions?, throughParameter?, trimmedAt? }
  noEchoExactEchoLeaves?: string[][]; // no bump: `noEchoLeaves` echoed exactly (#4656)
  secretNamedAttributes?: string[]; // no bump: nested-stack row's `Outputs.<Key>` holding a child's secret-derived name (#3869)
  wholeReferenceOutputs?: string[]; // no bump: nested-stack row's `Outputs.<Key>` checked to hold each secret as its whole reference (#9675)
  nestedOutputDigests?: Record<string, string>; // no bump: nested-stack row's other secret `Outputs.<Key>`: digest of the inputs, never of a secret's value; absent = unknown (#9738)
  acceptedCreateOnlyDrops?: string[]; // no bump: create-only keys in `properties` the SDK route was told to drop (#2790)
  constructPath?: string; // no bump: display only; `redactStateForPersist` stamps it (#4607)
  maskedPropertyFingerprints?: Record<string, string>; // no bump: per property held as `***`, sha256 of template text (#4451)
  maskedPropertyInputFingerprints?: Record<string, string>; // no bump: non-secret inputs resolved, bound to that hash (#4543)
  maskedPropertySpelledFingerprints?: Record<string, string>; // no bump: reference TEXT of inputs kept as written, never a value, bound to the input hash (#9182)
  noEchoValueMacs?: Record<string, Record<string, string | { fingerprint: string }>>; // v17+: key -> param -> KMS HMAC; `cdkd:inputs` (no bump, #6209)
  nameGeneration?: number; // v13+: absent = 0
  nameGenerationHigh?: number; // v13+: set by a rollback
  unsettledProperties?: string[]; // v14+: names a failed update had started changing (#5380)
  unsettledItems?: Record<string, string[]>; // v15+: item names its ACCEPTED calls added, per path under an unsettled name (#5498)
  customResourceStackId?: string; // no bump: CR Create's StackId, re-sent; absent = legacy; unsafe to downgrade pre-v1 (#7400, #6441)
}
```

`acceptedCreateOnlyDrops` is EVIDENCE, read only via `acceptedCreateOnlyDropsOf` (malformed = none): the #2790 refusal fires only for a key it names (an import's or pre-v7 record holds create-only keys). Create, replacement, rollback re-create rebuild it; an in-place update carries what `properties` keeps (`acceptedCreateOnlyDropsEvidence`); CC clears it; others keep it.

Neither field hashes a secret-derived value. `noEchoValueMacs` (KMS MAC, no oracle): `docs/state-schema-internals.md`. The input field is SEPARATE so an older binary still sends template edits; an input entry whose `+sha256:` half differs from the text entry is stale and is re-baselined without sending. A template literal equal to a `NoEcho` value or a resolved needle gets `REFUSED_FINGERPRINT` (no hash). Helpers: `src/deployment/masked-property-fingerprints.ts`; the save rebuilds both only for a bag `propertiesToRecord` wrote this deploy; absent: the pre-#4451 comparison.

`secretNamedAttributes` (#3869): attribute KEYS, read by `secretNameNeedlesOf` and to keep an output out of `wholeReferenceOutputs`; rewritten per write; absent = unknown.

## `exportNames` (v9+)

`outputs` is keyed by output NAME; an `Export:` output is also aliased under its export name (`src/deployment/outputs-export-alias.ts`).

Readers use ONE predicate, `importableOutputKeys(state)` (`src/types/state/helpers.ts`): `exportNames` within the bag when present, else every key. The FIELD is the discriminator, not `version`: `undefined` = NOT KNOWN, `[]` = KNOWN to export nothing. A save that RE-RESOLVES outputs writes the set, `[]` included (unlike `imports` / `outputReads`); one that CARRIES a bag spreads `exportNamesCarriedFrom(previous)`.

## `stackInstanceId` and name generations (v13+, #5064)

Minted at a stack's FIRST state write (deploy: the `stack-instance.json` sibling before any create, reused on a re-run; or `cdkd import`). Absent = legacy forever. Writers spread `stackInstanceIdCarriedFrom` (`stack-instance-id-carriers.test.ts`); read via `stackInstanceIdOf`. Never logged. v16 `stackIdFromInstance` (#6170): a context resolving `AWS::StackId` passes `stackIdTail`, else `cdkd`.

Id stacks only: the generated-name suffix hashes the generation (`src/state/name-generation.ts`), a pure function of the record: a replacement creates at `nextNameGeneration`, a re-added id at retired+1. Every path whose record leaves retires its generation (`retiredNameGenerationsAfter` / `retiredAfterRollback`), a rollback's taken-back CREATE too. An id `StackScope` needs `nameGenerationsOf`'s map. Read via `nameGenerationOf` / `retiredNameGenerationsOf` (malformed, or successor past safe integer = refuse); writers spread `nameGenerationCarriedFrom`/`nameGenerationField`.

## `conditionVerdicts` (no bump)

A deploy's verdict for each condition `cdkd diff` cannot evaluate (its closure reads a secret-fed parameter). `fingerprint` hashes the condition's definitions and the inputs they read (a secret-fed one as its `{{resolve:...}}`); the diff reuses one ONLY on an equal fingerprint (unequal = undecided, none = FALSE). All three: `src/deployment/condition-verdicts.ts`. Absent/malformed = none (`readRecordedConditionVerdicts`); spreading writers carry it.

## `outputs`

Values are `unknown`: a LIST `Fn::GetAtt` persists a JSON **array**. Without `--strict-getatt` an unresolvable output is dropped (absent = unresolved); a no-change save keeps it.

## `deletionPolicy` / `updateReplacePolicy` (v5+)

So an attribute-only flip is an UPDATE with no provider call.

Via `shouldRetainResource`, `destroy` / `state destroy` read the RECORD (CFn: deployed policy; pre-v5 deletes all), bar a ledger-only create (template first); a deploy's removal falls back to the template.

`Snapshot` is gated at both sites (`src/provisioning/final-snapshot.ts`, [provider-delete-path.md](provider-delete-path.md)); an uncovered shape refuses, `--skip-final-snapshot` opts out. `UpdateReplacePolicy: Snapshot` applies to replacement / recreate deletes.

## `provisionedBy` (v7+)

Routing matrix (`ProviderRegistry.getProviderFor`):

1. `Custom::*`, `AWS::CloudFormation::CustomResource` -> Custom Resource provider, `'sdk'`.
2. Recorded `'cc-api'` (sticky) -> Cloud Control, unless `wouldReturnToSdkProvider` lets rules 3-7 flip it to `'sdk'`.
3. SDK Provider -> it, unless (4) an SDK-unwired key `--allow-unsupported-properties` leaves -> Cloud Control; (5) allowed: warn.
6. No SDK Provider -> Cloud Control if it supports the type, or (7) `--allow-unsupported-types` names it.

**Sticky**: no SDK Provider backfill moves a `'cc-api'` resource back. Exemptions, `--pin-cc-api`: [provisioning-sticky-routing.md](provisioning-sticky-routing.md). `--recreate-via-*` migrate by destroy + recreate.

## `outputReads` (v8+)

`imports` for `Fn::GetStackOutput`: per same-account resolution (`RoleArn` never), omitted if empty; informational.

## `observedBaselineRefused` (v10+)

`cdkd import` DECLINED an `observedProperties` baseline, so no observed-state writer (deploy auto-refresh, `state refresh-observed`, `drift --accept` / `--revert`) may synthesize one from `properties`.

`observedBaselineRefusalReason` (no bump, #3462) never appears without the marker. `'unverifiable-parameter'`: the resource reads a parameter not provably deployed at the `Default` import and deploy bind, so `updateInPlace`'s rebuild carries both, NO readback. Only a replacement / CREATE clears them, a re-import that HAD a deployed-parameter source ARM 4 did not name, or `state refresh-observed --accept-refused` judged against `--template` (#3466); `buildStackState` carries both across a re-import on an unchanged physical id. Other arms record `'incomplete-resolution'`. ABSENT (older binary, #3468) is read FAIL CLOSED via `resourcesNamingDeclaredParameter` (`src/analyzer/parameter-dependence.ts`, "yes" on an unreadable template): `stampReasonlessParameterRefusals` stamps it at deploy start, before any readback, `buildStackState` carries it; a definition naming no declared parameter clears on UPDATE. "Is a baseline refused?" tests the marker alone; the pair via `hasUnverifiableParameterRefusal`, a template-less REMEDY through `refusedBaselineRemedy` (#3465).

## `noEchoLeaves` / `noEchoAttributeNames` (v11+)

Written each deploy save by `applyNoEchoPersist` (`src/deployment/deploy-engine/noecho.ts`): segment arrays, no value. A record the deploy WROTE is recomputed, one it did not keeps its field + witness-confirmed leaves (#4831), one with NONE (pre-v11) takes today's template positions. A non-mask stored leaf where today masks is the MIGRATION WITNESS (`witnessNormalize`): `version` certifies no redaction. `noEchoAttributeNames` comes from the DECLARATION (never which attributes hold `***`), unioned with earlier masked names. Spreading writers carry both. `noEchoExactEchoLeaves` (#4656) is echo behaviour: set only by a readback handed `***` there, never cleared by `differs`, kept while in `noEchoLeaves`; reset by a create-only replacement, dropped on update fallback.

## `referenceProvenance` / `outputReferenceProvenance` (v12+)

Per `{{resolve:` token: region, version ids (never a value), READ-route `readVersions` (the upstream record's `versions`). Absent = unknown (v11), `{}` = known; read via `reference-provenance-record.ts` only (malformed = absent) by `recorded-reference-routes.ts` (#4847; a pinned plaintext is never `recordResolvedPair`ed) and #4852's `read-provenance-promotion.ts` / `read-provenance-moved.ts` (`readVersions` ⊄ upstream `versions`; none = no verdict). A WRITTEN record takes this pass's entries (in place, a create-only token unions previous `versions`, cap 8); an unwritten one keeps it (`perResourceSecrets` outlives skips). v11 records gain it once (`provenance-capture.ts`; `versions` needs the physical-id proof). Token-free: O(1), `token-free-state.ts`. `versionsSent` (v18, conditional like 17, #6824) alone lets an update leave a measured write-only key's unchanged reference unsent (`write-only-secret-skip.ts`): stamped only for a Cloud Control create/update's own single version, never by the union rule, a resumed create, the capture or an SDK write; each sender of another version persists the entry sans version arm FIRST (the update arm's write-ahead, `drift --revert`), and a journaled `previousState` or a rollback restore never carries it. `trimmedAt` (no bump, #9413): JSON pointer -> side, where a parameter's binding cut the secret's edge whitespace (`trimmed-references.ts`); a route re-resolving a recorded reference passes it as `ResolverContext.referenceTrims`.

## `unsettledProperties` (v14+, #5380)

Top-level property NAMES only, read via `unsettledPropertiesOf` (malformed = none). Written by the deploy's failure path from `UpdateContext.markUnsettled` (`execute.ts`), unioned, and by every writer of a successful update's `leftUnsettled` (`withLeftUnsettled`: CC names read back unapplied, may still land, #8098); a Cloud Control update re-sends and confirms each past the lag (`late-apply-settle.ts`); rollback never skips such a record as reverted. A name whose record keeps the replaced value is also `unsettledReplacedKeys` (no bump, #9108), refused by `drift --revert`. The next deploy forces each name changed (diff, both no-change skips, `changedProperties`), handing it as `UpdateContext.unsettledProperties`; the rebuilt record clears it (keeping its own `leftUnsettled`), as do `recordAfterRollbackUpdate` (its callers pass the names) and `drift --accept` / `--revert`, keeping a name `ResourceProvider.unsettledInTransition` reports changing. Spreaders carry it.

## `unsettledItems` (v15+, #5498)

Per member path (closed vocabulary: `GlobalSecondaryIndexes`, `Tags`, `DesiredShardLevelMetrics`, `Replicas`, `Replicas[<region>].Tags` with the Region checked against AWS's shape; S3 Express `MetricsConfigurations` / `InventoryConfigurations`; `<name>.ScalableTargets.*`, below; Classic ELB `<key>.heldBefore` per policy key, policies the latest unsettled update's pre-write read held and no record or template defines, a listener attaching one owning only the attachment (unread: cleared), left out of a converge's previous side and ignored by `drift --revert`, #8921; and `Policies.stickinessSent`, `<name>|<attribute>=<value>` for stickiness policies updates were about to send under `Policies` that their read did not hold (intent, not an accepted call; each read keeps only earlier entries it shows unchanged), folded into the converge's previous `Policies`, #8972; and `<name>.dropped`, the member paths (a list entry is `-`) an unsettled SDK update dropped, still reset by a re-send, #9794), the item names a failed update's ACCEPTED calls added (`UpdateContext.markAttempted`; never a call that throws), or a kept removal still reads back (`unsettledHeldItems`, #8453). Read via `unsettledItemsOf` only: a path only under a name in `unsettledProperties`, dropping an entry over 255 chars, a path over 100, any malformed field. Written by `recordUnsettledMarks` (`execute.ts`) and the proof (`withUnsettledItems`); a rebuilt record keeps only still-unsettled names' items (`unsettledItemsField`); `withoutUnsettledProperties` strips both. The next deploy passes them in `UpdateContext.unsettledItems` and `readUnsettled`: a live item named here EXACTLY joins the previous side (live ∩ attempted ∖ template is removed). Secret-derived names: `docs/state-schema-internals.md` (v15); `isUsableAttemptedName` never matches one. `<name>.ScalableTargets.<region>.*` (GlobalTable) instead names scaling targets AWS REFUSED to change or list, from a successful update's `leftUnsettledItems` too: no read shows them, so only the provider's next `update()` finishes one, a reported path replaces the recorded one (empty = done), its `delete()` removes them (every delete of a record passes `owedDeleteContext`), and `drift --accept` / `--revert` keep them (`owedItemsOf`).

## `observedProperties` (v3+)

`readCurrentState` per create/update/import, drained at the final save; drift reads it, else `properties`.

## Rollback journal (NOT part of the state schema)

`rollback-journal.json` sits beside `state.json` (own `journalVersion`). One `segment` per failed attempt whose rollback is unfinished: verbatim `CompletedOperation[]` (UPDATE ops carry the ADDITIVE `previousResourceType`, #2668, `forwardUnsettledValues` for keys left unsettled, redacted like `attemptedProperties`, #8726, and replacements `nameGeneration`) plus ADDITIVE `failedOperations` (each failed op's `previousState`, resolved `attemptedProperties`, `acceptedWrite` #9326, `sentAsChanged` #9209), and a provider-proven CREATE orphan's `physicalIdRecoveredFromError` + `deletionPolicy` (#1710) (no bump; older classifiers skip the op). A credential rotation carries `readersPresent`; each reading op's start marks it `readerStarted` / `startedReaders` (#8841, no bump; no `readersPresent` or a malformed mark keeps the copy). `cdkd rollback` reads it; popped per replay, deleted by the next success (reduced while an orphan delete fails, #4600), clean rollback, destroy. A NESTED child's success APPENDS a `nested-pending-parent` one (ADDITIVE reason, `previousOutputs`, `previousNestedStackTags` restored or rows marked, `previousConditionVerdicts`, no bump) its parent's revert replays by `runId`; the ROOT's success deletes descendant journals (#3754). Unknown `journalVersion` errors. A segment's `leftLiveCopies` (#9767: copies a template's policy kept live that state names nowhere, with their reads, saved onto the segment below the one whose rollback left them before the step's state save, and carried down by each pop) bumps to `journalVersion` 2 only while one exists (a pop, drop or reduction that removes the last returns it to 1); every other journal stays 1. A segment's `leftAttempts` (#9838: newer failed updates left as AWS holds them, with what each sent in its journaled, masked form) is additive, no bump.

**Secret redaction.** Its `properties` / `attemptedProperties` / `previousState` take `state.json`'s redaction (a public `String` / `StringList` ssm value stays resolved). The replay RE-RESOLVES them before `create()` / `update()`, re-redacting the rebuilt record.
