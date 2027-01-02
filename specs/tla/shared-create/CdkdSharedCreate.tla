-------------------------- MODULE CdkdSharedCreate --------------------------
(* go-to-k/cdkd#9709, #9720, #9727, #9983. Some create APIs answer an identical request with the
   object that exists (a route, a route table association, a Glue job), so two
   records can name one object, in one stack, in two stacks of a nested
   tree, or in two top-level stacks of an app.  A deploy moves objects between
   logical ids: each old record is deleted while new ones are created, in any
   order the dependency graph allows.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/deployment/same-id-holder.ts
     src/deployment/stack-records-scope.ts
     src/deployment/stack-tree-records.ts
     src/deployment/app-stack-records.ts
     src/deployment/nested-cleanup-scope.ts
     src/deployment/inline-policy-claims/other-stacks.ts

   Code map:
     Begin / Land / Record   a create that declares a key: in flight, answered
                             by AWS, and recorded (stack-records-scope.ts
                             #deployStackRecordsView)
     Delete / Gone           a delete of an old record's key: its last look
                             and its request, then AWS's answer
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
     Root, App, Gate         the top-level stack of each stack.  Two of them
                             run at the same time.  A delete asks the records
                             of the other ones, also those they are about to
                             drop but for a delete past its last look (App;
                             app-stack-records.ts #othersOf, #releasing), waits
                             for their writes that may be of the same object
                             and holds back every write of the type not sent
                             yet (Gate; the code also lets two stacks' deletes
                             of one object take turns, #deletesBeside;
                             #writesBeside, #whileDeleting,
                             #runningDeletes)

   Limits (not modelled): a Cloud Control type outside
   ADOPTED_ACROSS_STACKS_TYPES, which asks the other top-level stacks but is
   not kept apart from their writes; a delete that fails, whose record holds
   again; a create sent during a delete of its type in its
   own stack tree, for a type no other stack's create takes over; two creates waiting on each other (a delete that
   cannot wait goes on); a key only an outside resource holds;
   a stack that did not run in this deploy (its saved state is read); a
   delete inside the write of its own resource, which waits only 30 seconds
   for a write of another top-level stack; a
   delete-first replacement, whose delete runs beside another stack's creates;
   a rollback, which counts the records the other stacks go back to; types
   whose provider settles the object (shared-id-types.ts). *)
CONSTANTS Asks, Waits, Tree, App, Gate, Asked, Stacks, OtherRoot, Keys, News, Olds

VARIABLES want, old, at, phase, going, gone, live
vars == <<want, old, at, phase, going, gone, live>>

Root(s) == IF s \in OtherRoot THEN s ELSE "root"
Beside(a, b) == Root(at[a]) # Root(at[b])

Init ==
  /\ want \in [News -> Keys] /\ old \in [Olds -> Keys]
  /\ at \in [News \cup Olds -> Stacks]
  /\ \A a, b \in News : want[a] = want[b] => a = b \/ Beside(a, b)
  /\ \A a, b \in Olds : old[a] = old[b] => a = b \/ Beside(a, b)
  /\ phase = [n \in News |-> "pending"]
  /\ gone = {} /\ going = {}
  /\ live = {old[o] : o \in Olds}

Begin(n) == /\ phase[n] = "pending"
            /\ Gate => going = {}
            /\ phase' = [phase EXCEPT ![n] = "sent"]
            /\ UNCHANGED <<want, old, at, going, gone, live>>
Land(n) == /\ phase[n] = "sent" /\ phase' = [phase EXCEPT ![n] = "landed"]
           /\ live' = live \cup {want[n]}
           /\ UNCHANGED <<want, old, at, going, gone>>
Record(n) == /\ phase[n] = "landed" /\ phase' = [phase EXCEPT ![n] = "recorded"]
             /\ UNCHANGED <<want, old, at, going, gone, live>>

\* Another top-level stack still records the key, and no delete of that record has looked yet.
RecordedBeside(o) == App /\ \E p \in Olds \ (gone \cup going) : Beside(o, p) /\ old[p] = old[o]
InFlight(o) == \E n \in News :
                 /\ phase[n] \in {"sent", "landed"}
                 /\ (Waits /\ at[n] = at[o] /\ want[n] = old[o]) \/ (Gate /\ Beside(n, o))
Held(o) == \E n \in News : want[n] = old[o] /\ phase[n] = "recorded"
             /\ \/ at[n] = at[o]
                \/ old[o] \in Asked /\ IF Beside(n, o) THEN App ELSE Tree
OthersDone(o) == \A n \in News : (at[n] # at[o] /\ ~Beside(n, o)) => phase[n] = "recorded"

Delete(o) ==
  /\ o \notin gone \cup going
  /\ ~InFlight(o)
  /\ OthersDone(o)
  /\ IF Asks /\ (Held(o) \/ RecordedBeside(o)) THEN gone' = gone \cup {o} /\ UNCHANGED going
                       ELSE going' = going \cup {o} /\ UNCHANGED gone
  /\ UNCHANGED <<want, old, at, phase, live>>
Gone(o) ==
  /\ o \in going
  /\ going' = going \ {o} /\ gone' = gone \cup {o}
  /\ live' = live \ {old[o]}
  /\ UNCHANGED <<want, old, at, phase>>

Next == \/ \E n \in News : Begin(n) \/ Land(n) \/ Record(n)
        \/ \E o \in Olds : Delete(o) \/ Gone(o)
        \/ (gone = Olds /\ (\A n \in News : phase[n] = "recorded") /\ UNCHANGED vars)

Spec == Init /\ [][Next]_vars

\* What a record names exists.
RecordedIsLive == \A n \in News : phase[n] = "recorded" => want[n] \in live
\* A deploy that ends leaves nothing no record names.
NothingLeft == gone = Olds /\ (\A n \in News : phase[n] = "recorded")
                 => live = {want[n] : n \in News}
=============================================================================
