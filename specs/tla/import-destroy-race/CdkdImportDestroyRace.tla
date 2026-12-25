---------------------- MODULE CdkdImportDestroyRace -------------------------
(* go-to-k/cdkd#9203. `cdkd deploy C` resolves `Fn::ImportValue` against
   P's record without reading P's lock, while another terminal runs
   `cdkd destroy P`. The destroy takes P's lock, scans the consumer records
   (none lists the import yet), deletes P's resources and record, and only
   then releases the lock. C's deploy records the import after the scan
   and ends holding a value of a destroyed stack, with a record naming a
   producer that is gone.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/deployment/deploy-engine/import-producer-recheck.ts
     src/deployment/deploy-engine/execute.ts
     src/deployment/deploy-engine/deploy-flow.ts
     src/deployment/deploy-engine/deploy-flow/no-change.ts
     src/deployment/intrinsic-resolver/cross-stack/import-value.ts
     src/state/active-import-consumers.ts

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
     ReadRecord  on an unexpired `destroy` lock) and the read-only record
                 read (refuse when gone or no longer exporting). Check =
                 "none" is main before #9203; "lock" is the lock read alone;
                 "concurrent" issues both reads at once; "serial" (main)
                 starts the record read after the lock read returns.
     Lock, Scan, the destroy (destroy-runner/under-lock-steps.ts,
     Delete,     active-import-consumers.ts#scanActiveConsumers,
     Release     destroy-runner/under-lock.ts): the record is deleted before
                 the lock is released.

   Assumptions: one import, one destroy, consumer deploys run one at a
   time; a refused consumer deploy is rolled back and keeps the import
   listed; a destroy refused by its scan releases the lock and keeps the
   record. *)
EXTENDS Naturals

CONSTANTS Check, SkipListed

ASSUME Check \in {"none", "lock", "concurrent", "serial"}
ASSUME SkipListed \in BOOLEAN

VARIABLES c, p, record, locked, listed, sawLock, sawRecord

vars == <<c, p, record, locked, listed, sawLock, sawRecord>>

Init ==
  /\ c = "start"
  /\ p = "idle"
  /\ record = TRUE
  /\ locked = FALSE
  /\ listed \in BOOLEAN
  /\ sawLock = "unread"
  /\ sawRecord = "unread"

\* ---- consumer deploy ----------------------------------------------------

Resolve ==
  /\ c = "start" /\ record
  /\ c' = "resolved"
  /\ UNCHANGED <<p, record, locked, listed, sawLock, sawRecord>>

Save ==
  /\ c = "resolved"
  /\ c' = IF (SkipListed /\ listed) \/ Check = "none" THEN "done" ELSE "checking"
  /\ listed' = TRUE
  /\ UNCHANGED <<p, record, locked, sawLock, sawRecord>>

ReadLock ==
  /\ c = "checking" /\ sawLock = "unread"
  /\ sawLock' = IF locked THEN "destroy" ELSE "free"
  /\ UNCHANGED <<c, p, record, locked, listed, sawRecord>>

ReadRecord ==
  /\ c = "checking" /\ sawRecord = "unread" /\ Check # "lock"
  /\ Check = "serial" => sawLock # "unread"
  /\ sawRecord' = IF record THEN "present" ELSE "gone"
  /\ UNCHANGED <<c, p, record, locked, listed, sawLock>>

Decide ==
  /\ c = "checking" /\ sawLock # "unread"
  /\ Check # "lock" => sawRecord # "unread"
  /\ c' = IF sawLock = "destroy" \/ sawRecord = "gone" THEN "refused" ELSE "done"
  /\ UNCHANGED <<p, record, locked, listed, sawLock, sawRecord>>

Rerun ==
  /\ c = "refused"
  /\ c' = "start" /\ sawLock' = "unread" /\ sawRecord' = "unread"
  /\ UNCHANGED <<p, record, locked, listed>>

\* ---- producer destroy ---------------------------------------------------

Lock ==
  /\ p = "idle"
  /\ p' = "locked" /\ locked' = TRUE
  /\ UNCHANGED <<c, record, listed, sawLock, sawRecord>>

Scan ==
  /\ p = "locked"
  /\ p' = IF listed THEN "refusing" ELSE "scanned"
  /\ UNCHANGED <<c, record, locked, listed, sawLock, sawRecord>>

Delete ==
  /\ p = "scanned"
  /\ p' = "deleted" /\ record' = FALSE
  /\ UNCHANGED <<c, locked, listed, sawLock, sawRecord>>

Release ==
  /\ p \in {"deleted", "refusing"}
  /\ p' = IF p = "deleted" THEN "destroyed" ELSE "refused"
  /\ locked' = FALSE
  /\ UNCHANGED <<c, record, listed, sawLock, sawRecord>>

Done == c \in {"done", "refused"} /\ p \in {"destroyed", "refused"}

Next ==
  \/ Resolve \/ Save \/ ReadLock \/ ReadRecord \/ Decide \/ Rerun
  \/ Lock \/ Scan \/ Delete \/ Release
  \/ (Done /\ UNCHANGED vars)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ c \in {"start", "resolved", "checking", "done", "refused"}
  /\ p \in {"idle", "locked", "scanned", "refusing", "deleted", "destroyed", "refused"}
  /\ record \in BOOLEAN
  /\ locked \in BOOLEAN
  /\ listed \in BOOLEAN
  /\ sawLock \in {"unread", "free", "destroy"}
  /\ sawRecord \in {"unread", "present", "gone"}

\* A consumer deploy never succeeds holding an import of a destroyed producer.
NoImportOfDestroyedProducer == ~(c = "done" /\ p = "destroyed")

=============================================================================
