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

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/deployment/superseded-resources.ts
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
     Deploy      the next deploy deletes every entry it loads.
   Fix = FALSE is main before #8842. RecordFailed = FALSE is a first cut: the
   entries are dropped, and a failed delete of the newer copy records nothing. *)
EXTENDS Naturals, Sequences

CONSTANTS Fix, RecordFailed, Minted, Deploys

VARIABLES phase, k, olds, rec, base, live, other, foreignDeleted

vars == <<phase, k, olds, rec, base, live, other, foreignDeleted>>

Names == 1..(Deploys + 1)
\* The id AWS mints when segment i's old copy is re-created.
Fresh(i) == Deploys + 1 + i
Ids == 1..(2 * Deploys + 1)

\* What a save writes, from the entries the run carries.
Saved == base \ {rec}

TypeOK ==
  /\ phase \in {"forward", "rollback", "undone", "deployed"}
  /\ k \in 0..Deploys
  /\ olds \in Seq(Names)
  /\ rec \in Ids
  /\ base \subseteq Ids
  /\ live \subseteq Ids
  /\ other \subseteq Names
  /\ foreignDeleted \in BOOLEAN

Init ==
  /\ phase = "forward"
  /\ k = 0
  /\ olds = << >>
  /\ rec = 1
  /\ base = {}
  /\ live = {1}
  /\ other = {}
  /\ foreignDeleted = FALSE

Fail ==
  /\ phase = "forward"
  /\ k < Deploys
  /\ k' = k + 1
  /\ olds' = Append(olds, rec)
  /\ \E new \in Names \ live :
       /\ rec' = new
       /\ live' = live \cup {new}
  /\ base' = Saved \cup {rec}
  /\ UNCHANGED <<phase, other, foreignDeleted>>

HandDelete ==
  /\ phase = "forward"
  /\ \E i \in live \ {rec} : live' = live \ {i}
  /\ UNCHANGED <<phase, k, olds, rec, base, other, foreignDeleted>>

Start ==
  /\ phase = "forward"
  /\ k > 0
  /\ phase' = "rollback"
  /\ UNCHANGED <<k, olds, rec, base, live, other, foreignDeleted>>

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
  /\ UNCHANGED <<olds, other, foreignDeleted>>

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
  /\ UNCHANGED <<olds, other, foreignDeleted>>

Rerun ==
  /\ phase = "rollback"
  /\ base' = Saved
  /\ UNCHANGED <<phase, k, olds, rec, live, other, foreignDeleted>>

Take ==
  /\ phase = "undone"
  /\ \E i \in Names \ live : other' = other \cup {i}
  /\ UNCHANGED <<phase, k, olds, rec, base, live, foreignDeleted>>

Deploy ==
  /\ phase = "undone"
  /\ foreignDeleted' = (Saved \cap other # {})
  /\ live' = live \ Saved
  /\ base' = {}
  /\ phase' = "deployed"
  /\ UNCHANGED <<k, olds, rec, other>>

Next == Fail \/ HandDelete \/ Start \/ Readopt \/ Recreate \/ Rerun \/ Take \/ Deploy

Spec == Init /\ [][Next]_vars

\* After the rollback every entry names a copy still in AWS.
NoStaleSuperseded == phase = "undone" => Saved \subseteq live

\* The next deploy never deletes another owner's resource.
NoForeignDelete == ~foreignDeleted

\* No copy the stack made is left in AWS without a record or an entry.
EveryCopyTracked == phase \in {"rollback", "undone", "deployed"} => live \subseteq (Saved \cup {rec})
==============================================================================
