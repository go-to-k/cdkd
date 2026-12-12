---
description: cdkd provisioning layout - registry, helpers, pre-flight tables, providers
paths:
  - 'src/provisioning/**'
---

# Key Files and Directories - src/provisioning

Provider contract: [providers.md](providers.md). Deletes: [provider-delete-path.md](provider-delete-path.md). Index: [code-layout.md](code-layout.md).

## Important Files

- **register-providers.ts** - Which types HAVE an SDK provider (`provider-registry.ts` decides which RUNS), from the classes **provider-classes.ts** re-exports, loaded on demand (#4521).

- **provider-registry.ts** - The ROUTING decision: Custom Resource -> CR provider; a `provisionedBy: 'cc-api'` record -> CC, STICKY unless `wouldReturnToSdkProvider` (`cdkd diff`'s too) says no (escapes: `STICKY_CC_MIGRATION_EXEMPT` in **provider-registry/sticky-exempt.ts**, read as TEXT by 2 generators, #2719; differing ids: strict normalizer, **sticky-exempt-physical-id.ts**, #5654); an SDK provider with no SDK-unwired property -> it; else -> CC, unless `NON_PROVISIONABLE` / `disableCcApiFallback` refuse. **DELETE logic too**, `integ-destroy`-scoped. Bodies: **provider-registry/** (#5835), same scope.

- **name-lookup.ts** - helpers for `lookupNames` (#4705). `withApiLimit` is PROCESS-wide per API key, so `deploy --all` shares one limit; a new lookup must go through it.

- **import-helpers.ts** - `resolveExplicitPhysicalId` + `normalizeAwsTagsToCfn` for `import()`. The normalizer strips `aws:`-prefixed tags (false drift).

- **data-delete-intent.ts** - The CDK auto-delete tag keys. S3 auto-empties, and ECR sends `force: true`, ONLY with the tag, `EmptyOnDelete: true`, or `DeleteContext.forceDataDelete`.

- **region-check.ts** - `DeleteContext` + `assertRegionMatch()`: region unset or empty -> no-op; mismatch or unresolvable client region -> non-retryable refusal. Physical ids are mostly region-shared NAMES.

- **config-shape.ts** - Shape guards for CFn config blocks, which else default a malformed container (#1471). **A guard behind a TRUTHINESS gate is skipped by a FALSY malformed container: gate on `!= null`.** `onUnusable` (warn + default) is for UPDATE-path sites ONLY, as a rollback replays `update()` with a STATE record as desired.

- **attribute-map.ts** - `definedAttributes(entries)` DROPS every `undefined` / `null`, as **an attribute cdkd could not read back must be ABSENT**: a recorded `''` shadows the live-read arms forever. An empty string AWS reported is KEPT. A LEAF (#3077).

- **attribute-timestamp.ts** - `isoTimestampAttribute(date)`: a recorded timestamp's ISO UTC text, the `.000` `Date#toISOString` adds DROPPED (CFn shows whole-second APIs without one), `undefined` for no / invalid date. A LEAF (#6242).

- **auxiliary-failure.ts** - `markAuxiliaryFailure`: a failing AUXILIARY write in a provider's `create()` is anchored to an id no template spells, so the name-collision classifier never credits it to the resource ([name-collision-classification.md](name-collision-classification.md), #3826); `isAuxiliaryFailure` is what `withRetry` latches on to carry the mark (#3972); `isAuxiliaryMarkOf(link, RETRY_AUXILIARY_OWNER)` tells its mark from a provider's (#3984). A LEAF.

- **created-resource-sink.ts** - `reportCreatedResource` / `retractCreatedResource`: the `markCreatedBeforeFailure` proof in an engine-owned AsyncLocalStorage sink, surviving the deadline that drops a late marked error (#5511). `execute.ts` scopes one sink per CREATE / UPDATE and, for that operation's own `ResourceTimeoutError` with no mark, reads it on the failure save (`settleReportedCreates`, `deployment/deploy-engine/execute/helpers.ts`); one after that save is lost. A retraction falls back to the earlier report; cleared on state write (`clearCreatedReport`); keyed by id + type.
- **cloud-control/managed-stack-settle.ts** - after CC CREATE SUCCESS, reads the service's own stack (EB, #8173): failed = FAILED create, removed; unreadable = kept, warned.
- **cloud-control/failed-create-recovery.ts** - CC CREATE FAILED, no id, AWS acted (#8179): adopts only its own.

- **licensed-name-holder.ts** / **surviving-holders.ts** - Holder a create takes back (#6655) / a delete leaves (#7371).

- **delete-started.ts** - `markDeleteStarted`: a `delete()` that changed the resource (detach, disable) before a refused terminal call marks its error, so a replacement's `replacedDeleteFailureVerdict` reads `'unconfirmed'` and a rollback never re-adopts the stripped survivor (#4946). Mark after a strip whose failure propagates. A LEAF.

- **restore-source-guard.ts** - Refuses restoring from the cluster/DB instance or its auto snapshot/backups pre-delete (#5628); unrecorded ids: `deployment/restore-source-identity.ts`; a LEAF.

- **nested-output-credentials.ts** - Which nested `Outputs.<Key>` carry a child credential (#7409): the `secretNamedAttributes` judge (16-char embedded floor) and the read-side heal of an output a row's list does not name (no list, or a non-empty one: #3869 lists cannot be told from judged ones). `credentialValueJudgeOf` is the same judge over export values, for the exports index's `credential` marker (#7831: `export-index-store.ts`, `import-value.ts`, scrub). Provider-graph free. A LEAF but `secret-physical-id.ts`

- **not-gone.ts** - `markNotGone`: a delete failure not the resource's own not-found; the already-deleted classifiers refuse it, retries untouched (#5228). A LEAF.

- **ec2-instance-state.ts** - `isSettledInstanceState`: only `pending` / NO state are unsettled. A LEAF.

- **changed-properties-consumers.ts** - `changedProperties` readers (#5112) whose readback returns the keys read get its NoEcho readback. A LEAF.

- **iam-policy-targets.ts** - every IAM principal list is read here (#3878). Malformed is refused before ANY call; only a secret-derived RECORDED list on a ManagedPolicy / InstanceProfile / User `Groups` UPDATE is read from IAM. `IAM::Policy` / `UserToGroupAddition` have no live source: the engine DROPS an UNCHANGED reference from their update's recorded side (`withUnchangedSecretPrincipalLists`, #4064) (never substitutes the resolved name, which after a rotation reads as already attached, nor across a `GroupName` / `PolicyName` change) and they refuse the rest; every create refuses it. A LEAF.
- **policy-document-content.ts** - the QueuePolicy / TopicPolicy failed-create deletes' shared document handling (#4612). `policyContentKey` compares IAM-equivalent spellings as equal (SQS stores a bare account id as its root ARN). `attemptedPolicyDocument` settles the entry (`unusable`) ONLY on a failure known to be permanent (missing or masked document, not-found secret, a non-retryable cdkd refusal, the token-scan refusal; a nested child's ambiguous region is `retry`); every other failure is `retry` (entry kept), so an access problem never settles it. A LEAF.
- **secret-reference-immutable.ts** - `unchangedBehindSecretReference`: what an `update()` immutable-name guard, and `CloudControlProvider.update`'s patch, consult (#4275): state keeps a secret-derived name as `{{resolve:`, `update()` gets plaintext. Compare with the PHYSICAL ID's name; else only a key the ENGINE always replaces qualifies; a recorded `***` or no masker keeps the refusal. It cannot see a ROTATED secret: a key whose DESIRED value addresses writes needs AWS to confirm (`DBProxyTargetGroup`'s ARN, a Schedule's `cdkd:CreationDate` + target + role); unconfirmed is a plain `ProvisioningError`, never the typed one `--replace` makes a create.
- **immutable-property-guard.ts** - create-only guards (#8092): template path, removal/addition too (`awsDefault`); state-borne, two declared values; `warnImmutablesKeptOnRevert` warns on drift (#8115).
- **secret-principal-resolution.ts** - `resolveSecretDerivedPrincipals`: an `IAM::Policy` / `UserToGroupAddition` DELETE resolves a recorded secret-reference principal list to the CURRENT value's names, only under `DeleteContext.resolveSecretDerivedPrincipals` (a destroy, never a deploy: see its JSDoc) and only a token `local` under the producer-region evidence (#4150) or whose v12 record names its region (#4879) - only the latter when that evidence is incomplete (#4887). Fail-safe: else skip; maskers cover every printed name and cause.

- **tag-list.ts** - provider CFn `Tags` diffs read both sides here (#3994): malformed desired is refused before ANY call, malformed recorded is ADD-only.

- **redacted-delete-address.ts** - A delete ADDRESSING a resource through a recorded property must not send cdkd's own redaction (`***` or a `{{resolve:...}}` expression) to AWS (#3952): an unknown name often answers not-found, read as DELETED. Fall back to an unredacted source first; else `redactedDeleteAddressSkip`. A delete-then-create caller must ABORT on that skip. `CustomResourceProvider` keeps its own ServiceToken arms.

- **state-orphan-remedy.ts** - `stateOrphanRecordRemedy`: the `cdkd state orphan` a delete skip names (#4602). Whole-stack only on `DeleteContext.stackDestroy`, else `--resource <logicalId>` (a whole-stack drop re-creates everything).

- **recorded-identity.ts** - by-name delete vs recorded AWS-minted id (#6655); denied read: **identity-read-denied.ts**.

- **composite-id.ts** - Refusal guard for COMPOSITE physicalIds (#1672). The separator is unescaped: a segment holding one passes every guard with the wrong ARITY and destroy deletes the wrong resource. `packCompositeId` is the ACTION (throws, or warns-and-packs on state replay); `compositeIdSeparatorRefusal` is the bare PREDICATE for `import()` paths that warn-and-SKIP. A type whose every reader ANCHORS on a recorded segment need not pack here: `AWS::Glue::Table` builds `<db>|<table>` directly (`segmentAfterAnchor`; `|` allowed; unanchored id skipped; #3892), and `AWS::Route53::RecordSet` its id, the name anchored on the recorded `Name` / `Type` (#3890).

- **stack-tags.ts** + **stack-tag-targets.ts** - stack tags merged pre-diff (#6871); row tags: **providers/nested-stack/row-tags.ts**, spelled by `deployment/secret-redaction/nested-stack/row-tag-spellings.ts` (#6893).

- **nested-stack-messages.ts** - What `NestedStackProvider.delete` THROWS on child-destroy errors. **Must stay a LEAF — no imports, ever**: importing it back from the provider closes a cycle through `destroy-runner.ts`. A builder, not a literal: both callers classify failures by MESSAGE and read already-deleted phrases as idempotent success, DROPPING the row.

- **replacement-protection-advice.ts** - What a provider says INSTEAD of a bare "re-deploy with `--replace`" for a protected resource (#2610): the engine's DELETE never sets `DeleteContext.removeProtection`, so AWS refuses. Callers owe `evidence` naming the BAG read and a flag-only `disable.command`. Also the gate for pasteable `aws ...` command values: `renderDisableCommand`, or the tagged `pasteableAwsCommand` (#3136). Both insert the run's `--profile` after every `aws` word; a HAND-BUILT `aws` command must call `withPasteableAwsProfile` (#3959) or it pastes against the default profile, and hold each template- or state-borne value to `isInertUnquoted` AND `isAwsCliLiteral` (a `file://` prefix, shorthand `@=` or leading `-` is acted on by the CLI whatever the quoting, #4199); an AWS-minted or cdkd-generated value needs neither.

- **final-snapshot.ts** - `DeletionPolicy` / `UpdateReplacePolicy: Snapshot`. ATOMIC types thread `DeleteContext.finalSnapshotIdentifier`. `CloudControlProvider.delete` hands an RDS cluster / instance or Neptune cluster to its SDK provider (`src/provisioning/cloud-control/sdk-delete-delegate.ts`, CC region) under `Delete`, `skipFinalSnapshot` or that id (#7906: their handlers always snapshot), a cache cluster under the id only (#7915); else fail-closes on the id. `effectiveDeletionPolicy` applies CFn's ABSENT default (`Snapshot` for an RDS cluster or standalone instance) where a DeletionPolicy is CONSUMED, never where recorded (#4030). **Atomic and pre-delete sets stay DISJOINT**: atomic is tested first.

- **drift-declared-projection.ts** - Declared-member drift; skips filled defaults (#6854).

- **emr-configuration.ts** - CFn -> SDK `AWS::EMR::*` converters (SDK DROPS unknown members); strip group `Action.Market` (#7912).

- **dynamodb-warm-throughput.ts** - `coerceWarmThroughput`'s `spec` presence IS the sendability predicate for both DynamoDB providers; `isWarmThroughputDecrease` fails OPEN on an unreadable live block (AWS rejects a LOWERING `UpdateTable`).

- **dynamodb-contributor-insights.ts** - ONE reader for the table-level and per-index `ContributorInsightsSpecification`. The per-index block is NOT a `GlobalSecondaryIndex` member (`UpdateContributorInsights` + `IndexName`); read-back is GATED on the desired entry declaring it (#1782).

- **dynamodb-stream-members.ts** - `StreamSpecification.ResourcePolicy` / `.Tags` are NOT SDK `StreamSpecification` members: they go to the STREAM arn, re-applied to the re-read `LatestStreamArn` after a `StreamViewType` change mints a new one. The plan's ORDER is a contract (delete first, put last); an unreadable member is REFUSED on a template-path update (an access grant, #3458).

- **dynamodb-vector-indexes.ts** - `VectorIndexes`, both DynamoDB types (#2762): `UpdateTable` has Create / Delete only, one per call, so a same-name change is REFUSED pre-flight; planned on the LIVE list.

- **dynamodb-index-busy-delete.ts** - The index-busy `DeleteTable` rule BOTH DynamoDB providers read; it is TRANSIENT. Classified by MESSAGE: AWS reports a plain `ResourceInUseException` for terminal conflicts too. The settle poll warns and RETURNS on timeout (a throw would STRAND the resource) and **runs PER RETRY**, so the budget is PER CALLING TYPE.

- **remove-protection-types.ts** - The ONE list every `--remove-protection` help string renders from (SDK types, then the CC registry), bound by `remove-protection-types.test.ts` to the provider files reading `removeProtection` both ways (#2660) and to **protection-flags.ts**: the ONE table of where each type's flag lives and which values are ON, read by the destroy prompt and by **recorded-protection.ts**, the deploy engine's stateful-replacement refusals (#2610), which NARROW it (an ASG blocks a non-forced delete only at `prevent-all-deletion`), never widen it.

- **providers/ambiguous-create.ts** - For a CREATE with no idempotency token (#2080): `withoutServerErrorRetries` stops the SDK replaying a 5xx on the create client, and `AmbiguousCreateLatch` arms only on an AMBIGUOUS create failure, so the next attempt looks first. A lookup only REPORTS: a name is not attribution (locks per state location, names per account+region). `orphan-report.ts` is the shared lookup+report step; `{iam,lambda}-create-client.ts` build their create clients.

- **providers/create-token-ledger.ts** - A create token the service binds for the resource's LIFETIME (EFS `CreationToken`, OAI `CallerReference`, ...) comes from `reserveStackCreateToken`, folding in the stack's ledger nonce (#4438); add a new such type to `LEDGER_TOKEN_RESOURCE_TYPES`. Any path letting such a resource go while it exists must replace the nonce and drop its `sent` entry (`deleteState` deletes the ledger; `cdkd orphan` and `noteRetainedResource` from every Retain arm, deploy and rollback, rotate it), or the stack's next create is handed it back or refused. A `sent` entry is kept until its deploy succeeds (`forgetRecordedCreateTokens` after the final save): earlier reopens the interrupted-deploy refusal; later, a failed-rotation let-go becomes an adoption. An unreadable or unwritable ledger REFUSES the create; never use the nonce-free token.

- **providers/deletion-protection-compensation.ts** + `deletion-protection-compensation/**` - Undoes a `--remove-protection` flip whose delete then failed TERMINALLY (#2204). A new flip site wraps its delete in `deleteWithProtectionCompensation`, flips through `observeThenDisableProtection` (a pre-flip readback, never state) and sets `flip.deleteAccepted` once AWS takes the delete (on CC, per attempt, once the handler may be deleting: abandoned wait, ambiguous handler code, or a conflict after such an attempt); else a failed destroy leaves the guard silently stripped.

- **providers/db-instance-modify-retry.ts** - Resends a `ModifyDBInstance` or role call refused as not `available`; a succeeded one only on an SDK replay (#5194); roles: **db-associated-roles.ts**.

- **ec2-termination-protection.ts** - `--remove-protection` for `AWS::EC2::Instance`: the modify WRITE lags the delete READ, so both routes flip off AND retry the delete. The FIRST flip goes through `observeThenDisableInstanceApiTermination`, else the compensation (#2204) records nothing. A CC-routed protected ASG goes to `ASGProvider.delete`.

- **ec2-volume-delete.ts** - CC deletes `AWS::EC2::Volume` via `DeleteVolume`: the handler can snapshot, then hang (#3455). Region check outside the `try`; a timeout is a marked abandoned wait (already-deleted needles hit logical ids).
- **cloud-control/write-only-delete-parameters.ts** - A write-only DELETE parameter never reaches the CC handler (#7514): one verdict per snapshot candidate (a derived test fails on a gap); a `forwarded` row runs only when declared, waits until gone, answers `use-cloud-control` when a live read shows it moot (RDS replica: never skip a handler snapshot, #7515). **model-dependent-deletes.ts** (#8172): a handler reading the previous model gets CFn's measured calls too.
- **cloud-control/parent-slot.ts** - a parent's ONE slot keyed by a value-naming id (#8076); each `overwrites-slot` held-key row needs an entry.
- **cloud-control/late-apply-settle.ts** - an update re-sending an unsettled name is confirmed by reads over a window past the measured lag, never one read (the handler's read lags: #8098); only such an update waits; at the bound a revert fails non-retryably and a deploy warns, keeping the names (a value AWS never applies must not fail every deploy).
- **ipam-pool-cidr-release.ts** - CC `IPAMPoolCidr` delete refused (allocations): waits out own-account same-region DELETED VPCs/subnets, re-sends (#5975).

- **guardduty-detector-patch.ts** (#4910), **apigwv2-body-import-patch.ts** (#5260), **elbv2-listener-rule-patch.ts** (#6663), **rds-option-group-patch.ts** (#7238), **cc-read-back-{empty-keys,default-paths,exclusive-keys,respelled-strings}.ts**, **cc-declared-read-only-paths.ts** (#6569, #6676, #6818, #8048, #8168): CC patch fixes. **cc-model-validation-empty-key-retry.ts** (#7799, #8078): CC updates/protection flips drop undeclared empty lists/strings (not create/read-only, immutable), one retry on empty-value refusal; deploy/replay: once without undeclared members AWS names (**cc-named-member-retry.ts**, #8165; **cc-patch-model.ts**) + declared respelled docs. **cloud-control/update-live-read.ts** (#8073): live read; throttle-retried, failed read refuses.
- **cloud-control/elb-classic-policy-detach.ts** (#8080, #8138, #8146) - Before a Classic ELB CC update: keeps live Policies in the patch, detaches/re-attaches what the handler trips on; rewrites a read-back SSL policy to its bare Reference only when its other attributes match `DescribeLoadBalancerPolicies`' expansion exactly.

- **lambda-late-log-delivery.ts** - An invoked function's late log delivery re-creates its log group (#7272): `invokeLambda` opens a 15 s window for `/aws/lambda/<name>`, a deleted function carries it to its `LoggingConfig.LogGroup`, and that group's delete re-deletes a Lambda-shaped re-creation inside it. No window, wait or account lookup. Process-wide, keyed by account + region + name. A LEAF.

- **delete-gone-wait.ts** - The wait after an accepted delete whose resource holds its NAME while deleting (#3872, #7420). A cap, Ctrl-C or unreadable status warns and RETURNS; only a caller-named TERMINAL status (Firehose `DELETING_FAILED`) throws (abandoned, record kept).

- **unsupported-types.ts** + **.generated.ts** - Pre-flight unsupported-type rejection; the generated half is the Tier 3 set (`NON_PROVISIONABLE`) from the coverage JSON. `--allow-unsupported-types` routes named types via CC. Hand-written `SDK_PROVIDER_NON_PROVISIONABLE_TYPES` lists REGISTERED `NON_PROVISIONABLE` types the audit drops from Tier 3; the CC auto-route reads both via `hasNoCloudControlHandlers` (#3871).

- **property-coverage.ts** + **.generated.ts** - Property-level REPORTING and routing, NOT a rejection; the per-type `{ handled, sdkUnwired }` map is generated from schema fixtures. `--prefer-sdk-route` opts named entries back INTO the drop (SDK path). **An accepted drop is not RECORDED either** (#2750): the allow set is per `<Type>:<Prop>`, the ROUTE per RESOURCE, so ONE un-allowed drop routes the whole resource via CC. Both narrowings KEEP an un-allowed drop; the WRITTEN record keeps a CREATE-ONLY drop, else an ADDITION on a flag-ful redeploy. The COMPARISON drops it once a deploy stops accepting it or the provider starts writing it (#5572); the engine refuses it unopted (#2790). A property in NEITHER map ROUTES like a drop unless read-only, allow-listed, CFn-ignored (`cfn-ignored-*.ts`, #7587; `cfn-ignored-keys.ts`), on a type with no CC route, or held unchanged by the state record (keeps an existing deployment on its route, so every existing-resource caller threads the record's bag; narrowings stay schema-known only) ([design](../../docs/design/3713-route-unrecognized-properties.md)).

- **sdk-unmodelled-nested-paths.ts** - Nested members of a HANDLED top-level the SDK route cannot send — the shipped SDK client does not model them, or the provider does not send them (#6690); an entry leaves once both hold (#6932): one present routes the resource through CC via `findValueRoutedProperties` (routing only, never the record or diff narrowings); the sdk-wire harness exempts each declared path. Declare only on a type CC can take over; one outside `STICKY_CC_MIGRATION_EXEMPT` then stays on CC for good. A LEAF.

- **mutually-exclusive-properties.ts** (top level), **required-alternatives.ts** (any depth, measured `oneOf`/`anyOf`, #7942) - Pre-flight rejection of COMBINATIONS AWS refuses (once created, diff says `NO_CHANGE` forever). **Presence is load-bearing**: pre-flight runs BEFORE intrinsic resolution, so a key behind an intrinsic is UNKNOWN.

- **custom-resource-payload-types.ts** - JSON types of a custom resource's `ResourceProperties` (#6309): `typedPayloadLeavesOf` reads positions an `Fn::GetAtt` served off the TEMPLATE bag, `serializeResourceProperties` stringifies every other number and boolean. Unknown positions keep the pre-#6309 rule
- **custom-resource-secure-references.ts** - Pre-flight refusal of a SECURE dynamic reference (`secretsmanager` / `ssm-secure`) in a custom resource's properties (a SPLIT token counts by opener), unsupported by CFn (#3976). Plain `ssm` accepted. Template path only, not rollback replay.

- **cc-top-level-removals{,-batch-*}.ts** - CC removal verdicts; `refuse-cfn-fails` / `refuse-cc-cannot` refused at plan (#8037), `omitRemoval` kept rows left out of the CC patch (#8169). **cc-write-only-removals.ts**: write-only keys, unless measured (#8081); **cc-readback-omitted-removals.ts**: keys CC never reads (#8171). **cc-update-refused-members.ts**: required write-only members CC re-sends; refused/warned at plan (#8140).
- **nested-required.ts**, **top-level-required.ts**, **(nested-)undeclared-properties(-measured).ts**, **closed-object-members.ts** + **.generated.ts** - Pre-flight refusal of a nested block lacking a `required` member (#1802), a missing top-level one (#7571), or a key (#7573) or closed-object member (#7944) schema + live `DescribeType` lack. **Schema is not proof CFn enforces**: `CFN_ENFORCED_*` = MEASURED. Every registry type is gated where a CREATE change set measured a refusal (`CFN_REFUSED_*`, #8099; `path-trie.ts` tries).
- **property-shape.ts** + **.generated.ts** - Refusal of a list where the schema wants an object, or the reverse (#4357), only where it admits one kind (a type list, intrinsic, or legacy type w/o `handlers` passes) or a CREATE change set measured a refusal (`CFN_REFUSED_*`, #8099).
- **schema-scalar-coerce.ts** + **property-scalar-types.generated.ts** - Scalar converted/refused as CFn does (#7896); every sent or compared bag via `deployment/scalar-coerce.ts`.

- **interrupt-watch.ts** - The ONE SIGINT watch of every bounded wait, plus `InterruptedWaitError` and the cause-chain classifier (no depth ceiling). ONE error type: a bare `Error` from a provider reads as a resource failure and ROLLS BACK on Ctrl-C. ONE STICKY latch, cleared only by a COMMAND scope and armed only inside it, never on `process.listenerCount('SIGINT') > 0` (a concurrent waiter's listener would arm it permanently).
  - **A lock-holding command must release BEFORE unregistering its SIGINT handler.** `cli/commands/destroy-runner/under-lock.ts` re-syncs `result.interrupted` GATED on `statePreserved`: **a stack whose state was deleted never reports `interrupted`**. Each signal has ONE owner: PER-STACK is `result.interrupted`, PER-RUN is the watch, and the exit code ORs in `stoppedEarly`.

- **describe-type.ts** - Shared `cloudformation:DescribeType`, THROTTLE-ONLY retry, for the write-only / read-only / create-only / stack-tag resolvers and `export.ts`. Every call takes a slot of ONE process-wide limiter (`DESCRIBE_TYPE_MAX_IN_FLIGHT`, #3718); a BACKGROUND prefetch never blocks an awaited lookup. **Resolve the client when SCHEDULING, never inside the task**: a queued task starts inside whichever task finished, in THAT task's per-stack AWS scope. `hasNoRegistrySchema()` is the ONE list of types with no registry entry.

- **write-only-properties.ts** - Resolves the schema's `writeOnlyProperties`, caching only SUCCESSFUL lookups; a FAILED one answers from the uncached `write-only-snapshot.generated.ts`, refusing a type it lacks (#7253). `CloudControlProvider.update` strips them from the PREVIOUS side, restoring what readback lacks. An UNCHANGED key stays if it holds a create-only path overlapping a write-only one in either direction (`getTopLevelKeysHoldingUnreadableCreateOnly`: CC refuses it, #4416), or if its handler keeps it when omitted and acts on or refuses a re-send (`getWriteOnlyKeysKeptWhenOmitted`, #6709, #6788; a Lambda `Code` is re-added when `Architectures` changes; a Fargate Batch environment omits its row always, #6822). Such a key held as a `{{resolve:` reference is left out only when the ENGINE names it (`UpdateContext.unchangedWriteOnlySecretProperties`, #6824: attested secret version unchanged). `tryGetTopLevelWriteOnlyProperties` tells "none" from "unknown" (`undefined`: a type the snapshot lacks, #8015); the diff's synthetic create-only fallback FAILS CLOSED on unknown (#3803). Snapshot-free `tryGetLive…` is `drift --revert`'s alone (#7240).

- **read-only-properties.ts** + **getatt-attributes.generated.ts** - Import attribute narrowing. **Certify `getTopLevelAttributeNames`, never `readOnlyProperties` alone**: `Fn::GetAtt` also reads the table's writable properties (#3735). `undefined` is "could not find out", an empty set "none" (`new Set()` on failure re-opens disclosure). Only `getReadOnlyPropertyPaths` answers a FAILED lookup from the lazy `read-only-snapshot.generated.ts` (#8009).

- **cc-import-identifier.ts** - Completes the bare CFn id `CloudControlProvider.import()` receives into the `|`-joined CC identifier for a COMPOSITE `primaryIdentifier`, read from the live schema (#3672). RECORDED; it REFUSES rather than guesses when the template cannot supply exactly the other fields.

- **cc-autoroute-update-remedy.ts** - The note appended to an UPDATE this deploy moved from the SDK provider to CC (#4904). It names the cause CONDITIONALLY and must carry no phrase `isNotFoundMessage` or the retryable table matches.

- **slow-cc-operation-timeouts.ts** - Per-(type, operation) timeout FLOORS; the SINGLE source for the CC poll cap and both outer deadlines.

- **resource-timeout-registry.ts** - The resolved `--resource-timeout`: per-type override > explicit global > `undefined`. The compile-time 30m default never leaks in; only an explicit user value lifts an inner waiter's floor.

- **create-only-properties.ts** - Create-only resolution for REPLACEMENT detection, compared at PATH granularity so a nested entry forces replacement only when ITS value changed. **The fallback is only as good as the registry schema**: a path AWS refuses to update but the schema leaves mutable (`AWS::EC2::Volume`, #1356) needs a hand rule (+ `STATEFUL_TYPES` if data-bearing) or a measured `replace` row in `REPLACEMENT_EVIDENCE`, which `withSpecReplacementPaths` adds to EVERY answer (#7070). The spec's `causesReplacement` alone is untrustworthy. A FAILED lookup resolves the committed `create-only-snapshot.generated.ts` and is NOT cached, so the live answer wins once it returns. **A prefetch's owner must `cancel()` it when its diff is done**, on every path: an in-flight one holds the event loop and competes for the DescribeType quota.

- **stateful-types.ts** - The data-loss guard list and its verdict helpers (#615): a wrong edit silently DELETEs + CREATEs user data. Its two mechanical LOWER BOUNDS miss the residual (a delete destroying data with no opt-in), so such entries are hand-added with the reason AT the entry. Conditional reasons stay HEDGED: `renderStatefulReason` renders where no probe ran.
