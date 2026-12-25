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
     Copy          retained-nested-child.ts#detachKeptNestedChild: the copy at
                   the new name (every level), written before any source goes,
                   pending; a re-run rewrites its own copy (isOwnCopy).
     MarkRemoving  retained-nested-child.ts#markRemoving: each copy marked just
                   before the sources go.
     DeleteSource  the sources deleted, deepest first.
     Complete      retained-nested-child.ts#markComplete: once every source
                   went, each copy is marked complete; a Retain arm finding no
                   child record completes this row's copies marked removing
                   (retained-nested-child.ts#finishInterruptedMove), whichever
                   lifetime its row is.
     DropRow       the Retain arm drops the row from the parent's resources
                   after the move (deploy-engine/delete.ts, destroy-runner/
                   delete-resource.ts, rollback-executor/replay-orphan-delete.ts,
                   all through noteRetainedResource in create-token-ledger.ts
                   or retained-nested-child.ts#keepRetainedNestedChild).
     Crash         a kill at any point: the command stops, and the user re-runs
                   it (its actions are enabled again) or does something else.
     DeleteOld     instead of re-running, the row is removed with a Delete
                   policy: the nested delete destroys the source and its
                   resources, leaving a pending copy that names them.
     ReAddFails    a re-added row's CREATE fails before its child writes a
                   record, and its rollback keeps the row (Retain): the Retain
                   arm runs with no child record.
     ReAdd         a deploy CREATEs a row with the same logical id: its child
                   engine loads the record at <parent>~<id>
                   (kept-child-create.ts#withKeptChildGuard refuses one that
                   holds resources no failed create of the row made); a fresh
                   child may re-create resources under the old names.
     Rollback      the re-added row's CREATE rolls back: the nested stack
                   delete destroys every resource its child record names.
     DestroyCopy   `cdkd state destroy` of the copy
                   (retained-nested-child.ts#refuseInertDetachedCopy refuses
                   any copy not marked complete).
     Forget / DestroySource  the two remedies the ReAdd refusal names.

   Legacy = TRUE also starts from a record a cdkd before the fix left behind:
   the row already dropped, the child record still at <parent>~<id>.

   KillWindow = FALSE assumes no kill between the last removing mark and the
   top source's delete (the deepest-first source removals of one run). With it TRUE, a Delete
   removal there, a re-added row failing before its child record, and a later
   lifetime re-creating the names let a copy delete them: the recorded
   residual (N-kill-window).

   Mode = "none" is main before #9241 (the row dropped, the child left);
   "noInert" lets any copy be destroyed; "noComplete" lets a copy be destroyed
   once its source is gone, marked complete or not; "deleteFirst" deletes the
   source before writing the copy; "noRefuse" omits the ReAdd refusal; "noMark"
   lets the Retain arm with no child record complete a copy never marked
   removing. *)
EXTENDS Naturals

CONSTANTS Mode, Legacy, KillWindow

VARIABLES row, src, copy, keptLive, newLive, forgotten, adopted, pc,
          deletedInUse, foreignDeleted
vars == <<row, src, copy, keptLive, newLive, forgotten, adopted, pc,
          deletedInUse, foreignDeleted>>

(* row: the parent's row for the id ("old" = the Retain row, "dropped",
   "new" = a re-added row). src: the record at <parent>~<id> ("old" = the kept
   child, "new" = a re-added row's fresh child, "none"). copy: the detached
   record ("pending", "removing" or "complete"). newLive: resources a re-added row's
   child created under the kept child's names. *)
Init ==
  /\ row \in (IF Legacy THEN {"old", "dropped"} ELSE {"old"})
  /\ src = "old"
  /\ copy = "none"
  /\ keptLive = TRUE
  /\ newLive = FALSE
  /\ forgotten = FALSE
  /\ adopted = FALSE
  /\ pc = "idle"
  /\ deletedInUse = FALSE
  /\ foreignDeleted = FALSE

TypeOK ==
  /\ row \in {"old", "dropped", "new"}
  /\ src \in {"old", "new", "none"}
  /\ copy \in {"none", "pending", "removing", "complete"}
  /\ keptLive \in BOOLEAN /\ newLive \in BOOLEAN /\ forgotten \in BOOLEAN
  /\ adopted \in BOOLEAN /\ deletedInUse \in BOOLEAN /\ foreignDeleted \in BOOLEAN
  /\ pc \in {"idle", "copied", "marked", "moved"}

Copy ==
  /\ Mode \notin {"none", "deleteFirst"}
  /\ row = "old" /\ pc = "idle" /\ src = "old"
  /\ copy' = "pending" /\ pc' = "copied"
  /\ UNCHANGED <<row, src, keptLive, newLive, forgotten, adopted, deletedInUse, foreignDeleted>>

MarkRemoving ==
  /\ Mode \notin {"none", "deleteFirst"}
  /\ row = "old" /\ pc = "copied" /\ src = "old"
  /\ copy' = "removing" /\ pc' = "marked"
  /\ UNCHANGED <<row, src, keptLive, newLive, forgotten, adopted, deletedInUse, foreignDeleted>>

DeleteSource ==
  /\ Mode \notin {"none", "deleteFirst"}
  /\ row = "old" /\ pc = "marked" /\ src = "old"
  /\ src' = "none" /\ pc' = "moved"
  /\ UNCHANGED <<row, copy, keptLive, newLive, forgotten, adopted, deletedInUse, foreignDeleted>>

DeleteFirst ==
  /\ Mode = "deleteFirst"
  /\ row = "old" /\ pc = "idle" /\ src = "old"
  /\ src' = "none" /\ pc' = "copied"
  /\ UNCHANGED <<row, copy, keptLive, newLive, forgotten, adopted, deletedInUse, foreignDeleted>>

CopyAfterDelete ==
  /\ Mode = "deleteFirst"
  /\ row = "old" /\ pc = "copied"
  /\ copy' = "complete" /\ pc' = "moved"
  /\ UNCHANGED <<row, src, keptLive, newLive, forgotten, adopted, deletedInUse, foreignDeleted>>

(* After the sources went: in the run, or in any Retain arm of the id that finds
   no child record. *)
Complete ==
  /\ Mode \notin {"none", "deleteFirst"}
  /\ row \in {"old", "new"} /\ src = "none"
  /\ copy \in (IF Mode = "noMark" THEN {"pending", "removing"} ELSE {"removing"})
  /\ copy' = "complete"
  /\ UNCHANGED <<row, src, keptLive, newLive, forgotten, adopted, pc, deletedInUse, foreignDeleted>>

DropRow ==
  /\ row = "old"
  /\ \/ Mode = "none"
     \/ Mode \notin {"none", "deleteFirst"} /\ src # "old" /\ copy \notin {"pending", "removing"}
     \/ Mode = "deleteFirst" /\ pc = "moved"
  /\ row' = "dropped" /\ pc' = "idle"
  /\ UNCHANGED <<src, copy, keptLive, newLive, forgotten, adopted, deletedInUse, foreignDeleted>>

Crash ==
  /\ pc # "idle"
  /\ (pc = "marked" => KillWindow)
  /\ pc' = "idle"
  /\ UNCHANGED <<row, src, copy, keptLive, newLive, forgotten, adopted, deletedInUse, foreignDeleted>>

DeleteOld ==
  /\ row = "old" /\ src = "old" /\ pc = "idle"
  /\ row' = "dropped" /\ src' = "none" /\ keptLive' = FALSE
  /\ UNCHANGED <<copy, newLive, forgotten, adopted, pc, deletedInUse, foreignDeleted>>

ReAddFails ==
  /\ row = "dropped" /\ src = "none"
  /\ row' = "new"
  /\ UNCHANGED <<src, copy, keptLive, newLive, forgotten, adopted, pc, deletedInUse, foreignDeleted>>

ReAdd ==
  /\ row = "dropped"
  /\ IF src = "old"
       THEN /\ Mode \in {"none", "noRefuse"}
            /\ row' = "new" /\ adopted' = TRUE
            /\ UNCHANGED <<src, copy, keptLive, newLive, forgotten, pc, deletedInUse, foreignDeleted>>
       ELSE /\ row' = "new" /\ src' = "new" /\ newLive' = ~keptLive
            /\ UNCHANGED <<copy, keptLive, forgotten, adopted, pc, deletedInUse, foreignDeleted>>

Rollback ==
  /\ row = "new"
  /\ row' = "dropped" /\ src' = "none" /\ adopted' = FALSE /\ newLive' = FALSE
  /\ keptLive' = (keptLive /\ ~adopted)
  /\ UNCHANGED <<copy, forgotten, pc, deletedInUse, foreignDeleted>>

CopyDestroyable ==
  CASE Mode \in {"fixed", "noRefuse", "deleteFirst", "noMark"} -> copy = "complete"
    [] Mode = "noComplete" -> copy # "none" /\ src # "old"
    [] OTHER -> copy # "none"

(* The copy names the kept resources' physical ids; with them gone, a
   re-created resource under the same names is what it deletes. *)
DestroyCopy ==
  /\ CopyDestroyable
  /\ deletedInUse' = (deletedInUse \/ (keptLive /\ src = "old"))
  /\ foreignDeleted' = (foreignDeleted \/ (~keptLive /\ newLive))
  /\ copy' = "none" /\ keptLive' = FALSE /\ newLive' = (newLive /\ keptLive)
  /\ UNCHANGED <<row, src, forgotten, adopted, pc>>

Forget ==
  /\ row = "dropped" /\ src = "old" /\ copy = "none"
  /\ src' = "none" /\ forgotten' = TRUE
  /\ UNCHANGED <<row, copy, keptLive, newLive, adopted, pc, deletedInUse, foreignDeleted>>

DestroySource ==
  /\ row = "dropped" /\ src = "old" /\ copy = "none"
  /\ src' = "none" /\ keptLive' = FALSE
  /\ UNCHANGED <<row, copy, newLive, forgotten, adopted, pc, deletedInUse, foreignDeleted>>

Next ==
  \/ Copy \/ MarkRemoving \/ DeleteSource \/ DeleteFirst \/ CopyAfterDelete \/ Complete \/ DropRow
  \/ Crash \/ DeleteOld \/ ReAddFails \/ ReAdd \/ Rollback \/ DestroyCopy \/ Forget \/ DestroySource

Spec == Init /\ [][Next]_vars

(* A re-added row's child never takes the kept resources over, so its
   rollback cannot delete them. *)
NoAdoption == ~adopted

(* The kept resources are deleted only as a stack of their own, never while
   the kept child's record (and its row) may still use them. *)
NoDeleteInUse == ~deletedInUse

(* A copy never deletes what a later lifetime created under its names. *)
NoForeignDelete == ~foreignDeleted

(* While they live, some record names the kept resources, or the user chose
   to forget them. *)
KeptNamed == keptLive => (src = "old" \/ copy # "none" \/ forgotten)
=============================================================================
