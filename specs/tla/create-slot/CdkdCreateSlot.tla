--------------------------- MODULE CdkdCreateSlot ---------------------------
(* #9005. AWS PCS accepts one CreateCluster at a time per account and Region.
   Its handler reports the refusal as InternalFailure, which cdkd never
   re-sends: a create may have landed behind that code. So the second of two
   clusters in one app failed where CloudFormation succeeds.

   Cited files:
     src/provisioning/cloud-control/create-slot.ts
     src/provisioning/cloud-control/create.ts
     src/provisioning/keyed-line.ts

   Slot is withCreateSlot's in-process line (keyed-line.ts#KeyedLine),
   Lists the read of what is still creating before the send. A create leaves the line when cdkd stops
   watching it or its resource deadline passes (without a deadline, as in a
   rollback, a fixed time after the send), which can be before AWS is done
   with it (Abandon), so the line alone is not enough. Other is a cluster
   another process creates.
   Race lets it start between the read and the send, which no read can close:
   the Race config is that assumption switched off. AWS is modeled as always
   refusing; it was measured to accept two creates sent in the same second.
   Not modeled: the read's wait is capped, and a cluster stuck in CREATING past
   the cap has the create sent (and refused) as before the fix. Nor a send
   that never answers and lands only after the next create has read the list. *)
EXTENDS Naturals, FiniteSets

CONSTANTS Creates, Slot, Lists, Race
VARIABLES st, aws, other
vars == <<st, aws, other>>

InLine == {"held", "clear", "watched"}
Ended == {"done", "refused", "abandoned"}
Busy == aws # {} \/ other = "creating"

Init == /\ st = [c \in Creates |-> "waiting"]
        /\ aws = {}
        /\ other = "none"

Take(c) == /\ st[c] = "waiting"
           /\ Slot => \A d \in Creates : st[d] \notin InLine
           /\ st' = [st EXCEPT ![c] = "held"]
           /\ UNCHANGED <<aws, other>>

Look(c) == /\ st[c] = "held"
           /\ Lists => ~Busy
           /\ st' = [st EXCEPT ![c] = "clear"]
           /\ UNCHANGED <<aws, other>>

Send(c) == /\ st[c] = "clear"
           /\ IF Busy
                 THEN st' = [st EXCEPT ![c] = "refused"] /\ UNCHANGED aws
                 ELSE st' = [st EXCEPT ![c] = "watched"] /\ aws' = aws \cup {c}
           /\ UNCHANGED other

\* The poll cap or the resource deadline ended the create's turn, not the create.
\* At any point of the turn: a list or a send may never answer.
Abandon(c) == /\ st[c] \in InLine
              /\ st' = [st EXCEPT ![c] = "abandoned"]
              /\ UNCHANGED <<aws, other>>

AwsEnd(c) == /\ c \in aws
             /\ aws' = aws \ {c}
             /\ st' = IF st[c] = "watched" THEN [st EXCEPT ![c] = "done"] ELSE st
             /\ UNCHANGED other

OtherStart == /\ other = "none"
              /\ ~Busy
              /\ Race \/ \A c \in Creates : st[c] # "clear"
              /\ other' = "creating"
              /\ UNCHANGED <<st, aws>>

OtherEnd == other = "creating" /\ other' = "ended" /\ UNCHANGED <<st, aws>>

Step(c) == Take(c) \/ Look(c) \/ Send(c) \/ AwsEnd(c)
Finished == (\A c \in Creates : st[c] \in Ended) /\ aws = {} /\ UNCHANGED vars
Next == (\E c \in Creates : Step(c) \/ Abandon(c)) \/ OtherStart \/ OtherEnd \/ Finished
Spec == Init /\ [][Next]_vars /\ WF_vars(OtherEnd) /\ \A c \in Creates : WF_vars(Step(c))

TypeOK == /\ st \in [Creates -> InLine \cup Ended \cup {"waiting"}]
          /\ aws \subseteq Creates
          /\ other \in {"none", "creating", "ended"}
NoRefusedCreate == \A c \in Creates : st[c] # "refused"
\* The wait never holds a create back for good.
EveryCreateEnds == \A c \in Creates : <>(st[c] \in Ended)
=============================================================================
