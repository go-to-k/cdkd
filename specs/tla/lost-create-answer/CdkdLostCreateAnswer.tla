------------------------ MODULE CdkdLostCreateAnswer ------------------------
(* A create with no idempotency token whose request did its work and whose
   answer was lost (a 5xx, a dropped connection), sent again, and refused by
   AWS because the name is taken, by what the create itself made
   (go-to-k/cdkd#9992).  A lost answer does not tell whether the request made
   anything, and AppConfig reports no creation date, so neither tells an own
   environment from another owner's equal one.  An application this run created
   does, under the assumption in "Limits".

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
     fresh     appconfig-environment-own-replay.ts#applicationCreatedByThisRun
     Settle    #ownReplayedEnvironment.  Proof is what it asks for beyond the
               lost answer: "new" the application this run created (the code),
               "alike" a holder equal to what was sent and with no deployment,
               "any" nothing
     Others    another owner takes the free name between two requests

   holder      "same" is another owner's environment equal to what was sent
               and with no deployment; "used" is equal but deployed to;
               "differs" is not equal

   Limits (not modelled): somebody else putting an equal environment in the
   application between this run creating it and the repeat of CreateEnvironment
   (assumed not to happen); in an application that existed before, an own
   environment is refused, and the message names the next step; the code also
   compares the holder as "alike" does, which "new" makes redundant; the reads
   failing (each keeps the refusal); two resources of one process claiming one
   environment (RecentIdSet); the time bound of the window;
   a definite refusal dropping the window (it then refuses more).  The tests of these
   are in appconfig-environment-own-replay-9992.test.ts. *)
EXTENDS Naturals

CONSTANTS Tracked, Proof, MaxLost

VARIABLES fresh, holder, heldFirst, lost, seen, phase

vars == <<fresh, holder, heldFirst, lost, seen, phase>>

Foreign == {"same", "used", "differs"}

Init ==
  /\ fresh \in BOOLEAN
  /\ holder \in {"none"} \cup (IF fresh THEN {} ELSE Foreign)
  /\ heldFirst = (holder # "none")
  /\ lost = 0 /\ seen = FALSE /\ phase = "send"

Answered ==
  /\ phase = "send"
  /\ IF holder = "none"
       THEN phase' = "done" /\ holder' = "own"
       ELSE phase' = "collision" /\ UNCHANGED holder
  /\ UNCHANGED <<fresh, heldFirst, lost, seen>>

\* The answer is lost, whether or not the request landed; under a holder it
\* made nothing.
Lost ==
  /\ phase = "send" /\ lost < MaxLost
  /\ lost' = lost + 1
  /\ holder' \in IF holder = "none" THEN {"none", "own"} ELSE {holder}
  /\ seen' = (Tracked \/ seen)
  /\ UNCHANGED <<fresh, heldFirst, phase>>

Send == Answered \/ Lost

Others ==
  /\ phase = "send" /\ holder = "none" /\ lost > 0 /\ ~fresh
  /\ holder' \in Foreign
  /\ UNCHANGED <<fresh, heldFirst, lost, seen, phase>>

Proven ==
  CASE Proof = "new" -> fresh
    [] Proof = "alike" -> holder \in {"own", "same"}
    [] OTHER -> TRUE

Settle ==
  /\ phase = "collision"
  /\ phase' = IF seen /\ Proven THEN "adopted" ELSE "refused"
  /\ UNCHANGED <<fresh, holder, heldFirst, lost, seen>>

Ended == phase \in {"done", "adopted", "refused"}

Next == Send \/ Others \/ Settle \/ (Ended /\ UNCHANGED vars)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ fresh \in BOOLEAN /\ heldFirst \in BOOLEAN
  /\ holder \in {"none", "own"} \cup Foreign
  /\ lost \in 0..MaxLost /\ seen \in BOOLEAN
  /\ phase \in {"send", "collision", "done", "adopted", "refused"}

\* In an application this run created, the deploy never fails on the
\* environment its own create made.
OwnNotRefused == phase = "refused" /\ fresh => holder # "own"
\* A name held before the create sent anything is never adopted.
HeldFirstNotAdopted == phase = "adopted" => ~heldFirst
\* Nor is one another owner took between two requests.
ForeignNotAdopted == phase = "adopted" => holder = "own"
\* Nothing is adopted by a create that lost no answer.
NoEvidenceNoAdopt == phase = "adopted" => lost > 0
=============================================================================
