------------------------- MODULE CdkdNestedDetach --------------------------
(* go-to-k/cdkd#9241. A nested stack row with DeletionPolicy: Retain keeps its
   child's resources when the row leaves the parent (a deploy's removal, a
   destroy, a rollback of its CREATE). The child's records sit at the fixed
   keys <parent>~<id> (T) and <parent>~<id>~<g> (G, a nested stack of its
   own), so a re-added row's child deploy would load them as its baseline
   (adopting the kept resources), and a rollback of that CREATE would delete
   every resource they name.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/deployment/retained-nested-child.ts
     src/provisioning/providers/nested-stack/kept-child-create.ts

   Code map:
     Copy          retained-nested-child.ts#detachKeptNestedChild: the copies
                   at the new name (both levels), written before any source
                   goes, pending; a re-run rewrites its own copy (isOwnCopy).
     MarkSourceT/G `detachingTo` written on each source, top first, before the
                   first removing mark.
     MarkRemoving  retained-nested-child.ts#markRemoving on every copy.
     DeleteG/T     the sources deleted deepest first (removeStackRecord); a
                   kill or a failed S3 delete may stop between them.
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
     Crash         a kill, or a failed S3 call, at any point: the command
                   stops, and the user re-runs it or does something else.
     DeleteOld     instead of re-running, the row is removed with a Delete
                   policy: the nested delete (nested-stack/delete.ts) reads T
                   and destroys it, then G; a source marked `detachingTo`
                   refuses (retained-nested-child.ts#refuseDetachingSource).
                   With G already moved, G's delete finds no record and
                   reports success, leaving its resources to the copy.
     UpdateRow     instead of re-running, the row stays and a deploy UPDATEs it:
                   its child engine's save rebuilds the source without the
                   `detachingTo` mark; the child's own load refuses a marked
                   source (kept-child-create.ts#withKeptChildGuard).
     ReAddFails    a re-added row's CREATE fails before its child writes a
                   record, and its rollback keeps the row (Retain): the Retain
                   arm runs with no child record.
     ReAdd         a deploy CREATEs a row with the same logical id: its child
                   engine loads the record at T
                   (kept-child-create.ts#withKeptChildGuard refuses one that
                   holds resources no failed create of the row made); a fresh
                   child may re-create resources under the old names.
     Rollback      the re-added row's CREATE rolls back under Delete or
                   RetainExceptOnCreate: the nested stack delete destroys every
                   resource its child record names (under Retain the rollback
                   keeps it, which is the move again).
                   Every row here finished its CREATE: one that did not is
                   never moved (../unfinished-nested-create).
     DestroyCopy   `cdkd state destroy` of the copy
                   (retained-nested-child.ts#refuseInertDetachedCopy refuses
                   any copy not marked complete).
     Forget / DestroySource  the two remedies the ReAdd refusal names.

   Legacy = TRUE also starts from a record a cdkd before the fix left behind:
   the row already dropped, the child records still at T and G.

   PartialOnly = TRUE stops the move only after G's delete (a failed delete of
   T), the partial-delete state on its own.

   Mode = "none" is main before #9241 (the row dropped, the child left);
   "noInert" lets any copy be destroyed; "noComplete" lets a copy be destroyed
   once its sources are gone, marked complete or not; "deleteFirst" deletes the
   sources before writing the copy; "noRefuse" omits the ReAdd refusal;
   "noMark" lets the Retain arm with no child record complete a copy never
   marked removing; "noSourceMark" writes no `detachingTo` on the sources;
   "noUpdateRefusal" lets a child UPDATE rewrite a marked source. *)
EXTENDS Naturals

CONSTANTS Mode, Legacy, PartialOnly

VARIABLES row, srcT, srcG, markT, markG, copy, keptT, keptG, newLive,
          forgotten, adopted, pc, deletedInUse, foreignDeleted
vars == <<row, srcT, srcG, markT, markG, copy, keptT, keptG, newLive,
          forgotten, adopted, pc, deletedInUse, foreignDeleted>>

Fixing == Mode \notin {"none", "deleteFirst"}

Init ==
  /\ row \in (IF Legacy THEN {"old", "dropped"} ELSE {"old"})
  /\ srcT = "old" /\ srcG = "old"
  /\ markT = FALSE /\ markG = FALSE
  /\ copy = "none"
  /\ keptT = TRUE /\ keptG = TRUE
  /\ newLive = FALSE
  /\ forgotten = FALSE
  /\ adopted = FALSE
  /\ pc = "idle"
  /\ deletedInUse = FALSE
  /\ foreignDeleted = FALSE

