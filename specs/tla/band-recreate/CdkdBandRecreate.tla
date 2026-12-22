------------------------- MODULE CdkdBandRecreate --------------------------
(* An `AWS::CloudWatch::AnomalyDetector` and an `AWS::CloudWatch::Alarm` on
   its metric's ANOMALY_DETECTION_BAND deleted in one pass (a destroy, a
   deploy's removals, the cleanup of replaced copies, a rollback's deletes of
   the resources a failed deploy created), with no recorded edge
   between them: the alarm names the metric, never the detector
   (go-to-k/cdkd#8608).

   AWS trait, measured on real AWS (us-east-1): CloudWatch creates the model
   a band alarm needs when the detector is gone while the alarm exists.
   Detector deleted, alarm deleted 7 s later: a detector for the same
   metric was listed again 16 s after the alarm's delete and stayed.  Alarm
   deleted, detector 6 s later: nothing came back in 6 minutes.  A put and
   delete with no alarm never came back.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/analyzer/anomaly-band-delete-edges.ts
     src/analyzer/implicit-delete-deps.ts
     src/deployment/rollback-executor/plan.ts

   Code map:
     Order          anomaly-band-delete-edges.ts#anomalyBandDeleteEdges, the per-resource kind
                    `anomaly-band-alarm` (implicit-delete-deps.ts#IMPLICIT_DELETE_EDGE_KINDS) that
                    every delete graph reads, a rollback's CREATE deletes
                    included (plan.ts#sortRollbackCreates): a band alarm before each
                    detector deleted with it
     DeleteDetector the detector's delete (DeleteAnomalyDetector)
     DeleteAlarm    the alarm's delete (DeleteAlarms)
     Regrow         CloudWatch, not cdkd: a live band alarm over no
                    detector gets a new, untracked one

   ASSUMPTIONS: the re-creation is armed only while the alarm exists (the
   alarm-first probe); a re-creation armed before the alarm's delete may
   land after it (the detector-first probe), modelled by `armed`.  The
   deletes succeed; a failed one is the delete graph's ordinary failure
   path, not modelled. *)
EXTENDS Naturals

CONSTANTS Order

VARIABLES detector, alarm, armed, sentD, sentA

vars == <<detector, alarm, armed, sentD, sentA>>

Init ==
  /\ detector = "tracked" /\ alarm = "live" /\ armed = FALSE
  /\ sentD = FALSE /\ sentA = FALSE

\* With the fix, the detector waits for the alarm's delete.
DeleteDetector ==
  /\ ~sentD /\ (Order => sentA)
  /\ sentD' = TRUE /\ detector' = "gone"
  /\ UNCHANGED <<alarm, armed, sentA>>

DeleteAlarm ==
  /\ ~sentA
  /\ sentA' = TRUE /\ alarm' = "gone"
  /\ UNCHANGED <<detector, armed, sentD>>

\* CloudWatch notices a band alarm over no detector.
Arm ==
  /\ alarm = "live" /\ detector = "gone" /\ ~armed
  /\ armed' = TRUE
  /\ UNCHANGED <<detector, alarm, sentD, sentA>>

\* ... and creates the model, possibly after the alarm is gone.
Regrow ==
  /\ armed /\ detector = "gone"
  /\ detector' = "untracked" /\ armed' = FALSE
  /\ UNCHANGED <<alarm, sentD, sentA>>

Next == DeleteDetector \/ DeleteAlarm \/ Arm \/ Regrow

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ detector \in {"tracked", "gone", "untracked"}
  /\ alarm \in {"live", "gone"}
  /\ armed \in BOOLEAN /\ sentD \in BOOLEAN /\ sentA \in BOOLEAN

\* Once both deletes are sent, no detector exists and none is on its way:
\* the delete reports what AWS will keep.
NoRegrownDetector ==
  (sentD /\ sentA) => (detector = "gone" /\ ~armed)
=============================================================================
