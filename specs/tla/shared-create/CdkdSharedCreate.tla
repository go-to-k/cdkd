-------------------------- MODULE CdkdSharedCreate --------------------------
(* go-to-k/cdkd#9709, #9720, #9727. Some create APIs answer an identical request with the
   object that exists (a route, a route table association, a Glue job), so two
   records can name one object, in one stack or in two stacks of a nested
   tree.  A deploy moves objects between
   logical ids: each old record is deleted while new ones are created, in any
   order the dependency graph allows.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/deployment/same-id-holder.ts
     src/deployment/stack-records-scope.ts
     src/deployment/stack-tree-records.ts
     src/deployment/nested-cleanup-scope.ts
     src/deployment/inline-policy-claims/other-stacks.ts

   Code map:
     Begin / Land / Record   a create that declares a key: in flight, answered
                             by AWS, and recorded (stack-records-scope.ts
                             #deployStackRecordsView)
     Delete                  a delete of an old record's key
                             (same-id-holder.ts#leavingSharedIds): it waits
                             for an in-flight create of the same key (Waits)
                             and leaves the object when a record that
                             outlives the operation names it (Asks), in any
                             stack of the tree (Tree; stack-tree-records.ts
                             #treeRecordsFor) for the keys of the types that
                             ask there (Asked: any Cloud Control copy, and the
                             SDK types of shared-id-types.ts).  A record names
                             an inline policy as a resource or as a property
                             of its principal (other-stacks.ts).  The root runs the deletes of
                             every stack after all creates, so a delete never
                             races a create of another stack
                             (nested-cleanup-scope.ts#NestedCleanupQueue)

   Limits (not modelled): two creates waiting on each other (a delete that
   cannot wait goes on); a key only an outside resource holds;
   a stack that did not run in this deploy (its saved state is read); a
   delete-first replacement, whose delete runs beside another stack's creates;
   a rollback, which counts the records the other stacks go back to; types
   whose provider settles the object (shared-id-types.ts). *)
CONSTANTS Asks, Waits, Tree, Asked, Stacks, Keys, News, Olds

VARIABLES want, old, at, phase, gone, live
vars == <<want, old, at, phase, gone, live>>

Init ==
  /\ want \in [News -> Keys] /\ old \in [Olds -> Keys]
  /\ at \in [News \cup Olds -> Stacks]
  /\ \A a, b \in News : want[a] = want[b] => a = b
  /\ \A a, b \in Olds : old[a] = old[b] => a = b
  /\ phase = [n \in News |-> "pending"]
  /\ gone = {}
  /\ live = {old[o] : o \in Olds}

Begin(n) == /\ phase[n] = "pending" /\ phase' = [phase EXCEPT ![n] = "sent"]
            /\ UNCHANGED <<want, old, at, gone, live>>
Land(n) == /\ phase[n] = "sent" /\ phase' = [phase EXCEPT ![n] = "landed"]
           /\ live' = live \cup {want[n]}
           /\ UNCHANGED <<want, old, at, gone>>
Record(n) == /\ phase[n] = "landed" /\ phase' = [phase EXCEPT ![n] = "recorded"]
             /\ UNCHANGED <<want, old, at, gone, live>>

InFlight(o) == \E n \in News : at[n] = at[o] /\ want[n] = old[o] /\ phase[n] \in {"sent", "landed"}
Held(o) == \E n \in News : want[n] = old[o] /\ phase[n] = "recorded" 
             /\ ((Tree /\ old[o] \in Asked) \/ at[n] = at[o])
OthersDone(o) == \A n \in News : at[n] # at[o] => phase[n] = "recorded"

Delete(o) ==
  /\ o \notin gone
  /\ Waits => ~InFlight(o)
  /\ OthersDone(o)
  /\ gone' = gone \cup {o}
  /\ live' = IF Asks /\ Held(o) THEN live ELSE live \ {old[o]}
  /\ UNCHANGED <<want, old, at, phase>>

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
