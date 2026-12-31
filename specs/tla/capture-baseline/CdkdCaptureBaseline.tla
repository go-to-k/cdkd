------------------------ MODULE CdkdCaptureBaseline ------------------------
(* The drift baseline a deploy captures right after its own write, and what
   `cdkd drift` may claim about a record that has none (go-to-k/cdkd#8569,
   #8575), and every later writer that installs a fresh read as the baseline
   while AWS may already disagree with the record's claim (go-to-k/cdkd#8654,
   #8661, #8963, #8969, #8986, #9001, #9060, #9067, #9094, #9141, #9184, #9606, #9789).

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/provisioning/providers/s3-bucket/read-state.ts
     src/deployment/deploy-engine/observed-capture.ts
     src/deployment/deploy-engine/journaled-baseline.ts
     src/deployment/deploy-engine/versioned-baseline.ts
     src/deployment/deploy-engine/earlier-secrets.ts
     src/state/earlier-state-versions.ts
     src/deployment/observed-capture-missed.ts
     src/deployment/rollback-executor/replay-observed-refresh.ts
     src/deployment/rollback-executor/prior-baseline.ts
     src/deployment/deploy-engine/create.ts
     src/deployment/expected-baseline.ts
     src/deployment/unsent-baseline.ts
     src/deployment/mirrored-members.ts
     src/provisioning/repicked-members.ts
     src/deployment/outside-members.ts
     src/deployment/deploy-engine/observed-capture-expected.ts
     src/deployment/deploy-engine/observed-capture-unapplied.ts
     src/deployment/rollback-executor/replay-revert-unapplied.ts
     src/deployment/rollback-executor/replay-masked-baseline.ts
     src/cli/commands/import/observed-capture.ts
     src/provisioning/incomplete-cc-read.ts

   Code map:
     Head      read-state.ts#readCurrentState a read after own write takes up to
               OWN_WRITE_HEAD_ATTEMPTS HEADs; the last 404
               is RESOURCE_NOT_FOUND
     Confirm   read-state.ts#readCurrentState a 404 HEAD is confirmed by one GET
               (ConfirmByGet)
     Miss      deploy-engine/observed-capture.ts#read (not found, or threw) marks the
               read missed; observed-capture-missed.ts#settleOwnWriteRead stamps
               the record (MarkMissed); the rollback replay's re-create takes
               the same stamp (replay-observed-refresh.ts#withRefreshedObservedBaseline)
     Pending   create.ts#provisionCreate the record is BUILT with the marker
               (baselinePendingField, PendingMark); the drain replaces it with
               the baseline.  A deploy that fails or is interrupted after the
               write and before the drain (`--no-rollback`, Ctrl-C, a kill
               after a per-resource save) saves the record as built
               (FailBeforeDrain)
     Report    observed-capture-missed.ts#captureMissedOf: drift reports a
               marked record with no baseline as not compared (the drift
               command's compare step), never clean
     Seed      expected-baseline.ts#baselineHoldingExpected: a fresh read
               becomes the baseline with the record's claim at each
               difference drift reports (SeedExpected).  Its writers:
     Refresh   deploy-engine/observed-capture.ts#drainObservedCaptures the deploy-start refresh of a record
               with no baseline (observed-capture-expected.ts), a NO_CHANGE
               deploy after a missed or failed capture
     Failed    a later deploy updates another key in place and fails, or is
               interrupted, before its drain: the record is saved with the
               marker and no baseline, the earlier one stays in the rollback
               journal (FailedUpdate).  journaled-baseline.ts#journaledBaselines
               hands it to the Refresh, which keeps it as an Update does
               (JournaledKept)
     Killed    the same update by a deploy whose process is killed, which writes
               no journal, or that succeeds though its read missed twice, which
               deletes it (KilledUpdate).  Only an earlier version of the state
               holds the baseline: earlier-state-versions.ts#stateVersionsBefore
               reads them, versioned-baseline.ts#versionedBaselines hands it to
               the Refresh (VersionsKept).  Versions that cannot be read, or do
               not reach that far back, are outside the model
     Update    the same install for the read after an in-place update, at
               the keys it left unchanged (UpdateOther).
     Kept      unsent-baseline.ts#keepUnsent, for the Update and the Revert: a
               key not sent keeps the earlier baseline where drift reports a
               difference, a declared key and an undeclared one that grants
               access alike (UndeclaredKept).  A declared key the earlier baseline
               lacks takes the template's value there
               (uncaptured-keys.ts#declaredKeysNotCaptured), the same claim
               as `baseClaim`.  A list of grants the write did
               send drops a member nothing accounts for
               (outside-members.ts), which has the same effect on `absorbed`
     Moved     mirrored-members.ts#withMirroredMembers, inside Kept: AWS may read one
               value back under a second property, so the write that moved it moves
               the read at a key it did not send too (`mirrored`).  At the members
               the provider or the table of values read twice names, the baseline takes AWS's value where that is
               what the template makes it (MovesFollowed), else drift reports
               cdkd's own write.  An outside change to another value stays `oob`;
               one to the template's own value is accepted, as at any declared key.
               AWS also chooses some members again when a write sends their property
               without them (repicked-members.ts; PicksFollowed).
               #withMirroredEntries does the same where a list names another
               property's entries.  Which members mirror is outside the model
     Import    import/observed-capture.ts#captureObservedForImportedResources a migrated row's deployed
               properties (and a plain row's kept keys, a kept record's
               earlier baseline) against the import's read
     Revert    replay-observed-refresh.ts#withRefreshedObservedBaseline a rollback in-place revert's
               re-read; replay-revert-unapplied.ts#baselineAfterRevert the keys it sent (RevertNotTaken).  A
               declared key the revert did not send keeps the earlier baseline's
               value where AWS holds another (RevertOther, RevertKeepsUntouched)
     Leftover  replay-observed-refresh.ts#withRefreshedObservedBaseline a rollback reverts a deploy that
               added a setting, which AWS keeps (`leftover`).  The refresh either puts the earlier
               value back or keeps it in the baseline (RevertLeaves, LeftoversKept), and so does
               the revert of an older segment after it (RevertOther).  A setting drift does not
               compare is warned about instead, and a later deploy takes AWS's value there as at
               any undeclared key: both are outside the model

     Dropped   prior-baseline.ts#priorBaselineOf: after FailedUpdate the record has no
               baseline, so the revert of a later failed deploy compares with the journaled
               one.  A setting the unfinished deploy dropped is in that one and not in AWS;
               the revert drops it again and must not expect it (DroppedSettled)

     Reset     the baseline holds a value set outside cdkd (`state refresh-observed`), and the
               revert of another key puts AWS back at the template's (RevertResets).  A
               record with a NoEcho value stores no read, so
               replay-masked-baseline.ts#withRevertedPlainKeys takes the keys that are
               back (MaskedSettled); else drift reports the revert itself

     Late      observed-capture-unapplied.ts#markUnappliedSentKeys, and
               replay-revert-unapplied.ts#baselineAfterRevert for a rollback: AWS
               accepts the write of the declared key and applies it after the read
               (`late`).  The read holds the value the write replaced, so the
               baseline takes the one it sent (InFlightSeeded); else drift reports
               the deploy itself once AWS applied it, and --revert undoes it.  A key
               the provider does not know to be moving is marked unsettled too,
               and CdkdLateApply models the mark

     Partial   incomplete-cc-read.ts#keysMissingFromIncompleteRead: Cloud Control answers the
               identifier alone while the service modifies the resource
               (`modifying`).  Such a read is refused (PartialRefused): a capture
               misses, and drift reports the resource as not compared; else the
               absent properties read as removed.  Outside the model: a read that lacks only
               some properties, and a record whose baseline an earlier cdkd took from such
               a read (`state refresh-observed` replaces it)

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
   An out-of-band change to a key the template does not set (`oob`: a grant,
   not a value AWS moves with another one) is visible only against a captured
   baseline, and only until a writer stores a read that holds it (`absorbed`).  A change to a key the record
   DECLARES (`declOob`: AWS no longer holds the record's claim) is visible
   against the template, and against a baseline only while that baseline
   holds the claim (`baseClaim`). *)
EXTENDS Naturals

\* CanFail: whether a deploy may fail before its drain (FALSE keeps a #8569
\* witness on its own read-miss counterexample).
\* RevertKeepsUntouched: a rollback's re-read keeps the earlier baseline at the
\* declared keys the revert did not send (#8963; FALSE is main before it).
\* UndeclaredKept: a re-read after a write of ANOTHER key keeps the earlier
\* baseline at an undeclared key that grants access (#8969; FALSE is main before).
\* SeedExpected: a writer installing a fresh read keeps the claim at each
\* difference (#8661; FALSE is main before it).  Rewriters: whether the later
\* writers run at all (FALSE keeps the #8569 / #8575 witnesses as they were).
\* JournaledKept: a refresh after an unfinished deploy keeps the baseline that
\* deploy's journal holds (#8986; FALSE is main before it).
\* VersionsKept: it keeps the one only an earlier version of the state holds
\* (#9001; FALSE is main before it).
\* MovesFollowed: a key not sent follows AWS at a member that mirrors another key's,
\* where AWS holds what the template makes it (#9060; FALSE is main before it).
\* PicksFollowed: so does it at a member AWS chooses again (#9789; FALSE is main before it).
\* LeftoversKept: whether a revert's re-read keeps the earlier baseline where AWS still
\* holds a setting only an undone deploy declared (#9067): "none" is main before it,
\* "newest" only the revert of that deploy itself, "moved" not where the resource's own
\* update failed or changed route, or the revert itself moved it (#9141), "all" every one.
\* InFlightSeeded: the baseline holds the value sent at a key AWS applies after the
\* read (#9094; FALSE is main before it).
\* MaskedSettled: a revert drops an accepted outside value it reset from the baseline of
\* a record with a NoEcho value too (#9184; FALSE is main before it).
\* PartialRefused: a read that holds the identifier alone is refused, not compared or
\* recorded (#9606; FALSE is main before it).
\* DroppedSettled: a revert does not expect a setting that a deploy after the journaled
\* baseline dropped (#9673; FALSE is main before it).
CONSTANTS Attempts, ConfirmByGet, MarkMissed, PendingMark, CanFail, SeedExpected, Rewriters,
  RevertKeepsUntouched, UndeclaredKept, JournaledKept, VersionsKept, MovesFollowed,
  PicksFollowed, LeftoversKept, InFlightSeeded, MaskedSettled, PartialRefused, DroppedSettled

VARIABLES staleHead, readFails, phase, tries, baseline, marker, oob, report, failed,
  declOob, baseClaim, rewritten, absorbed, journaled, versioned, mirrored, leftover, late, heldOld,
  modifying, hollow

vars == <<staleHead, readFails, phase, tries, baseline, marker, oob, report, failed,
  declOob, baseClaim, rewritten, absorbed, journaled, versioned, mirrored, leftover, late, heldOld,
  modifying, hollow>>

\* `modifying`: which read AWS answers with the identifier alone.  `hollow`: it became the baseline.
PartialSame == UNCHANGED <<modifying, hollow>>
LateSame == UNCHANGED <<late, heldOld>> /\ PartialSame

\* Whether the baseline takes what the write itself moved at a member it did not send.
OwnMovesTaken == MovesFollowed /\ PicksFollowed

\* What a writer installing a fresh read leaves at the declared key: the
\* claim when it seeds, else whatever AWS holds then.
Installed(awsDiffers) == SeedExpected \/ ~awsDiffers

Init ==
  /\ staleHead \in BOOLEAN /\ readFails \in BOOLEAN
  /\ phase = "create" /\ tries = 0
  /\ baseline = FALSE /\ marker = FALSE /\ oob = FALSE /\ report = "none"
  /\ failed = FALSE
  /\ declOob = FALSE /\ baseClaim = TRUE /\ rewritten = FALSE
  /\ absorbed = FALSE /\ journaled = FALSE /\ versioned = FALSE /\ mirrored = FALSE
  /\ leftover = "none"
  /\ late = "none" /\ heldOld = FALSE
  /\ modifying \in {"none", "capture", "drift"} /\ hollow = FALSE

Fresh == UNCHANGED <<declOob, baseClaim, rewritten, absorbed, journaled, versioned, mirrored, leftover, late, heldOld>>
  /\ PartialSame

\* The write, and the record built with the pending marker (#8575).
Create ==
  /\ phase = "create"
  /\ phase' = "capture" /\ marker' = PendingMark
  /\ UNCHANGED <<staleHead, readFails, tries, baseline, oob, report, failed>> /\ Fresh

\* One HEAD (plus the GET confirm when it answers 404).
Head ==
  /\ phase = "capture" /\ tries < Attempts
  /\ tries' = tries + 1
  /\ IF readFails \/ (modifying = "capture" /\ PartialRefused) THEN UNCHANGED <<baseline, staleHead>>
     ELSE IF ~staleHead THEN baseline' = TRUE /\ UNCHANGED staleHead
     ELSE IF ConfirmByGet THEN baseline' = TRUE /\ staleHead' = FALSE
     ELSE UNCHANGED <<baseline, staleHead>>
  /\ phase' = IF baseline' THEN "saved" ELSE "capture"
  \* The drain installs the baseline and clears the marker.
  /\ marker' = IF baseline' THEN FALSE ELSE marker
  /\ UNCHANGED <<readFails, oob, report, failed>>
  \* The read right after the write: AWS holds what was just written.
  /\ baseClaim' = TRUE /\ UNCHANGED <<declOob, rewritten, absorbed, journaled, versioned, mirrored, leftover>>
  /\ UNCHANGED <<late, heldOld, modifying>>
  /\ hollow' = (baseline' /\ modifying = "capture")

\* Every attempt answered 404 / threw: the read is RESOURCE_NOT_FOUND.
GiveUp ==
  /\ phase = "capture" /\ tries = Attempts
  /\ phase' = "saved" /\ marker' = MarkMissed
  /\ UNCHANGED <<staleHead, readFails, tries, baseline, oob, report, failed>> /\ Fresh

\* The deploy fails or is interrupted after the write, before the drain: the
\* record is saved as built, whatever the read would have answered.
FailBeforeDrain ==
  /\ CanFail /\ phase = "capture"
  /\ phase' = "saved" /\ failed' = TRUE
  /\ UNCHANGED <<staleHead, readFails, tries, baseline, marker, oob, report>> /\ Fresh

OutOfBand ==
  /\ phase = "saved" /\ ~oob
  /\ oob' = TRUE
  /\ UNCHANGED <<staleHead, readFails, phase, tries, baseline, marker, report, failed>> /\ Fresh

\* AWS stops holding the record's claim at a declared key: out of band, or
\* under CloudFormation before a migration (#8654).
DeclaredOutOfBand ==
  /\ Rewriters /\ phase \in {"create", "saved"} /\ ~declOob
  /\ declOob' = TRUE
  /\ UNCHANGED <<staleHead, readFails, phase, tries, baseline, marker, oob, report, failed,
                 baseClaim, rewritten, absorbed, journaled, versioned, mirrored, leftover>>
  /\ LateSame

\* `cdkd import --migrate-from-cloudformation` of the resource, instead of the
\* create: the record claims the deployed properties, the read is AWS's.
Import ==
  /\ Rewriters /\ phase = "create"
  /\ phase' = "saved" /\ baseline' = TRUE /\ marker' = FALSE
  /\ baseClaim' = Installed(declOob) /\ rewritten' = TRUE
  /\ UNCHANGED <<staleHead, readFails, tries, oob, report, failed, declOob, absorbed, journaled, versioned, mirrored, leftover>>
  /\ LateSame

\* A later NO_CHANGE deploy's start-up refresh of a record with no baseline.
Refresh ==
  /\ Rewriters /\ phase = "saved" /\ leftover = "none" /\ ~baseline /\ ~rewritten
  /\ baseline' = TRUE /\ marker' = FALSE
  /\ baseClaim' = Installed(declOob) /\ rewritten' = TRUE
  \* An undeclared change before the read is in it: never seen again, unless a
  \* journal or a version of the state still holds the baseline it differs from.
  /\ oob' = (oob /\ (journaled \/ versioned))
  /\ absorbed' = (oob /\ ((journaled /\ ~JournaledKept) \/ (versioned /\ ~VersionsKept)))
  \* The unfinished deploy may have moved it; a refresh of nothing kept takes the read.
  /\ mirrored' \in (IF OwnMovesTaken \/ ~(journaled \/ versioned) THEN {FALSE} ELSE BOOLEAN)
  /\ UNCHANGED <<staleHead, readFails, phase, tries, report, failed, declOob, journaled, versioned, leftover>>
  /\ LateSame

\* A later deploy updates ANOTHER key of the resource in place, and fails or is
\* interrupted before its drain.
FailedUpdate ==
  /\ Rewriters /\ CanFail /\ phase = "saved" /\ leftover = "none" /\ baseline /\ ~rewritten
  /\ baseline' = FALSE /\ marker' = PendingMark
  /\ journaled' = TRUE /\ failed' = TRUE
  /\ UNCHANGED <<staleHead, readFails, phase, tries, oob, report, declOob,
                 baseClaim, rewritten, absorbed, versioned, mirrored, leftover>>
  /\ LateSame

\* The same update by a deploy that leaves no journal: its process is killed, or
\* it succeeds and its read missed.
KilledUpdate ==
  /\ Rewriters /\ CanFail /\ phase = "saved" /\ leftover = "none" /\ baseline /\ ~rewritten
  /\ baseline' = FALSE /\ marker' = PendingMark
  /\ versioned' = TRUE /\ failed' = TRUE
  /\ UNCHANGED <<staleHead, readFails, phase, tries, oob, report, declOob,
                 baseClaim, rewritten, absorbed, journaled, mirrored, leftover>>
  /\ LateSame

\* A later deploy updates ANOTHER key of the resource in place: the read right
\* after it is the baseline, the declared key untouched by the update.
UpdateOther ==
  /\ Rewriters /\ phase = "saved" /\ leftover = "none" /\ baseline /\ ~rewritten
  /\ baseClaim' = Installed(declOob) /\ rewritten' = TRUE
  /\ absorbed' = (oob /\ ~UndeclaredKept)
  /\ mirrored' \in (IF OwnMovesTaken THEN {FALSE} ELSE BOOLEAN)
  /\ UNCHANGED <<staleHead, readFails, phase, tries, baseline, marker, oob, report, failed, declOob, journaled, versioned, leftover>>
  /\ LateSame

\* A failed later deploy's rollback reverts the resource in place; the update
\* reports success and AWS did not take it, and the replay re-reads.
RevertNotTaken ==
  /\ Rewriters /\ phase = "saved" /\ baseline /\ ~rewritten
  /\ declOob' = TRUE /\ baseClaim' = Installed(TRUE) /\ rewritten' = TRUE
  /\ UNCHANGED <<staleHead, readFails, phase, tries, baseline, marker, oob, report, failed, absorbed, journaled, versioned, mirrored, leftover>>
  /\ LateSame

\* A failed later deploy's rollback reverts ANOTHER key in place, and the replay
\* re-reads: neither key was sent, so a change made outside cdkd is in the read.
RevertOther ==
  /\ Rewriters /\ phase = "saved" /\ baseline /\ ~rewritten
  /\ baseClaim' = (RevertKeepsUntouched \/ ~declOob)
  /\ absorbed' = (oob /\ ~UndeclaredKept)
  /\ mirrored' \in (IF OwnMovesTaken THEN {FALSE} ELSE BOOLEAN)
  /\ rewritten' = TRUE
  /\ leftover' = (IF leftover = "kept" /\ LeftoversKept \in {"none", "newest"} THEN "absorbed" ELSE leftover)
  /\ UNCHANGED <<staleHead, readFails, phase, tries, baseline, marker, oob, report, failed, declOob, journaled, versioned>>
  /\ LateSame

\* The baseline holds an accepted outside value, and the revert of another key sends
\* every property: AWS is back at the template.
RevertResets ==
  /\ Rewriters /\ phase = "saved" /\ leftover = "none" /\ baseline /\ ~rewritten /\ ~declOob
  /\ mirrored' \in (IF MaskedSettled THEN {FALSE} ELSE BOOLEAN) /\ rewritten' = TRUE
  /\ UNCHANGED <<staleHead, readFails, phase, tries, baseline, marker, oob, report, failed, declOob,
                 baseClaim, absorbed, journaled, versioned, leftover>>
  /\ LateSame

\* An unfinished deploy dropped a setting; a later one adds it back, fails, and its revert
\* drops it again, as AWS shows.
RevertDropped ==
  /\ Rewriters /\ phase = "saved" /\ leftover = "none" /\ journaled /\ ~baseline /\ ~rewritten
  /\ IF DroppedSettled THEN UNCHANGED <<baseline, marker, mirrored>>
     ELSE baseline' = TRUE /\ marker' = FALSE /\ mirrored' = TRUE
  /\ rewritten' = TRUE
  /\ UNCHANGED <<staleHead, readFails, phase, tries, oob, report, failed, declOob,
                 baseClaim, absorbed, journaled, versioned, leftover>>
  /\ LateSame

\* A later deploy, or the revert of a failed one, sends the declared key; AWS
\* accepts it and still shows the value it replaces to the read.
UpdateLate ==
  /\ Rewriters /\ phase = "saved" /\ baseline /\ ~rewritten /\ ~declOob
  /\ late' = "pending" /\ heldOld' = ~InFlightSeeded /\ rewritten' = TRUE
  /\ UNCHANGED <<staleHead, readFails, phase, tries, baseline, marker, oob, report, failed,
                 declOob, baseClaim, absorbed, journaled, versioned, mirrored, leftover>>
  /\ PartialSame

Land ==
  /\ phase = "saved" /\ late = "pending"
  /\ late' = "landed"
  /\ UNCHANGED <<staleHead, readFails, phase, tries, baseline, marker, oob, report, failed,
                 declOob, baseClaim, rewritten, absorbed, journaled, versioned, mirrored, leftover, heldOld>>
  /\ PartialSame

\* AWS holds the replaced value until it applies the one sent.
LateDiffers == (late = "pending" /\ ~heldOld) \/ (late = "landed" /\ heldOld)

\* A rollback reverts a deploy that added a setting, and AWS keeps it: put back
\* ("none"), or live with the earlier value in the baseline ("kept") or without.
RevertLeaves ==
  /\ Rewriters /\ phase = "saved" /\ baseline /\ ~rewritten /\ leftover = "none"
  /\ leftover' \in (CASE LeftoversKept = "none" -> {"absorbed"}
                       [] LeftoversKept = "moved" -> {"none", "kept", "absorbed"}
                       [] OTHER -> {"none", "kept"})
  /\ UNCHANGED <<staleHead, readFails, phase, tries, baseline, marker, oob, report, failed, declOob,
                 baseClaim, rewritten, absorbed, journaled, versioned, mirrored>>
  /\ LateSame

Drift ==
  /\ phase = "saved"
  /\ report' = IF modifying = "drift" THEN (IF PartialRefused THEN "partial" ELSE "drifted")
               ELSE IF hollow THEN "drifted"
               ELSE IF baseline THEN (IF (oob /\ ~absorbed) \/ (declOob /\ baseClaim) \/ mirrored \/ leftover = "kept" \/ LateDiffers THEN "drifted" ELSE "clean")
               ELSE IF marker THEN "partial"
               \* template-only: an undeclared change is unseen, a declared one compared
               ELSE IF declOob THEN "drifted" ELSE "clean"
  /\ phase' = "done"
  /\ UNCHANGED <<staleHead, readFails, tries, baseline, marker, oob, failed>> /\ Fresh

Next == Create \/ Head \/ GiveUp \/ FailBeforeDrain \/ OutOfBand \/ Drift
  \/ DeclaredOutOfBand \/ Import \/ Refresh \/ UpdateOther \/ RevertNotTaken
  \/ RevertOther \/ RevertLeaves \/ FailedUpdate \/ KilledUpdate \/ UpdateLate \/ Land
  \/ RevertResets \/ RevertDropped

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ phase \in {"create", "capture", "saved", "done"}
  /\ report \in {"none", "clean", "drifted", "partial"}
  /\ tries \in 0..Attempts
  /\ leftover \in {"none", "kept", "absorbed"}

\* A clean drift report never hides an out-of-band change, nor what a rollback left.
NoSilentClean == report = "clean" => (~oob /\ leftover = "none")
\* A bucket whose only trouble is the stale HEAD gets its baseline (on a
\* deploy that reaches its drain).
StaleHeadBaselined == (phase = "done" /\ ~readFails /\ modifying # "capture" /\ ~failed /\ ~rewritten) => baseline
\* A clean drift report never hides a declared key AWS no longer holds as the
\* record claims (#8654, #8661).
NoLaunderedDeclared == report = "clean" => ~declOob
\* Drift never reports what cdkd's own write moved, which --revert would undo
\* (#9060, #9094, #9184, #9673, #9789), nor what a read left out (#9606), beyond a value AWS has yet to apply.
NoOwnMoveReported == report = "drifted" => (oob \/ declOob \/ leftover = "kept" \/ late = "pending")
=============================================================================
