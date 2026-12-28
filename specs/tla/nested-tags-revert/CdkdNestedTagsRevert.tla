----------------------- MODULE CdkdNestedTagsRevert -----------------------
(* Stack tags over a chain of nested stacks, R -> 1 -> 2 -> 3, and a deploy
   that fails after the nested stacks ran and is rolled back (go-to-k/cdkd#9538).
   Each stack's record holds the tags its nested stack's resources were last
   deployed with (`nestedStackTags`); a deploy runs a nested stack whose row
   reads the same only when those tags differ from the deploy's.  A nested
   stack's own run succeeds and saves its record before the root fails, so
   the rollback must put that record back as the resources go back.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/deployment/nested-stack-tags.ts
     src/deployment/nested-pending-snapshot.ts
     src/deployment/nested-child-journal.ts

   Code map:
     Runs(t)        nested-stack-tags.ts#nestedRowsNeedingTagRun: a level runs
                    when its parent ran and the parent's record holds other
                    tags for it.  `"none"` is a deploy with no tags: a record
                    without the field holds it too.
     Deploy(t)      a deploy that succeeds: every level that ran saves `t`
                    for its own row (nested-stack-tags.ts#recordNestedStackTags).
     Fail(t, o)     the same deploy, the root failing after every level ran,
                    then rolled back (automatic or `cdkd rollback`), which
                    puts each level's resources back.  Each level that ran
                    snapshotted its record in its journal
                    (nested-pending-snapshot.ts#nestedPendingSnapshot); `o`:
                    levels whose snapshot an older binary wrote without the
                    tags.  The revert of a level
                    (nested-child-journal.ts#revertNestedChildFromJournal,
                    nested-pending-snapshot.ts#restoreNestedStackTags) puts
                    the snapshot back (`Restore`), or, when the snapshot
                    lacks it, records `Unknown`
                    (nested-pending-snapshot.ts#UNKNOWN_NESTED_STACK_TAGS),
                    which no deploy's tags equal (`Unknown = "unknown"`;
                    `"none"` is dropping the field instead).
     Killed(t)      the rollback killed after every level's resources were put
                    back and before the levels' records were saved.
                    `MarkFirst`: each level's revert saved `Unknown` before
                    its first step (nested-pending-snapshot.ts#nestedStackTagsMoved).

   ASSUMPTIONS: the root's record is never saved by a failed deploy; a
   level's own failure is outside this model (it saves no record); every
   revert step succeeds (a skipped one is reported for attention by hand,
   and the code then records `Unknown` as well); a kill that leaves some
   resource at the failed deploy's tags leaves the root's rollback
   unfinished, which is outside this model; three tag values suffice, since
   a deploy compares equal or not equal. *)
EXTENDS Naturals

CONSTANTS Restore, MarkFirst, Unknown, Tags, Depth

NoDeploy == "failed"
Levels == 1..Depth
Records == 0..(Depth - 1)

VARIABLES recorded, applied, lastOk

vars == <<recorded, applied, lastOk>>

Init ==
  /\ \E t \in Tags :
       /\ recorded = [l \in Records |-> t]
       /\ applied = [l \in Levels |-> t]
       /\ lastOk = t

Runs(t) == {l \in Levels : \A k \in 0..(l - 1) : recorded[k] # t}

Deploy(t) ==
  /\ applied' = [l \in Levels |-> IF l \in Runs(t) THEN t ELSE applied[l]]
  /\ recorded' = [k \in Records |-> IF k = 0 \/ k \in Runs(t) THEN t ELSE recorded[k]]
  /\ lastOk' = t

Fail(t, o) ==
  LET ran == Runs(t) IN
  /\ o \subseteq ran
  /\ UNCHANGED applied
  /\ recorded' =
       [k \in Records |->
          IF k = 0 \/ k \notin ran THEN recorded[k]
          ELSE IF ~Restore THEN t
          ELSE IF k \notin o THEN recorded[k]
          ELSE Unknown]
  /\ lastOk' = NoDeploy

Killed(t) ==
  LET ran == Runs(t) IN
  /\ UNCHANGED applied
  /\ recorded' =
       [k \in Records |->
          IF k = 0 \/ k \notin ran THEN recorded[k]
          ELSE IF MarkFirst THEN Unknown
          ELSE t]
  /\ lastOk' = NoDeploy

Next ==
  \E t \in Tags :
    \/ Deploy(t)
    \/ \E o \in SUBSET Levels : Fail(t, o)
    \/ Killed(t)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ recorded \in [Records -> Tags \cup {Unknown}]
  /\ applied \in [Levels -> Tags]
  /\ lastOk \in Tags \cup {NoDeploy}

\* A deploy that succeeds leaves every nested stack's resources with its tags.
TaggedAfterSuccess ==
  lastOk # NoDeploy => \A l \in Levels : applied[l] = lastOk
=============================================================================
