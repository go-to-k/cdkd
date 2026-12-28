---
description: cdkd provisioning layout - registry, helpers, pre-flight tables, providers
paths:
  - 'src/provisioning/**'
---

# Key Files and Directories - src/provisioning

Provider contract: [providers.md](providers.md). Deletes: [provider-delete-path.md](provider-delete-path.md). Index: [code-layout.md](code-layout.md).

## Important Files

- **register-providers.ts** - Registers lazy **provider-classes.ts** exports (#4521). **rds-parameter-group-provider.ts**, **secretsmanager-secret-target-attachment-provider.ts**, **secretsmanager-{resource-policy,rotation-schedule}-provider.ts** (#8351), **lambda-{version,alias}-provider.ts** (#8357), **elbv2-listener-rule-emulator-provider.ts** (#8391; OIDC helpers: **elbv2/oidc-secret.ts**, #8399): emulator-only.

- **provider-registry.ts** - The ROUTING decision: Custom Resource -> CR provider; a `provisionedBy: 'cc-api'` record -> CC, STICKY unless `wouldReturnToSdkProvider` (also `cdkd diff`'s) says no (escapes: `STICKY_CC_MIGRATION_EXEMPT` in **provider-registry/sticky-exempt.ts**, read as TEXT by 2 generators, #2719; differing ids: strict normalizer, **sticky-exempt-physical-id.ts**, #5654); an SDK provider with no SDK-unwired property -> it; else -> CC, unless `NON_PROVISIONABLE` / `disableCcApiFallback` refuse. **DELETE logic too**, `integ-destroy`-scoped. Bodies: **provider-registry/** (#5835), same scope.

- **name-lookup.ts** - `lookupNames` helpers (#4705); `withApiLimit` is PROCESS-wide per API key.

- **import-helpers.ts** - `resolveExplicitPhysicalId`, `normalizeAwsTagsToCfn` (strips `aws:` tags).

- **data-delete-intent.ts** - CDK auto-delete tag keys. S3 empties, ECR sends `force`, ONLY with the tag, `EmptyOnDelete: true` or `DeleteContext.forceDataDelete`.

- **region-check.ts** - `assertRegionMatch()`: unset/empty -> no-op; mismatch or unresolvable client region -> non-retryable refusal.

- **config-shape.ts** - Shape guards for CFn config blocks, else a malformed container defaults (#1471). **A TRUTHINESS gate skips a FALSY malformed container: gate on `!= null`.** `onUnusable` (warn + default) is for UPDATE-path sites ONLY, as a rollback replays `update()` with a STATE record as desired.

- **attribute-map.ts** - `definedAttributes(entries)` DROPS every `undefined` / `null`: **an attribute cdkd could not read back must be ABSENT** (a recorded `''` shadows the live-read arms); AWS's empty string is KEPT. LEAF (#3077).

- **attribute-timestamp.ts** - `isoTimestampAttribute(date)`: ISO UTC without `.000`, as CFn; `undefined` if none / invalid. LEAF.

- **auxiliary-failure.ts** - `markAuxiliaryFailure`: a failing AUXILIARY write in a provider's `create()` is anchored to an id no template spells, so the name-collision classifier never credits it ([name-collision-classification.md](name-collision-classification.md), #3826); `isAuxiliaryFailure` is what `withRetry` latches to carry the mark (#3972); `isAuxiliaryMarkOf(link, RETRY_AUXILIARY_OWNER)` tells its mark from a provider's (#3984). LEAF.

- **created-resource-sink.ts** - `{report,retract}CreatedResource`: the `markCreatedBeforeFailure` proof in an engine-owned AsyncLocalStorage sink, surviving the deadline that drops a late marked error (#5511). `execute.ts` scopes one sink per CREATE / UPDATE and reads it on the failure save for that operation's own unmarked `ResourceTimeoutError` (`settleReportedCreates`, `deployment/deploy-engine/execute/helpers.ts`); one after that save is lost. A retraction falls back to the earlier report; cleared on state write (`clearCreatedReport`); keyed by id + type.
- **cloud-control/managed-stack-settle.ts** - reads the service's stack after CREATE (EB, #8173): failed = FAILED create; unreadable = kept, warned.
- **cloud-control/failed-create-recovery.ts** - CC CREATE FAILED, no id, AWS acted (#8179): adopts its own.
- **cloud-control/create-slot.ts** - before a CC CREATE of a type AWS makes one at a time (PCS cluster, #9005): `keyed-line.ts`, then list; no re-send. Also spaces rate-limited creates (HealthLake).

- **lambda-policy-turn.ts** - one policy change per Lambda at a time.
- **licensed-name-holder.ts** / **surviving-holders.ts** / **inline-parent-{holders,child-delete}.ts** - Holder a create takes back (#6655) / a delete leaves (#7371) / in a parent's property (#8920).

- **delete-started.ts** - `markDeleteStarted`: a `delete()` that changed the resource (detach, disable) before a refused terminal call marks the error, so a replacement's `replacedDeleteFailureVerdict` reads `'unconfirmed'` and a rollback never re-adopts the stripped survivor (#4946). Mark after a strip whose failure propagates. LEAF. **old-delete-first.ts**: a delete-first `update()` reports its old delete (#9437).

- **restore-source-guard.ts** - Refuses restoring from the cluster/DB instance or its auto snapshot/backups pre-delete (#5628); unrecorded ids: `deployment/restore-source-identity.ts`; LEAF.

- **create-only-credential-attributes.ts** - Attributes AWS returns only at create (`AWS::IAM::AccessKey` `SecretAccessKey`, #8832): stored `***` like a `NoEcho` response.
- **nested-output-credentials.ts** - Which nested `Outputs.<Key>` carry a child credential (#7409): the `secretNamedAttributes` judge (16-char embedded floor) and the read-side heal of an output a row's list omits (no list, or a non-empty one: #3869 lists are indistinguishable from judged ones). `credentialValueJudgeOf` is the same judge over export values, for the exports index's `credential` marker (#7831: `export-index-store.ts`, `import-value.ts`, scrub). Provider-graph free. A LEAF but `secret-physical-id.ts`

- **not-gone.ts** - `markNotGone`: a delete failure not the resource's own not-found; already-deleted classifiers refuse it, retries untouched (#5228). LEAF.

- **ec2-instance-state.ts** - `isSettledInstanceState`: not `pending`/none.

- **changed-properties-consumers.ts** - `changedProperties` readers (#5112) whose readback returns the keys get its NoEcho one. LEAF.

- **iam-policy-targets.ts** - every IAM principal list is read here (#3878); malformed is refused before ANY call; only a secret-derived RECORDED list on a ManagedPolicy / InstanceProfile / User `Groups` UPDATE is read from IAM. `IAM::Policy` / `UserToGroupAddition` have no live source: the engine DROPS an UNCHANGED reference from their update's recorded side (`withUnchangedSecretPrincipalLists`, #4064) (never substitutes the resolved name, read as already attached after a rotation, nor across a `GroupName` / `PolicyName` change) and they refuse the rest; every create refuses it. LEAF.
- **policy-document-content.ts** - the QueuePolicy / TopicPolicy failed-create deletes' shared document handling (#4612). `policyContentKey` compares IAM-equivalent spellings as equal (SQS stores a bare account id as its root ARN). `attemptedPolicyDocument` settles the entry (`unusable`) ONLY on a failure known to be permanent (missing or masked document, not-found secret, a non-retryable cdkd refusal, the token-scan refusal; a nested child's ambiguous region is `retry`); every other failure is `retry` (entry kept), so an access problem never settles it. LEAF.
- **secret-reference-immutable.ts** - `unchangedBehindSecretReference`: what an `update()` immutable-name guard, and `CloudControlProvider.update`'s patch, consult (#4275): state keeps a secret-derived name as `{{resolve:`, `update()` gets plaintext. Compare with the PHYSICAL ID's name; else only a key the ENGINE always replaces qualifies; a recorded `***` or no masker keeps the refusal. It cannot see a ROTATED secret: a key whose DESIRED value addresses writes needs AWS to confirm (`DBProxyTargetGroup`'s ARN, a Schedule's `cdkd:CreationDate` + target + role); unconfirmed is a plain `ProvisioningError`, never the typed one `--replace` makes a create.
- **immutable-property-guard.ts** - create-only guards (#8092): template path, removal/addition too (`awsDefault`); state-borne, two declared values; `warnImmutablesKeptOnRevert` warns on drift (#8115).
- **secret-principal-resolution.ts** - `resolveSecretDerivedPrincipals`: an `IAM::Policy` / `UserToGroupAddition` DELETE resolves a recorded secret-reference principal list to the CURRENT value's names, only under `DeleteContext.resolveSecretDerivedPrincipals` (a destroy, never a deploy) and only a token `local` under the producer-region evidence (#4150) or whose v12 record names its region (#4879) - only the latter when that evidence is incomplete (#4887). Fail-safe: else skip; maskers cover every printed name and cause.

- **tag-list.ts** - provider `Tags` diffs read both sides here (#3994): malformed desired is refused before ANY call, malformed recorded is ADD-only.

- **redacted-delete-address.ts** - A delete ADDRESSING a resource through a recorded property must not send cdkd's own redaction (`***` or a `{{resolve:...}}`) to AWS (#3952): an unknown name often answers not-found (read as DELETED). Unredacted source first; else `redactedDeleteAddressSkip`. A delete-then-create caller ABORTS on that skip. `CustomResourceProvider` keeps its own ServiceToken arms.

- **state-orphan-remedy.ts** - `stateOrphanRecordRemedy`: the `cdkd state orphan` a delete skip names (#4602). Whole-stack only on `DeleteContext.stackDestroy`, else `--resource <logicalId>` (a whole-stack drop re-creates everything).

- **recorded-identity.ts** - by-name delete vs recorded AWS-minted id (#6655); denied read: **identity-read-denied.ts**.

- **composite-id.ts** - Refusal guard for COMPOSITE physicalIds (#1672). An unescaped separator in a segment passes every guard with the wrong ARITY, and destroy deletes the wrong resource. `packCompositeId` is the ACTION (throws, or warns-and-packs on state replay); `compositeIdSeparatorRefusal`: the PREDICATE, for `import()` paths that warn-and-SKIP. A type whose readers all ANCHOR on a recorded segment need not pack: `AWS::Glue::Table` builds `<db>|<table>` directly (`segmentAfterAnchor`; `|` allowed; unanchored id skipped; #3892), and `AWS::Route53::RecordSet` its id, the name anchored on the recorded `Name` / `Type` (#3890).

- **stack-tags.ts** + **stack-tag-targets.ts** - stack tags merged pre-diff (#6871); create-only: **in-place-tag-types.ts**, **cloud-control/create-only-tag-services.ts** (#9081); row tags: **providers/nested-stack/row-tags.ts**, spelled by `deployment/secret-redaction/nested-stack/row-tag-spellings.ts` (#6893).

- **nested-stack-messages.ts** - What `NestedStackProvider.delete` THROWS on child-destroy errors. **Must stay a LEAF, no imports**: importing it from the provider closes a cycle through `destroy-runner.ts`. Both callers classify by MESSAGE: an already-deleted phrase reads as success, DROPPING the row.

- **replacement-protection-advice.ts** - What a provider says INSTEAD of "re-deploy with `--replace`" for a protected resource (#2610): the engine's DELETE never sets `DeleteContext.removeProtection`, so AWS refuses. Callers owe `evidence` naming the BAG read, and a flag-only `disable.command`. Also gates pasteable `aws ...` values: `renderDisableCommand`, or the tagged `pasteableAwsCommand` (#3136). Both insert the run's `--profile` after every `aws` word; a HAND-BUILT `aws` command must call `withPasteableAwsProfile` (#3959) and hold each template- or state-borne value to `isInertUnquoted` AND `isAwsCliLiteral` (a `file://` prefix, shorthand `@=` or leading `-` is acted on by the CLI whatever the quoting, #4199); an AWS-minted or cdkd-generated value needs neither.

- **final-snapshot.ts** - `DeletionPolicy` / `UpdateReplacePolicy: Snapshot`. ATOMIC types thread `DeleteContext.finalSnapshotIdentifier`. `CloudControlProvider.delete` hands an RDS cluster / instance or Neptune cluster to its SDK provider (`src/provisioning/cloud-control/sdk-delete-delegate.ts`, CC region) under `Delete`, `skipFinalSnapshot` or that id (#7906: their handlers always snapshot), a cache cluster under the id only (#7915); else fail-closes on the id. `effectiveDeletionPolicy` applies CFn's ABSENT default (`Snapshot` for an RDS cluster or standalone instance) where a DeletionPolicy is CONSUMED, never where recorded (#4030). **Atomic and pre-delete sets stay DISJOINT**: atomic is tested first.

- **drift-declared-projection.ts** - Declared-member drift; skips filled defaults (#6854).

- **emr-configuration.ts** - CFn -> SDK `AWS::EMR::*` converters (SDK DROPS unknown members); strip group `Action.Market` (#7912).

- **dynamodb-warm-throughput.ts** - `coerceWarmThroughput`'s `spec` presence IS the sendability predicate for both DynamoDB providers; `isWarmThroughputDecrease` fails OPEN on an unreadable live block (AWS rejects a LOWERING `UpdateTable`).

- **dynamodb-contributor-insights.ts** - ONE reader for the table-level and per-index `ContributorInsightsSpecification`. The per-index block is NOT a `GlobalSecondaryIndex` member (`UpdateContributorInsights` + `IndexName`); read-back is GATED on the desired entry declaring it (#1782).

- **dynamodb-stream-members.ts** - `StreamSpecification.ResourcePolicy` / `.Tags` are NOT SDK `StreamSpecification` members: they go to the STREAM arn, re-applied to the re-read `LatestStreamArn` after a `StreamViewType` change mints a new one. The plan's ORDER is a contract (delete first, put last); an unreadable member is REFUSED on a template-path update (an access grant, #3458).

- **dynamodb-vector-indexes.ts** - `VectorIndexes`, both DynamoDB types (#2762): `UpdateTable` has Create / Delete only, one per call, so a same-name change is REFUSED pre-flight; planned on the LIVE list.

- **dynamodb-index-busy-delete.ts** - The index-busy `DeleteTable` rule BOTH DynamoDB providers read; it is TRANSIENT. Classified by MESSAGE: AWS reports a plain `ResourceInUseException` for terminal conflicts too. The settle poll warns and RETURNS on timeout (a throw would STRAND the resource) and **runs PER RETRY**, so the budget is PER CALLING TYPE.

- **remove-protection-types.ts** - `--remove-protection` help. **remove-protection-types.test.ts** binds provider reads (#2660) to **protection-flags.ts**. **recorded-protection.ts** narrows the prompt values for replacement (#2610). **unmeasured-protection.ts** blocks deletion of an unclassified protected resource even with `--remove-protection`.

- **providers/ambiguous-create.ts** - For a CREATE with no idempotency token (#2080): `withoutServerErrorRetries` stops the SDK replaying a 5xx on the create client, and `AmbiguousCreateLatch` arms only on an AMBIGUOUS create failure, so the next attempt looks first; a lookup only REPORTS: a name is not attribution (locks per state location, names per account+region). `orphan-report.ts` is the shared lookup+report step; `{iam,lambda}-create-client.ts` build their create clients.

- **providers/create-token-ledger.ts** - A create token the service binds for the resource's LIFETIME (EFS `CreationToken`) comes from `reserveStackCreateToken`, folding in the stack's ledger nonce (#4438); a new such type joins `LEDGER_TOKEN_RESOURCE_TYPES`, passes `resourceType`, sends through `sendTokenCreate`, calls `noteTokenCreated` and has a lookup (`create-token-holders.ts`). Any path letting such a resource go while it exists must replace the nonce and drop its `sent` entry (`deleteState` deletes the ledger; `cdkd orphan` and `noteRetainedResource` from a Retain arm letting the current resource go rotate it; never one about an earlier op's copy), or the stack's next create is handed it back or refused. A `sent` entry stays until its deploy succeeds; one an EARLIER run left goes only when AWS proves its token made nothing outside the record. An unreadable or unwritable ledger REFUSES the create; never use the nonce-free token.

- **providers/deletion-protection-compensation.ts** + `deletion-protection-compensation/**` - Undoes a `--remove-protection` flip whose delete then failed TERMINALLY (#2204). A new flip site wraps its delete in `deleteWithProtectionCompensation`, flips through `observeThenDisableProtection` (a pre-flip readback, never state) and sets `flip.deleteAccepted` once AWS takes the delete (on CC, per attempt, once the handler may be deleting: abandoned wait, ambiguous handler code, or a conflict after such an attempt); else a failed destroy leaves the guard silently stripped.

- **providers/db-instance-modify-retry.ts** - Resends a `ModifyDBInstance` or role call refused as not `available`; a succeeded one only on an SDK replay (#5194); roles: **db-associated-roles.ts**.

- **ec2-termination-protection.ts** - `--remove-protection` for `AWS::EC2::Instance`: the modify WRITE lags the delete READ, so both routes flip off AND retry the delete. The FIRST flip goes through `observeThenDisableInstanceApiTermination`, else the compensation (#2204) records nothing. A CC-routed protected ASG goes to `ASGProvider.delete`.

- **ec2-volume-delete.ts** - CC deletes `AWS::EC2::Volume` via `DeleteVolume`: the handler may snapshot, then hang (#3455). Region check outside `try`; a timeout: marked abandoned.
- **cloud-control/write-only-delete-parameters.ts** - A write-only DELETE parameter never reaches the CC handler (#7514): one verdict per snapshot candidate; a `forwarded` row runs only if declared, waits until gone, answers `use-cloud-control` when a live read shows it moot (RDS replica: never skip a handler snapshot, #7515). **model-dependent-deletes.ts** (#8172): a handler reading the previous model gets CFn's measured calls too; **global-table-mrsc-delete.ts** (#8541): a STRONG GlobalTable -> its SDK provider.
- **cloud-control/parent-slot.ts** - a parent's ONE slot keyed by a value-naming id (#8076); each `overwrites-slot` held-key row needs an entry.
- **cloud-control/update-conflict-resend.ts** - re-runs a CC update failed `ResourceConflict` (#8748); a rollback re-sends its own (`replay-retry.ts`).
- **cloud-control/late-apply-settle.ts** - an update re-sending or removing (#8464) an unsettled name, a CC revert (`deployment/rollback-executor/forward-removals.ts`, #8493) or deploy (`deployment/deploy-engine/update-in-place/pending-removal-readds.ts`, #8509) re-adding what a removal may still undo, is confirmed by reads over a window past the measured lag (#8098); only it waits; then a revert fails non-retryably, a deploy warns, keeping the names. **settled-lists.ts** classifies lists AWS pads; **kms-key-spelling.ts** compares a key ARN and its bare id (#9104). **late-service-defaults.ts**: an undeclared member AWS moves from an interim value after the create; `canonicalizeDriftPair` raises such a baseline to the default (#9273).
- **cloud-control/cleared-sibling-resend.ts** (#8175) - re-sends once an unchanged key the snapshot held, the read-back lacks.
- **ipam-pool-cidr-release.ts** - CC `IPAMPoolCidr` delete refused (allocations): waits out own-account same-region DELETED VPCs/subnets (#5975).
- **cloud-control/sdk-pre-delete-parity.ts** (#8649; **sdk-pre-delete-steps.ts**, #8667) - sdk-coverage SDK delete steps on CC; **cloud-control/sns-topic-subscriptions.ts** (**sns-topic/unsubscribe-before-delete.ts**, #8229); **kms-pending-window.ts** (#8651).

- **guardduty-detector-patch.ts**, **apigwv2-body-import-patch.ts** (**update-apigwv2-reimport.ts**), **elbv2-listener-rule-patch.ts**, **rds-option-group-patch.ts**, **cc-read-back-{empty-keys,default-paths,exclusive-keys,respelled-strings}.ts**, **cc-declared-read-only-paths.ts**, **cloud-control/declared-read-only.ts**, **update-absent-declared-keys.ts**, **read-masked-members.ts**, **cc-read-model-rows.ts**, **cc-switch-removals.ts**: patch fixes. **cc-model-validation-empty-key-retry.ts**: drops undeclared empties (not fixed or an object's last: **cc-emptied-parent-removals.ts**); one, none below create-only (**cc-create-only-empty-member.ts**); deploy/replay: minus subtrees AWS names (**cc-named-member-retry.ts**; **cc-patch-model.ts**), or kept top-level members (**cc-kept-undeclared-retry.ts**), then subtrees holding `{}` (**cc-undeclared-subtree-retry.ts**), then what sits beside a declared member AWS names (**cc-exclusive-sibling-retry.ts**, reverts too), respelled docs, omitted enablers (**cc-read-model-omitted-enablers.ts**; **cc-unread-declared-keys.ts**). **cc-live-held-removals.ts**: stale removal refusals. **cloud-control/read-model-reconcile.ts** (**cc-read-model-refusals.ts**): `aws:` tags, unset members. **cloud-control/update-live-read.ts**.
- **cloud-control/elb-classic-policy-detach.ts** - Classic ELB: keeps live Policies, re-attaches what trips the handler; bare-Reference SSL policy if listed. **cc-service-added-entries.ts** (#9006). **service-tag-types.ts**: updates CC refuses (**service-api-update.ts**, **rollback-tag-ownership.ts**). SC Tags (**sc-provisioned-product-tags.ts**); own API: Omics workflows (**omics-workflow-update.ts**), Connection endpoints (**connection-connectivity.ts**), Redshift system tables (**redshift-system-tables.ts**). **datasync-secret-move.ts** (#8907).

- **lambda-late-log-delivery.ts** - Re-creates a log group: `invokeLambda` opens 15 s for `/aws/lambda/<name>`, a deleted function passes it to its `LoggingConfig.LogGroup`, whose delete re-deletes a Lambda-shaped one. Keyed account+region+name per process. LEAF.

- **delete-gone-wait.ts** - The wait after an accepted delete whose resource holds its NAME while deleting (#3872, #7420). A cap, Ctrl-C or unreadable status warns and RETURNS; only a caller-named TERMINAL status (Firehose `DELETING_FAILED`) throws (record kept).
- **status-read-again.ts** - `readsStatusAgain`: the catch of a status read in a wait after an accepted write reads again on a throttle, 5xx or dropped connection. Throwing there re-sends a delete AWS then refuses. A refused second delete is joined only on the resource's own status (`src/provisioning/final-snapshot/in-flight-delete.ts`); a new waiting delete needs a verdict in `tests/unit/provisioning/delete-in-flight-verdicts.ts` (#8947).

- **unsupported-types.ts** + **.generated.ts** - Pre-flight unsupported-type refusal; generated: Tier 3 (`NON_PROVISIONABLE`). `--allow-unsupported-types` routes named types via CC. `SDK_PROVIDER_NON_PROVISIONABLE_TYPES` (hand-written): REGISTERED types the audit drops from Tier 3; the CC auto-route reads both via `hasNoCloudControlHandlers` (#3871). Emulator, warn-only: **emulator-cc-noop-types.ts** (#8351).

- **property-coverage.ts** + **.generated.ts** - Reporting and routing, not rejection; generated from schema fixtures. `--prefer-sdk-route` opts named entries back INTO the drop (SDK path). **An accepted drop is not RECORDED either** (#2750): the allow set is per `<Type>:<Prop>`, the ROUTE per RESOURCE, so ONE un-allowed drop routes the whole resource via CC. Both narrowings KEEP an un-allowed drop; the WRITTEN record keeps a CREATE-ONLY drop, else an ADDITION on a flag-ful redeploy. The COMPARISON drops it once a deploy stops accepting it or the provider starts writing it (#5572); the engine refuses it unopted (#2790). A property in NEITHER map ROUTES as a drop unless read-only, allow-listed, CFn-ignored (`cfn-ignored-*.ts`, #7587; `cfn-ignored-keys.ts`), on a type with no CC route, or held unchanged by the state record (every existing-resource caller threads the record's bag; narrowings stay schema-known only) ([design](../../docs/design/3713-route-unrecognized-properties.md)).

- **sdk-unmodelled-nested-paths.ts** - Nested members of a HANDLED top-level the SDK route cannot send (unmodelled by the SDK client, or unsent by the provider, #6690); an entry leaves once both hold (#6932): one present routes the resource through CC via `findValueRoutedProperties` (routing only, never the record or diff narrowings); the sdk-wire harness exempts each declared path. Declare only on a type CC can take over; one outside `STICKY_CC_MIGRATION_EXEMPT` stays on CC for good. LEAF.

- **mutually-exclusive-properties.ts** (top level), **required-alternatives.ts** (any depth, measured `oneOf`/`anyOf`, #7942) - Pre-flight rejection of COMBINATIONS AWS refuses (else `NO_CHANGE` forever). **Presence is load-bearing**: pre-flight runs BEFORE intrinsic resolution, so a key behind an intrinsic is UNKNOWN.

- **custom-resource-payload-types.ts** - JSON types of a custom resource's `ResourceProperties` (#6309): `typedPayloadLeavesOf` reads positions an `Fn::GetAtt` served off the TEMPLATE bag, `serializeResourceProperties` stringifies every other number and boolean. Unknown positions keep the pre-#6309 rule
- **custom-resource-secure-references.ts** - Pre-flight refusal of a SECURE dynamic reference (`secretsmanager` / `ssm-secure`) in a custom resource's properties (a SPLIT token counts by opener), unsupported by CFn (#3976). Plain `ssm` ok. Template path only.

- **cc-top-level-removals{,-batch-*}.ts** - CC removal verdicts; `refuse-*` rows refused at plan (#8037), `omitRemoval` kept rows left out of the CC patch (#8169) and a revert's re-add (**cc-kept-removal-revert.ts**, #8765). **cc-write-only-removals.ts**: write-only keys, unless measured (#8081) or a sent alternative supersedes (`cc-write-only-alternatives.ts`, #8196); **cc-readback-omitted-removals.ts**: keys CC never reads (#8171); **cc-read-model-aliases.ts** / **cc-paired-spelling-writes.ts**: a deprecated key CC reads back elsewhere, or keeps beside a written one (#8696, #8801). **cc-update-refused-members.ts**: required write-only members CC re-sends, refused/warned at plan (#8140), and a required write-only create-only top-level key (#8754).
- **nested-required.ts**, **top-level-required.ts**, **(nested-)undeclared-properties(-measured).ts**, **closed-object-members.ts** + **.generated.ts** - Refusal of a nested block lacking a `required` member (#1802), a missing top-level one (#7571), or a key (#7573) or closed-object member (#7944) schema + live `DescribeType` lack. **Schema is not proof CFn enforces**: `CFN_ENFORCED_*` = MEASURED. Every registry type is gated where a CREATE change set measured a refusal (`CFN_REFUSED_*`, #8099; `path-trie.ts` tries).
- **property-shape.ts** + **.generated.ts** - Refusal of a list where the schema wants an object, or the reverse (#4357), only where it admits one kind (a type list, intrinsic, or legacy type w/o `handlers` passes) or a CREATE change set measured a refusal (`CFN_REFUSED_*`, #8099).
- **schema-scalar-coerce.ts** + **property-scalar-types.generated.ts** - Scalar converted/refused as CFn does (#7896); every sent or compared bag via `deployment/scalar-coerce.ts`.

- **interrupt-watch.ts** - The ONE SIGINT watch of every bounded wait, plus `InterruptedWaitError` and the cause-chain classifier (no depth ceiling). A bare `Error` is a resource failure, ROLLED BACK on Ctrl-C. ONE STICKY latch, cleared only by a COMMAND scope and armed only inside it, never on `process.listenerCount('SIGINT') > 0` (a peer waiter's listener arms it).
  - **A lock-holding command must release BEFORE unregistering its SIGINT handler.** `cli/commands/destroy-runner/under-lock.ts` re-syncs `result.interrupted` GATED on `statePreserved`: **a stack whose state was deleted never reports `interrupted`**. Each signal has ONE owner: PER-STACK is `result.interrupted`, PER-RUN is the watch, and the exit code ORs in `stoppedEarly`.

- **describe-type.ts** - Shared `cloudformation:DescribeType`, THROTTLE-ONLY retry, for every schema reader and `export.ts`. ONE process-wide limiter (`DESCRIBE_TYPE_MAX_IN_FLIGHT`, #3718); prefetches never block awaited ones. **Resolve the client when SCHEDULING** (a queued task runs in another stack's scope). `hasNoRegistrySchema()`: the ONE list of schema-less types. Under `--aws-emulator` a stub (no `additionalProperties`) is a registry miss (#8366).

- **write-only-properties.ts** - Resolves `writeOnlyProperties` (cached); on failure, uncached `write-only-snapshot.generated.ts`, refusing what it lacks (#7253). `CloudControlProvider.update` strips them from PREVIOUS; an UNCHANGED key stays if it holds a create-only path overlapping a write-only one (`getTopLevelKeysHoldingUnreadableCreateOnly`: CC refuses it, #4416), or its handler keeps it omitted and acts on/refuses a re-send (`getWriteOnlyKeysKeptWhenOmitted`, #6709, #6788; handler-immutable create inputs, **write-only-kept-immutable.ts**, #8749; Fargate Batch: its #6822 keys always; `everyKeyBut` keys, **write-only-travel.ts**, follow any unmeasured sibling, #8485), or write-only only via nested members it lacks (`nested-write-only-keys.ts`). A `{{resolve:` one is left out only if the ENGINE names it (`UpdateContext.unchangedWriteOnlySecretProperties`, #6824). `tryGetTopLevelWriteOnlyProperties`: "none" vs "unknown" (`undefined`, #8015); the diff fails closed on unknown (#3803). Snapshot-free `tryGetLive…`: `drift --revert` only (#7240).

- **read-only-properties.ts** + **getatt-attributes.generated.ts** - Import attribute narrowing. **Certify `getTopLevelAttributeNames`, never `readOnlyProperties` alone**: `Fn::GetAtt` also reads the table's writable properties (#3735). `undefined`: "could not find out", an empty set "none" (`new Set()` on failure re-opens disclosure). Only `getReadOnlyPropertyPaths` answers a FAILED lookup from the lazy `read-only-snapshot.generated.ts` (#8009); emulator miss: all (#8366).

- **cc-import-identifier.ts** - Turns `import()`'s CFn id into the `|`-joined CC id of a COMPOSITE `primaryIdentifier` (live schema, else ordered `primary-identifier-snapshot.generated.ts`; #3672, #8359). RECORDED; refused when the template cannot supply exactly the other fields.

- **cc-autoroute-update-remedy.ts** - The note on an UPDATE this deploy moved from its SDK provider to CC (#4904). It names the cause CONDITIONALLY and must carry no phrase `isNotFoundMessage` or the retryable table matches.

- **slow-cc-operation-timeouts.ts** - Per-(type, operation) budget: schema value (`handler-timeouts.generated.ts`) or 120m, plus FLOORS; the ONE source for the CC poll cap and both outer deadlines.

- **resource-timeout-registry.ts** - The resolved `--resource-timeout`: per-type override > explicit global > `undefined`. The compile-time 30m default never leaks in; only an explicit user value lifts an inner waiter's floor.

- **create-only-properties.ts** - Create-only resolution, per PATH: a nested entry replaces only when its value changed. **The fallback is as good as the registry schema**: a path AWS refuses to update but the schema leaves mutable (`AWS::EC2::Volume`, #1356) needs a hand rule (+ `STATEFUL_TYPES` if data-bearing) or a measured `replace` row in `REPLACEMENT_EVIDENCE`, which `withSpecReplacementPaths` adds to EVERY answer (#7070). `causesReplacement` alone is unreliable. A failed lookup resolves the committed `create-only-snapshot.generated.ts`, uncached (the live one wins later). **A prefetch's owner must `cancel()` it when its diff is done**, on every path: an in-flight one holds the event loop and the DescribeType quota.

- **stateful-types.ts** - Guard reviewed types (#615) and candidates in **unreviewed-safety.generated.ts**. Hedge unproven loss. **cloud-control/create-held-key.ts** checks candidate create identifiers before sending and on return.
