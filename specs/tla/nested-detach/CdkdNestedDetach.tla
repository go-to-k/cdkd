------------------------- MODULE CdkdNestedDetach --------------------------
(* go-to-k/cdkd#9241. A nested stack row with DeletionPolicy: Retain keeps its
   child's resources when the row leaves the parent (a deploy's removal, a
   destroy, a rollback of its CREATE). The child's records sit at the fixed
   key <parent>~<id>, so a re-added row's child deploy would load them as its
   baseline (adopting the kept resources), and a rollback of that CREATE would
   delete every resource they name.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/deployment/retained-nested-child.ts
     src/provisioning/providers/nested-stack/kept-child-create.ts

   Code map:
     Copy          retained-nested-child.ts#detachKeptNestedChild: the copy at the new name
                   (every level), written before any source goes; a re-run
                   rewrites its own copy (isOwnCopy).
     DeleteSource  the sources deleted, deepest first.
     DropRow       the Retain arm drops the row from the parent's resources
                   after the move (deploy-engine/delete.ts, destroy-runner/
                   delete-resource.ts, rollback-executor/replay-orphan-delete.ts,
                   all through noteRetainedResource in create-token-ledger.ts
                   or retained-nested-child.ts#keepRetainedNestedChild).
     Crash         a kill at any point: the command stops, and the user re-runs
                   it (its actions are enabled again) or does something else.
     ReAdd         a deploy CREATEs a row with the same logical id: its child
                   engine loads the record at <parent>~<id>
                   (kept-child-create.ts#withKeptChildGuard refuses one that
                   holds resources no failed create of the row made).
     Rollback      the re-added row's CREATE rolls back: the nested stack
                   delete destroys every resource its child record names.
     DestroyCopy   `cdkd destroy` / `cdkd state destroy` of the copy
                   (retained-nested-child.ts#refuseInertDetachedCopy refuses while its source
                   of the same lifetime exists).
     Forget / DestroySource  the two remedies the ReAdd refusal names.

   Legacy = TRUE also starts from a record a cdkd before the fix left behind:
   the row already dropped, the child record still at <parent>~<id>.

   Mode = "none" is main before #9241 (the row dropped, the child left);
   "noInert" omits the copy's inert refusal; "deleteFirst" deletes the source
   before writing the copy; "noRefuse" omits the ReAdd refusal. *)
EXTENDS Naturals

CONSTANTS Mode, Legacy

VARIABLES row, src, copy, keptLive, forgotten, adopted, pc, deletedInUse
vars == <<row, src, copy, keptLive, forgotten, adopted, pc, deletedInUse>>

