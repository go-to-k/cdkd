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
     src/provisioning/cloud-control/canary-remnant.ts

   Code map:
     Fail     create.ts#createInIdLogScope the create's catch: cleanupFailedCreateRemnant
     Check    create.ts#cleanupFailedCreateRemnant a sibling's key or an unmeasured protection
              vetoes cleanup (#8310). A claim may precede the FAILED event.
              A multi-location canary's name cannot prove ownership
              (#8375). The same name can now belong to another canary.
              Its state reason can: it holds the request id of the
              failure this create got (#9837, `proven`,
              canary-remnant.ts#canaryFailedAt).
              It is still kept when another Region has another holder of the
              name, or does not answer (canary-remnant.ts#notOursNow, `other`).
     Reread   canary-remnant.ts#deleteWhileItIsOurs the delete goes by name, so
              canary-remnant.ts#notOursNow reads the name in every Region
              before each send, the first one included. Another holder can
              take the name once ours is gone (Reuse).
     Denied   canary-remnant.ts#deleteWhileItIsOurs a denied delete is not sent
              again: "kept" when the request itself was denied, "unconfirmed"
              when the Cloud Control handler was, after some of its calls.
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
     proven   GetCanary answered, and the live canary shows the failure of
              this very request. A denied, throttled or mismatched read is
              FALSE, as is a canary another create made.
     other    a replica Region has another canary of the name, or its read
              failed. Measured: AWS leaves that canary alone. The model
              counts a delete sent then as one that reached it.
     denied   IAM denies the delete of a multi-location canary. For any other
              type a denial is a refusal no wait clears (`genuine`).
     lost     a delete that was applied, but whose answer was an error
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

CONSTANTS Bound, Budget, Guard, StopUnconfirmed, UseProof, Reread, CheckRegions

VARIABLES pc, genuine, speculative, phase, sends, gone, result, holder, protected, multi, retry, proven, foreign, hit, other, denied

vars == <<pc, genuine, speculative, phase, sends, gone, result, holder, protected, multi, retry, proven, foreign, hit, other, denied>>

Init ==
  /\ multi \in BOOLEAN /\ retry = FALSE
  /\ proven \in BOOLEAN /\ (proven => multi)
  /\ foreign = FALSE /\ hit = FALSE
  /\ other \in BOOLEAN /\ (other => proven)
  /\ denied \in BOOLEAN /\ (denied => multi)
  /\ pc \in 0..Bound /\ genuine \in BOOLEAN /\ speculative \in BOOLEAN
  /\ (speculative => (pc = 0 /\ ~genuine /\ ~multi))
  /\ holder \in {"free", "self", "recorded"} /\ protected \in BOOLEAN
  /\ phase = "failed" /\ sends = 0 /\ gone = FALSE /\ result = "none"

\* A parallel create reserves the identifier before the failure is handled.
Claim ==
  /\ phase = "failed" /\ holder = "free"
  /\ holder' = "sibling"
  /\ UNCHANGED <<pc, genuine, speculative, phase, sends, gone, result, protected, multi, retry, proven, foreign, hit, other, denied>>

Check ==
  /\ phase = "failed"
  /\ IF (Guard /\ (holder \in {"recorded", "sibling"} \/ protected))
        \/ (StopUnconfirmed /\ multi /\ ~(UseProof /\ proven))
        \/ (CheckRegions /\ other)
       THEN /\ phase' = "done" /\ result' = "kept"
            /\ UNCHANGED holder
       ELSE /\ phase' = "delete" /\ holder' = holder /\ UNCHANGED result
  /\ UNCHANGED <<pc, genuine, speculative, sends, gone, protected, multi, retry, proven, foreign, hit, other, denied>>

Tick ==
  /\ pc > 0
  /\ pc' = pc - 1
  /\ UNCHANGED <<genuine, speculative, phase, sends, gone, result, holder, protected, multi, retry, proven, foreign, hit, other, denied>>

\* A delete AWS applied but answered with an error, after which the name is
\* free for another create.
Lost ==
  /\ phase = "delete" /\ multi /\ ~denied /\ ~gone /\ pc = 0 /\ ~genuine /\ sends < Budget
  /\ gone' = TRUE /\ phase' = "wait" /\ sends' = sends + 1
  /\ UNCHANGED <<pc, genuine, speculative, result, holder, protected, multi, retry, proven, foreign, hit, other, denied>>

Reuse ==
  /\ multi /\ gone /\ ~foreign /\ phase # "done"
  /\ foreign' = TRUE
  /\ UNCHANGED <<pc, genuine, speculative, phase, sends, gone, result, holder, protected, multi, retry, proven, hit, other, denied>>

\* The Id read before a re-send: absent is a confirmed delete, another Id ends
\* the cleanup with no retry.
ReadsGone ==
  /\ phase = "delete" /\ Reread /\ multi /\ gone
  /\ phase' = "done"
  /\ result' = IF foreign THEN "unconfirmed" ELSE "clean"
  /\ retry' = ~foreign
  /\ UNCHANGED <<pc, genuine, speculative, sends, gone, holder, protected, multi, proven, foreign, hit, other, denied>>

\* One delete by name and its verdict. The read and the send are one step: the
\* model does not cover a name that changes hands between the two calls.
Send ==
  /\ phase = "delete" /\ ~denied /\ ~(Reread /\ multi /\ gone)
  /\ hit' = (hit \/ foreign \/ other)
  /\ IF pc = 0 /\ ~genuine
       THEN /\ gone' = TRUE /\ phase' = "done" /\ result' = "clean"
            /\ retry' = TRUE /\ UNCHANGED sends
       ELSE IF sends < Budget
              THEN /\ phase' = "wait" /\ sends' = sends + 1
                   /\ UNCHANGED <<gone, result, retry>>
              ELSE /\ phase' = "done" /\ result' = "warned"
                   /\ retry' = ~StopUnconfirmed
                   /\ UNCHANGED <<gone, sends>>
  /\ UNCHANGED <<pc, genuine, speculative, holder, protected, multi, proven, foreign, other, denied>>

Denied ==
  /\ phase = "delete" /\ denied
  /\ result' \in {"kept", "unconfirmed"} /\ phase' = "done"
  /\ UNCHANGED <<pc, genuine, speculative, sends, gone, holder, protected, multi, retry, proven, foreign, hit, other, denied>>

\* A service-worded miss may refer to the exact speculative CodeDeploy
\* group (#1252), or to a dependency. Neither is a confirmed delete.
Missing ==
  /\ phase = "delete" /\ ~multi
  /\ result' \in IF speculative THEN {"missing-group", "unconfirmed"}
                ELSE {"unconfirmed"}
  /\ gone' = speculative
  /\ retry' = (result' = "missing-group" \/ ~StopUnconfirmed)
  /\ phase' = "done"
  /\ UNCHANGED <<pc, genuine, speculative, sends, holder, protected, multi, proven, foreign, hit, other, denied>>

\* The delay before the re-send: at least one tick passes.
Wait ==
  /\ phase = "wait"
  /\ pc' = IF pc > 0 THEN pc - 1 ELSE 0
  /\ phase' = "delete"
  /\ UNCHANGED <<genuine, speculative, sends, gone, result, holder, protected, multi, retry, proven, foreign, hit, other, denied>>

Done == phase = "done" /\ UNCHANGED vars

Next == Tick \/ Claim \/ Check \/ Lost \/ Reuse \/ ReadsGone \/ Send \/ Denied \/ Missing \/ Wait \/ Done

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ multi \in BOOLEAN /\ retry \in BOOLEAN
  /\ proven \in BOOLEAN /\ foreign \in BOOLEAN /\ hit \in BOOLEAN
  /\ other \in BOOLEAN /\ denied \in BOOLEAN
  /\ pc \in 0..Bound /\ genuine \in BOOLEAN /\ speculative \in BOOLEAN
  /\ (speculative => (pc = 0 /\ ~genuine /\ ~multi))
  /\ phase \in {"failed", "delete", "wait", "done"}
  /\ holder \in {"free", "self", "recorded", "sibling"} /\ protected \in BOOLEAN
  /\ sends \in 0..Budget
  /\ result \in {"none", "clean", "warned", "kept", "missing-group", "unconfirmed"}

\* Veto even the first attempt, without suppressing cleanup for our own claim.
SafeCleanup ==
  IF holder \in {"free", "self"} /\ ~protected /\ (multi => proven) /\ ~other
    THEN denied \/ result # "kept"
  ELSE ~gone /\ sends = 0 /\ (phase = "failed" \/ result = "kept")

\* A remnant only still in its own create is never left behind.
NoSettlingRemnantLeft == result = "warned" => genuine

\* No compensating delete on an unproven canary name, no replay over a survivor.
NoBlindRetry ==
  /\ ((multi /\ ~proven) => (phase = "failed" \/ result = "kept"))
  /\ (retry => gone)
\* A proven canary is deleted, never left for the user (#9837), unless IAM
\* denies the delete or another Region is not clear.
ProvenIsRemoved ==
  (multi /\ proven /\ ~other /\ ~denied /\ ~protected /\ holder \in {"free", "self"}) => result # "kept"

\* No delete is sent while another holder has the name in any Region.
NoForeignDelete == ~hit

\* A remnant reported clean is gone from AWS.
CleanMeansGone == result = "clean" => gone
=============================================================================
