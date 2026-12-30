---------------------------- MODULE CdkdResponseUrl ----------------------------
(* go-to-k/cdkd#9785. An asynchronous custom resource answers through a
   pre-signed URL kept by its waiter (a Step Functions execution). The URL dies
   with the credentials that signed it, which can be long before the handler is
   done. cdkd then moves the wait to a new waiter that holds a fresh URL for
   the same key.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/provisioning/providers/custom-resource/response-url-renewal.ts
     src/provisioning/providers/custom-resource/waiter-execution.ts

   Code map:
     Start    response-url-renewal.ts#renew, then
              waiter-execution.ts#startWaiterExecution. It may be refused.
     Stop     waiter-execution.ts#stopWaiterExecution. It may be refused.
     Finish   the handler's work is done in AWS.
     Upload   a waiter whose URL is alive uploads the answer.
     Expire   the credentials behind the newest URL end.

   AWS trait (measured on #9785, us-east-1): S3 answers 400 ExpiredToken to a
   PUT whose signing credentials ended, whatever X-Amz-Expires says.

   Renew = FALSE is main before #9785. StopFirst and Placeholder are the two
   ways of renewing that lose an answer.

   A renewal is due before the URL dies, so Expire waits for it. MaxRenewals
   bounds the run; the last URL lives as long as the model does. *)
EXTENDS Naturals
CONSTANTS Renew, StopFirst, Placeholder, MaxRenewals

VARIABLES
  urls,      \* the number of URLs signed so far
  dead,      \* the URLs whose credentials ended
  waiters,   \* the URLs held by running waiters
  done,      \* the handler's work is done
  answer,    \* the response object: "empty", "answer"
  uploaded,  \* a waiter's upload was accepted
  starting   \* the old waiter was stopped and its successor is not started
vars == <<urls, dead, waiters, done, answer, uploaded, starting>>

Init ==
  /\ urls = 1 /\ dead = {} /\ waiters = {1}
  /\ done = FALSE /\ answer = "empty" /\ uploaded = FALSE /\ starting = FALSE

Finish == ~done /\ done' = TRUE /\ UNCHANGED <<urls, dead, waiters, answer, uploaded, starting>>

Upload ==
  /\ done
  /\ \E w \in waiters \ dead:
       /\ waiters' = waiters \ {w}
       /\ answer' = "answer"
       /\ uploaded' = TRUE
  /\ UNCHANGED <<urls, dead, done, starting>>

CanRenew == Renew /\ urls < MaxRenewals

Start ==
  /\ CanRenew
  /\ StopFirst => starting
  /\ urls' = urls + 1
  /\ waiters' = waiters \cup {urls + 1}
  /\ answer' = IF Placeholder THEN "empty" ELSE answer
  /\ starting' = FALSE
  /\ UNCHANGED <<dead, done, uploaded>>

StopOld ==
  /\ ~StopFirst
  /\ \E w \in waiters: w < urls /\ waiters' = waiters \ {w}
  /\ UNCHANGED <<urls, dead, done, answer, uploaded, starting>>

StopBeforeStart ==
  /\ StopFirst /\ CanRenew /\ ~starting /\ urls \in waiters
  /\ waiters' = waiters \ {urls}
  /\ starting' = TRUE
  /\ UNCHANGED <<urls, dead, done, answer, uploaded>>

Expire ==
  /\ \E u \in 1..urls:
       /\ u \notin dead
       /\ u < urls \/ ~Renew
       /\ dead' = dead \cup {u}
  /\ UNCHANGED <<urls, waiters, done, answer, uploaded, starting>>

Next == Finish \/ Upload \/ Start \/ StopOld \/ StopBeforeStart \/ Expire

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ urls \in 1..MaxRenewals
  /\ dead \subseteq 1..urls /\ waiters \subseteq 1..urls
  /\ done \in BOOLEAN /\ uploaded \in BOOLEAN /\ starting \in BOOLEAN
  /\ answer \in {"empty", "answer"}

\* At every moment, a refused next step included, some waiter can still answer.
NoLostAnswer == uploaded \/ waiters \ dead # {}

\* An accepted answer stays until cdkd reads it.
NoErasedAnswer == uploaded => answer = "answer"
=============================================================================
