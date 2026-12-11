---------------------------- MODULE CdkdLateApply ----------------------------
(* A Cloud Control update AWS applies AFTER its read-back (#8098, the
   recurrence of #7099's class): Cloud Control reports SUCCESS, the read
   right after the call still shows the previous value, and the sent value
   lands later (measured: SSM `UpdateMaintenanceWindow`, 13-43 s).  #7099's
   detector keeps the previous value in the record so the next deploy sends
   the change again.  Every later reader that derives what to send from that
   record -- a rollback revert (automatic, and `cdkd rollback` over the saved
   record), and the next deploy -- compared two bags that agree there and sent
   nothing, so the late write won.  This model checks every short sequence of
   deploys, rollbacks and late landings.

   Cited files (each short citation below resolves to one of these; the
   tla-sync gate in .markgate.yml covers every one):
     src/provisioning/cloud-control/update.ts
     src/provisioning/cloud-control/unapplied-update.ts
     src/deployment/deploy-engine/update-in-place.ts
     src/deployment/rollback-executor/plan/classify.ts
     src/deployment/rollback-executor/replay-revert.ts
     src/deployment/rollback-executor/replay-retry.ts
     src/deployment/unsettled-convergence.ts

   ONE resource R routed through Cloud Control, ONE property P.  AWS holds
   `visible` (what a read returns) and `pending` (an accepted write not yet
   visible; writes apply in order, so a later write replaces it).  The record
   is rec = [val, uns]: the recorded value of P and whether P is in
   `unsettledProperties`.

   CODE MAP (main):
     Update  one Cloud Control `update()` of R, desired d, from the record r:
       - the engine's convergence step (settleUnsettledPrevious,
         unsettled-convergence.ts:121; update-in-place.ts:324,
         replay-retry.ts:89): an unsettled P's previous side becomes what a
         read of AWS returns (unsettled-convergence.ts:183).
       - P is sent when the previous side differs from d, or, Resend = TRUE
         (main), when P is unsettled and the desired side declares it: every
         patch gets an add of it (resender, unapplied-update.ts:189,
         update.ts:210).  The previous side itself is left as it is.
       - the read-back right after the call (update.ts:650) may lag
         (`lagged`).  Detector: P was sent, the read shows the previous
         side's value and not d (a re-send included): the record
         keeps the previous side's value (withPreviousAtPaths,
         unapplied-update.ts:140).  MarkUnsettled = TRUE (main): the result
         names P (`leftUnsettled`, update.ts:712), and the record marks it
         (update-in-place.ts:700, :903; replay-retry.ts:568).
       - an already-unsettled P stays unsettled unless a read after the
         update shows d (unsettledAfterUpdate, unsettled-convergence.ts:272;
         update-in-place.ts:687; the revert's withUnprovenUnsettled).
     Deploy  template t; R changes when t differs from the record or P is
       unsettled.  Outcomes: ok; failRb (a later resource fails, the
       automatic rollback reverts R's completed op); failNoRb (`--no-rollback`:
       the forward record is saved, the journal keeps the pre-deploy record).
     Revert  (replay-revert.ts:755, desired = the restored record, previous
       side = the current record, unsettled = either record's names).  The
       plan first skips a record equal to the restored one as already done
       (classify.ts:568); ClassifyGate = TRUE (main) keeps a record naming
       unsettled properties in the revert (classify.ts:561), whether or not
       the restored record named them too: the forward update re-sent them.
     ManualRollback  `cdkd rollback` after failNoRb: the same Revert over the
       saved record.
     Land    AWS makes the pending write visible, at any point.

   PROPERTIES:
     RollbackRestores  once a rollback completed and every accepted write
                       landed (and no deploy ran since), AWS holds the value
                       the rollback restored.
     RecordTruthful    once every accepted write landed, a record that names
                       P settled holds what AWS holds.

   FOUND (#8098; LA.cfg holds with the three switches TRUE):
     LA-prefix.cfg (all FALSE, main before the fix): rec A, deploy B with a
       lagging read (record keeps A), a later resource fails; the revert's
       two bags agree, the plan skips it as already done, B lands --
       RollbackRestores.
     LA-mark-prefix.cfg (MarkUnsettled only): the record names P, but the
       convergence step's own read lags too, so the revert still sends
       nothing -- the read cannot be trusted either; the name must be sent.
     LA-gate-prefix.cfg (no ClassifyGate): the record equals the restored one
       and the plan skips it before any send.
     LA-nomark-prefix.cfg (no MarkUnsettled): nothing names P, so neither the
       re-send nor the gate is reached.

   Assumptions:
     A1  One property: a member path stands for its top-level key (the
         record names top-level keys; a re-send carries the whole key).
     A2  AWS applies accepted writes in order and eventually; a later write
         supersedes a pending one.  No out-of-band change.
     A3  The revert never fails; a failed rollback is out of scope.
     A4  `drift --revert` is outside the model: its update refuses an
         unapplied member (update.ts:694) instead of keeping it. *)
EXTENDS Naturals

CONSTANTS Vals, MaxDeploys, MarkUnsettled, Resend, ClassifyGate

None == "none"
Rec(v, u) == [val |-> v, uns |-> u]

VARIABLES visible, pending, rec, phase, seg, n, rbGoal
vars == <<visible, pending, rec, phase, seg, n, rbGoal>>

\* ------------------------------------------------- one Cloud Control update
\* <<visible', pending', record'>> of an update of desired d from record r
\* (unsettled names u) over AWS state <<vis, pend>>, the read-back lagging or
\* not.
Update(d, r, u, lagged, vis, pend) ==
  LET settled == IF u THEN vis ELSE r.val                \* the convergence read
      sends == (Resend /\ u) \/ settled # d
      vis1 == IF sends /\ ~lagged THEN d ELSE vis
      pend1 == IF sends /\ lagged THEN d ELSE IF sends THEN None ELSE pend
      read == vis1                                       \* the read-back
      flagged == sends /\ read = settled /\ read # d
      val1 == IF flagged THEN settled ELSE d
      uns1 == (MarkUnsettled /\ flagged) \/ (u /\ read # d)
  IN <<vis1, pend1, Rec(val1, uns1)>>

\* The plan's verdict on the completed op, then the revert.
Revert(prev, cur, lagged, vis, pend) ==
  IF cur.val = prev.val /\ (~ClassifyGate \/ ~cur.uns)
  THEN <<vis, pend, prev>>                                \* skip-already-done
  ELSE Update(prev.val, cur, cur.uns \/ prev.uns, lagged, vis, pend)

\* ------------------------------------------------- spec
Init ==
  /\ \E v \in Vals : visible = v /\ rec = Rec(v, FALSE)
  /\ pending = None
  /\ phase = "idle"
  /\ seg = Rec(None, FALSE)
  /\ n = 0
  /\ rbGoal = None

\* Also after `--no-rollback`: a redeploy supersedes that journal segment.
Deploy(t, out, lag1, lag2) ==
  /\ n < MaxDeploys
  /\ n' = n + 1
  /\ (t # rec.val \/ rec.uns)
  /\ LET fwd == Update(t, rec, rec.uns, lag1, visible, pending)
         after == IF out = "failRb" THEN Revert(rec, fwd[3], lag2, fwd[1], fwd[2]) ELSE fwd
     IN /\ visible' = after[1] /\ pending' = after[2] /\ rec' = after[3]
        /\ phase' = IF out = "failNoRb" THEN "noRb" ELSE "idle"
        /\ seg' = IF out = "failNoRb" THEN rec ELSE seg
        /\ rbGoal' = IF out = "failRb" THEN rec.val ELSE None

ManualRollback(lagged) ==
  /\ phase = "noRb"
  /\ LET rv == Revert(seg, rec, lagged, visible, pending) IN
     /\ visible' = rv[1] /\ pending' = rv[2] /\ rec' = rv[3]
  /\ phase' = "idle"
  /\ rbGoal' = seg.val
  /\ UNCHANGED <<seg, n>>

Land ==
  /\ pending # None
  /\ visible' = pending
  /\ pending' = None
  /\ UNCHANGED <<rec, phase, seg, n, rbGoal>>

Next ==
  \/ \E t \in Vals, out \in {"ok", "failRb", "failNoRb"}, l1, l2 \in BOOLEAN :
       Deploy(t, out, l1, l2)
  \/ \E l \in BOOLEAN : ManualRollback(l)
  \/ Land

Spec == Init /\ [][Next]_vars

\* ------------------------------------------------- properties
TypeOK ==
  /\ visible \in Vals
  /\ pending \in Vals \cup {None}
  /\ rec.val \in Vals /\ rec.uns \in BOOLEAN
  /\ rbGoal \in Vals \cup {None}

RollbackRestores == (rbGoal # None /\ pending = None) => visible = rbGoal

RecordTruthful == (pending = None /\ ~rec.uns) => visible = rec.val
=============================================================================
