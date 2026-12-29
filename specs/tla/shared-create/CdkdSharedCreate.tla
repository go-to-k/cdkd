-------------------------- MODULE CdkdSharedCreate --------------------------
(* go-to-k/cdkd#9709. Some create APIs answer an identical request with the
   object that exists (a route, a route table association, a Glue job), so two
   records of one stack can name one object.  A deploy moves objects between
   logical ids: each old record is deleted while new ones are created, in any
   order the dependency graph allows.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/deployment/same-id-holder.ts
     src/deployment/stack-records-scope.ts

   Code map:
     Begin / Land / Record   a create that declares a key: in flight, answered
                             by AWS, and recorded (stack-records-scope.ts
                             #deployStackRecordsView)
     Delete                  a delete of an old record's key
                             (same-id-holder.ts#leavingSharedIds): it waits
                             for an in-flight create of the same key (Waits)
                             and leaves the object when a record that
                             outlives the operation names it (Asks)

   Limits (not modelled): two creates waiting on each other (a delete that
   cannot wait goes on); a key only an outside resource holds. *)
CONSTANTS Asks, Waits, Keys, News, Olds

VARIABLES want, old, phase, gone, live
vars == <<want, old, phase, gone, live>>

Init ==
  /\ want \in [News -> Keys] /\ old \in [Olds -> Keys]
  /\ \A a, b \in News : want[a] = want[b] => a = b
  /\ \A a, b \in Olds : old[a] = old[b] => a = b
  /\ phase = [n \in News |-> "pending"]
  /\ gone = {}
  /\ live = {old[o] : o \in Olds}

Begin(n) == /\ phase[n] = "pending" /\ phase' = [phase EXCEPT ![n] = "sent"]
            /\ UNCHANGED <<want, old, gone, live>>
Land(n) == /\ phase[n] = "sent" /\ phase' = [phase EXCEPT ![n] = "landed"]
           /\ live' = live \cup {want[n]}
           /\ UNCHANGED <<want, old, gone>>
Record(n) == /\ phase[n] = "landed" /\ phase' = [phase EXCEPT ![n] = "recorded"]
             /\ UNCHANGED <<want, old, gone, live>>

InFlight(k) == \E n \in News : want[n] = k /\ phase[n] \in {"sent", "landed"}
Held(k) == \E n \in News : want[n] = k /\ phase[n] = "recorded"

Delete(o) ==
  /\ o \notin gone
  /\ Waits => ~InFlight(old[o])
  /\ gone' = gone \cup {o}
  /\ live' = IF Asks /\ Held(old[o]) THEN live ELSE live \ {old[o]}
  /\ UNCHANGED <<want, old, phase>>

Next == \/ \E n \in News : Begin(n) \/ Land(n) \/ Record(n)
        \/ \E o \in Olds : Delete(o)
        \/ (gone = Olds /\ (\A n \in News : phase[n] = "recorded") /\ UNCHANGED vars)

Spec == Init /\ [][Next]_vars

\* What a record names exists.
RecordedIsLive == \A n \in News : phase[n] = "recorded" => want[n] \in live
\* A deploy that ends leaves nothing no record names.
NothingLeft == gone = Olds /\ (\A n \in News : phase[n] = "recorded")
                 => live = {want[n] : n \in News}
=============================================================================
