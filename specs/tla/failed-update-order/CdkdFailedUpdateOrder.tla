------------------------- MODULE CdkdFailedUpdateOrder -------------------------
(* When a rollback reverts the Update that failed, next to the operations that
   completed.  F is the failed Update, AWS holding its attempt.  A completed in
   place and F's old configuration depends on it (an ECS service's target
   group).  B completed in place too and its old configuration depends on A, so
   AWS takes its revert only after A's.  R was replaced and the attempt uses its new copy (the service's task
   definition).

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/deployment/rollback-executor/reverts-ahead.ts
     src/deployment/rollback-executor/reverts-ahead-run.ts
     src/deployment/rollback-executor/replay-completed.ts
     src/deployment/nested-child-failed-passes.ts

   SCENARIO (chosen in Init):
     rFirst   the replay's own order has R's reversal before A's revert
     behindR  A's revert waits for R's reversal (A's old record depends on R)
     inUse    AWS refuses A's revert while it holds F's attempt (a capacity
              provider the attempted service uses)

   Code map:
     Ahead   reverts-ahead.ts#revertsAhead puts A and B before F and every other step,
             unless A waits for a step that is no in-place revert (behindR);
             FALSE: F goes first, always.
     Again   reverts-ahead-run.ts#RevertsAheadRun: a revert AWS refused there
             runs once more right after F.
     Park    #waitsForRefused: what waits for a refused revert is not sent
             before it, but runs behind F too; FALSE: it is sent at once.
             Should a step other than F come next (F waits for more),
             #beforeStep runs both first.  Not modelled: F is always next here.

   AWS: F's revert settles only on A's old configuration.  R's new copy is not
   deleted under an attempt that uses it (delete-gate.ts holds it).

   Not modelled: a secret F reads or is that a revert generates again, an
   account-wide setting before A, and a step held for a newer deploy; each keeps
   the order from before. Only a revert AWS refuses as in use runs
   again, never one of an ECS service, a parameter or a secret. *)
EXTENDS Sequences, Naturals
CONSTANTS Ahead, Again, Park

VARIABLES rFirst, behindR, inUse, steps, a, b, r, f
vars == <<rFirst, behindR, inUse, steps, a, b, r, f>>

Completed == IF rFirst \/ behindR THEN <<"R", "A", "B">> ELSE <<"A", "B", "R">>
AGoesAhead == Ahead /\ ~behindR

Init ==
  /\ rFirst \in BOOLEAN /\ behindR \in BOOLEAN /\ inUse \in BOOLEAN
  /\ steps = IF AGoesAhead THEN <<"A", "B", "F", "R">> ELSE <<"F">> \o Completed
  /\ a = "new" /\ b = "new" /\ r = "new" /\ f = "attempt"

RevertF ==
  /\ Head(steps) = "F"
  /\ f' = IF a = "old" THEN "old" ELSE "unsettled"
  /\ steps' = (IF a = "refused" /\ Again THEN <<"A">> ELSE <<>>)
              \o (IF b = "parked" THEN <<"B">> ELSE <<>>) \o Tail(steps)
  /\ UNCHANGED <<a, b, r>>

RevertA ==
  /\ Head(steps) = "A"
  /\ a' = IF inUse /\ f = "attempt" THEN "refused" ELSE "old"
  /\ steps' = Tail(steps)
  /\ UNCHANGED <<b, r, f>>

RevertB ==
  /\ Head(steps) = "B"
  /\ b' = IF a = "old" THEN "old"
          ELSE IF Park /\ a = "refused" /\ f = "attempt" THEN "parked" ELSE "failed"
  /\ steps' = Tail(steps)
  /\ UNCHANGED <<a, r, f>>

ReverseR ==
  /\ Head(steps) = "R"
  /\ r' = IF f = "attempt" THEN "held" ELSE "old"
  /\ steps' = Tail(steps)
  /\ UNCHANGED <<a, b, f>>

Next == /\ steps # <<>>
        /\ RevertF \/ RevertA \/ RevertB \/ ReverseR
        /\ UNCHANGED <<rFirst, behindR, inUse>>

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ a \in {"new", "refused", "old"}
  /\ b \in {"new", "parked", "failed", "old"}
  /\ r \in {"new", "held", "old"}
  /\ f \in {"attempt", "unsettled", "old"}

\* F meets the failed deploy's A only where no order could restore A first.
RevertSettles == f = "unsettled" => behindR \/ inUse
\* No completed operation is left behind, whatever went first.
AllRestored == steps = <<>> => a = "old" /\ b = "old" /\ r = "old"
=============================================================================