(* row: the parent's row for the id ("old" = the Retain row, "dropped",
   "new" = a re-added row). src: the record at <parent>~<id> ("old" = the kept
   child, "new" = a re-added row's fresh child, "none"). copy: the detached
   record names the kept resources. pc: the Retain arm's progress. *)
Init ==
  /\ row \in (IF Legacy THEN {"old", "dropped"} ELSE {"old"})
  /\ src = "old"
  /\ copy = FALSE
  /\ keptLive = TRUE
  /\ forgotten = FALSE
  /\ adopted = FALSE
  /\ pc = "idle"
  /\ deletedInUse = FALSE

TypeOK ==
  /\ row \in {"old", "dropped", "new"}
  /\ src \in {"old", "new", "none"}
  /\ copy \in BOOLEAN /\ keptLive \in BOOLEAN /\ forgotten \in BOOLEAN
  /\ adopted \in BOOLEAN /\ deletedInUse \in BOOLEAN
  /\ pc \in {"idle", "copied", "moved"}

Copy ==
  /\ Mode \notin {"none", "deleteFirst"}
  /\ row = "old" /\ pc = "idle" /\ src = "old"
  /\ copy' = TRUE /\ pc' = "copied"
  /\ UNCHANGED <<row, src, keptLive, forgotten, adopted, deletedInUse>>

DeleteSource ==
  /\ Mode \notin {"none", "deleteFirst"}
  /\ row = "old" /\ pc = "copied" /\ src = "old"
  /\ src' = "none" /\ pc' = "moved"
  /\ UNCHANGED <<row, copy, keptLive, forgotten, adopted, deletedInUse>>

DeleteFirst ==
  /\ Mode = "deleteFirst"
  /\ row = "old" /\ pc = "idle" /\ src = "old"
  /\ src' = "none" /\ pc' = "copied"
  /\ UNCHANGED <<row, copy, keptLive, forgotten, adopted, deletedInUse>>

CopyAfterDelete ==
  /\ Mode = "deleteFirst"
  /\ row = "old" /\ pc = "copied"
  /\ copy' = TRUE /\ pc' = "moved"
  /\ UNCHANGED <<row, src, keptLive, forgotten, adopted, deletedInUse>>

(* Fixed: a re-run finding no source has nothing to move and drops the row. *)
DropRow ==
  /\ row = "old"
  /\ \/ Mode = "none"
     \/ Mode # "deleteFirst" /\ src # "old"
     \/ Mode = "deleteFirst" /\ pc = "moved"
  /\ row' = "dropped" /\ pc' = "idle"
  /\ UNCHANGED <<src, copy, keptLive, forgotten, adopted, deletedInUse>>

Crash ==
  /\ pc # "idle"
  /\ pc' = "idle"
  /\ UNCHANGED <<row, src, copy, keptLive, forgotten, adopted, deletedInUse>>

ReAdd ==
  /\ row = "dropped"
  /\ IF src = "old"
       THEN /\ Mode \in {"none", "noRefuse"}
            /\ row' = "new" /\ adopted' = TRUE
            /\ UNCHANGED <<src, copy, keptLive, forgotten, pc, deletedInUse>>
       ELSE /\ row' = "new" /\ src' = "new"
            /\ UNCHANGED <<copy, keptLive, forgotten, adopted, pc, deletedInUse>>

Rollback ==
  /\ row = "new"
  /\ row' = "dropped" /\ src' = "none" /\ adopted' = FALSE
  /\ keptLive' = (keptLive /\ ~adopted)
  /\ UNCHANGED <<copy, forgotten, pc, deletedInUse>>

(* The copy is inert while the kept child's own record still exists. *)
DestroyCopy ==
  /\ copy /\ keptLive
  /\ (Mode = "fixed" \/ Mode = "noRefuse" \/ Mode = "deleteFirst") => src # "old"
  /\ deletedInUse' = (src = "old")
  /\ copy' = FALSE /\ keptLive' = FALSE
  /\ UNCHANGED <<row, src, forgotten, adopted, pc>>

Forget ==
  /\ row = "dropped" /\ src = "old" /\ ~copy
  /\ src' = "none" /\ forgotten' = TRUE
  /\ UNCHANGED <<row, copy, keptLive, adopted, pc, deletedInUse>>

DestroySource ==
  /\ row = "dropped" /\ src = "old" /\ ~copy
  /\ src' = "none" /\ keptLive' = FALSE
  /\ UNCHANGED <<row, copy, forgotten, adopted, pc, deletedInUse>>

Next ==
  \/ Copy \/ DeleteSource \/ DeleteFirst \/ CopyAfterDelete \/ DropRow \/ Crash
  \/ ReAdd \/ Rollback \/ DestroyCopy \/ Forget \/ DestroySource

Spec == Init /\ [][Next]_vars

(* A re-added row's child never takes the kept resources over, so its
   rollback cannot delete them. *)
NoAdoption == ~adopted

(* The kept resources are deleted only as a stack of their own, never while
   the kept child's record (and its row) may still use them. *)
NoDeleteInUse == ~deletedInUse

(* While they live, some record names the kept resources, or the user chose
   to forget them. *)
KeptNamed == keptLive => (src = "old" \/ copy \/ forgotten)
=============================================================================
