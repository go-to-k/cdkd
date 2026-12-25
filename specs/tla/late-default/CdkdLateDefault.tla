------------------------ MODULE CdkdLateDefault ------------------------
(* #9273. AWS changes a member the template never declared some time after
   the create, from an interim value to its own default, with no status to
   wait on. The create's capture reads the interim value. Drift compares the
   baseline with a later read; --revert writes the baseline's value back.
   AWS is modelled settling only before any user write: what it does to a
   value written first is unmeasured.

   Cited files:
     src/provisioning/cloud-control/late-service-defaults.ts
     src/provisioning/cloud-control-provider.ts

   Heal: late-service-defaults.ts#withLateServiceDefaultsSettled, applied by
   cloud-control-provider.ts#canonicalizeDriftPair to the drift comparison
   and to the desired bag --revert sends.
   The property test drives the same rule over every table row. *)
EXTENDS Naturals

CONSTANTS Heal
Interim == 0
Settled == 60
Other == 120
Values == {Interim, Settled, Other}

VARIABLES live, baseline, applied, userWrote, reverted
vars == <<live, baseline, applied, userWrote, reverted>>

Expected == IF Heal /\ baseline = Interim /\ live # Interim THEN Settled ELSE baseline
Drifted == Expected # live

Init == /\ live = Interim
        /\ baseline = Interim
        /\ applied = FALSE
        /\ userWrote = FALSE
        /\ reverted = FALSE

AwsSettles == /\ ~applied /\ ~userWrote
              /\ live' = Settled
              /\ applied' = TRUE
              /\ UNCHANGED <<baseline, userWrote, reverted>>

UserWrites(v) == /\ live' = v
                 /\ userWrote' = TRUE
                 /\ reverted' = FALSE
                 /\ UNCHANGED <<baseline, applied>>

Revert == /\ Drifted
          /\ live' = Expected
          /\ reverted' = TRUE
          /\ UNCHANGED <<baseline, applied, userWrote>>

Next == AwsSettles \/ Revert \/ \E v \in Values : UserWrites(v)
Spec == Init /\ [][Next]_vars

TypeOK == /\ live \in Values /\ baseline \in Values
          /\ applied \in BOOLEAN /\ userWrote \in BOOLEAN /\ reverted \in BOOLEAN
NoPhantomDrift == Drifted => userWrote
RevertKeepsAwsDefault == (reverted /\ applied) => live # Interim
=========================================================================
