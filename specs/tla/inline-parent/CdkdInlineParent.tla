-------------------------- MODULE CdkdInlineParent --------------------------
(* One AWS object that two kinds of record can declare (go-to-k/cdkd#8920):
   a separate child resource (`AWS::SNS::Subscription`,
   `AWS::EC2::EIPAssociation`, `AWS::EC2::SubnetCidrBlock`,
   `AWS::EC2::VolumeAttachment`) or a property of its parent.  A deploy moves
   the object between the two, or removes it.  Updates and creates run
   first, deletes last; a deploy failing in between is rolled back.  Both a
   child's delete and a parent update dropping the property remove the
   object, also when the other record still declares it.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/provisioning/inline-parent-holders.ts
     src/provisioning/providers/sns-subscription/inline-topic-holder.ts

   Code map:
     WriteParent   the parent's update; adding the property adds the object
                   (a no-op when it is there), dropping it removes the object
                   unless, with FixParent, a surviving child record holds it
                   (`leftToInlineChild`, the topic's subscription-ARN check)
     CreateChild   the child's create, after the parent's update
     DeleteChild   the child's delete; removes the object unless, with
                   FixChild, a surviving parent holds it (`leftToInlineParent`)
     Fail          any failure: the rollback reverts the parent and deletes a
                   created child, in either order, and re-creates a deleted
                   child once the parent it refers to is reverted *)
CONSTANTS FixChild, FixParent

VARIABLES from, to, parent, child, object, phase

vars == <<from, to, parent, child, object, phase>>

Init ==
  /\ from \in {"child", "parent"}
  /\ to \in {"child", "parent", "none"} \ {from}
  /\ parent = (from = "parent") /\ child = (from = "child")
  /\ object = TRUE /\ phase = "deploy"

\* The object after a parent write that makes the property declare it, or not.
AfterParent(holds) ==
  IF holds THEN TRUE
  ELSE IF parent THEN FixParent /\ child /\ object
  ELSE object
AfterChildDelete == FixChild /\ parent /\ object

WriteParent ==
  /\ phase = "deploy" /\ parent # (to = "parent")
  /\ parent' = (to = "parent") /\ object' = AfterParent(to = "parent")
  /\ UNCHANGED <<from, to, child, phase>>

CreateChild ==
  /\ phase = "deploy" /\ to = "child" /\ ~parent /\ ~child
  /\ child' = TRUE /\ object' = TRUE
  /\ UNCHANGED <<from, to, parent, phase>>

DeleteChild ==
  /\ phase = "deploy" /\ to # "child" /\ child /\ parent = (to = "parent")
  /\ child' = FALSE /\ object' = AfterChildDelete
  /\ UNCHANGED <<from, to, parent, phase>>

Finish ==
  /\ phase = "deploy" /\ parent = (to = "parent") /\ child = (to = "child")
  /\ phase' = "done"
  /\ UNCHANGED <<from, to, parent, child, object>>

Fail ==
  /\ phase = "deploy"
  /\ phase' = "rollback"
  /\ UNCHANGED <<from, to, parent, child, object>>

RevertParent ==
  /\ phase = "rollback" /\ parent # (from = "parent")
  /\ parent' = (from = "parent") /\ object' = AfterParent(from = "parent")
  /\ UNCHANGED <<from, to, child, phase>>

DeleteCreatedChild ==
  /\ phase = "rollback" /\ from = "parent" /\ child
  /\ child' = FALSE /\ object' = AfterChildDelete
  /\ UNCHANGED <<from, to, parent, phase>>

RecreateChild ==
  /\ phase = "rollback" /\ from = "child" /\ ~child /\ ~parent
  /\ child' = TRUE /\ object' = TRUE
  /\ UNCHANGED <<from, to, parent, phase>>

RolledBack ==
  /\ phase = "rollback" /\ parent = (from = "parent") /\ child = (from = "child")
  /\ phase' = "rolledBack"
  /\ UNCHANGED <<from, to, parent, child, object>>

Ended == phase \in {"done", "rolledBack"} /\ UNCHANGED vars

Next ==
  \/ WriteParent \/ CreateChild \/ DeleteChild \/ Finish \/ Fail
  \/ RevertParent \/ DeleteCreatedChild \/ RecreateChild \/ RolledBack \/ Ended

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ from \in {"child", "parent"} /\ to \in {"child", "parent", "none"}
  /\ parent \in BOOLEAN /\ child \in BOOLEAN /\ object \in BOOLEAN
  /\ phase \in {"deploy", "rollback", "done", "rolledBack"}

\* Once the operation ends, the object exists exactly when a record declares it.
ObjectMatchesRecords == phase \in {"done", "rolledBack"} => object = (parent \/ child)
=============================================================================