TypeOK ==
  /\ row \in {"old", "dropped", "new"}
  /\ srcT \in {"old", "new", "none"} /\ srcG \in {"old", "none"}
  /\ markT \in BOOLEAN /\ markG \in BOOLEAN
  /\ copy \in {"none", "pending", "removing", "complete"}
  /\ keptT \in BOOLEAN /\ keptG \in BOOLEAN /\ newLive \in BOOLEAN
  /\ forgotten \in BOOLEAN /\ adopted \in BOOLEAN
  /\ deletedInUse \in BOOLEAN /\ foreignDeleted \in BOOLEAN
  /\ pc \in {"idle", "copied", "markedT", "marked", "removing", "deletedG", "moved"}

(* A re-run rewrites its own copies as pending (copyOf). *)
Copy ==
  /\ Fixing
  /\ row = "old" /\ pc = "idle" /\ srcT = "old"
  /\ copy' = "pending" /\ pc' = "copied"
  /\ UNCHANGED <<row, srcT, srcG, markT, markG, keptT, keptG, newLive, forgotten, adopted, deletedInUse, foreignDeleted>>

MarkSourceT ==
  /\ Fixing /\ Mode # "noSourceMark"
  /\ pc = "copied"
  /\ markT' = TRUE /\ pc' = "markedT"
  /\ UNCHANGED <<row, srcT, srcG, markG, copy, keptT, keptG, newLive, forgotten, adopted, deletedInUse, foreignDeleted>>

MarkSourceG ==
  /\ Fixing /\ Mode # "noSourceMark"
  /\ pc = "markedT"
  /\ markG' = (srcG = "old") /\ pc' = "marked"
  /\ UNCHANGED <<row, srcT, srcG, markT, copy, keptT, keptG, newLive, forgotten, adopted, deletedInUse, foreignDeleted>>

SkipSourceMarks ==
  /\ Mode = "noSourceMark"
  /\ pc = "copied"
  /\ pc' = "marked"
  /\ UNCHANGED <<row, srcT, srcG, markT, markG, copy, keptT, keptG, newLive, forgotten, adopted, deletedInUse, foreignDeleted>>

MarkRemoving ==
  /\ pc = "marked"
  /\ copy' = "removing" /\ pc' = "removing"
  /\ UNCHANGED <<row, srcT, srcG, markT, markG, keptT, keptG, newLive, forgotten, adopted, deletedInUse, foreignDeleted>>

DeleteG ==
  /\ pc = "removing"
  /\ srcG' = "none" /\ markG' = FALSE /\ pc' = "deletedG"
  /\ UNCHANGED <<row, srcT, markT, copy, keptT, keptG, newLive, forgotten, adopted, deletedInUse, foreignDeleted>>

DeleteT ==
  /\ pc = "deletedG"
  /\ srcT' = "none" /\ markT' = FALSE /\ pc' = "moved"
  /\ UNCHANGED <<row, srcG, markG, copy, keptT, keptG, newLive, forgotten, adopted, deletedInUse, foreignDeleted>>

DeleteFirst ==
  /\ Mode = "deleteFirst"
  /\ row = "old" /\ pc = "idle" /\ srcT = "old"
  /\ srcT' = "none" /\ srcG' = "none" /\ pc' = "copied"
  /\ UNCHANGED <<row, markT, markG, copy, keptT, keptG, newLive, forgotten, adopted, deletedInUse, foreignDeleted>>

CopyAfterDelete ==
  /\ Mode = "deleteFirst"
  /\ row = "old" /\ pc = "copied"
  /\ copy' = "complete" /\ pc' = "moved"
  /\ UNCHANGED <<row, srcT, srcG, markT, markG, keptT, keptG, newLive, forgotten, adopted, deletedInUse, foreignDeleted>>

(* After the sources went: in the run, or in any Retain arm of the id that finds
   no child record. *)
Complete ==
  /\ Fixing
  /\ row \in {"old", "new"} /\ srcT = "none" /\ srcG = "none"
  /\ copy \in (IF Mode = "noMark" THEN {"pending", "removing"} ELSE {"removing"})
  /\ copy' = "complete"
  /\ UNCHANGED <<row, srcT, srcG, markT, markG, keptT, keptG, newLive, forgotten, adopted, pc, deletedInUse, foreignDeleted>>

DropRow ==
  /\ row = "old"
  /\ \/ Mode = "none"
     \/ Fixing /\ srcT = "none" /\ copy \notin {"pending", "removing"}
     \/ Mode = "deleteFirst" /\ pc = "moved"
  /\ row' = "dropped" /\ pc' = "idle"
  /\ UNCHANGED <<srcT, srcG, markT, markG, copy, keptT, keptG, newLive, forgotten, adopted, deletedInUse, foreignDeleted>>

Crash ==
  /\ pc # "idle"
  /\ PartialOnly => pc = "deletedG"
  /\ pc' = "idle"
  /\ UNCHANGED <<row, srcT, srcG, markT, markG, copy, keptT, keptG, newLive, forgotten, adopted, deletedInUse, foreignDeleted>>

