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
     src/cli/commands/nested-child-record-mark.ts
     src/state/nested-child-record.ts
     src/deployment/deploy-engine/execute/unsettled-child.ts

   Code map:
     Runs(v)        the parent's plan: the child's row changed or is marked, or (Check, main)
                    unfinished-nested-children.ts#unfinishedNestedChildren finds
                    its update unfinished in the two journals.
     Deploy(v)      a successful deploy; its settle deletes every journal
                    (nested-child-journal.ts#dropNestedChildJournals).
     Fail(v, c, x)  a --no-rollback failure inside the child: `c`: `a` completed
                    before the update of `b` failed; `x`: that update reached AWS
                    all the same, which the child's record marks unsettled.
     FailClean(v, u, x)  a failure the automatic rollback reverted: the child's
                    journal keeps a segment (auto-rollback-clean) that names
                    only the refused update.  `u`: AWS did not take back `b`,
                    which holds `x`, and only the child's record says so; the
                    row is marked (Mark, main):
                    execute/unsettled-child.ts#markRowOfUnsettledChild.
     Unfinished     unfinished-nested-children.ts#segmentLeftUnfinished.  It
                    passes over that refused update (IgnoreClean, main).
     RevertFailed   `rollback --revert-failed`: the child's completed operations
                    are replayed, and so is its failed one (RevertLeft, main):
                    nested-child-failed-ops.ts#nestedChildFailedOps.
     RevertPart     the same command, which put `b` back and saved the child's
                    state, then failed or was killed.  It then drops the entry
                    from the child's journal (Strip, main):
                    nested-child-failed-ops.ts#dropHandledChildFailedOps.  A kill
                    before that write is the step with the entry kept: the next
                    run sends the same value again.
     DriftRevert(x) `cdkd drift --revert` of `b` that stopped partway: AWS may hold
                    any value, and only the child's record says so.  It marks the
                    row (Mark, main), which makes the parent's plan run the child
                    until a deploy records the row again.  A mark is never a
                    change of the row itself:
                    nested-child-record-mark.ts#markNestedRowsForNextDeploy.
                    `cdkd state orphan --resource` marks it the same way.
     Edit           `b` is changed by hand between two runs.
     Rollback       a plain `rollback`, which drops the parent's record of the
                    failed update.  It is refused while the child holds completed
                    operations, and (RefuseLeft, main) one that may have reached
                    AWS: unfinished-nested-children.ts#failedChildHoldsOperations.

   Not modelled: a process killed before it writes a journal, a journal that
   cannot be written or read, more than one nested level (each level's engine
   makes the same decision), a revert AWS refuses (it keeps every journal), a
   nested stack that cannot run because cdkd holds no value of a masked
   parameter or would refuse a deploy that runs it (the deploy says so and goes
   on), and a failed update that reached
   AWS without the provider marking it, which a stack without nesting does not
   see either.  Nor a run that succeeds while AWS did not take a value: it marks
   the row the same way. *)
EXTENDS Naturals

CONSTANTS Check, RevertLeft, RefuseLeft, IgnoreClean, Strip, Mark

Values == 1..3
None == 0
Hand == 4

VARIABLES a, b, childA, childB, unsettledB, parentRec, parentJ, before, cleanJ, part, lost, done, want, mark

vars == <<a, b, childA, childB, unsettledB, parentRec, parentJ, before, cleanJ, part, lost, done, want, mark>>

Init ==
  /\ a = 1 /\ b = 1 /\ childA = 1 /\ childB = 1 /\ unsettledB = FALSE
  /\ parentRec = 1 /\ parentJ = FALSE /\ before = None /\ cleanJ = FALSE
  /\ part = FALSE /\ lost = FALSE /\ done = TRUE /\ want = 1 /\ mark = FALSE

\* `before`: what `a` held before the oldest failure in the child's journal.
\* `cleanJ`: that journal keeps the segment of an automatic rollback.
\* `part`: a revert finished `b` and its journal write, but not the whole command.
\* `lost`: a revert wrote over a change made by hand after `b` was reverted.
Holds(left) == before # None \/ (left /\ unsettledB) \/ (~IgnoreClean /\ cleanJ)
Unfinished == parentJ /\ Holds(TRUE)
Runs(v) == v # parentRec \/ mark \/ (Check /\ Unfinished)
Refuses == Holds(RefuseLeft)

