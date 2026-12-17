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
     src/provisioning/cloud-control/late-apply-settle.ts
     src/deployment/deploy-engine/update-in-place.ts
     src/deployment/rollback-executor/plan/classify.ts
     src/deployment/rollback-executor/replay-revert.ts
     src/deployment/rollback-executor/replay-retry.ts
     src/deployment/rollback-executor/forward-removals.ts
     src/deployment/deploy-engine/update-in-place/pending-removal-readds.ts
     src/deployment/deploy-engine/removal-shown-keys.ts
     src/deployment/unsettled-convergence.ts

   ONE resource R routed through Cloud Control, ONE property P.  AWS holds
   `visible` (what a read returns) and `pending` (an accepted write not yet
   visible; writes apply in order, so a later write replaces it).  The record
   is rec = [val, uns]: the recorded value of P and whether P is in
   `unsettledProperties`.

   CODE MAP (main):
     Update  one Cloud Control `update()` of R, desired d, from the record r:
       - the engine's convergence step (settleUnsettledPrevious,
         unsettled-convergence.ts:129; update-in-place.ts:325,
         replay-retry.ts:90): an unsettled P's previous side becomes what a
         read of AWS returns (unsettled-convergence.ts:191).
       - P is sent when the previous side differs from d, or, Resend = TRUE
         (main), when P is unsettled and the desired side declares it: every
         patch gets an add of it (resender, unapplied-update.ts:209,
         update.ts:258).  The previous side itself is left as it is.
       - the read-back right after the call (update.ts:795) may lag
         (`lagged`).  Detector: P was sent, the read shows the previous
         side's value and not d (a re-send included): the record
         keeps the previous side's value (withPreviousAtPaths,
         unapplied-update.ts:140).  MarkUnsettled = TRUE (main): the result
         names P (`leftUnsettled`, update.ts:894), and the record marks it
         (update-in-place.ts:701, :904; replay-retry.ts:571).
       - an already-unsettled P stays unsettled unless a read after the
         update shows d (unsettledAfterUpdate, unsettled-convergence.ts:346;
         update-in-place.ts:688; the revert's withUnprovenUnsettled).
     Deploy  template t; R changes when t differs from the record or P is
       unsettled.  Outcomes: ok; failRb (a later resource fails, the
       automatic rollback reverts R's completed op); failNoRb (`--no-rollback`:
       the forward record is saved, the journal keeps the pre-deploy record).
     Revert  (replay-revert.ts:796, desired = the restored record, previous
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
     LA-confirm-prefix.cfg (no Confirm; found by the integ on the first fix):
       the forward write is pending, the revert's handler reads the old value,
       writes nothing, and the rollback reports the resource restored; the
       forward value lands after it.

   Assumptions:
     A1  One property: a member path stands for its top-level key (the
         record names top-level keys; a re-send carries the whole key).
     A2  AWS applies accepted writes in order and eventually; a later write
         supersedes a pending one.  No out-of-band change.
     A3  The revert never fails; a failed rollback is out of scope.
     A5  CUpdate's `ok` branch is ASSUMED, not derived from the loop: every
         accepted write lands within the confirmation's stable window (60 s;
         measured 13-43 s), and a failed read never counts as held
         (late-apply-settle.ts, unit-tested branch by branch).  A write
         landing later than the window is outside the model.
     A4  `drift --revert` is outside the model: its update refuses an
         unapplied member (update.ts:884) instead of keeping it.
     A6  DetectRemoval stays FALSE in LA.cfg (main): #7099's detector leaves
         a removal out, as CloudFormation keeps some removed values by design.
         #8493 (revert) and #8509 (deploy) confirm the re-add instead.
         LA-detect-removal-prefix.cfg (ConfirmReadd FALSE) violates
         RecordTruthful: a DEPLOY re-adding P while an earlier deploy's
         removal is still pending is a handler no-op and the removal lands
         after it.
     A7  The restored record holds a snapshot showing P whenever it declares
         P, so the confirmation of a re-add reads a missing P as not held
         (late-apply-settle.ts, showsSent; #8493).

   FORWARD REMOVAL ON THE CLOUD CONTROL ROUTE (#8493).  A forward removal
   whose read-back lags is recorded applied (A6); the rollback's re-add was a
   handler no-op and the removal landed after it.  ConfirmForwardRemoval =
   TRUE (main): a Cloud Control revert names a property the forward update
   removed unsettled (rollback-executor/forward-removals.ts), so it is re-sent
   and confirmed.  LA.cfg holds with it; LA-fwd-prefix.cfg (FALSE) violates
   RollbackRestores.

   REMOVAL ON AN SDK ROUTE (#8453).  The same proof runs after an SDK
   provider's update (S3: `DeleteBucketLifecycle`, an empty notification Put),
   whose read lags the write as the Cloud Control one does.  `Removed` is the
   value a template that omits P sends; `InitUnsettled` lets an earlier
   failed update leave P unsettled with the record behind AWS (the SDK path
   marks names only on a failure, which this model does not run).  An SDK
   route has no lag detector (`Detect`, #7099's, TRUE on the Cloud Control
   route), re-sender or confirmation (`MarkUnsettled`, `Resend`, `Confirm`
   FALSE).  `ProveRemoval` = TRUE (main): a removed
   unsettled P stays unsettled unless the read shows it gone (the provider's
   removal verdict, unsettled-convergence.ts:466); FALSE: main before the fix,
   which skipped a name the template omits.
     SettledShown  right after a deploy's update of an unsettled P (`fresh`;
                   the proof runs only then), a record naming P settled
                   holds what the read showed (the proof's promise).  A
                   rollback's revert is RollbackRestores' business.
     SR.cfg holds it; SR-prefix.cfg (ProveRemoval FALSE) violates it: P
     unsettled, the template removes it, the read still shows the old value,
     and the record says P is removed and settled.

   REMOVAL ON THE CLOUD CONTROL ROUTE (#8464).  The Cloud Control provider
   gives no removal verdict (ProveRemoval FALSE there), its detector and
   re-sender leave a removal out, and #8098's confirmation skipped it too, so a
   removed unsettled P was proven by the call.  ConfirmRemoval = TRUE (main)
   confirms it like any other unsettled name.
     LA.cfg holds with it; LA-removal-prefix.cfg (ConfirmRemoval FALSE)
     violates RecordTruthful: a forward write of P is pending while the read
     already shows P gone (Removed), the template removes P, the patch is
     empty (the record and the read agree), the record says P removed and
     settled, and the pending write lands. *)
EXTENDS Naturals

CONSTANTS Vals, MaxDeploys, MarkUnsettled, Resend, ClassifyGate, Confirm,
          Detect, Removed, InitUnsettled, ProveRemoval, ConfirmRemoval,
          DetectRemoval, ConfirmForwardRemoval, ConfirmReadd

None == "none"
Rec(v, u) == [val |-> v, uns |-> u, obs |-> v]
\* `obs`: the record's snapshot of P, the read-back right after its update.
RecO(v, u, o) == [val |-> v, uns |-> u, obs |-> o]

VARIABLES visible, pending, rec, phase, seg, n, rbGoal, fresh
vars == <<visible, pending, rec, phase, seg, n, rbGoal, fresh>>

\* ------------------------------------------------- one Cloud Control update
\* <<visible', pending', record'>> of an update of desired d from record r
\* (unsettled names u) over AWS state <<vis, pend>>, the read-back lagging or
\* not.  cdkd sends when its previous side differs from d or P is unsettled;
\* the handler then applies the patch to ITS OWN read (vis, which lags a
\* pending write too) and writes only when that changes something.
Update(d, r, u, lagged, vis, pend) ==
  LET settled == IF u THEN vis ELSE r.val                \* the convergence read
      \* The re-sender adds only a name the desired side declares: a removal
      \* is sent only as the generator's `remove` (unapplied-update.ts:209).
      sends == (Resend /\ u /\ d # Removed) \/ settled # d
      writes == sends /\ vis # d                          \* the handler's no-op
      vis1 == IF writes /\ ~lagged THEN d ELSE vis
      pend1 == IF writes /\ lagged THEN d ELSE IF writes THEN None ELSE pend
      read == vis1                                       \* the read-back
      \* Main's detector leaves a removal out (unapplied-update.ts:24);
      \* DetectRemoval = TRUE is assumption A6.
      flagged == Detect /\ (DetectRemoval \/ d # Removed) /\ sends /\ read = settled /\ read # d
      val1 == IF flagged THEN settled ELSE d
      \* #8453: before the fix a removed name was proven by the call.
      uns1 == (MarkUnsettled /\ flagged) \/ (u /\ read # d /\ (ProveRemoval \/ d # Removed))
  IN <<vis1, pend1, RecO(val1, uns1, read)>>

\* Confirm = TRUE (main): an update re-sending an unsettled P (a revert, or the
\* next deploy) is confirmed (confirmLateApplyRevert, late-apply-settle.ts:235;
\* update.ts:136): reads until P has shown d for a window longer than any
\* landing (A5), re-sending after a landing.  It either ends with d held and
\* nothing pending, or reaches its bound: a revert throws and the record keeps
\* P unsettled; a deploy warns and records P unsettled (a value AWS never
\* applies must not fail every later deploy).  A removal (d = Removed) is
\* confirmed only with ConfirmRemoval = TRUE (main, #8464): held once the read
\* shows it gone; before, the confirmation skipped every name the desired side
\* omits (late-apply-settle.ts, confirmableRemovals).
\* <<visible', pending', record', succeeded>>.
CUpdate(d, r, u, lagged, ok, revert, vis, pend) ==
  LET up == Update(d, r, u, lagged, vis, pend) IN
  IF ~(Confirm /\ Resend /\ u /\ (d # Removed \/ ConfirmRemoval)) THEN <<up[1], up[2], up[3], TRUE>>
  ELSE IF ok THEN <<d, None, Rec(d, FALSE), TRUE>>
  ELSE IF revert THEN <<up[1], up[2], [r EXCEPT !.uns = TRUE], FALSE>>
  ELSE <<up[1], up[2], [up[3] EXCEPT !.uns = TRUE], TRUE>>

\* The plan's verdict on the completed op, then the revert:
\* <<visible', pending', record', restored>>.
Revert(prev, cur, lagged, ok, vis, pend) ==
  IF cur.val = prev.val /\ (~ClassifyGate \/ ~cur.uns)
  THEN <<vis, pend, prev, TRUE>>                          \* skip-already-done
  ELSE CUpdate(prev.val, cur,
               cur.uns \/ prev.uns
                 \/ (ConfirmForwardRemoval /\ cur.val = Removed /\ prev.val # Removed),
               lagged, ok, TRUE, vis, pend)

\* ------------------------------------------------- spec
Init ==
  /\ \E v \in Vals : /\ visible = v
                     /\ \/ rec = Rec(v, FALSE)
                        \/ InitUnsettled /\ \E w \in Vals : rec = Rec(w, TRUE)
  /\ pending = None
  /\ phase = "idle"
  /\ seg = Rec(None, FALSE)
  /\ n = 0
  /\ rbGoal = None
  /\ fresh = FALSE

\* #8509 (ConfirmReadd = TRUE, main): a deploy re-adding P the record omits
\* while its snapshot still shows P (a removal whose read-back lagged) names P
\* unsettled, so it is re-sent and confirmed (update-in-place/pending-removal-readds.ts;
\* the snapshot evidence is removal-shown-keys.ts).
Readd(t, r) == ConfirmReadd /\ t # Removed /\ r.val = Removed /\ r.obs # Removed

\* Also after `--no-rollback`: a redeploy supersedes that journal segment.
\* A failed
\* automatic rollback keeps its journal: `cdkd rollback` may follow.
Deploy(t, out, lag1, lag2, ok1, ok2) ==
  /\ n < MaxDeploys
  /\ n' = n + 1
  /\ (t # rec.val \/ rec.uns)
  /\ LET fwd == CUpdate(t, rec, rec.uns \/ Readd(t, rec), lag1, ok1, FALSE, visible, pending)
         rv == Revert(rec, fwd[3], lag2, ok2, fwd[1], fwd[2])
         rb == fwd[4] /\ out = "failRb"
         after == IF rb THEN rv ELSE <<fwd[1], fwd[2], fwd[3], FALSE>>
         restored == rb /\ rv[4]
     IN /\ visible' = after[1] /\ pending' = after[2] /\ rec' = after[3]
        /\ phase' = IF fwd[4] /\ (out = "failNoRb" \/ (rb /\ ~restored)) THEN "noRb" ELSE "idle"
        /\ seg' = IF fwd[4] /\ out # "ok" THEN rec ELSE seg
        /\ rbGoal' = IF restored THEN rec.val ELSE None
        /\ fresh' = (~rb /\ rec.uns)

ManualRollback(lagged, ok) ==
  /\ phase = "noRb"
  /\ LET rv == Revert(seg, rec, lagged, ok, visible, pending) IN
     /\ visible' = rv[1] /\ pending' = rv[2] /\ rec' = rv[3]
     /\ phase' = IF rv[4] THEN "idle" ELSE "noRb"
     /\ rbGoal' = IF rv[4] THEN seg.val ELSE None
  /\ fresh' = FALSE
  /\ UNCHANGED <<seg, n>>

Land ==
  /\ pending # None
  /\ visible' = pending
  /\ pending' = None
  /\ fresh' = FALSE
  /\ UNCHANGED <<rec, phase, seg, n, rbGoal>>

Next ==
  \/ \E t \in Vals, out \in {"ok", "failRb", "failNoRb"}, l1, l2, k1, k2 \in BOOLEAN :
       Deploy(t, out, l1, l2, k1, k2)
  \/ \E l, ok \in BOOLEAN : ManualRollback(l, ok)
  \/ Land

Spec == Init /\ [][Next]_vars

\* ------------------------------------------------- properties
TypeOK ==
  /\ visible \in Vals
  /\ pending \in Vals \cup {None}
  /\ rec.val \in Vals /\ rec.uns \in BOOLEAN /\ rec.obs \in Vals
  /\ rbGoal \in Vals \cup {None}
  /\ fresh \in BOOLEAN

RollbackRestores == (rbGoal # None /\ pending = None) => visible = rbGoal

RecordTruthful == (pending = None /\ ~rec.uns) => visible = rec.val

SettledShown == (fresh /\ ~rec.uns) => visible = rec.val
=============================================================================
