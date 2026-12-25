-------------------- MODULE CdkdDestroyConsumerRecheck ---------------------
(* go-to-k/cdkd#9169. `cdkd destroy <P>` (and `cdkd state destroy <P>`)
   reads P's record, scans for live stacks importing P's exports when the
   record may publish one, waits at the confirmation prompt (or not, with
   --yes / --force), takes P's lock, reads the record again and scans again.
   While it waits, other terminals deploy P with a new export and deploy a
   consumer C that imports it; neither write changes P's resource rows, so
   the row comparison under the lock lets the destroy through. A failed
   deploy can likewise add a rollback orphan (a Retain resource the prompt
   never listed) and leave the rows as they were. A record with no
   resources takes the empty-stack path: no pre-prompt scan and no prompt,
   only the lock and a second read.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/cli/commands/destroy-runner/run.ts
     src/cli/commands/destroy-runner/under-lock-steps.ts
     src/cli/commands/destroy-runner/helpers.ts
     src/cli/commands/destroy-runner/preflight.ts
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
                   reads. The pre-prompt leg is defensive: under
                   imports => exports the under-lock read alone suffices,
                   so only the unit test pins it.
     empty         P's record has no resources: preflight.ts#destroyEmptyStack,
                   which scans under its lock when EmptyScan = TRUE (main;
                   FALSE before #9169).
     orphanAdded   P's record gained a rollback orphan (state.orphans) after
                   the pre-prompt read. CompareOrphans = TRUE is the row
                   comparison covering it (helpers.ts#holdsSameResourcesAs);
                   FALSE is main before #9169.

   Assumptions: a deploy of P never removes an export C imports
   (refuseInUseExports), so imports => exports; a scan observes imports
   exactly or refuses, as a record it cannot read counts as an importer
   (active-import-consumers.ts#refuseDestroyOfImportedProducer); a consumer deploy runs
   only while the destroy holds no lock on P (a consumer deploy racing the
   destroy after its lock is import-destroy-race/CdkdImportDestroyRace.tla); a deploy that changes P's
   resource rows is refused by the row comparison, which only removes
   behaviours, so it is left out; the prompt, --yes and --force share one
   path. *)
EXTENDS Naturals

CONSTANTS UnderLock, CompareOrphans, EmptyScan

ASSUME UnderLock \in {"snapshot", "current"}
ASSUME CompareOrphans \in BOOLEAN
ASSUME EmptyScan \in BOOLEAN

VARIABLES exports, imports, snap, pc, orphanAdded, empty

vars == <<exports, imports, snap, pc, orphanAdded, empty>>

Init ==
  /\ exports \in BOOLEAN
  /\ imports \in BOOLEAN
  /\ imports => exports
  /\ snap = FALSE
  /\ pc = "start"
  /\ orphanAdded = FALSE
  /\ empty \in BOOLEAN

Read ==
  /\ pc = "start"
  /\ snap' = exports
  /\ pc' = IF ~empty /\ exports /\ imports THEN "refused" ELSE "prompt"
  /\ UNCHANGED <<exports, imports, orphanAdded, empty>>

Unlocked == pc \in {"start", "prompt"}

WriteAddExport ==
  /\ Unlocked /\ ~exports
  /\ exports' = TRUE
  /\ UNCHANGED <<imports, snap, pc, orphanAdded, empty>>

WriteRemoveExport ==
  /\ Unlocked /\ exports /\ ~imports
  /\ exports' = FALSE
  /\ UNCHANGED <<imports, snap, pc, orphanAdded, empty>>

WriteConsumerImports ==
  /\ Unlocked /\ exports /\ ~imports
  /\ imports' = TRUE
  /\ UNCHANGED <<exports, snap, pc, orphanAdded, empty>>

WriteConsumerDestroyed ==
  /\ Unlocked /\ imports
  /\ imports' = FALSE
  /\ UNCHANGED <<exports, snap, pc, orphanAdded, empty>>

WriteOrphan ==
  /\ pc = "prompt" /\ ~orphanAdded
  /\ orphanAdded' = TRUE
  /\ UNCHANGED <<exports, imports, snap, pc, empty>>

Scans ==
  IF empty THEN EmptyScan /\ exports
  ELSE IF UnderLock = "snapshot" THEN snap
  ELSE snap \/ exports

Lock ==
  /\ pc = "prompt"
  /\ pc' = IF (CompareOrphans /\ orphanAdded) \/ (Scans /\ imports) THEN "refused" ELSE "deleted"
  /\ UNCHANGED <<exports, imports, snap, orphanAdded, empty>>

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
  /\ empty \in BOOLEAN

\* P is never deleted while a live C imports one of its exports.
NoImportedProducerDestroyed == pc = "deleted" => ~imports

\* The destroy never drops a rollback orphan the prompt did not list.
NoUnlistedOrphanDropped == pc = "deleted" => ~orphanAdded

=============================================================================
