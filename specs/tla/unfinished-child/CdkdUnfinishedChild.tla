------------------------ MODULE CdkdUnfinishedChild ------------------------
(* A nested stack's update that fails partway, and what the next deploys and a
   `cdkd rollback --revert-failed` do with it (go-to-k/cdkd#9311).  The parent
   records the child only when the child's update succeeds, so its diff cannot
   see what a failed update left in the child.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/deployment/unfinished-nested-children.ts
     src/deployment/nested-child-failed-ops.ts
     src/deployment/nested-child-journal.ts
     src/cli/commands/rollback/replay.ts

   Code map:
     Runs(v)        the parent's plan: the child's row changed, or (Check, main)
                    unfinished-nested-children.ts#unfinishedNestedChildren finds
                    its update unfinished in the two journals.
     Deploy(v)      a successful deploy; its settle deletes every journal
                    (nested-child-journal.ts#dropNestedChildJournals).
     Fail(v, c, x)  a --no-rollback failure inside the child: `c`: `a` completed
                    before the update of `b` failed; `x`: that update reached AWS
                    all the same, which the child's record marks unsettled.
     FailClean(v)   a failure the automatic rollback reverted: the child's
                    journal keeps a segment (auto-rollback-clean) that names
                    only the refused update.
     Unfinished     unfinished-nested-children.ts#segmentLeftUnfinished.  It
                    passes over that refused update (IgnoreClean, main).
     RevertFailed   `rollback --revert-failed`: the child's completed operations
                    are replayed, and so is its failed one (RevertLeft, main):
                    nested-child-failed-ops.ts#nestedChildFailedOps.
     Rollback       a plain `rollback`, which drops the parent's record of the
                    failed update.  It is refused while the child holds completed
                    operations, and (RefuseLeft, main) one that may have reached
                    AWS: unfinished-nested-children.ts#failedChildHoldsOperations.

   Not modelled: a process killed before it writes a journal, a journal that
   cannot be written or read, more than one nested level (each level's engine
   makes the same decision), a revert AWS refuses (it keeps every journal), a
   nested stack that cannot run because cdkd holds no value of a masked
   parameter (the deploy says so and goes on), and a failed update that reached
   AWS without the provider marking it, which a stack without nesting does not
   see either. *)
EXTENDS Naturals

CONSTANTS Check, RevertLeft, RefuseLeft, IgnoreClean

Values == 1..3
None == 0

VARIABLES a, b, childA, childB, unsettledB, parentRec, parentJ, before, cleanJ, done, want

vars == <<a, b, childA, childB, unsettledB, parentRec, parentJ, before, cleanJ, done, want>>

Init ==
  /\ a = 1 /\ b = 1 /\ childA = 1 /\ childB = 1 /\ unsettledB = FALSE
  /\ parentRec = 1 /\ parentJ = FALSE /\ before = None /\ cleanJ = FALSE
  /\ done = TRUE /\ want = 1

\* `before`: what `a` held before the oldest failure in the child's journal.
\* `cleanJ`: that journal keeps the segment of an automatic rollback.
Holds(left) == before # None \/ (left /\ unsettledB) \/ (~IgnoreClean /\ cleanJ)
Unfinished == parentJ /\ Holds(TRUE)
Runs(v) == v # parentRec \/ (Check /\ Unfinished)
Refuses == Holds(RefuseLeft)

Deploy(v) ==
  /\ IF Runs(v) THEN a' = v /\ childA' = v /\ b' = v /\ childB' = v /\ unsettledB' = FALSE
                ELSE UNCHANGED <<a, b, childA, childB, unsettledB>>
  /\ parentRec' = v /\ parentJ' = FALSE /\ before' = None /\ cleanJ' = FALSE
  /\ done' = TRUE /\ want' = v

Fail(v, c, x) ==
  /\ Runs(v)
  /\ IF c THEN a' = v /\ childA' = v ELSE UNCHANGED <<a, childA>>
  /\ b' = IF x THEN v ELSE b
  /\ unsettledB' = (unsettledB \/ x)
  /\ parentJ' = TRUE /\ before' = IF c /\ before = None THEN childA ELSE before
  /\ done' = FALSE /\ UNCHANGED <<childB, parentRec, cleanJ, want>>

FailClean(v) ==
  /\ Runs(v)
  /\ parentJ' = TRUE /\ cleanJ' = TRUE /\ done' = FALSE
  /\ UNCHANGED <<a, b, childA, childB, unsettledB, parentRec, before, want>>

RevertFailed ==
  /\ parentJ
  /\ IF before # None THEN a' = before /\ childA' = before ELSE UNCHANGED <<a, childA>>
  /\ IF RevertLeft /\ unsettledB THEN b' = childB /\ unsettledB' = FALSE
                                 ELSE UNCHANGED <<b, unsettledB>>
  /\ parentJ' = FALSE /\ before' = None /\ cleanJ' = FALSE
  /\ done' = FALSE /\ UNCHANGED <<childB, parentRec, want>>

Rollback ==
  /\ parentJ /\ ~Refuses
  /\ parentJ' = FALSE /\ cleanJ' = FALSE /\ done' = FALSE
  /\ UNCHANGED <<a, b, childA, childB, unsettledB, parentRec, before, want>>

Next ==
  \/ \E v \in Values : Deploy(v) \/ FailClean(v)
  \/ \E v \in Values, c \in BOOLEAN, x \in BOOLEAN : Fail(v, c, x)
  \/ RevertFailed \/ Rollback

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ a \in Values /\ b \in Values /\ childA \in Values /\ childB \in Values
  /\ parentRec \in Values /\ before \in Values \cup {None} /\ want \in Values
  /\ unsettledB \in BOOLEAN /\ parentJ \in BOOLEAN /\ cleanJ \in BOOLEAN /\ done \in BOOLEAN

\* A deploy that reports success leaves the template's values in AWS.
SuccessIsDeployed == done => a = want /\ b = want

\* A child that holds nothing of a failed deploy is not run again, and a plain
\* rollback of its parent is not refused.
RevertedIsFinished ==
  (parentJ /\ a = parentRec /\ b = parentRec /\ before = None /\ ~unsettledB) =>
    ~Runs(parentRec) /\ ~Refuses
=============================================================================
