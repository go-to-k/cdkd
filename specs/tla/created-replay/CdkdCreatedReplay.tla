------------------------- MODULE CdkdCreatedReplay -------------------------
(* A provider's create() whose main call returned, then a later call of the
   same create (an encryption, a tag, a wait) failed with an error the retry
   loop retries (go-to-k/cdkd#9344).  The provider marks the error
   created-before-failure.  A replay runs the whole create() again: a create
   that does not resume over its own leftover sends the main call again, AWS
   refuses it as already existing, and that refusal is what the deploy
   reports.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/deployment/retry.ts
     src/deployment/idempotent-create.ts

   Code map:
     Attempt   one create() under withRetry (retry.ts#withRetry): the main
               call (sent only when nothing exists or the type resumes), then
               the follow-up call, which fails or succeeds
     Retry     retry.ts#withRetry after a retryable failure: an error marked
               created-before-failure is replayed only when the provider
               declares the type (idempotent-create.ts#replaysCreatedResource,
               `replayCreatedResource`); StopOnCreated = FALSE is main before
               #9344, which replayed it like any other
     resumes   the provider declares the type (resumingCreateTypes or
               idempotentCreateTypes): its replay converges on what the
               earlier attempt made; which types do is fenced by
               created-replay-class-9344.test.ts, not checked here

   Limits (not modelled): the retry budget beyond MaxFails failures, the
   rollback that later deletes the stream, the SDK's own in-call retries. *)
EXTENDS Naturals

CONSTANTS StopOnCreated, MaxFails

VARIABLES resumes, made, sends, fails, phase, cause

vars == <<resumes, made, sends, fails, phase, cause>>

Init ==
  /\ resumes \in BOOLEAN
  /\ made = FALSE /\ sends = 0 /\ fails = 0
  /\ phase = "attempt" /\ cause = "none"

Attempt ==
  /\ phase = "attempt"
  /\ IF made /\ ~resumes
       THEN /\ sends' = sends + 1
            /\ phase' = "failed" /\ cause' = "collision"
            /\ UNCHANGED <<made, fails>>
       ELSE /\ sends' = IF made THEN sends ELSE sends + 1
            /\ made' = TRUE
            /\ \/ /\ fails < MaxFails
                  /\ fails' = fails + 1
                  /\ phase' = "followUpFailed" /\ cause' = "followUp"
               \/ /\ fails' = fails
                  /\ phase' = "done" /\ cause' = "none"
  /\ UNCHANGED resumes

Retry ==
  /\ phase = "followUpFailed"
  /\ IF StopOnCreated /\ made /\ ~resumes
       THEN phase' = "failed"
       ELSE phase' = "attempt"
  /\ UNCHANGED <<resumes, made, sends, fails, cause>>

Ended == phase \in {"done", "failed"}

Next == Attempt \/ Retry \/ (Ended /\ UNCHANGED vars)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ resumes \in BOOLEAN /\ made \in BOOLEAN
  /\ sends \in 0..(MaxFails + 1) /\ fails \in 0..MaxFails
  /\ phase \in {"attempt", "followUpFailed", "done", "failed"}
  /\ cause \in {"none", "followUp", "collision"}

\* A create that does not resume never sends its main call over what it made.
NoResendOverOwn == ~resumes => sends <= 1
\* A failed create reports the failure of its own follow-up call.
CauseKept == phase = "failed" => cause = "followUp"
\* A declared type still converges once its follow-up call succeeds.
ResumerRetried == (resumes /\ phase = "failed") => fails = MaxFails
=============================================================================
