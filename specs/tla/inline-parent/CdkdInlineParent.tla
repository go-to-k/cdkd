-------------------------- MODULE CdkdInlineParent --------------------------
(* One slot on a parent that two kinds of record can declare
   (go-to-k/cdkd#8920): a separate child resource (`AWS::SNS::Subscription`,
   `AWS::EC2::EIPAssociation`, `AWS::EC2::SubnetCidrBlock`,
   `AWS::EC2::VolumeAttachment`) or a property of the parent.  The slot holds
   one value: the instance an address is on, a subnet's IPv6 block.  A deploy
   moves the declaration between the two, keeping the value or changing it,
   or removes it, or replaces a child whose object the parent declares too by
   one elsewhere.  Updates and creates run first, deletes last; a deploy
   failing at any point is rolled back.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/provisioning/inline-parent-holders.ts
     src/provisioning/cloud-control/inline-parent-hold.ts
     src/provisioning/inline-parent-child-delete.ts

   Code map:
     WriteParent   the parent's update.  Declaring a value puts it in the slot
                   (taking it from another holder); dropping the property
                   empties the slot, whatever it holds, unless a surviving
                   child record holds what was dropped (`leftToInlineChild`):
                   ParentCheck = "same" compares the values, "any" is content
                   with a child naming this parent, "off" never looks
     CreateChild   the child's create, after the parent's update
     DeleteChild   the child's delete by its own association id: it empties
                   the slot only while the slot holds the child's value, and,
                   with FixChild, not when a surviving parent declares it
                   (`childLeftToInlineParent`)
     ReplaceChild  the delete-first replacement of a child by one elsewhere; the
                   new one can take the object from the slot (a new address on
                   the same instance)
     RestoreChild  its rollback.  An old child that was handed over to the
                   parent (`noteOldDeleted`) is looked up first: AdoptOld =
                   "probe" re-adopts one that is there and re-creates one that
                   is gone, "blind" re-adopts without looking, "never" always
                   re-creates, which AWS refuses while the slot is taken
     Fail          any failure: the rollback reverts the parent and deletes a
                   created child, in either order.  A child the deploy deleted
                   is not re-created (`unrecoverable-delete`)

   Not modelled: a child whose value cannot be read (redacted, or an address
   associated through a network interface) is decided by the live association;
   inline-parent-move-8920.test.ts pins those. *)
CONSTANTS FixChild, ParentCheck, AdoptOld

VARIABLES from, to, parent, child, slot, phase, elsewhere, displaced

vars == <<from, to, parent, child, slot, phase, elsewhere, displaced>>

\* A declaration: who declares, and which value.
Places == {[by |-> b, v |-> x] : b \in {"child", "parent"}, x \in {"a", "b"}}
Nowhere == [by |-> "none", v |-> "none"]
Both == [by |-> "both", v |-> "a"]
ValueAt(p, who) == IF p.by \in {who, "both"} THEN p.v ELSE "none"

