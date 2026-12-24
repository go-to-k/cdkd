---------------------------- MODULE CdkdGcScan ------------------------------
(* `cdkd gc` reading a stack's state.json and its rollback journal for asset
   references while a deploy or `cdkd rollback` of that stack runs, then
   deleting an old asset neither file named (go-to-k/cdkd#8864).

   One old asset A that a stack always still needs: named by state.json, by
   its rollback journal after a failed `--no-rollback` deploy, or, between a
   deploy's partial save and its journal write, only by the deploy in flight.
   A deploy moves A from state.json to the journal, `cdkd rollback` moves it
   back; each holds the stack lock and rewrites state.json (`ver`).  `cdkd
   bootstrap --destroy` scans the same way before deleting the whole storage.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/cli/commands/gc/scan.ts
     src/cli/commands/gc/command.ts
     src/cli/commands/state-file-keys.ts
     src/cli/commands/bootstrap-destroy.ts
     src/cli/commands/gc/deletion-window.ts
     src/state/gc-marker.ts
     src/deployment/deploy-engine/deploy-flow.ts
     src/deployment/deploy-engine/deploy-flow/used-assets-check.ts
     src/assets/used-assets.ts
     src/assets/file-asset-lookup.ts
     src/assets/file-asset-publisher.ts
     src/cli/commands/deploy/work-graph.ts
     src/cli/commands/gc/candidates.ts

   Code map:
     Begin        command.ts#refuseWhileLocked (bootstrap-destroy.ts#scanStateReferences's
                  ASSET_STORAGE_LOCKED), then the listing with ETags before any
                  read (scan.ts#scanReferencedAssets; bootstrap-destroy.ts#scanStateReferences)
     ReadState    the state.json reads (scan.ts#scanReferencedAssets)
     ReadJournal  the journal reads (scan.ts#collectOtherSourceReferences), absent
                  before #8864: `ReadJournals`
     Check        state-file-keys.ts#unsettledDuringScan over a second listing
                  (scan.ts#scanReferencedAssets; bootstrap-destroy.ts#scanStateReferences):
                  a lock in either listing, or a state file or journal whose ETag
                  changed, refuses; absent before #8864's review: `Settle`
     Delete       the reclaim of every unreferenced asset
     DeployStart .. RollbackDone  the other process, under the stack lock

   ASSUMPTIONS: every write that moves A rewrites state.json, so it changes
   its ETag (a deploy's partial save drops A; a rollback restores it; every
   save stamps `lastModified`, so no rewrite reproduces an earlier body); a
   journal-only write needs a lock, which `Check` sees in its listing unless
   the run also rewrote state.json.  One stack, one asset, at most `MaxRuns`
   deploys and rollbacks. *)
EXTENDS Naturals

CONSTANTS ReadJournals, Settle, MaxRuns, Relist, DeployCheck, CondWrite, LedgerFirst, Gcs

VARIABLES loc, op, ver, runs, pc, seen, v0, lock0, deleted

vars == <<loc, op, ver, runs, pc, seen, v0, lock0, deleted>>

\* The second spec's variables (`ReuseSpec`, below); `Spec` leaves them unchanged.
VARIABLES present, named, sver, dpc, dlock, c0, looked, mk, owner, closes, gpc, gv0, gcand

rvars == <<present, named, sver, dpc, dlock, c0, looked, mk, owner, closes, gpc, gv0, gcand>>

Init ==
  /\ loc \in {"state", "journal"}
  /\ op = "none" /\ ver = 0 /\ runs = 0
  /\ pc = "idle" /\ seen = FALSE /\ v0 = 0 /\ lock0 = FALSE /\ deleted = FALSE

locked == op # "none"

\* ---- the other process: a failed --no-rollback deploy, then cdkd rollback ----

DeployStart ==
  /\ ~locked /\ loc = "state" /\ runs < MaxRuns
  /\ op' = "deploy" /\ runs' = runs + 1
  /\ UNCHANGED <<loc, ver, pc, seen, v0, lock0, deleted>>

\* The function's update succeeded and the partial state names the new asset.
DeploySave ==
  /\ op = "deploy" /\ loc = "state"
  /\ loc' = "inflight" /\ ver' = ver + 1
  /\ UNCHANGED <<op, runs, pc, seen, v0, lock0, deleted>>

\* A later resource failed: the journal records A, the lock is released.
DeployFail ==
  /\ op = "deploy" /\ loc = "inflight"
  /\ loc' = "journal" /\ ver' = ver + 1 /\ op' = "none"
  /\ UNCHANGED <<runs, pc, seen, v0, lock0, deleted>>

RollbackStart ==
  /\ ~locked /\ loc = "journal" /\ runs < MaxRuns
  /\ op' = "rollback" /\ runs' = runs + 1
  /\ UNCHANGED <<loc, ver, pc, seen, v0, lock0, deleted>>

RollbackDone ==
  /\ op = "rollback" /\ loc = "journal"
  /\ loc' = "state" /\ ver' = ver + 1 /\ op' = "none"
  /\ UNCHANGED <<runs, pc, seen, v0, lock0, deleted>>

\* ---- cdkd gc ----

Begin ==
  /\ pc = "idle"
  /\ IF locked
       THEN pc' = "refused" /\ UNCHANGED <<v0, lock0>>
       ELSE pc' = "listed" /\ v0' = ver /\ lock0' = locked
  /\ UNCHANGED <<loc, op, ver, runs, seen, deleted>>

ReadState ==
  /\ pc = "listed"
  /\ seen' = (seen \/ loc = "state") /\ pc' = "readState"
  /\ UNCHANGED <<loc, op, ver, runs, v0, lock0, deleted>>

ReadJournal ==
  /\ pc = "readState"
  /\ seen' = (seen \/ (ReadJournals /\ loc = "journal")) /\ pc' = "readJournal"
  /\ UNCHANGED <<loc, op, ver, runs, v0, lock0, deleted>>

Check ==
  /\ pc = "readJournal"
  /\ pc' = IF Settle /\ (lock0 \/ locked \/ ver # v0) THEN "refused" ELSE "checked"
  /\ UNCHANGED <<loc, op, ver, runs, seen, v0, lock0, deleted>>

Delete ==
  /\ pc = "checked"
  /\ deleted' = ~seen /\ pc' = "done"
  /\ UNCHANGED <<loc, op, ver, runs, seen, v0, lock0>>

Next ==
  \/ DeployStart \/ DeploySave \/ DeployFail \/ RollbackStart \/ RollbackDone
  \/ Begin \/ ReadState \/ ReadJournal \/ Check \/ Delete

RInit ==
  /\ present = TRUE /\ named = FALSE /\ sver = 0
  /\ dpc = "idle" /\ dlock = FALSE /\ c0 = 0 /\ looked = "unknown"
  /\ mk = "absent" /\ owner = "none" /\ closes = 0
  /\ gpc = [g \in Gcs |-> "idle"] /\ gv0 = [g \in Gcs |-> 0] /\ gcand = [g \in Gcs |-> FALSE]

Spec == Init /\ RInit /\ [][Next /\ UNCHANGED rvars]_<<vars, rvars>>

TypeOK ==
  /\ loc \in {"state", "inflight", "journal"}
  /\ op \in {"none", "deploy", "rollback"}
  /\ ver \in 0..(2 * MaxRuns) /\ runs \in 0..MaxRuns
  /\ pc \in {"idle", "listed", "readState", "readJournal", "checked", "done", "refused"}
  /\ seen \in BOOLEAN /\ lock0 \in BOOLEAN /\ deleted \in BOOLEAN

\* A is always still needed, so gc never deletes it.
NoLiveAssetDeleted == ~deleted
(* ---- go-to-k/cdkd#8870: a deploy using an asset gc deletes ------------------

   An old asset B no stack names, which a deploy uses: it HEADs B beside
   the storage check, uploads it later when it was missing, takes its stack lock minutes later,
   and only then reads B and saves state naming it.  `Gcs` are `cdkd gc` /
   `cdkd bootstrap --destroy` runs, each scanning, prompting, then deleting B
   when no reference named it at the scan.  No age guard is modelled: a small
   `--older-than` makes a fresh upload a candidate too.

   Code map:
     DLook     file-asset-lookup.ts#start, beside the storage check: the answer
               ("unknown" when the read failed) may be old when DPublish acts on it.
               `c0` is how many deletion windows had closed, the run's start that
               used-assets-check.ts#settleUsedAssets compares on S3's clock.
               work-graph.ts#addStacksToWorkGraph creates the ledger first:
               `LedgerFirst`; FALSE is a ledger created at DPublish
     DPublish  file-asset-publisher.ts#publish: skips what DLook found, uploads
               what it did not, asks again (and uploads on a miss) when unknown;
               every destination is in the run's ledger
               (used-assets.ts#noteManifestAssets).  An image, or a file in a
               bucket cdkd does not manage, is only ever "unknown"
     DLock     deploy-flow.ts#doDeployWithPrefetch's acquireLockWithRetry
     DCheck    used-assets-check.ts#readGcMarkersForUsedAssets (the HEAD beside
               the state read), then used-assets-check.ts#settleUsedAssets (wait
               while `running`, an unreadable read included; re-check when a
               window closed since `c0`); `DeployCheck`
     DUse/DSave provisioning reads B; the save names it and releases the lock
     GScan     scan.ts#scanReferencedAssets / bootstrap-destroy.ts#scanStateReferences,
               refusing on a lock or a source changed mid-scan (modelled atomic),
               then the candidate listing
     GFlag     deletion-window.ts#withDeletionWindow's conditional `running`
               write (gc-marker.ts#writeGcMarker); `CondWrite`
     GRelist   the re-list compared with the scan's listing
               (state-file-keys.ts#unsettledDuringScan); `Relist`
     GDelete   the candidate deletion (candidates.ts#stillCandidates may only
               shrink it, so it is not modelled)
     GClose    `done`, IfMatch on the run's own `running` under `CondWrite`

   ASSUMPTIONS: the deploy can read the marker; one whose read is denied
   warns and goes unprotected, by the maintainer's choice, and is not
   modelled.  S3 is strongly consistent for HEAD, PUT and LIST; no run
   dies (a dead run's `running` ages past gc-marker.ts#GC_MARKER_TTL_MS on
   S3's clock and reads as closed, which re-checks); a live run stops
   deleting before its last renewal is that old: every S3 / ECR call in the
   window is aborted after gc-marker.ts#GC_CALL_TIMEOUT_MS (the abort signal
   on each send), and deletion-window.ts#withDeletionWindow checks the lease
   less that bound after each renewal, each list page and before each
   delete, so no delete starts that could end past the lease.  Time is not
   modelled; that check is what makes the atomic GDelete sound.  A run whose
   call timed out or was aborted writes no `done` (GClose does not happen):
   S3 or ECR may still complete that request, so `running` ages out instead.
   `bootstrap --destroy`'s ECR DeleteRepository (force) may run on at ECR
   past that bound, which is acceptable: the whole storage is going away. *)

DLook ==
  /\ dpc = "idle" /\ dpc' = "looked"
  /\ looked' \in {IF present THEN "there" ELSE "absent", "unknown"}
  /\ c0' = IF LedgerFirst THEN closes ELSE c0
  /\ UNCHANGED <<present, named, sver, dlock, mk, owner, closes, gpc, gv0, gcand>>

DPublish ==
  /\ dpc = "looked" /\ dpc' = "headed"
  /\ present' = (present \/ looked # "there")
  /\ c0' = IF LedgerFirst THEN c0 ELSE closes
  /\ UNCHANGED <<named, sver, dlock, looked, mk, owner, closes, gpc, gv0, gcand>>

DLock ==
  /\ dpc = "headed" /\ dlock' = TRUE /\ dpc' = "locked"
  /\ UNCHANGED <<present, named, sver, c0, looked, mk, owner, closes, gpc, gv0, gcand>>

\* Disabled while a run holds `running`: the deploy waits.
DCheck ==
  /\ dpc = "locked"
  /\ DeployCheck => mk # "running"
  /\ dpc' = IF DeployCheck /\ closes > c0 /\ ~present THEN "refused" ELSE "checked"
  /\ dlock' = (dpc' # "refused")
  /\ UNCHANGED <<present, named, sver, c0, looked, mk, owner, closes, gpc, gv0, gcand>>

DUse ==
  /\ dpc = "checked" /\ dpc' = "used"
  /\ UNCHANGED <<present, named, sver, dlock, c0, looked, mk, owner, closes, gpc, gv0, gcand>>

DSave ==
  /\ dpc = "used"
  /\ named' = TRUE /\ sver' = sver + 1 /\ dlock' = FALSE /\ dpc' = "end"
  /\ UNCHANGED <<present, c0, looked, mk, owner, closes, gpc, gv0, gcand>>

GScan(g) ==
  /\ gpc[g] = "idle"
  /\ IF dlock
       THEN gpc' = [gpc EXCEPT ![g] = "end"] /\ UNCHANGED <<gv0, gcand>>
       ELSE /\ gpc' = [gpc EXCEPT ![g] = "scanned"]
            /\ gv0' = [gv0 EXCEPT ![g] = sver]
            /\ gcand' = [gcand EXCEPT ![g] = present /\ ~named]
  /\ UNCHANGED <<present, named, sver, dpc, dlock, c0, looked, mk, owner, closes>>

\* The prompt sits between GScan and GFlag.
GFlag(g) ==
  /\ gpc[g] = "scanned"
  /\ IF CondWrite /\ mk = "running"
       THEN gpc' = [gpc EXCEPT ![g] = "end"] /\ UNCHANGED <<mk, owner>>
       ELSE gpc' = [gpc EXCEPT ![g] = "flagged"] /\ mk' = "running" /\ owner' = g
  /\ UNCHANGED <<present, named, sver, dpc, dlock, c0, looked, closes, gv0, gcand>>

GRelist(g) ==
  /\ gpc[g] = "flagged"
  /\ gpc' = [gpc EXCEPT ![g] =
               IF Relist /\ (dlock \/ sver # gv0[g]) THEN "closing" ELSE "relisted"]
  /\ UNCHANGED <<present, named, sver, dpc, dlock, c0, looked, mk, owner, closes, gv0, gcand>>

GDelete(g) ==
  /\ gpc[g] = "relisted"
  /\ present' = (present /\ ~gcand[g]) /\ gpc' = [gpc EXCEPT ![g] = "closing"]
  /\ UNCHANGED <<named, sver, dpc, dlock, c0, looked, mk, owner, closes, gv0, gcand>>

GClose(g) ==
  /\ gpc[g] = "closing"
  /\ gpc' = [gpc EXCEPT ![g] = "end"]
  /\ IF ~CondWrite \/ owner = g
       THEN mk' = "done" /\ closes' = closes + 1
       ELSE UNCHANGED <<mk, closes>>
  /\ UNCHANGED <<present, named, sver, dpc, dlock, c0, looked, owner, gv0, gcand>>

RNext ==
  \/ DLook \/ DPublish \/ DLock \/ DCheck \/ DUse \/ DSave
  \/ \E g \in Gcs : GScan(g) \/ GFlag(g) \/ GRelist(g) \/ GDelete(g) \/ GClose(g)

ReuseSpec == Init /\ RInit /\ [][RNext /\ UNCHANGED vars]_<<vars, rvars>>

ReuseTypeOK ==
  /\ present \in BOOLEAN /\ named \in BOOLEAN /\ dlock \in BOOLEAN
  /\ dpc \in {"idle", "looked", "headed", "locked", "checked", "used", "end", "refused"}
  /\ looked \in {"there", "absent", "unknown"}
  /\ mk \in {"absent", "running", "done"}
  /\ \A g \in Gcs : gpc[g] \in {"idle", "scanned", "flagged", "relisted", "closing", "end"}

\* B is there whenever the deploy has read it or its state names it.
ReusedAssetKept == dpc \in {"used", "end"} => present
=============================================================================
