-------------------- MODULE CdkdDestroyConsumerRecheck ---------------------
(* go-to-k/cdkd#9169. `cdkd destroy <P>` (and `cdkd state destroy <P>`)
   reads P's record, scans for live stacks importing P's exports when the
   record may publish one, waits at the confirmation prompt (or not, with
   --yes / --force), takes P's lock, reads the record again and scans again.
   While it waits, other terminals deploy P with a new export and deploy a
   consumer C that imports it; neither write changes P's resource rows, so
   the row comparison under the lock lets the destroy through. A failed
   deploy can likewise add a rollback orphan (a Retain resource the prompt
   never listed) and leave the rows as they were.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/cli/commands/destroy-runner/run.ts
     src/cli/commands/destroy-runner/under-lock-steps.ts
     src/cli/commands/destroy-runner/helpers.ts
     src/state/active-import-consumers.ts

   Code map:
     exports       mayPublishImportedExports(record) of P's record as stored
                   (helpers.ts#mayPublishImportedExports): a non-empty outputs
                   bag, or an export set that is unknown, malformed or
                   non-empty.
     imports       a live C whose record imports from P, with resources
                   (active-import-consumers.ts#scanActiveConsumers).
     Read          the pre-prompt read and scan
                   (run.ts#destroyStackInRegion).
     Write*        a deploy of P or C while the destroy holds no lock.
     Lock          the lock, the second read and the under-lock scan
                   (under-lock-steps.ts#recheckUnderLock). UnderLock =
                   "snapshot" scans on the verdict of the pre-prompt read
                   (main before #9169); "current" re-derives it from both
                   reads.
     orphanAdded   P's record gained a rollback orphan (state.orphans) after
                   the pre-prompt read. CompareOrphans = TRUE is the row
                   comparison covering it (helpers.ts#holdsSameResourcesAs);
                   FALSE is main before #9169.

   Assumptions: a deploy of P never removes an export C imports
   (refuseInUseExports), so imports => exports; a consumer deploy runs
   only while the destroy holds no lock on P (a consumer deploy racing the
   destroy after its lock is outside the model); a deploy that changes P's
   resource rows is refused by the row comparison, which only removes
   behaviours, so it is left out; the prompt, --yes and --force share one
   path. *)
EXTENDS Naturals

CONSTANTS UnderLock, CompareOrphans

ASSUME UnderLock \in {"snapshot", "current"}
ASSUME CompareOrphans \in BOOLEAN

VARIABLES exports, imports, snap, pc, orphanAdded

vars == <<exports, imports, snap, pc, orphanAdded>>

Init ==
  /\ exports \in BOOLEAN
  /\ imports \in BOOLEAN
  /\ imports => exports
  /\ snap = FALSE
  /\ pc = "start"
  /\ orphanAdded = FALSE

Read ==
  /\ pc = "start"
  /\ snap' = exports
  /\ pc' = IF exports /\ imports THEN "refused" ELSE "prompt"
  /\ UNCHANGED <<exports, imports, orphanAdded>>

Unlocked == pc \in {"start", "prompt"}

WriteAddExport ==
  /\ Unlocked /\ ~exports
  /\ exports' = TRUE
  /\ UNCHANGED <<imports, snap, pc, orphanAdded>>

WriteRemoveExport ==
  /\ Unlocked /\ exports /\ ~imports
  /\ exports' = FALSE
  /\ UNCHANGED <<imports, snap, pc, orphanAdded>>

WriteConsumerImports ==
  /\ Unlocked /\ exports /\ ~imports
  /\ imports' = TRUE
  /\ UNCHANGED <<exports, snap, pc, orphanAdded>>

WriteConsumerDestroyed ==
  /\ Unlocked /\ imports
  /\ imports' = FALSE
  /\ UNCHANGED <<exports, snap, pc, orphanAdded>>

WriteOrphan ==
  /\ pc = "prompt" /\ ~orphanAdded
  /\ orphanAdded' = TRUE
  /\ UNCHANGED <<exports, imports, snap, pc>>

Scans == IF UnderLock = "snapshot" THEN snap ELSE snap \/ exports

Lock ==
  /\ pc = "prompt"
  /\ pc' = IF (CompareOrphans /\ orphanAdded) \/ (Scans /\ imports) THEN "refused" ELSE "deleted"
  /\ UNCHANGED <<exports, imports, snap, orphanAdded>>

Done == pc \in {"refused", "deleted"}

Next ==
  \/ Read \/ Lock
  \/ WriteAddExport \/ WriteRemoveExport
  \/ WriteConsumerImports \/ WriteConsumerDestroyed \/ WriteOrphan
  \/ (Done /\ UNCHANGED vars)

Spec == Init /\ [][Next]_vars /\ WF_vars(Read \/ Lock)

TypeOK ==
  /\ exports \in BOOLEAN
  /\ imports \in BOOLEAN
  /\ snap \in BOOLEAN
  /\ pc \in {"start", "prompt", "refused", "deleted"}
  /\ orphanAdded \in BOOLEAN

\* P is never deleted while a live C imports one of its exports.
NoImportedProducerDestroyed == pc = "deleted" => ~imports

\* The destroy never drops a rollback orphan the prompt did not list.
NoUnlistedOrphanDropped == pc = "deleted" => ~orphanAdded

\* A record that exported nothing at both reads costs no scan under the lock.
NoNeedlessScan == (pc = "deleted" /\ ~snap /\ ~exports) => ~Scans
=============================================================================
