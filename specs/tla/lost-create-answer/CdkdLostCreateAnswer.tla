------------------------ MODULE CdkdLostCreateAnswer ------------------------
(* A create with no idempotency token whose request did its work and whose
   answer was lost (a 5xx, a dropped connection), sent again, and refused by
   AWS because the name is taken, by what the create itself made
   (go-to-k/cdkd#9992).  AppConfig reports no creation date, so what tells an
   own environment from another owner's is the lost answer plus the holder.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/provisioning/providers/ambiguous-create.ts
     src/provisioning/providers/appconfig-environment-own-replay.ts
     src/provisioning/providers/appconfig-environment-provider.ts

   Code map:
     Send      one request of CreateEnvironment; a repeat is the SDK's own (a
               dropped connection) or the engine's (a 5xx, which
               ambiguous-create.ts#withoutServerErrorRetries leaves to it)
     seen      the create knows an earlier answer was lost: the carried window
               (ambiguous-create.ts#AmbiguousCreateLatch) or the replay stamp
               (#markReplayMayCollide); Tracked = FALSE is main before #9992,
               where the shared client repeated a 5xx unseen
     Settle    appconfig-environment-own-replay.ts#ownReplayedEnvironment;
               CheckHolder = FALSE takes any holder once an answer was lost
     Others    another owner takes the free name between two requests

   holder      "same" is another owner's environment equal to what was sent
               and with no deployment; "used" is equal but deployed to;
               "differs" is not equal

   Limits (not modelled): the reads failing (each keeps the refusal), two
   resources of one process claiming one environment (RecentIdSet and the
   stack records; appconfig-environment-own-replay-9992.test.ts), the time
   bound of the window. *)
EXTENDS Naturals

CONSTANTS Tracked, CheckHolder, MaxLost

VARIABLES holder, lost, seen, phase

vars == <<holder, lost, seen, phase>>

Foreign == {"same", "used", "differs"}

Init ==
  /\ holder \in {"none"} \cup Foreign
  /\ lost = 0 /\ seen = FALSE /\ phase = "send"

Send ==
  /\ phase = "send"
  /\ IF holder # "none"
       THEN phase' = "collision" /\ UNCHANGED <<holder, lost, seen>>
       ELSE \/ /\ phase' = "done" /\ holder' = "own"
               /\ UNCHANGED <<lost, seen>>
            \/ /\ lost < MaxLost  \* the answer is lost, whether or not it landed
               /\ lost' = lost + 1
               /\ holder' \in {"none", "own"}
               /\ seen' = (Tracked \/ seen)
               /\ UNCHANGED phase

Others ==
  /\ phase = "send" /\ holder = "none" /\ lost > 0
  /\ holder' \in Foreign
  /\ UNCHANGED <<lost, seen, phase>>

Settle ==
  /\ phase = "collision"
  /\ phase' = IF seen /\ (CheckHolder => holder \in {"own", "same"})
                THEN "adopted" ELSE "refused"
  /\ UNCHANGED <<holder, lost, seen>>

Ended == phase \in {"done", "adopted", "refused"}

Next == Send \/ Others \/ Settle \/ (Ended /\ UNCHANGED vars)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ holder \in {"none", "own"} \cup Foreign
  /\ lost \in 0..MaxLost /\ seen \in BOOLEAN
  /\ phase \in {"send", "collision", "done", "adopted", "refused"}

\* The deploy never fails on the environment its own create made.
OwnNotRefused == phase = "refused" => holder # "own"
\* An environment that is used, or is not what was sent, is never taken over.
NoUsedAdopted == phase = "adopted" => holder \notin {"used", "differs"}
\* A name held before the create sent anything is refused.
NoEvidenceNoAdopt == phase = "adopted" => lost > 0
=============================================================================
