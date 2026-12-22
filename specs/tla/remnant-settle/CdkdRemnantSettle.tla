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
     src/provisioning/cloud-control/handler-settle.ts

   Code map:
     Fail     create.ts#createInIdLogScope the create's catch: cleanupFailedCreateRemnant
     Check    create.ts#cleanupFailedCreateRemnant a sibling's key or an unmeasured protection
              vetoes cleanup (#8310). A claim may precede the FAILED event.
              A multi-location canary's name cannot prove ownership
              (#8375). The same name can now belong to another canary.
     Send     create.ts#deleteRemnantOnceSettled: one delete per attempt
     Refused  create.ts#deleteRemnantOnceSettled a handler refusal with a settling code
              (handler-settle.ts#isSettlingDeleteRefusal) other than
              not-found is re-sent after the next
              REMNANT_DELETE_RETRY_DELAYS_MS delay, create.ts#deleteRemnantOnceSettled (Budget =
              its length, 4); a Ctrl-C during that wait ends it
     Not re-sent here: a NotStabilized refusal (create.ts#deleteRemnantOnceSettled):
              delete() spends the resource's shared re-send budget on it, so
              the two schedules never nest (handler-settle.ts#takeUnsettledDeleteResend).
     Missing  create.ts#cleanupFailedCreateRemnant only CodeDeploy naming the missing group
              itself permits a retry after a message-only miss (#1252).
              No such message confirms a delete for a companion sweep.
     Warn     create.ts#cleanupFailedCreateRemnant the schedule spent: the last refusal is thrown
              and warned "Failed to delete the remnant"
     retry    create.ts#stopRetry stops a replay of CREATE after
              unconfirmed cleanup, including skipped or abandoned deletes.
              Model a transient CREATE error which would otherwise retry.

   AWS traits (per run):
     speculative  the handler named a group it never created (#1252). No
              resource is settling or in use. Only this case can yield the
              service response naming the exact group as missing. A missing
              dependency is possible with or without a surviving resource.
     pc       ticks the remnant stays in its own create (0..Bound); a delete
              sent while pc > 0 is refused
     genuine  a refusal no wait clears (the remnant is in use): the same
              handler verdict, so cdkd cannot tell the two apart

   ASSUMPTION (unmeasured): NoSettlingRemnantLeft holds BY Bound <= Budget,
   i.e. it assumes a remnant leaves its own create within the 60 s schedule.
   Only "still CREATE_IN_PROGRESS 15 s after the create" was measured; a
   remnant that settles later is warned about exactly as before the fix.

   Time: one re-send delay is at least one tick (the shortest delay, 5 s, is
   a third of the measured 15 s; Bound = 3 bounds the 60 s schedule).  A Tick
   may also fire anywhere else (env). *)
EXTENDS Naturals

CONSTANTS Bound, Budget, Guard, StopUnconfirmed

VARIABLES pc, genuine, speculative, phase, sends, gone, result, holder, protected, multi, retry

vars == <<pc, genuine, speculative, phase, sends, gone, result, holder, protected, multi, retry>>

Init ==
  /\ multi \in BOOLEAN /\ retry = FALSE
  /\ pc \in 0..Bound /\ genuine \in BOOLEAN /\ speculative \in BOOLEAN
  /\ (speculative => (pc = 0 /\ ~genuine /\ ~multi))
  /\ holder \in {"free", "self", "recorded"} /\ protected \in BOOLEAN
  /\ phase = "failed" /\ sends = 0 /\ gone = FALSE /\ result = "none"

\* A parallel create reserves the identifier before the failure is handled.
Claim ==
  /\ phase = "failed" /\ holder = "free"
  /\ holder' = "sibling"
  /\ UNCHANGED <<pc, genuine, speculative, phase, sends, gone, result, protected, multi, retry>>

Check ==
  /\ phase = "failed"
  /\ IF (Guard /\ (holder \in {"recorded", "sibling"} \/ protected))
        \/ (StopUnconfirmed /\ multi)
       THEN /\ phase' = "done" /\ result' = "kept"
            /\ UNCHANGED holder
       ELSE /\ phase' = "delete" /\ holder' = holder /\ UNCHANGED result
  /\ UNCHANGED <<pc, genuine, speculative, sends, gone, protected, multi, retry>>

Tick ==
  /\ pc > 0
  /\ pc' = pc - 1
  /\ UNCHANGED <<genuine, speculative, phase, sends, gone, result, holder, protected, multi, retry>>

\* One DeleteResource and its verdict.
Send ==
  /\ phase = "delete"
  /\ IF pc = 0 /\ ~genuine
       THEN /\ gone' = TRUE /\ phase' = "done" /\ result' = "clean"
            /\ retry' = TRUE /\ UNCHANGED sends
       ELSE IF sends < Budget
              THEN /\ phase' = "wait" /\ sends' = sends + 1
                   /\ UNCHANGED <<gone, result, retry>>
              ELSE /\ phase' = "done" /\ result' = "warned"
                   /\ retry' = ~StopUnconfirmed
                   /\ UNCHANGED <<gone, sends>>
  /\ UNCHANGED <<pc, genuine, speculative, holder, protected, multi>>

\* A service-worded miss may refer to the exact speculative CodeDeploy
\* group (#1252), or to a dependency. Neither is a confirmed delete.
Missing ==
  /\ phase = "delete" /\ ~multi
  /\ result' \in IF speculative THEN {"missing-group", "unconfirmed"}
                ELSE {"unconfirmed"}
  /\ gone' = speculative
  /\ retry' = (result' = "missing-group" \/ ~StopUnconfirmed)
  /\ phase' = "done"
  /\ UNCHANGED <<pc, genuine, speculative, sends, holder, protected, multi>>

\* The delay before the re-send: at least one tick passes.
Wait ==
  /\ phase = "wait"
  /\ pc' = IF pc > 0 THEN pc - 1 ELSE 0
  /\ phase' = "delete"
  /\ UNCHANGED <<genuine, speculative, sends, gone, result, holder, protected, multi, retry>>

Done == phase = "done" /\ UNCHANGED vars

Next == Tick \/ Claim \/ Check \/ Send \/ Missing \/ Wait \/ Done

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ multi \in BOOLEAN /\ retry \in BOOLEAN
  /\ pc \in 0..Bound /\ genuine \in BOOLEAN /\ speculative \in BOOLEAN
  /\ (speculative => (pc = 0 /\ ~genuine /\ ~multi))
  /\ phase \in {"failed", "delete", "wait", "done"}
  /\ holder \in {"free", "self", "recorded", "sibling"} /\ protected \in BOOLEAN
  /\ sends \in 0..Budget
  /\ result \in {"none", "clean", "warned", "kept", "missing-group", "unconfirmed"}

\* Veto even the first attempt, without suppressing cleanup for our own claim.
SafeCleanup ==
  IF holder \in {"free", "self"} /\ ~protected /\ ~multi THEN result # "kept"
  ELSE ~gone /\ sends = 0 /\ (phase = "failed" \/ result = "kept")

\* A remnant only still in its own create is never left behind.
NoSettlingRemnantLeft == result = "warned" => genuine

\* No compensating delete on an unproven canary name, no replay over a survivor.
NoBlindRetry ==
  /\ (multi => (phase = "failed" \/ result = "kept"))
  /\ (retry => gone)
\* A remnant reported clean is gone from AWS.
CleanMeansGone == result = "clean" => gone
=============================================================================
