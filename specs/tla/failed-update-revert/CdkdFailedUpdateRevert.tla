----------------------- MODULE CdkdFailedUpdateRevert -----------------------
(* A Cloud Control update whose handler fails part-way (go-to-k/cdkd#8642).
   A handler may make several service calls for one patch: SNS writes one
   subscription attribute per call, and an API Gateway method's handler
   deletes the method and then puts it back.  When a later call fails, AWS
   keeps what the earlier calls did.  The automatic rollback must leave AWS
   at the record, or say truthfully that it did not; a resource is "deleted
   outside cdkd" only when something other than this update removed it.

   Measured (us-east-1): an SNS subscription patch removing FilterPolicy and
   FilterPolicyScope applied the first removal and failed on the second; an
   API Gateway method patch removing AuthorizerId deleted the method and
   failed.  CloudFormation rolls both back (UPDATE_ROLLBACK_COMPLETE, the
   filter and the method read back as before).

   And an `AWS::EC2::Instance` update whose handler stops the instance and
   then fails (go-to-k/cdkd#8707): an `EbsOptimized` removal stopped it and
   failed `No attributes specified` (us-east-1, 2026-12-20, a throwaway Cloud
   Control t3.micro); the automatic revert's update then succeeded without
   starting it, so it stayed `stopped`.  CloudFormation's rollback ended it
   `running`.

   And a handler that REFUSES the patch while validating it (`NotUpdatable`,
   go-to-k/cdkd#8750): a cluster-mode ElastiCache replication group answered
   `Immutable` to its unchanged write-only `NumNodeGroups` re-sent, and kept
   every member (us-east-1, 2026-12-20).  Nothing was applied, so nothing is
   unsettled; a marked key is re-sent by the revert and by every later deploy,
   and the handler refuses it each time.

   And a handler that makes the WHOLE change and then reports a failure
   (go-to-k/cdkd#8945): an `AWS::SageMaker::FeatureGroup` that ever had a TTL
   is updated once more with an empty one after the feature or throughput
   change, and that second call is refused (us-east-1, 2026-12-23).  The read
   shows the change seconds later, and a feature can never be removed.
   CloudFormation completes the update.

   And an update through an SDK PROVIDER that fails after AWS accepted a write
   (go-to-k/cdkd#9326): an `AWS::ECS::Service` update to an image that cannot
   be pulled is accepted by UpdateService and fails in the wait for a steady
   state; the rollback deleted the new task definition and left the service
   on it (us-east-1, 2026-12-25).  CloudFormation puts the service back.

   And a CUSTOM RESOURCE whose handler applied part of an update and reported
   FAILED (go-to-k/cdkd#9329): cdkd never called it again.  A handler the same
   deploy changed fails the revert too, so it is put back first.
   CloudFormation calls the restored handler with the previous properties.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/provisioning/cloud-control/ec2-instance-restart.ts
     src/provisioning/cloud-control/update.ts
     src/provisioning/cloud-control/failed-update-marks.ts
     src/provisioning/cloud-control/feature-group-second-call.ts
     src/provisioning/cloud-control/replication-instance-resend.ts
     src/provisioning/cloud-control/whole-object-resend.ts
     src/provisioning/cloud-control/unapplied-update.ts
     src/deployment/deploy-engine/rollback/unsettled-revert.ts
     src/deployment/rollback-executor/replay-deleted-outside.ts
     src/deployment/deleted-outside-cdkd.ts
     src/deployment/deploy-engine/rollback/settle.ts
     src/deployment/deploy-engine/execute/own-update-marks.ts
     src/provisioning/cloud-control/update-conflict-resend.ts
     src/deployment/deploy-engine/update-in-place/unsettled-marks.ts
     src/utils/accepted-writes.ts
     src/deployment/resent-updates.ts
     src/deployment/rollback-executor/failed-after-completed.ts
     src/deployment/refused-undo.ts
     src/provisioning/cc-moot-removals.ts
     src/provisioning/cloud-control/lone-configuration-resend.ts

   Code map:
     DeleteOutside  someone deletes the resource before the deploy.
     Fail(k)        the deploy's Cloud Control update: the handler applies
                    part of the patch (`partial`), deletes the resource
                    (`delete`), applies nothing (`nothing`), or finds no
                    resource (`notfound`, only when it is gone).  MarkSent
                    (main): update.ts#submit -> markTouchedKeysOnFailure
                    (failed-update-marks.ts#markTouchedKeysOnFailure) marks every key the accepted
                    patch touched unsettled, except on the handler's own
                    NotFound (failed-update-marks.ts#markTouchedKeysOnFailure).  The record keeps
                    its values either way.  `notupdatable`: the handler
                    refuses the patch before any call; RefusalMarksNothing
                    (main, #8750) marks nothing for it (failed-update-marks.ts#handlerRefusedUpdate,
                    handlerRefusedUpdate); before, it marked the patch's keys.

                    SdkRoute: the update runs in an SDK provider, which
                    never deletes the resource it updates.  MarkAccepted
                    (main, #9326): unsettled-marks.ts#acceptedWriteNoter notes
                    the update once the SDK logs an accepted write, or one
                    whose answer was lost
                    (accepted-writes.ts#noteAcceptedCall), and the journal
                    carries it, so the rollback undoes what was sent and the
                    next deploy sends again
                    (resent-updates.ts#updatesToResend), also a property
                    masked on both sides that the journal lists as sent
                    (go-to-k/cdkd#9209, pinned by unit tests).  A provider's
                    own marks of an update a force-quit cut off travel in the
                    journal and return to the record
                    (resent-updates.ts#adoptJournaledMarks); before, only a
                    provider that marked its own keys was reverted.  `uns`
                    stands for that note here.  CustomRoute: a custom
                    resource, noted once its handler was called; the same
                    deploy may have changed the handler.
                    RestoreHandlerFirst (main, #9329): the completed
                    operations put it back before the revert calls it.
                    Not modelled: a nested stack, which notes nothing, and
                    the read and second send after AWS refuses the undo
                    (refused-undo.ts#undoSent, pinned by unit tests).
                    A provider that marks its own keys marks before it sends, so
                    `notfound` kept the marks until MissingMarksNothing
                    (main, #9318): own-update-marks.ts#dropMarksOfMissingResource
                    drops them when AWS reports the resource gone.  Not
                    modelled (pinned by unit tests): the wait for a marked
                    name to settle, which a missing resource never does, and
                    a resource deleted outside cdkd only after Fail, which
                    the op's updatedViaSdk keeps from being re-created.

     ReportApplied  the handler made the whole change and reported a failure;
                    the read does not show it yet (`lag`).
     Land           the service finishes: the read shows it (`lag` ends).
     SettleApplied  SettleSecondCall (main, #8945): feature-group-second-call.ts#settleSecondCallRefusal
                    reads the group until it shows everything sent, then the
                    update succeeds and marks nothing; before, the failure
                    was final (GiveUp).  Not modelled: the wait's bound, after
                    which it is the failure it was (pinned by unit tests),
                    and two actions refused on the first call (`nothing`).
                    The same for a DMS replication instance, whose handler
                    stops waiting before DMS is done (main, #9959):
                    replication-instance-resend.ts#resendWhileInstanceChanges
                    sends the patch again, which waits for DMS.  Not modelled
                    (pinned by a property test): a re-send that DMS refused
                    and the handler reported as a success.

     NextDeploy     the next deploy re-sends every unsettled name.  A name
                    the handler refuses when re-sent fails it again: this
                    run's mark of a refused patch, or an earlier deploy's
                    (`staleRefused`, a record written before the fix) unless
                    DropKeptUnchanged (main, #8750) drops an unchanged key no
                    update applies from the re-send (update-conflict-resend.ts
                    unsettledWithoutNeverApplied, the #8749 table, which now
                    lists the group's NumNodeGroups / NodeGroupConfiguration).
                    `respelled`: AWS stores the key's declared member under
                    other names and refuses it beside them, so the
                    member-by-member re-send of an unsettled object
                    (unapplied-update.ts#resender) is refused.  WholeOnRefusal
                    (main, #9131): whole-object-resend.ts#resendingRefusedObjectsWhole
                    then sends the whole object, as an ordinary update does,
                    in a deploy and in a rollback alike; the mark then clears
                    once the read-back showed the value, under its
                    other name, for the window
                    (#respelledWatch, pinned by unit tests).  Measured on an
                    `AWS::Athena::DataCatalog`'s `Parameters.function`
                    (us-east-1, 2026-12-24).
                    `resend`: the service refuses the re-send itself.  `moot`:
                    the removal of what AWS does not hold becomes an empty
                    request; DropMootRemovals (main, #9591):
                    cc-moot-removals.ts#sendWithoutMootRemovals reads the
                    resource and leaves it out.  Measured on an
                    `AWS::EKS::Nodegroup`'s `Taints`.  `paired`: the service
                    takes one configuration per update and the re-sent value
                    goes beside the change; SendApart (main, #9590):
                    lone-configuration-resend.ts#sendResentValuesApart sends
                    the change, then the value.  Measured on an
                    `AWS::RedshiftServerless::Namespace`'s
                    `AdminUserPassword`, whose send keeps the namespace busy
                    for minutes (both us-east-1, 2026-12-28).
     Rollback       the automatic rollback.  A failed update with this run's
                    marks is reverted (unsettled-revert.ts#revertUnsettledFailedUpdates): AWS
                    goes back to the record when the revert works
                    (`revertOk`).  A revert that finds the resource gone:
                    RecreateOwn (main) re-creates it on this run's marks
                    (replay-deleted-outside.ts#goneUnderRecord; a later process reads
                    deleted-outside-cdkd.ts#removedByOwnUpdate), else it
                    is named deleted outside cdkd and dropped.  An op left
                    over is split by the settle (settle.ts#settleJournalAfterCleanRollback,
                    deleted-outside-cdkd.ts#partitionDeletedOutsideCdkd): gone -> named deleted
                    outside cdkd, else kept for `--revert-failed` with the
                    settle line (settle.ts#settleJournalAfterCleanRollback): TruthfulClaim (main) says the
                    failed resource was NOT reverted; before #8642 it said
                    "restored the pre-deploy state".

     RevertFailed   `cdkd rollback --revert-failed` over the kept op, in a
                    later process with no run marks.  JournalOwnMarks (main,
                    #8662): the op carries `ownUpdateMarked`, set from this
                    run's marks (`uns`, a re-marked earlier name included)
                    on every journal write (own-update-marks.ts#stampOwnUpdateMarks; after
                    the rollback it follows the marks left, #syncOwnUpdateMarks, also in
                    the kept segment, #journalOwnUpdateMarks; Restored's uns' = FALSE), and
                    removedByOwnUpdate (deleted-outside-cdkd.ts#removedByOwnUpdate) reads it
                    first.  Before #8662 it re-created a gone resource only
                    when the record named a key the pre-deploy record did
                    not (OwnMarksOnly), which misses a re-marked earlier name
                    (`remarked`); before the review of #8642, on any
                    unsettled key, an earlier deploy's (`stale`) included.

     Stop           part of Fail: the handler stopped a running instance
                    before failing (`stopped`).  RestartFailedStop (main,
                    #8707): ec2-instance-restart.ts#withFailedStopRestarted
                    reads the state before the update (a `running` one only,
                    #withFailedStopRestarted) and, on its failure, starts it again before it
                    rethrows (Restart: restartIfStopped; StartInstances
                    #restartIfStopped); before #8707 nothing did, and the revert does not
                    start it.  Not modelled: an instance not running before
                    the update, an interrupt, an abandoned wait or an expired
                    deadline (left alone), and a refused start (warned with
                    the command) — pinned by unit tests.

   ASSUMPTIONS: one resource, one property that moves; the restart's own
   StartInstances succeeds (a failure is warned with the command, outside the
   model); the record may
   already carry an earlier deploy's unsettled name (`stale`); the deletion outside
   cdkd happens before the deploy, never during it (cdkd holds the stack
   lock, and a deletion racing the handler is indistinguishable from the
   handler's own); a re-create from the record restores the record; the
   journaled flag equals this run's marks once the rollback ends (a late
   mark is rewritten into the kept segment; a lost rewrite is the pre-#8662
   reading, outside the model). *)
EXTENDS Naturals

CONSTANTS MarkSent, RecreateOwn, TruthfulClaim, OwnMarksOnly, JournalOwnMarks,
          RestartFailedStop, RefusalMarksNothing, DropKeptUnchanged, SettleSecondCall,
          WholeOnRefusal, SdkRoute, MarkAccepted, MissingMarksNothing,
          CustomRoute, RestoreHandlerFirst, DropMootRemovals, SendApart

VARIABLES exists, val, uns, stale, remarked, phase, outside, verdict, ok, stopped,
          refused, staleRefused, nextOk, whole, lag, respelled, resend, handler

vars == <<exists, val, uns, stale, remarked, phase, outside, verdict, ok, stopped,
          refused, staleRefused, nextOk, whole, lag, respelled, resend, handler>>

Init ==
  /\ exists = TRUE /\ val = "old" /\ uns = FALSE /\ stale \in BOOLEAN /\ remarked = FALSE
  /\ phase = "idle" /\ outside = FALSE /\ verdict = "none" /\ ok = FALSE /\ stopped = FALSE
  /\ refused = FALSE /\ staleRefused \in BOOLEAN /\ (staleRefused => stale) /\ nextOk = FALSE
  /\ whole = FALSE /\ lag = FALSE /\ respelled \in BOOLEAN
  /\ resend \in {"accepted", "moot", "paired"}
  /\ handler \in (IF CustomRoute THEN {"old", "new"} ELSE {"old"})

DeleteOutside ==
  /\ phase = "idle" /\ exists
  /\ exists' = FALSE /\ outside' = TRUE
  /\ UNCHANGED <<val, uns, stale, remarked, phase, verdict, ok, stopped, refused, staleRefused, nextOk, whole, lag, respelled, resend, handler>>

\* `remarked`: this run's marks name only the key the earlier deploy left.
Fail(k) ==
  /\ phase = "idle"
  /\ IF exists THEN k \in {"partial", "delete", "nothing", "notupdatable"} ELSE k = "notfound"
  /\ ~(SdkRoute /\ k = "delete")
  /\ val' = IF k = "partial" THEN "new" ELSE val
  /\ exists' = (exists /\ k # "delete")
  /\ uns' = IF SdkRoute THEN MarkAccepted /\ k = "partial"
            ELSE MarkSent /\ (k = "notfound" => ~MissingMarksNothing) /\ ~(RefusalMarksNothing /\ k = "notupdatable")
  /\ refused' = (k = "notupdatable")
  /\ remarked' \in (IF stale /\ uns' THEN BOOLEAN ELSE {FALSE})
  \* Stop: the handler may have stopped the (live) instance before failing.
  /\ \E stop \in BOOLEAN : stopped' = (stop /\ exists' /\ k \notin {"notfound", "notupdatable"})
  /\ phase' = "failed"
  /\ UNCHANGED <<stale, outside, verdict, ok, staleRefused, nextOk, whole, lag, respelled, resend, handler>>

\* The whole patch is applied, but the handler reports a failure.
ReportApplied ==
  /\ phase = "idle" /\ exists
  /\ phase' = "reported" /\ whole' = TRUE /\ lag' = TRUE
  /\ UNCHANGED <<exists, val, uns, stale, remarked, outside, verdict, ok, stopped, refused, staleRefused, nextOk, respelled, resend, handler>>

Land ==
  /\ lag /\ lag' = FALSE /\ val' = "new"
  /\ UNCHANGED <<exists, uns, stale, remarked, phase, outside, verdict, ok, stopped, refused, staleRefused, nextOk, whole, respelled, resend, handler>>

SettleApplied ==
  /\ phase = "reported" /\ SettleSecondCall /\ val = "new"
  /\ phase' = "succeeded"
  /\ UNCHANGED <<exists, val, uns, stale, remarked, outside, verdict, ok, stopped, refused, staleRefused, nextOk, whole, lag, respelled, resend, handler>>

GiveUp ==
  /\ phase = "reported" /\ ~SettleSecondCall
  /\ phase' = "failed" /\ uns' = MarkSent
  /\ UNCHANGED <<exists, val, stale, remarked, outside, verdict, ok, stopped, refused, staleRefused, nextOk, whole, lag, respelled, resend, handler>>

\* The automatic rollback's evidence that this update removed the resource:
\* this run's marks (main), or any unsettled name on the record (first design).
RunProvenance == uns \/ (~OwnMarksOnly /\ stale)

\* A later `--revert-failed`'s evidence: this run's marks, journaled on the
\* op (main, #8662); else the record's names against the pre-deploy record's
\* (#8642), or any name (first design).
RecordProvenance ==
  IF JournalOwnMarks THEN uns
  ELSE IF OwnMarksOnly THEN uns /\ ~remarked ELSE uns \/ stale

\* The op kept for `--revert-failed`, and the settle line about it.
Kept ==
  /\ verdict' = (IF TruthfulClaim THEN "kept" ELSE "claimed-restored")
  /\ UNCHANGED <<exists, val, uns>>

Outside ==
  /\ verdict' = "outside"
  /\ UNCHANGED <<exists, val, uns>>

Restored ==
  /\ exists' = TRUE /\ val' = "old" /\ uns' = FALSE /\ verdict' = "reverted"

\* `revertOk`: the revert's (or re-create's) own AWS call succeeds.  The
\* automatic revert acts on this run's marks only (unsettled-revert.ts#revertUnsettledFailedUpdates);
\* the settle keeps a gone op unread on them (deleted-outside-cdkd.ts#partitionDeletedOutsideCdkd).
\* Restart (main, #8707): the wrapper starts the instance its failed update
\* stopped before it rethrows, so before the rollback.
Restart ==
  /\ phase = "failed" /\ stopped /\ RestartFailedStop
  /\ stopped' = FALSE
  /\ UNCHANGED <<exists, val, uns, stale, remarked, phase, outside, verdict, ok, refused, staleRefused, nextOk, whole, lag, respelled, resend, handler>>

\* The completed operations' replay puts a custom resource's handler back
\* (failed-after-completed.ts#handlerChanges).
RestoreHandler ==
  /\ phase = "failed" /\ handler = "new"
  /\ handler' = "old"
  /\ UNCHANGED <<exists, val, uns, stale, remarked, phase, outside, verdict, ok, stopped, refused, staleRefused, nextOk, whole, lag, respelled, resend>>

\* A re-send of an unsettled object goes out member by member first (#9131).
\* A re-sent removal of what AWS does not hold is refused as an empty request
\* (#9591), and a re-sent value beside a change as a second one (#9590).
ResendAccepted ==
  /\ WholeOnRefusal \/ ~respelled
  /\ DropMootRemovals \/ resend # "moot" \/ val = "new"
  /\ SendApart \/ resend # "paired"

\* A revert re-sending the refused patch's key is refused again (#8750).
Rollback(revertOk) ==
  /\ phase = "failed" /\ ~(RestartFailedStop /\ stopped) /\ ~lag
  /\ (RestoreHandlerFirst => handler = "old")
  /\ phase' = "rolledBack" /\ ok' = revertOk
  /\ UNCHANGED <<outside, stale, remarked, stopped, refused, staleRefused, nextOk, whole, lag, respelled, resend, handler>>
  /\ IF ~uns
     THEN IF exists \/ RunProvenance THEN Kept ELSE Outside
     ELSE IF exists
     THEN IF revertOk /\ ~refused /\ ~whole /\ ResendAccepted /\ handler = "old" THEN Restored ELSE Kept
     ELSE IF RecreateOwn
     THEN IF revertOk THEN Restored ELSE Kept
     ELSE Outside

\* `cdkd rollback --revert-failed` over a kept op whose resource is gone.
RevertFailed ==
  /\ phase = "rolledBack" /\ verdict \in {"kept", "claimed-restored"} /\ ~exists
  /\ phase' = "revertFailed"
  /\ UNCHANGED <<outside, stale, remarked, ok, stopped, refused, staleRefused, nextOk, whole, lag, respelled, resend, handler>>
  /\ IF RecordProvenance /\ RecreateOwn THEN Restored ELSE Outside

\* The next deploy over a resource still there, re-sending every unsettled name.
NextDeploy ==
  /\ phase = "rolledBack" /\ exists
  /\ phase' = "redeployed"
  /\ nextOk' = ~((uns /\ (refused \/ ~ResendAccepted)) \/ (staleRefused /\ ~DropKeptUnchanged))
  /\ UNCHANGED <<exists, val, uns, stale, remarked, outside, verdict, ok, stopped, refused, staleRefused, whole, lag, respelled, resend, handler>>

Next ==
  \/ DeleteOutside
  \/ \E k \in {"partial", "delete", "nothing", "notfound", "notupdatable"} : Fail(k)
  \/ ReportApplied \/ Land \/ SettleApplied \/ GiveUp
  \/ Restart
  \/ RestoreHandler
  \/ \E r \in BOOLEAN : Rollback(r)
  \/ RevertFailed
  \/ NextDeploy

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ exists \in BOOLEAN /\ val \in {"old", "new"} /\ uns \in BOOLEAN
  /\ stale \in BOOLEAN /\ remarked \in BOOLEAN
  /\ phase \in {"idle", "reported", "succeeded", "failed", "rolledBack", "revertFailed", "redeployed"} /\ outside \in BOOLEAN
  /\ verdict \in {"none", "reverted", "kept", "claimed-restored", "outside"}
  /\ ok \in BOOLEAN /\ stopped \in BOOLEAN
  /\ refused \in BOOLEAN /\ staleRefused \in BOOLEAN /\ nextOk \in BOOLEAN
  /\ whole \in BOOLEAN /\ lag \in BOOLEAN /\ respelled \in BOOLEAN
  /\ resend \in {"accepted", "moot", "paired"}
  /\ handler \in {"old", "new"}

\* What the automatic rollback says is true: "reverted" and "restored the
\* pre-deploy state" only over the record's resource; "deleted outside cdkd"
\* only when something other than this update removed it.
RollbackTruthful ==
  phase = "rolledBack" =>
    /\ (verdict \in {"reverted", "claimed-restored"} => (exists /\ val = "old"))
    /\ (verdict = "outside" => outside)

\* The same for a later `--revert-failed`.  Violated without JournalOwnMarks
\* (#8662: a re-marked earlier name, then a failed automatic re-create): the
\* record alone cannot tell this update's removal from an outside one.
RevertFailedTruthful ==
  phase = "revertFailed" => (verdict = "outside" => outside)

\* CloudFormation parity: a rollback whose AWS calls succeed leaves the
\* resource at the record unless it was deleted outside cdkd.
RevertsOwnFailure ==
  (phase = "rolledBack" /\ ok /\ ~outside) => (exists /\ val = "old")

\* CloudFormation parity (#8707): a failed update that stopped the instance
\* does not leave it stopped once the rollback ends.
RunsAfterFailedUpdate ==
  phase \in {"rolledBack", "revertFailed"} => ~stopped

\* CloudFormation parity (#8750, #9131, #9590, #9591): the next deploy is not failed by a
\* re-send of the key the handler refuses, or refuses member by member.
NextDeployConverges ==
  phase = "redeployed" => nextOk

\* CloudFormation parity (#8945): an update AWS made whole is not a failed one,
\* and it succeeds only once AWS shows it.
AppliedIsNotFailed ==
  /\ whole => phase \in {"reported", "succeeded"}
  /\ phase = "succeeded" => (val = "new" /\ ~uns)

\* A resource deleted outside cdkd is never re-created by a rollback (#6106):
\* an earlier deploy's unsettled name is no evidence this update removed it.
KeepsOutsideDeletion ==
  outside => verdict # "reverted"
=============================================================================
