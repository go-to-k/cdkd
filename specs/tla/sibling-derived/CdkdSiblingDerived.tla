----------------------- MODULE CdkdSiblingDerived -----------------------
(* #9426. AWS computes one member of a resource from resources beside it:
   a Glue schema's undeclared CheckpointVersion.IsLatest says whether the
   checkpoint is the newest version. The create's capture reads the member
   before the same deploy creates the sibling that moves it. Drift compares
   the baseline with a later read. --revert is not modelled: AWS refuses a
   write of the derived member, and never moves a checkpoint back.

   Cited files:
     src/provisioning/cloud-control/late-service-defaults.ts
     src/provisioning/cloud-control-provider.ts

   Heal: late-service-defaults.ts#withSiblingDerivedMembersLive, applied by
   cloud-control-provider.ts#canonicalizeDriftPair to the drift comparison. *)
EXTENDS Naturals

CONSTANTS Heal, MaxVersions

VARIABLES versions, checkpoint, base, userMoved
vars == <<versions, checkpoint, base, userMoved>>

Read == [number |-> checkpoint, latest |-> checkpoint = versions]
Expected == IF Heal THEN [base EXCEPT !.latest = Read.latest] ELSE base
Drifted == Expected # Read

Init == /\ versions = 1
        /\ checkpoint = 1
        /\ base = [number |-> 1, latest |-> TRUE]
        /\ userMoved = FALSE

SiblingCreated == /\ versions < MaxVersions
                  /\ versions' = versions + 1
                  /\ UNCHANGED <<checkpoint, base, userMoved>>

UserMovesCheckpoint(v) == /\ v \in checkpoint + 1..versions
                          /\ checkpoint' = v
                          /\ userMoved' = TRUE
                          /\ UNCHANGED <<versions, base>>

Next == \/ SiblingCreated
        \/ \E v \in 1..MaxVersions : UserMovesCheckpoint(v)
Spec == Init /\ [][Next]_vars

TypeOK == /\ versions \in 1..MaxVersions /\ checkpoint \in 1..versions
          /\ userMoved \in BOOLEAN
NoPhantomDrift == Drifted => userMoved
MovedCheckpointIsDrift == checkpoint # base.number => Drifted
=========================================================================
