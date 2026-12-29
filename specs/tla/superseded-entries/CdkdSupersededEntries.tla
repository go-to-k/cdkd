---------------------- MODULE CdkdSupersededEntries --------------------------
(* go-to-k/cdkd#8842 (recurrence of #6374). `supersededResources` lists the old
   copies of create-first replacements whose delete waits for a deploy to
   succeed. Kept failed deploys (`--no-rollback`) stack them: ids 1 -> 2 -> 3
   leave entries 1 and 2. One `cdkd rollback` then undoes the deploys newest
   first, taking each old copy back (or re-creating one deleted by hand) and
   deleting the newer copy.

   Every save of the run builds the list from the state it LOADED. Before the
   fix an entry was only hidden while a record held its id, so the middle copy's
   entry came back once the next segment moved the record on and deleted that
   copy; the next deploy then deleted whatever had taken the name.

   Scope: one resource, renamed by every deploy to any name free in AWS, one an
   earlier copy had included. The re-adopt deletes the newer copy BEFORE it
   moves the record, so its failure changes nothing here and is not modelled;
   the re-create deletes it after, and may fail. Copies cdkd leaves untracked on
   purpose (`UpdateReplacePolicy: Retain`, a type `canRecordSuperseded` refuses,
   an S3 bucket `keptCopyIdentity` could not identify) and a first deploy's CREATE (the property twin has it) are left out.

   go-to-k/cdkd#8977 (recurrence of #8636): after the rollback an old copy is
   deleted or renamed outside cdkd, and another owner takes its name. The delete
   compares the recorded identity and is refused. An entry kept then is refused
   for ever, by a destroy too; an entry dropped for a type AWS can rename loses a
   copy that lives under another name.

   go-to-k/cdkd#9244: a record of another type may share the old copy's id (a
   bucket policy is recorded under its bucket's name). Before the fix such an
   old copy was never listed, so a deploy fixing the failure forward, instead of
   a rollback, left it in AWS untracked.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/deployment/superseded-resources.ts
     src/deployment/deploy-engine/replacement/delete-replaced.ts
     src/deployment/deploy-engine/superseded-retry.ts
     src/deployment/old-copy-mismatch.ts
     src/deployment/rollback-executor/replay-reverse-replacement.ts
     src/deployment/rollback-executor/replay-reverse-replacement/finish.ts
     src/deployment/rollback-executor/replay-moved-id-cleanup.ts
     src/deployment/rollback-executor/replay-revert.ts
     src/deployment/rollback-executor/replay-delete-marks.ts
     src/deployment/rollback-executor/plan/classify.ts
     src/deployment/deploy-engine/deploy-flow/destroy-unsettled.ts
     src/deployment/deploy-engine/rollback/perform.ts
     src/deployment/deploy-engine/execute.ts
     src/deployment/nested-child-journal.ts
     src/cli/commands/rollback/replay.ts
     src/cli/commands/destroy-runner/under-lock.ts
   Code map:
     Fail        a `--no-rollback` deploy replaces the resource, then fails; its
                 start drops the entry of a copy the record holds.
     HandDelete  an old copy is deleted outside cdkd.
     Readopt     the replay takes a live old copy back; the save drops its entry
                 (`dropHeldSuperseded` through `supersededAfterRollback`).
     Recreate    the old copy is gone (`onSupersededSettled`), re-created under
                 its own name or an id AWS mints; the newer copy is recorded,
                 then its delete lands (`settle`) or fails.
     Rerun       the run stopped; the next one loads what was saved.
     Take        another owner creates a resource under a free name.
     Outside     an old copy is deleted or renamed outside cdkd after the rollback.
     Deploy      the next deploy deletes every entry it loads; `oldCopyGoneCause`
                 decides the entry of a name another owner took.
     Forward     the next deploy after the kept failures, with no rollback: it
                 moves the other-type record off the old id (its reference
                 follows the replacement) and deletes every entry it loads
                 (`retryCarriedSupersededResources`).
   Fix = FALSE is main before #8842. RecordFailed = FALSE is a first cut: the
   entries are dropped, and a failed delete of the newer copy records nothing.
   OnTaken = "delete" is a type with no recorded identity, "keep" is every type
   before #8977 and a renameable one after it, "drop" the other types after it.
   HeldUnrecorded = TRUE is main before #9244 with a record of another type
   holding every old copy's id (`recordSupersededForDeferral`).

   go-to-k/cdkd#9331: with KillReadopt, the old copies are kept by
   `UpdateReplacePolicy: Retain` (listed only in the journal) and the re-adopt runs
   as its saves (RaStart, RaDelete, RaFinish), a kill between any two followed by
   the next deploy (DeployKilled) or a re-run (RerunKilled, RaSkip). Before the fix
   (ReadoptFirst replaced) the record moved only after the newer copy's delete, so
   the next deploy dropped the record AWS reported gone and created the resource
   again, leaving the re-adopted old copy unnamed. A kill between the delete and
   RaFinish leaves an entry naming a deleted copy: an entry whose name another owner
   then takes is #8977's (NoForeignDelete is not checked under KillReadopt).

   go-to-k/cdkd#9390: with ListedReader, the failed deploys also create H (a custom
   resource's handler), which every copy they make records a dependency on. The rollback
   deletes H after the newer copy's delete (plan/replay-order.ts) unless a copy that
   stays listed still reads it (HDelete, rollback-executor/listed-copy-readers.ts); the
   next deploy cannot delete a listed copy whose H is gone and drops its entry
   (custom-resource/delete.ts), leaving the copy untracked. Before the fix
   (KeepListedReaders replaced) the reader checks read records and failed ops only.

   go-to-k/cdkd#9393: with EarlyHDelete, H's delete may also run during the replay, before a
   newer copy's delete has settled (HDeleteEarly): a delete-first reversal of H, or the re-create
   past which H's new copy, which no entry can list, is deleted whoever reads it. With the fix
   (HoldPendingReaders) that step runs after each dependent's copy-deleting step
   (plan/replay-order.ts, the `early` nodes), and leaves H as it is while a copy one kept
   reads it (replay-scope.ts). A dependent whose re-create needs H's old copy cannot go first.
   go-to-k/cdkd#9399, outside this model: a handler's new copy holding a NoEcho value is listed
   (`canRecordSuperseded`), so H's early delete is a delete-first reversal, an inline policy or a
   custom resource needing the value; such a dependent left listed is warned about at the end
   of the replay.

   go-to-k/cdkd#9676: with PolicyDestroy, a destroy follows the kept failures while a record of
   another type (a policy recorded under its parent's id) still names the first old copy. The
   destroy (under-lock.ts#destroyStackUnderLock) deletes that record, then every entry no
   remaining record holds; a failed delete of the record keeps the entry, as a later deploy's
   pass does while the record stays (superseded-retry.ts). Before the fix
   (LiveHolders replaced) the holders were the records the destroy STARTED with, so the entry
   was dropped and its copy left in AWS. *)
EXTENDS Naturals, Sequences

CONSTANTS Fix, RecordFailed, Minted, Deploys, OutsideChange, OnTaken, HeldUnrecorded

ASSUME OutsideChange \in {"none", "deleted", "renamed"}
ASSUME OnTaken \in {"delete", "keep", "drop"}

\* #9331: TRUE splits the re-adopt of a Retain-kept old copy at its saves, with a kill
\* between any two; FALSE is the atomic Readopt the other configs check. Operators, so
\* those configs need no new assignment; E-kill*.cfg replace them.
KillReadopt == FALSE
KillReadoptOn == TRUE
\* #9331 fix: the record moves to the old copy before the newer copy's delete.
ReadoptFirst == TRUE
RepointAfterDelete == FALSE
\* #9390: TRUE adds H, which the failed deploys create and every copy they make reads.
ListedReader == FALSE
ListedReaderOn == TRUE
\* #9390 fix: the rollback keeps H while an unheld listed copy depends on it.
KeepListedReaders == TRUE
DeleteListedReaders == FALSE
\* #9393: TRUE lets H's delete run during the replay, before every newer copy's delete settles.
EarlyHDelete == FALSE
EarlyHDeleteOn == TRUE
\* #9393 fix: that delete waits for each copy still to settle that reads H.
HoldPendingReaders == TRUE
DropPendingReaders == FALSE
\* #9676: TRUE lets a destroy follow the kept failures, a policy's record naming the first old copy.
PolicyDestroy == FALSE
PolicyDestroyOn == TRUE
\* #9676 fix: a record the destroy has deleted holds no id.
LiveHolders == TRUE
StartHolders == FALSE

VARIABLES phase, k, olds, rec, base, live, other, foreignDeleted, renamed, renamedDropped,
          pend, marked, readopted, hLive, readsH

hvars == <<hLive, readsH>>

vars == <<phase, k, olds, rec, base, live, other, foreignDeleted, renamed, renamedDropped,
          pend, marked, readopted, hLive, readsH>>

Names == 1..(Deploys + 1)
\* The id AWS mints when segment i's old copy is re-created.
Fresh(i) == Deploys + 1 + i
\* The id the next deploy creates after dropping a record AWS reports gone.
Recreated == 2 * Deploys + 2
Ids == 1..(2 * Deploys + 2)

\* What a save writes, from the entries the run carries.
Saved == base \ {rec}

TypeOK ==
  /\ phase \in {"forward", "rollback", "readopting", "killed", "undone", "deployed", "forwarded",
               "destroyed"}
  /\ k \in 0..Deploys
  /\ olds \in Seq(Names)
  /\ rec \in Ids
  /\ base \subseteq Ids
  /\ live \subseteq Ids
  /\ other \subseteq Names
  /\ foreignDeleted \in BOOLEAN
  /\ renamed \subseteq Ids
  /\ renamedDropped \in BOOLEAN
  /\ pend \in {0} \cup Ids
  /\ marked \in BOOLEAN
  /\ readopted \subseteq Ids
  /\ hLive \in BOOLEAN
  /\ readsH \subseteq Ids

Init ==
  /\ phase = "forward"
  /\ k = 0
  /\ olds = << >>
  /\ rec = 1
  /\ base = {}
  /\ live = {1}
  /\ other = {}
  /\ foreignDeleted = FALSE
  /\ renamed = {}
  /\ renamedDropped = FALSE
  /\ pend = 0
  /\ marked = FALSE
  /\ readopted = {}
  /\ hLive = FALSE
  /\ readsH = {}

Fail ==
  /\ phase = "forward"
  /\ k < Deploys
  /\ k' = k + 1
  /\ olds' = Append(olds, rec)
  /\ \E new \in Names \ live :
       /\ rec' = new
       /\ live' = live \cup {new}
       /\ readsH' = IF ListedReader THEN readsH \cup {new} ELSE readsH
  /\ hLive' = (hLive \/ ListedReader)
  /\ base' = IF HeldUnrecorded \/ KillReadopt THEN Saved ELSE Saved \cup {rec}
  /\ UNCHANGED <<phase, other, foreignDeleted, renamed, renamedDropped, pend, marked, readopted>>

HandDelete ==
  /\ phase = "forward"
  /\ \E i \in live \ {rec} : live' = live \ {i}
  /\ UNCHANGED <<phase, k, olds, rec, base, other, foreignDeleted, renamed, renamedDropped, pend, marked, readopted>>

Start ==
  /\ phase = "forward"
  /\ k > 0
  /\ phase' = "rollback"
  /\ UNCHANGED <<k, olds, rec, base, live, other, foreignDeleted, renamed, renamedDropped, pend, marked, readopted>>

\* The old copy segment k's replacement recorded.
Old == olds[k]

Popped == IF k = 1 THEN "undone" ELSE "rollback"

Readopt ==
  /\ ~KillReadopt
  /\ phase = "rollback"
  /\ Old \in live
  /\ rec' = Old
  /\ live' = live \ {rec}
  /\ base' = IF Fix THEN base \ {Old} ELSE base
  /\ k' = k - 1
  /\ phase' = Popped
  /\ UNCHANGED <<olds, other, foreignDeleted, renamed, renamedDropped, pend, marked, readopted>>

Recreate ==
  /\ phase = "rollback"
  /\ Old \notin live
  /\ LET new == IF Minted THEN Fresh(k) ELSE Old
         kept == IF Fix THEN base \ {Old} ELSE base
     IN /\ rec' = new
        /\ \/ /\ live' = (live \ {rec}) \cup {new}
              /\ base' = kept
           \/ /\ live' = live \cup {new}
              /\ base' = IF Fix /\ RecordFailed THEN kept \cup {rec} ELSE kept
  /\ k' = k - 1
  /\ phase' = Popped
  /\ UNCHANGED <<olds, other, foreignDeleted, renamed, renamedDropped, pend, marked, readopted>>

\* go-to-k/cdkd#9331: the re-adopt split at its saves (replay-revert.ts#replayReadopt), the
\* old copy kept by `UpdateReplacePolicy: Retain` and so listed nowhere but the journal.
\* With ReadoptFirst, RaStart is one save, which throws when it does not land, pointing the
\* record at the old copy and listing the newer one (replay-delete-marks.ts#replayDeleteMarks'
\* `saveNow`); without it, RaStart is the marker save (replay-delete-marks.ts#markedReplayDelete)
\* over the record still naming the newer copy. RaDelete sends the newer copy's delete; RaFinish
\* is the step's last save. RaFail is a failed delete: the record goes back to the newer copy,
\* marked, and the step stops.
RaStart ==
  /\ KillReadopt
  /\ phase = "rollback"
  /\ Old \in live
  /\ rec # Old
  /\ pend' = rec
  /\ phase' = "readopting"
  /\ IF ReadoptFirst
       THEN /\ rec' = Old
            /\ base' = (base \ {Old}) \cup {rec}
            /\ UNCHANGED marked
       ELSE /\ marked' = TRUE
            /\ UNCHANGED <<rec, base>>
  /\ UNCHANGED <<k, olds, live, other, foreignDeleted, renamed, renamedDropped, readopted>>

RaDelete ==
  /\ phase = "readopting"
  /\ pend \in live
  /\ live' = live \ {pend}
  /\ readopted' = readopted \cup {Old}
  /\ UNCHANGED <<phase, k, olds, rec, base, other, foreignDeleted, renamed, renamedDropped, pend, marked>>

RaFinish ==
  /\ phase = "readopting"
  /\ pend \notin live
  /\ rec' = Old
  /\ base' = base \ {pend, Old}
  /\ marked' = FALSE
  /\ pend' = 0
  /\ k' = k - 1
  /\ phase' = Popped
  /\ UNCHANGED <<olds, live, other, foreignDeleted, renamed, renamedDropped, readopted>>

RaFail ==
  /\ phase = "readopting"
  /\ ReadoptFirst
  /\ pend \in live
  /\ rec' = pend
  /\ base' = base \ {pend}
  /\ marked' = TRUE
  /\ pend' = 0
  /\ phase' = "killed"
  /\ UNCHANGED <<k, olds, live, other, foreignDeleted, renamed, renamedDropped, readopted>>

\* A re-run finds the record naming the old copy (plan/classify.ts#recordNamesOldCopy).
RaSkip ==
  /\ KillReadopt
  /\ phase = "rollback"
  /\ rec = Old
  /\ k' = k - 1
  /\ phase' = Popped
  /\ UNCHANGED <<olds, rec, base, live, other, foreignDeleted, renamed, renamedDropped, pend, marked, readopted>>

Kill ==
  /\ phase = "readopting"
  /\ phase' = "killed"
  /\ pend' = 0
  /\ UNCHANGED <<k, olds, rec, base, live, other, foreignDeleted, renamed, renamedDropped, marked, readopted>>

RerunKilled ==
  /\ phase = "killed"
  /\ phase' = "rollback"
  /\ base' = Saved
  /\ UNCHANGED <<k, olds, rec, live, other, foreignDeleted, renamed, renamedDropped, pend, marked, readopted>>

\* The next deploy after the kill: a marked record AWS reports gone is dropped and created
\* again (destroy-unsettled.ts#reconcileDestroyUnsettled); the success deletes every entry
\* and clears the journal.
DeployKilled ==
  /\ phase = "killed"
  /\ LET dropped == marked /\ rec \notin live
     IN /\ rec' = IF dropped THEN Recreated ELSE rec
        /\ live' = (live \ Saved) \cup (IF dropped THEN {Recreated} ELSE {})
  /\ base' = {}
  /\ marked' = FALSE
  /\ phase' = "deployed"
  /\ UNCHANGED <<k, olds, other, foreignDeleted, renamed, renamedDropped, pend, readopted>>

Rerun ==
  /\ phase = "rollback"
  /\ base' = Saved
  /\ UNCHANGED <<phase, k, olds, rec, live, other, foreignDeleted, renamed, renamedDropped, pend, marked, readopted>>

Take ==
  /\ phase = "undone"
  /\ \E i \in Names \ live : other' = other \cup {i}
  /\ UNCHANGED <<phase, k, olds, rec, base, live, foreignDeleted, renamed, renamedDropped, pend, marked, readopted>>

Outside ==
  /\ phase = "undone"
  /\ OutsideChange # "none"
  /\ \E i \in Saved \cap live :
       /\ live' = live \ {i}
       /\ renamed' = IF OutsideChange = "renamed" THEN renamed \cup {i} ELSE renamed
  /\ UNCHANGED <<phase, k, olds, rec, base, other, foreignDeleted, renamedDropped, pend, marked, readopted>>

\* The entries whose name another owner holds.
TakenEntries == Saved \cap other

\* #9390: the rollback's delete of H, after the newer copy's (`replayDelete` reading the
\* reader checks of replay-completed.ts); `Saved` holds only the copies no record holds.
HDelete ==
  /\ ListedReader
  /\ phase = "undone"
  /\ hLive
  /\ KeepListedReaders => Saved \cap readsH = {}
  /\ hLive' = FALSE
  /\ UNCHANGED <<phase, k, olds, rec, base, live, other, foreignDeleted, renamed, renamedDropped,
                 pend, marked, readopted, readsH>>

\* #9393: the copies reading H whose delete the replay has yet to settle (the record's, and each
\* older segment's newer copy), any of which a failed delete lists.
PendingReaders == IF phase = "rollback" THEN ({rec} \cup {olds[i] : i \in 1..k}) \cap readsH ELSE {}

HDeleteEarly ==
  /\ ListedReader
  /\ EarlyHDelete
  /\ phase = "rollback"
  /\ hLive
  /\ HoldPendingReaders => (PendingReaders = {} /\ Saved \cap readsH = {})
  /\ hLive' = FALSE
  /\ UNCHANGED <<phase, k, olds, rec, base, live, other, foreignDeleted, renamed, renamedDropped,
                 pend, marked, readopted, readsH>>

\* The entries whose delete needs H, gone: the delete drops the entry and leaves the copy.
Unreachable == IF hLive THEN {} ELSE readsH

\* Removed resources go after the entries that read them (deferred-deletes.ts).
Deploy ==
  /\ phase = "undone"
  /\ foreignDeleted' = (OnTaken = "delete" /\ TakenEntries # {})
  /\ live' = live \ (Saved \ Unreachable)
  /\ base' = IF OnTaken = "keep" THEN TakenEntries ELSE {}
  /\ renamedDropped' = ((TakenEntries \cap renamed) \ base' # {})
  /\ phase' = "deployed"
  /\ hLive' = FALSE
  /\ UNCHANGED <<k, olds, rec, other, renamed, pend, marked, readopted, readsH>>

Forward ==
  /\ phase = "forward"
  /\ k > 0
  /\ live' = live \ Saved
  /\ base' = {}
  /\ phase' = "forwarded"
  /\ UNCHANGED <<k, olds, rec, other, foreignDeleted, renamed, renamedDropped, pend, marked, readopted>>

Destroy ==
  /\ PolicyDestroy
  /\ phase = "forward"
  /\ k > 0
  /\ \E policyDeleted \in BOOLEAN :
       LET named == Saved \cap {olds[1]}
           held == IF LiveHolders /\ policyDeleted THEN {} ELSE named
       IN /\ live' = live \ ((Saved \ held) \cup {rec})
          /\ base' = IF LiveHolders THEN held ELSE {}
  /\ phase' = "destroyed"
  /\ UNCHANGED <<k, olds, rec, other, foreignDeleted, renamed, renamedDropped, pend, marked, readopted>>

Next == Fail \/ Deploy \/ HDelete \/ HDeleteEarly
        \/ (/\ \/ HandDelete \/ Start \/ Readopt \/ Recreate \/ Rerun \/ Take \/ Outside \/ Forward
               \/ RaStart \/ RaDelete \/ RaFinish \/ RaFail \/ RaSkip \/ Kill \/ RerunKilled
               \/ DeployKilled \/ Destroy
            /\ UNCHANGED hvars)

Spec == Init /\ [][Next]_vars

\* After the rollback every entry names a copy still in AWS.
NoStaleSuperseded == phase = "undone" => Saved \subseteq live

\* The next deploy never deletes another owner's resource.
NoForeignDelete == ~foreignDeleted

\* No copy the stack made is left in AWS without a record or an entry.
EveryCopyTracked == phase \in {"rollback", "undone", "deployed"} => live \subseteq (Saved \cup {rec})

\* No entry stays that every deploy and destroy is refused on.
NoEntryStuck == phase = "deployed" => base = {}

\* A deploy fixing kept failures forward leaves no old copy in AWS.
ForwardCopiesTracked == phase = "forwarded" => live = {rec}

\* A destroy leaves no old copy in AWS without an entry the next destroy reads.
DestroyLeavesNothing == phase = "destroyed" => live \subseteq base

\* An entry goes on a taken name only when its copy is gone.
NoRenamedCopyDropped == ~renamedDropped

\* Every live copy is named by the record or an entry, but an old copy the journal kept and no
\* re-adopt has taken back (Retain leaves it untracked once the journal goes, as CloudFormation does).
ReadoptCopiesTracked ==
  phase \in {"undone", "deployed"} =>
    live \subseteq (Saved \cup {rec} \cup ({olds[i] : i \in 1..k} \ readopted))
==============================================================================
