---------------------- MODULE CdkdThrottledDestroy ----------------------
(* One `cdkd destroy` of a wide stack whose deletes AWS admits a few at a time
   (go-to-k/cdkd#9576, recurrence of #4774).  Every ready delete is sent at
   once, AWS admits Quota of them a round and throttles the rest.  Before the
   fix a throttle spent the same few retries as a refusal, so a delete AWS had
   never refused was reported as failed once they ran out.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/cli/commands/destroy-runner/delete-resource.ts
     src/cli/commands/destroy-runner/delete-retry.ts
     src/provisioning/keyed-line.ts
     src/provisioning/lambda-policy-turn.ts

   Code map:
     Round      one send of every pending delete; #isThrottleRefusal
     Spent      delete-retry.ts#verdictFor
     Interrupt  Ctrl-C (`lock.interrupted`), read by #sleepUntilOrInterrupted
   OwnBudget: a throttle has its own budget (main); FALSE counts it against
   the refusal retries (main before #9576).
   HearsInterrupt: the wait of a throttled delete ends on Ctrl-C (main).
   InLine: only Quota deletes are sent a round and the rest wait their turn
   (go-to-k/cdkd#9612, lambda-policy-turn.ts#inLambdaPolicyTurn).  Lambda takes
   one policy change of a function at a time and reports the others as a
   refusal, not a throttle, so OwnBudget is FALSE there: D-prefix is that
   issue's pre-fix run too.  A round of L stands for one turn.

   One round stands for one backoff, and ThrottleRounds for the 10 min budget:
   it exceeds Resources / Quota, as 10 min at a few writes a second exceed any
   stack CloudFormation accepts.  Not modelled: the resource deadline, and the
   one attempt `--remove-protection` still owes after a Ctrl-C (the
   deadline-retry model; both unit-pinned:
   destroy-throttled-deletes-9576.test.ts). *)
EXTENDS Naturals, FiniteSets

CONSTANTS Resources, Quota, RefusalRetries, ThrottleRounds, OwnBudget, HearsInterrupt, InLine

VARIABLES state, throttles, refusals, refused, interrupted, sentAfterInterrupt

vars == <<state, throttles, refusals, refused, interrupted, sentAfterInterrupt>>

Pending == {r \in Resources : state[r] = "pending"}

TypeOK ==
  /\ state \in [Resources -> {"pending", "deleted", "failed", "stopped"}]
  /\ throttles \in [Resources -> 0..ThrottleRounds + 1]
  /\ refusals \in [Resources -> 0..RefusalRetries + 1]
  /\ refused \subseteq Resources
  /\ interrupted \in BOOLEAN /\ sentAfterInterrupt \in BOOLEAN

Init ==
  /\ state = [r \in Resources |-> "pending"]
  /\ throttles = [r \in Resources |-> 0]
  /\ refusals = [r \in Resources |-> 0]
  /\ refused = {}
  /\ interrupted = FALSE /\ sentAfterInterrupt = FALSE

Spent(t, f) ==
  IF OwnBudget THEN t > ThrottleRounds \/ f > RefusalRetries ELSE t + f > RefusalRetries

\* AWS admits up to Quota of what is sent; of those it may refuse some (in use).
Round ==
  /\ Pending # {}
  /\ ~(interrupted /\ HearsInterrupt)
  /\ \E admitted \in SUBSET Pending :
       /\ Cardinality(admitted) = IF Cardinality(Pending) < Quota THEN Cardinality(Pending) ELSE Quota
       /\ \E inUse \in SUBSET admitted :
            LET t(r) == throttles[r] + (IF ~InLine /\ r \in Pending \ admitted THEN 1 ELSE 0)
                f(r) == refusals[r] + (IF r \in inUse THEN 1 ELSE 0)
            IN /\ throttles' = [r \in Resources |-> t(r)]
               /\ refusals' = [r \in Resources |-> f(r)]
               /\ refused' = refused \cup inUse
               /\ state' = [r \in Resources |->
                    IF r \notin Pending THEN state[r]
                    ELSE IF r \in admitted \ inUse THEN "deleted"
                    ELSE IF Spent(t(r), f(r)) THEN "failed" ELSE "pending"]
  /\ sentAfterInterrupt' = (sentAfterInterrupt \/ interrupted)
  /\ UNCHANGED interrupted

Interrupt ==
  /\ ~interrupted /\ interrupted' = TRUE
  /\ UNCHANGED <<state, throttles, refusals, refused, sentAfterInterrupt>>

Stop ==
  /\ interrupted /\ HearsInterrupt /\ Pending # {}
  /\ state' = [r \in Resources |-> IF state[r] = "pending" THEN "stopped" ELSE state[r]]
  /\ UNCHANGED <<throttles, refusals, refused, interrupted, sentAfterInterrupt>>

Done == Pending = {} /\ UNCHANGED vars

Next == Round \/ Interrupt \/ Stop \/ Done

Spec == Init /\ [][Next]_vars

\* While no delete is refused, throttles alone never fail one.
NoThrottledOut == refused = {} => \A r \in Resources : state[r] # "failed"

NoSendAfterInterrupt == ~sentAfterInterrupt
=========================================================================
