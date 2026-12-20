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

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/provisioning/cloud-control/ec2-instance-restart.ts
     src/provisioning/cloud-control/update.ts
     src/provisioning/cloud-control/failed-update-marks.ts
     src/deployment/deploy-engine/rollback/unsettled-revert.ts
     src/deployment/rollback-executor/replay-deleted-outside.ts
     src/deployment/deleted-outside-cdkd.ts
     src/deployment/deploy-engine/rollback/settle.ts
     src/deployment/deploy-engine/execute/own-update-marks.ts

   Code map:
     DeleteOutside  someone deletes the resource before the deploy.
     Fail(k)        the deploy's Cloud Control update: the handler applies
                    part of the patch (`partial`), deletes the resource
                    (`delete`), applies nothing (`nothing`), or finds no
                    resource (`notfound`, only when it is gone).  MarkSent
                    (main): update.ts:674 -> markTouchedKeysOnFailure
                    (failed-update-marks.ts:58) marks every key the accepted
                    patch touched unsettled, except on the handler's own
                    NotFound (failed-update-marks.ts:66).  The record keeps
                    its values either way.
     Rollback       the automatic rollback.  A failed update with this run's
                    marks is reverted (unsettled-revert.ts:130, :251): AWS
                    goes back to the record when the revert works
                    (`revertOk`).  A revert that finds the resource gone:
                    RecreateOwn (main) re-creates it on this run's marks
                    (replay-deleted-outside.ts:133; a later process reads
                    removedByOwnUpdate deleted-outside-cdkd.ts:93), else it
                    is named deleted outside cdkd and dropped.  An op left
                    over is split by the settle (settle.ts:384,
                    deleted-outside-cdkd.ts:110): gone -> named deleted
                    outside cdkd, else kept for `--revert-failed` with the
                    settle line (settle.ts:426): TruthfulClaim (main) says the
                    failed resource was NOT reverted; before #8642 it said
                    "restored the pre-deploy state".

     RevertFailed   `cdkd rollback --revert-failed` over the kept op, in a
                    later process with no run marks.  JournalOwnMarks (main,
                    #8662): the op carries `ownUpdateMarked`, set from this
                    run's marks (`uns`, a re-marked earlier name included)
                    on every journal write (own-update-marks.ts:34; after
                    the rollback it follows the marks left, :53, also in
                    the kept segment, :76; Restored's uns' = FALSE), and
                    removedByOwnUpdate (deleted-outside-cdkd.ts:93) reads it
                    first.  Before #8662 it re-created a gone resource only
                    when the record named a key the pre-deploy record did
                    not (OwnMarksOnly), which misses a re-marked earlier name
                    (`remarked`); before the review of #8642, on any
                    unsettled key, an earlier deploy's (`stale`) included.

     Stop           part of Fail: the handler stopped a running instance
                    before failing (`stopped`).  RestartFailedStop (main,
                    #8707): ec2-instance-restart.ts:92 withFailedStopRestarted
                    reads the state before the update (a `running` one only,
                    :107) and, on its failure, starts it again before it
                    rethrows (Restart: restartIfStopped, :118; StartInstances
                    :136); before #8707 nothing did, and the revert does not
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
          RestartFailedStop

VARIABLES exists, val, uns, stale, remarked, phase, outside, verdict, ok, stopped

vars == <<exists, val, uns, stale, remarked, phase, outside, verdict, ok, stopped>>

Init ==
  /\ exists = TRUE /\ val = "old" /\ uns = FALSE /\ stale \in BOOLEAN /\ remarked = FALSE
  /\ phase = "idle" /\ outside = FALSE /\ verdict = "none" /\ ok = FALSE /\ stopped = FALSE

DeleteOutside ==
  /\ phase = "idle" /\ exists
  /\ exists' = FALSE /\ outside' = TRUE
  /\ UNCHANGED <<val, uns, stale, remarked, phase, verdict, ok, stopped>>

\* `remarked`: this run's marks name only the key the earlier deploy left.
Fail(k) ==
  /\ phase = "idle"
  /\ IF exists THEN k \in {"partial", "delete", "nothing"} ELSE k = "notfound"
  /\ val' = IF k = "partial" THEN "new" ELSE val
  /\ exists' = (exists /\ k # "delete")
  /\ uns' = (MarkSent /\ k # "notfound")
  /\ remarked' \in (IF stale /\ uns' THEN BOOLEAN ELSE {FALSE})
  \* Stop: the handler may have stopped the (live) instance before failing.
  /\ \E stop \in BOOLEAN : stopped' = (stop /\ exists' /\ k # "notfound")
  /\ phase' = "failed"
  /\ UNCHANGED <<stale, outside, verdict, ok>>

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
\* automatic revert acts on this run's marks only (unsettled-revert.ts:130);
\* the settle keeps a gone op unread on them (deleted-outside-cdkd.ts:110).
\* Restart (main, #8707): the wrapper starts the instance its failed update
\* stopped before it rethrows, so before the rollback.
Restart ==
  /\ phase = "failed" /\ stopped /\ RestartFailedStop
  /\ stopped' = FALSE
  /\ UNCHANGED <<exists, val, uns, stale, remarked, phase, outside, verdict, ok>>

Rollback(revertOk) ==
  /\ phase = "failed" /\ ~(RestartFailedStop /\ stopped)
  /\ phase' = "rolledBack" /\ ok' = revertOk
  /\ UNCHANGED <<outside, stale, remarked, stopped>>
  /\ IF ~uns
     THEN IF exists \/ RunProvenance THEN Kept ELSE Outside
     ELSE IF exists
     THEN IF revertOk THEN Restored ELSE Kept
     ELSE IF RecreateOwn
     THEN IF revertOk THEN Restored ELSE Kept
     ELSE Outside

\* `cdkd rollback --revert-failed` over a kept op whose resource is gone.
RevertFailed ==
  /\ phase = "rolledBack" /\ verdict \in {"kept", "claimed-restored"} /\ ~exists
  /\ phase' = "revertFailed"
  /\ UNCHANGED <<outside, stale, remarked, ok, stopped>>
  /\ IF RecordProvenance /\ RecreateOwn THEN Restored ELSE Outside

Next ==
  \/ DeleteOutside
  \/ \E k \in {"partial", "delete", "nothing", "notfound"} : Fail(k)
  \/ Restart
  \/ \E r \in BOOLEAN : Rollback(r)
  \/ RevertFailed

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ exists \in BOOLEAN /\ val \in {"old", "new"} /\ uns \in BOOLEAN
  /\ stale \in BOOLEAN /\ remarked \in BOOLEAN
  /\ phase \in {"idle", "failed", "rolledBack", "revertFailed"} /\ outside \in BOOLEAN
  /\ verdict \in {"none", "reverted", "kept", "claimed-restored", "outside"}
  /\ ok \in BOOLEAN /\ stopped \in BOOLEAN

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

\* A resource deleted outside cdkd is never re-created by a rollback (#6106):
\* an earlier deploy's unsettled name is no evidence this update removed it.
KeepsOutsideDeletion ==
  outside => verdict # "reverted"
=============================================================================
