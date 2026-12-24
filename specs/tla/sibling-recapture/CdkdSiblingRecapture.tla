------------------------ MODULE CdkdSiblingRecapture ------------------------
(* One parent resource, one top-level key K its template never declares, and
   one other writer of K: a sibling resource of the stack, or a service acting
   on its behalf (go-to-k/cdkd#8255, a recurrence of #1498).  Measured on AWS:
   a CodeDeploy deployment group's launch hook on an Auto Scaling group, an
   ECS capacity provider on its cluster, a `SubnetCidrBlock`'s IPv6 CIDR on a
   subnet; CloudFormation compares only declared properties and reported all
   three IN_SYNC.

   The parent's `observedProperties` is captured right after cdkd's own
   create or update of it, and again after a rollback's revert of it.  The
   create runs before the writer (it depends on the parent), so K is captured
   unset, and drift skips an undeclared key captured unset.  A later re-capture
   (an in-place update of an unrelated declared property, a rollback revert)
   reads K with the writer's value.  Before the fix that value became a
   compared baseline; once the writer was removed, drift reported K lost and
   `drift --revert` wrote the writer's value back (an orphaned launch hook
   that stalls every new instance).

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/provisioning/undeclared-unset-recapture.ts
     src/deployment/deploy-engine/observed-capture.ts
     src/deployment/rollback-executor/replay-observed-refresh.ts
     src/cli/commands/drift/compare-changes.ts
     src/analyzer/drift-calculator.ts

   Code map:
     Create      the create's capture: K unset (empty, or absent on a key
                 another resource type writes), skipped by drift
                 (drift-calculator.ts#undeclaredEmptyObservedKeys)
     AddWriter   the writer's create sets K on the parent
     Recapture   an in-place update of a declared property (the drain,
                 observed-capture.ts#drainObservedCaptures) or a rollback revert
                 (replay-observed-refresh.ts#withRefreshedObservedBaseline).  The baseline takes
                 the read (`read` is what it read); with Name, a key the
                 earlier capture held unset, or already named, that now reads
                 set is named (undeclared-unset-recapture.ts#undeclaredWrittenKeysOf) and drift
                 skips it (compare-changes.ts#computeDriftChanges).  The update may also make
                 AWS fill K with a default of its own when K is unset.
                 Rewrite = TRUE is this PR's first design: the baseline was
                 rewritten to the earlier unset form instead of naming K, so it
                 no longer said what AWS held (a rollback restores from it).
     RemoveWriter  the writer's delete clears K on the parent
     Revert      `drift --revert` writes back a detected change

   ASSUMPTIONS: cdkd's own write of the parent never sends K (it is not
   declared); nothing out of band touches K (an out-of-band change of a named
   key is not compared, like any undeclared key in CloudFormation); an absent
   K is a key another resource type writes (`SIBLING_WRITE_PAIRS`; an absent
   key no row names is adopted as read and compared, which this model leaves
   out), and so is an empty K: an empty key no row names is compared once AWS
   holds a value there (go-to-k/cdkd#8568, `unsetAtCaptureDriftKeys`), also
   left out; a provider pair rule that rewrites a named K's recorded value to
   what it derives from the template has K compared (go-to-k/cdkd#8619,
   compare-changes.ts#computeDriftChanges; no such rule names a sibling-written key), also
   left out; a K whose members name their writer (a security group's ingress, an
   event bus's statements, an analyzer's archive rules) is compared unset too,
   without the members other resources write (go-to-k/cdkd#9076,
   sibling-owned-members.ts), also left out; the writer's value is one value. *)
EXTENDS Naturals

CONSTANTS Name, Rewrite, Rounds

VARIABLES aws, baseline, named, read, writer, rounds

vars == <<aws, baseline, named, read, writer, rounds>>

\* aws / baseline / read: "u" unset, "w" the writer's value, "d" a default of
\* the parent's own update.
Init ==
  /\ aws = "u" /\ baseline = "u" /\ read = "u" /\ named = FALSE
  /\ writer = FALSE /\ rounds = 0

AddWriter ==
  /\ ~writer /\ rounds < Rounds
  /\ writer' = TRUE /\ aws' = "w" /\ rounds' = rounds + 1
  /\ UNCHANGED <<baseline, named, read>>

Recapture == \E ownDefault \in BOOLEAN :
  /\ aws' = IF ownDefault /\ aws = "u" THEN "d" ELSE aws
  /\ read' = aws'
  /\ named' = (Name /\ aws' # "u" /\ (named \/ baseline = "u"))
  /\ baseline' = IF Rewrite /\ baseline = "u" THEN "u" ELSE aws'
  /\ UNCHANGED <<writer, rounds>>

RemoveWriter ==
  /\ writer
  /\ writer' = FALSE /\ aws' = IF aws = "w" THEN "u" ELSE aws
  /\ UNCHANGED <<baseline, named, read, rounds>>

\* What drift reports: an unset baseline is skipped, and so is a named key.
Drifted == baseline # "u" /\ ~named /\ baseline # aws

Revert ==
  /\ Drifted
  /\ aws' = baseline
  /\ UNCHANGED <<baseline, named, read, writer, rounds>>

Next == AddWriter \/ Recapture \/ RemoveWriter \/ Revert

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ aws \in {"u", "w", "d"} /\ baseline \in {"u", "w", "d"} /\ read \in {"u", "w", "d"}
  /\ named \in BOOLEAN /\ writer \in BOOLEAN /\ rounds \in 0..Rounds

\* With no writer and no out-of-band change, drift reports nothing.
NoPhantomDrift == ~writer => ~Drifted

\* Nothing puts back a write whose writer was removed.
NoOrphanedWrite == ~writer => aws # "w"

\* The baseline is what the last capture read: a rollback restores from it.
BaselineIsRead == baseline = read
=============================================================================
