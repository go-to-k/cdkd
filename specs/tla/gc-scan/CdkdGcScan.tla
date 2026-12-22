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

CONSTANTS ReadJournals, Settle, MaxRuns

VARIABLES loc, op, ver, runs, pc, seen, v0, lock0, deleted

vars == <<loc, op, ver, runs, pc, seen, v0, lock0, deleted>>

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

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ loc \in {"state", "inflight", "journal"}
  /\ op \in {"none", "deploy", "rollback"}
  /\ ver \in 0..(2 * MaxRuns) /\ runs \in 0..MaxRuns
  /\ pc \in {"idle", "listed", "readState", "readJournal", "checked", "done", "refused"}
  /\ seen \in BOOLEAN /\ lock0 \in BOOLEAN /\ deleted \in BOOLEAN

\* A is always still needed, so gc never deletes it.
NoLiveAssetDeleted == ~deleted
=============================================================================
