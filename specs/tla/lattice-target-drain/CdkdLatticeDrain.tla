------------------------- MODULE CdkdLatticeDrain -------------------------
(* One target of an `AWS::VpcLattice::TargetGroup` that is in use, taken off
   and declared again by a series of Cloud Control updates (go-to-k/cdkd#9083).
   Measured (us-east-1): a deregistered target stays in ListTargets as
   DRAINING for about a minute, and Cloud Control lists it in `Targets`
   meanwhile.  An update that declares it again then ends SUCCESS and
   registers nothing.  Before the fix cdkd compared the Cloud Control list
   alone: a target taken off read as not applied, and one never registered
   again read as applied.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/provisioning/cloud-control/lattice-draining-targets.ts
     src/provisioning/cloud-control/update.ts
     src/provisioning/cloud-control/delete.ts

   Code map:
     Send      the UpdateResource of a deploy or a revert that changes the list
     Settle    lattice-draining-targets.ts#settleLatticeTargets: ListTargets,
               then #registerTargets for a wanted target AWS does not hold
     Delete    delete.ts#deleteThroughCloudControl, after
               lattice-draining-targets.ts#awaitTargetsDrained if WaitDrain
     Report    update.ts#applyUpdateInIdLogScope, the unapplied paths
   SettleBy: "list"     the Cloud Control list alone (main before #9083)
             "draining" registers again only a target it reads DRAINING
             "states"   registers again any wanted target not registered (main)
   Measured: Cloud Control's delete of a group with a draining target ended in
   a 409, or stayed in progress for over 30 min after the drain had ended.
   Not modelled: the 5 min bound of the wait and Ctrl-C, which
   send no delete, and a wait whose reads are refused; a refused RegisterTargets and a failed ListTargets, both
   reported as not applied for an added target
   (unit-pinned: lattice-draining-targets-9083.test.ts).

   AWS trait: a drain ends at any moment, or not within the run. *)
EXTENDS Naturals

CONSTANTS SettleBy, WaitDrain, MaxUpdates

VARIABLES target, want, phase, seen, result, updates

vars == <<target, want, phase, seen, result, updates>>

Listed == target # "gone"

Init ==
  /\ target \in {"registered", "gone"}
  /\ want = (target = "registered")
  /\ phase = "idle" /\ seen = "none" /\ result = "none" /\ updates = 0

\* The handler compares the desired list with the one it reads.
Send ==
  /\ phase = "idle" /\ updates < MaxUpdates
  /\ want' = ~want
  /\ target' = IF want' THEN (IF Listed THEN target ELSE "registered")
               ELSE (IF target = "registered" THEN "draining" ELSE target)
  /\ phase' = "read" /\ result' = "none" /\ updates' = updates + 1
  /\ UNCHANGED seen

DrainEnds ==
  /\ target = "draining" /\ target' = "gone"
  /\ UNCHANGED <<want, phase, seen, result, updates>>

Read ==
  /\ phase = "read"
  /\ seen' = target /\ phase' = "settle"
  /\ UNCHANGED <<target, want, result, updates>>

Again ==
  /\ want
  /\ \/ SettleBy = "draining" /\ seen = "draining"
     \/ SettleBy = "states" /\ seen # "registered"

Settle ==
  /\ phase = "settle"
  /\ target' = IF Again THEN "registered" ELSE target
  /\ phase' = "idle"
  /\ result' = IF SettleBy = "list"
                 THEN (IF want = (seen # "gone") THEN "applied" ELSE "unapplied")
                 ELSE (IF want \/ seen # "registered" THEN "applied" ELSE "unapplied")
  /\ UNCHANGED <<want, seen, updates>>

Delete ==
  /\ phase = "idle"
  /\ WaitDrain => target # "draining"
  /\ phase' = "deleted"
  /\ result' = IF target = "draining" THEN "stuck" ELSE "none"
  /\ UNCHANGED <<target, want, seen, updates>>

Done == phase \in {"idle", "deleted"} /\ (phase = "deleted" \/ updates = MaxUpdates) /\ UNCHANGED vars

Next == Delete \/ Send \/ DrainEnds \/ Read \/ Settle \/ Done

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ target \in {"registered", "draining", "gone"} /\ want \in BOOLEAN
  /\ phase \in {"idle", "read", "settle", "deleted"}
  /\ seen \in {"none", "registered", "draining", "gone"}
  /\ result \in {"none", "applied", "unapplied", "stuck"} /\ updates \in 0..MaxUpdates

\* An update reported applied left the target where the template wants it.
AppliedIsTrue == result = "applied" => (want <=> target = "registered")
\* An update AWS applied is never reported as not applied.
NoFalseNoop == result = "unapplied" => (want /\ target # "registered") \/ (~want /\ target = "registered")
\* No delete is sent that Cloud Control refuses or never ends.
NoStuckDelete == result # "stuck"
=============================================================================
