------------------------- MODULE CdkdCreateInterval -------------------------
(* #9027. AWS HealthLake accepts one CreateFHIRDatastore per minute per account
   and Region. Its handler reports a refusal as InternalFailure, after which
   cdkd never re-sends, so several datastores in one app failed.

   Cited files:
     src/provisioning/cloud-control/create-slot.ts
     src/provisioning/cloud-control/create.ts

   Spaced is withCreateInterval: a create is sent once Gap ticks have passed
   since this process's last send. Checking and recording the send are one step,
   as nothing awaits between them; Atomic = FALSE splits them. Late is how many
   ticks after the send the handler may reach the service: Gap >= Minute + Late.
   Stop is a create that gives up in its wait. Foreign is one create of another
   process, which cdkd does not look for: that config is the assumption off. *)
EXTENDS Integers, FiniteSets

CONSTANTS Creates, Minute, Gap, Late, Spaced, Atomic, Foreign
VARIABLES now, st, due, last, accepted, other
vars == <<now, st, due, last, accepted, other>>

None == 0 - 100
Horizon == Gap * Cardinality(Creates) + Late + Minute
Ended == {"accepted", "refused", "stopped"}

Init == /\ now = 0
        /\ st = [c \in Creates |-> "waiting"]
        /\ due = [c \in Creates |-> 0]
        /\ last = None
        /\ accepted = None
        /\ other = Foreign

Free == Spaced => now - last >= Gap
Submit(c) == \E d \in 0..Late :
               /\ st' = [st EXCEPT ![c] = "sent"]
               /\ due' = [due EXCEPT ![c] = now + d]
               /\ last' = now
               /\ UNCHANGED <<now, accepted, other>>

Send(c) == Atomic /\ st[c] = "waiting" /\ Free /\ Submit(c)
Check(c) == /\ ~Atomic /\ st[c] = "waiting" /\ Free
            /\ st' = [st EXCEPT ![c] = "checked"]
            /\ UNCHANGED <<now, due, last, accepted, other>>
SendChecked(c) == st[c] = "checked" /\ Submit(c)

Stop(c) == /\ st[c] = "waiting"
           /\ st' = [st EXCEPT ![c] = "stopped"]
           /\ UNCHANGED <<now, due, last, accepted, other>>

Arrive(c) == /\ st[c] = "sent" /\ due[c] = now
             /\ IF now - accepted >= Minute
                   THEN st' = [st EXCEPT ![c] = "accepted"] /\ accepted' = now
                   ELSE st' = [st EXCEPT ![c] = "refused"] /\ UNCHANGED accepted
             /\ UNCHANGED <<now, due, last, other>>

OtherCreate == /\ other /\ now - accepted >= Minute
               /\ other' = FALSE /\ accepted' = now
               /\ UNCHANGED <<now, st, due, last>>

Tick == /\ now < Horizon
        /\ \A c \in Creates : ~(st[c] = "sent" /\ due[c] = now)
        \* A waiting create is sent as soon as it may be.
        /\ ~(Free /\ \E c \in Creates : st[c] = "waiting")
        /\ now' = now + 1
        /\ UNCHANGED <<st, due, last, accepted, other>>

Step(c) == Send(c) \/ Check(c) \/ SendChecked(c) \/ Arrive(c)
Finished == now = Horizon /\ UNCHANGED vars
Next == (\E c \in Creates : Step(c) \/ Stop(c)) \/ OtherCreate \/ Tick \/ Finished
Spec == Init /\ [][Next]_vars /\ WF_vars(Tick) /\ \A c \in Creates : SF_vars(Step(c))

NoRefusedCreate == \A c \in Creates : st[c] # "refused"
EveryCreateEnds == \A c \in Creates : <>(st[c] \in Ended)
=============================================================================
