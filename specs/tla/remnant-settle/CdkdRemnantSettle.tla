------------------------- MODULE CdkdRemnantSettle -------------------------
(* A Cloud Control CREATE that reports FAILED while the resource it
   materialized is still in its own create (go-to-k/cdkd#8063).  The
   `AWS::VpcLattice::TargetGroup` handler failed its create with "same client
   token as a previous, but non-identical request" and the target group it had
   made read CREATE_IN_PROGRESS 15 s later; VPC Lattice refuses a delete until
   that state ends ("Invalid resource status for this operation ... status:
   CREATE_IN_PROGRESS").  cdkd deletes the remnant of a failed create, because
   nothing records it: sent once, the refused delete left it in AWS and out of
   state, and the rollback could not delete the VPC it sat in.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/provisioning/cloud-control/create.ts

   Code map:
     Fail     create.ts:190 the create's catch: cleanupFailedCreateRemnant
     Send     create.ts:455 deleteRemnantOnceSettled: one delete per attempt
     Refused  create.ts:462 a handler refusal (isRemnantDeleteRefusal,
              create.ts:428) other than not-found is re-sent after the next
              REMNANT_DELETE_RETRY_DELAYS_MS delay, create.ts:473 (Budget =
              its length, 4)
     Warn     create.ts:465 the schedule spent: the last refusal is thrown
              and warned "Failed to delete the remnant"

   AWS traits (per run):
     pc       ticks the remnant stays in its own create (0..Bound); a delete
              sent while pc > 0 is refused
     genuine  a refusal no wait clears (the remnant is in use): the same
              handler verdict, so cdkd cannot tell the two apart

   Time: one re-send delay is at least one tick (the shortest delay, 5 s, is
   a third of the measured 15 s; Bound = 3 bounds the 60 s schedule).  A Tick
   may also fire anywhere else (env). *)
EXTENDS Naturals

CONSTANTS Bound, Budget

VARIABLES pc, genuine, phase, sends, gone, result

vars == <<pc, genuine, phase, sends, gone, result>>

Init ==
  /\ pc \in 0..Bound /\ genuine \in BOOLEAN
  /\ phase = "delete" /\ sends = 0 /\ gone = FALSE /\ result = "none"

Tick ==
  /\ pc > 0
  /\ pc' = pc - 1
  /\ UNCHANGED <<genuine, phase, sends, gone, result>>

\* One DeleteResource and its verdict.
Send ==
  /\ phase = "delete"
  /\ IF pc = 0 /\ ~genuine
       THEN /\ gone' = TRUE /\ phase' = "done" /\ result' = "clean"
            /\ UNCHANGED sends
       ELSE IF sends < Budget
              THEN /\ phase' = "wait" /\ sends' = sends + 1
                   /\ UNCHANGED <<gone, result>>
              ELSE /\ phase' = "done" /\ result' = "warned"
                   /\ UNCHANGED <<gone, sends>>
  /\ UNCHANGED <<pc, genuine>>

\* The delay before the re-send: at least one tick passes.
Wait ==
  /\ phase = "wait"
  /\ pc' = IF pc > 0 THEN pc - 1 ELSE 0
  /\ phase' = "delete"
  /\ UNCHANGED <<genuine, sends, gone, result>>

Done == phase = "done" /\ UNCHANGED vars

Next == Tick \/ Send \/ Wait \/ Done

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ pc \in 0..Bound /\ genuine \in BOOLEAN
  /\ phase \in {"delete", "wait", "done"}
  /\ sends \in 0..Budget
  /\ result \in {"none", "clean", "warned"}

\* A remnant only still in its own create is never left behind.
NoSettlingRemnantLeft == result = "warned" => genuine
\* A remnant reported clean is gone from AWS.
CleanMeansGone == result = "clean" => gone
=============================================================================
