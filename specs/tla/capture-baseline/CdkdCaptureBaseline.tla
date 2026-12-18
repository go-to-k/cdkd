------------------------ MODULE CdkdCaptureBaseline ------------------------
(* The drift baseline a deploy captures right after its own write, and what
   `cdkd drift` may claim about a record that has none (go-to-k/cdkd#8569,
   #8575).

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/provisioning/providers/s3-bucket/read-state.ts
     src/deployment/deploy-engine/observed-capture.ts
     src/deployment/observed-capture-missed.ts
     src/deployment/rollback-executor/replay-observed-refresh.ts
     src/deployment/deploy-engine/create.ts

   Code map:
     Head      read-state.ts:76 a read after own write takes up to
               OWN_WRITE_HEAD_ATTEMPTS HEADs; read-state.ts:109 the last 404
               is RESOURCE_NOT_FOUND
     Confirm   read-state.ts:96 a 404 HEAD is confirmed by one GET
               (ConfirmByGet)
     Miss      observed-capture.ts:205 (not found) and :210 (threw) mark the
               read missed; observed-capture.ts:278 settleOwnWriteRead stamps
               the record (MarkMissed); the rollback replay's re-create takes
               the same stamp (replay-observed-refresh.ts:165, :168)
     Pending   create.ts:446 the record is BUILT with the marker
               (baselinePendingField, PendingMark); the drain replaces it with
               the baseline.  A deploy that fails or is interrupted after the
               write and before the drain (`--no-rollback`, Ctrl-C, a kill
               after a per-resource save) saves the record as built
               (FailBeforeDrain)
     Report    observed-capture-missed.ts:31 captureMissedOf: drift reports a
               marked record with no baseline as not compared (the drift
               command's compare step), never clean

   AWS traits (per run):
     staleHead  the read client's kept-alive connection answers HEAD with 404
                for the bucket for the whole retry window: the us-east-1
                create pre-flight's GetBucketLocation 404 went over it, and
                the bucket was created by another client.  A GET on that
                connection answers for the bucket (measured, us-east-1,
                2026-12-18: 47 HEADs over 20 s all 404; GET 200 in 4 of 4,
                and a HEAD after it 200).
     readFails  any provider's read right after its own write throws or
                answers not-found for another reason (the class): no GET
                helps.
   An out-of-band change to a key the template does not set (`oob`) is
   visible only against a captured baseline. *)
EXTENDS Naturals

\* CanFail: whether a deploy may fail before its drain (FALSE keeps a #8569
\* witness on its own read-miss counterexample).
CONSTANTS Attempts, ConfirmByGet, MarkMissed, PendingMark, CanFail

VARIABLES staleHead, readFails, phase, tries, baseline, marker, oob, report, failed

vars == <<staleHead, readFails, phase, tries, baseline, marker, oob, report, failed>>

Init ==
  /\ staleHead \in BOOLEAN /\ readFails \in BOOLEAN
  /\ phase = "create" /\ tries = 0
  /\ baseline = FALSE /\ marker = FALSE /\ oob = FALSE /\ report = "none"
  /\ failed = FALSE

\* The write, and the record built with the pending marker (#8575).
Create ==
  /\ phase = "create"
  /\ phase' = "capture" /\ marker' = PendingMark
  /\ UNCHANGED <<staleHead, readFails, tries, baseline, oob, report, failed>>

\* One HEAD (plus the GET confirm when it answers 404).
Head ==
  /\ phase = "capture" /\ tries < Attempts
  /\ tries' = tries + 1
  /\ IF readFails THEN UNCHANGED <<baseline, staleHead>>
     ELSE IF ~staleHead THEN baseline' = TRUE /\ UNCHANGED staleHead
     ELSE IF ConfirmByGet THEN baseline' = TRUE /\ staleHead' = FALSE
     ELSE UNCHANGED <<baseline, staleHead>>
  /\ phase' = IF baseline' THEN "saved" ELSE "capture"
  \* The drain installs the baseline and clears the marker.
  /\ marker' = IF baseline' THEN FALSE ELSE marker
  /\ UNCHANGED <<readFails, oob, report, failed>>

\* Every attempt answered 404 / threw: the read is RESOURCE_NOT_FOUND.
GiveUp ==
  /\ phase = "capture" /\ tries = Attempts
  /\ phase' = "saved" /\ marker' = MarkMissed
  /\ UNCHANGED <<staleHead, readFails, tries, baseline, oob, report, failed>>

\* The deploy fails or is interrupted after the write, before the drain: the
\* record is saved as built, whatever the read would have answered.
FailBeforeDrain ==
  /\ CanFail /\ phase = "capture"
  /\ phase' = "saved" /\ failed' = TRUE
  /\ UNCHANGED <<staleHead, readFails, tries, baseline, marker, oob, report>>

OutOfBand ==
  /\ phase = "saved" /\ ~oob
  /\ oob' = TRUE
  /\ UNCHANGED <<staleHead, readFails, phase, tries, baseline, marker, report, failed>>

Drift ==
  /\ phase = "saved"
  /\ report' = IF baseline THEN (IF oob THEN "drifted" ELSE "clean")
               ELSE IF marker THEN "partial"
               ELSE "clean"   \* template-only: an undeclared change is unseen
  /\ phase' = "done"
  /\ UNCHANGED <<staleHead, readFails, tries, baseline, marker, oob, failed>>

Next == Create \/ Head \/ GiveUp \/ FailBeforeDrain \/ OutOfBand \/ Drift

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ phase \in {"create", "capture", "saved", "done"}
  /\ report \in {"none", "clean", "drifted", "partial"}
  /\ tries \in 0..Attempts

\* A clean drift report never hides an out-of-band change.
NoSilentClean == report = "clean" => ~oob
\* A bucket whose only trouble is the stale HEAD gets its baseline (on a
\* deploy that reaches its drain).
StaleHeadBaselined == (phase = "done" /\ ~readFails /\ ~failed) => baseline
=============================================================================