Deploy(v) ==
  /\ IF Runs(v) THEN a' = v /\ childA' = v /\ b' = v /\ childB' = v /\ unsettledB' = FALSE
                ELSE UNCHANGED <<a, b, childA, childB, unsettledB>>
  /\ parentRec' = v /\ parentJ' = FALSE /\ before' = None /\ cleanJ' = FALSE
  /\ part' = FALSE /\ done' = TRUE /\ want' = v /\ mark' = FALSE /\ UNCHANGED lost

Fail(v, c, x) ==
  /\ Runs(v)
  /\ IF c THEN a' = v /\ childA' = v ELSE UNCHANGED <<a, childA>>
  /\ b' = IF x THEN v ELSE b
  /\ unsettledB' = (unsettledB \/ x)
  /\ parentJ' = TRUE /\ before' = IF c /\ before = None THEN childA ELSE before
  /\ part' = FALSE /\ done' = FALSE /\ UNCHANGED <<childB, parentRec, cleanJ, lost, want, mark>>

FailClean(v, u, x) ==
  /\ Runs(v)
  /\ parentJ' = TRUE /\ cleanJ' = TRUE /\ done' = FALSE
  /\ b' = IF u THEN x ELSE b
  /\ mark' = (mark \/ (Mark /\ u)) /\ part' = (part /\ ~u)
  /\ UNCHANGED <<a, childA, childB, unsettledB, parentRec, before, lost, want>>

RevertFailed ==
  /\ parentJ
  /\ IF before # None THEN a' = before /\ childA' = before ELSE UNCHANGED <<a, childA>>
  /\ IF RevertLeft /\ unsettledB THEN b' = childB /\ unsettledB' = FALSE
                                 ELSE UNCHANGED <<b, unsettledB>>
  /\ parentJ' = FALSE /\ before' = None /\ cleanJ' = FALSE
  /\ lost' = (lost \/ (part /\ RevertLeft /\ unsettledB /\ b = Hand))
  /\ part' = FALSE /\ done' = FALSE /\ UNCHANGED <<childB, parentRec, want, mark>>

RevertPart ==
  /\ parentJ /\ RevertLeft /\ unsettledB /\ ~part
  /\ b' = childB /\ unsettledB' = ~Strip /\ part' = TRUE /\ done' = FALSE
  /\ UNCHANGED <<a, childA, childB, parentRec, parentJ, before, cleanJ, lost, want, mark>>

Edit ==
  /\ part /\ b' = Hand
  /\ UNCHANGED <<a, childA, childB, unsettledB, parentRec, parentJ, before, cleanJ, part, lost, done, want, mark>>

DriftRevert(x) ==
  /\ ~parentJ
  /\ b' = x /\ mark' = (mark \/ Mark)
  /\ part' = FALSE /\ done' = FALSE
  /\ UNCHANGED <<a, childA, childB, unsettledB, parentRec, parentJ, before, cleanJ, lost, want>>

Rollback ==
  /\ parentJ /\ ~Refuses
  /\ parentJ' = FALSE /\ cleanJ' = FALSE /\ done' = FALSE
  /\ UNCHANGED <<a, b, childA, childB, unsettledB, parentRec, before, part, lost, want, mark>>

Next ==
  \/ \E v \in Values : Deploy(v)
  \/ \E v \in Values, u \in BOOLEAN, x \in Values : FailClean(v, u, x)
  \/ \E v \in Values, c \in BOOLEAN, x \in BOOLEAN : Fail(v, c, x)
  \/ RevertFailed \/ RevertPart \/ Edit \/ Rollback
  \/ \E x \in Values : DriftRevert(x)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ a \in Values /\ b \in Values \cup {Hand} /\ childA \in Values /\ childB \in Values
  /\ parentRec \in Values /\ before \in Values \cup {None} /\ want \in Values
  /\ unsettledB \in BOOLEAN /\ parentJ \in BOOLEAN /\ cleanJ \in BOOLEAN /\ part \in BOOLEAN
  /\ lost \in BOOLEAN /\ done \in BOOLEAN /\ mark \in BOOLEAN

\* A deploy that reports success leaves the template's values in AWS, but for a
\* change made by hand to a resource it had nothing to do to.
SuccessIsDeployed == done => a = want /\ b \in {want, Hand}

\* Running a revert again never undoes a change made after it reverted `b`.
KeepsLaterChange == ~lost

\* A child that holds nothing of a failed deploy is not run again, and a plain
\* rollback of its parent is not refused.
RevertedIsFinished ==
  (parentJ /\ a = parentRec /\ b = parentRec /\ before = None /\ ~unsettledB /\ ~mark) =>
    ~Runs(parentRec) /\ ~Refuses
=============================================================================