(* A marked source refuses; a moved G reports success and keeps nothing. *)
DeleteOld ==
  /\ row = "old" /\ srcT = "old" /\ pc = "idle"
  /\ ~markT /\ ~markG
  /\ row' = "dropped" /\ srcT' = "none" /\ srcG' = "none"
  /\ keptT' = FALSE /\ keptG' = (keptG /\ srcG = "none")
  /\ UNCHANGED <<markT, markG, copy, newLive, forgotten, adopted, pc, deletedInUse, foreignDeleted>>

UpdateRow ==
  /\ row = "old" /\ srcT = "old" /\ pc = "idle"
  /\ (Mode \notin {"noUpdateRefusal", "none", "deleteFirst"}) => (~markT /\ ~markG)
  /\ markT' = FALSE /\ markG' = FALSE
  /\ UNCHANGED <<row, srcT, srcG, copy, keptT, keptG, newLive, forgotten, adopted, pc, deletedInUse, foreignDeleted>>

ReAddFails ==
  /\ row = "dropped" /\ srcT = "none"
  /\ row' = "new"
  /\ UNCHANGED <<srcT, srcG, markT, markG, copy, keptT, keptG, newLive, forgotten, adopted, pc, deletedInUse, foreignDeleted>>

ReAdd ==
  /\ row = "dropped"
  /\ IF srcT = "old"
       THEN /\ Mode \in {"none", "noRefuse"}
            /\ row' = "new" /\ adopted' = TRUE
            /\ UNCHANGED <<srcT, srcG, markT, markG, copy, keptT, keptG, newLive, forgotten, pc, deletedInUse, foreignDeleted>>
       ELSE /\ row' = "new" /\ srcT' = "new" /\ newLive' = ~keptT
            /\ UNCHANGED <<srcG, markT, markG, copy, keptT, keptG, forgotten, adopted, pc, deletedInUse, foreignDeleted>>

Rollback ==
  /\ row = "new"
  /\ row' = "dropped" /\ srcT' = "none" /\ adopted' = FALSE /\ newLive' = FALSE
  /\ srcG' = (IF adopted THEN "none" ELSE srcG)
  /\ keptT' = (keptT /\ ~adopted) /\ keptG' = (keptG /\ ~adopted)
  /\ UNCHANGED <<markT, markG, copy, forgotten, pc, deletedInUse, foreignDeleted>>

CopyDestroyable ==
  CASE Mode \in {"fixed", "noRefuse", "deleteFirst", "noMark", "noSourceMark", "noUpdateRefusal"} -> copy = "complete"
    [] Mode = "noComplete" -> copy # "none" /\ srcT # "old"
    [] OTHER -> copy # "none"

(* The copy names the kept resources' physical ids; with them gone, a
   re-created resource under the same names is what it deletes. *)
DestroyCopy ==
  /\ CopyDestroyable
  /\ deletedInUse' = (deletedInUse \/ (keptT /\ srcT = "old"))
  /\ foreignDeleted' = (foreignDeleted \/ (~keptT /\ newLive))
  /\ copy' = "none" /\ keptT' = FALSE /\ keptG' = FALSE /\ newLive' = (newLive /\ keptT)
  /\ UNCHANGED <<row, srcT, srcG, markT, markG, forgotten, adopted, pc>>

Forget ==
  /\ row = "dropped" /\ srcT = "old" /\ copy = "none"
  /\ srcT' = "none" /\ srcG' = "none" /\ forgotten' = TRUE
  /\ UNCHANGED <<row, markT, markG, copy, keptT, keptG, newLive, adopted, pc, deletedInUse, foreignDeleted>>

DestroySource ==
  /\ row = "dropped" /\ srcT = "old" /\ copy = "none"
  /\ srcT' = "none" /\ srcG' = "none" /\ keptT' = FALSE /\ keptG' = FALSE
  /\ UNCHANGED <<row, markT, markG, copy, newLive, forgotten, adopted, pc, deletedInUse, foreignDeleted>>

Next ==
  \/ Copy \/ MarkSourceT \/ MarkSourceG \/ SkipSourceMarks \/ MarkRemoving
  \/ DeleteG \/ DeleteT \/ DeleteFirst \/ CopyAfterDelete \/ Complete \/ DropRow
  \/ Crash \/ DeleteOld \/ UpdateRow \/ ReAddFails \/ ReAdd \/ Rollback \/ DestroyCopy
  \/ Forget \/ DestroySource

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
   to forget them; a copy names them only while it may still complete. *)
KeptNamed ==
  /\ keptT => (srcT = "old" \/ copy # "none" \/ forgotten)
  /\ keptG => (srcG = "old" \/ copy # "none" \/ forgotten)
=============================================================================