Init ==
  /\ from \in {p \in Places : p.v = "a"} \cup {Both}
  /\ to \in IF from = Both THEN {[by |-> "parent", v |-> "a"]}
           ELSE {p \in Places : p.by # from.by} \cup {Nowhere}
  /\ elsewhere = FALSE /\ displaced = FALSE
  /\ parent = ValueAt(from, "parent") /\ child = ValueAt(from, "child")
  /\ slot = "a" /\ phase = "deploy"

LeftToChild ==
  /\ child # "none"
  /\ \/ ParentCheck = "any"
     \/ ParentCheck = "same" /\ child = parent
AfterParent(value) ==
  IF value # "none" THEN value ELSE IF LeftToChild THEN slot ELSE "none"
AfterChildDelete ==
  IF slot # child \/ (FixChild /\ parent = child) THEN slot ELSE "none"

WriteParent ==
  /\ phase = "deploy" /\ parent # ValueAt(to, "parent")
  /\ parent' = ValueAt(to, "parent") /\ slot' = AfterParent(ValueAt(to, "parent"))
  /\ UNCHANGED <<from, to, child, phase, elsewhere, displaced>>

CreateChild ==
  /\ phase = "deploy" /\ to.by = "child" /\ parent = "none" /\ child = "none"
  /\ child' = to.v /\ slot' = to.v
  /\ UNCHANGED <<from, to, parent, phase, elsewhere, displaced>>

DeleteChild ==
  /\ phase = "deploy" /\ to.by # "child" /\ child # "none" /\ from # Both
  /\ parent = ValueAt(to, "parent")
  /\ child' = "none" /\ slot' = AfterChildDelete
  /\ UNCHANGED <<from, to, parent, phase, elsewhere, displaced>>

ReplaceChild ==
  /\ phase = "deploy" /\ from = Both /\ child # "none"
  /\ child' = "none" /\ elsewhere' = TRUE
  /\ displaced' \in BOOLEAN
  /\ slot' = IF displaced' THEN "none" ELSE AfterChildDelete
  /\ UNCHANGED <<from, to, parent, phase>>

RestoreChild ==
  /\ phase = "rollback" /\ elsewhere
  /\ IF AdoptOld = "never" /\ slot # "none"
     THEN phase' = "stuck" /\ UNCHANGED <<child, slot, elsewhere, displaced>>
     ELSE /\ child' = from.v /\ elsewhere' = FALSE /\ displaced' = FALSE
          /\ slot' = IF slot = "none" /\ AdoptOld = "blind" THEN "none" ELSE from.v
          /\ UNCHANGED phase
  /\ UNCHANGED <<from, to, parent>>

Finish ==
  /\ phase = "deploy"
  /\ parent = ValueAt(to, "parent") /\ child = ValueAt(to, "child")
  /\ phase' = "done"
  /\ UNCHANGED <<from, to, parent, child, slot, elsewhere, displaced>>

Fail ==
  /\ phase = "deploy"
  /\ phase' = "rollback"
  /\ UNCHANGED <<from, to, parent, child, slot, elsewhere, displaced>>

RevertParent ==
  /\ phase = "rollback" /\ parent # ValueAt(from, "parent")
  /\ parent' = ValueAt(from, "parent") /\ slot' = AfterParent(ValueAt(from, "parent"))
  /\ UNCHANGED <<from, to, child, phase, elsewhere, displaced>>

DeleteCreatedChild ==
  /\ phase = "rollback" /\ from.by = "parent" /\ child # "none"
  /\ child' = "none" /\ slot' = AfterChildDelete
  /\ UNCHANGED <<from, to, parent, phase, elsewhere, displaced>>

RolledBack ==
  /\ phase = "rollback"
  /\ ~elsewhere
  /\ parent = ValueAt(from, "parent") /\ (from.by = "parent" => child = "none")
  /\ phase' = "rolledBack"
  /\ UNCHANGED <<from, to, parent, child, slot, elsewhere, displaced>>

Ended == phase \in {"done", "rolledBack", "stuck"} /\ UNCHANGED vars

Next ==
  \/ WriteParent \/ CreateChild \/ DeleteChild \/ Finish \/ Fail
  \/ ReplaceChild \/ RestoreChild \/ RevertParent \/ DeleteCreatedChild \/ RolledBack \/ Ended

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ parent \in {"none", "a", "b"} /\ child \in {"none", "a", "b"}
  /\ slot \in {"none", "a", "b"}
  /\ phase \in {"deploy", "rollback", "done", "rolledBack", "stuck"}
  /\ elsewhere \in BOOLEAN /\ displaced \in BOOLEAN

Over == phase \in {"done", "rolledBack"}
\* AWS refuses no step of a rollback.
RollbackEnds == phase # "stuck"
\* Once the operation ends, the slot holds nothing that no record declares.
NothingUndeclared == Over => slot \in {"none", parent, child}
\* And what a record declares is there.  A move to ANOTHER value takes the slot from the old child
\* before its record goes, so a rollback leaves the slot empty, as before #8920.
DeclaredIsThere ==
  Over /\ ~displaced /\ (phase = "done" \/ to.v \in {from.v, "none"} \/ from.by = "parent")
    => \A x \in {parent, child} \ {"none"} : slot = x
=============================================================================
