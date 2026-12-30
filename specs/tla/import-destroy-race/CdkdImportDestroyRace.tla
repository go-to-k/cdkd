---------------------- MODULE CdkdImportDestroyRace -------------------------
(* go-to-k/cdkd#9203. `cdkd deploy C` resolves `Fn::ImportValue` against
   P's record without reading P's lock, while another terminal runs
   `cdkd destroy P`. The destroy takes P's lock, scans the consumer records
   (none lists the import yet), deletes P's resources and record, and only
   then releases the lock. C's deploy records the import after the scan
   and ends holding a value of a destroyed stack, with a record naming a
   producer that is gone.

   go-to-k/cdkd#9308 (Producer = "deploy"). `cdkd deploy P` removes (or
   changes the value of) the export C imports: it takes P's lock with
   operation `deploy`, scans the consumer records, and drops the export at
   its final save, before it releases the lock. The record still exports the
   name when C reads it, and a `deploy` lock alone says nothing, so C ends
   holding an import of an export that no longer exists.

   go-to-k/cdkd#9724 (RefreshSpec). C inlines the value it used to import,
   with no resource diff. P runs alone after C. A stale row in C's record
   still blocks both P's deploy and its destroy (UnionSpec).

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/deployment/deploy-engine/import-producer-recheck.ts
     src/deployment/deploy-engine/execute.ts
     src/deployment/deploy-engine/deploy-flow.ts
     src/deployment/deploy-engine/deploy-flow/no-change.ts
     src/deployment/deploy-engine/deploy-flow/plan-checks.ts
     src/deployment/intrinsic-resolver/cross-stack/import-value.ts
     src/state/active-import-consumers.ts
     src/state/lock-manager/renewal.ts

   Code map:
     Resolve     the plan or provisioning resolution of the import from P's
                 record (import-value.ts#resolveImportValue).
     Save        the first save that persists the import
                 (execute.ts#executeDeployment, deploy-flow.ts, no-change.ts).
                 listed: C's record lists the import. SkipListed = TRUE
                 checks nothing when it already did (a first fix, refused in
                 review); main checks every import its deploy records
                 (import-producer-recheck.ts#afterSave).
     Rerun       another deploy of C after a refused one, whose record still
                 lists the import (rollback-after-failure.ts keeps it).
     ReadLock,   ImportProducerRecheck#checkProducer: the lock read (refuse
     ReadRecord  on an unexpired `destroy` lock, or one whose
                 `retiringExports` lists the import) and the read-only record
                 read (refuse when gone or no longer exporting). Check =
                 "none" is main before #9203; "lock" is the lock read alone;
                 "concurrent" issues both reads at once; "serial" (main)
                 starts the record read after the lock read returns.
     Lock, Scan, the destroy (destroy-runner/under-lock-steps.ts,
     Delete,     active-import-consumers.ts#scanActiveConsumers,
     Release     destroy-runner/under-lock.ts): the record is deleted before
                 the lock is released.
     Lock, Mark, the producer deploy (deploy-flow.ts#doDeployWithPrefetch,
     Scan, Drop, plan-checks.ts#refuseInUseExports,
     Release     renewal.ts#listRetiringExports): Mark writes the export's
                 name into the lock body. Mark = "before-scan" (main) writes
                 it before the scan; "after-scan" after it; "none" is main
                 before #9308. Drop is the final save without the export.
     RenewDrop   a lock renewal rewriting the body: RenewKeepsMark = TRUE
                 (main, renewal.ts#doRenewLock spreads the held body) keeps
                 the names.
     Crash       the producer dies holding the lock, which then expires.
     Refresh     no-change.ts#deployWithoutChanges: decide whether to save
                 and which reads to persist (priorReadsForNoChange).
                 One import key at a time, a
                 readable active consumer, no other blockers. A partial
                 save includes a failed run's union. A failed write that
                 never lands leaves the old record outside this transition.

   Assumptions: one import, one producer run, consumer deploys run one at a
   time; a refused consumer deploy is rolled back and keeps the import
   listed; a producer refused by its scan releases the lock and keeps the
   record and the export; a deploy's later scans (after provisioning) are
   the one Scan, each preceded by its Mark. *)
EXTENDS Naturals

CONSTANTS Check, SkipListed, Producer, Mark, RenewKeepsMark

ASSUME Check \in {"none", "lock", "concurrent", "serial"}
ASSUME SkipListed \in BOOLEAN
ASSUME Producer \in {"destroy", "deploy"}
ASSUME Mark \in {"none", "before-scan", "after-scan"}
ASSUME RenewKeepsMark \in BOOLEAN

VARIABLES c, p, record, exported, locked, marked, listed, sawLock, sawRecord

vars == <<c, p, record, exported, locked, marked, listed, sawLock, sawRecord>>

InitialRecords ==
  /\ p = "idle"
  /\ record = TRUE
  /\ exported = TRUE
  /\ locked = FALSE
  /\ marked = FALSE
  /\ listed \in BOOLEAN
  /\ sawLock = "unread"
  /\ sawRecord = "unread"

Init == InitialRecords /\ c = "start"

\* ---- consumer deploy ----------------------------------------------------

Resolve ==
  /\ c = "start" /\ record /\ exported
  /\ c' = "resolved"
  /\ UNCHANGED <<p, record, exported, locked, marked, listed, sawLock, sawRecord>>

Save ==
  /\ c = "resolved"
  /\ c' = IF (SkipListed /\ listed) \/ Check = "none" THEN "done" ELSE "checking"
  /\ listed' = TRUE
  /\ UNCHANGED <<p, record, exported, locked, marked, sawLock, sawRecord>>

ReadLock ==
  /\ c = "checking" /\ sawLock = "unread"
  /\ sawLock' = IF ~locked THEN "free"
                ELSE IF Producer = "destroy" THEN "destroy"
                ELSE IF marked THEN "retiring"
                ELSE "free"
  /\ UNCHANGED <<c, p, record, exported, locked, marked, listed, sawRecord>>

ReadRecord ==
  /\ c = "checking" /\ sawRecord = "unread" /\ Check # "lock"
  /\ Check = "serial" => sawLock # "unread"
  /\ sawRecord' = IF ~record THEN "gone" ELSE IF ~exported THEN "unexported" ELSE "present"
  /\ UNCHANGED <<c, p, record, exported, locked, marked, listed, sawLock>>

Decide ==
  /\ c = "checking" /\ sawLock # "unread"
  /\ Check # "lock" => sawRecord # "unread"
  /\ c' = IF sawLock \in {"destroy", "retiring"} \/ sawRecord \in {"gone", "unexported"}
          THEN "refused" ELSE "done"
  /\ UNCHANGED <<p, record, exported, locked, marked, listed, sawLock, sawRecord>>

Rerun ==
  /\ c = "refused"
  /\ c' = "start" /\ sawLock' = "unread" /\ sawRecord' = "unread"
  /\ UNCHANGED <<p, record, exported, locked, marked, listed>>

\* ---- producer: destroy or deploy ----------------------------------------

Lock ==
  /\ p = "idle"
  /\ p' = "locked" /\ locked' = TRUE
  /\ UNCHANGED <<c, record, exported, marked, listed, sawLock, sawRecord>>

MarkBefore ==
  /\ Producer = "deploy" /\ Mark = "before-scan" /\ p = "locked"
  /\ p' = "marked" /\ marked' = TRUE
  /\ UNCHANGED <<c, record, exported, locked, listed, sawLock, sawRecord>>

Scan ==
  /\ p = IF Producer = "deploy" /\ Mark = "before-scan" THEN "marked" ELSE "locked"
  /\ p' = IF listed THEN "refusing" ELSE "scanned"
  /\ UNCHANGED <<c, record, exported, locked, marked, listed, sawLock, sawRecord>>

MarkAfter ==
  /\ Producer = "deploy" /\ Mark = "after-scan" /\ p = "scanned" /\ ~marked
  /\ marked' = TRUE
  /\ UNCHANGED <<c, p, record, exported, locked, listed, sawLock, sawRecord>>

Delete ==
  /\ Producer = "destroy" /\ p = "scanned"
  /\ p' = "deleted" /\ record' = FALSE
  /\ UNCHANGED <<c, exported, locked, marked, listed, sawLock, sawRecord>>

Drop ==
  /\ Producer = "deploy" /\ p = "scanned"
  /\ Mark = "after-scan" => marked
  /\ p' = "dropped" /\ exported' = FALSE
  /\ UNCHANGED <<c, record, locked, marked, listed, sawLock, sawRecord>>

RenewDrop ==
  /\ ~RenewKeepsMark /\ marked
  /\ marked' = FALSE
  /\ UNCHANGED <<c, p, record, exported, locked, listed, sawLock, sawRecord>>

Release ==
  /\ p \in {"deleted", "dropped", "refusing"}
  /\ p' = CASE p = "deleted" -> "destroyed"
             [] p = "dropped" -> "deployed"
             [] OTHER -> "refused"
  /\ locked' = FALSE /\ marked' = FALSE
  /\ UNCHANGED <<c, record, exported, listed, sawLock, sawRecord>>

Crash ==
  /\ p \in {"locked", "marked", "scanned", "deleted", "dropped", "refusing"}
  /\ p' = "crashed" /\ locked' = FALSE /\ marked' = FALSE
  /\ UNCHANGED <<c, record, exported, listed, sawLock, sawRecord>>

Done ==
  /\ c \in {"done", "refused"}
  /\ p \in {"destroyed", "deployed", "refused", "crashed"}

Next ==
  \/ Resolve \/ Save \/ ReadLock \/ ReadRecord \/ Decide \/ Rerun
  \/ Lock \/ MarkBefore \/ Scan \/ MarkAfter \/ Delete \/ Drop \/ RenewDrop
  \/ Release \/ Crash
  \/ (Done /\ UNCHANGED vars)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ c \in {"start", "resolved", "checking", "done", "refused"}
  /\ p \in {"idle", "locked", "marked", "scanned", "refusing", "deleted", "dropped",
            "destroyed", "deployed", "refused", "crashed"}
  /\ record \in BOOLEAN
  /\ exported \in BOOLEAN
  /\ locked \in BOOLEAN
  /\ marked \in BOOLEAN
  /\ listed \in BOOLEAN
  /\ sawLock \in {"unread", "free", "destroy", "retiring"}
  /\ sawRecord \in {"unread", "present", "gone", "unexported"}

\* A consumer deploy never succeeds holding an import of a destroyed producer.
NoImportOfDestroyedProducer == ~(c = "done" /\ p = "destroyed")

\* Nor of an export its producer's run removed, by a destroy or a deploy.
NoImportOfRetiredExport ==
  ~(c = "done" /\ p \in {"destroyed", "deployed", "crashed"} /\ ~(record /\ exported))

\* ---- producer scan after a consumer refresh (#9724) ----------------------

\* Absence needs positive evidence from the template. Unresolved names,
\* nested templates and carried outputs all count as uncertain. A read
\* during resolution always wins, independently of the template evidence.
RefreshInit ==
  /\ InitialRecords
  /\ c \in [old : {listed}, read : BOOLEAN, evidence : {"absent", "named", "uncertain"},
           complete : BOOLEAN, otherSave : BOOLEAN, finished : {FALSE}]

Refresh(prune) ==
  /\ ~c.finished
  /\ LET remove == prune /\ listed /\ c.complete /\ c.evidence = "absent" /\ ~c.read
         save == c.otherSave \/ (c.read /\ ~listed) \/ remove
     IN listed' = IF save THEN (listed /\ ~remove) \/ c.read ELSE listed
  /\ c' = [c EXCEPT !.finished = TRUE]
  /\ UNCHANGED <<p, record, exported, locked, marked, sawLock, sawRecord>>

RefreshNext(prune) ==
  \/ Refresh(prune)
  \/ c.finished /\ (Lock \/ MarkBefore \/ Scan \/ Delete \/ Drop \/ Release)

RefreshSpec == RefreshInit /\ [][RefreshNext(TRUE)]_vars
UnionSpec == RefreshInit /\ [][RefreshNext(FALSE)]_vars

ScanMatchesReads ==
  p \in {"scanned", "refusing"} =>
    ((p = "refusing") = (c.read \/ (c.old /\ (~c.complete \/ c.evidence # "absent"))))

=============================================================================
