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
     src/deployment/deploy-engine/observed-capture.ts
     src/deployment/deploy-engine/observed-capture-unapplied.ts
     src/cli/commands/drift/revert-unapplied-mark.ts
     src/cli/commands/drift/revert-deploy-sent.ts
     src/cli/commands/drift/revert-resend-removal.ts
     src/cli/commands/drift/report-json.ts
     src/cli/commands/drift/revert.ts
     src/cli/commands/drift/accept.ts
     src/cli/commands/drift/accept-notes.ts
     src/state/unsettled-properties.ts
     src/state/sent-unshown-keys.ts

   ONE resource R routed through Cloud Control, ONE property P.  AWS holds
   `visible` (what a read returns) and `pending` (an accepted write not yet
   visible; writes apply in order, so a later write replaces it).  The record
   is rec = [val, uns]: the recorded value of P and whether P is in
   `unsettledProperties`.

   CODE MAP (main):
     Update  one Cloud Control `update()` of R, desired d, from the record r:
       - the engine's convergence step (settleUnsettledPrevious,
         unsettled-convergence.ts#settleUnsettledPrevious; update-in-place.ts#updateInPlace,
         replay-retry.ts#updateWithRollbackRetry): an unsettled P's previous side becomes what a
         read of AWS returns (unsettled-convergence.ts#settleUnsettledPrevious).
       - P is sent when the previous side differs from d, or, Resend = TRUE
         (main), when P is unsettled and the desired side declares it: every
         patch gets an add of it, of its declared leaves when the read holds
         members beside them (unapplied-update.ts#resender,
         update.ts#applyUpdateInIdLogScope).  The previous side itself is left as it is.
       - the read-back right after the call (update.ts#applyUpdateInIdLogScope) may lag
         (`lagged`).  Detector: P was sent, the read shows the previous
         side's value and not d (a re-send included): the record
         keeps the previous side's value (withPreviousAtPaths,
         unapplied-update.ts#withPreviousAtPaths), for an unsettled P the record's own
         value rather than the read (recordedPreviousOf,
         unapplied-update.ts#recordedPreviousOf, #8724; a value the record copied from
         an AWS read keeps the read: assumption A8).  MarkUnsettled = TRUE (main): the result
         names P (`leftUnsettled`, update.ts#applyUpdateInIdLogScope), and the record marks it
         (update-in-place.ts#updateInPlace; replay-retry.ts#recordAfterRollbackUpdate).
       - an already-unsettled P stays unsettled unless a read after the
         update shows d (unsettled-convergence.ts#unsettledAfterUpdate;
         update-in-place.ts#updateInPlace; the revert's withUnprovenUnsettled).
     Deploy  template t; R changes when t differs from the record or P is
       unsettled.  Outcomes: ok; failRb (a later resource fails, the
       automatic rollback reverts R's completed op); failNoRb (`--no-rollback`:
       the forward record is saved, the journal keeps the pre-deploy record).
     Revert  (replay-revert.ts#replayRevert, desired = the restored record, previous
       side = the current record, unsettled = either record's names).  The
       plan first skips a record equal to the restored one as already done
       (classify.ts#classifyRollbackOp); ClassifyGate = TRUE (main) keeps a record naming
       unsettled properties in the revert (classify.ts#classifyRollbackOp), whether or not
       the restored record named them too: the forward update re-sent them.
       Not modeled: marks the op's own landed revert left for a masked value
       (`maskedValuesLeft`), which a re-run has no value to send for.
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
         record names top-level keys; a re-send carries the whole key, or
         its declared leaves and the removal of the members the record
         declared and the template dropped, go-to-k/cdkd#8716, #8724).
     A2  AWS applies accepted writes in order and eventually; a later write
         supersedes a pending one.  No out-of-band change.
     A3  The revert never fails; a failed rollback is out of scope.
     A5  CUpdate's `ok` branch is ASSUMED, not derived from the loop: every
         accepted write lands within the confirmation's stable window (60 s;
         measured 13-43 s), and a failed read, or one that lacks what AWS
         must return (#9606), never counts as held
         (late-apply-settle.ts, unit-tested branch by branch).  A write
         landing later than the window is outside the model.
     A4  `drift --revert`'s own update is not modelled: it refuses an
         unapplied member (update.ts#applyUpdateInIdLogScope) instead of keeping it,
         so DriftRevert lands at once (#9108 below).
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
     A8  The record's value of P is a template's, never one copied from an
         AWS read (`awsReadRecordedKeys`: an import or a kept live removal,
         #8724); such a value is replaced by the read as before.
     A9  Under "sent", P's value is unmasked and holds no dynamic reference;
         the revert never refuses a masked or secret-referencing member this
         way, and compares its siblings as P (#9108 residue).  A
         spelling a provider's pair canonicalizer folds, and an ELBv2
         attribute compared per attribute, are `Respell`'s "fold".
     A10 AWS can apply P: a property its service has no update API for
         (cloud-control/never-applied-updates.ts, #9302) is announced and
         recorded settled at the template's value, outside RecordTruthful.
     A11 "Shows d" is equality here.  The confirmation also takes a list whose
         only surplus is scalars AWS filled in as d, where no update since
         AWS last held the record's value named them (attemptsKnown, #9303;
         cloud-control/filled-list-members.ts, tested over its input space).
         On a revert it also takes the exact value the last read before the
         failed deploy showed for d (restoredShownNames, #9672): AWS's own
         spelling of d, so still equality on what AWS holds.
         The capture, a rollback's baseline and the check after a revert also
         take the elements of d in another order (aws-own-order.ts, #9858),
         only where no earlier value of the list held the same elements: a
         read that lags cannot show them, so it is `Respell`'s "fold".  A
         change of the order alone stays "nofold".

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
   marks names on a failure, which this model does not run, and in the drain
   below).  An SDK
   route has no lag detector (`Detect`, #7099's, TRUE on the Cloud Control
   route), re-sender or confirmation (`MarkUnsettled`, `Resend`, `Confirm`
   FALSE).  `ProveRemoval` = TRUE (main): a removed
   unsettled P stays unsettled unless the read shows it gone (the provider's
   removal verdict, unsettled-convergence.ts#keptAfterUpdate); FALSE: main before the fix,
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
     settled, and the pending write lands.

   UNAPPLIED UPDATE ON ANY ROUTE (#8610).  A provider `update()` may report
   success without applying P at all (`Drops`: a member its API has no field
   for, a provider bug); the record holds d and the drain's snapshot the old
   value, so drift compared live against that snapshot and saw nothing.
   DrainMark = TRUE (main): on the success path the drain names P unsettled
   when the update changed P (both sides declared, no removal), the previous
   snapshot held the previous record's value, and the read still shows that
   snapshot and not d (observed-capture.ts#drainObservedCaptures; observed-capture-unapplied.ts#unappliedSentKeys,
   #markUnappliedSentKeys).  A P the provider reports in transition is left unnamed
   (`hide`, observed-capture-unapplied.ts#movingKeys), and either way the snapshot takes d
   (#9094, #holdSentValues).  A dropped write is modelled
   on the success path only: a failure saves no snapshot, so drift compares
   live against the record itself.  DR.cfg (an SDK route, no lag) holds
   RecordTruthful; DR-prefix.cfg (DrainMark FALSE) violates it: the update
   of A to B is dropped and the record says B, settled, while AWS holds A.
   Drops = "changed" drops only a write of a P both records declare; "any"
   also an ADDED P (the previous record omits it).  DrainAdd = TRUE (main):
   the drain names an added P with no calibration step when the previous
   snapshot holds it (AWS's value before the add), the read still shows that
   snapshot and not d (observed-capture-unapplied.ts#isAdded).  Vals
   here stand for numbers and booleans: the drain names an added P only when
   its sent value is one (observed-capture-unapplied.ts#unrespellable,
   #unappliedSentKeys), since AWS may hold an added string, object or list in a spelling the
   comparator does not equate; added keys of those types are outside DrainAdd
   (assumption).  DR-add.cfg
   (Drops = "any") holds RecordTruthful; DR-add-prefix.cfg (DrainAdd FALSE,
   main before the TLC witness) violates it: P absent, the template adds it,
   the write is dropped, and the record says it settled.
   `Lags` = FALSE keeps every read-back current (DR); TRUE elsewhere.

   DRIFT REVERT OF A LATE WRITE (#9108).  `DriftRevertMode` # "none" adds
   `cdkd drift --revert` (DriftRevert): once no write is pending and AWS
   differs from the record's snapshot, it sends the snapshot and clears the
   mark (the revert's convergence), unless it refuses P:
   an unsettled P whose record value the snapshot does not hold (#8610,
   observed-capture-unapplied.ts#unappliedMarkKeys), or, "gate" (main), an
   unsettled P the deploy's update left with the value it replaced
   (`late`: `unsettledReplacedKeys`, written by update-in-place.ts#updateInPlace
   and read by observed-capture-unapplied.ts#unappliedMarkKeys).
   A failed update's mark is no `late` mark, and a rollback's record never
   carries one (its record is rebuilt, replay-retry.ts#recordAfterRollbackUpdate).
     RevertKeepsDeploy  no drift revert sends a value other than the one
                        AWS took from the last deploy whose update of R
                        reported success (`goal`), while AWS holds it.
     RevertKeepsRemoval the same for a deploy that removed P.
   LV.cfg ("gate") holds RevertKeepsDeploy; LV-prefix.cfg ("nogate", main
   before #9108) violates it: a deploy's read lags, the record keeps A, B
   lands, drift reports B and the revert sends A back.
   PartialRevert: a revert of the resource's OTHER keys refuses P and
   rebuilds the record's marks by name (revert-unapplied-mark.ts#withUnappliedMarksKept,
   revert-unapplied-mark.ts#withRevertMarks), keeping P's mark and, in "gate"
   (main), its `late` note (unsettled-properties.ts#withUnsettledReplacedKeysOf).
   `drift --accept`'s rebuild of another key's mark is the same action
   (report-json.ts#settleUnsettled).  LV-partial-prefix.cfg ("dropstamp", main before
   the fix) violates RevertKeepsDeploy: the rebuild drops `late`, and the
   next revert sends A back.  LV-removal.cfg ("gate", main before cases 2-4)
   violates RevertKeepsRemoval: a removal whose read lags is recorded applied
   (A6) over a snapshot that still holds P.
   "sent" (main, #9108 cases 2-4): the revert also refuses P while AWS holds
   the record's value, the value the deploy sent (revert-deploy-sent.ts#deploySentKeys).
   A removed P counts only on the Cloud Control route (`Detect` stands for
   it): there the record names a removal its read still showed
   (`ccRemovalShownKeys`, removal-shown-keys.ts); an SDK route keeps no such
   name, so its lagging removal stays open.  LV-removal-sent.cfg holds both
   properties; LV-sent.cfg (an SDK route, no drain mark: a drain that cannot
   tell the late value from AWS's spelling, #9108 cases 3-4) holds
   RevertKeepsDeploy, and LV-sent-prefix.cfg ("gate") violates it.

   THE WHOLE REVERT GUARD (#9108 residue).  On top of "sent":
     SdkRemovalNote  the SDK route records a removal its read still showed
                     (`sdkRemovalShownKeys`, removal-shown-keys.ts#stampSdkRemovalShownKeys); the
                     Cloud Control route always did (`Detect`).  LV-removal.cfg holds
                     RevertKeepsRemoval on an SDK route; LV-removal-prefix.cfg
                     (FALSE) violates it.
     Respell         AWS holds each value in its own spelling `form[v]`: "fold"
                     (drift's normalization or a provider's pair canonicalizer
                     equates it with the sent value) or "nofold" (nothing does:
                     a KMS alias read back as an ARN).  Drift compares two reads
                     of AWS by value; the guard compares the sent value with AWS's
                     under `EqS`.
     OutOfBandOn     a user changes AWS outside cdkd (`OutOfBand`).
     AcceptOn        `cdkd drift --accept` of P (`DriftAccept`).
     OldBinary       a deploy by a binary predating this change: it stamps no
                     SDK removal and no `sentUnshownKeys`, and either carries the
                     record's fields (a spread) or drops them.
     UnshownMode     the capture names a changed or added P whose read right
                     after did not show the sent value (`unote`:
                     `sentUnshownKeys`, observed-capture-unapplied.ts#markUnappliedSentKeys),
                     cleared by an accept of P and when the write leaves P unchanged
                     (unless the snapshot still is that late read and AWS has moved on,
                     #stillUnshownKeys: chosen-revert's NoteCarried, #9815):
                       "promote" (main where a removal is not sent again,
                         revert-resend-removal.ts; every key before #9781): the revert refuses P and marks it
                         unsettled in its own state write (revert.ts#runRevert,
                         revert-unapplied-mark.ts#promotedKeysOf), so the next
                         deploy sends the template's value again;
                       "resendremoval" (main): "promote", but a noted removal AWS
                         holds a value over is sent AGAIN
                         (revert-resend-removal.ts#noteResentRemovals) and the
                         snapshot stays (#9781);
                       "resend": the revert sends the record's value instead of
                         the stale baseline (rejected: an accept writes only the
                         baseline, and a whole-key send skips the overlay merges);
                       "force": the stamp itself marks P unsettled at capture;
                       "none": no stamp (main before).
   Properties:
     RevertKeepsDeploy / RevertKeepsRemoval  as above, for a deploy by this
                     binary (`goalNew`); an older binary's deploy carries no
                     promise, and a field it kept or dropped must not break the
                     promise for a later deploy by this one (OldBinary configs).
     OobRestorable   after an out-of-band change of P from the value of a deploy
                     that succeeded, the revert sends that value back, or refuses
                     with a mark the next deploy acts on (it sends the template's
                     value); a failed deploy's value is `cdkd rollback`'s business.
     OobRestoresAccepted  the same for a value the user accepted, except a change
                     back to the template's value, which "sent" refuses as the
                     deploy's own (AWS then matches the template).
     RemovalRestorable  a hand change of a P the deploy removed is reverted, not
                     refused (#9781).
     UnsExplained    P is unsettled only by the update machinery or by a
                     revert's refusal: the stamp alone forces no deploy update.
   LV-full-refused.cfg ("promote") holds all but RemovalRestorable;
   LV-full.cfg ("resendremoval") holds RevertKeepsDeploy, RevertKeepsRemoval,
   OobRestorable, RemovalRestorable and UnsExplained; LV-full-refuse-prefix.cfg
   ("promote") violates RemovalRestorable; LV-full-none-prefix.cfg violates
   RevertKeepsDeploy (a value AWS respells beyond drift's normalization);
   LV-full-resend-prefix.cfg and LV-full-force-prefix.cfg are the rejected
   designs (see the README rows for the invariant each violates). *)
EXTENDS Naturals

CONSTANTS Vals, MaxDeploys, MarkUnsettled, Resend, ClassifyGate, Confirm,
          Detect, Removed, InitUnsettled, ProveRemoval, ConfirmRemoval,
          DetectRemoval, ConfirmForwardRemoval, ConfirmReadd,
          DrainMark, Drops, Lags, DrainAdd, DriftRevertMode,
          SdkRemovalNote, Respell, OutOfBandOn, AcceptOn, OldBinary, UnshownMode

None == "none"
Rec(v, u) == [val |-> v, uns |-> u, obs |-> v, late |-> FALSE, rnote |-> FALSE, unote |-> FALSE,
              nobase |-> FALSE]
\* `obs`: the record's snapshot of P, the read-back right after its update.
\* `late`: P is in `unsettledReplacedKeys` (#9108).
\* `rnote`: a removal its read still showed (`ccRemovalShownKeys` / `sdkRemovalShownKeys`).
\* `unote`: P is in `sentUnshownKeys`.
\* `nobase`: no drift baseline (a failure save drains no capture); drift compares the record.
RecO(v, u, o) == [val |-> v, uns |-> u, obs |-> o, late |-> FALSE, rnote |-> FALSE, unote |-> FALSE,
                  nobase |-> FALSE]

Spellings == IF Respell THEN {"exact", "fold", "nofold"} ELSE {"exact"}

VARIABLES visible, pending, rec, phase, seg, n, rbGoal, fresh, goal, undone, undoneRemoval,
          form, goalNew, want, accd, wantAcc, machUns, promoted
vars == <<visible, pending, rec, phase, seg, n, rbGoal, fresh, goal, undone, undoneRemoval,
          form, goalNew, want, accd, wantAcc, machUns, promoted>>
guard == <<form, goalNew, want, accd, wantAcc, machUns, promoted>>

\* The guard's comparison of the sent value with AWS's: equal unless AWS's spelling is "nofold".
EqS(sent, aws) == sent = aws /\ form[aws] # "nofold"

\* ------------------------------------------------- one Cloud Control update
\* <<visible', pending', record'>> of an update of desired d from record r
\* (unsettled names u) over AWS state <<vis, pend>>, the read-back lagging or
\* not.  cdkd sends when its previous side differs from d or P is unsettled;
\* the handler then applies the patch to ITS OWN read (vis, which lags a
\* pending write too) and writes only when that changes something.
\* `stamp`: a deploy's record notes a kept previous value (`late`); a rollback's does not.
Update(d, r, u, lagged, drop, vis, pend, stamp) ==
  LET settled == IF u THEN vis ELSE r.val                \* the convergence read
      \* The re-sender adds only a name the desired side declares: a removal
      \* is sent only as the generator's `remove` (unapplied-update.ts#resender).
      sends == (Resend /\ u /\ d # Removed) \/ settled # d
      writes == sends /\ vis # d                          \* the handler's no-op
      \* #8610: a dropped write reports success and changes nothing.
      vis1 == IF writes /\ ~drop /\ ~lagged THEN d ELSE vis
      pend1 == IF writes /\ ~drop /\ lagged THEN d
               ELSE IF writes /\ ~drop THEN None ELSE pend
      read == vis1                                       \* the read-back
      \* Main's detector leaves a removal out (unapplied-update.ts#collectUnapplied);
      \* DetectRemoval = TRUE is assumption A6.
      flagged == Detect /\ (DetectRemoval \/ d # Removed) /\ sends /\ read = settled /\ read # d
      \* #8724: an unsettled P keeps the record's own value (recordedPreviousOf).
      val1 == IF flagged THEN r.val ELSE d
      \* #8453: before the fix a removed name was proven by the call.
      uns1 == (MarkUnsettled /\ flagged) \/ (u /\ read # d /\ (ProveRemoval \/ d # Removed))
      late1 == stamp /\ MarkUnsettled /\ flagged /\ val1 # d
  IN <<vis1, pend1, [RecO(val1, uns1, read) EXCEPT !.late = late1]>>

\* Confirm = TRUE (main): an update re-sending an unsettled P (a revert, or the
\* next deploy) is confirmed (late-apply-settle.ts#confirmLateApplyRevert;
\* update.ts#update): reads until P has shown d for a window longer than any
\* landing (A5), re-sending after a landing.  It either ends with d held and
\* nothing pending, or reaches its bound: a revert throws and the record keeps
\* P unsettled; a deploy warns and records P unsettled (a value AWS never
\* applies must not fail every later deploy).  A removal (d = Removed) is
\* confirmed only with ConfirmRemoval = TRUE (main, #8464): held once the read
\* shows it gone; before, the confirmation skipped every name the desired side
\* omits (late-apply-settle.ts, confirmableRemovals).  Out of scope: a name AWS
\* never shows gone, which is left out (a kept value, or the read-back name of a
\* declared write-only spelling with no observed value to compare, #9856).
\* <<visible', pending', record', succeeded>>.
\* At the bound a deploy's record notes a kept previous value too
\* (late-apply-settle.ts#confirmLateApplyRevert's `leftUnsettled`).
CUpdate(d, r, u, lagged, drop, ok, revert, vis, pend) ==
  LET up == Update(d, r, u, lagged, drop, vis, pend, ~revert) IN
  IF ~(Confirm /\ Resend /\ u /\ (d # Removed \/ ConfirmRemoval)) THEN <<up[1], up[2], up[3], TRUE>>
  ELSE IF ok THEN <<d, None, Rec(d, FALSE), TRUE>>
  ELSE IF revert THEN <<up[1], up[2], [r EXCEPT !.uns = TRUE], FALSE>>
  ELSE <<up[1], up[2], [up[3] EXCEPT !.uns = TRUE, !.late = (up[3].val # d)], TRUE>>

\* The plan's verdict on the completed op, then the revert:
\* <<visible', pending', record', restored>>.
Revert(prev, cur, lagged, ok, vis, pend) ==
  IF cur.val = prev.val /\ (~ClassifyGate \/ ~cur.uns)
  THEN <<vis, pend, prev, TRUE>>                          \* skip-already-done
  ELSE LET up == CUpdate(prev.val, cur,
                         cur.uns \/ prev.uns
                           \/ (ConfirmForwardRemoval /\ cur.val = Removed /\ prev.val # Removed),
                         lagged, FALSE, ok, TRUE, vis, pend)
       IN <<up[1], up[2], [up[3] EXCEPT !.rnote = prev.rnote, !.unote = prev.unote], up[4]>>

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
  /\ goal = None
  /\ undone = FALSE
  /\ undoneRemoval = FALSE
  /\ form \in {f \in [Vals -> Spellings] : f[Removed] = "exact"}
  /\ goalNew = TRUE
  /\ want = None
  /\ accd = None
  /\ wantAcc = None
  /\ machUns = rec.uns
  /\ promoted = FALSE

\* #8509 (ConfirmReadd = TRUE, main): a deploy re-adding P the record omits
\* while its snapshot still shows P (a removal whose read-back lagged) names P
\* unsettled, so it is re-sent and confirmed (update-in-place/pending-removal-readds.ts;
\* the snapshot evidence is removal-shown-keys.ts).
Readd(t, r) == ConfirmReadd /\ t # Removed /\ r.val = Removed /\ r.obs # Removed

\* Also after `--no-rollback`: a redeploy supersedes that journal segment.
\* A failed
\* automatic rollback keeps its journal: `cdkd rollback` may follow.
\* #8610 (DrainMark = TRUE, main): the success path's drain names P
\* unsettled when the update changed a declared P, the previous snapshot held
\* the previous record's value and the read still shows it, not the new one
\* (unappliedSentKeys' four steps); `hide`: the provider reports P in transition.
\* An added P (r.val = Removed: the previous record omits it) skips the
\* calibration step r.obs = r.val; its previous snapshot holds AWS's value.
Drain(r, f, hide) ==
  IF DrainMark
     /\ f.val # Removed /\ f.val # r.val
     /\ (IF r.val = Removed THEN DrainAdd ELSE r.obs = r.val)
     /\ f.obs = r.obs /\ f.obs # f.val
  THEN [f EXCEPT !.uns = @ \/ ~hide, !.obs = f.val]
  \* #9094: a P still marked keeps the sent value as its snapshot too, but not on
  \* the Cloud Control route (Detect), whose record keeps the replaced value.
  ELSE IF DrainMark /\ ~Detect /\ f.uns /\ f.val # Removed THEN [f EXCEPT !.obs = f.val] ELSE f

\* A dropped write (Drops) only on a deploy that succeeds, never a removal (the
\* drain leaves a removal out, as CloudFormation keeps several removed values);
\* Drops = "changed" also never an addition (the drain needs the previous
\* record to declare P), "any" lets one through (DR-add, the assumption off).
\* The capture's notes on the record a successful deploy leaves (observed-capture.ts#drainObservedCaptures):
\* `old`: an older binary, `carry`: its record spread the earlier notes.
Noted(r, f, read, old, carry) ==
  LET removalShown == f.val = Removed /\ r.val # Removed /\ read # Removed
      unshown == UnshownMode # "none" /\ f.val # Removed /\ f.val # r.val
                 /\ ~EqS(f.val, read) /\ ~f.uns
      kept(b) == carry /\ b
  IN [f EXCEPT
        !.rnote = IF Detect \/ (SdkRemovalNote /\ ~old) THEN removalShown ELSE kept(r.rnote),
        !.unote = IF old THEN kept(r.unote) ELSE unshown,
        !.uns = @ \/ (UnshownMode = "force" /\ ~old /\ unshown)]

Deploy(t, out, lag1, lag2, ok1, ok2, drop, hide, old, carry) ==
  /\ n < MaxDeploys
  /\ n' = n + 1
  /\ (t # rec.val \/ rec.uns)
  /\ drop => (out = "ok" /\ t # Removed /\ (Drops = "any" \/ rec.val # Removed))
  /\ LET fwd == CUpdate(t, rec, rec.uns \/ Readd(t, rec), lag1, drop, ok1 /\ ~drop, FALSE,
                       visible, pending)
         rv == Revert(rec, fwd[3], lag2, ok2, fwd[1], fwd[2])
         rb == fwd[4] /\ out = "failRb"
         \* `hide` only while AWS is still changing P.
         drained == IF out = "ok" THEN Drain(rec, fwd[3], hide /\ fwd[2] # None) ELSE fwd[3]
         \* A failure save drains no capture: the record has no baseline, so drift compares
         \* against the record's own value, and carries no note (the record is rebuilt).
         noted == IF out = "ok" THEN Noted(rec, drained, drained.obs, old, carry)
                  ELSE [drained EXCEPT !.nobase = TRUE, !.rnote = FALSE, !.unote = FALSE]
         after == IF rb THEN rv ELSE <<fwd[1], fwd[2], noted, FALSE>>
         restored == rb /\ rv[4]
     IN /\ visible' = after[1] /\ pending' = after[2] /\ rec' = after[3]
        /\ phase' = IF fwd[4] /\ (out = "failNoRb" \/ (rb /\ ~restored)) THEN "noRb" ELSE "idle"
        /\ seg' = IF fwd[4] /\ out # "ok" THEN rec ELSE seg
        /\ rbGoal' = IF restored THEN rec.val ELSE None
        /\ fresh' = (~rb /\ rec.uns)
        /\ goal' = IF DriftRevertMode # "none" /\ fwd[4] /\ out # "failRb" THEN t ELSE None
        /\ machUns' = (after[3].uns /\ ~(UnshownMode = "force" /\ ~rb /\ noted.unote /\ ~drained.uns))
  /\ goalNew' = ~old
  /\ want' = None /\ accd' = None /\ wantAcc' = None /\ promoted' = FALSE
  /\ UNCHANGED <<undone, undoneRemoval, form>>

ManualRollback(lagged, ok) ==
  /\ phase = "noRb"
  /\ LET rv == Revert(seg, rec, lagged, ok, visible, pending) IN
     /\ visible' = rv[1] /\ pending' = rv[2] /\ rec' = rv[3]
     /\ phase' = IF rv[4] THEN "idle" ELSE "noRb"
     /\ rbGoal' = IF rv[4] THEN seg.val ELSE None
     /\ goal' = IF rv[4] THEN None ELSE goal
     /\ machUns' = rv[3].uns
  /\ fresh' = FALSE
  /\ want' = None /\ accd' = None /\ wantAcc' = None /\ promoted' = FALSE
  /\ UNCHANGED <<seg, n, undone, undoneRemoval, form, goalNew>>

Land ==
  /\ pending # None
  /\ visible' = pending
  /\ pending' = None
  /\ fresh' = FALSE
  /\ want' = None /\ wantAcc' = None
  /\ UNCHANGED <<rec, phase, seg, n, rbGoal, goal, undone, undoneRemoval, form, goalNew, accd,
                 machUns, promoted>>

\* `cdkd drift --revert` of P (#9108): AWS differs from the snapshot.
Base == IF rec.nobase THEN rec.val ELSE rec.obs

HeldRefused ==
  DriftRevertMode = "sent"
  /\ IF rec.val = Removed THEN visible = Removed /\ rec.rnote ELSE EqS(rec.val, visible)

\* A removal its read still showed, once AWS holds another value: the snapshot may hold the value
\* the deploy removed (one AWS holds nothing at is HeldRefused's).
RemovalShownOver == rec.val = Removed /\ rec.rnote /\ visible # Removed

UnshownRefused ==
  \/ UnshownMode \in {"promote", "force"} /\ (rec.unote \/ RemovalShownOver)
  \/ UnshownMode = "resendremoval" /\ rec.unote

ResendsRemoval == UnshownMode = "resendremoval" /\ RemovalShownOver

RevertRefused ==
  \/ rec.uns /\ rec.val # Base
  \/ DriftRevertMode \in {"gate", "dropstamp", "sent"} /\ rec.uns /\ rec.late
  \/ HeldRefused
  \/ UnshownRefused

\* What a revert of P sends.
Sends == IF ResendsRemoval \/ (UnshownMode = "resend" /\ rec.unote) THEN rec.val ELSE Base

DriftRevert ==
  /\ DriftRevertMode # "none"
  /\ pending = None
  /\ visible # Base
  /\ ~RevertRefused
  /\ visible' = Sends
  /\ rec' = [rec EXCEPT !.uns = FALSE, !.late = FALSE, !.nobase = FALSE,
                        !.obs = IF ResendsRemoval THEN @ ELSE Sends]
  /\ LET undoes == goal # None /\ goalNew /\ visible = goal /\ Sends # goal IN
     /\ undone' = (undone \/ (undoes /\ goal # Removed))
     /\ undoneRemoval' = (undoneRemoval \/ (undoes /\ goal = Removed))
  /\ fresh' = FALSE
  /\ want' = None /\ wantAcc' = None /\ machUns' = FALSE /\ promoted' = FALSE
  /\ UNCHANGED <<pending, phase, seg, n, rbGoal, goal, form, goalNew, accd>>

\* A revert refusing an unshown P marks it unsettled in its own state write.
RevertPromote ==
  /\ DriftRevertMode # "none"
  /\ UnshownMode \in {"promote", "resendremoval"}
  /\ pending = None
  /\ visible # Base
  /\ UnshownRefused
  /\ ~rec.uns
  /\ rec' = [rec EXCEPT !.uns = TRUE]
  /\ promoted' = TRUE
  /\ fresh' = FALSE
  /\ UNCHANGED <<visible, pending, phase, seg, n, rbGoal, goal, undone, undoneRemoval, form,
                 goalNew, want, accd, wantAcc, machUns>>

\* A revert of another key (not modelled, A1) while P is refused.
PartialRevert ==
  /\ DriftRevertMode # "none"
  /\ RevertRefused
  /\ rec' = [rec EXCEPT !.late = @ /\ DriftRevertMode # "dropstamp"]
  /\ fresh' = FALSE
  /\ UNCHANGED <<visible, pending, phase, seg, n, rbGoal, goal, undone, undoneRemoval>>
  /\ UNCHANGED guard

\* `cdkd drift --accept` of P: the snapshot takes AWS's value, and its marks and notes go
\* (accept-notes.ts#withoutAcceptedNotes).
DriftAccept ==
  /\ AcceptOn
  /\ visible # Base
  \* Design B ("resend") sends `properties`, which an accept never writes.
  /\ rec' = [rec EXCEPT !.obs = visible, !.uns = FALSE, !.late = FALSE, !.rnote = FALSE,
                        !.unote = @ /\ UnshownMode = "resend", !.nobase = FALSE]
  /\ goal' = None
  /\ accd' = visible
  /\ want' = None /\ wantAcc' = None /\ machUns' = FALSE /\ promoted' = FALSE
  /\ fresh' = FALSE
  /\ UNCHANGED <<visible, pending, phase, seg, n, rbGoal, undone, undoneRemoval, form, goalNew>>

\* A user changes P in AWS outside cdkd; `want`: the deploy's value AWS held just before.
OutOfBand(x) ==
  /\ OutOfBandOn
  /\ x # visible
  /\ visible' = x
  /\ want' = IF want # None THEN want
             ELSE IF pending = None /\ phase = "idle" /\ goalNew /\ goal # None /\ visible = rec.val
                  THEN visible ELSE None
  /\ wantAcc' = IF wantAcc # None THEN wantAcc
                ELSE IF pending = None /\ accd # None /\ visible = accd THEN visible ELSE None
  /\ fresh' = FALSE
  /\ UNCHANGED <<pending, rec, phase, seg, n, rbGoal, goal, undone, undoneRemoval, form, goalNew,
                 accd, machUns, promoted>>

LagSet == IF Lags THEN BOOLEAN ELSE {FALSE}

Next ==
  \/ \E t \in Vals, out \in {"ok", "failRb", "failNoRb"}, l1, l2 \in LagSet,
       k1, k2 \in BOOLEAN, drop \in IF Drops = "none" THEN {FALSE} ELSE BOOLEAN,
       hide \in IF DrainMark /\ Lags THEN BOOLEAN ELSE {FALSE},
       old \in IF OldBinary THEN BOOLEAN ELSE {FALSE}, carry \in IF OldBinary THEN BOOLEAN ELSE {FALSE} :
       Deploy(t, out, l1, l2, k1, k2, drop, hide, old, carry)
  \/ \E l \in LagSet, ok \in BOOLEAN : ManualRollback(l, ok)
  \/ Land
  \/ DriftRevert
  \/ RevertPromote
  \/ PartialRevert
  \/ DriftAccept
  \/ \E x \in Vals : OutOfBand(x)

Spec == Init /\ [][Next]_vars

\* ------------------------------------------------- properties
TypeOK ==
  /\ visible \in Vals
  /\ pending \in Vals \cup {None}
  /\ rec.val \in Vals /\ rec.uns \in BOOLEAN /\ rec.obs \in Vals /\ rec.late \in BOOLEAN
  /\ rec.rnote \in BOOLEAN /\ rec.unote \in BOOLEAN /\ rec.nobase \in BOOLEAN
  /\ want \in Vals \cup {None} /\ accd \in Vals \cup {None} /\ wantAcc \in Vals \cup {None}
  /\ rbGoal \in Vals \cup {None}
  /\ fresh \in BOOLEAN
  /\ goal \in Vals \cup {None}
  /\ undone \in BOOLEAN
  /\ undoneRemoval \in BOOLEAN

RollbackRestores == (rbGoal # None /\ pending = None) => visible = rbGoal

RecordTruthful == (pending = None /\ ~rec.uns) => visible = rec.val

SettledShown == (fresh /\ ~rec.uns) => visible = rec.val

RevertKeepsDeploy == ~undone

RevertKeepsRemoval == ~undoneRemoval

\* After an out-of-band change, drift reports P and the revert puts the value back, or refuses
\* with a mark the next deploy sends again.  A change back to the snapshot is not reported.
Restorable(w, held) ==
  (w # None /\ pending = None /\ visible # w /\ visible # Base)
    => \/ ~RevertRefused /\ Sends = w
       \/ RevertRefused /\ (rec.uns \/ (UnshownMode \in {"promote", "resendremoval"} /\ UnshownRefused))
       \/ held /\ HeldRefused

OobRestorable == Restorable(want, FALSE)

\* #9781: a hand change of a P the last deploy removed is reverted, unless an earlier update left
\* P unsettled.
RemovalRestorable ==
  (want = Removed /\ pending = None /\ visible # Removed /\ visible # Base /\ ~rec.uns)
    => ~RevertRefused /\ Sends = Removed

\* A change back to the template's value after an accept is refused as the deploy's own: AWS then
\* matches the template, and `--accept` records it.
OobRestoresAccepted == Restorable(wantAcc, TRUE)

UnsExplained == rec.uns => (machUns \/ promoted)
=============================================================================
