# TLA+ models of cdkd

Models of the parts of cdkd where concurrency, crashes, interleavings or
an operation order decide correctness, checked with TLC. Each model's header carries its code
map (what each action models; code is cited as `file.ts#symbol`), its "Cited files" list and
its modelling assumptions; this page is the index. How to work on the property
tests, MBT and trace validation (files, harnesses, adding a test, running
locally) is in [VERIFICATION.md](VERIFICATION.md).

| Model | Covers | Found |
| --- | --- | --- |
| `lock/CdkdLock.tla` | The S3 lease lock (acquire, expired-lock takeover, renewal, release, `cdkd force-unlock`) and the deploy's conditional `state.json` saves | #7523 (fixed by #7526, modelled as `RetryMode = "own"`) |
| `journal/CdkdJournal.tla` | `state.json`, the rollback journal and the create-token ledger against AWS, with `kill -9` between any two steps; `cdkd rollback`'s replay, including the record (and ledger) delete that ends a first deploy's rollback | #7524 (fixed by #7529, modelled as `StampSuperseded`); #7704 (found by the property test; fixed: the rollback lets the ledger go per taken-back create and keeps a first deploy's record while the ledger names any, modelled as `LedgerGuard`; TLC found a hole in the fix's first version, a create re-made after a killed rollback) |
| `dag/CdkdDag.tla` (+ `MC.tla`) | The DAG executor, the per-resource save chain, SIGINT and the force-quit flush | #7525 (fixed by #7530, modelled as `FlushReadsRecords`); #7528 (fixed by #7539, modelled as `FlushRechecks`); #7540 (fixed, modelled as `HaltOnFailure`); #7700 (fixed: a record a failed save left out of `state.json` is saved again, or journaled, before the flush is unregistered; modelled as `GuardStateBehind`, with the success path's end step by step under `SuccessTail`) |
| `segments/CdkdSegments.tla` | `cdkd rollback` over several kept journal segments that replace the same resource, with the physical ids each segment recorded (the journal model's multi-segment replacement extension) | #7746 (found by the traits property test; fixed: the older segment reads the copy the newer one re-created as its own, modelled as `RecognizeRestored`, and the moves survive a Ctrl-C, modelled as `Persist`) |
| `held-copies/CdkdHeldCopies.tla` | `cdkd rollback` over segments that create or replace one resource whose physical ids recur across generations (fixed names, composite ids) while a newer segment's reversal is held for a listed reader; the plan of a nested child after a parent pop; where each writer saves | #9446 (found by the PR's cross-provider reviews; fixed: a held reversal saves a mark of the copy it keeps on its segment, carried through pop and drop, and no older op takes a marked copy for its own, modelled as `HeldMarks` and `SaveHeld`; the plan loads the newer child segments the run loads, `PreviewLoadsNewer`, and reads no saved outcome of a segment it plans itself, `PreviewPlannedFirst`; it predicts a reversal a listed copy holds and marks what its own newer segments leave, `PreviewMarksPlanned`, through the run's own verdicts, and shows a hold the run decides only when it meets the copy as the delete it may send, `PreviewGuessesRuntime`; an orphaned child segment's in-memory drop carries its evidence, `DropCarries`; the automatic rollback saves on its own segment by timestamp, `SaveByTimestamp`) |
| `live-identity/CdkdLiveIdentity.tla` | `cdkd rollback` re-runs over an older op on one logical id whose record later reversals moved through re-create links, with ids anyone may free and create again between runs, lost link PUTs and lost state saves, and kills | #9741, #9445 (fixed: a link an earlier run wrote vouches only when the record carries the identity the re-create returned and the provider's delete guard finds it live, `LiveCheck`, not the record alone, `CompareRecord = FALSE`, and each hop re-created the copy the hop before it made, `ChainCheck`; a record back on the op's own id acts by id behind the same guard, `SameIdCheck`; a link of this run is trusted; a step that skips journals no stamp, `RefuseStamp`; assumed: no id is reused within one run, and a re-create of another copy never lands on the op's own id) |
| `stale-update/CdkdStaleUpdate.tla` | `cdkd rollback` replaying an older segment's in-place UPDATE on a record a newer segment's replacement left on another copy, after that segment reversed it, held its new copy, or had its re-create return the live copy | #9435 (found by a unit-level repro; fixed: the in-place op acts on a record with another id only on a re-create of the same run for that logical id, noted from the create's own result, modelled as `IdEvidence`, `OwnRanOnly`, `RestoreGuard` and `CreatedOnly`; a newer in-place revert that moved the id counts, `MovedRevertOwns`; without evidence the op is refused and the run stops with the journal kept, so no older op acts, `StopOnRefusal`; and the reverted record keeps the id the revert addressed, `KeepAddressedId`; a held reversal's re-point move and equal properties, `PropsEvidence`, are no evidence. The replacement and CREATE arms are left to #9446) |
| `kept-creates/CdkdKeptCreates.tla` | `cdkd rollback` over two kept journal segments where the newer one's deploy left a record in state that reaches, through its dependencies, a resource an older segment's rollback acts on (any verdict that changes AWS), with a Ctrl-C at any point | #9400 (found in review of #9398; fixed: before an older segment runs, the op ids every pop and drop carries onto it (`Carry`) are walked through their records' dependencies, only through other such records (`Closure`), and a hit refuses the segment, keeping the journal); #9601 (fixed: a pop or drop also carries a digest of each record its rollback put back (`Proven`), which refuses nothing while the record still has it (`Checked`)); #9767 (fixed: a copy S2's rollback kept live by a template's policy that state names nowhere is saved onto S1's entry as S2's replay ends and refuses S1 while it reads what S1 acts on (`Recorded`); a segment is held only by the copies on it and on newer segments, so S2's re-run after a stop before its pop runs (`Contained`); the copy is saved before the state save of the step that kept it, not only as S2 leaves (`AtStep`)); since #9469 a top-level run holds what a hit reaches and runs the rest of S1 instead of refusing it, modelled in `finish-segment` |
| `finish-segment/CdkdFinishSegment.tla` | `cdkd rollback` of a segment S1 whose ops a record a newer deploy left in state, or a copy a newer rollback left live, still reads: which ops it holds and which it runs, over the replay order's edges (in-place reverts, hidden reads, cycles the replay breaks), a failed op replayed in its own pass or late behind a completed op, an unselected failed op, a Ctrl-C and a re-run, and what the plan shows | #9469 (design: the run holds the fixpoint of what a staying record or a held op reads (`Seed`, `WalkHeld`) and every op an order edge puts after a held one, taken before the replay drops a cycle edge (`ByOrder`, `PreDrop`) or a late failed op's await (`FailedAwaits`), runs the rest, keeps S1 while anything is held (`KeepHeld`), and the plan names the same set (`PlanSame`), or, where a move may decide, every op as possibly held (`PlanMoved`); the run closes over its own moves' reads too (`RunWidens`); the read rule skips only fixed verdicts, not a liftable stale-update refusal (`ExemptLiftable`, 6b26f8d2b5); an op naming an inline policy or record set a held op names is held too (`ShareHold`)) |
| `moved-id-cleanup/CdkdMovedIdCleanup.tla` | `cdkd rollback` of a custom resource whose revert answers the id it had before the failed deploy, with a reader it updated and one it created both naming the id it moved off: each reader's revert, failure, `--orphan` or `Retain`, in A's segment or a newer one, a failed UPDATE's attempt, an interrupt and its re-run, then the moved-id cleanup | #9470, #9515, #9651 (fixed: the cleanup keeps the id while a record, a listed copy, a resource the replay left live in AWS or a failed op's attempt AWS may hold (reverted or not) still names it, also after a re-run, modelled as `ReaderCheck`, `LeftLive`, `AcrossSegments`, `AttemptReaders` and `Persist`; a copy the replay leaves live and records nowhere, K, is in the run's left-live registry, which every rollback delete reads at send time through one gate, with the cleanup's queue, `RegistryComplete`, `RegistryRead`, `QueuedRead`, `InUpdateRead`, seeded from the journal and left only on a confirmed delete, `SeedRegistry`, `RemoveUnconfirmed`; a second machine over registry entries after the cleanup: a copy with no record reads anything, copies match by resource, and failed ops' copies read none of each other's, and two notes of one copy merge as a union, `UnknownReads`, `ResourceIdentity`, `PeerProvenance`, `MonotoneMerge`); #9656 (fixed: the journal saves what every copy a failure left reads, so a re-run whose journal no longer holds that copy's op still holds its new-copy and in-update deletes, `SaveCopyReads`; a copy only seeded is saved by the pop that takes its segment, so a second kill right after loses nothing, `SaveSeededReads`); #9667 (fixed: a failed UPDATE's attempt AWS took holds every delete of what it reads, a created resource included, until its revert lands, `AttemptHolds`) |
| `moved-id-revert/CdkdMovedIdRevert.tla` | A failed deploy whose custom resource handler made a new object for its `Update`, rolled back, then the next deploy; the handler makes an object on every call or answers an id again, and a cleanup may be killed | #9713 (fixed: the rollback takes the old id back from its record and calls no handler, modelled as `Readopt`; an id an older segment goes back to is kept, `HoldOlder`; a cleanup first saves that the journal is superseded, `StampFirst`) |
| `retained-copies/CdkdRetainedCopies.tla` | `cdkd rollback` over a segment whose replacement kept its old copy under `UpdateReplacePolicy: Retain` and an older one that may hold that copy's CREATE, the record left on the new copy, another copy or none, with a Ctrl-C at any point | #9444 (fixed: before a segment's entry leaves the journal, each retained old copy no record names is written to the stack's `retained.json`, decided on the end state; a failed write keeps the segment, modelled as `Record` and `BeforePop`) |
| `repoint-plan/CdkdRepointPlan.tla` | `cdkd rollback`'s plan against its run for the readers a step re-points when it re-creates a copy, or mints a revision, under an id the plan cannot know: a journaled reader pending at the step, already run, or in an older segment, a reader outside the journal, a failed op's re-create or an in-place revision as the upstream, a replaced or revision-minting reader that moves its own readers, and a resource the run deletes whatever id the step answers | #9562 (fixed: every step that may move a value seeds a set closed over recorded dependencies, and the plan shows each resource in it as decided at run time with its worst case: `PlanSweep`, `PlanPending`, `PlanCarries`, `PlanFailedUpstream`, `PlanRevision`, `PlanReached`, a failed op's resource swept like any reader, `PlanFailedReaders`, a held delete-first reversal's move, `PlanHeldMoves`; shows a refusal a move may decide, `PlanRefusalWorstCase`, never changes what the run decides, `PlanIsolated`, and asks AWS where main does, `PlanAsksAsMain`; shows every later delete and refusal as the run's once anything may seed the delete registry, `PlanRegistryHolds`, and one a nested child's never-replayed newer segment decides, `PlanUnplannedBinds`; it only adds lines, `PlanAdditive`); #9639 (fixed: only what the closure of the moved ids reaches shows its worst case, and a refusal whose reader no move reaches stays definite, `PlanNarrows`, while a mover's own record the run cannot prove put back still leaves the check to the run, `PlanSelfUnproven`, as does a kept copy a self-moved custom resource leaves, `PlanKeptCopies`) |
| `queued-reader-hold/CdkdQueuedReaderHold.tla` | `cdkd rollback` of a replacement whose new copy, and a created resource, a copy the moved-id cleanup deletes (a reader that moved its own physical id) may read, the created resource reading the new copy, and another copy reading it that the replay may leave live untracked; each copy live in AWS apart from tracked by state, a listing or the queue, decisions reading only what is tracked; a record taking the moved-off id, a Ctrl-C or a kill anywhere, then the next deploy | #9641 (fixed: the moved-off copy is deleted before the next step once nothing left to replay can read it, so the steps that delete what it read come after it, modelled as `Mode = "D"`); the earlier release design and #9651 (fixed by the registry of copies left live, `Registry = TRUE`) as witnesses |
| `traits/CdkdTraits.tla` | Create, automatic rollback, destroy and destroy-then-create replacement (the three deploy arms and the rollback's reversal) of a producer / consumer pair under AWS timing traits (principal propagation, async delete, pending-after-create, in-use refusal, a delete refused while a sibling's delete is in flight) and a replacement create that refuses its template, each path with its retry budget; P's physical id per create (`gen`) and the one C names (`cref`), so a reversal that re-creates P under a new id must move C onto it | #7532 (fixed by retrying every rollback replay delete, modelled as `RbDelBudget = 3`); #7619 / #7627 (fixed by #7624 / #7634: the create's pre-flight runs before the delete, modelled as `PreFlight`); #7653 (fixed: the AgentCore Evaluator provider re-sends a delete refused for a sibling's in-flight delete, modelled as `RetryConflict`); #7632 / #7656 (fixed: the create's read-side pre-flight `refuseCreateAfterReads` is awaited before the delete, modelled as `PreFlightReads`); #7723 (fixed: the replay re-points every reader of a copy a reversal re-created under a new physical id, modelled as `RepointReaders`); #8534 (fixed: the propagation refusal's second wording, the role's policy not yet propagated, is retried, modelled as `ClassifyPolicyWording`); #8803 (fixed: the deploy engine retries any refusal of a write that references a principal created in this run, whatever its wording, modelled as `ProvenanceRetry`; `ClassifyFreshWording` says whether the wording table knows the refusal, which the rollback replay still needs); #9106 (fixed: the wording a Resilience Hub system is refused in while its service is released is retried, modelled as `ClassifyRelease`; #9260 is the same shape, a CloudFront policy's delete refused while its staging distribution propagates, and so is #9305, an Elastic IP's release refused while the deleted load balancer still holds it) |
| `rollback-order/CdkdRollbackOrder.tla` | The order the rollback replays a failed deploy's completed ops (in-place reverts, create-first and delete-first reversals, the renamed-reversal hoist, CREATE deletes) over 3-4 resources with Ref / DependsOn / grant edges, against an AWS that refuses an op whose referent or grant is not in the state it needs | the class #6423 / #7377 / #7535 (fixed by #6448, #7387, #7537; modelled as `Fix6423`, `Fix7377`, `Fix7537`); its five further shapes F1-F5, #7556 (fixed by one replay order over every op kind, modelled as `Fix7556`); #8001, a provider's in-update delete-first replacement journaled create-first (fixed by `oldDeletedBeforeCreate` on `ResourceUpdateResult`, modelled as `Fix8001`); #8632, a deferred old copy gone by the rollback re-created after its readers (fixed by splitting the reversal, modelled as `Fix8632`); #8674, a replacement that changed type and kept its physical id told apart from its new copy by id alone (fixed by keying copies on (type, id), modelled as `Fix8674`); #9401, a dependent reverted onto the old copy of a replacement whose reversal did not run (fixed by holding it, modelled as `Fix9401` under `OutsideFail`); #9465, a delete-first reversal deleting the new copy an in-place reader whose revert failed still names (fixed by ordering and refusing, modelled as `Fix9465`); #9531, the same for a split create-first reversal whose new copy no entry can list (fixed by ordering, modelled as `Fix9531`); #9641, a copy kept for a custom resource's moved-off copy the cleanup deleted at the end (fixed by deleting it before the next step once nothing names it, and ordering a copy's delete after the readers of a reader that may move off its id, modelled as `Fix9641`, `Fix9641Order`) |
| `observed-restore/CdkdObservedRestore.tla` | The `observedProperties` snapshot a keep-on-removal property's rollback revert and unsettled retry converge to: when it is written (success drain), kept (failed update), dropped (completed update under `--no-rollback`) and read (`restoredObservedProperties`, `currentRecordObservedProperties`), over every sequence of 5 deploys, `cdkd rollback` and out-of-band changes | #7507 / #7545's first design (fixed by #7513 / #7545; modelled as `BlindRollbackReset`, `BlindUnsettledReset`); #7563 (fixed by #7568; modelled as `LiveReadOnAbsent`); #7712's rollback arm (a pre-fix record's level-less logging block reverts to its snapshot; modelled as `LevelLessPrefersSnapshot`); #8765 (a Cloud Control omitted removal's revert re-sent a key the handler refuses; modelled as `ImmutableReadd` / `SkipUnsentReadd`) |
| `create-settle/CdkdCreateSettle.tla` | A provider create AWS accepts whose resource then fails asynchronously while a just-written grant propagates (the EventBridge Pipes create): the settle's failed read, the retire, the bounded re-create over a confirmed-gone name | #7652 (fixed by re-creating on the role-permission StateReason, modelled as `RecreateBudget = 2`); #9884 (fixed: a status read AWS throttles is read again within the wait's limit, `RereadsThrottled = TRUE`) |
| `capture-baseline/CdkdCaptureBaseline.tla` | The drift baseline a deploy captures right after its own write: a HEAD a stale connection answers 404 for the whole retry window, any read that misses, and what drift may report about a record left with no baseline, a deploy failing before its drain included; and every later writer installing a fresh read (a migration's import, the deploy-start refresh, a rollback revert AWS did not take or that sent another key, and one that leaves a setting only the undone deploy declared) while AWS may disagree with the record | #8569, #8575, #8661, #8963, #9060, #9067, #9141, #9184, #9606, #9789 (NoSilentClean, StaleHeadBaselined, NoLaunderedDeclared, NoOwnMoveReported) |
| `cc-create-budget/CdkdCcCreateBudget.tla` | Cloud Control accepts an EFS replication source before initial sync finishes. Both the polling cap and the caller's deadline must cover the first successful read. An explicit `--resource-timeout` reaches the poll, a CREATE keeps its token ahead of the deadline, and the rollback follows it first. | #8385 (ObserveBoundedCreate), #8728 (ObserveWithinExplicit, KeepRequest, RollbackFollowsCreate), #8770 (KeepRequest for a replacement), #8869 (ObserveBoundedCreate with no explicit value) |
| `datasync-secret-move/CdkdDataSyncSecretMove.tla` | A rollback moves a DataSync location back to the secret DataSync manages while Secrets Manager still holds that secret's name, and the template no longer declares the KMS key AWS kept | #8907 (fixed: the refused update is re-sent, `Budget = 4`; the observed key goes back, `Readd`; a key AWS can no longer use is given up with a warning, `DropDeadKey`) |
| `table-tags/CdkdTableTags.tla` | Pending DynamoDB table tags can block rollback writes and deletion even on an active table. The model retries only the refused request. | #8354 (FinishTagChanges) |
| `reboot-busy/CdkdRebootBusy.tla` | An RDS instance update that ends with a reboot for its parameter group, while RDS still works on a change that neither the status nor the pending values show. The model retries only the refused reboot. | #9866 (RebootLands) |
| `late-default/CdkdLateDefault.tla` | AWS changes a member the template never declared from an interim value to its own default some time after the create, with no status to wait on; drift compares the create's baseline with a later read and `--revert` writes the baseline back | #9273 (NoPhantomDrift, RevertKeepsAwsDefault) |
| `late-supplier/CdkdLateSupplier.tla` | A resource reading an attribute its owner holds only after a sibling supplies it (a VPC's IPv6 block and its `VPCCidrBlock`), with no dependency on the sibling in the template | #9507 (NoReadBeforeSupply, AllCreated) |
| `pool-default/CdkdPoolDefault.tla` | Creates of a pool's `ALL` UI customization beside per-client ones, whose handler reads first and is answered with the `ALL` one | #9979 (NoRefusedClient, AllCreated) |
| `sibling-derived/CdkdSiblingDerived.tla` | AWS computes an undeclared member from resources beside the one that holds it, and the same deploy creates such a sibling after the baseline was captured; drift compares the baseline with a later read | #9426 (NoPhantomDrift, MovedCheckpointIsDrift) |
| `late-fill/CdkdLateFill.tla` | AWS always holds a key but reports it only some time after the create returns; the capture may read first and stamps absent readback keys as unset, and drift reports a stamped key AWS later holds, a record an older binary stamped included | #9351 (NoPhantomDrift, OutOfBandSetReported) |
| `late-role-refusal/CdkdLateRoleRefusal.tla` | ECS accepts a service create or update, then fails its deployment because it cannot assume a role written seconds before: the cleanup delete, the draining name, the bounded second request for a role this run wrote, a forced deployment, Ctrl-C and `--resource-timeout` | #9346 (fixed by the engine sending the request again, modelled as `Budget = 3`) |
| `late-approval/CdkdLateApproval.tla` | A replacement found during the deploy, under a `--require-approval` level that asks: it needs a "yes" to a question that named it, asked once however often the deploy clears it. | #9171 (ReplacedOnlyAfterYes) |
| `nat-clear/CdkdNatClear.tla` | A drift revert clearing a NAT gateway’s secondary private IP addresses after Cloud Control reports SUCCESS with stale values | #8336 (confirm the clear with bounded GetResource rereads); #9884 (an unanswered reread no longer ends them) |
| `cc-delete-settle/CdkdCcDeleteSettle.tla` | A Cloud Control delete the handler accepts and then stops waiting for (`NotStabilized`, "Exceeded attempts to wait") while the service goes on deleting: the re-sent delete joins it; and a handler answering NotFound while a holder keeps the resource, for a resource the service owns, or for a child whose parent is gone | #8063's destroy arm (fixed: the delete is re-sent on `NotStabilized`, modelled as `Budget = 3`); #8713 (fixed: a NotFound is confirmed by a read and re-sent while the resource still reads, `ConfirmNotFound`); #8953 (fixed: the refusal of a resource the service owns is final, `AcceptBuiltIn`); #9694 (fixed: so is the refusal of a child whose parent is gone, `AcceptParentGone`) |
| `global-table-capacity/CdkdGlobalTableCapacity.tla` | DynamoDB write capacity adjustments and regional read overrides before drift capture, and indexes that lag a table class change. | [#8340](https://github.com/go-to-k/cdkd/issues/8340) |
| `replica-scaling/CdkdReplicaScaling.tla` | When a new index's read in another region is sent, and a scaling target AWS would not remove. | [#8889](https://github.com/go-to-k/cdkd/issues/8889) |
| `remnant-settle/CdkdRemnantSettle.tla` | A failed Cloud Control create can leave a resource still being created. Check ownership and protection before cleanup, then retry a refused delete on a bounded schedule. | #8063 (`Budget = 4`), #8310 (`Guard = TRUE`), #8375 (`StopUnconfirmed = TRUE`), #9837 (`UseProof = TRUE`, `Reread = TRUE`, `CheckRegions = TRUE`) |
| `parent-slot/CdkdParentSlot.tla` | A replacement of a record whose AWS object is a parent's one slot, keyed by an identifier naming the value (`AWS::EC2::VPCDHCPOptionsAssociation`): create-first and delete-first forward orders, the deploy's cleanup delete of the old record, and the rollback's probe, re-adopt or re-create of it, against a Cloud Control delete that resets the slot whatever it holds | #8076 (fixed: the delete leaves a slot holding another value, and the rollback's probe reports such an old record gone so it is re-created, refusing when the slot cannot be read; modelled as `FixDelete` and `FixProbe`) |
| `replacement-holder/CdkdReplacementHolder.tla` | Two overlapping updates checking who holds a key during a create-first replacement | #8236 (fixed by giving each eligible create its own old record for the holder check, modelled as `Scoped`) |
| `generated-name-order/CdkdGeneratedNameOrder.tla` | The order of an un-named resource's replacement when another resource holds the next generated name | #9017 (fixed: a generated name nested in a block, such as a Glue database's, is seen as moving, so the create comes first, modelled as `SeesNested`, and compared by the whole name, `OrderReadsWholeName` and `HolderReadsWholeName`) |
| `delete-in-flight/CdkdDeleteInFlight.tla` | A delete sent again while AWS still deletes the resource (this run's retry after a failed gone-wait, a re-run, someone else's delete): which refusals cdkd joins, by the snapshot the delete in flight takes, across the atomic, direct and pre-delete sites, or by the resource's own status for a type that takes none | #7933 (fixed: `joinsInFlightDelete` / `joinInFlightPreDeleteDelete`), #8947 (fixed: `sendDeleteOrJoin`), both modelled as `Mode = "fixed"`, #9951 (FSx confirms absence by id), #9955 (so do the RDS family and ElastiCache) |
| `response-url/CdkdResponseUrl.tla` | An asynchronous custom resource whose response URL dies with the credentials that signed it, and the wait moving to a new waiter with a fresh URL | #9785 (fixed, modelled as `Renew`) |
| `ecs-cluster-tasks/CdkdEcsClusterTasks.tla` | the delete of an ECS cluster whose deleted service's tasks are still stopping (#10008) | #10008 (fixed: the delete waits for them, modelled as `Waits`) |
| `ecs-drain/CdkdEcsDrain.tla` | the delete of an ECS service on the stack's own instances beside the routes its agent needs to report the drain (#9128) | #9128 (fixed: the path is held until the service is gone, modelled as `Ordered`) |
| `ecs-protection/CdkdEcsProtection.tla` | the delete of an Auto Scaling group whose instances ECS protected from scale in, after the capacity provider that would turn the protection off is gone (#9123) | #9123 (fixed: the group's delete reads ECS again and turns the protection off itself) |
| `esm-residue/CdkdEsmResidue.tla` | `cdkd destroy` of a Lambda event source mapping in a VPC, its execution role and the security group its network interface sits in: Lambda removes the interface only while the role exists, after the mapping is gone (self-managed Kafka) or minutes later (MSK, `late`) | #7934 (fixed: the mapping's delete waits until it is gone, modelled as `WaitGone`; the security group's delete removes an interface Lambda left behind, modelled as `CleanStranded`); #7936 (fixed: the role's delete waits until Lambda removed the interfaces made under it, modelled as `RoleWaitsEni`) |
| `late-apply/CdkdLateApply.tla` | A Cloud Control update AWS applies after its read-back: the record #7099's detector keeps at the previous value, and every reader that derives what to send from it (the automatic rollback, `cdkd rollback` over the saved record, the next deploy) while the late write is still pending | #8098 (fixed: the record names such a property unsettled (`MarkUnsettled`), a Cloud Control update sends an unsettled property whatever its previous side holds (`Resend`), the rollback plan reverts a record naming one even when it equals the restored record (`ClassifyGate`), and an update re-sending one is confirmed against AWS over a window longer than the lag (`Confirm`)); #8453 on an SDK route (no detector, re-sender or confirmation, `Detect = FALSE`): a removed unsettled property was proven by the call while the read still showed it (fixed: the provider's removal verdict decides, modelled as `ProveRemoval`); #8610 on any route: an update reporting success without applying a changed property left the drain's snapshot agreeing with AWS (fixed: the drain names it unsettled, `DrainMark`; an added one too, `DrainAdd`); #9108 `cdkd drift --revert` sent back the value a deploy replaced once the late write landed (fixed: the record names such a property in `unsettledReplacedKeys` and the revert refuses it, `DriftRevertMode`, through a revert of the other keys too; cases 2-4: the revert also refuses a property AWS holds at the value the deploy sent, a removal where the record names one its read still showed, `DriftRevertMode = "sent"`; a lagging removal on an SDK route stays open) |
| `ecs-rollout-wait/CdkdEcsRolloutWait.tla` | Creating an ECS service: a create refused while a deleted service of the same name drains, and the wait for steady state against tasks that keep exiting or failing health checks while ECS leaves the rollout in progress | #9024 (fixed: only a completed rollout passes, modelled as `NeedComplete`); #9029 (fixed: the create waits until the name is released, modelled as `WaitDrain`) |
| `managed-stack-settle/CdkdManagedStackSettle.tla` | A Cloud Control create the handler reports successful while a CloudFormation stack the service owns behind the resource has not come up (Elastic Beanstalk's `awseb-<EnvironmentId>-stack`): the stack read after the create | #8173 (fixed: `confirmManagedStackAfterCreate` fails the create on a failed stack, modelled as `Confirm = TRUE`) |
| `failed-create-recovery/CdkdFailedCreateRecovery.tla` | A Cloud Control create the handler reports FAILED with no identifier after the service acted (`AWS::CloudFormation::TypeActivation`: `ActivateType` succeeded, the handler's read of the new type raced the registry): the read by name after the failure | #8179 (fixed: `recoverFailedCreateIdentifier` adopts only this request's activation, modelled as `Recover = TRUE`) |
| `topic-recreate/CdkdTopicRecreate.tla` | A user-named SNS topic deleted and created again under the same name in one deploy, then destroyed, with a subscription the stack records, against SNS keeping a deleted topic's subscriptions live | #8229 (fixed: the topic's delete unsubscribes every subscription first, on the SDK and Cloud Control routes, modelled as `Sweep`) |
| `in-update-replace/CdkdInUpdateReplace.tla` | A provider replacing the resource inside its own `update()`, create first (an IAM role or managed policy renamed, an ACM certificate, an API Gateway resource), on a deploy or a rollback's revert, killed after its old delete, then the next deploy | #9386 (fixed: the save before the old delete names the copy and lists the old resource superseded, modelled as `Repoint`); #9397 (fixed: under `UpdateReplacePolicy: Retain` the provider keeps the old resource, modelled as `KeepOnRetain`); #9407 (fixed: a delete-first provider under Retain creates first or sends nothing, modelled as `DeleteFirst` / `CreateFirstOnRetain`); #9425 (fixed: a rollback reverses an in-place re-create under a Retain record as an update, modelled as `RecordRetain` / `JournalsInPlace`); #9437 (fixed: a delete-first provider's failed create journals the old resource gone, and the rollback re-creates it, modelled as `JournalsOldGone`) |
| `lost-child-readers/CdkdLostChildReaders.tla` | A child stored in a parent re-created under the same id (a Lambda version in its function), re-created and back under a new physical id, with a chain of two readers, on the planned (`--recreate-via-*`) and update-failure fallback routes | #8866 (fixed: a lost child the plan did not replace marks its readers for promotion once it is back under another id, modelled as `Mark`) |
| `migrate-nested-outputs/CdkdMigrateNestedOutputs.tla` | `cdkd import --migrate-from-cloudformation` of a stack with a nested child: the child's export of a parameter the parent passes, and the parent's export of the child's output, against the CloudFormation stacks' deletion | #9198 (fixed: each child record runs the outputs pass, modelled as `ChildPass`, and a parent whose Outputs read a nested stack runs its pass after the children's records, `RootAfterChildren`) |
| `output-preview/CdkdOutputPreview.tla` | A dry run with no resource changes resolves an output value and its export name, then compares the result and an independent sibling with the recorded keys and exports | #9926, #9939 (beside an unresolved output, the preview counts exactly the changes that hold however it resolves) |
| `lost-resolvers/CdkdLostResolvers.tla` | An AppSync resolver AWS deletes when a failed deploy's schema change removes its field, over up to two kept failures rolled back newest first: once the old schema is live the resolver is back, or the rollback names it (#9068) |
| `regenerated-secret/CdkdRegeneratedSecret.tla` | A secret whose rolled-back `GenerateSecretString` makes AWS generate a new value, and a reader whose record names a version, over up to two kept failures and interrupts: no restore after the regeneration sends the old value (#9096), and a reader restored ahead of it is named (#9124); a read right after a write can still return the previous version, so a reader reads the version the write returned (#9805) |
| `band-recreate/CdkdBandRecreate.tla` | An anomaly detector and an alarm on its metric's ANOMALY_DETECTION_BAND deleted in one pass with no recorded edge, against CloudWatch re-creating the model for a band alarm over no detector | #8608 (fixed: the per-resource delete edge `anomaly-band-alarm` deletes the band alarm first, modelled as `Order`) |
| `gc-scan/CdkdGcScan.tla` | `cdkd gc` and `cdkd bootstrap --destroy` reading a stack's `state.json` and rollback journal for asset references while a deploy or `cdkd rollback` of that stack moves an old asset between them, then deleting what neither named | #8864 (fixed: the journal is read, modelled as `ReadJournals`; a lock in, or a changed source between, listings taken before and after the scan refuses the run, modelled as `Settle`); #8870 (fixed: a deploy using a cdkd-storage asset, uploaded or found there, and gc deleting it: `ReuseSpec`, with gc's re-list after the prompt as `Relist`, the deploy's marker check as `DeployCheck` and the conditional marker writes as `CondWrite`) |
| `failed-update-order/CdkdFailedUpdateOrder.tla` | where a rollback reverts the failed Update among the completed operations: an in-place one it depends on, a replacement whose new copy its attempt uses (#10010) | #10010 (fixed: in-place reverts it depends on go ahead of it, modelled as `Ahead`; one AWS refuses there runs again behind it, `Again`) |
| `failed-update-revert/CdkdFailedUpdateRevert.tla` | A Cloud Control update whose handler fails part-way (an SNS subscription attribute applied before the next call failed; an API Gateway method deleted before its put failed), against the automatic rollback, the settle's "deleted outside cdkd" split and its line about the kept op | #8642 (fixed: an accepted patch that did not succeed marks its keys unsettled, `MarkSent`; a revert that finds the resource its own update removed re-creates it, `RecreateOwn`; the settle line no longer claims the failed resource was restored, `TruthfulClaim`; the automatic rollback reads this run's marks and a later `--revert-failed` only a key the pre-deploy record did not name, `OwnMarksOnly`); #8662 (fixed: the journal carries the failed update's own marks, `ownUpdateMarked`, which a later `--revert-failed` reads first, `JournalOwnMarks`); #8707 (fixed: an instance the failed update stopped is started again, `RestartFailedStop`); #8945 (fixed: an update the handler made whole and then reported as failed, over its own second call, succeeds once AWS shows it, `SettleSecondCall`); #9131 (fixed: a member-by-member re-send AWS refuses, because it stores the member under other names, is followed by the whole object, `WholeOnRefusal`); #9318 (fixed: on the SDK route an update of a resource deleted outside cdkd drops the marks its provider made before the call, `MissingMarksNothing`) |
| `unfinished-child/CdkdUnfinishedChild.tla` | A nested stack's update that fails partway under `--no-rollback`, then any deploys and `cdkd rollback --revert-failed`: a deploy that succeeds leaves its template's values in AWS, and a nested stack its automatic rollback reverted is neither run again nor in the way of a plain rollback | #9311 (fixed: the parent runs a child its journals say is unfinished, `Check`; the revert also undoes the child's failed operation, `RevertLeft`; a plain rollback that would forget one is refused, `RefuseLeft`; the refused update an automatic rollback keeps in the child's journal counts for neither, `IgnoreClean`; a reverted operation leaves the child's journal, `Strip`) |
| `unfinished-nested-create/CdkdUnfinishedNestedCreate.tla` | A nested stack's create that fails under `--no-rollback`, times out, is force-quit or is killed, over a clean child record, one holding what a Retain policy kept or one an earlier cdkd left, then another deploy, a `cdkd orphan`, a `--revert-failed` or a destroy of the parent | #9540 (fixed: the row is saved as unfinished after the refusal over a kept child and before the child's first change, `Row = "first"`, `RowAfterGuard`, `SaveProven`, and dropped only once the child has ended, `DropAfterEnd`) |
| `nested-tags-revert/CdkdNestedTagsRevert.tla` | Stack tags over a chain of nested stacks, and a deploy that fails after they ran and is rolled back: a deploy that succeeds leaves every nested stack's resources with its tags | #9538 (fixed: a nested stack's revert puts back the tags its record held for its own nested stacks, `Restore`; when it cannot, it marks each nested row unknown, `Unknown`, and it does so before its first step, `MarkFirst`) |
| `unsent-update/CdkdUnsentUpdate.tla` | A failed update whose attempted properties never reached the recorded resource (refused before any call, or sent only to a replacement copy), and the `cdkd rollback --revert-failed` after it | #9195 (fixed: the journal says they were never sent, and the revert compares the record with itself, modelled as `MarkUnsent`; only a first attempt proves it, `FirstOnly`; a live old copy whose delete may have changed it is not reported as reverted, `ProveDelete`) |
| `sibling-recapture/CdkdSiblingRecapture.tla` | One parent key the template never declares and one other writer of it (a sibling resource, or a service on its behalf): the create-time capture, re-captures after an update or a rollback revert, the writer's removal, and `drift --revert` | #8255 (fixed: an in-place re-capture names an undeclared key the earlier capture recorded unset and another writer set since, and drift skips it, modelled as `Name`; the baseline keeps the read) |
| `retained-reference/CdkdRetainedReference.tla` | Ordering deletes when a live reference has no template edge | #8260, #8313, #8328, #10009, #9325 (recover the edge from the recorded identity) |
| `cognito-removals/CdkdCognitoRemovals.tla` | Cloud Control UserPool updates during forward deploy, rollback replay and drift revert | #8325 (remove both spellings of removed verification text), #8326 (keep the last WebAuthn verification setting, clear a confirmed retained value when a factor is added, and restore it on rollback), #9692 (a changed legacy text lost to the old nested copy) |
| `secret-attachment/CdkdSecretAttachment.tla` | A renamed `AWS::SecretsManager::SecretTargetAttachment` on AWS Emulator: two records on one secret, the new one created first, then the old one deleted by the deploy's cleanup or the new one by its rollback, each delete removing the connection keys its target wrote | #8349 (fixed with the provider: the delete writes the surviving record's information back, modelled as `Fix`, and fails writing nothing when that record's target cannot be read, modelled as `FailUnread`) |
| `chosen-revert/CdkdChosenRevert.tla` | `cdkd drift --revert` of a property with a member the template omits and AWS chooses again on every write (a DLM schedule's start time): which differences the revert refuses as the last deploy's own value, applied late | #9789, #9815 |
| `rule-revert/CdkdRuleRevert.tla` | A state-borne update of an `AWS::ElasticLoadBalancingV2::ListenerRule` on AWS Emulator (`drift --revert`, a rollback replay) restoring its priority and an `authenticate-oidc` action whose client secret no read returns: `SetRulePriorities`, then `ModifyRule`, which the emulator accepts while leaving the secret empty (measured) | #8391 (fixed in review: an action without its secret is refused before any write, modelled as `Fix`); #8399, a listener's OIDC default action, as `OneCall` |
| `run-task-creds-teardown/CdkdRunTaskCredsTeardown.tla` | `cdkd local run-task --profile`'s credentials file against a SIGINT / SIGTERM: the teardown's dispose and exit, interleaved with the body's credential resolution (`mkdtemp`, the write, `channels`) and its container start | #8421 review (fixed: no resolution starts once the teardown began, `Guard`; the dispose awaits a resolution in flight, `Await`; no container starts once the teardown began, checked with no await before the runner call, `SkipStart = "late"`) |
| `local-creds-guard/CdkdLocalCredsGuard.tla` | `cdkd local invoke`, `invoke-agentcore` and `start-api` with `--profile`: the credentials file written before the command's own signal handler exists, against a signal in that window (Node's default exit), an error after the write, and a second signal's force-exit | fixed: the writer arms removal on SIGINT / SIGTERM and on process exit from `mkdtemp` until dispose or release, modelled as `Guard` |
| `secret-slot/CdkdSecretSlot.tla` | A renamed `AWS::SecretsManager::ResourcePolicy` or `AWS::SecretsManager::RotationSchedule` on AWS Emulator: one slot on a secret (its policy, its rotation), two records naming it, the new one created first, then the old one deleted by the deploy's cleanup or the new one by its rollback, each delete clearing the slot | #8351 (fixed with the providers: the delete writes the surviving record's value instead, and fails writing nothing when that record is unusable, modelled as `Fix`) |
| `inline-parent/CdkdInlineParent.tla` | One slot on a parent that a separate child resource or the parent's property can declare (SNS subscription, EIP association, subnet IPv6 block, volume attachment): the declaration moved between the two with the same or another value, or removed, or a child replaced elsewhere while the parent declares its object too, by a deploy with updates before deletes, and a rollback from any point | #8920 (fixed with the model: the child's delete leaves what a surviving parent declares, `FixChild`; the parent's update leaves what a surviving child record holds, `ParentCheck`; a rollback re-adopts an old child that was handed over, `AdoptOld`, before it reverts the parent, `ChildFirst`) |
| `orphan-reader/CdkdOrphanReader.tla` | `cdkd rollback --orphan` over a copy the failed deploy made (a created resource, a replacement's new copy) and two readers moved onto it: the copy's removal step against each reader's revert, failure or `--orphan` | #8469 (fixed: an orphaned reader holds the copy from the replay's first step, across every journal segment, and a copy that cannot be kept is refused, modelled as `OrphanHolds`, `OrphanFromStart`, `AllSegments` and `RefuseUnkeepable`), a recurrence of #7736; #8832 (fixed: a reader holding a secret the copy minted, recorded only as `***`, cannot be reverted, so its revert is refused and the copy kept for it, modelled as `RefuseUnrestorable`); #8841 (fixed: a rotated access key is kept whenever any reader's operation in the failed deploy started, its update failed or landed included, `StartedKeeps`, and the kept copy is never deleted by a later deploy's cleanup, only dropped once IAM reports the key gone, `HoldCheck`; a rollback whose result save failed stops every owner action until `cdkd rollback` saves it, `FailStop`); #9008 (fixed: the rollback saves the hold before its first step or does not start, so a settled child journal, a failed journal write or an older cdkd never loses it, `HoldAhead`, and a re-run that stops early keeps it, `KeepInherited`) |
| `wiring-lifetime/CdkdWiringLifetime.tla` | The AWS wiring's temp dirs (CA bundle, Java trust store, sidecar config) that a `cdkd local run-task` app container, forwarder and sidecar bind-mount, when the task outlives cdkd (`--detach`, a retained `--keep-running`): the hand-over to the task record or the printed notice, an unwritable `kept` marker, a record write that fails, a ^C during the health wait, the exit hook's dispose, `kill -9`, the stale sweep, and `local stop-task` removing app containers, then forwarders, then the dirs | #8401 (fixed: the dirs are handed over before the record is written, modelled as `Fix`; the stop-task order as `Order` and `FwdFirst`; the no-engine notice before the wait as `NoticeBeforeWait`; the `--keep-running` arm with no Docker engine id as `NoEngineKeep`) |
| `held-interrupt/CdkdHeldInterrupt.tla` | One or two signals at a command with no interrupt handler of its own (`cdkd drift --revert` and `--accept`, `import`, `orphan`, `scrub`, `state orphan`, `state refresh-observed`) while it takes, holds and releases stack locks one after another | #10004 (fixed: the lock manager holds the signal until its last lock is released, modelled as `Guard`) |
| `interrupt-latch/CdkdInterruptLatch.tla` | The provider interrupt latch of a command scope: a Ctrl-C before the first provider wait of a deploy, destroy or rollback, and the watches started after it | #8860 (fixed: the shared SIGINT handler is installed when the command opens its interrupt scope, not by the first wait, modelled as `ArmAtScope`) |
| `arming-identity/CdkdArmingIdentity.tla` | `cdkd drift --revert` setting an instance volume's `DeleteOnTermination` back to `true` by device name, against a volume swapped or a root replaced from another AMI out of band before the drift read, during the confirmation prompt, or before a retried write | #8463 (fixed: the drift read records the volume at each device and the image; arming is planned only on the recorded image, and re-read immediately before each write attempt, modelled as `Revalidate`; the drift read the user confirmed is the proof and every later read must find the same volume, whatever its mappings, modelled as `Bind = "oldest"`); #8477 (fixed: on the Cloud Control route, whose handler writes every listed device's flag, every device the sent list sets true (re-sent whole on any change) is proved and re-read before each update attempt, and an unproven one's flag is left out of the list, modelled as `Route = "cc"`, `Gate = "everyTrue"`) |
| `destroy-holdback/CdkdDestroyHoldback.tla` | `cdkd destroy`'s dependents-first walk keeping what a resource depends on when a later run retries its delete: a failed delete, or a custom resource whose Delete handler answered FAILED or could not be reached (its provider Lambda, role and policy) | #8756 (recurrence of #5670; fixed: a skip whose outcome carries `retryNeedsDependencies` blocks its transitive dependencies over cdkd's delete-order edges, recorded and implicit, as a failure does — at least what CloudFormation's DELETE_FAILED keeps; modelled as `HoldOnRetry`) |
| `destroy-interrupt/CdkdDestroyInterrupt.tla` | A `cdkd destroy`, or a deploy's removal cleanup pass, force-quit or killed while deletes are in flight, then the next `cdkd deploy` (a removal added back); or (`Op = "replace"`) a deploy killed between a replacement's old delete and its successor's saved record, then a deploy with the change reverted; or (`Op = "rollback"`) a failed deploy's automatic rollback killed mid-step, then a deploy going forward again: a kept record whose resource AWS already deleted, or one at values AWS no longer holds; or (`Op = "cli"`) `cdkd rollback` re-creating what a failed delete-first replacement deleted, killed or failing anywhere: a marker left naming a live record, or a second create of a copy re-created under its old id; or (`Op = "cliRev"`) the same with a completed reversal whose settle a re-run must finish | #9194, #9207, #9227, #9242, #9464, #9514, #9452, #9566 (fixed: `destroyUnsettled` saved before the first delete, narrowed by the force-quit flush, kept at the end over a delete AWS may still finish, and for a replacement cleared by the save holding the successor's record; the rollback saves after each step, marks a record before its delete and names an in-place revert's keys unsettled until its step's save, or until the replay returned without sending it; the deploy reads each suspect record, re-creates what is gone and re-sends unsettled keys; `cdkd rollback` drops what it re-created from the marker in a save before the pop, keeping the op journaled until then; a copy re-created under its old id is stamped on its journaled op once the step's save lands, so a re-run neither creates it again nor leaves its mark; a completed reversal is stamped likewise, so a re-run notes its restored copy again; modelled as `Mode = "fixed"`) |
| `nested-detach/CdkdNestedDetach.tla` | A Retain-kept nested row leaves its parent (deploy removal, destroy, rollback of its CREATE), a kill at any step of the move, then a row re-added with the same id, its rollback, and a destroy of the kept stack | #9241 (fixed: the child records copied to a stack of their own, each source marked `detachingTo` so a Delete removal refuses it, pending until every source went and then marked complete, the sources deleted deepest first, the row dropped last; a nested CREATE refuses a child record holding resources no failed create of the row made; modelled as `Mode = "fixed"`) |
| `dependent-release/CdkdDependentRelease.tla` | The delete of a trust store or certificate whose listener the same run has just deleted, while AWS still counts the listener | #9820 (fixed, recurrence of #7874: the wait counts from the moment the run let go of the resource; a hold this run did not end keeps the short budget); #9887 (fixed, recurrence of #7874: a refusal in a wording no list holds is sent again when this run dropped a reference to the resource) |
| `deadline-retry/CdkdDeadlineRetry.tla` | A retry loop wrapped by the per-resource deadline (`--resource-timeout`): once the deadline has fired and the timeout is reported, the loop starts no new attempt behind it, and inside the deadline it still retries; under `--remove-protection` the loop and the compensation agree on which attempt is final, so a stop never leaves a guard stripped. | #8836 (NoAttemptAfterTimeout, NoEarlyGiveUp, NoGuardLeftStripped); #8837: a provider's own poll or retry loop sends nothing behind the timeout, a cleanup under `continueAfterDeadline` still finishes, and a two-half change under `runSwap` is never left at its midpoint (NoPollAfterTimeout, NoCleanupAbandoned, NoChangeStranded); #9055: a delete no resource row encloses (a replaced resource's old copy) has its own deadline (NoCopySendPastLimit); #9134: a throttle of that delete is re-sent within it (NoCopyLeftOverThrottle); #9247: a wait the run awaits holds the process, so a throttled guard read never ends it (NoRunCutOff) |
| `superseded-entries/CdkdSupersededEntries.tla` | The old copies `supersededResources` lists for a later delete, over one `cdkd rollback` of several kept `--no-rollback` renames: an entry goes for good once a record holds its copy again or AWS reports the copy gone, and a newer copy whose delete fails is listed. An entry whose name another owner took goes only for a type AWS cannot rename. An old copy whose id a record of another type shares (a bucket's policy) is listed too, so a deploy fixing the failures forward deletes it. | #8842 (recurrence of #6374; NoStaleSuperseded, NoForeignDelete, EveryCopyTracked), #8977 (NoEntryStuck, NoRenamedCopyDropped), #9244 (ForwardCopiesTracked), #9331 (ReadoptCopiesTracked), #9390 (EveryCopyTracked with a handler a listed copy reads), #9393 (the same, with the handler's delete during the replay) |
| `sg-default-egress/CdkdSgDefaultEgress.tla` | A security group's allow-all egress slot, filled by AWS at create: two separate egress rules created side by side, one of them equal to that default, then the rule moved inline while its separate record is deleted | #8915 (fixed: the create revokes the default, modelled as `Revoke` and `Shared`), #8916 (fixed: the delete leaves a rule the group declares, modelled as `Holder`) |
| `create-over-leftover/CdkdCreateOverLeftover.tla` | A deploy after a Ctrl-C during a create, over the resource that create left in AWS: AWS refuses the new one while the leftover holds what only one may hold (a VPC endpoint's private DNS name), and the successful deploy then settles the journal | #8968 (fixed: a refused create deletes its own logical id's leftover and sends again until AWS lets go of what it held; two AWS-assigned ids are two resources to the settle), #9792 (fixed: a custom resource's failed Create gets its Delete before the next Create), #9977 (fixed: so does a NAT gateway, whose create AWS accepts and fails later) |
| `expiry-checkpoint/CdkdExpiryCheckpoint.tla` | A deploy whose temporary credentials expire while AWS runs creates it accepted, and the deploy after it | #9977 (fixed: the creates in progress are journaled while the session still works; the deploy's own last segment replaces that one) |
| `shared-create/CdkdSharedCreate.tla` | A deploy that moves objects between logical ids where AWS answers an identical create with the object that exists, so the old and the new record name one object while the old record is deleted | #9709, #9720 (fixed: a delete waits for an in-flight identical create and leaves an object a surviving record names, in any stack of the nested tree), #9727 (fixed: so does the delete of any Cloud Control copy and of an inline IAM policy), #9983 (fixed: and one a record of another top-level stack names, which may deploy at the same time) |
| `created-replay/CdkdCreatedReplay.tla` | A create whose main call returned and whose follow-up call (an encryption, a tag, a wait) then failed with an error the retry loop retries, replayed as a whole | #9344 (fixed: an error marked created-before-failure is replayed only for a type the provider declares resuming, so the main call is never sent over what the earlier attempt made and the follow-up's own failure is reported) |
| `lost-create-answer/CdkdLostCreateAnswer.tla` | A create without an idempotency token whose request landed and whose answer was lost, sent again and refused because the name is taken, while another owner may hold or take that name | #9992 (fixed: the create goes through a client that leaves a 5xx to the engine, so the lost answer is seen, and the holder is taken as the create's own only in an application this run created) |
| `create-slot/CdkdCreateSlot.tla` | Creates of a type AWS makes one at a time per account and Region (`AWS::PCS::Cluster`), in one app, in several stacks of one command, and beside one another process creates | #9005 (fixed: the creates of one process wait in line, and each lists what is still creating before it is sent; a create that failed with that code is still never re-sent) |
| `unread-removal/CdkdUnreadRemoval.tla` | Removing a readable switch together with its write-only settings on Cloud Control (a Cloud WAN attachment's NAT gateway, a Cognito pool's MFA) across failed updates and their retries or reverts | #9041 (fixed: the removal turns off what this stack recorded, or sent while AWS showed it off, and nothing else) |
| `list-entry-removal/CdkdListEntryRemoval.tla` | Taking an entry out of a list Cloud Control never reads back (a RAM share's resources, a payment key's replica Regions, a stack set's targets) across failed updates and changes by hand | #9761 (fixed: the entry leaves AWS, and one this stack never sent stays) |
| `lattice-target-drain/CdkdLatticeDrain.tla` | A VPC Lattice target taken off and declared again by Cloud Control updates while AWS drains it | #9083 (fixed: cdkd judges the targets by their states and registers a wanted one AWS does not hold) |
| `throttled-destroy/CdkdThrottledDestroy.tla` | A `cdkd destroy` of a wide stack whose deletes AWS admits a few at a time | #9576, recurrence of #4774 (fixed: a throttled delete has its own budget, so throttles alone never report one as failed, and its wait ends on Ctrl-C); #9612 (fixed: the policy changes of one Lambda function wait in line, so none is refused) |
| `pending-id-add/CdkdPendingIdAdd.tla` | An id added back to a VPC endpoint while EC2 still applies its removal | #9372 (fixed: an update that adds an id first waits until the endpoint left `pending`) |
| `force-quit-update/CdkdForceQuitUpdate.tla` | The next deploy or rollback after a deploy was force-quit while Cloud Control ran one of its updates | #9940 (fixed: the journal notes the accepted update, so the next deploy sends it again, and a call refused by the running one waits for it) |
| `fsx-route-ownership/CdkdFsxRouteOwnership.tla` | Omitted FSx routes, an unrelated addition and interrupted updates or reverts | #9925 (retain declared associations and reconcile the settled update within that set) |
| `busy-call/CdkdBusyCall.tla` | An update or a delete AWS refuses because the resource is still changing for someone else (a Firehose stream whose encryption switches, or that is being created), or a create or delete refused while another operation runs (an AppConfig deployment, an ACM certificate, an EKS cluster) | #9924 (fixed: the call waits for the stream to settle and is sent again), #9927 (fixed: the create is sent again on CloudFormation's schedule), #9994 (fixed: the certificate delete is sent again), #10014 (fixed: a Cloud Control delete refused with a conflict is sent again on that schedule) |
| `endpoint-change/CdkdEndpointChange.tla` | The update of a REST API after its endpoint type changed, while API Gateway refuses another endpoint change | #9367 (fixed: a rollback restores the other settings first, and both routes wait for the endpoint change) |
| `ledger-entry/CdkdLedgerEntry.tla` | One logical id's create-token ledger entry through creates, replacements, dropped templates, rollbacks and destroys | #9145 (fixed: an entry goes once AWS holds nothing its token made, and a destroy looks an undeclared one up) |
| `state-destroy-order/CdkdStateDestroyOrder.tla` | `cdkd state destroy` over named stacks linked by `Fn::ImportValue`, typed in any order, and the active-import refusal that ends the run | #9137 (fixed: the named stacks are destroyed consumers first) |
| `drift-revert-order/CdkdDriftRevertOrder.tla` | the order `drift --revert` updates drifted resources in, over any recorded dependencies, cycles included | #9847 (fixed: a revert waits for the drifted resources it depends on) |
| `recorded-cycle/CdkdRecordedCycle.tla` | a destroy ordered by recorded dependencies after a deploy that failed partway, whose records mix two templates | #9519 (fixed: an edge that closes a cycle is left out) |
| `declared-destroy-order/CdkdDeclaredDestroyOrder.tla` | The order `cdkd destroy` picks for stacks that declare dependencies and also read each other's outputs | #9975 (fixed: a read that closes a cycle is left out, so a declared order always holds) |
| `destroy-consumer-recheck/CdkdDestroyConsumerRecheck.tla` | `cdkd destroy` / `cdkd state destroy` of a producer while other terminals deploy it with a new export and deploy a consumer importing it, between the pre-prompt read and the lock; a failed deploy adding a rollback orphan there; the same for a record with no resources (the empty-stack path) | #9169 (fixed: the scan under the lock re-derives whether the record may publish an export from both reads, modelled as `UnderLock = "current"`; the row comparison covers the orphan list, `CompareOrphans`; the empty-stack path scans under its lock, `EmptyScan`) |
| `export-index-removal/CdkdExportIndexRemoval.tla` | Removing a stack's state record and its entries in the exports index, beside other processes' imports of its export, with a failed index write or a kill in between | #9202 (fixed: the entries go before the record and again after it, and an import does not write back what it read before the file changed) |
| `export-index-region/CdkdExportIndexRegion.tla` | Which producer `Fn::ImportValue` binds when the one exports index keeps the last writer of a name two regions publish | #9249 (fixed: a cross-region entry yields to any producer of the consumer's region) |
| `import-destroy-race/CdkdImportDestroyRace.tla` | A producer deploy or destroy scans consumer records before a consumer saves an import or after it inlines the same value. | #9203 (fixed: after saving the import the consumer checks the producer lock, then its record, with `Check = "serial"`. A destroy lock, missing record or missing export stops the consumer). #9308 (fixed: a producer deploy lists retiring exports before the scan and keeps them across lock renewals with `Mark = "before-scan"`. An unexpired lock naming the import stops the consumer). #9724 (fixed: a successful no-change deploy releases a prior import when it can prove the import is gone). |
| `events-index/CdkdEventsIndex.tla` | The runs `cdkd events`, `cdkd diagnose` and the history readers list, over runs that finish, runs killed before or after their first event write, and an index gone missing | #9293 (fixed: the reader adds every run file the index does not name, modelled as `Union`) |
| `in-run-consumer-order/CdkdInRunConsumerOrder.tla` | One `cdkd deploy` run holding a producer that changes an export and a consumer whose record imports it, with or without an ordering edge between them and with or without the import in the consumer's new template | #9250 (fixed: the in-use export check exempts a consumer of the run only when the work graph orders it after the producer or its template imports none of the changed exports, modelled as `Exempt = "ordered"`); #9496 (fixed: the exemption reaches a consumer that imports only in a nested stack, so the old-copy hold counts every stack such a consumer runs after, modelled as `Hold = "runsAfter"`) |
| `nested-cleanup-order/CdkdNestedCleanupOrder.tla` | The cleanup after a successful `cdkd deploy`: a stack's old resources and the queued cleanups of its nested stacks, over every template of 4 rows | #9633 (fixed: a nested stack's cleanup runs where its row stands in the old template's delete order, modelled as `Order = "place"`) |
| `create-interval/CdkdCreateInterval.tla` | Creates of a type AWS accepts once per minute per account and Region (`AWS::HealthLake::FHIRDatastore`), sent by one process, with a handler that reaches the service late, and beside another process | #9027 (fixed: the sends of one process are spaced; a create that failed is still never re-sent) |
| `reverted-version/CdkdRevertedVersion.tla` | A versioned resource (an EC2 launch template, a state machine) and a reader of its version, over deploys, failed deploys with their rollback, and `cdkd drift --revert` before and after an `--accept` | #9140 (fixed: a revert records its new version and the earlier ones it proved to have the same content, and a reader that holds one is kept, modelled as `Rule = "proven"`) |

## Running

```bash
specs/tla/run.sh ci            # every config whose invariants hold on main (CI runs this)
specs/tla/run.sh ci 2/4        # one of CI's parallel parts (split in CI_SPLIT_MODELS)
specs/tla/run.sh bugs          # every bug-reproducing / assumption config: each must still FAIL
specs/tla/run.sh one lock/A    # one config, TLC output as-is
specs/tla/run.sh trace <dir>   # TLC over recorded lock traces (see below)
specs/tla/run.sh mbt journal   # regenerate tests/fixtures/tla-mbt/journal.json (see below)
specs/tla/run.sh mbt all check # fail when a committed MBT trace file is stale (CI runs this)
```

`run.sh` downloads `tla2tools.jar` v1.7.4 into `specs/tla/.tools/` and
verifies its sha256. It uses `$TLA_JAVA`, else a working `java`, else Docker
(`eclipse-temurin:21-jre`). `run.sh ci` takes about three minutes (most of it `lock/D`, `lock/E` and `rollback-order/O4`).

## Configs

CI runs every config in `CI_CONFIGS` (`run.sh`); a red one means the code or
the model changed so that an invariant that held on main no longer does.

| Config | Constants that matter | Invariants | Verdict on main |
| --- | --- | --- | --- |
| `lock/A` | timely renewal, own-write retry (`RetryMode = "own"`, main), no force-unlock | MutualExclusion, NoLostUpdate | holds (CI) |
| `lock/B` | renewals starve past the TTL, own-write retry | NoLostUpdate | holds (CI) — #7523 fixed |
| `lock/D` | one force-unlock, own-write retry | NoLostUpdate | holds (CI) — #7523 fixed |
| `lock/C`, `lock/E` | as B / D with no retry at all | NoLostUpdate | holds (CI) |
| `lock/B-prefix`, `lock/D-prefix` | as B / D with the blind retry (`RetryMode = "blind"`, main before #7526) | NoLostUpdate | **violated: #7523**, pre-fix witnesses |
| `journal/P1w-prefix` | as P1w with `LedgerGuard = FALSE` (main before #7704: a rollback that empties a first deploy deletes the record and the ledger, which may alone name a later, killed create) | NoUntrackedOrphan | **violated: #7704**, pre-fix witness |
| `journal/P5` | `NEXT NextD`: `cdkd destroy` beside deploys, rollbacks and kills, a kill allowed between a delete and its save and between deleteState's deletes; `DestroyGuard` (an operator, TRUE on main: a destroy settles each create only the ledger names before deleting the record and the ledger, #7710); `JournalFirst` (an operator, TRUE on main: deleteState deletes the journal before the record, #9215); `Reconcile` (an operator, TRUE on main: a destroy marks the record before its first delete and the next deploy drops a marked row whose resource is gone, #9194) | NoUntrackedOrphan, NoStaleReplay, PopOnce, NoStaleJournal, DeployConverges | holds (CI) |
| `journal/P5-prefix` | as P5 with `DestroyGuard <- NoDestroyGuard` (main before #7710: destroy deletes the ledger that alone names a killed create) | NoUntrackedOrphan | **violated: #7710**, pre-fix witness |
| `journal/P5j-prefix` | as P5 with `JournalFirst <- RecordFirst` (main before #9215: deleteState deletes the record, then sweeps the journal) | NoStaleJournal | **violated: #9215**, pre-fix witness |
| `journal/P5r-prefix` | as P5 with `Reconcile <- NoReconcile` (main before #9194: no destroyUnsettled marker, so a deploy reads a row a killed destroy left as unchanged) | DeployConverges | **violated: #9194**, pre-fix witness |
| `journal/P6` | `NEXT Next`: deploys, `cdkd rollback` and kills, a kill allowed between a replay delete and its save; `Reconcile` (TRUE on main: a replay delete of a pid a row names waits for the destroyUnsettled marker, #9242) | TypeOK, DeployConverges | holds (CI) — #9242 fixed |
| `journal/P6-prefix` | as P6 with `Reconcile <- NoReconcile` (main before #9242: a rollback killed after a delete leaves the row, read as unchanged) | DeployConverges | **violated: #9242**, pre-fix witness |
| `journal/P1w`, `P3`, `P3b` | write-ahead ledger; crashes; failing journal delete (all journal configs carry `StampSuperseded` and `LedgerGuard`, TRUE on main) | NoUntrackedOrphan, PopOnce | holds (CI) |
| `journal/P2`, `P2d`, `P24x` | a crash / a failing delete between the success save and the journal delete; `StampSuperseded = TRUE` (#7524's fix: the success save names the segments it superseded, and `cdkd rollback` sets them aside) | NoStaleReplay (`P24x` also NoStaleJournal, PopOnce, 3 deploys) | holds (CI) |
| `journal/P4` | same, fix on | NoStaleJournal, weakened to "every segment older than the last success is named as superseded" — a stale segment can still survive a kill, but inert | holds (CI) |
| `journal/P2-prefix`, `P2d-prefix`, `P4-prefix` | the same configs with `StampSuperseded = FALSE` (main before #7529) | NoStaleReplay, NoStaleJournal | **violated: #7524**, kept as pre-fix witnesses (`run.sh bugs`) |
| `journal/P1` | `WriteAhead = FALSE` (a create with no ledger intent) | NoUntrackedOrphan | violated: assumption config — a `kill -9` between a create and its save leaves the resource untracked unless a ledger intent covers it, which is the gap the create-token ledger narrows for token types |
| `dag/S1`, `S2`, `S4`, `S6`, `S8`, `D1`, `D2`, `L1`, `L2` | chain and diamond graphs, concurrency 1-3, the force-quit budget exit | DepsBeforeStart, ConcurrencyBound, SaveMonotone, NoDispatchAfterFailure, NoLostResource, Termination | holds (CI) |
| `dag/S3` | `Window = TRUE` (awaits between recording a create and `completedOperations.push`), `FlushReadsRecords = TRUE` (main) | NoLostResource | holds (CI) — #7525 fixed |
| `dag/S3-prefix` | as S3 with `FlushReadsRecords = FALSE` (main before #7530) | NoLostResource | **violated: #7525**, pre-fix witness |
| `dag/S9` | `FlushRechecks = TRUE` (main: once its segment is written, the flush checks again and adds what settled meanwhile) | NoLostLearnedResource | holds (CI) — #7528 fixed |
| `dag/S9-prefix` | as S9 with `FlushRechecks = FALSE` (main before #7539) | NoLostLearnedResource | **violated: #7528**, pre-fix witness |
| `dag/S10` | `SuccessTail = TRUE` (the success path's end step by step: a re-save, the flush's takeOver, a final save that may fail, a force-quit between any two), `GuardStateBehind = TRUE` (main) | NoLostLearnedResource, SaveMonotone | holds (CI) — #7700 fixed |
| `dag/S10w` | as S10 with `Window = TRUE` (awaits between a create's record and `completedOperations.push`, create.ts#provisionCreate): the MBT dag sample's second config | NoLostLearnedResource, SaveMonotone | holds (CI) |
| `dag/S10-prefix` | as S10 with `GuardStateBehind = FALSE` (main before #7700: takeOver at once, so a failed final save or a force-quit after it left a record a failed per-resource save dropped recorded nowhere) | NoLostLearnedResource | **violated: #7700**, pre-fix witness |
| `dag/S7` | `Reports = FALSE` (a provider that breaks the sink contract) | NoLostResource | violated: assumption config — shows the provider contract (A3) is load-bearing |
| `traits/R` | every trait combination; `RepointReaders = TRUE` (main: the replay re-points readers, #7723); `RbDelBudget = 3` (main: `deleteWithRollbackRetry`); `PreFlight = TRUE` (main: `refuseCreateBeforeDelete` before every destroy-then-create delete); `PreFlightReads = TRUE` (main: `refuseCreateAfterReadsBeforeDelete` after it); `RetryConflict = TRUE` (main: the provider re-sends a delete refused for a sibling's in-flight delete); a call-free refusal only (`RefuseRead = FALSE`) | P1, P2, P3rb, P3destroy, P4, RefusedReplacementKeepsOld, ReaderOnLiveCopy | holds (CI) — #7532, #7619 / #7627, #7653, #7723 fixed |
| `traits/R-prefix` | as R with `RbDelBudget = 0` (main before #7532: one call per rollback delete) | P2 | **violated: #7532**, pre-fix witness |
| `traits/R-7619-prefix` | as R with `PreFlight = FALSE` and `PreFlightReads = FALSE` (main before #7624 / #7634: the refusal fired inside `create()`, after the delete) | RefusedReplacementKeepsOld | **violated: #7619 / #7627**, pre-fix witness |
| `traits/R-7653-prefix` | as R with `RetryConflict = FALSE` (main before #7653: the refusal surfaced at once, matched by no engine retry classifier) | P2 | **violated: #7653**, pre-fix witness |
| `traits/R-8534` | as R, checking P2 alone: trait 1's last tick (`pc = 1`) refuses C in a second wording, the role assumable but a policy on it not yet propagated, which the retry classifies (`ClassifyPolicyWording = TRUE`, main: `FRESH_ROLE_UNNAMED_REFUSALS` in `fresh-role-patterns.ts`) | P2 | holds (CI) — #8534 fixed |
| `traits/R-8534-prefix` | as R-8534 with `ClassifyPolicyWording = FALSE` (main before #8534: CodeBuild's "Not authorized to perform DescribeSecurityGroups" matched no classifier and ended the retry mid-propagation) | P2 | **violated: #8534**, pre-fix witness |
| `traits/R-8803` | as R-8534 with `ClassifyFreshWording = FALSE` (a refusal wording no table lists, as Ground Station's "Unable to validate provided Kinesis Data Stream" was) and `ProvenanceRetry = TRUE` (main: `freshPrincipalRefused` in `retry.ts`, `fresh-principal-provenance.ts`), checking DeployRefusalsRetried: the deploy engine's arms retry it on provenance. P2 still fails there on the rollback arms (`rb*`), which carry no provenance and rely on the wording table | DeployRefusalsRetried | holds (CI) — #8803 fixed |
| `traits/R-8803-prefix` | as R-8803 with `ProvenanceRetry = FALSE` (main before #8803: a refusal no table lists failed the deploy at once while the role propagated) | DeployRefusalsRetried | **violated: #8803**, pre-fix witness |
| `traits/R-9025` | as R-8803 with `ClassifyPolicyWording = FALSE` and `IndirectRef = TRUE`: C reaches P only through another resource and AWS hides the reason, as Cloud Control does for a gateway target refused over its gateway's role; `IndirectProvenance = TRUE` (main: `writtenAtReferencedBy` with `indirect`) | DeployRefusalsRetried | holds (CI) — #9025 fixed |
| `traits/R-9025-prefix` | as R-9025 with `IndirectProvenance = FALSE` (main before #9025: only a direct reference to the role counted) | DeployRefusalsRetried | **violated: #9025**, pre-fix witness |
| `traits/R-9946` | as R-9025, the refusal being the handler framework's "did not stabilize", as an AppSync merged API's association gets; `ClassifyReasonless = TRUE` (main: `isOpaqueHandlerText` knows the framework's sentences) | DeployRefusalsRetried | holds (CI) — #9946 fixed |
| `traits/R-9946-prefix` | as R-9946 with `ClassifyReasonless = FALSE` (main before #9946: the sentence counted as a reason) | DeployRefusalsRetried | **violated: #9946**, pre-fix witness |
| `traits/R-9106-prefix` | as R with `ClassifyRelease = FALSE` (main before #9106: a Resilience Hub system refused "Cannot delete system with associated services" for a few seconds after its service's delete succeeded, a wording the retry did not know). R holds with it known (`dependent-release.ts`) | P2 | **violated: #9106**, pre-fix witness |
| `traits/R-9121` | as R with `PendingDelete = "waits"`: C is pending after its create, nothing waits for it, and AWS refuses its delete until then (a Glue connection under test), and the provider re-sends it (`providers/glue/connection.ts`) | as R | holds |
| `traits/R-9121-prefix` | as R-9121 with `PendingDelete = "fails"` (main before #9121: the rollback or destroy failed on that refusal) | P2 | **violated: #9121**, pre-fix witness |
| `traits/R-7632` | as R with `RefuseRead = TRUE` and `LateArm = TRUE` (the rbLate arm too: MBT draws its traits sample from this config): the create also refuses after an AWS read, which `refuseCreateAfterReads` mirrors before the delete (`PreFlightReads = TRUE`) | P1, P2, P3rb, P3destroy, P4, RefusedReplacementKeepsOld, ReaderOnLiveCopy | holds (CI) — #7632 fixed |
| `traits/R-7632-prefix` | as R-7632 with `PreFlightReads = FALSE` (main before #7632: only the synchronous, call-free pre-flight ran before the delete) | RefusedReplacementKeepsOld | **violated: #7632**, pre-fix witness |
| `traits/R-7723` | as R, checking `ReaderOnLiveCopy` alone: the rbRev arm opens with the failed forward's delete-first replacement (`fwdRep`, C updated onto its new copy or never reached) and ends with the replay's re-point of C (`RepointReaders = TRUE`, main: `sweepReaders` in `replay-completed.ts`) | ReaderOnLiveCopy | holds (CI) — #7723 fixed |
| `traits/R-7723-prefix` | as R-7723 with `RepointReaders = FALSE` (main before #7723: C kept the physical id AWS deleted) | ReaderOnLiveCopy | **violated: #7723**, pre-fix witness |
| `traits/R-7725` | as R-7723: the rbFail arm opens with the failed forward's delete-first replacement whose new copy's create failed (`fwdFail`: old copy gone, record unchanged, C never reached); the failed-op replay re-creates P under a new id and the reader sweep re-points C (`RepointRecreated = TRUE`) | ReaderOnLiveCopy | holds (CI) — #7725 fixed |
| `traits/R-7725-prefix` | as R-7725 with `RepointRecreated = FALSE` (main before #7725: C kept the physical id the forward deleted) | ReaderOnLiveCopy | **violated: #7725**, pre-fix witness |
| `traits/R-7747` | as R-7725, checking `RerunConverges`: the rbLost arm (`fwdLost`: P lost by an earlier run, C on its lost id; P created again, C moved onto it, the deploy fails); the rollback SENDS C's revert; AWS refuses it for good when C's old copy is lost (`lostOld`), settled as unrecoverable (`SettleLost = TRUE`, main), or only for now when a re-run can revert C, which stays a failure with the journal (#7736) | RerunConverges | holds (CI) — #7747 fixed |
| `traits/R-7747-prefix` | as R-7747 with `SettleLost = FALSE` (main before #7747: the revert fails for good and every re-run repeats it) | RerunConverges | **violated: #7747**, pre-fix witness |
| `traits/R-7725b` | as R-7725 with `LateArm = TRUE`, checking `LateRecreateConverges`: the rbLate arm (#7725's other half: C delete-first too; the failed forward replaced P and C, C's new create failed, so C is absent and its record names the deleted copy). The rollback reverses P, its reader sweep leaves C alone (`HeldFromSweep = TRUE`, main: `heldFromSweep`), and C's late re-create names P's re-created id | LateRecreateConverges, ReaderOnLiveCopy | holds (CI) — #7725 fixed |
| `traits/R-7725b-prefix` | as R-7725b with `HeldFromSweep = FALSE` (no hold: the sweep sends C's deleted copy an in-place update, refused for good) | LateRecreateConverges | **violated: #7725**, pre-fix witness |
| `segments/S-7746` | CdkdSegments.tla: two kept segments replace P (ids 1 -> 2, 2 -> 3), C reads it; `cdkd rollback` replays newest first, re-runs on a failure or a Ctrl-C (at any point, once) from the moves the popped newer segment carried onto it (`Persist = TRUE`); the older segment reads the copy the newer one re-created as its own, with id evidence from the run's moves (`RecognizeRestored = TRUE`, main) | ReplayConverges, ReaderOnLive, Converges | holds (CI) — #7746 fixed |
| `segments/S-7746-prefix` | as S-7746 with `RecognizeRestored = FALSE` (main before #7746: the older op skips, C is sent the deleted id 1 on every run) | ReplayConverges | **violated: #7746**, pre-fix witness |
| `segments/S-7746-persist-prefix` | as S-7746 (one Ctrl-C at any point) with `Persist = FALSE` (main before #7746's interrupt fix: the moves lived in memory only, so a Ctrl-C after the newer segment popped left the older one without evidence) | ReplayConverges | **violated: #7746**, pre-fix witness |
| `segments/S-9446-save-prefix` | as S-7746 with `SaveEvidence = FALSE` (#9446's evidence in memory only, and no equal-properties recognition: a Ctrl-C after the reversal's state save leaves the re-run without evidence) | ReplayConverges | **violated**, design witness |
| `stale-update/S-9446-create-prefix` | as S-9435 with `CreateRanOnly = FALSE` (an even older CREATE follows a re-point move a held reversal noted) | OldestOwnCopy | **violated: #9446**, pre-fix witness |
| `stale-update/S-9446-inplace-prefix` | as S-9435 with `HeldSkips = FALSE` (an in-place update on a copy the newer segment left marked is refused) | HeldNoStop | **violated**, review witness |
| `held-copies/H-9446-reuse` | CdkdHeldCopies.tla: ids A -> (re-created B) -> C -> B, the newest replacement held; one Ctrl-C at any point; every fix on | HeldStays, Tracked, ReplayFinishes, Finishes | holds (CI) — #9446 fixed |
| `held-copies/H-9446-reuseheld` | a held replacement whose new copy an earlier rollback re-created under another id the older CREATE's evidence also names | HeldStays, Tracked, ReplayFinishes, Finishes | holds (CI) |
| `held-copies/H-9446-sameid` | a held delete-first same-id replacement over an older CREATE of that id | HeldStays, Tracked, ReplayFinishes, Finishes | holds (CI) |
| `held-copies/H-9446-sameidrev` | a delete-first same-id replacement nothing holds: its reversal puts the old copy back under the same id, no mark is written, and the older CREATE deletes it | Reverted, ReplayFinishes, Finishes | holds (CI) |
| `held-copies/H-9446-named` | a fixed name 1 -> 3 -> 1 -> 3, nothing held: every op reverses | Reverted, ReplayFinishes, Finishes | holds (CI) |
| `held-copies/H-9446-unique` | AWS-minted ids 1 -> 2 -> 3, nothing held (#7746's shape) | Reverted, ReplayFinishes, Finishes | holds (CI) |
| `held-copies/H-9446-preview` | a nested child's plan after its newer parent run popped (its child segment kept, not replayed) | PreviewAgrees | holds (CI) |
| `held-copies/H-9446-stale` | a nested child's plan over a newer segment it plans itself, whose interrupted earlier replay saved what it left; the re-replay reverses a same-id replacement | PreviewAgrees, Reverted | holds (CI) |
| `held-copies/H-9446-orphan` | `cdkd rollback` of a nested child drops an orphaned segment holding a left mark before the older CREATE runs | HeldStays | holds (CI) |
| `held-copies/H-9446-planheld` | the plan of a held same-id reversal (a listed copy reads its new copy) and of an older CREATE of that id | PreviewAgrees, HeldStays | holds (CI) |
| `held-copies/H-9446-runtime` | a reversal whose hold the run decides when it meets the copy (`Decide`, either way) | PreviewCovers, HeldStays | holds (CI) |
| `held-copies/H-9446-target` | the automatic rollback's evidence saves around another writer's append | SavedOnOwn | holds (CI) |
| `held-copies/S-9446-reuse-prefix` | as H-9446-reuse with no marks and #9446's round-one guard (`Heuristic`: a newer id the record holds guards older ops in memory; a pop strips older links to the removed segment's new id) | HeldStays | **violated**, design witness |
| `held-copies/S-9446-sameid-prefix` | as H-9446-sameid with the round-one guard (a same-id op names no new id) | HeldStays | **violated**, design witness |
| `held-copies/S-9446-memory-prefix` | as H-9446-reuse with `SaveHeld = FALSE` (marks in memory only, lost to a Ctrl-C after the held segment's pop) | HeldStays | **violated**, design witness |
| `held-copies/S-9446-preview-prefix` | as H-9446-preview with `PreviewLoadsNewer = FALSE` | PreviewAgrees | **violated**, design witness |
| `held-copies/S-9446-stale-prefix` | as H-9446-stale with `PreviewPlannedFirst = FALSE` | PreviewAgrees | **violated**, review witness |
| `held-copies/S-9446-orphan-prefix` | as H-9446-orphan with `DropCarries = FALSE` (the in-memory drop of an orphaned child segment carries no evidence) | HeldStays | **violated**, review witness |
| `held-copies/S-9446-planheld-prefix` | as H-9446-planheld with `PreviewMarksPlanned = FALSE` (the plan neither predicts a listed copy's hold nor marks what its own newer segments leave) | PreviewAgrees | **violated**, review witness |
| `held-copies/S-9446-runtime-prefix` | as H-9446-runtime with `PreviewGuessesRuntime = TRUE` (the plan guesses a hold the run decides when it meets the copy) | PreviewCovers | **violated**, review witness |
| `held-copies/S-9446-target-prefix` | as H-9446-target with `SaveByTimestamp = FALSE` (saves on the journal's newest segment) | SavedOnOwn | **violated**, design witness |
| `held-copies/S-9446-overmark-prefix` | as H-9446-sameidrev with `MarkByIdOnly = TRUE` (a mark by id alone: the same-id reversal's re-created copy is marked and the older CREATE never deletes it) | Reverted | **violated**, design witness |
| `held-copies/S-9446-forwardonly-prefix` | as H-9446-reuseheld with `MarkForwardOnly = TRUE` (a held op marks only its own new id, not the re-created copy the record holds) | HeldStays | **violated**, design witness |
| `live-identity/LI-9741` | CdkdLiveIdentity.tla: 2 newer deploys, 3 reversals, 2 out-of-band deletes or creates, 3 rollback runs, ids 1..3, every check on | NoStaleAct, DoneSettled | holds (CI) — #9741, #9445 fixed |
| `live-identity/LI-9741-acts` | as LI-9741, checking that an act is reachable | NeverActs | **violated**, liveness witness |
| `live-identity/LI-9741-acts-carried` | as LI-9741, checking that an act on a link an earlier run wrote is reachable | NeverActsCarried | **violated**, liveness witness |
| `live-identity/LI-9741-nocheck-prefix` | as LI-9741 with `LiveCheck = FALSE` (main: a carried link acts on the id alone) | NoStaleAct | **violated: #9741**, pre-fix witness |
| `live-identity/LI-9741-compare-record-not-aws-prefix` | as LI-9741 with `CompareRecord = TRUE` (the link's identity is compared with the record's saved one, and no delete guard compares that with AWS) | NoStaleAct | **violated**, design witness |
| `live-identity/LI-9741-chain-without-replaced-identity-prefix` | as LI-9741 with `ChainCheck = FALSE` (a hop is followed whatever copy it re-created) | NoStaleAct | **violated**, design witness |
| `live-identity/LI-9741-same-id-unchecked-prefix` | as LI-9741 with `SameIdCheck = FALSE` (a copy an earlier run re-created under the op's own id is acted on by id with no delete guard) | NoStaleAct | **violated**, design witness |
| `live-identity/LI-9445-stamp-on-skip-prefix` | as LI-9741 with `RefuseStamp = FALSE` (main: a step whose identity read refused the copy still journals its stamp, so a re-run takes the op as done) | DoneSettled | **violated: #9445**, pre-fix witness |
| `stale-update/S-9435` | CdkdStaleUpdate.tla: S1 updated T in place on copy 1, S2 replaced it with copy 2 (which may hold S1's properties); S2's replay reverses (delete-first: re-creates copy 3), holds copy 2 (delete-first: a re-point move 1 -> 2) re-creates onto the live copy 2, or is an in-place update that moved 1 to 2; an older op without evidence is refused and the run stops before an even older CREATE of 1; every guard TRUE, `PropsEvidence` FALSE (main) | NoUntrackedCopy, RevertsOwnCopy, RevertsOwnedCopy, NoOlderAfterRefusal, RevertsMovedCopy | holds (CI) — #9435 fixed |
| `stale-update/S-9435-prefix` | as S-9435 with both FALSE (main before #9435: the older op reverts copy 2 and rewrites the record to 1) | NoUntrackedCopy | **violated: #9435**, pre-fix witness |
| `stale-update/S-9435-moved-prefix` | as S-9435 with `KeepAddressedId = FALSE` (the classifier fix alone: the revert of moved copy 3 records the deleted id 1) | NoUntrackedCopy | **violated: #9435**, pre-fix witness |
| `stale-update/S-9435-evidence-prefix` | as S-9435 with `IdEvidence = FALSE` (the record fix alone: the older op's revert reaches copy 2, a newer deploy's copy) | RevertsOwnCopy | **violated: #9435**, pre-fix witness |
| `stale-update/S-9435-props-prefix` | as S-9435 with `PropsEvidence = TRUE` (equal properties counted: a newer deploy's copy holding S1's properties is reverted) | RevertsOwnCopy | **violated**, design witness |
| `stale-update/S-9435-held-prefix` | as S-9435 with `OwnRanOnly = FALSE` (any move counted: a held reversal's re-point move sends the revert to the held copy) | RevertsOwnCopy | **violated**, design witness |
| `stale-update/S-9435-restore-prefix` | as S-9435 with `RestoreGuard = FALSE` (restore-policies ahead of the id check: a newer copy holding the previous properties gets the older policies) | RevertsOwnCopy | **violated**, design witness |
| `stale-update/S-9435-promote-prefix` | as S-9435 with `CreatedOnly = FALSE` (a re-create returning the live copy recorded as evidence) | RevertsOwnCopy | **violated**, design witness |
| `stale-update/S-9435-stop-prefix` | as S-9435 with `StopOnRefusal = FALSE` (the refused segment is set aside and an older CREATE acts on the copy the record names) | NoOlderAfterRefusal | **violated**, design witness |
| `stale-update/S-9435-movedrevert-prefix` | as S-9435 with `MovedRevertOwns = FALSE` (a newer in-place revert that moved the id is no evidence, so the older op is refused where main reverts) | RevertsMovedCopy | **violated**, design witness |
| `kept-creates/K` | CdkdKeptCreates.tla: S2 (newer) wrote T, which depends on A; S1 (older) holds A's op (a delete-first reversal, an in-place revert, or a skip); S2's replay leaves T on its copy, restores it, or deletes it; one Ctrl-C at any point; every pop carries S2's op ids onto S1 (`Carry = TRUE`, main), and S1 is refused before it runs while a carried record in state reaches an A it acts on, or a copy S2's rollback kept by policy, saved onto S1, reads it | NoDeleteReadByNewer, CarriedCoversLeft, RefusesOnlyForLeft, OwnSegmentRuns, Converges | holds (CI) — #9400, #9767 fixed |
| `kept-creates/K-prefix` | as K with `Carry = FALSE`, no Ctrl-C (main before #9400: S1 was told nothing of what S2 left in state) | NoDeleteReadByNewer | **violated: #9400**, pre-fix witness |
| `kept-creates/K-chain` | as K with `Chain = TRUE`: T reaches A only through M, another record a newer deploy wrote and S1 leaves; the walk follows M's dependencies (`Closure = TRUE`, main) | NoDeleteReadByNewer, CarriedCoversLeft, RefusesOnlyForLeft, OwnSegmentRuns, Converges | holds (CI) — #9400 fixed |
| `kept-creates/K-chain-prefix` | as K-chain with `Closure = FALSE`, no Ctrl-C (only T's direct dependencies checked: A changed under the copy T reaches through M) | NoDeleteReadByNewer | **violated: #9400**, pre-fix witness |
| `kept-creates/K-restored-prefix` | as K with `Proven = FALSE`, no Ctrl-C (main before #9601: a T whose record the newer segment's rollback put back whole still refused S1) | RefusesOnlyForLeft | **violated: #9601**, pre-fix witness |
| `kept-creates/K-unrecorded-prefix` | as K with `Recorded = FALSE` (main before #9767: nothing keeps the copy S2's rollback kept by policy, so S1 changes what it reads) | NoDeleteReadByNewer | **violated: #9767**, pre-fix witness |
| `kept-creates/K-leave-prefix` | as K with `AtStep = FALSE` (found in review of #9767: the copy saved only as S2 leaves; a stop after the step's state save loses it, and the re-run that finds the step done leaves it unsaved, so S1 changes what it reads) | NoDeleteReadByNewer | **violated: #9767**, pre-fix witness |
| `kept-creates/K-uncontained-prefix` | as K with `Contained = FALSE`: the copy saved onto S1 also holds S2, so S2's re-run after a stop between that save and its pop is refused | OwnSegmentRuns | **violated**, a rejected design of #9767 |
| `kept-creates/K-stale-proof` | as K with `Checked = FALSE`: the proof that T was put back is taken without comparing the record, so an import or an older cdkd writing T between two runs goes unseen | NoDeleteReadByNewer | **violated**, a rejected design of #9601 |
| `finish-segment/F` | CdkdFinishSegment.tla: S1's ops X, Y, Z (any order edges, no cycle), T and M (a newer record S1 has no op for) read at most one id; one Ctrl-C and a re-run; the run holds the closure and runs the rest (main after #9469) | NoReadOfGone, NoOrphan, FinishesUnheld, PlanShowsEveryAct, NoReaderNoHold, Converges | holds (CI) |
| `finish-segment/F-failed` | as F with a failed op replayed in its own pass or late behind a completed op (`FailedOps`), and an unselected failed op (`Unselected`) | as F | holds (CI) |
| `finish-segment/F-inplace` | as F with in-place reverts, which move no copy and take no order edge (`InPlaces`) | as F | holds (local; 2.5M states) |
| `finish-segment/F-hidden` | as F with one unrecorded read per op only the replay order sees (`HiddenReads`) | as F | holds (local) |
| `finish-segment/F-cycle` | as F with order cycles the replay breaks by its base order (`Cycles`) | as F | holds (local) |
| `finish-segment/F-prefix` | as F with `Finish = FALSE`, no Ctrl-C (main before #9469: the whole segment refused) | FinishesUnheld | **violated**, design witness |
| `finish-segment/F-anyway` | as F with `Seed = FALSE` (finish by running every op) | NoReadOfGone | **violated**, design witness |
| `finish-segment/F-walk` | as F-inplace with `WalkHeld = FALSE` (a held op is no reader: what it reads is changed) | NoReadOfGone | **violated**, design witness |
| `finish-segment/F-order` | as F-hidden with `ByOrder = FALSE` (the closure follows recorded reads only and misses the hidden one) | NoReadOfGone | **violated**, design witness |
| `finish-segment/F-drop` | as F-cycle with `PreDrop = FALSE` (the closure follows only the edges the replay keeps) | NoReadOfGone | **violated**, design witness |
| `finish-segment/F-await` | as F-failed's failed op with `FailedAwaits = FALSE` (a late failed op runs though the op it awaits is held) | NoReadOfGone | **violated**, design witness |
| `finish-segment/F-forget` | as F with `KeepHeld = FALSE` (finishing pops S1 with held ops in it) | NoOrphan | **violated**, design witness |
| `finish-segment/F-plan` | as F with `PlanSame = FALSE` (the plan still says S1 is refused while the run finishes it) | PlanShowsEveryAct | **violated**, design witness |
| `finish-segment/F-inert` | as F with one op's verdict fixed (`--orphan`, a refused replacement routing) or liftable (a stale-update refusal, an in-place revert once lifted) (`Verdicts`): a hit counts only acting ops, the read rule skips only fixed ones (newer-readers-preflight.ts#newerReaderHits `inert`) | as F | holds (CI) |
| `finish-segment/F-stale-prefix` | as F-inert with `ExemptLiftable = TRUE` (the read rule also skips a stale-update refusal, before 6b26f8d2b5): the refusal is lifted at its step and reverts under a held reader | NoReadOfGone | **violated**, pre-fix witness |
| `finish-segment/F-moved` | as F with one read only the run's own moves make (`RunMoves`): the run closes its held set over it (replay-completed.ts#replayRollbackUnbound `heldOrder`, segment-finish.ts#widenedHolds), and the plan keeps its sure set and names the rest as possibly held (preview.ts#printPass `failedMoves`, MOVED_MORE) | as F | holds (CI) |
| `finish-segment/F-moved-prefix` | as F-moved with `RunWidens = FALSE` (the run holds the preflight's set only) | NoReadOfGone | **violated**, design witness |
| `finish-segment/F-moved-plan` | as F-moved with `PlanMoved = FALSE` (the plan names the preflight's sure set though a move widens it) | PlanShowsEveryAct | **violated**, design witness |
| `finish-segment/F-shares` | as F with two ops whose records name one object written in place, an inline policy or a Route 53 record set (`SharedNames`): the closure holds both (shared-name-neighbours.ts#sharedNameNeighbours) | as F | holds (CI) |
| `finish-segment/F-shares-inert` | as F-shares with one op's verdict fixed (`Verdicts`; a liftable op shares as an acting one, which F-shares bounds, since it may only act less) and no interrupt: the closure holds no fixed op, which sends no call (segment-holds.ts#closeHeld `inert`) | as F | holds (CI) |
| `finish-segment/F-shares-prefix` | as F-shares (`Verdicts` too) with `ShareHold = FALSE` (before the shared-name closure: an unheld op puts or deletes the inline policy a held op's record holds) | NoReadOfGone | **violated**, pre-fix witness |
| `moved-id-cleanup/M` | every flag `TRUE` (main) | NoReaderOnDeletedId, NoNeedlessKeep, NoDeleteUnderReader, RegistryHolds, NoInUpdateDeleteUnderReader, NoRegistryDeleteUnderReader, NoPeerDeadlock, NoAttemptReadDeleted, NoHeldAfterLandedRevert, Converges | holds (CI) — #9470, #9515, #9651, #9667 fixed |
| `moved-id-cleanup/M-prefix` | `ReaderCheck = FALSE` (main before #9470: only a record holding the id as its physical id keeps it) | NoReaderOnDeletedId | **violated: #9470**, pre-fix witness |
| `moved-id-cleanup/M-left-prefix` | `LeftLive = FALSE` (a created reader the replay drops from state is not seen) | NoReaderOnDeletedId | **violated**, design witness |
| `moved-id-cleanup/M-seg-prefix` | `AcrossSegments = FALSE` (a reader a newer segment dropped is not seen by A's segment) | NoReaderOnDeletedId | **violated**, design witness |
| `moved-id-cleanup/M-attempt-prefix` | `AttemptReaders = FALSE` (main before #9515: a failed UPDATE left on the id AWS took is read only by its old record) | NoReaderOnDeletedId | **violated: #9515**, pre-fix witness |
| `moved-id-cleanup/M-persist-prefix` | `Persist = FALSE` (main before #9515: a re-run after an interrupt forgets what the interrupted run left live) | NoReaderOnDeletedId | **violated: #9515**, pre-fix witness |
| `moved-id-cleanup/M-registry-prefix` | `RegistryComplete = FALSE` (main before #9651: a copy left live and recorded nowhere is not seen by the cleanup) | NoReaderOnDeletedId | **violated: #9651**, pre-fix witness |
| `moved-id-cleanup/M-registry-x-prefix` | `RegistryComplete = FALSE` (main before #9651: nor by a replacement's new-copy delete) | NoDeleteUnderReader | **violated: #9651**, pre-fix witness |
| `moved-id-cleanup/M-flush-prefix` | `QueuedRead = FALSE` (#9651 before the delete gate: an interrupted pass's flush deletes a new copy an unlisted moved-off id still queued reads) | NoDeleteUnderReader | **violated: #9651**, pre-fix witness |
| `moved-id-cleanup/M-gate-prefix` | `RegistryRead = FALSE` (a delete path that ignores the left-live registry) | NoDeleteUnderReader | **violated**, design witness |
| `moved-id-cleanup/M-inupdate-prefix` | `InUpdateRead = FALSE` (#9651 before the in-update hook: a provider replacing inside its own `update()` deletes the copy a copy left live reads) | NoInUpdateDeleteUnderReader | **violated: #9651**, pre-fix witness |
| `moved-id-cleanup/M-forget` | `RegistryComplete = FALSE` with the seeded registry (a leave-live site that forgets its note) | NoReaderOnDeletedId, NoDeleteUnderReader, NoInUpdateDeleteUnderReader, RegistryHolds, NoAttemptReadDeleted, NoHeldAfterLandedRevert, Converges | holds (CI) — the seeded polarity fails safe |
| `moved-id-cleanup/M-remove-prefix` | `RemoveUnconfirmed = TRUE` (an entry leaves the registry without a confirmed delete) | NoDeleteUnderReader | **violated**, design witness |
| `moved-id-cleanup/M-needle-prefix` | `UnknownReads = FALSE` (#9651 before the monotone reads: a copy with no record reads only what a needle spots in its bag) | NoRegistryDeleteUnderReader | **violated: #9651**, pre-fix witness |
| `moved-id-cleanup/M-row-prefix` | `ResourceIdentity = FALSE` (#9651 before the resource identity: entries match by logical id, so one copy's delete retires its twin and another logical id's delete of the same resource is no read) | NoRegistryDeleteUnderReader | **violated: #9651**, pre-fix witness |
| `moved-id-cleanup/M-peer-prefix` | `PeerProvenance = FALSE` (#9651 before peer provenance: two failed ops' copies with no record hold each other's delete) | NoPeerDeadlock | **violated: #9651**, pre-fix witness |
| `moved-id-cleanup/M-merge-prefix` | `MonotoneMerge = FALSE` (#9651: merging two notes of one copy keeps only the first note's reads) | NoRegistryDeleteUnderReader | **violated: #9651**, design witness |
| `moved-id-cleanup/M-xseed-prefix` | `SaveSeededReads = FALSE` (main before #9656: a pop drops a copy only seeded, so after a kill before its cleanup and a second kill right after the pop, a run deletes a new copy it reads) | NoDeleteUnderReader | **violated: #9656**, pre-fix witness |
| `moved-id-cleanup/M-attemptreads-prefix` | `AttemptHolds = FALSE` (main before #9667: a failed UPDATE's attempt holds only moved-off ids, so a rollback that does not revert it deletes the created resource it reads) | NoAttemptReadDeleted | **violated: #9667**, pre-fix witness |
| `moved-id-revert/V` | every flag `TRUE` (main) | CommittedStays, NoUntrackedCopy, RecordLive | holds (CI) — #9713 fixed |
| `moved-id-revert/V-prefix` | `Readopt = FALSE` (main before #9713: an `Update` with the old properties, whose answer the record takes) | CommittedStays | **violated: #9713**, pre-fix witness |
| `moved-id-revert/V-hold-prefix` | `HoldOlder = FALSE` (the cleanup deletes an id an older segment goes back to, answered twice) | RecordLive | **violated**, design witness |
| `moved-id-revert/V-stamp-prefix` | `StampFirst = FALSE` (a cleanup killed before its last save leaves the journal to replay) | RecordLive | **violated**, design witness |
| `retained-copies/R-9444` | `Later = FALSE`, every other flag `TRUE` (main) | RetainedNamed, NoNeedlessEntry, Finishes | holds (CI) — #9444 fixed |
| `retained-copies/R-9444-prefix` | `Record = FALSE` (main before #9444: the segment pops whatever its replay left) | RetainedNamed | **violated: #9444**, pre-fix witness |
| `retained-copies/R-9444-order-prefix` | `BeforePop = FALSE` (the copy is written after the pop, so a Ctrl-C between loses it) | RetainedNamed | **violated**, design witness |
| `retained-copies/R-9594` | every flag `TRUE`: a later destroy or legacy re-adoption acts on its own copy's entry only (main) | RetainedNamed, NoNeedlessEntry, Finishes | holds (CI) — #9594 fixed |
| `retained-copies/R-9594-prefix` | as R-9594 with `PerCopy = FALSE` (main before #9594: both act on every entry of the logical id) | RetainedNamed | **violated: #9594**, pre-fix witness |
| `repoint-plan/R` | every flag `TRUE` but `PlanNarrowsIgnoresCheck` (main) | PlanShowsEveryDelete, PlanShowsEveryRefusal, RunUnchanged, PlanExactOutsideReach, PlanDefiniteOutsideReach, Finishes | holds (CI) — #9562, #9639 fixed |
| `repoint-plan/R-prefix` | every flag `FALSE` but `PlanAdditive` and `PlanAsksAsMain` (main before #9562: the plan models no re-point) | PlanShowsEveryDelete | **violated: #9562**, pre-fix witness |
| `repoint-plan/R-sweep-prefix` | `PlanSweep = FALSE` (a reader outside the journal, or one whose op already ran, is not listed) | PlanShowsEveryDelete | **violated**, design witness |
| `repoint-plan/R-pending-prefix` | `PlanPending = FALSE` (a pending journaled reader stays `skip — already reverted`) | PlanShowsEveryDelete | **violated**, design witness |
| `repoint-plan/R-carry-prefix` | `PlanCarries = FALSE` (an older segment's reader is classified without the moves) | PlanShowsEveryDelete | **violated**, design witness |
| `repoint-plan/R-failed-prefix` | `PlanFailedUpstream = FALSE` (a failed op's re-create moves no reader in the plan) | PlanShowsEveryDelete | **violated**, design witness |
| `repoint-plan/R-revision-prefix` | `PlanRevision = FALSE` (an in-place revert minting a new revision moves no reader in the plan) | PlanShowsEveryDelete | **violated**, design witness |
| `repoint-plan/R-additive-prefix` | `PlanAdditive = FALSE` (the placeholder feeds the plan's own verdicts: a held reader keeps a resource the run deletes) | PlanShowsEveryDelete | **violated**, design witness |
| `repoint-plan/R-reached-prefix` | `PlanReached = FALSE` (a reached replacement's reversal, or a reader of a revision a reached op mints, is not shown) | PlanShowsEveryDelete | **violated**, design witness |
| `repoint-plan/R-failedreader-prefix` | `PlanFailedReaders = FALSE` (a resource whose only op in the segment failed is not listed, though the sweep re-points it) | PlanShowsEveryDelete | **violated**, design witness |
| `repoint-plan/R-held-prefix` | `PlanHeldMoves = FALSE` (a held delete-first reversal seeds no move, though the run re-points its readers onto the live copy) | PlanShowsEveryDelete | **violated**, design witness |
| `repoint-plan/R-refusal-prefix` | `PlanRefusalWorstCase = FALSE` (a newer-reader refusal a move decides is not shown) | PlanShowsEveryRefusal | **violated**, design witness |
| `repoint-plan/R-registry-prefix` | `PlanRegistryHolds = FALSE` (with something seeding the run's delete registry, a delete it holds is shown as sent, and the refusal it causes is not shown) | PlanShowsEveryRefusal | **violated**, design witness |
| `repoint-plan/R-unplanned-prefix` | `PlanUnplannedBinds = FALSE` (a nested child's planned proofs hide what a newer segment its parent never replays wrote) | PlanShowsEveryRefusal | **violated**, design witness |
| `repoint-plan/R-narrow-prefix` | `PlanNarrows = FALSE` (#9598: every row after any move shows its worst case, and the check only a possible refusal) | PlanExactOutsideReach | **violated: #9639**, pre-fix witness |
| `repoint-plan/R-check-prefix` | `PlanNarrowsIgnoresCheck = TRUE` (a refusal stays definite though a move reaches the reader it reads) | PlanShowsEveryDelete | **violated**, design witness |
| `repoint-plan/R-self-prefix` | `PlanSelfUnproven = FALSE` (a revision minted with no reader leaves the check sure, though the run cannot prove the mover's record put back) | PlanShowsEveryRefusal | **violated**, pre-fix witness |
| `repoint-plan/R-copy-prefix` | `PlanKeptCopies = FALSE` (a custom resource that moves only itself leaves the check sure, though a copy a policy keeps reads the older segment's change with no newer id left) | PlanShowsEveryRefusal | **violated**, pre-fix witness |
| `repoint-plan/R-readercopy-prefix` | `PlanReaderCopies = FALSE` (a reached custom reader outside the journal leaves the check sure, though the run checks its kept copy) | PlanShowsEveryRefusal | **violated**, pre-fix witness |
| `repoint-plan/R-isolated-prefix` | `PlanIsolated = FALSE` (the plan acts on its guess: notes a verdict the run reads, or refuses on a restored dependency) | RunUnchanged | **violated**, design witness |
| `repoint-plan/R-asks-prefix` | `PlanAsksAsMain = FALSE` (past a check main does not stop at, the plan skips the AWS re-check main makes, so the run reads AWS itself) | RunUnchanged | **violated**, design witness |
| `queued-reader-hold/Q` | `Mode = "D"`, `Registry = TRUE`, `Untracked = "after"` (a copy reading X is left untracked only after X's step) | NoDeleteUnderReader, NoUnusedKept, QueuedListed, Converges | holds (CI) — #9641 fixed |
| `queued-reader-hold/Q-registry` | `Mode = "D"`, `Registry = TRUE`, `Untracked = "any"` (a copy left live untracked before a reader check, seen through the registry) | NoDeleteUnderReader, NoUnusedKept, Converges | holds (CI) — #9641 with #9651 |
| `queued-reader-hold/Q-prefix` | `Mode = "Main"` (main before #9641: the cleanup runs after every step) | NoUnusedKept | **violated: #9641**, pre-fix witness |
| `queued-reader-hold/Q-release-prefix` | `Mode = "Release"`, `Registry = FALSE` (the earlier design: after the cleanup, a kept copy no tracked reader reads is deleted) | NoDeleteUnderReader | **violated**, design witness: a reader left live untracked after the keep |
| `queued-reader-hold/A-prefix` | as Q-registry with `Registry = FALSE` (before #9651's registry) | NoDeleteUnderReader | **violated: #9651**, pre-fix witness |
| `delete-in-flight/A`, `P` | `Kind` atomic (the provider and direct deletes) / predelete (Redshift, replication group), `Mode = "fixed"` (main) | SnapshotBehindOk, OwnRetryJoins | holds (CI) — #7933 fixed |
| `delete-in-flight/A-prefix` | as A with `Mode = "failPrefix"` (main before #7933: every second-delete refusal failed) | OwnRetryJoins | **violated: #7933**, pre-fix witness |
| `delete-in-flight/P-prefix` | as P with `Mode = "skipPrefix"` (main before #7933: a refused pre-delete snapshot was skipped as "likely already deleting") | SnapshotBehindOk | **violated: #7933**, pre-fix witness |
| `delete-in-flight/N` | `Kind = "plain"` (a type that takes no final snapshot: DocDB / Neptune instance, FSx, Cloud Map namespace, Lambda function, MicroVM image, web function endpoint), `Mode = "fixed"` (main) | OwnRetryJoins, WaitsOnADelete | holds (CI) — #8947 fixed |
| `delete-in-flight/N-prefix` | as N with `Mode = "failPrefix"` (main before #8947: the refused second delete failed) | OwnRetryJoins | **violated: #8947**, pre-fix witness |
| `delete-in-flight/F` | `Kind = "plain"`: FSx, and DocDB / Neptune instances, confirm a delete miss by id and join a deletion in progress | GoneOnlyOnAbsence, WaitsOnADelete, NoAdoptDuringDelete | holds (CI) — #9951 fixed |
| `delete-in-flight/D` | `Kind = "atomic"`: RDS instances and clusters, DocDB / Neptune clusters and ElastiCache confirm a delete miss by id, and join a deletion in progress only with cdkd's snapshot | GoneOnlyOnAbsence, WaitsOnADelete, SnapshotBehindOk | holds (CI) — #9955 |
| `delete-in-flight/D-prefix` | as D, treating a delete miss as proof of absence | GoneOnlyOnAbsence | **violated: #9955**, pre-fix witness |
| `delete-in-flight/F-read-prefix` | A denied FSx poll misclassified a deleting copy as kept | NoAdoptDuringDelete | **violated: #9951**, pre-fix witness |
| `delete-in-flight/F-prefix` | FSx treated a delete miss as proof of absence, even while creating | GoneOnlyOnAbsence | **violated: #9951**, pre-fix witness |
| `delete-in-flight/N-message` | as N with `Mode = "skipPrefix"`: joining on the refusal without reading the status | WaitsOnADelete | violated: why the status is read first |
| `dag/S5` | `PostFail = TRUE` (a node fails after `completedOperations.push` without setting `engine.interrupted`), `HaltOnFailure = TRUE` (main) | NoDispatchAfterFailure | holds (CI) — #7540 fixed: the executor stops dispatch at the first rejection it records |
| `dag/S5-prefix` | as S5 with `HaltOnFailure = FALSE` (main before #7540: dispatch gated only on `cancelled()`) | NoDispatchAfterFailure | **violated: #7540**, pre-fix witness |
| `rollback-order/O3`, `O3n`, `O4` | every op kind x edge kind (both templates, one only) x completed subset and order, 3 resources (`O3n`: deletes never refused in use; `O4`: 4 resources, edges in both templates); `Fix7556 = TRUE` (main: one replay order), nothing skipped | NoRefusal, Restored | holds (CI) — #6423, #7377, #7535, #7556 fixed |
| `rollback-order/O3-6423-prefix`, `O3-7377-prefix`, `O3-7537-prefix` | as O3 with that fix off and `Fix7556 = FALSE` (`Fix6423` / `Fix7377` / `Fix7537 = FALSE`, main before #6448 / #7387 / #7537) | NoRefusal | **violated: #6423, #7377, #7535**, pre-fix witnesses |
| `rollback-order/F1` .. `F5` | O3's space with one of the shapes #7556 found let in (model header, "FOUND"), `Fix7556 = TRUE` | NoRefusal, Restored | holds (CI) — #7556 fixed |
| `rollback-order/F1-prefix` .. `F5-prefix` | as F1 .. F5 with `Fix7556 = FALSE` (main before #7556) | NoRefusal | **violated: #7556**, pre-fix witnesses |
| `rollback-order/O3-8001` | O3 plus the `"pdf"` kind (a provider's delete-first replacement inside `update()`, new physical id, the two copies sharing a uniqueness key: a re-create of the old copy is refused while the new one is live); `Fix8001 = TRUE` (main: journaled `oldDeletedBeforeCreate`, reversed delete-new-first) | NoRefusal, Restored | holds (CI) — #8001 fixed |
| `rollback-order/O3-8001-prefix` | as O3-8001 with `Fix8001 = FALSE` (main before #8001: journaled as a create-first replacement, reversed re-create-first) | NoRefusal | **violated: #8001**, pre-fix witness |
| `rollback-order/O3-8632` | O3 plus the `"cfKeepGone"` kind (a create-first replacement whose deferred old copy is gone by the rollback, so the replay re-creates it); `Fix8632 = TRUE` (main: split into an early re-create of a gone copy and a late delete of the new one) | NoRefusal, Restored | holds (CI) — #8632 fixed |
| `rollback-order/O3-8632-prefix` | as O3-8632 with `Fix8632 = FALSE` (main before #8632: one re-adopt step with no write ordered after it) | NoRefusal | **violated: #8632**, pre-fix witness |
| `rollback-order/O3-8674` | O3's edges over the kinds `"tcGone"` and `"tcKeepGone"` (replacements that changed type and kept the physical id); `Fix8674 = TRUE` (main: ordered as their `"cf"` twins) | NoRefusal, Restored | holds (CI) — #8674 fixed |
| `rollback-order/O3-8674-prefix` | as O3-8674 with `Fix8674 = FALSE` (main before #8674: copies told apart by id alone) | NoRefusal | **violated: #8674**, pre-fix witness |
| `rollback-order/O3-9401` | O3 with `OutsideFail` (a revert or reversal may not run: refused for a reader whose step failed, or failing; the replay goes on, keeping a new copy a held copy reads); `Fix9401 = TRUE` (main: a write whose old record depends on a replacement not restored is held); `Fix9465`, `Fix9465Order` TRUE (main: a delete-first reversal runs after its dependents' steps unless one's write needs its re-create, and refuses over a reader left on its new copy) | NoRefusal, NoDanglingWrite, RestoredOutsideUnrun, NoStrandedReader | holds (CI) — #9401, #9465 fixed |
| `rollback-order/O3-9465-prefix` | as O3-9401 with `Fix9465` and `Fix9465Order` FALSE (main before #9465: a delete-first reversal counts only readers holding a copy of their own) | NoStrandedReader | **violated: #9465**, pre-fix witness |
| `rollback-order/O3-9465-order-prefix` | as O3-9401 with `Fix9465Order = FALSE`: the refusal alone, a reader the base order puts after the reversal | NoStrandedReader | **violated: #9465**, the order half's witness |
| `rollback-order/O3-9465-pdf` | O3-9401's `OutsideFail` over `"pdf"` (a delete-first replacement under a new physical id), `"inplace"`, `"cfGone"`, `"create"`; the #9465 fix on | NoDanglingWrite, RestoredOutsideUnrun, NoStrandedReader | holds (CI) — #9465 fixed |
| `rollback-order/O3-9531` | O3-9401's `OutsideFail` over `"cfGoneU"` (a create-first replacement whose new copy no `supersededResources` entry can list, split around a reader), `"inplace"`, `"create"`, `InUseRefusal = FALSE`; `Fix9531 = TRUE` (main: the split re-create runs after each dependent's step moving off the new copy, so a failed one holds it) | NoDanglingWrite, RestoredOutsideUnrun, NoStrandedReader | holds (CI) — #9531 fixed |
| `rollback-order/O3-9531-prefix` | as O3-9531 with `Fix9531 = FALSE` (main before #9531: the re-create keeps its base place ahead of a reader's revert that does not need it) | NoStrandedReader | **violated: #9531**, pre-fix witness |
| `rollback-order/O3-9641` | O3 plus the `"moved"` kind (a custom resource whose rollback Update answers a new id, its moved-off copy queued for the cleanup); `Fix9641`, `Fix9641Order` TRUE (main: the moved-off copy is deleted before the next step once nothing live or still to replay names it, and a copy's delete waits for the readers of a reader that may move off its id) | CopyRefusalJustified, NoDeleteUnderReader, Restored | holds (CI) — #9641 fixed |
| `rollback-order/O3-9641-prefix` | as O3-9641 with `Fix9641 = FALSE` (main before #9641: the cleanup runs after every step) | CopyRefusalJustified | **violated: #9641**, pre-fix witness |
| `rollback-order/O3-9641-order-prefix` | as O3-9641 with `Fix9641Order = FALSE`: the early cleanup alone, a created resource reading the moved-off copy deleted after the copy it reads | CopyRefusalJustified | **violated: #9641**, the order half's witness |
| `rollback-order/O3-9886` | O3-9641 without created resources, with `SharedIds`: a moved copy has the id of each new copy it reads (`autoDeleteObjects` answers the bucket's name), so a record of that id holds it until that record's own step, which keeps the new copy; `Fix9886` TRUE (main: a copy kept only for the cleanup goes after it) | as O3-9641, and KeptOnlyForReaders | holds (CI) — #9886 fixed |
| `rollback-order/O3-9886-prefix` | as O3-9886 with `Fix9886 = FALSE` (main before #9886: the kept copy stays for the next deploy) | KeptOnlyForReaders | **violated: #9886**, pre-fix witness |
| `rollback-order/O3-9401-prefix` | as O3-9401 with `Fix9401 = FALSE` (main before #9401: that write is sent, naming an old copy that is gone) | NoDanglingWrite | **violated: #9401**, pre-fix witness |
| `rollback-order/O3-9947` | O3 with `Implicit = TRUE`: a policy of a role the reader only reaches, in no record; `Fix9947` TRUE (main: a write runs after the restore of its role's policies, as the last edge class) without `G9947`, the shape where that edge conflicts with keeping a delete-first copy for its reader (an inline policy's own replacement conflicts the same way; no kind here) | NoRefusal, Restored | holds (CI) — #9947 fixed |
| `rollback-order/O3-9947-prefix` | as O3-9947 with `Fix9947 = FALSE` (main before #9947: only recorded dependencies order the replay) | NoRefusal | **violated: #9947**, pre-fix witness |
| `rollback-order/O3-9995` | O3 with neighbouring in-place reverts and neighbouring CREATE deletes running together, each waiting for the earlier ones it is related to | NoRefusal, Restored | holds (CI) |
| `rollback-order/O3-9995-fails` | O3-9995 with the failing steps of O3-9401 | as O3-9401 | holds (CI) |
| `rollback-order/O3-9995-nowait-prefix` | as O3-9995, waiting for nothing | NoRefusal | **violated**, the witness that the waits are needed |
| `observed-restore/R` | 3 values, 5 deploys (template set v / set w / remove; success, failure + automatic rollback, `--no-rollback` + `cdkd rollback` or redeploy, deadline-unsettled with either), 2 out-of-band changes | RemovalKeepsLive, DeclaredIsApplied, RollbackRestoresPreDeploy, UnsettledRetryNeverInvents | holds (CI) |
| `observed-restore/BlindRollbackReset`, `BlindUnsettledReset` | as R with the revert of a kept removal resetting to the default (main before #7513) / the unsettled retry sending the default (#7545's first design) | RollbackRestoresPreDeploy / UnsettledRetryNeverInvents | **violated: #7507, #7545's first design**, pre-fix witnesses |
| `observed-restore/K1` | as R with `DeclareDefault = TRUE`: a template may declare AWS's default | DeclaredIsApplied | holds (CI) |
| `observed-restore/K1-prefix` | as K1 with `LiveReadOnAbsent = FALSE` (main before #7568: an absent recorded retention read as 24 after a kept removal) | DeclaredIsApplied | **violated: #7563**, pre-fix witness |
| `observed-restore/K2` | as R checking RollbackRestoresPreDeployStrict (no warned exemption) | RollbackRestoresPreDeployStrict | violated: parity config — a `--no-rollback` failure leaves a rebuilt record with no snapshot, so a later rollback warns and keeps the live value, as CloudFormation keeps it (model header, "PARITY CONFIG") |
| `observed-restore/LL` | as R with `DeclareDefault` and `LegacyLevelLess = TRUE`: the initial record may be one a binary before #7712 left for a Step Functions logging block without `Level` (declares OFF, AWS kept the old level); every update sends the declared config | RemovalKeepsLive, DeclaredIsApplied, RollbackRestoresPreDeploy, UnsettledRetryNeverInvents | holds (CI) |
| `observed-restore/LL-prefix` | as LL with `LevelLessPrefersSnapshot = FALSE` (#7712's first shape: the revert sends the declared OFF) | RollbackRestoresPreDeploy | **violated: #7712's rollback arm**, pre-fix witness |
| `observed-restore/RX` | as R with `LiveReadOnAbsent = FALSE`, `ImmutableReadd = TRUE` (a Cloud Control `omitRemoval` key whose handler refuses any re-send; a template only keeps or removes it) and `SkipUnsentReadd = TRUE` | RemovalKeepsLive, RollbackRestoresPreDeploy, RevertCompletes | holds (CI) |
| `observed-restore/RX-prefix` | as RX with `SkipUnsentReadd = FALSE` (main before #8765: the revert re-adds the key the forward update never removed) | RevertCompletes | **violated: #8765**, pre-fix witness |
| `observed-restore/Audit` | Retry an omitted FSx Windows audit setting after an interrupted update | RemovalKeepsLive, DeclaredIsApplied | holds (CI) |
| `observed-restore/Audit-prefix` | treat a failed audit update as a declaration | RemovalKeepsLive | **violated: #9934**, pre-fix witness |
| `observed-restore/AuditRetry-prefix` | treat a failed audit disable attempt as applied | DeclaredIsApplied | **violated: #9934**, pre-fix witness |
| `observed-restore/L` | `Lag = TRUE`: a readback right after a write may show the old value | UnsettledRetryNeverInvents | violated: assumption config — the snapshot is trusted as read-after-write |
| `create-settle/S` | `Bound = 2` ticks of propagation, `RecreateBudget = 2` (main: `PIPE_ROLE_PROPAGATION_RECREATES`), up to `ReadLimit = 3` unanswered status reads, `RereadsThrottled = TRUE` | NoPropagationFailureSurfaced, NoThrottleFailsCreate, NoCreateOverHeldName, NoUnrecordedPipe, FailLeavesNothing | holds (CI) — #7652 and #9884 fixed |
| `create-settle/S-prefix` | as S with `RecreateBudget = 0` (main before #7652: a CREATE_FAILED settle was final) | NoPropagationFailureSurfaced | **violated: #7652**, pre-fix witness |
| `create-settle/S-9884-prefix` | as S with `RereadsThrottled = FALSE` (main before #9884: the first throttled status read ended the create) | NoThrottleFailsCreate | **violated: #9884**, pre-fix witness |
| `capture-baseline/B` | `Attempts = 3`, the GET confirm, the missed-read marker, the pending marker, the later writers, their seeding and the values a deploy or a rollback keeps on (main since #8569, #8575, #8661, #8963, #8969, #8986, #9001, #9060, #9067, #9141, #9789) | NoSilentClean, StaleHeadBaselined, NoLaunderedDeclared, NoOwnMoveReported | holds (CI) — #8569, #8661, #8963, #8969, #8986, #9001, #9060, #9067, #9141, #9789 fixed |
| `capture-baseline/B-prefix` | as B with both off and `CanFail = FALSE` (main before #8569: a missed read left no trace, drift reported clean) | NoSilentClean | **violated: #8569**, pre-fix witness |
| `capture-baseline/B-confirm-only-prefix` | as B with the marker off and `CanFail = FALSE`: the S3 confirm alone leaves the class open (a read that misses, not a failed deploy) | NoSilentClean | **violated: #8569**, half-fix witness |
| `capture-baseline/B-mark-only-prefix` | as B with the GET confirm off: the marker alone leaves a stale-HEAD bucket with no baseline | StaleHeadBaselined | **violated: #8569**, half-fix witness |
| `capture-baseline/B-8575-prefix` | as B with `PendingMark = FALSE` (main before #8575: the record was built with no marker, so a deploy failing before its drain saved it with neither) | NoSilentClean | **violated: #8575**, pre-fix witness |
| `capture-baseline/B-8661-prefix` | as B with `SeedExpected = FALSE` (main before #8661: a writer installed its fresh read as the baseline while AWS already differed from the record, so drift compared AWS with itself) | NoLaunderedDeclared | **violated: #8654, #8661**, pre-fix witness |
| `capture-baseline/B-8963-prefix` | as B with `RevertKeepsUntouched = FALSE` (main before #8963: a rollback installed its fresh read at the keys the revert did not send, so a change made outside cdkd became the baseline) | NoLaunderedDeclared | **violated: #8963**, pre-fix witness |
| `capture-baseline/B-8969-prefix` | as B with `UndeclaredKept = FALSE` (main before #8969: the read after an update or a rollback of another key became the baseline at an undeclared key too, so a grant attached outside cdkd was in it) | NoSilentClean | **violated: #8969**, pre-fix witness |
| `capture-baseline/B-8986-prefix` | as B with `JournaledKept = FALSE` (main before #8986: a deploy that failed after updating another key left the earlier baseline in its journal only, and the next deploy's refresh took what AWS held) | NoSilentClean | **violated: #8986**, pre-fix witness |
| `capture-baseline/B-9001-prefix` | as B with `VersionsKept = FALSE` (main before #9001: a killed deploy writes no journal and a successful one whose read missed deletes it, so the next deploy's refresh took what AWS held) | NoSilentClean | **violated: #9001**, pre-fix witness |
| `capture-baseline/B-9060-prefix` | as B with `MovesFollowed = FALSE` (main before #9060: a value the write moved under a property it did not send kept its earlier baseline, so drift reported cdkd's own write) | NoOwnMoveReported | **violated: #9060**, pre-fix witness |
| `capture-baseline/B-9067-prefix` | as B with `LeftoversKept = "none"` (main before #9067: a rollback recorded a setting the undone deploy added, which AWS keeps, as the baseline) | NoSilentClean | **violated: #9067**, pre-fix witness |
| `capture-baseline/B-9067-newest-prefix` | as B with `LeftoversKept = "newest"` (#9067's first fix: the revert of an older segment took the newer one's leftover as the baseline) | NoSilentClean | **violated: #9067**, pre-fix witness |
| `capture-baseline/B-9094-prefix` | as B with `InFlightSeeded = FALSE` (main before #9094: AWS applied an accepted update after the read, whose old value became the baseline, so drift reported the deploy itself and `--revert` undid it) | NoOwnMoveReported | **violated: #9094**, pre-fix witness |
| `capture-baseline/B-9141-prefix` | as B with `LeftoversKept = "moved"` (main before #9141: a rollback kept the earlier baseline only for a setting a completed update had moved on one route, not where the resource's own update failed or changed route, nor where the revert itself reset it) | NoSilentClean | **violated: #9141**, pre-fix witness |
| `capture-baseline/B-9184-prefix` | as B with `MaskedSettled = FALSE` (main before #9184: a rollback stored nothing of its read for a record with a NoEcho value, so the baseline kept an accepted outside value the revert had reset) | NoOwnMoveReported | **violated: #9184**, pre-fix witness |
| `capture-baseline/B-9606-prefix` | as B with `PartialRefused = FALSE` (main before #9606: Cloud Control answered the identifier alone while AWS modified the resource, and drift reported every other property as removed) | NoOwnMoveReported | **violated: #9606**, pre-fix witness |
| `capture-baseline/B-9673-prefix` | as B with `DroppedSettled = FALSE` (main before #9673: the revert of a failed deploy expected a setting that an unfinished deploy had dropped, taken from the baseline journaled before it) | NoOwnMoveReported | **violated: #9673**, pre-fix witness |
| `capture-baseline/B-9789-prefix` | as B with `PicksFollowed = FALSE` (main before #9789: DLM chose a schedule's start time again on every update that left it out, and the baseline kept the first one, so drift reported cdkd's own write) | NoOwnMoveReported | **violated: #9789**, pre-fix witness |
| `global-table-capacity/R` | Wait for each regional read override before capture | ReplicaBaseline | holds |
| `global-table-capacity/R-prefix` | Capture when ACTIVE while reads still show the source | ReplicaBaseline | **violated** ([#8348](https://github.com/go-to-k/cdkd/issues/8348)) |
| `global-table-capacity/C` | Wait for active, in-range capacity and use the observed write | CapacityOrder | holds |
| `global-table-capacity/C-prefix` | Proceed immediately after registering the target | CapacityOrder | **violated** ([#8340](https://github.com/go-to-k/cdkd/issues/8340)) |
| `global-table-capacity/I` | Wait for the indexes as well as the table before the next UpdateTable | NextSendAccepted | holds |
| `global-table-capacity/I-prefix` | Send as soon as the table is ACTIVE | NextSendAccepted | **violated** ([#9051](https://github.com/go-to-k/cdkd/issues/9051)) |
| `replica-scaling/I` | Hold back a replica's read of an index until the index exists | ReadAfterIndex | holds |
| `replica-scaling/I-prefix` | Send it with the other replica settings | ReadAfterIndex | **violated** ([#8889](https://github.com/go-to-k/cdkd/issues/8889)) |
| `replica-scaling/L` | Name a target AWS would not remove in the record | NoForgottenTarget | holds |
| `replica-scaling/L-prefix` | Only warn about it | NoForgottenTarget | **violated** ([#8894](https://github.com/go-to-k/cdkd/issues/8894)) |
| `remnant-settle/R` | `Bound = 3` ticks in its own create, `Budget = 4`, `Guard = TRUE`, `StopUnconfirmed = TRUE`, `UseProof = TRUE`, `Reread = TRUE` | SafeCleanup, NoSettlingRemnantLeft, CleanMeansGone, NoBlindRetry, ProvenIsRemoved, NoForeignDelete | holds (CI) — only admitted deletes use the schedule, which assumes settlement within 60 s (model header) |
| `remnant-settle/R-8375-prefix` | as R with `StopUnconfirmed = FALSE` (deleting by a reusable canary name or retrying after unconfirmed cleanup) | NoBlindRetry | **violated: #8375**, pre-fix witness |
| `remnant-settle/R-9837-prefix` | as R with `UseProof = FALSE` (main before #9837: a multi-location canary was always kept) | ProvenIsRemoved | **violated: #9837**, pre-fix witness |
| `remnant-settle/R-9837-noreread` | as R with `Reread = FALSE` (a delete by name sent again without reading the canary's Id) | NoForeignDelete | **violated**, why the Id is read again |
| `remnant-settle/R-9837-noregions` | as R with `CheckRegions = FALSE` (a delete sent without reading the name in the replica Regions) | NoForeignDelete | **violated**, why every Region is read first |
| `remnant-settle/R-8310-prefix` | as R with `Guard = FALSE` (before #8310, a held or protected remnant could be deleted) | SafeCleanup | **violated: #8310**, pre-fix witness |
| `remnant-settle/R-prefix` | as R with `Budget = 0` (main before #8063: the remnant delete was sent once) | NoSettlingRemnantLeft | **violated: #8063**, pre-fix witness |
| `cc-create-budget/E` | Up to 960 s to observe success after up to 20 s of setup, or a stalled poll with a 30-minute cap and a 45-minute outer deadline | ObserveBoundedCreate, KeepRequest | hold (CI) |
| `cc-create-budget/T-prefix` | Matching 30-minute limits let the caller time out before the poll can return its token | KeepRequest | **violated: #8385** |
| `cc-create-budget/R-prefix` | A replacement polls CREATE for 30 minutes inside an UPDATE with a 15-minute global deadline | ObserveBoundedCreate | **violated: #8385** |
| `cc-create-budget/E-prefix` | Same timing with the default outer deadline and no floor on the 15-minute poll cap, which every type outside the table had | ObserveBoundedCreate | **violated: #8385, #8869**, pre-fix |
| `cc-create-budget/X` | An explicit per-type value of 10 or 60 minutes, or none, with the fixed poll cap, the 30 s CREATE guard and the rollback re-poll, for a plain CREATE or a replacement's (#8770); with no value, a create of up to 47.5 minutes under the 2-hour default (#8869) | KeepRequest, ObserveBoundedCreate, ObserveWithinExplicit, RollbackFollowsCreate | hold (CI) |
| `cc-create-budget/RJ-prefix` | A replacement's new copy is a Cloud Control CREATE whose wait is abandoned, and only a plain CREATE's token is journaled | KeepRequest | **violated: #8770**, pre-fix |
| `cc-create-budget/X-prefix` | A 60-minute per-type value stops at the 15-minute poll cap | ObserveWithinExplicit | **violated: #8728**, pre-fix |
| `cc-create-budget/G-prefix` | A 10-minute per-type value fires the caller's deadline before the poll returns its token | KeepRequest | **violated: #8728**, pre-fix |
| `cc-create-budget/B-prefix` | The rollback deletes what an abandoned, still-running CREATE depends on | RollbackFollowsCreate | **violated: #8728**, pre-fix |
| `table-tags/T` | up to three consecutive tag conflicts per request with three retries | FinishTagChanges | holds (CI) |
| `table-tags/T-prefix` | same conflicts without retries | FinishTagChanges | **violated: #8354**, pre-fix |
| `reboot-busy/B` | an update and its revert, up to three refused reboots each with three retries | RebootLands | holds (CI) |
| `reboot-busy/B-prefix` | same without retries | RebootLands | **violated: #9866**, pre-fix |
| `late-default/LD` | the create reads the interim value; AWS then applies its default, and a user may write any value at any time (main) | NoPhantomDrift, RevertKeepsAwsDefault | holds (CI) |
| `late-default/LD-prefix` | as LD without the late-default heal (main before #9273) | NoPhantomDrift | **violated: #9273**, pre-fix |
| `late-supplier/LS` | two readers, the implicit edge from the supplier (main) | NoReadBeforeSupply, AllCreated | holds (CI) |
| `late-supplier/LS-prefix` | as LS without the edge (main before #9507) | NoReadBeforeSupply | **violated: #9507**, pre-fix |
| `pool-default/PD` | two clients, the `ALL` create waits for both (main) | NoRefusedClient, AllCreated | holds (CI) |
| `pool-default/PD-prefix` | as PD without the edge (main before #9979) | NoRefusedClient | **violated: #9979**, pre-fix |
| `sibling-derived/SD` | siblings are created at any time after the capture, and a user may move the checkpoint (main) | NoPhantomDrift, MovedCheckpointIsDrift | holds (CI) |
| `sibling-derived/SD-prefix` | as SD without the heal (main before #9426) | NoPhantomDrift | **violated: #9426**, pre-fix |
| `late-fill/LF` | the capture may read before AWS fills the key; another key may be set out of band later; the record may come from an older binary (main) | NoPhantomDrift, OutOfBandSetReported | holds (CI) |
| `late-fill/LF-prefix` | as LF with the provider not narrowing the late key, the read asking with the captured bag (main before #9351's provider change) | NoPhantomDrift | **violated: #9351**, pre-fix |
| `late-fill/LF-legacy-prefix` | as LF with the read asking without the captured bag: an older record's stamp is read as written | NoPhantomDrift | **violated: #9351**, pre-fix |
| `late-role-refusal/L` | `Bound = 2` ticks of propagation, `Budget = 3` (main: `LATE_ROLE_REFUSAL_MAX_RETRIES`), `Force = TRUE` | NoPropagationFailureSurfaced, OldRoleOnce, NoAdoptedLeftover, UpdateKeepsService, FailedCreateLeavesNothing | holds (CI) — #9346 fixed |
| `late-role-refusal/L-prefix` | as L with `Budget = 0` (main before #9346: the failed deployment was final) | NoPropagationFailureSurfaced | **violated: #9346**, pre-fix witness |
| `late-role-refusal/L-unforced` | as L with `Force = FALSE`: ECS starts no deployment for an update equal to what the failed one left on the service | NoPropagationFailureSurfaced | violated: why the repeated update is forced then |
| `late-approval/A` | the deploy knows which replacements its first question listed (main), three clears | ReplacedOnlyAfterYes, AskedOnce | holds (CI) |
| `late-approval/A-prefix` | an unlisted replacement passes as a listed one | ReplacedOnlyAfterYes | **violated: #9171**, pre-fix |
| `nat-clear/N` | Three rereads after SUCCESS, with clear visibility from tick 0 through 4 and a possible interruption, unanswered or refused reread | ConfirmVisible, ConfirmedRead | holds (CI) |
| `nat-clear/N-prefix` | Zero rereads, so a stale SUCCESS model ends the check | ConfirmVisible | **violated: #8336**, pre-fix witness |
| `nat-clear/N-9884-prefix` | as N with `RereadsUnknown = FALSE` (main before #9884: one unanswered reread ended the check) | ConfirmVisible | **violated: #9884**, pre-fix witness |
| `datasync-secret-move/M` | `Bound = 4` re-send waits of a held name, `Budget = 4` (main: `SECRET_RESEND_DELAYS_MS`), `Readd = TRUE`, `DropDeadKey = TRUE` | RevertCompletes, KeyRestored | holds (CI) — #8907; holds BY `Bound <= Budget` (model header) |
| `datasync-secret-move/M-hold-prefix` | as M with `Budget = 0`: the first refusal is final, as in CloudFormation's rollback | RevertCompletes | **violated: #8907**, pre-fix witness |
| `datasync-secret-move/M-key-prefix` | as M with `Readd = FALSE`: the revert follows the template alone | KeyRestored | **violated: #8907**, pre-fix witness |
| `datasync-secret-move/M-deadkey-prefix` | as M with `DropDeadKey = FALSE`: a key pending deletion fails the revert | RevertCompletes | **violated: #8907**, pre-fix witness |
| `cc-delete-settle/D` | `Bound = 3` ticks of deleting after the accept, `Budget = 3` (main: `UNSETTLED_DELETE_RESENDS`); a holder for up to `HoldBound = 2` re-send waits, `NfBudget = 2`, `ConfirmNotFound = TRUE` (main: a NotFound is confirmed by a read), `AcceptBuiltIn = TRUE` (main: the refusal of a resource the service owns is final), `AcceptParentGone = TRUE` (main: so is the refusal of a child whose parent is gone) | NoFailedAcceptedDelete, OkMeansGone | holds (CI) — #8063, #8713, #8953, #9694 fixed; holds BY `Bound <= Budget` and `HoldBound <= NfBudget`, unmeasured assumptions (model header) |
| `cc-delete-settle/D-prefix` | as D with `Budget = 0` (main before #8063: the first `NotStabilized` was final) | NoFailedAcceptedDelete | **violated: #8063**, pre-fix witness |
| `cc-delete-settle/D-notfound-prefix` | as D with `ConfirmNotFound = FALSE` (main before #8713: a handler's NotFound for a resource a holder kept was taken as gone) | OkMeansGone | **violated: #8713**, pre-fix witness |
| `cc-delete-settle/D-builtin-prefix` | as D with `AcceptBuiltIn = FALSE` (main before #8953: the NotFound for an object type Customer Profiles owns was re-sent, then refused) | NoFailedAcceptedDelete | **violated: #8953**, pre-fix witness |
| `cc-delete-settle/D-parent-gone-prefix` | as D with `AcceptParentGone = FALSE` (main before #9694: the NotFound for a maintenance window task whose window was gone was re-sent, then refused) | NoFailedAcceptedDelete | **violated: #9694**, pre-fix witness |
| `topic-recreate/T` | `Sweep = TRUE` (main: the topic's delete unsubscribes first), `Recreates = 2` then a destroy | NoUntrackedSubscription | holds (CI) — #8229 fixed |
| `topic-recreate/T-prefix` | as T with `Sweep = FALSE` (main before #8229: `DeleteTopic` alone) | NoUntrackedSubscription | **violated: #8229**, pre-fix witness |
| `in-update-replace/R` | `Repoint = TRUE` (main: the hook's save names the copy and lists the old resource) | NoUntrackedCopy, RollbackReverts, FailedRollbackRestores | holds (CI) — #9386 fixed |
| `in-update-replace/R-prefix` | as R with `Repoint = FALSE` (main before #9386: the hook saves only the marker) | NoUntrackedCopy | **violated: #9386**, pre-fix witness |
| `in-update-replace/R-retain` | as R with `Retain = TRUE` (main: the provider returns once the copy exists, keeping the old resource) | NoUntrackedCopy, RetainKeepsOld, FailedRollbackRestores | holds (CI) — #9397 fixed |
| `in-update-replace/R-retain-prefix` | as R-retain with `KeepOnRetain = FALSE` (main before #9397: the provider deletes the old resource) | RetainKeepsOld | **violated: #9397**, pre-fix witness |
| `in-update-replace/R-delete-first` | as R with `DeleteFirst = TRUE` (a delete-first provider, no Retain) | NoUntrackedCopy, RetainKeepsOld, FailedRollbackRestores, RollbackReverts | holds (CI) — #9437 fixed |
| `in-update-replace/R-delete-first-create-fail-prefix` | as R-delete-first with `JournalsOldGone = FALSE` (main before #9437: the failed create's op reads as an SDK update, and the rollback re-creates nothing) | FailedRollbackRestores | **violated: #9437**, pre-fix witness |
| `in-update-replace/R-retain-delete-first` | as R-delete-first with `Retain = TRUE` (main: the provider creates first and keeps the old resource, or nothing is sent) | NoUntrackedCopy, RetainKeepsOld, FailedRollbackRestores | holds (CI) — #9407 fixed |
| `in-update-replace/R-retain-delete-first-prefix` | as R-retain-delete-first with `CreateFirstOnRetain = FALSE` (main before #9407: the provider deletes the old resource first) | RetainKeepsOld | **violated: #9407**, pre-fix witness |
| `in-update-replace/R-in-place-rollback` | as R-delete-first with `RecordRetain = TRUE` (main: the journal names the in-place re-create, and the rollback deletes the copy first) | NoUntrackedCopy, RetainKeepsOld, RollbackReverts, FailedRollbackRestores | holds (CI) — #9425 fixed |
| `in-update-replace/R-in-place-rollback-prefix` | as R-in-place-rollback with `JournalsInPlace = FALSE` (main before #9425: the rollback re-creates beside the copy the record's Retain pins) | RollbackReverts | **violated: #9425**, pre-fix witness |
| `lost-child-readers/L` | `Mark = TRUE` (main) | ReaderOnLiveChild | holds (CI) — #8866 fixed |
| `lost-child-readers/L-prefix` | as L with `Mark = FALSE` (main before #8866: only the planned route promoted the child's readers) | ReaderOnLiveChild | **violated: #8866**, pre-fix witness |
| `lost-resolvers/LR` | `Restore = TRUE` (main) | ResolverBackOrNamed | holds (CI) — #9068 fixed |
| `lost-resolvers/LR-prefix` | as LR with `Restore = FALSE` (main before #9068: the rollback reverted the schema only) | ResolverBackOrNamed | **violated: #9068**, pre-fix witness |
| `migrate-nested-outputs/M` | `ChildPass = TRUE`, `RootAfterChildren = TRUE` (main) | ExportsServed | holds (CI) — #9198 fixed |
| `migrate-nested-outputs/M-prefix` | as M with both FALSE (main before #9198: no child record ran the outputs pass) | ExportsServed | **violated: #9198**, pre-fix witness |
| `migrate-nested-outputs/M-root-prefix` | as M with `RootAfterChildren = FALSE`: the parent's pass ran before the child's record was written | ExportsServed | **violated: #9198**, pre-fix witness |
| `output-preview/P` | `Witness = "fixed"`: a resolved output, a pending producer (of the value, or of the export name too) or an unchecked export name, each with a sibling | NoFalseClean, NoSpeculation, ConfirmedShown, KnownChanges | holds (CI) — #9926, #9939 fixed |
| `output-preview/P-alias-prefix` | A renamed output reads an in-run producer and may keep its old export | NoSpeculation | **violated**, the preview removes the alias and export |
| `output-preview/P-name-prefix` | Only the export name needs a lookup that failed before | NoSpeculation | **violated**, the preview adds the output key |
| `output-preview/P-sibling-prefix` | One output reads an in-run producer and a second changes independently | ConfirmedShown | **violated**, the preview withholds the second's change |
| `regenerated-secret/RS` | all TRUE (main) | NoOldPassword | holds (CI) — #9096, #9124 and #9805 fixed |
| `regenerated-secret/RS-prefix` | `Shared = Carry = FALSE` (main before #9096: the pin was skipped inside one step only) | NoOldPassword | **violated: #9096**, pre-fix witness |
| `regenerated-secret/RS-nocarry` | the set is shared but not journaled | NoOldPassword | **violated**: a re-run after an interrupt forgets it |
| `regenerated-secret/RS-nested` | `Tell = FALSE` (main before #9124: a failed reader reverted before its nested secret was not named) | NoOldPassword | **violated: #9124**, pre-fix witness |
| `regenerated-secret/RS-lag-prefix` | `ById = FALSE` (main before #9805: a reader read AWSCURRENT right after the write) | NoOldPassword | **violated: #9805**, pre-fix witness |
| `regenerated-secret/RS-lag-rollback-prefix` | `ById = LagForward = FALSE`: the forward deploy reads current, so the witness is the rollback's reader | NoOldPassword | **violated: #9805**, the rollback's own witness |
| `band-recreate/B` | `Order = TRUE` (main: a band alarm is deleted before each detector deleted with it) | NoRegrownDetector | holds (CI) — #8608 fixed |
| `band-recreate/B-prefix` | as B with `Order = FALSE` (main before #8608: the two deletes ran in parallel) | NoRegrownDetector | **violated: #8608**, pre-fix witness |
| `gc-scan/S` | `ReadJournals = TRUE`, `Settle = TRUE` (main) | NoLiveAssetDeleted | holds (CI) — #8864 fixed |
| `gc-scan/S-prefix` | as S with `Settle = FALSE` (the journal read alone: a deploy's partial save between the reads hides the asset) | NoLiveAssetDeleted | **violated: #8864**, pre-fix witness |
| `gc-scan/J-prefix` | as S with `ReadJournals = FALSE` (main before #8864: gc read `state.json` only) | NoLiveAssetDeleted | **violated: #8864**, pre-fix witness |
| `gc-scan/R` | `ReuseSpec`: two gc runs and a deploy that finds or uploads an unreferenced asset, no age guard, `Relist`, `DeployCheck`, `CondWrite`, `LedgerFirst` all TRUE (main) | ReusedAssetKept | holds (CI) — #8870 fixed |
| `gc-scan/R-relist-prefix` | as R with one gc and `Relist = FALSE` (a deploy that ran during gc's prompt) | ReusedAssetKept | **violated: #8870**, pre-fix witness |
| `gc-scan/R-check-prefix` | as R with one gc and `DeployCheck = FALSE` (main before #8870: the deploy read the asset without asking) | ReusedAssetKept | **violated: #8870**, pre-fix witness |
| `gc-scan/R-cond-prefix` | as R with `CondWrite = FALSE` (two gc runs overwrite each other's marker) | ReusedAssetKept | **violated**, design witness |
| `gc-scan/R-ledger-prefix` | as R with one gc and `LedgerFirst = FALSE` (files looked up beside the storage check, before the ledger's clock starts) | ReusedAssetKept | **violated**, design witness for #9072 |
| `failed-update-revert/FR` | `MarkSent`, `RecreateOwn`, `TruthfulClaim`, `OwnMarksOnly`, `JournalOwnMarks`, `RestartFailedStop`, `SettleSecondCall`, `WholeOnRefusal`, `MissingMarksNothing`, `DropMootRemovals`, `SendApart` all TRUE (main) | RollbackTruthful, RevertsOwnFailure, KeepsOutsideDeletion, RunsAfterFailedUpdate, NextDeployConverges, AppliedIsNotFailed | holds (CI) — #8642, #8707, #8945, #9131 fixed |
| `failed-update-revert/FR-sdk` | as FR with `SdkRoute = TRUE` (an SDK provider's update; `MarkAccepted`: noted once AWS accepts a write) | as FR | holds (CI) — #9326 fixed |
| `failed-update-revert/FR-sdk-prefix` | as FR-sdk with `MarkAccepted = FALSE` (main before #9326: a provider that marked nothing was never reverted) | RevertsOwnFailure | **violated: #9326**, pre-fix witness |
| `failed-update-revert/FR-custom` | as FR-sdk with `CustomRoute = TRUE` (a custom resource, whose handler the same deploy may have changed) | as FR | holds (CI) — #9329 fixed |
| `failed-update-revert/FR-custom-prefix` | as FR-custom with `MarkAccepted = FALSE` (main before #9329: the handler was never called again) | RevertsOwnFailure | **violated: #9329**, pre-fix witness |
| `failed-update-revert/FR-custom-order-prefix` | as FR-custom with `RestoreHandlerFirst = FALSE` (the revert calls the handler the failed deploy changed) | RevertsOwnFailure | **violated**, design witness |
| `failed-update-revert/FR-missing-prefix` | as FR with `MissingMarksNothing = FALSE` (main before #9318: an SDK-route update of a deleted resource kept its marks, so the rollback re-created it) | KeepsOutsideDeletion | **violated: #9318**, pre-fix witness |
| `failed-update-revert/FR-respelled-prefix` | as FR with `WholeOnRefusal = FALSE` (main before #9131: the member-by-member re-send AWS refuses failed every later deploy) | NextDeployConverges | **violated: #9131**, pre-fix witness |
| `failed-update-revert/FR-moot-prefix` | as FR with `DropMootRemovals = FALSE` (main before #9591: a re-sent removal of node group taints AWS never held was refused on every later deploy) | NextDeployConverges | **violated: #9591**, pre-fix witness |
| `failed-update-revert/FR-paired-prefix` | as FR with `SendApart = FALSE` (main before #9590: a re-sent admin password beside a change was refused on every later deploy) | NextDeployConverges | **violated: #9590**, pre-fix witness |
| `failed-update-revert/FR-second-call-prefix` | as FR with `SettleSecondCall = FALSE` (main before #8945: a feature group update SageMaker made was a failed one) | AppliedIsNotFailed | **violated: #8945**, pre-fix witness |
| `failed-update-revert/FR-stop-prefix` | as FR with `RestartFailedStop = FALSE` (main before #8707: an instance the failed update stopped stayed stopped) | RunsAfterFailedUpdate | **violated: #8707**, pre-fix witness |
| `failed-update-revert/FR-prefix` | all FALSE (main before #8642) | RollbackTruthful | **violated: #8642**, pre-fix witness |
| `failed-update-revert/FR-recreate-prefix` | as FR with `RecreateOwn = FALSE` (marks alone: the method its own update deleted is named deleted outside cdkd) | RollbackTruthful | **violated**, design witness |
| `failed-update-revert/FR-claim-prefix` | as FR with `TruthfulClaim = FALSE` (a revert that fails, under the old settle line) | RollbackTruthful | **violated**, design witness |
| `failed-update-revert/FR-stale-prefix` | as FR with `OwnMarksOnly = FALSE`, `JournalOwnMarks = FALSE` (#8642's first design: any unsettled name on the record, an earlier deploy's included, was provenance) | KeepsOutsideDeletion | **violated**, design witness |
| `failed-update-revert/FR-revert-failed` | as FR, checking a later `--revert-failed` | RevertFailedTruthful, KeepsOutsideDeletion | holds (CI) — #8662 fixed |
| `failed-update-revert/FR-revert-failed-prefix` | as FR-revert-failed with `JournalOwnMarks = FALSE` (record provenance only, main before #8662) | RevertFailedTruthful | **violated: #8662**, pre-fix witness (a re-marked earlier name, then a failed automatic re-create) |
| `unfinished-child/UC` | `Check`, `RevertLeft`, `RefuseLeft`, `IgnoreClean`, `Strip`, `Mark` TRUE (main) | SuccessIsDeployed, RevertedIsFinished, KeepsLaterChange | holds (CI) — #9311 fixed |
| `unfinished-child/UC-prefix` | `Check = FALSE` (main before #9311: only the parent's own diff runs a child) | SuccessIsDeployed | **violated: #9311**, pre-fix witness |
| `unfinished-child/UC-left-prefix` | `RevertLeft = FALSE` (main before #9311: the revert ignored the child's failed operations) | SuccessIsDeployed | **violated: #9311**, pre-fix witness |
| `unfinished-child/UC-plain-prefix` | `RefuseLeft = FALSE` (main before #9311: a plain `cdkd rollback` was refused only over completed operations of the child) | SuccessIsDeployed | **violated: #9311**, pre-fix witness |
| `unfinished-child/UC-clean-prefix` | `IgnoreClean = FALSE` (#9311's first rule: any failed update in the child's journal made it unfinished) | RevertedIsFinished | **violated**, design witness |
| `unfinished-child/UC-strip-prefix` | `Strip = FALSE` (#9311's first revert: the reverted operation stayed in the child's journal) | KeepsLaterChange | **violated**, design witness |
| `unfinished-child/UC-mark-prefix` | `Mark = FALSE` (main before #9501: a `cdkd drift --revert`, or the nested stack's own rollback, that left a value AWS did not take showed nothing in the parent's row) | SuccessIsDeployed | **violated: #9501**, pre-fix witness |
| `unfinished-nested-create/NC` | `Row = "first"`, `NamedOwns = FALSE`, every other constant TRUE (main) | NothingForgotten, KeptSurvives, PolicyKept, RollbackOwn | holds (CI) — #9540 fixed |
| `unfinished-nested-create/NC-prefix` | `Row = "none"` (main before #9540: no row until the create finished) | NothingForgotten | **violated: #9540**, pre-fix witness |
| `unfinished-nested-create/NC-late-prefix` | `Row = "late"`: the child does not wait for the row's save | NothingForgotten | **violated**, design witness |
| `unfinished-nested-create/NC-save-prefix` | `SaveProven = FALSE`: the child goes on when no save of the row landed | NothingForgotten | **violated**, design witness |
| `unfinished-nested-create/NC-drop-prefix` | `DropAfterEnd = FALSE`: a timed-out create drops the row while its child still runs | NothingForgotten | **violated**, design witness |
| `unfinished-nested-create/NC-stop-prefix` | `StopSkips = FALSE`: a create stopped before it passed the refusal is journaled | KeptSurvives | **violated**, design witness |
| `unfinished-nested-create/NC-named-prefix` | `NamedOwns = TRUE`, `OrphanDisowns = FALSE`: after `cdkd orphan`, the failed create's journal gives the child to the next create | KeptSurvives | **violated**, design witness |
| `unfinished-nested-create/NC-orphan-prefix` | `OrphanDisowns = FALSE`: `cdkd orphan` leaves an earlier cdkd's journaled create in force | KeptSurvives | **violated**, design witness |
| `unfinished-nested-create/NC-undo-prefix` | `OnlyEmpty = FALSE`: the rollback of a failed outputs read deletes a child that held resources before the deploy | RollbackOwn | **violated**, design witness |
| `unfinished-nested-create/NC-seen-prefix` | `JournalSeen = FALSE`: the refusal reads the child's record, not its journal | KeptSurvives | **violated**, design witness |
| `unfinished-nested-create/NC-guard-prefix` | `RowAfterGuard = FALSE`: the row is saved before the refusal | KeptSurvives | **violated**, design witness |
| `unfinished-nested-create/NC-except-prefix` | `KeepExcept = FALSE`: a destroy deletes an unfinished create under RetainExceptOnCreate, which CloudFormation keeps | PolicyKept | **violated**, design witness |
| `nested-tags-revert/NT` | `Restore`, `MarkFirst` TRUE, `Unknown = "unknown"` (main), depth 3, tags `a`, `b`, none | TaggedAfterSuccess | holds (CI) — #9538 fixed |
| `nested-tags-revert/NT-prefix` | `Restore = FALSE` (main before #9538: the revert kept the failed deploy's tags in the record) | TaggedAfterSuccess | **violated: #9538**, pre-fix witness |
| `nested-tags-revert/NT-kill-prefix` | `MarkFirst = FALSE`: a kill after the nested stacks were put back, before their records were saved | TaggedAfterSuccess | **violated**, design witness |
| `nested-tags-revert/NT-drop-prefix` | `Unknown = "none"`: a revert that cannot restore the field drops it, which reads as no tags | TaggedAfterSuccess | **violated**, design witness (review of #9545) |
| `unsent-update/U` | `MarkUnsent`, `FirstOnly`, `ProveDelete` TRUE (main) | RecordTruthful, RevertRestores, NeverSilent | holds (CI) — #9195 fixed |
| `unsent-update/U-prefix` | `MarkUnsent = FALSE` (main before #9195: the attempted value is read as deployed) | RecordTruthful | **violated: #9195**, pre-fix witness |
| `unsent-update/U-refused-prefix` | as U-prefix (the provider refuses the revert every time) | RevertRestores | **violated: #9195**, pre-fix witness |
| `unsent-update/U-resend-prefix` | `FirstOnly = FALSE` (a refusal after an attempt that wrote is read as never sent) | RevertRestores | **violated**, design witness |
| `unsent-update/U-strip-prefix` | `ProveDelete = FALSE` (a delete that took settings off the old copy and then failed is read as one that changed nothing) | NeverSilent | **violated**, design witness |
| `sibling-recapture/R` | `Name = TRUE`, `Rewrite = FALSE` (main: an in-place re-capture takes the read and names a key the earlier capture held unset, which drift skips), `Rounds = 2`, an update that may bring an AWS default | NoPhantomDrift, NoOrphanedWrite, BaselineIsRead | holds (CI) — #8255 fixed |
| `sibling-recapture/R-prefix` | `Name = FALSE` (main before #8255: a re-capture's read becomes the compared baseline) | NoPhantomDrift | **violated: #8255**, pre-fix witness |
| `sibling-recapture/R-rewrite-prefix` | `Rewrite = TRUE` (#8255's first design: the baseline rewritten to the unset form, which a rollback then restores from) | BaselineIsRead | **violated**, design witness |
| `cognito-removals/C` | `ClearAliases = TRUE`, `DropOldCopy = TRUE`, `KeepLastVerification = TRUE`; three independently editable text fields, both live spellings, and MFA settings including an empty `EnabledMfas` list. After removing the WebAuthn declaration, add a factor or replay a failed factor or verification update, with or without a confirmed observation and an external write. A tag update can re-observe an external value. With `CheckCopiedFactor = TRUE`, rollback distinguishes a copied factor from a pre-existing one. | NoStaleText, NoSiblingLoss, VerificationParity, NoUnrelatedRestore | holds (CI) — #8325, #8326 and #9692 fixed |
| `cognito-removals/C-prefix` | `ClearAliases = FALSE`; a remove op leaves live text through the other spelling | NoStaleText | **violated: #8325**, pre-fix witness |
| `cognito-removals/D-prefix` | `DropOldCopy = FALSE`; a changed legacy text loses to the old nested copy AWS reads back beside it | NoSiblingLoss | **violated: #9692**, pre-fix witness |
| `cognito-removals/W-prefix` | `KeepLastVerification = FALSE`; removing the last verification setting clears the live value | VerificationParity | **violated: #8326**, pre-fix witness |
| `cognito-removals/R-prefix` | `CheckCopiedFactor = FALSE` restores externally cleared verification on a tag-only rollback with existing `EnabledMfas` | NoUnrelatedRestore | **violated: #8326**, pre-fix witness |
| `retained-reference/ApiGateway` | Match a route's integration or a stage's deployment by API and child ID, including old copies with bare or composite IDs | NoDeleteInUse, ExactApiEdges | holds (CI) — #8328 |
| `retained-reference/ApiGateway-prefix` | Dropping Target or DeploymentId removes the last template edge while AWS keeps the reference | NoDeleteInUse | **violated: #8328**, pre-fix witness |
| `retained-reference/Connect` | Match campaigns to onboarding by literal instance ID | NoDeleteInUse | holds (CI) — #8313 |
| `retained-reference/Connect-prefix` | No template dependency or recovered edge before offboarding | NoDeleteInUse | **violated: #8313**, pre-fix witness |
| `retained-reference/Stay` | The holder stays in the stack: a stage lets go of a removed referent before its delete | NoDeleteInUse, DeclaredKept, RemovedGoes | holds (CI) — #10009 |
| `retained-reference/Stay-prefix` | The stage keeps the removed reference and the referent's delete is refused | NoDeleteInUse | **violated: #10009**, pre-fix witness |
| `retained-reference/R` | `Recover = Project = TRUE`. A policy waits for every app still naming it, including across superseded copies | NoDeleteInUse | holds (CI) — #8260 fixed |
| `retained-reference/R-prefix` | `Recover = FALSE`. The scheduler misses the reference dropped from the template | NoDeleteInUse | **violated: #8260**, pre-fix witness |
| `retained-reference/R-slot-prefix` | `Project = FALSE`. The edge is known but an old copy caught between current resources goes to the last slot | NoDeleteInUse | **violated: #8260**, mixed-copy witness |
| `parent-slot/S` | `FixDelete = TRUE`, `FixProbe = TRUE` (main: `readParentSlot` before the Cloud Control delete; `parentSlotMoved` in the rollback's survivor probe, an unreadable slot refusing the op) | StateMatchesSlot, Converges | holds (CI) — #8076 fixed |
| `parent-slot/S-prefix`, `S-delete-prefix`, `S-probe-prefix` | as S with both fixes off (main before #8076), the delete-side one off, or the probe-side one off: each half is needed | StateMatchesSlot | **violated: #8076**, pre-fix witnesses |
| `secret-attachment/A` | `Fix = TRUE`, `FailUnread = TRUE` (main: the delete writes back the surviving record of the same secret, and fails writing nothing when the survivor's target cannot be read) | SecretMatchesSurvivor, FailedWritesNothing | holds (CI) — #8349 |
| `secret-attachment/A-prefix` | `Fix = FALSE` (the delete removes its own keys only) | SecretMatchesSurvivor | **violated**, design witness — `engine`, `host`, `port` are shared, so the survivor's attachment is stripped |
| `secret-attachment/A-unread-prefix` | `FailUnread = FALSE` (an unreadable survivor's keys left as they are) | SecretMatchesSurvivor | **violated**, design witness — a rollback leaves the deleted record's values under the survivor's keys |
| `sg-default-egress/E` | `Revoke`, `Shared`, `Holder` TRUE (main) | OnlyDeclaredEgress | holds (CI) |
| `sg-default-egress/E-prefix` | `Revoke = FALSE` (main before #8915: the Cloud Control create only authorizes) | OnlyDeclaredEgress | **violated: #8915**, pre-fix witness |
| `sg-default-egress/E-race-prefix` | `Shared = FALSE` (a rule equal to the default does not wait for a sibling's revoke) | OnlyDeclaredEgress | **violated**, design witness: the late revoke removes the declared rule |
| `sg-default-egress/E-move-prefix` | `Holder = FALSE` (main before #8916: the separate record's delete always revokes) | OnlyDeclaredEgress | **violated: #8916**, pre-fix witness |
| `chosen-revert/C` | all four TRUE (main): a difference only in the chosen member is not the deploy's, a read that still showed the member from before the write is noted, a member only AWS shows is not, and a deploy that does not send the property keeps the note | HandRestorable, RevertKeepsDeploy | holds (CI) — #9789, #9815 |
| `chosen-revert/C-prefix` | `ChosenApart = FALSE`: AWS agreeing with the template refuses the revert, though that comparison passes any chosen value | HandRestorable | **violated: #9789**, pre-fix witness |
| `chosen-revert/C-unnoted-prefix` | `NoteShown = FALSE`: nothing tells a late write that changed only the chosen member from a change by hand | RevertKeepsDeploy | **violated**, rejected design |
| `chosen-revert/C-filled-prefix` | `FilledApart = FALSE`: a member AWS filled into a list entry counts as a value the read did not show, so every deploy notes the property | HandRestorable | **violated: #9815**, pre-fix witness |
| `chosen-revert/C-dropped-prefix` | `NoteCarried = FALSE`: a deploy that does not send the property drops the note while the baseline is still the late read | RevertKeepsDeploy | **violated: #9815**, pre-fix witness |
| `rule-revert/R` | `Fix = TRUE` (main: an action without its secret is refused before any write) | NoEmptySecret, RefusedWritesNothing | holds (CI) — #8391 |
| `rule-revert/R-prefix` | `Fix = FALSE` (the provider as the PR first shipped it: the action is sent as it is) | NoEmptySecret | **violated**, pre-fix witness — the update finishes with the rule's OIDC secret empty |
| `rule-revert/L` | `Fix = TRUE`, `OneCall = TRUE` (a listener's one `ModifyListener`; main: a secret-less OIDC default action is refused on AWS Emulator before any write) | NoEmptySecret, RefusedWritesNothing | holds (CI) — #8399 |
| `rule-revert/L-prefix` | `Fix = FALSE`, `OneCall = TRUE` (the read-back strip without the refusal: the stripped action is sent as it is) | NoEmptySecret | **violated**, design witness — a port-only revert leaves the listener's OIDC secret empty (before #8399 the read-back carried the secret, so the revert resent it) |
| `run-task-creds-teardown/R` | `Await`, `Guard` TRUE, `SkipStart = "late"` (main) | TypeOK, NoStrandedFile, NoLateStart | holds (CI) — #8421 |
| `run-task-creds-teardown/R-prefix` | `Await`, `Guard` FALSE, `SkipStart = "none"` (the code before the review rounds) | NoStrandedFile | **violated**, pre-fix witness — the process exits with the credentials file on disk |
| `run-task-creds-teardown/R-await-prefix` | `Await = FALSE`, the rest as R | NoStrandedFile | **violated**, the await alone is needed |
| `run-task-creds-teardown/R-guard-prefix` | `Guard = FALSE`, `SkipStart = "early"` (e2961c05c) | NoStrandedFile | **violated** — a resolution started during the teardown |
| `run-task-creds-teardown/R-start-prefix` | `SkipStart = "early"` (19ef07023: the check before the awaits that precede the runner), the rest as R | NoLateStart | **violated** — a signal during those awaits, then a container starts |
| `local-creds-guard/G` | `Guard`, `Signals` TRUE, `FinallyDisposes` FALSE (main; start-api's case) | TypeOK, NoStrandedFile | holds (CI) |
| `local-creds-guard/G-prefix` | `Guard` FALSE, `FinallyDisposes` TRUE (invoke before the fix) | NoStrandedFile | **violated**, pre-fix witness — a signal before the handler exits with the file on disk |
| `local-creds-guard/G-start-prefix` | `Guard`, `FinallyDisposes`, `Signals` FALSE (start-api before the fix, no signal) | NoStrandedFile | **violated**, pre-fix witness — a startup error alone exits with the file on disk |
| `secret-slot/S` | `Fix = TRUE` (main: the delete writes the surviving record's value, and fails writing nothing when that record is unusable) | SlotMatchesSurvivor, FailedWritesNothing | holds (CI) — #8351, #9723 |
| `secret-slot/S-prefix` | `Fix = FALSE` (the delete clears the slot) | SlotMatchesSurvivor | **violated**, design witness — the survivor's policy or rotation is cleared |
| `inline-parent/I` | `FixChild = TRUE`, `ParentCheck = "same"`, `AdoptOld = TRUE`, `ChildFirst = TRUE` (main) | NothingUndeclared, DeclaredIsThere, RollbackEnds | holds (CI) — #8920 |
| `inline-parent/I-prefix` | `FixChild = FALSE` (the child's delete empties the slot) | DeclaredIsThere | **violated: #8920**, pre-fix witness — a move into the parent loses the object |
| `inline-parent/I-parent-prefix` | `ParentCheck = "off"` (the parent's revert empties the slot) | DeclaredIsThere | **violated**, pre-fix witness — a failed move rolled back loses the object the child's record still names |
| `inline-parent/I-any-prefix` | `ParentCheck = "any"` (the fix's first version: any child naming the parent keeps the slot) | NothingUndeclared | **violated: #8929 review**, witness — a failed move to another value leaves that value, which no record declares |
| `inline-parent/I-recreate-prefix` | `AdoptOld = FALSE` (the rollback re-creates an old child whose delete only handed it over) | RollbackEnds | **violated: #8929 review**, witness — AWS refuses the re-create while the parent still has the object |
| `inline-parent/I-order-prefix` | `ChildFirst = FALSE` (the rollback may revert the parent before it re-adopts the old child) | DeclaredIsThere | **violated: #8929 review**, witness — the parent's revert sees no child holding the object and removes it |
| `orphan-reader/O` | every flag `TRUE`, `DeleteLeftover = FALSE` (main) | NoReaderOnDeletedCopy, NoReaderOnDeletedKeepable, NoLandedReaderOnDeletedCopy, NoNeedlessKeep, NoHeldCopyDeleted, NoDeployOverStaleState, UnstartedChangesNothing, NoForeignStrip, NoLiveKeyDropped, NoSecondUnrecordedKey, NoForeignDelete | holds (CI) — #8469, #8832, #8841, #8902, #9008 |
| `orphan-reader/O-prefix` | `OrphanHolds = FALSE` (main before #8469: only a failed revert holds the copy) | NoReaderOnDeletedCopy | **violated: #8469**, pre-fix witness — the copy is deleted under a reader `--orphan` left on it |
| `orphan-reader/O-ran-prefix` | `OrphanFromStart = FALSE` (an orphan counted only once its own step ran) | NoReaderOnDeletedCopy | **violated**, design witness — the order gives an orphan step no edge, so the copy's step can run first |
| `orphan-reader/O-seg-prefix` | `AllSegments = FALSE` (only the replayed segment's orphaned readers counted) | NoReaderOnDeletedCopy | **violated**, review witness — a reader orphaned in a newer segment loses its copy in an older one |
| `orphan-reader/O-keep-prefix` | `RefuseUnkeepable = FALSE` (a copy that cannot be kept, deleted first or not recordable as superseded, is deleted anyway) | NoReaderOnDeletedCopy | **violated**, review witness |
| `orphan-reader/O-cred-prefix` | `RefuseUnrestorable = StartedKeeps = FALSE` (a credential reader's revert re-sends the masked secret) | NoReaderOnDeletedKeepable | **violated: #8832**, pre-fix witness |
| `orphan-reader/O-landed-prefix` | `StartedKeeps = FALSE` (a reader whose update failed holds the copy only by a failed revert) | NoLandedReaderOnDeletedCopy | **violated: #8841**, pre-fix witness — the rollback deletes the copy a landed reader holds |
| `orphan-reader/O-held-prefix` | `HoldCheck = FALSE` (a kept copy is an ordinary superseded entry) | NoHeldCopyDeleted | **violated: #8841**, pre-fix witness — the next deploy's cleanup deletes the key its readers may still hold |
| `orphan-reader/O-user-prefix` | `StripRule = FALSE` (a user delete strips every key it lists) | NoForeignStrip | **violated: #8902**, pre-fix witness — another stack's delete of the owning IAM user strips the kept key with it |
| `orphan-reader/O-journalhold-prefix` | `FailStop = HoldAhead = FALSE` (the owner's next deploy runs over a hold only the journal records) | NoHeldCopyDeleted | **violated: #8841**, review witness — the rollback's hold save fails, and the next deploy deletes the key its readers may hold |
| `orphan-reader/O-stale-prefix` | `FailStop = FALSE` (a deploy runs over a rollback whose result was never saved) | NoDeployOverStaleState | **violated: #8841**, design witness — the state records the forward configuration while AWS holds the reverted one |
| `orphan-reader/O-settle-prefix` | `HoldAhead = FALSE` (the hold is saved only with the rollback's result), a parent may settle the child's journal | NoHeldCopyDeleted | **violated: #9008**, pre-fix witness — the journal was the hold's only record, and the next deploy deletes the key |
| `orphan-reader/O-nojournal-prefix` | `HoldAhead = FALSE`, the journal write may fail | NoHeldCopyDeleted | **violated: #9008**, pre-fix witness — neither file records the hold |
| `orphan-reader/O-oldbinary-prefix` | `HoldAhead = FALSE`, an older cdkd may deploy next | NoHeldCopyDeleted | **violated: #9008**, pre-fix witness — it ignores the journal's mark |
| `orphan-reader/O-rerun-prefix` | `KeepInherited = FALSE` (a re-run that stops early drops the held row), a parent may settle the child's journal | NoHeldCopyDeleted | **violated: #9008**, found in review — the settled journal was the last record |
| `orphan-reader/O-reuse-prefix` | `IdentityCheck = FALSE` (a listing miss on whatever user holds the recorded name drops the kept key) | NoLiveKeyDropped | **violated: #8841**, review witness — a new user given the old name lacks the key, so a live kept key loses its record |
| `orphan-reader/O-third-prefix` | `LeftoverCheck = FALSE` (a rollback re-create ignores an unrecorded newer key on the user) | NoSecondUnrecordedKey | **violated: #8841**, review witness — a re-run after a failed save creates another key beside the unrecorded one |
| `orphan-reader/O-unattributed-prefix` | `LeftoverCheck = FALSE`, `DeleteLeftover = TRUE` (the re-create deletes every unrecorded newer key first) | NoForeignDelete | **violated: #8841**, review witness — it deletes a key another process created |
| `orphan-reader/O-unbound-prefix` | `BoundCapture = FALSE` (the owner's UserId is recorded from the user holding the name, its listing unseen) | NoLiveKeyDropped | **violated: #8841**, review witness — a reused name binds the new user, whose listing lacks the live key |
| `wiring-lifetime/W` | `Fix = Order = NoEngineKeep = FwdFirst = NoticeBeforeWait = TRUE` (main) over both modes, both clients, a failing record write and an unwritable marker | MountedImpliesExists, NamedBeforeEnd, StopReleases | holds (CI) — #8401 |
| `wiring-lifetime/W-prefix` | `Fix = FALSE` (nothing handed over) | MountedImpliesExists | **violated: #8401**, pre-fix witness — the exit hook removes what a retained container mounts |
| `wiring-lifetime/W-order-prefix` | `Order = FALSE` (stop-task removes the dirs although an app container removal failed) | MountedImpliesExists | **violated**, design witness |
| `wiring-lifetime/W-keep-prefix` | `NoEngineKeep = FALSE` (the fix's first version: `--keep-running` with no Docker engine id kept nothing) | MountedImpliesExists | **violated: #8401 review**, witness |
| `wiring-lifetime/W-fwd-prefix` | `FwdFirst = FALSE` (the review's pre-fix order: the dirs go before the forwarders and the sidecar, whose removal then fails) | MountedImpliesExists | **violated: #8401 review**, witness |
| `wiring-lifetime/W-notice-prefix` | `NoticeBeforeWait = FALSE` (the no-engine notice after the `--detach` health wait, which a ^C ends) | NamedBeforeEnd | **violated: #8401 review**, witness — the run ends with kept dirs nobody named |
| `held-interrupt/H` | `Guard = TRUE` (main), 2 stacks, 2 calls each, up to 2 signals | OneSignalLeavesNoLock, OneSignalRecordsWork | holds (CI) — #10004 |
| `held-interrupt/H-prefix` | `Guard = FALSE` (Node's default ends the process) | OneSignalLeavesNoLock | **violated: #10004**, pre-fix witness — one Ctrl-C leaves the lock for its TTL |
| `interrupt-latch/L` | `ArmAtScope = TRUE` (main), up to 3 watches and 2 signals per scope, scopes reopened | LateWatchInterrupted, NoListenerOutsideScope | holds (CI) — #8860 |
| `interrupt-latch/L-prefix` | `ArmAtScope = FALSE` (the handler installed by the first watch) | LateWatchInterrupted | **violated: #8860**, pre-fix witness — a Ctrl-C before the first wait never reaches a later watch |
| `arming-identity/A` | `Revalidate = TRUE`, `Bind = "oldest"` (main), `Window = FALSE`, `Swaps = 2`, an optional second read after the prompt whose mappings `update()` may be handed, swaps identical or differing only in members the comparison drops | ArmsOnlyDetected | holds (CI) — #8463 |
| `arming-identity/A-prefix` | `Revalidate = FALSE` (no re-read before the write by device name, the gap #8463 names; the model keeps the plan's image check, which main lacked) | ArmsOnlyDetected | **violated: #8463**, pre-fix witness |
| `arming-identity/A-reread-prefix` | `Bind = "latest"` (the fix's first version: the latest read of the instance stood for the drift read) | ArmsOnlyDetected | **violated: #8476 review**, witness — a read after the prompt vouches for a swapped identical volume |
| `arming-identity/A-mappings-prefix` | `Bind = "matching"` (review round 1: only the reads returning the handed mappings had to agree) | ArmsOnlyDetected | **violated: #8476 review**, witness — a re-read of a volume differing only in `Encrypted` / `KmsKeyId`, whose mappings `update()` is handed, proves that volume alone |
| `arming-identity/A-window` | `Window = TRUE` (a swap between the re-read and `ModifyInstanceAttribute`, which has no conditional form) | ArmsOnlyDetected | **violated**, assumption witness — the residual window |
| `arming-identity/A-cc` | `Route = "cc"`, `Flipped = FALSE` (the Cloud Control handler writes every listed device, and any change re-sends the list: this one though the revert flips another device or key), `Gate = "everyTrue"` (main: every device the sent list sets true is proved and re-read) | ArmsOnlyDetected | holds (CI) — #8477 |
| `arming-identity/A-cc-prefix` | `Route = "cc"`, `Flipped = FALSE`, `Gate = "none"` (the route before #8477: no identity gate) | ArmsOnlyDetected | **violated: #8477**, pre-fix witness |
| `arming-identity/A-cc-flipped-prefix` | `Route = "cc"`, `Flipped = FALSE`, `Gate = "flipped"` (a gate proving only the flipped devices, as on the SDK route) | ArmsOnlyDetected | **violated**, witness — the handler re-sends an unflipped device's `true` onto a swapped volume |
| `destroy-holdback/H` | `N = 4`, every acyclic dependency graph and provider outcome, `HoldOnRetry = TRUE` (main) | TypeOK, NoLostDependency, NoOverHold | holds (CI) — #8756 fixed |
| `destroy-holdback/H-prefix` | as H with `HoldOnRetry = FALSE` (main before #8756: only a failed delete blocks, so a retried custom resource's provider is deleted in the same run) | NoLostDependency | **violated: #8756**, pre-fix witness |
| `destroy-interrupt/D` | `N = 3`, every interleaving of sends, settles, abandoned deletes, a kill, a force-quit whose flush may not land, and the deploy after, `Mode = "fixed"` (main) | TypeOK, GoneRecordSuspect, DeployConverges | holds (CI) — #9194 fixed |
| `destroy-interrupt/D-prefix` | as D with `Mode = "none"` (main before #9194 / #9207: no marker) | DeployConverges | **violated: #9194, #9207**, pre-fix witness |
| `destroy-interrupt/D-flush-only` | as D with `Mode = "flushOnly"`: the force-quit flush alone, no marker before the first delete | DeployConverges | violated: why the marker is written before the first delete |
| `destroy-interrupt/D-finish-clears` | as D with `Mode = "finishClears"`: the end of the pass clears the marker over an abandoned delete | DeployConverges | violated: why the end keeps an abandoned delete suspect |
| `destroy-interrupt/R` | `N = 3`, `Op = "replace"`: every interleaving of marks, old deletes, successor creates and saves, a kill, and the deploy after with the change reverted, `Mode = "fixed"` (main) | TypeOK, GoneRecordSuspect, DeployConverges | holds (CI) — #9227 fixed |
| `destroy-interrupt/R-prefix` | as R with `Mode = "none"` (main before #9227: no marker before the old delete) | DeployConverges | **violated: #9227**, pre-fix witness |
| `destroy-interrupt/B` | `N = 3`, `Op = "rollback"`: every interleaving of an automatic rollback's deletes, reverts (done, refused before the send, or sent and failed), marks and step saves, a Ctrl-C between steps, a kill, and the deploy after going forward again, `Mode = "fixed"` (main) | TypeOK, GoneRecordSuspect, DeployConverges, UnsentUnmarked | holds (CI) — #9242, #9566 fixed |
| `destroy-interrupt/B-prefix` | as B with `Mode = "none"` (main before #9242: one save after the whole rollback) | DeployConverges | **violated: #9242**, pre-fix witness |
| `destroy-interrupt/B-step-only` | as B with `Mode = "stepOnly"`: a save after each step, no marker and no unsettled keys | DeployConverges | violated: why each delete is marked and each revert's keys named before it is sent |
| `destroy-interrupt/B-no-overlay` | as B with `Mode = "noOverlay"`: each delete marked, no revert's keys named unsettled before its update | DeployConverges | violated: why a revert's keys are named before it is sent |
| `destroy-interrupt/B-stale-mark` | as B with `Mode = "staleMark"` (main before #9566: a revert refused before its send keeps its keys unsettled) | UnsentUnmarked | **violated: #9566**, pre-fix witness |
| `destroy-interrupt/B-stop-mark` | as B with `Mode = "stopMark"`: the reverts a first Ctrl-C left unrun keep their keys unsettled | UnsentUnmarked | violated: why the save after an interrupted rollback drops them |
| `destroy-interrupt/B-drop-sent` | as B with `Mode = "dropSent"`: a revert that was sent and failed drops its keys too | DeployConverges | violated: why only a revert that sent nothing drops them |
| `destroy-interrupt/C` | `N = 3`, `Op = "cli"`: `cdkd rollback` over a segment of delete-first replacements that deleted their old resource (one re-created under its old id), every interleaving of re-creates, step saves, another op failing, the settle's save landing or not, the pop, an interrupted destroy or deploy deleting a restored copy between runs, kills and up to three runs, `Mode = "fixed"` (main) | TypeOK, NoStaleSuspect, RestoredByRollback, GoneRecordStaysSuspect, NoCreateOverLive, OwnCopyRecognised | holds (CI) — #9464 fixed (each suspect stamped when a delete of it was last sent); #9514 fixed (the journal stamps a re-create under the old id); #9548 fixed (an unstamped re-run reads the old id first, with kills anywhere and stamps that may not land) |
| `destroy-interrupt/C-no-stamp` | as C with `Mode = "noStamp"` (main before #9514: no journal stamp, the same-id op stripped before its settle) | NoCreateOverLive | **violated: #9514**, pre-fix witness (a re-run creates the restored copy again) |
| `destroy-interrupt/C-no-stamp-settle` | as C-no-stamp | NoStaleSuspect | **violated: #9514**, pre-fix witness (the restored copy's mark outlives the pop) |
| `destroy-interrupt/C-no-read` | as C with `Mode = "noRead"` (main before #9548: no read of the old id before an unstamped re-create) | NoCreateOverLive | **violated: #9548**, pre-fix witness (a kill or a lost stamp after the re-create leads a re-run to create it again) |
| `destroy-interrupt/C-forward-read` | as C with `Mode = "forwardRead"` (the failed create's own copy left under the old id, its identity in the record, taken for a re-create) | RestoredByRollback | **violated: #9548**, review-found witness (a segment popped with the old copy never re-created) |
| `destroy-interrupt/C-no-marker` | as C with `Mode = "noMarker"` (main before #9625: a re-create under the old id carries no tag) | OwnCopyRecognised | **violated: #9625**, pre-fix witness (a kill between the re-create and its save makes every re-run refuse the rollback's own copy) |
| `destroy-interrupt/C-untag-first` | as C with `Mode = "untagFirst"`: the tag may leave before the step's save | OwnCopyRecognised | violated: why the tag leaves only once the stamp or the saved identity proves the copy |
| `destroy-interrupt/C-no-identity` | as C with `Mode = "noIdentity"`: a type whose record carries no AWS-minted identity, so only the stamp or the tag proves a copy | TypeOK, NoStaleSuspect, RestoredByRollback, GoneRecordStaysSuspect, NoCreateOverLive, OwnCopyRecognised | holds (CI) |
| `destroy-interrupt/C-untag-saved` | as C-no-identity with `Mode = "untagSaved"`: the tag leaves after the step's save even when the stamp did not land | OwnCopyRecognised | violated, review-found witness: why a type with no identity keeps the tag until the stamp lands |
| `destroy-interrupt/C-adopt-any` | as C with `Mode = "adoptAny"`: any copy at the old id is taken for the rollback's own | RestoredByRollback | violated: why only the journaled token proves a copy |
| `destroy-interrupt/C-rev` | as C with `Op = "cliRev"`: resource 1 a completed reversal, never stripped, noted again on a re-run only by its journal stamp | TypeOK, NoStaleSuspect, RestoredByRollback, GoneRecordStaysSuspect, OwnCopyRecognised | holds (CI) — #9452 fixed |
| `destroy-interrupt/C-rev-prefix` | as C-rev with `Mode = "noRevStamp"` (main before #9452: no reversal stamp) | NoStaleSuspect | **violated: #9452**, pre-fix witness (a re-run pops the segment with the reversal's mark kept) |
| `destroy-interrupt/C-prefix` | as C with `Mode = "none"` (main before #9464: `cdkd rollback` never settles the marker) | NoStaleSuspect | **violated: #9464**, pre-fix witness |
| `destroy-interrupt/C-pop-unsaved` | as C with `Mode = "popUnsaved"`: the segment popped after a settle save that did not land, the op kept as in C | NoStaleSuspect | violated: why the pop waits on the settle's save |
| `destroy-interrupt/C-strip` | as C with `Mode = "strip"`: the re-created op stripped from the journal before its settle | NoStaleSuspect | violated: why the op stays journaled until the settle |
| `destroy-interrupt/C-unread` | as C with `Mode = "unread"`: a re-run settles a restored copy without reading it, after another command deleted it between runs | GoneRecordStaysSuspect | violated: why the re-run reads the restored copy in AWS first |
| `destroy-interrupt/C-carried` | as C with `Mode = "carried"`: the save after a settle that emptied the marker writes back the start state's copy (a nested child's `carried`) | NoStaleSuspect | violated: why a nested child's saves take the marker only from its live state |
| `destroy-interrupt/C-since-restamp` | as C with `Mode = "sinceGate"`: a re-run settles only while the marker-wide `since` predates the segment, and the rollback's own later mark moves it | NoStaleSuspect | violated: why the gate reads each suspect's own stamp |
| `destroy-interrupt/C-since-keep` | as C with `Mode = "sinceGate"`: a removal pass re-deleting a held suspect writes back the old `since` | GoneRecordStaysSuspect | violated: why the gate reads each suspect's own stamp |
| `destroy-interrupt/C-keep-stamp` | as C with `Mode = "keepStamp"`: that re-delete keeps the suspect's old stamp | GoneRecordStaysSuspect | violated: why every delete sent stamps its id |
| `nested-detach/N` | every interleaving of the two-level move, kills and failed S3 calls at any step, a Delete removal instead of a re-run, a re-added row (also one failing before its child record), its rollback, a destroy of the copy and the refusal's remedies, from a fresh Retain row or a record a pre-fix cdkd left (`Legacy = TRUE`), `Mode = "fixed"` (main) | TypeOK, NoAdoption, NoDeleteInUse, NoForeignDelete, KeptNamed | holds (CI) — #9241 fixed |
| `nested-detach/N-prefix` | as N with `Mode = "none"`, `Legacy = FALSE` (main before #9241: the row dropped, the child left) | NoAdoption | **violated: #9241**, pre-fix witness |
| `nested-detach/N-no-inert` | as N-prefix with `Mode = "noInert"`: no inert refusal on the copy | NoDeleteInUse | violated: why a copy is inert while its source lives |
| `nested-detach/N-no-complete` | as N-prefix with `Mode = "noComplete"`: a copy destroyable once its source is gone, marked complete or not | NoForeignDelete | violated: why only a completed move makes a copy a stack of its own |
| `nested-detach/N-no-mark` | as N-prefix with `Mode = "noMark"`: a Retain arm with no child record completes a copy never marked removing | NoForeignDelete | violated: why only a copy marked removing is completed there |
| `nested-detach/N-kill-window` | as N-prefix with `Mode = "noSourceMark"`: no `detachingTo` on the sources; a kill after the removing marks, then a Delete removal | NoForeignDelete | violated: why every source is marked before the first removing mark |
| `nested-detach/N-partial-delete` | as N-kill-window with `PartialOnly = TRUE`: only a failed delete of the top source after the grandchild's | NoForeignDelete | violated: the partial-delete state alone opens it without the source marks |
| `nested-detach/N-update-erases` | as N-prefix with `Mode = "noUpdateRefusal"`: a deploy UPDATEs the row and its child save drops the source marks | NoForeignDelete | violated: why the child load refuses a marked source |
| `nested-detach/N-delete-first` | as N-prefix with `Mode = "deleteFirst"`: the source deleted before the copy is written | KeptNamed | violated: why every copy is written before any source goes |
| `nested-detach/N-no-refuse` | as N with `Mode = "noRefuse"`: no create refusal over a record a pre-fix cdkd left | NoAdoption | violated: why a nested CREATE refuses a kept child record |
| `dependent-release/W` | `Wait = "release"` (main), a listener of this run that lets go at any moment up to `SlowestRelease = 10` ticks (about 5 min) or one that never does, the deadline at any moment; the wording known or not (`UnwordedBudget = 3`, `BriefRelease = 2`, ticks of about 10 s) | TypeOK, NoLeftover, NoLongWaitOnStandingHold | holds (CI) — #9820, #9887 fixed |
| `dependent-release/W-prefix` | `Wait = "short"` (main before #9820: about 35 s of retries) | NoLeftover | **violated: #9820**, pre-fix witness |
| `dependent-release/W-9887-prefix` | `UnwordedBudget = 0` (main before #9887: a wording no list holds failed the delete at once) | NoLeftover | **violated: #9887**, pre-fix witness |
| `dependent-release/W-always` | `Wait = "always"`: the long budget for every refusal of these wordings | NoLongWaitOnStandingHold | violated: why the wait asks what the run let go of |
| `dependent-release/W-named` | `Wait = "named"`: the long budget once anything naming the resource went, a parameter holding its ARN too | NoLongWaitOnStandingHold | violated: why only a resource AWS counts as a user is asked about |
| `deadline-retry/D` | `MaxRetries = 3`, the deadline firing at any step outside a backoff it left room for, `Fix = TRUE`, `SharedFinal = TRUE`, `SleepStops = TRUE`, `KeepGoing = TRUE`, `RestoreKeepGoing = TRUE`, `OwnScope = TRUE`, `RetryThrottle = TRUE`, `WaitHolds = TRUE` (main) | TypeOK, NoAttemptAfterTimeout, NoEarlyGiveUp, NoGuardLeftStripped, NoPollAfterTimeout, NoCleanupAbandoned, NoChangeStranded, NoCopySendPastLimit, NoCopyLeftOverThrottle, NoRunCutOff | holds (CI) — #8836, #8837, #9055, #9134, #9247 fixed |
| `deadline-retry/Elapsed` | FSx and EMR compare elapsed time with the budget at poll start | NoEarlyPollTimeout | holds (CI) |
| `deadline-retry/Elapsed-prefix` | compare elapsed time with the shrinking remainder | NoEarlyPollTimeout | **violated: #9952**, pre-fix witness |
| `deadline-retry/D-prefix` | as D with `Fix = FALSE` (main before #8836: the loop retries after the deadline fired) | NoAttemptAfterTimeout | **violated: #8836**, pre-fix witness |
| `deadline-retry/D-unshared-final` | as D with `SharedFinal = FALSE` (#8836's first cut: the loop stopped on the deadline while the compensation's final-attempt answer read the budget alone) | NoGuardLeftStripped | **violated**, first-cut witness |
| `deadline-retry/D-loops-prefix` | as D with `SleepStops = FALSE` (main before #8837: a provider's own sleep-then-send loop polls on behind the reported timeout) | NoPollAfterTimeout | **violated: #8837**, pre-fix witness |
| `deadline-retry/D-cleanup-stopped` | as D with `KeepGoing = FALSE` (the shared stop applied to a cleanup too: a failed create's remnant delete is abandoned) | NoCleanupAbandoned | violated: why cleanups run under `continueAfterDeadline` |
| `deadline-retry/D-restore-stopped` | as D with `RestoreKeepGoing = FALSE` (the second half of a two-half change stopped at the deadline: the change is stranded at its midpoint) | NoChangeStranded | violated: why a two-half change runs through `runSwap` |
| `deadline-retry/D-own-scope-prefix` | as D with `OwnScope = FALSE` (main before #9055: the delete of a replaced resource's old copy ran under no deadline) | NoCopySendPastLimit | **violated: #9055**, pre-fix witness |
| `deadline-retry/D-throttle-prefix` | as D with `RetryThrottle = FALSE` (main before #9134: a throttled delete of a replaced resource's old copy was not sent again) | NoCopyLeftOverThrottle | **violated: #9134**, pre-fix witness |
| `deadline-retry/D-unref-prefix` | as D with `WaitHolds = FALSE` (main before #9247: the backoff of a throttled guard read ran on an unref'd timer) | NoRunCutOff | **violated: #9247**, pre-fix witness |
| `superseded-entries/E` | 3 kept renames to any free name, an earlier copy's included, old copies deleted by hand at any point before the rollback or a deploy fixing them forward, a stopped run at any segment, another owner taking any free name; a re-created copy gets its own name back (`Fix = TRUE`, `RecordFailed = TRUE`, main; an old copy whose id a record of another type shares is listed like any other) | TypeOK, NoStaleSuperseded, NoForeignDelete, EveryCopyTracked, ForwardCopiesTracked | holds (CI) — #8842, #9244 fixed |
| `superseded-entries/E-minted` | as E with `Minted = TRUE`: AWS mints a new id for a re-created copy | as E | holds (CI) |
| `superseded-entries/E-held-prefix` | as E with `HeldUnrecorded = TRUE` (main before #9244: a record of another type holds each old copy's id, so the copy is never listed) | ForwardCopiesTracked | **violated: #9244**, pre-fix witness |
| `superseded-entries/E-prefix` | as E with `Fix = FALSE` (main before #8842: an entry is only hidden while a record holds its id) | NoForeignDelete | **violated: #8842**, pre-fix witness |
| `superseded-entries/E-unrecorded` | as E with `RecordFailed = FALSE` (the entries dropped, a failed delete of the newer copy after a re-create not recorded) | EveryCopyTracked | **violated**, first-cut witness |
| `superseded-entries/E-taken` | as E, and after the rollback old copies are deleted outside cdkd and another owner takes the names; the delete compares the recorded identity, and a mismatch drops the entry (`OnTaken = "drop"`, main for a type AWS cannot rename) | TypeOK, NoForeignDelete, EveryCopyTracked, NoEntryStuck | holds (CI) — #8977 fixed |
| `superseded-entries/E-taken-prefix` | as E-taken with `OnTaken = "keep"` (main before #8977: the entry is refused on every deploy and destroy) | NoEntryStuck | **violated: #8977**, pre-fix witness |
| `superseded-entries/E-renamed` | as E-taken, but the old copies are renamed outside cdkd and the entry is kept (main for a type AWS can rename or one not checked) | TypeOK, NoForeignDelete, EveryCopyTracked, NoRenamedCopyDropped | holds (CI) |
| `superseded-entries/E-renamed-drop` | as E-renamed with `OnTaken = "drop"` | NoRenamedCopyDropped | violated: why only listed types drop the entry |
| `superseded-entries/E-kill` | 2 kept renames whose old copies `UpdateReplacePolicy: Retain` keeps (listed only in the journal); the re-adopt runs as its saves with a kill between any two, then the next deploy or a re-run; the record moves to the old copy and the newer copy is listed before its delete (`KillReadopt <- KillReadoptOn`, main) | TypeOK, ReadoptCopiesTracked | holds (CI) — #9331 fixed |
| `superseded-entries/E-kill-prefix` | as E-kill with `ReadoptFirst <- RepointAfterDelete` (main before #9331: the record moves after the delete) | ReadoptCopiesTracked | **violated: #9331**, pre-fix witness |
| `superseded-entries/E-listed` | 2 kept renames that also create H, which every new copy reads (a custom resource's handler); the rollback keeps H while a listed copy no record holds reads it, and the next deploy deletes that copy before H (`ListedReader <- ListedReaderOn`, main) | TypeOK, EveryCopyTracked | holds (CI) — #9390 fixed |
| `superseded-entries/E-listed-prefix` | as E-listed with `KeepListedReaders <- DeleteListedReaders` (main before #9390: the reader checks read records and failed ops only) | EveryCopyTracked | **violated: #9390**, pre-fix witness |
| `superseded-entries/E-early` | as E-listed, and H's delete may also run during the replay (a delete-first reversal, or the re-create past which a new copy no entry can list is deleted); it waits for each copy still to settle that reads H (`EarlyHDelete <- EarlyHDeleteOn`, main; a reader that must follow is warned about, #9399) | TypeOK, EveryCopyTracked | holds (CI) — #9393 fixed |
| `superseded-entries/E-early-prefix` | as E-early with `HoldPendingReaders <- DropPendingReaders` (main before #9393: that step decided before the newer copy's delete settled) | EveryCopyTracked | **violated: #9393**, pre-fix witness |
| `superseded-entries/E-destroy` | 3 kept renames, then a destroy while a record of another type (a policy recorded under its parent's id) still names the first old copy; an entry is held only by a record the destroy has not deleted, and stays when that record's delete fails (`PolicyDestroy <- PolicyDestroyOn`) | TypeOK, DestroyLeavesNothing | holds (CI) |
| `superseded-entries/E-destroy-prefix` | as E-destroy with `LiveHolders <- StartHolders` (main before #9676: the holders are the records the destroy started with) | DestroyLeavesNothing | **violated: #9676**, pre-fix witness |
| `replacement-holder/H` | `Scoped = TRUE`. Only the replacing call can use its old record, and only if the old copy is still present, has the same type and is to be replaced | HolderScope | holds (CI) — #8236 fixed |
| `replacement-holder/H-prefix` | `Scoped = FALSE`. The holder check sees only settled records | HolderScope | **violated: #8236**, pre-fix witness |
| `generated-name-order/N` | all switches `TRUE` (main): the old resource holds the current generated name, the next one, an imported one, or one ending in it (after any text, or after the catalog id); the next name free or taken | RefusedCreateKeepsOld, FailsOnlyWhenTaken | holds (CI) — #9017 fixed |
| `generated-name-order/N-prefix` | `SeesNested = FALSE`: a nested name was not seen to move, so the old resource was deleted first | RefusedCreateKeepsOld | **violated: #9017**, pre-fix witness |
| `generated-name-order/N-order-prefix` | `OrderReadsWholeName = FALSE`: the order reads an id ending in the next name as holding it | RefusedCreateKeepsOld | **violated: #9017**, found in review |
| `generated-name-order/N-holder-prefix` | `HolderReadsWholeName = FALSE`: `--replace` reads it so after a refused create-first | RefusedCreateKeepsOld | **violated: #9017**, found in review |
| `generated-name-order/N-strategy-prefix` | `ReadsStrategy = FALSE`: a type CloudFormation deletes first, holding no name, is refused after its create-first collides with the old copy | FailsOnlyWhenTaken | **violated: #9704**, pre-fix witness |
| `generated-name-order/N-slot-moved-prefix` | `SeesSlotMoved = FALSE`: such a type deletes the old copy although the template asks for a slot another resource holds | RefusedCreateKeepsOld | **violated**, the check left out |
| `response-url/U` | `Renew = TRUE` (main) | NoLostAnswer, NoErasedAnswer | holds (CI) — #9785 fixed |
| `response-url/U-prefix` | `Renew = FALSE` (main before #9785: the URL is signed once) | NoLostAnswer | **violated: #9785**, pre-fix witness |
| `response-url/U-stop-first` | `StopFirst = TRUE`: the old waiter is stopped before the new one started | NoLostAnswer | **violated**, witness |
| `response-url/U-placeholder` | `Placeholder = TRUE`: the renewal writes the empty response object again | NoErasedAnswer | **violated**, witness |
| `ecs-cluster-tasks/C` | `Waits = TRUE` (main) | LeftOnlyForOthers, Answered | holds (CI) — #10008 fixed |
| `ecs-cluster-tasks/C-prefix` | `Waits = FALSE` (main before #10008: one delete, its refusal final) | LeftOnlyForOthers | **violated: #10008**, pre-fix witness |
| `failed-update-order/A` | `Ahead`, `Again`, `Park` TRUE (main) | RevertSettles, AllRestored | holds (CI) — #10010 fixed |
| `failed-update-order/A-prefix` | `Ahead = FALSE` (main before #10010: the failed Update goes first) | RevertSettles | **violated: #10010**, pre-fix witness |
| `failed-update-order/A-once-prefix` | `Again = FALSE`: a revert refused ahead of the failed Update is not tried again | AllRestored | **violated**, the witness that the second try is needed |
| `failed-update-order/A-park-prefix` | `Park = FALSE`: a revert that waits for a refused one is sent at once | AllRestored | **violated**, the witness that it has to run behind the refused one |
| `ecs-drain/D` | `Ordered = TRUE` (main) | NoStuckDrain | holds (CI) — #9128 fixed |
| `ecs-drain/D-prefix` | `Ordered = FALSE` (main before #9128: the routes go beside the service) | NoStuckDrain | **violated: #9128**, pre-fix witness |
| `ecs-protection/E` | `Fix = OwnerCheck = TaskCheck = TRUE` (main) | NoStuckGroup, NoKilledTask, NoStrippedProtection | holds (CI) — #9123 fixed |
| `ecs-protection/E-prefix` | `Fix = FALSE` (main before #9123: an ECS-protected instance was always refused) | NoStuckGroup | **violated: #9123**, pre-fix witness |
| `ecs-protection/E-owner` | `OwnerCheck = FALSE` (whoever protected the instance) | NoStrippedProtection | **violated**, witness |
| `ecs-protection/E-task` | `TaskCheck = FALSE` (the ECS task counts ignored) | NoKilledTask | **violated**, witness |
| `esm-residue/E` | `Bound = 2`, `SgBudget = 6`, `WaitGone = TRUE`, `CleanStranded = TRUE`, `RoleWaitsEni = TRUE` (main) | NoSgFailure, NoStrandedEni, NoStrandedEniAnywhere | holds (CI) — #7934 and #7936 fixed |
| `esm-residue/E-prefix` | as E with all three off (main before #7934: the delete returned `Deleting`, the role went 2 s later) | NoSgFailure | **violated: #7934**, pre-fix witness |
| `esm-residue/E-wait-prefix` | as E with `CleanStranded = FALSE`, `RoleWaitsEni = FALSE`: the wait alone | NoSgFailure | violated: an MSK interface released after the mapping is gone, its role already deleted (measured) |
| `esm-residue/E-clean-prefix` | as E with `WaitGone = FALSE`, `RoleWaitsEni = FALSE`: the cleanup alone | NoStrandedEni | violated: an interface in a security group the stack does not own is never cleaned |
| `esm-residue/E-late-foreign-prefix` | as E with `RoleWaitsEni = FALSE` (main after #7934, before #7936) | NoStrandedEniAnywhere | **violated: #7936**, pre-fix witness — a late (MSK) interface in a foreign security group outlived the role (measured) |
| `late-apply/LA` | `Vals = {A, B, C}`, 4 deploys (ok / failure + automatic rollback / `--no-rollback` then `cdkd rollback` or a redeploy), every read-back and convergence read may lag, the handler writes nothing when its own lagging read already shows the patch's value, writes land in order at any point; `MarkUnsettled`, `Resend`, `ClassifyGate`, `Confirm = TRUE` (main) | RollbackRestores, RecordTruthful | holds (CI) — #8098 fixed |
| `late-apply/LA-prefix` | as LA with the four switches FALSE (main before #8098) | RollbackRestores | **violated: #8098**, pre-fix witness |
| `late-apply/LA-mark-prefix` | as LA with `Resend = FALSE`: the record names the property, but the revert's convergence read lags too and sends nothing | RollbackRestores | **violated: #8098**, a partial fix's witness |
| `late-apply/LA-gate-prefix` | as LA with `ClassifyGate = FALSE`: a record equal to the restored one is skipped as already done | RollbackRestores | **violated: #8098**, a partial fix's witness |
| `late-apply/LA-nomark-prefix` | as LA with `MarkUnsettled = FALSE`: nothing names the property, so neither the re-send nor the gate is reached | RollbackRestores | **violated: #8098**, a partial fix's witness |
| `late-apply/LA-confirm-prefix` | as LA with `Confirm = FALSE`: the revert sent while the forward write is pending is a handler no-op and is reported restored (found by the fixture's first run) | RollbackRestores | **violated: #8098**, a partial fix's witness |
| `late-apply/SR` | an SDK route: `Detect`, `MarkUnsettled`, `Resend`, `Confirm = FALSE`; `InitUnsettled` (an earlier failed update left P unsettled, the record behind AWS); a template may remove P (`Removed`); `ProveRemoval = TRUE` (main), 3 deploys | TypeOK, SettledShown | holds (CI) — #8453 fixed |
| `late-apply/SR-prefix` | as SR with `ProveRemoval = FALSE`: a removed unsettled P is proven by the call (main before #8453) | SettledShown | **violated: #8453**, pre-fix witness |
| `late-apply/DR` | an SDK route as SR, read-backs never lag (`Lags = FALSE`), an update that succeeds may apply nothing to a P both records declare (`Drops = "changed"`); `DrainMark = TRUE` (main): the drain names a changed P unsettled when its read still shows the previous snapshot | TypeOK, RecordTruthful, SettledShown | holds (CI) — #8610 fixed |
| `late-apply/DR-prefix` | as DR with `DrainMark = FALSE`: the record says the new value, settled, while AWS holds the old one (main before #8610) | RecordTruthful | **violated: #8610**, pre-fix witness |
| `late-apply/DR-add` | as DR with `Drops = "any"`: the dropped write may add a property the previous record omits; `DrainAdd = TRUE` (main): the drain names it when the previous snapshot holds it and the read still shows that snapshot (a number or boolean P: an added string, object or list is outside the model) | TypeOK, RecordTruthful, SettledShown | holds (CI) — #8610 added-key fix |
| `late-apply/DR-add-prefix` | as DR-add with `DrainAdd = FALSE`: an added property the provider dropped is never named (main before the TLC witness) | RecordTruthful | **violated: #8610**, pre-fix witness |
| `late-apply/LV` | as LA, 3 deploys, plus `cdkd drift --revert` once AWS differs from the snapshot, and a revert of the resource's other keys while the property is refused; `DriftRevertMode = "gate"` (main): the revert refuses an unsettled property whose record keeps the value the deploy's update replaced, and a partial revert keeps that note | TypeOK, RevertKeepsDeploy | holds (CI) — #9108 case 1 fixed |
| `late-apply/LV-prefix` | as LV with `DriftRevertMode = "nogate"`: the read lags, the record keeps the old value, the sent value lands, and the revert sends the old value back (main before #9108) | RevertKeepsDeploy | **violated: #9108**, pre-fix witness |
| `late-apply/LV-partial-prefix` | as LV with `DriftRevertMode = "dropstamp"`: a revert of the other keys rebuilds the marks by name and drops the note, and the next revert sends the old value back (main before the partial-revert fix) | RevertKeepsDeploy | **violated: #9108**, pre-fix witness |
| `late-apply/LV-removal-cc-prefix` | as LV, for a deploy that removes the property: a removal whose read lags is recorded applied (A6) over a snapshot still holding it | RevertKeepsRemoval | **violated: #9108** case 2, pre-fix witness |
| `late-apply/LV-removal` | as LV-sent: an SDK route whose read lags removes the property; the SDK provider records the removal its read still showed (`SdkRemovalNote`, `sdkRemovalShownKeys`), and the revert refuses it once AWS holds nothing | TypeOK, RevertKeepsDeploy, RevertKeepsRemoval | holds (CI) — #9108 case 2 fixed on the SDK route |
| `late-apply/LV-removal-prefix` | as LV-removal with `SdkRemovalNote = FALSE` and no `sentUnshownKeys` (main before the SDK note) | RevertKeepsRemoval | **violated: #9108**, pre-fix witness |
| `late-apply/LV-full` | the whole revert guard on an SDK route, 2 deploys: a change, a first declaration or a removal; AWS applying late or at once; a stale or current read; AWS respelling a value (`Respell`: folded or not); out-of-band changes; `drift --accept`; partial reverts; older-binary deploys that carry or drop the record's fields (`OldBinary`); `UnshownMode = "resendremoval"` (main): the revert refuses a key whose read did not show the sent value (`sentUnshownKeys`) and marks it unsettled, and sends the removal of a key it still showed again while AWS holds another value | TypeOK, RevertKeepsDeploy, RevertKeepsRemoval, OobRestorable, RemovalRestorable, OobRestoresAccepted, UnsExplained | holds (CI) — #9108, #9781 |
| `late-apply/LV-full-refused` | as LV-full with `UnshownMode = "promote"`, without respelling or an older binary: a removal the revert does not send again (the Cloud Control route, a property the removal keeps or nobody measured, a list, map or document the baseline holds, a create-only property, tags, grants, a sibling-written property) is refused and marked unsettled | TypeOK, RevertKeepsDeploy, RevertKeepsRemoval, OobRestorable, OobRestoresAccepted, UnsExplained | holds (CI) — #9108 |
| `late-apply/LV-full-refuse-prefix` | as LV-full with `UnshownMode = "promote"`: the revert refuses every hand change of a property the last deploy removed while its read still showed a value (main before #9781) | RemovalRestorable | **violated: #9781**, pre-fix witness |
| `late-apply/LV-full-none-prefix` | as LV-full with `UnshownMode = "none"`: AWS spells the sent value beyond drift's normalization after a stale read, and the revert sends the stale baseline back (main before `sentUnshownKeys`) | RevertKeepsDeploy | **violated: #9108**, pre-fix witness |
| `late-apply/LV-full-resend-prefix` | as LV-full with `UnshownMode = "resend"` (rejected design): the revert sends the record's value, which an accept never writes, over the value the user accepted | OobRestoresAccepted | **violated**, rejected design |
| `late-apply/LV-full-force-prefix` | as LV-full with `UnshownMode = "force"` (rejected design): the stamp itself marks the property unsettled, so a deploy sends it again with no refusal | UnsExplained | **violated**, rejected design |
| `late-apply/LV-removal-sent` | as LV-removal-cc-prefix with `DriftRevertMode = "sent"` (main): the revert refuses a property AWS holds at the record's value, a removal included where the record names one its read still showed (`ccRemovalShownKeys`) | TypeOK, RevertKeepsDeploy, RevertKeepsRemoval | holds (CI) — #9108 case 2 fixed on the Cloud Control route |
| `late-apply/LV-sent` | an SDK route (`Detect`, `MarkUnsettled`, `Resend`, `Confirm`, `DrainMark = FALSE`: no reader tells the late value from AWS's spelling), read-backs lag, `DriftRevertMode = "sent"` (main) | TypeOK, RevertKeepsDeploy | holds (CI) — #9108 cases 3-4 fixed |
| `late-apply/LV-sent-prefix` | as LV-sent with `DriftRevertMode = "gate"`: the record holds the sent value over a stale snapshot, the value lands, and the revert sends the snapshot back (main before cases 3-4) | RevertKeepsDeploy | **violated: #9108**, pre-fix witness |
| `managed-stack-settle/M` | `Bound = 3` ticks of the stack in progress, `WaitBudget = 4` polls, `Confirm = TRUE` (main) | NoFailedStackRecorded, DeleteOnlyOnReadFailure, HealthyNeverFailed | holds (CI) — #8173 fixed |
| `managed-stack-settle/M-prefix` | as M with `Confirm = FALSE` (main before #8173: the handler's SUCCESS was recorded as created) | NoFailedStackRecorded | **violated: #8173**, pre-fix witness |
| `failed-create-recovery/F` | `LagBound = 3` reads that miss the new type, `Budget = 4` polls, `Recover = TRUE`, `PollOnOlder = TRUE` (main) | NeverUntracked, AdoptOnlyOurs | holds (CI) — #8179 fixed |
| `failed-create-recovery/F-prefix` | as F with `Recover = FALSE` (main before #8179: the FAILED create was surfaced, nothing recorded or named) | NeverUntracked | **violated: #8179**, pre-fix witness |
| `failed-create-recovery/F-older-prefix` | as F with `PollOnOlder = FALSE` (this PR's first revision: the first read showing an older activation named it as not this request's, while this request's upsert was still invisible) | NeverUntracked | **violated: #8179 review**, witness |
| `create-over-leftover/C` | `Clears = Distinct = HolderCheck = DeleteFirst = LateFirst = TRUE`, `CustomSettles = FALSE` (main) | ResumeCompletes, NoLeftoverAfterSuccess, MadeSurvives, NoForeignDelete | holds (CI) — #8968, #9792, #9977 fixed |
| `create-over-leftover/C-prefix` | `Clears = FALSE` (main before #8968: a leftover was deleted only after a success) | ResumeCompletes | **violated: #8968**, pre-fix witness |
| `create-over-leftover/C-settle-prefix` | `Distinct = FALSE` (main before #8968: the settle could not tell a leftover from the new resource and kept it) | NoLeftoverAfterSuccess | **violated: #8968**, pre-fix witness |
| `create-over-leftover/C-holder-prefix` | `HolderCheck = FALSE` (no look at other stacks' records) | NoForeignDelete | **violated**, design witness — the endpoint another stack imported is deleted |
| `create-over-leftover/C-custom-prefix` | `DeleteFirst = FALSE` (main before #9792: a custom resource's failed Create got no Delete) | NoLeftoverAfterSuccess | **violated: #9792**, pre-fix witness |
| `create-over-leftover/C-custom-settle` | `DeleteFirst = FALSE`, `CustomSettles = TRUE` (the Delete is sent after the new Create succeeded) | MadeSurvives | **violated**, design witness — the handler's Delete removes what the new Create made |
| `create-over-leftover/C-late-prefix` | `LateFirst = FALSE` (main before #9977: the leftover was deleted only after a refusal) | ResumeCompletes | **violated: #9977**, pre-fix witness |
| `expiry-checkpoint/X` | `Checkpoints = Replaces = RecordCheck = DropFirst = TRUE` (main), three creates | NoCreateLost, NoCheckpointLeft, NoReplayAfterCleanup, NoEarlyWrite, NoRecordedDelete | holds (CI) — #9977 fixed |
| `expiry-checkpoint/X-prefix` | `Checkpoints = FALSE` (main before #9977) | NoCreateLost | **violated: #9977**, pre-fix witness |
| `expiry-checkpoint/X-replace` | `Replaces = FALSE` (the last segment is added beside the checkpoint) | NoCheckpointLeft | **violated**, design witness — one run is journaled twice |
| `expiry-checkpoint/X-record` | `RecordCheck = FALSE` (the next deploy deletes what the checkpoint names, recorded since or not) | NoRecordedDelete | **violated**, design witness — a create that ended after the checkpoint is deleted |
| `expiry-checkpoint/X-drop` | `DropFirst = FALSE` (the checkpoint stays until the cleanup is over) | NoReplayAfterCleanup | **violated**, design witness — a rollback goes back to a copy the cleanup deleted |
| `shared-create/N` | `Asks = Waits = Tree = App = Gate = TRUE`, a stack, its nested stack and another top-level stack (main) | RecordedIsLive, NothingLeft | holds (CI) — #9709, #9720, #9727, #9983 fixed |
| `shared-create/N-prefix` | `Asks = Waits = FALSE` (main before #9709: only types with a holder check of their own asked) | RecordedIsLive | **violated: #9709**, pre-fix witness |
| `shared-create/N-race-prefix` | `Waits = FALSE` (asks the settled records only) | RecordedIsLive | **violated**, design witness — a create in flight is not in the records yet |
| `shared-create/N-tree-prefix` | `Tree = FALSE`, two stacks (main before #9720: only the records of the deleting stack are asked) | RecordedIsLive | **violated: #9720**, pre-fix witness |
| `shared-create/N-types-prefix` | `Asked` holds one of three keys (main before #9727: only listed types ask the other stacks) | RecordedIsLive | **violated: #9727**, pre-fix witness |
| `shared-create/N-app-prefix` | `App = FALSE`, two top-level stacks (main before #9983: the other top-level stacks are not asked) | RecordedIsLive | **violated: #9983**, pre-fix witness |
| `shared-create/N-gate-prefix` | `Gate = FALSE`, two top-level stacks (asks their records, but writes and deletes of both stacks interleave) | RecordedIsLive | **violated**, design witness — a create is answered with the object a sent delete removes |
| `created-replay/R` | `StopOnCreated = TRUE`, `MaxFails = 2` (main) | NoResendOverOwn, CauseKept | holds (CI) — #9344 fixed |
| `created-replay/R-prefix` | as R with `StopOnCreated = FALSE` (main before #9344: a create marked created-before-failure was replayed like any other) | NoResendOverOwn | **violated: #9344**, pre-fix witness |
| `lost-create-answer/L` | `Tracked = TRUE`, `Proof = "new"`, `MaxLost = 2` (main) | OwnNotRefused, HeldFirstNotAdopted, ForeignNotAdopted, NoEvidenceNoAdopt | holds (CI) — #9992 fixed |
| `lost-create-answer/L-prefix` | as L with `Tracked = FALSE` (main before #9992: the SDK repeated the create unseen and its collision was final) | OwnNotRefused | **violated: #9992**, pre-fix witness |
| `lost-create-answer/L-alike` | as L with `Proof = "alike"` (a holder equal to what was sent, with no deployment, is taken once an answer was lost) | HeldFirstNotAdopted | **violated**, design witness |
| `create-slot/C` | `Slot = Lists = TRUE` (main) | NoRefusedCreate, EveryCreateEnds | holds (CI) — #9005 fixed |
| `create-slot/C-prefix` | `Slot = Lists = FALSE` (main before #9005: every create was sent at once) | NoRefusedCreate | **violated: #9005**, pre-fix witness |
| `create-slot/C-slot-only` | `Lists = FALSE` (only the in-process line) | NoRefusedCreate | **violated**, witness — an abandoned create, or another process's, still holds the quota |
| `create-slot/C-list-only` | `Slot = FALSE` (only the list before the send) | NoRefusedCreate | **violated**, witness — two creates read "nothing is creating" before either is sent |
| `create-slot/C-race` | `Race = TRUE` (the assumption off: another process may start between the read and the send) | NoRefusedCreate | **violated**, by design: no read closes it |
| `unread-removal/U` | `Evidence = "owned"` (main), 6 steps, each an update that applies, is reported but not applied, or fails before or after it lands, or a change by hand | TypeOK, RecordedIsApplied, RecordedTurnsOff, AttemptTurnsOff, LeavesUnowned | holds (CI) — #9041 fixed |
| `unread-removal/U-prefix` | `Evidence = "previous"`: the step asks the previous side alone, which after a failed update is AWS's read-back | RecordedTurnsOff | **violated: #9041**, pre-fix witness |
| `unread-removal/U-prefix-marks` | `Evidence = "marks"`: any key a failed update left unsettled counts as this stack's | LeavesUnowned | **violated**: turns off a feature that was on before the update |
| `list-entry-removal/E` | `Evidence = "all"` (main), 5 steps, each an update that succeeds or fails at any point, a drift revert, or an entry added by hand | TypeOK, SuccessIsDeployed, KeepsForeign | holds (CI) — #9761 fix |
| `list-entry-removal/E-prefix` | `Evidence = "none"`: only the handler, which sees no previous list | SuccessIsDeployed | **violated: #9761**, pre-fix witness |
| `list-entry-removal/E-recorded` | `Evidence = "recorded"`: the record alone, not what a failed update sent | SuccessIsDeployed | **violated**: an entry only a failed deploy added stays |
| `list-entry-removal/E-revert` | `MarkKept = FALSE`: a drift revert settles the list it was not told about | SuccessIsDeployed | **violated**: the next deploy no longer removes an entry only a failed deploy added |
| `lattice-target-drain/D-prefix-delete` | as D with `WaitDrain = FALSE`: the delete is sent while a target drains (main before #9083) | NoStuckDelete | **violated: #9083**, pre-fix witness |
| `state-destroy-order/S` | `ConsumersFirst = TRUE` (main), a chain c→b→a, all three named in any order | TypeOK, AllNamedDestroyed, NoImportedProducerDestroyed | holds (CI) — #9137 fixed |
| `state-destroy-order/U` | as S, with a consumer that is not named | TypeOK, AllNamedDestroyed, NoImportedProducerDestroyed | holds (CI): the unnamed consumer still blocks its producer |
| `state-destroy-order/S-prefix` | `ConsumersFirst = FALSE`: the typed order (main before #9137) | AllNamedDestroyed | **violated: #9137**, pre-fix witness |
| `drift-revert-order/V` | `Ordered = TRUE` (main), three resources, any dependencies, two at a time | OneRunReverts, Finishes | holds (CI) — #9847 fixed |
| `drift-revert-order/V-prefix` | `Ordered = FALSE`: a revert starts whenever a slot is free (main before #9847) | OneRunReverts | **violated: #9847**, pre-fix witness |
| `recorded-cycle/RC` | `LeaveOut = TRUE` (main), three resources, any two acyclic templates, any set updated | NeverRefused, OrdinaryOrderKept, AllGone | holds (CI) — #9519 fixed |
| `recorded-cycle/RC-prefix` | `LeaveOut = FALSE`: a recorded cycle refuses the destroy (main before #9519) | NeverRefused | **violated: #9519**, pre-fix witness |
| `declared-destroy-order/DD` | `LeaveOut = TRUE` (main), three stacks, any acyclic declared dependencies, any reads | DeclaredOrder, AllGone | holds (CI) — #9975 fixed |
| `declared-destroy-order/DD-prefix` | `LeaveOut = FALSE`: every read is kept, and a cycle falls back to the input order (main before #9975) | DeclaredOrder | **violated: #9975**, pre-fix witness |
| `destroy-consumer-recheck/R` | `UnderLock = "current"`, `CompareOrphans = TRUE`, `EmptyScan = TRUE` (main), a record with or without resources, every interleaving of export, consumer and orphan writes before the lock | TypeOK, NoImportedProducerDestroyed, NoUnlistedOrphanDropped | holds (CI) — #9169 fixed |
| `destroy-consumer-recheck/R-prefix` | `UnderLock = "snapshot"`: the scan under the lock reuses the pre-prompt verdict (main before #9169) | NoImportedProducerDestroyed | **violated: #9169**, pre-fix witness |
| `destroy-consumer-recheck/R-orphans-prefix` | `CompareOrphans = FALSE`: the row comparison leaves the orphan list out (main before #9169) | NoUnlistedOrphanDropped | **violated: #9169**, pre-fix witness |
| `destroy-consumer-recheck/R-empty-prefix` | `EmptyScan = FALSE`: the empty-stack path deletes the record with no consumer scan (main before #9169) | NoImportedProducerDestroyed | **violated: #9169**, pre-fix witness |
| `export-index-removal/E` | all fixes on (main), two imports, index writes may fail | TypeOK, NoSilentStaleEntry | holds (CI) — #9202 fixed |
| `export-index-removal/K` | as E, with a kill between two steps and no import running | TypeOK, NoSilentStaleEntry | holds (CI) |
| `export-index-removal/E-prefix` | `First = Again = FALSE` (`state orphan`, `export` before #9202: the entries were left) | NoSilentStaleEntry | **violated: #9202**, pre-fix witness |
| `export-index-removal/K-after-prefix` | `First = FALSE` (`destroy` before #9202: the entries went only after the record) | NoSilentStaleEntry | **violated**, pre-fix witness — a kill in between |
| `export-index-removal/E-first-only` | `Again = FALSE` | NoSilentStaleEntry | **violated**, witness — an import scanned the record before it was deleted |
| `export-index-removal/E-rewrite` | `Rewrite = FALSE` | NoSilentStaleEntry | **violated**, witness — the file did not change, so that import's write is accepted |
| `export-index-removal/E-guard` | `Guard = FALSE` | NoSilentStaleEntry | **violated**, witness — that import re-sends its write on the new ETag |
| `export-index-removal/K-overlap` | a kill while an import holds what it read | NoSilentStaleEntry | **violated**, a known limit: `cdkd state orphan` of the stack drops the entry |
| `export-index-region/R` | the fix (`Prefer = "any"`), two imports, either stack name | TypeOK, BindsOwnRegion | holds (CI) — #9249 fixed |
| `export-index-region/R-prefix` | `Prefer = "name"` (#5176: only the entry's own stack name in this region) | BindsOwnRegion | **violated: #9249**, pre-fix witness |
| `export-index-region/R-none-prefix` | `Prefer = "none"` (before #5176) | BindsOwnRegion | **violated**, witness |
| `import-destroy-race/I` | `Check = "serial"`, `SkipListed = FALSE` (main), the consumer record listing the import before the deploy or not, and re-runs of a refused deploy | TypeOK, NoImportOfDestroyedProducer, NoImportOfRetiredExport | holds (CI) — #9203 fixed |
| `import-destroy-race/I-prefix` | `Check = "none"`: the deploy reads nothing after its save (main before #9203) | NoImportOfDestroyedProducer | **violated: #9203**, pre-fix witness |
| `import-destroy-race/I-lock-only` | `Check = "lock"`: the lock read alone | NoImportOfDestroyedProducer | **violated**, witness — the whole destroy ran between the resolution and the save |
| `import-destroy-race/I-concurrent` | `Check = "concurrent"`: both reads issued at once | NoImportOfDestroyedProducer | **violated**, witness — the record read returns before the delete and the lock read after the release |
| `import-destroy-race/I-skip-listed` | `SkipListed = TRUE`: an import the record already lists is not checked | NoImportOfDestroyedProducer | **violated**, witness — a re-run after a refused deploy finds the import listed |
| `import-destroy-race/D` | `Producer = "deploy"`, `Mark = "before-scan"`, `RenewKeepsMark = TRUE` (main): a producer deploy dropping the export, a crash at any point | TypeOK, NoImportOfRetiredExport | holds (CI) — #9308 fixed |
| `import-destroy-race/D-prefix` | `Mark = "none"`: the deploy lock names nothing (main before #9308) | NoImportOfRetiredExport | **violated: #9308**, pre-fix witness |
| `import-destroy-race/D-mark-after` | `Mark = "after-scan"`: the names written after the scan | NoImportOfRetiredExport | **violated**, witness — the consumer reads the lock between the scan and the write |
| `import-destroy-race/D-renew-drops` | `RenewKeepsMark = FALSE`: a renewal rewrites the body without the names | NoImportOfRetiredExport | **violated**, witness — the renewal lands between the scan and the consumer's lock read |
| `import-destroy-race/R-deploy`, `R-destroy` | `RefreshSpec`: after a no-change deploy the producer scan must still see current reads and any prior import whose removal is uncertain. Inlining the value alone must release the producer. | ScanMatchesReads | holds (CI) — #9724 fixed |
| `import-destroy-race/R-prefix` | `UnionSpec`: only added reads trigger a refresh and even an unrelated save retains the old import | ScanMatchesReads | **violated: #9724**, pre-fix witness |
| `in-run-consumer-order/O` | `Exempt = "ordered"`, `Hold = "runsAfter"` (main), every edge x import x nested case | TypeOK, NoStaleImport, NoNeedlessRefusal, NoDanglingImport | holds (CI) — #9250, #9496 fixed |
| `in-run-consumer-order/O-hold-prefix` | `Hold = "rootImports"`: the hold reads root templates only | NoDanglingImport | **violated: #9496**, witness — the consumer fails after the producer deleted what its nested stack still names |
| `in-run-consumer-order/O-prefix` | `Exempt = "inRun"`: every consumer of the run exempt (main before #9250) | NoStaleImport | **violated: #9250**, pre-fix witness — with no edge the consumer resolves the old value before the producer's check passes it |
| `nested-cleanup-order/O` | `Order = "place"` (main), every choice of nested rows and dependencies among 4 | TypeOK, NothingKept, ChildFirstOtherwise, Finishes | holds (CI) — #9633 fixed |
| `nested-cleanup-order/O-prefix` | `Order = "childFirst"`: every nested cleanup before the stack's own deletes (main before #9633) | NothingKept | **violated: #9633**, pre-fix witness — a nested stack's resource is deleted while the parent's old user is live |
| `lattice-target-drain/D` | `SettleBy = "states"`, `WaitDrain = TRUE` (main), 4 updates that take one target off or declare it again, then a delete; a drain ends at any moment | TypeOK, AppliedIsTrue, NoFalseNoop, NoStuckDelete | holds (CI) — #9083 fixed |
| `lattice-target-drain/D-prefix` | `SettleBy = "list"`: the Cloud Control list alone decides (main before #9083) | AppliedIsTrue | **violated: #9083**, a target declared again is reported applied and never registered |
| `lattice-target-drain/D-prefix-noop` | as D-prefix | NoFalseNoop | **violated: #9083**, a target taken off is reported not applied |
| `lattice-target-drain/D-prefix-draining` | `SettleBy = "draining"`: only a target read DRAINING is registered again | AppliedIsTrue | **violated**: the drain ends between the update and the read |
| `throttled-destroy/D` | 4 deletes, AWS admits one a round, 2 refusal retries, 4 throttle rounds, a Ctrl-C at any moment; `OwnBudget = TRUE`, `HearsInterrupt = TRUE` (main) | TypeOK, NoThrottledOut, NoSendAfterInterrupt | holds (CI) — #9576 fixed |
| `throttled-destroy/D-prefix` | as D with `OwnBudget = FALSE` (main before #9576: a throttle spends a refusal retry) | NoThrottledOut | **violated: #9576**, pre-fix witness |
| `throttled-destroy/L` | as D with `OwnBudget = FALSE`, `InLine = TRUE` (Lambda permissions on main) | TypeOK, NoThrottledOut, NoSendAfterInterrupt | holds (CI) — #9612 fixed; its pre-fix witness is D-prefix |
| `throttled-destroy/D-deaf` | as D with `HearsInterrupt = FALSE` | NoSendAfterInterrupt | violated: why the longer wait listens for Ctrl-C |
| `pending-id-add/P` | `WaitFirst = TRUE` (main), with and without `--no-wait`, up to 4 updates | TypeOK, RecordIsLive | holds (CI) — #9372 fixed |
| `pending-id-add/P-prefix` | `WaitFirst = FALSE` (main before #9372) | RecordIsLive | **violated: #9372**, pre-fix witness |
| `force-quit-update/Q` | `Noted = TRUE`, `Waits = TRUE` (main), a deploy or a rollback next; the interrupted update ends at any time, applied or not | TypeOK, SuccessIsDeployed, NeverRefused | holds (CI) — #9940 fixed |
| `fsx-route-ownership/F` | Recorded ownership and settled retries | OmissionKeepsRoutes, UnrelatedSurvives, RetryConverges, RollbackRestores, UnknownBlocks, SiblingSettles, DefaultsAllowRetry, RefusedSurvives, AdoptionRestores, MaskedBlocks, JournalProtected, TagKeepsSibling, DefaultCaptured, DeclaredBaseline, AcceptedSurvives, AttemptReconciled, RefreshedRetry, AcceptanceSettles, ForwardAbsence, OnlySent, DeniedPreserves, UnknownResends | holds (CI) — #9925 fixed |
| `fsx-route-ownership/F-pending-prefix` | Discard an accepted association when retrying a revert | AcceptedSurvives | **violated: #9925** |
| `fsx-route-ownership/F-removal-prefix` | Forget an accepted removal while restoring only maintenance | AcceptedSurvives | **violated: #9925** |
| `fsx-route-ownership/F-retry-removal-prefix` | Forget an accepted removal on a second maintenance revert | AcceptedSurvives | **violated: #9925** |
| `fsx-route-ownership/F-attempt-prefix` | Keep the accepted attempted route B after restoring A | AttemptReconciled | **violated: #9925** |
| `fsx-route-ownership/F-refresh-prefix` | Treat a read of an interrupted revert as acceptance of a missing route | RefreshedRetry | **violated: #9925** |
| `fsx-route-ownership/F-unknown-write-prefix` | Mistake an unconfirmed prior write for outside drift | UnknownResends | **violated: #9925** |
| `fsx-route-ownership/F-mixed-prefix` | Roll back throughput after a mixed request was refused | DeniedPreserves | **violated: #9925** |
| `fsx-route-ownership/F-denied-prefix` | Forget an accepted removal when a rejected update drops the same ID | DeniedPreserves | **violated: #9925** |
| `fsx-route-ownership/F-absent-prefix` | Lose an accepted absence after adding another association | ForwardAbsence | **violated: #9925** |
| `fsx-route-ownership/F-throughput-prefix` | Undo external throughput drift on a route-only failure | OnlySent | **violated: #9925** |
| `fsx-route-ownership/F-confirm-prefix` | Compare a maintenance update with a route whose removal was accepted | AcceptanceSettles | **violated: #9925** |
| `fsx-route-ownership/F-accept-prefix` | Discard an outside association accepted before rollback | AcceptedSurvives | **violated: #9925** |
| `fsx-route-ownership/F-declare-prefix` | Take an outside addition as a default after an explicit list | DeclaredBaseline | **violated: #9925** |
| `fsx-route-ownership/F-capture-prefix` | Treat a missing first observation as an empty baseline for the AWS default route | DefaultCaptured | **violated: #9925** |
| `fsx-route-ownership/F-readopt-prefix` | Adopt a new route as preexisting on a tag retry | AdoptionRestores | **violated: #9925** |
| `fsx-route-ownership/F-tag-prefix` | Restore a maintenance setting after a tag-only failure | TagKeepsSibling | **violated: #9925** |
| `fsx-route-ownership/F-lag-prefix` | Trust a lagging read when only the journal records acceptance | RetryConverges | **violated: #9925** |
| `fsx-route-ownership/F-refused-prefix` | Claim an operator addition after a refused write | RefusedSurvives | **violated: #9925** |
| `fsx-route-ownership/F-adopt-prefix` | Refuse to undo the sibling update during adoption | AdoptionRestores | **violated: #9925** |
| `fsx-route-ownership/F-masked-prefix` | Trust an unresolved or re-resolved current association | MaskedBlocks | **violated: #9925** |
| `fsx-route-ownership/F-journal-prefix` | Allow an old reader to lose the only saved association | JournalProtected | **violated: #9925** |
| `fsx-route-ownership/F-default-prefix` | Treat the AWS-assigned IP range as a removed declaration after rollback | DefaultsAllowRetry | **violated: #9925** |
| `fsx-route-ownership/F-retention-prefix` | Compare disabled OpenZFS retention literally after rollback | SiblingSettles | **violated: #9925** |
| `fsx-route-ownership/F-prefix` | Treat omission as a clear | OmissionKeepsRoutes | **violated: #9925** |
| `fsx-route-ownership/F-guess-prefix` | Infer ownership from a legacy observation | UnknownBlocks | **violated: #9925** |
| `fsx-route-ownership/F-outside-prefix` | Take all live associations on retry | UnrelatedSurvives | **violated: #9925** |
| `fsx-route-ownership/F-stale-prefix` | Reuse the managed set from before a failed update | RetryConverges | **violated: #9925** |
| `fsx-route-ownership/F-capacity-prefix` | Restore the routes while keeping a late throughput increase | RollbackRestores | **violated: #9925** |
| `fsx-route-ownership/F-late-prefix` | Finish rollback before the accepted update applies | RollbackRestores | **violated: #9925** |
| `fsx-route-ownership/F-accepted-prefix` | Miss an accepted addition when a wait fails | RollbackRestores | **violated: #9925** |
| `fsx-route-ownership/F-undo-prefix` | Ignore the earlier revert target when undoing a retry | RollbackRestores | **violated: #9925** |
| `fsx-route-ownership/F-retry-prefix` | Lose the interrupted revert target after a further failure | RetryConverges | **violated: #9925** |
| `fsx-route-ownership/F-pop-prefix` | Drop the proof of a newer rollback before retrying the older one | RetryConverges | **violated: #9925** |
| `fsx-route-ownership/F-revert-prefix` | Forget the routes a rollback could have restored | RetryConverges | **violated: #9925** |
| `fsx-route-ownership/F-rollback-prefix` | Forget the omitted list on rollback | RollbackRestores | **violated: #9925** |
| `force-quit-update/Q-note-prefix` | `Noted = FALSE` (main before #9940) | SuccessIsDeployed | **violated: #9940**, pre-fix witness |
| `force-quit-update/Q-wait-prefix` | `Waits = FALSE` (main before #9940) | NeverRefused | **violated: #9940**, pre-fix witness |
| `busy-call/B` | `Budget = 5` re-sends (main: `SETTLE_RESENDS`), each after the stream reads settled; a read ahead of AWS by one tick, one more switch started meanwhile | TypeOK, BusyNeverFails | holds (CI) — #9924 fixed |
| `busy-call/B-prefix` | `Budget = 0`: the first refusal is final (main before #9924) | BusyNeverFails | **violated: #9924**, pre-fix witness |
| `busy-call/B-create` | `Reads = FALSE`, `Budget = 5` (`CREATE_CONFLICT_RESEND_DELAYS_MS`, `DELETE_CONFLICT_RETRY`, `DELETE_CONFLICT_RESEND_DELAYS_MS`), the other operation ends within the waits | TypeOK, BusyNeverFails | holds (CI) — #9927, #9994, #10014 fixed |
| `busy-call/B-create-prefix` | `Reads = FALSE`, `Budget = 0` (main before #9927, #9994, #10014) | BusyNeverFails | **violated: #9927, #9994, #10014**, pre-fix witness |
| `busy-call/B-create-long` | the other operation outlasts the waits | BusyNeverFails | **violated**, by design: CloudFormation fails there too |
| `endpoint-change/E` | `Split = TRUE`, `Wait = TRUE` (main), a rollback or a deploy; the previous change ends within the wait or after it; Ctrl-C before the split call or at any poll | TypeOK, OthersRestored, ShortWindowPasses, DeployWhole | holds (CI) — #9367 fixed |
| `endpoint-change/E-prefix` | `Split = FALSE`, `Wait = FALSE`: one call, refused whole (main before #9367) | OthersRestored | **violated: #9367**, pre-fix witness |
| `endpoint-change/E-wait-prefix` | `Split = FALSE`, `Wait = TRUE`: the whole patch is sent again until the wait ends | OthersRestored | **violated**, a partial fix's witness |
| `ledger-entry/E` | `SettleBy = "aws"`, `FindUndeclared = TRUE` (main), 4 deploys | NoUntracked, KeptMeansLeft | holds (CI) — #9145 fixed |
| `ledger-entry/E-prefix`, `E-find-prefix` | main before #9145, and main with `FindUndeclared = FALSE` | KeptMeansLeft | **violated: #9145**, pre-fix witnesses: a destroy keeps the record of a stack with nothing left |
| `ledger-entry/E-replace-prefix` | `SettleBy = "record"`: a success forgets every logical id its record names (main before #9145) | NoUntracked | **violated**: a killed replacement's resource, once the template is put back |
| `ledger-entry/E-id-prefix` | `SettleBy = "id"`: a delete of the logical id's resource forgets the entry | NoUntracked | **violated**, design witness: the entry was a killed replacement's |
| `ledger-entry/E-overwrite-prefix` | `KeepEarlier = FALSE`: a changed create overwrites the killed one's entry (main before #9145) | NoUntracked | **violated**: the killed create's resource |
| `ledger-entry/E-refused-prefix` | `KeepRefused = FALSE`: a destroy drops the ledger although AWS refused its lookup (main before #9145) | NoUntracked | **violated**: a killed replacement's resource |
| `ledger-entry/E-newest-prefix` | `ByNewest = TRUE`: the recorded file system settles the newest entry left, also one a later create superseded | NoUntracked | **violated**, design witness: a killed replacement's file system, one deploy after the next replacement |
| `create-interval/I` | `Spaced = Atomic = TRUE`, `Gap = Minute + Late` (main) | NoRefusedCreate, EveryCreateEnds | holds (CI) — #9027 fixed |
| `create-interval/I-prefix` | `Spaced = FALSE` (main before #9027: every create was sent at once) | NoRefusedCreate | **violated: #9027**, pre-fix witness |
| `create-interval/I-split-prefix` | `Atomic = FALSE` (the send is recorded in a later step than the check) | NoRefusedCreate | **violated**, witness — two waiters take the same minute |
| `create-interval/I-late-prefix` | `Gap = Minute` (no room for a handler that reaches the service late) | NoRefusedCreate | **violated**, witness |
| `create-interval/I-foreign` | `Foreign = TRUE` (the assumption off: another process creates one) | NoRefusedCreate | **violated**, by design: cdkd does not look for it |
| `reverted-version/RV` | `Rule = "proven"` (main), 3 contents, 7 versions | TypeOK, UnmovedReaderKept, KeptReaderSameContent, NewReaderCurrent | holds (CI) — #9140 fixed |
| `reverted-version/RV-prefix` | `Rule = "never"`: no version is known equal to the one the revert made (main before #9140) | UnmovedReaderKept | **violated: #9140**, pre-fix witness |
| `reverted-version/RV-assumed` | `Rule = "assumed"`: every revert is taken for the earlier content | KeptReaderSameContent | **violated**: why the sent content must prove it (`--accept`, then `--revert`) |
| `reverted-version/RV-keep` | `Rule = "keep"`: the record goes on naming the earlier version | NewReaderCurrent | **violated**: a state machine version publishes only from the current revision |
| `reverted-version/RV-rebuilt` | `Rule = "rebuilt"`: an update that makes no version drops the claim too | UnmovedReaderKept | **violated**: a tag edit of the state machine, then the same template again |

**When a fix merges**, model the fixed behavior (a trait constant such as
`StampSuperseded`, or new actions), move its configs from `BUG_CONFIGS` to
`CI_CONFIGS` in `run.sh` so the fix stays fenced, and keep a `-prefix` copy with
the fix switched off in `BUG_CONFIGS` as the counterexample's witness (#7524 is
the worked example).

## Trace validation (lock and journal models)

Model checking proves the model; trace validation checks that the code is a
model of it. Method: Cirstea, Kuppe, Merz et al., "Validating Traces of
Distributed Programs Against TLA+ Specifications" (2024).

1. `tests/unit/state/_conditional-s3.ts` is an in-memory S3 with conditional
   writes (`If-Match` / `If-None-Match` on PutObject and DeleteObject, one
   ETag counter, 412 `PreconditionFailed` / 404 `NoSuchKey` shaped as the SDK
   throws them). Every call on `lock.json` / `state.json` parks at a gate and
   is recorded when applied as `{proc, obj, op, cond, condEtag, outcome, etag,
   exp, existed, t}` — at the S3 boundary, no production-code instrumentation.
2. `tests/unit/state/lock-trace.test.ts` runs two real deploy flows
   (`acquireLockWithRetry`, `getState`, three `persistStateAfterOutputFailure`
   saves, `releaseLock`) and on some seeds a real `forceReleaseLock`. A seeded
   scheduler picks which parked call S3 applies, when the fake clock advances
   (renewal timers, retry sleeps, lease expiry) and which renewals fail with a
   transient 503. 50 seeds; the test asserts the seeds reach an expired-lock
   takeover, a force-unlock of a live lock, a lost renewal, a 412 save whose
   retry re-reads the record, and a refused release. With `CDKD_TLA_TRACE_DIR` it writes each
   trace (`traces/seed-N.ndjson`) and `TraceData.tla`.
3. `lock/CdkdLockTrace.tla` instantiates CdkdLock and consumes one event per
   step, requiring the matching CdkdLock action with the condition the code
   sent and the outcome S3 gave. An unexplained event leaves no successor,
   which TLC reports as a deadlock. Constants in `CdkdLockTrace.cfg` mirror
   the harness (TTL 6000 ms, three saves, `RetryMode = "own"`). Each process
   gets its own bucket NAME (the fake ignores it): `readOwnStateWrite` keeps
   what a process landed in a module-level map keyed by bucket and key, which
   two real processes do not share.

CI (`ci.yml`, job `tla-models`) runs steps 2 and 3 on every PR.

The first run of the check corrected the model, not the code: CdkdLock
stamped a takeover's deadline at its PUT, while `acquire.ts` reads the clock
once per attempt and reuses that body for the PUT after deleting the expired
lock — so a takeover's lease is short by the takeover's own latency. The
model now carries that reading (`stamp`, assumption L2).

**The model and trace check describe main as it is**, including #7523's fix
(#7526): after a 412 the retry re-reads the record only when this process has
landed a write, and overwrites only its own last write. Before the fix the
trace check rejected exactly this behavior (the PR that added it showed a
removed retry being rejected), so a later change to the retry reds it again.

**Journal model.** The same method checks that every run of the journal
crash-consistency harness is a behavior of CdkdJournal. It catches the code
writing state.json, the journal or the ledger, or calling AWS, in a way or an
order the model does not describe. An invariant-based property test passes
such a change.

1. The harness (`_journal-harness.ts`) records each effect at the S3 and
   provider boundary in the model's vocabulary (`JournalEvent`):
   - a command's start (with the deploy's changed set);
   - a write of state.json (the records it holds, or its delete), of the
     journal (each segment's completed ops: logical id, CREATE / UPDATE, pid),
     or of the ledger (the ids it names);
   - a provider create, update or delete (logical id, fs-N as pid N);
   - a refused journal delete, a kill, a command's end.

   The success save carries `final`.

   **Not recorded**, so a new write to them passes:
   - the objects the model does not have, namely `stack-instance.json`,
     `retained.json` and the event store;
   - a segment's `failedOperations` and its other fields;
   - ledger ids outside A and B. The runs declare no other resource.
2. Two runs record traces:
   - `tests/unit/state/journal-trace.test.ts`: 120 deterministic runs (seeds
     7704, 7710 and 7524, 40 command sequences each, kill -9 at random steps)
     over resources A and B;
   - `tests/unit/deployment/journal-mbt.test.ts`: every MBT replay's run.

   With `CDKD_TLA_TRACE_DIR` they write `<dir>/journal/` and
   `<dir>/journal-mbt/`.
3. `journal/CdkdJournalTrace.tla` instantiates CdkdJournal (Res = {"A", "B"})
   and consumes each event with the action it is, the model's state after it
   equal to what the event observed. An event is never left to both an action
   and a stutter (TLC would report the other branch's dead end), and an
   unexplained event is a deadlock.
   - Its header lists each step that consumes no event: the silent `Fail` before
     the failure save, a skipping `RbAct`, and a write that leaves the model's
     abstraction unchanged.
   - Where the code splits one model step in two, either event takes the step
     and the other then leaves the abstraction unchanged: the success settle's
     ledger forget and journal delete, and the destroy's ledger, state and
     journal deletes.
     When a kill or a refused delete leaves the journal after the forget, the
     settle is SettleDelFail, and the journal stays for the next rollback.

`specs/tla/run.sh trace <dir>` fails when any of the three trace sets (lock,
journal, journal-mbt) is missing, and otherwise checks each one. CI runs both
tests and the check in `tla-models`, adding about 10 s.

The first run corrected the model, not the code. CdkdJournal's `SaveState`
wrote every op's record in one step (`st' = mem`). The per-resource save
snapshots the records when it starts and lands later (`saveChain`,
execute.ts#saveStateAfterResource), so an op that completed after the snapshot waits for the
next save. `SaveState` now writes the ops completed up to some op `k` (each
op carries its completion index `n`). The configs' verdicts are unchanged.

Mutations it catches (each restored):
- a segment that drops its UPDATE ops (caught at that journal write);
- an extra state.json save before any op;
- the failure journal write moved before the failure save;
- a skipped ledger let-go after a rollback took a create back.

The journal crash-consistency property test passes all three (no invariant
breaks). MBT catches them too, through its replays.

The segments model is not trace-validated. Its decisions read replay memory
(the moves, which copy a record is), which leaves no trace at the S3 or
provider boundary, so its vocabulary does not map onto the recorded effects
without recording the replay's internal choices. Next step: the DAG model, whose save-chain
harness (`_save-chain-harness.ts`) records the same shape of events.

## Model-based testing (journal, segments, traits, dag)

TLC enumerates interleavings that a random property test reaches only by
luck: an interrupt between two particular steps, a kill before a pop, a
re-run after either. Three times the traits and journal property tests missed
such a shape (#7704's hole, #7746's newer-segment copy, its interrupt and
re-run) that a model config then showed. Model-based testing (MBT) turns the
models' traces into FIXED tests that drive the real code through the same
harnesses the property tests use.

**Generating.** `specs/tla/run.sh mbt <model>` (`journal`, `segments`,
`traits`, or `all`) writes `tests/fixtures/tla-mbt/<model>.json` from two TLC
outputs, through `scripts/tla-mbt.ts`:

- every `-prefix` witness config of the model in `BUG_CONFIGS`: its
  counterexample (TLC `-tool`, one worker, so BFS gives the same shortest
  trace every run) becomes a regression trace that the CURRENT code must pass;
- the state graph of one CI config (`-dump dot,actionlabels`: journal/P5,
  segments/S-7746, traits/R-7632, whose `LateArm = TRUE` adds the rbLate arm). Every step label, and every pair of
  consecutive labels, is a coverage target. The shortest path from an initial
  state that ends in each target is a candidate, and a greedy set cover keeps
  the fewest candidates that cover every target. States are renumbered by
  their text, so the output depends on the graph alone. It is a sample, not
  every path (those are unbounded once a re-run follows a crash): TLC already
  checks the invariants in every reachable state, and what MBT adds is that
  the code moves the way the model does, which each step and each pair of
  steps shows once.

TLC 1.7.4 (the pinned version) has no `-dumpTrace json`. The script parses
TLC's printed values: a record or a function over model values becomes an
object, a sequence an array, a set a sorted array. A label is the action name,
refined where one action hides what a step did: the journal's `RbAct` (acted
or skipped) and `Create` (new, or handed back by its ledger token), and the
traits model's single `Step` (`Step:<phase>:<op>:<resource>:<outcome>`, plus
the Init's arm). The traces are committed. CI's `tla-models` job runs
`run.sh mbt all check`, and a model change that moves them fails there until
they are regenerated. The unit suite only checks that each file parses and
names known labels (`tests/unit/scripts/tla-mbt-fixtures.test.ts`).

**Mapping to the code.** The core check is that the CODE TOOK THE TRACE'S
PATH, not only that its end state holds the invariants. Each model's mapper
fails a trace on a label it does not know, on a step the code does not take,
and on a state that differs from the model's. A label with no harness step of
its own is mapped explicitly, with the reason (`VOCABULARY` in
`tests/unit/deployment/_mbt.ts`).

Some model behaviors the code cannot take, because of its own fixed order,
are filtered out where the generator draws the coverage sample (`FILTERS` in
`scripts/tla-mbt.ts`):

- `destroy-tokens-last`: a destroy settles ledger-only creates after its
  record's rows.
- `destroy-saves-first`: a destroy flushes its incremental saves before it
  settles ledger-only creates or ends.
- `destroy-save-whole`: a destroy's save drops every row whose delete
  returned; a save dropping fewer reaches a state the sample keeps.

Each target that only filtered behaviors reach is written to
`targets.unrealizable` with its rule, and the rule's reason is in
`targets.rules`. The journal harness has no limitation of its own here
(#7759). A deploy runs every op at once, and a hold releases each state.json,
journal and ledger write, and each provider call, at the model's step. So a
save can land after the next op, and an intent can be written ahead of
another op's create, as the real code's trailing, non-awaited
`saveStateAfterResource` and its concurrency allow. A destroy runs under the
same hold, its provider deletes included, so a save can land between two
deletes. A `DsKeep` with nothing live refuses deleteState's next delete. A
deploy that fails with several
intents written and none created fails every one of those ops (`alsoFail`):
the executor drains each in-flight op before it rejects.

- `journal-mbt.test.ts`, on the journal crash-consistency harness
  (`tests/unit/state/_journal-harness.ts`).
  - The trace splits into deploy, rollback and destroy commands. A deploy
    changes the model's `todo` and runs every op at once (an op the model
    never starts waits for the failing one). The hold above releases each
    write and call at its model step (`scheduler` in the test), and the op
    that `Fail` picks fails. A `DsKeep` destroy is refused
    the deletes the model did not make. A destroy's delete of a row AWS no
    longer holds is part of the model's `DsSave`, not an AWS call.
  - Every effect label has an anchor: the S3 write or fake AWS call it is,
    checked against the state the write left. Anchors must land in the
    model's order. A `Crash` kills the process right after the last one, and
    so does the end of a trace mid-command. An AWS call the model did not make
    is a divergence.
  - After each command, the record, each resource's physical id, the journal
    length, the ledger and the live AWS set must equal the model's. There is
    one tolerance: a destroy may let go of the intent of a create it deleted.
  - One divergence is named and counted (`act-order`): a sampled rollback or
    destroy that makes exactly the model's AWS calls (as a multiset), only in
    another order. The model acts on its ops in any order, while the code's
    plan fixes one. That command is replayed with its effects matched in any
    order (a destroy without its hold), and its state is still compared; any
    other divergence fails the trace. A witness never takes it; in a
    witness's last destroy, the fixed code's own writes go through.
  - `RbAct:absent` and `RbAct:mismatch` are the two skips (the record holds
    no copy, or another one): neither sends anything.
- `segments-mbt.test.ts`, on the traits harness.
  - The Init is the (F) history: two kept segments replacing R0, with R1
    reading it. Each run is one `cdkd rollback`.
  - The code's effects in a run (R0's delete and re-create, R1's update, the
    journal pop) must equal the model's steps' effects. An `Interrupt` fires
    SIGINT right after the last of them.
  - After each run, the number of segments left, whether R1 names R0's
    recorded copy, and whether that copy is live must equal the model's.
- `traits-mbt.test.ts`, on the traits harness. The model's single
  `HeldFromSweep` folds the two parts of `heldFromSweep`
  (plan/failed-ops.ts) into one: the deferred late ops, and each failed
  delete-first replacement whose record still names the deleted copy.
  - The Init (AWS traits, arm, F failing) and the path pick one scenario.
    Every arm is mapped, including rbFail (a create that fails after the
    delete, `mode: 'create'`) and rbLost refused for now (`staleOld`).
  - Each `Step` is then compared with the fake AWS's per-resource log of
    provider calls and their outcomes (ok, retried, failed, refused), in
    order. Repeats of one outcome count as one, because the number of retries
    follows from the clock, not from the path.
  - A behavior that ends before the run does is compared as a prefix: a
    witness at its bug, or a sample cut short.
  - What the harness has no step for is named: an evaluator-only sibling
    conflict (`UNREALIZABLE`), and a history call of the (G) shape (`ignore`).

A witness is checked up to its violating step. `R-7619-prefix` and
`R-7632-prefix` are checked up to their replace phase, because their pre-fix
path sends the delete that the fixed pre-flight refuses first. Each test then
asserts its harness's invariants, the same ones its property test asserts. The
floors are what the model offers: every target label and label pair must be
realized by a trace that took its path, witnesses included, except the named
ones. Labels no provider call stands for are never counted: the Init, a free
AWS tick, and a pre-flight that passes.

- `dag-mbt.test.ts`, on the save-chain harness
  (`_save-chain-harness.ts`), for the DAG model's save-chain tail only
  (#7700). It replays the `dag/S10-prefix` witness and a coverage sample of
  `dag/S10`.
  - Nodes a, b, c are R0, R1 (reads R0) and R2, at concurrency 2. Each
    create's outcome and each save's comes from the trace.
  - The property test's fast-check scheduler is replaced by the trace. Each
    step that is a scheduled point of the code is released in the model's
    order: a create call returning, a `state.json` save landing, the
    force-quit flush's journal write or amend. A SIGINT runs the engine's own
    handler, and a force-quit starts the CLI's flush.
  - After every step, the records in the last saved `state.json` and the ids
    the journal names must equal the model's `persisted` and `journal`.
  - At the model's exit, NoLostLearnedResource must hold. A final save the
    model fails ends its run, so the code's later saves meet the same
    refusal.
  - The sample is drawn from `dag/S10` (`Window = FALSE`) and `dag/S10w`
    (`Window = TRUE`). In S10w, every create's post-create window is the
    harness's held `establishNoEchoEchoFidelity` (create.ts#provisionCreate). A step that
    completes the create releases that window, and a failure after its record
    rejects it.
  - Filters:
    - `same-turn` (code order): a dispatch or save start the code makes in the
      turn that enabled it.
    - `record-at-once` (code order, S10w): a returned create is recorded in
      the same turn (create.ts#provisionCreate).
    - `call-completes-at-once` (MODEL CONFIG, S10 only): completing in the
      call's turn is S10's `Window = FALSE`. The code's awaits there are
      S10w's.
  - Removing the `stateBehind` re-save (execute.ts) fails the witness and
    coverage traces. So does reverting #7525's record read in the flush,
    which fails S10w traces.

**What each technique covers.**

- TLC proves an invariant on the abstraction, over every interleaving within
  its bounds.
- Trace validation (the lock and journal models, above) checks that the
  code's recorded behaviors are behaviors of the model. It catches a recorded
  write or an order the model does not describe, even when no invariant
  breaks; writes to unrecorded objects (above) pass it.
- The property tests drive the real code with random scenarios, beyond any
  model's abstraction, but reach a rare interleaving only by chance.
- MBT drives the real code along the interleavings TLC found or sampled: the
  pre-fix counterexamples as regressions, and a deterministic sample of
  every label and label pair.

**When one technique misses, the next step.** Each of these happened while
building the layers above, and the step in brackets is what closed it. How to
take each step is in [VERIFICATION.md](VERIFICATION.md).

- Which model a rollback bug belongs to:
  - `rollback-order` abstracts the order of one replay's ops over resources
    with edges;
  - `segments` abstracts several kept journal segments and the ids each
    replay restores;
  - `journal` abstracts state.json, the journal and the ledger under kills,
    with no replacement.

  Reproduce a reported bug first as a unit test, and as an integ fixture
  when the AWS behavior matters. Use the harness of the model's PBT, or, for
  `rollback-order` (no shared harness), the plan builder in
  `rollback-replay-order-pbt.test.ts`.
- TLC finds a shape in a model with no MBT (`rollback-order`,
  `observed-restore`, `create-settle`). If its vocabulary maps, add the model
  to `run.sh mbt`. Otherwise pin the counterexample as a deterministic unit
  test, and say so in the PR.
- A new model invariant gets a property-test twin, citing `CdkdX.tla:<line>`.
- A property test finds a bug outside a model's abstraction. Fix the code
  AND extend the model, with a `-prefix` config that violates on the pre-fix
  behavior, then run TLC on the fix itself (TLC found a hole in #7704's first
  fix that the property test passed).
- TLC reaches a shape the property test does not, such as an interrupt at
  one exact step. Replay it through MBT (`run.sh mbt`); never narrow a
  generator to hide it (#7746 hid behind one).
- A mutation survives MBT. The model lacks that shape: extend the model
  (rbLate for `heldFromSweep`, `dag/S10w` for #7525's window) instead of
  calling the shape unreachable. A filter cites the code that makes a
  behavior impossible; a harness limitation is labelled as one and tracked
  (#7759).
- A fake throws what the real code receives: a `ProvisioningError` wrapping
  the AWS error, a Cloud Control error with `ccErrorCode`. A fix that
  classifies AWS errors also gets an integ fixture on real AWS (#7747's
  bare-error fake passed every unit test while the fix never fired in
  production; `rollback-lost-copy-settle` now proves it).
- Every fix is probed by mutation: with it reverted, its property test and
  its MBT traces must both fail.

## Keeping models and code in sync

Trace validation only sees the paths its harness drives. The `tla-sync`
markgate gate (`.markgate.yml`) covers the rest: a branch that changes a file
any model cites (or a model) cannot merge until the `tla-sync` skill
(`.claude/skills/tla-sync/SKILL.md`) reviews the change against the models and
sets the marker. `.claude/hooks/tla-sync-gate.sh` enforces it;
`tests/unit/scripts/tla-sync-scope.test.ts` keeps the gate's scope covering
every cited file, and each cited symbol present in a file its model lists.
