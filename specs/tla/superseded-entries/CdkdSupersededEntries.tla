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
     src/deployment/deploy-engine/rollback/perform.ts
     src/deployment/deploy-engine/execute.ts
     src/deployment/nested-child-journal.ts
     src/cli/commands/rollback/replay.ts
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
   holding every old copy's id (`recordSupersededForDeferral`). *)
EXTENDS Naturals, Sequences

CONSTANTS Fix, RecordFailed, Minted, Deploys, OutsideChange, OnTaken, HeldUnrecorded

ASSUME OutsideChange \in {"none", "deleted", "renamed"}
ASSUME OnTaken \in {"delete", "keep", "drop"}

VARIABLES phase, k, olds, rec, base, live, other, foreignDeleted, renamed, renamedDropped

vars == <<phase, k, olds, rec, base, live, other, foreignDeleted, renamed, renamedDropped>>

Names == 1..(Deploys + 1)
\* The id AWS mints when segment i's old copy is re-created.
Fresh(i) == Deploys + 1 + i
Ids == 1..(2 * Deploys + 1)

\* What a save writes, from the entries the run carries.
Saved == base \ {rec}

TypeOK ==
  /\ phase \in {"forward", "rollback", "undone", "deployed", "forwarded"}
  /\ k \in 0..Deploys
  /\ olds \in Seq(Names)
  /\ rec \in Ids
  /\ base \subseteq Ids
  /\ live \subseteq Ids
  /\ other \subseteq Names
  /\ foreignDeleted \in BOOLEAN
  /\ renamed \subseteq Ids
  /\ renamedDropped \in BOOLEAN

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

Fail ==
  /\ phase = "forward"
  /\ k < Deploys
  /\ k' = k + 1
  /\ olds' = Append(olds, rec)
  /\ \E new \in Names \ live :
       /\ rec' = new
       /\ live' = live \cup {new}
  /\ base' = IF HeldUnrecorded THEN Saved ELSE Saved \cup {rec}
  /\ UNCHANGED <<phase, other, foreignDeleted, renamed, renamedDropped>>

HandDelete ==
  /\ phase = "forward"
  /\ \E i \in live \ {rec} : live' = live \ {i}
  /\ UNCHANGED <<phase, k, olds, rec, base, other, foreignDeleted, renamed, renamedDropped>>

Start ==
  /\ phase = "forward"
  /\ k > 0
  /\ phase' = "rollback"
  /\ UNCHANGED <<k, olds, rec, base, live, other, foreignDeleted, renamed, renamedDropped>>

\* The old copy segment k's replacement recorded.
Old == olds[k]

Popped == IF k = 1 THEN "undone" ELSE "rollback"

Readopt ==
  /\ phase = "rollback"
  /\ Old \in live
  /\ rec' = Old
  /\ live' = live \ {rec}
  /\ base' = IF Fix THEN base \ {Old} ELSE base
  /\ k' = k - 1
  /\ phase' = Popped
  /\ UNCHANGED <<olds, other, foreignDeleted, renamed, renamedDropped>>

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
  /\ UNCHANGED <<olds, other, foreignDeleted, renamed, renamedDropped>>

Rerun ==
  /\ phase = "rollback"
  /\ base' = Saved
  /\ UNCHANGED <<phase, k, olds, rec, live, other, foreignDeleted, renamed, renamedDropped>>

Take ==
  /\ phase = "undone"
  /\ \E i \in Names \ live : other' = other \cup {i}
  /\ UNCHANGED <<phase, k, olds, rec, base, live, foreignDeleted, renamed, renamedDropped>>

Outside ==
  /\ phase = "undone"
  /\ OutsideChange # "none"
  /\ \E i \in Saved \cap live :
       /\ live' = live \ {i}
       /\ renamed' = IF OutsideChange = "renamed" THEN renamed \cup {i} ELSE renamed
  /\ UNCHANGED <<phase, k, olds, rec, base, other, foreignDeleted, renamedDropped>>

\* The entries whose name another owner holds.
TakenEntries == Saved \cap other

Deploy ==
  /\ phase = "undone"
  /\ foreignDeleted' = (OnTaken = "delete" /\ TakenEntries # {})
  /\ live' = live \ Saved
  /\ base' = IF OnTaken = "keep" THEN TakenEntries ELSE {}
  /\ renamedDropped' = ((TakenEntries \cap renamed) \ base' # {})
  /\ phase' = "deployed"
  /\ UNCHANGED <<k, olds, rec, other, renamed>>

Forward ==
  /\ phase = "forward"
  /\ k > 0
  /\ live' = live \ Saved
  /\ base' = {}
  /\ phase' = "forwarded"
  /\ UNCHANGED <<k, olds, rec, other, foreignDeleted, renamed, renamedDropped>>

Next == Fail \/ HandDelete \/ Start \/ Readopt \/ Recreate \/ Rerun \/ Take \/ Outside \/ Deploy \/ Forward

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

\* An entry goes on a taken name only when its copy is gone.
NoRenamedCopyDropped == ~renamedDropped
==============================================================================
