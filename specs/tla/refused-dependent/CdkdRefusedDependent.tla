------------------------ MODULE CdkdRefusedDependent ------------------------
(* `cdkd deploy --no-wait`: the call of a resource AWS refuses until the one it
   depends on is ready (go-to-k/cdkd#10034).  Measured (us-east-1): the secret
   attachment of an RDS instance that is creating, a target group or a route
   with a pending EC2 instance, an endpoint service on an NLB that is
   provisioning.  Before the fix the first refusal failed the deploy.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/deployment/retry.ts
     src/deployment/deferred-readiness-run.ts
     src/provisioning/deferred-readiness.ts

   Code map:
     Send     `operation()` in `withRetry`; `seen` is `unreadyUpstream()`, read
              just before it
     Answer   AWS's answer, judged when the call arrives: refused while the
              upstream settles, or for good when the request is `bad`
     Resend   `awaitUpstream()`, then the one further attempt
   AtSend = FALSE reads the upstream after the refusal instead: it can have
   become ready in between, and the refusal is then taken as final.

   Not modelled: refusals a wait never clears (a malformed request, a missing
   permission, a taken name), which `withRetry` does not wait for, the waits
   marked `notAfterRefusal`, a stop during the wait, and the refused resource's
   own deadline, which is paused meanwhile. *)
EXTENDS Naturals

CONSTANTS Resends, AtSend

VARIABLES up, bad, seen, answer, phase, sent
vars == <<up, bad, seen, answer, phase, sent>>

Init == /\ up = "settling" /\ bad \in BOOLEAN /\ seen = FALSE
        /\ answer = "none" /\ phase = "send" /\ sent = 0

Settle == /\ up = "settling" /\ up' \in {"ready", "failed"}
          /\ UNCHANGED <<bad, seen, answer, phase, sent>>

Send == /\ phase = "send"
        /\ seen' = (up = "settling")
        /\ answer' = IF bad \/ up # "ready" THEN "refused" ELSE "accepted"
        /\ sent' = sent + 1 /\ phase' = "answer"
        /\ UNCHANGED <<up, bad>>

Answer == /\ phase = "answer"
          /\ LET waits == /\ Resends /\ sent = 1
                          /\ (IF AtSend THEN seen ELSE up = "settling")
             IN phase' = IF answer = "accepted" THEN "done"
                         ELSE IF waits THEN "wait" ELSE "failed"
          /\ UNCHANGED <<up, bad, seen, answer, sent>>

Resend == /\ phase = "wait" /\ up # "settling"
          /\ phase' = IF up = "ready" THEN "send" ELSE "failed"
          /\ UNCHANGED <<up, bad, seen, answer, sent>>

Done == phase \in {"done", "failed"} /\ up # "settling" /\ UNCHANGED vars

Next == Settle \/ Send \/ Answer \/ Resend \/ Done
Spec == Init /\ [][Next]_vars

TypeOK == /\ up \in {"settling", "ready", "failed"} /\ bad \in BOOLEAN
          /\ seen \in BOOLEAN /\ answer \in {"none", "refused", "accepted"}
          /\ phase \in {"send", "answer", "wait", "done", "failed"} /\ sent \in 0..2

\* A good request fails only when what it depends on failed.
OnlyRealFailures == (phase = "failed" /\ up = "ready") => bad

SentAtMostTwice == sent <= 2
=============================================================================
