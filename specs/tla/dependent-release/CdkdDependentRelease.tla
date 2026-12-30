------------------------ MODULE CdkdDependentRelease ------------------------
(* A trust store or certificate whose listener the same run has just deleted
   or changed (go-to-k/cdkd#9820, recurrence of #7874).  Measured (us-east-2):
   AWS refuses its delete as in use for 13-25 s after an Application Load
   Balancer's listener is gone, and for 220-296 s after a Network Load
   Balancer's.  Before the fix every delete loop spent the budget of a brief
   refusal, about 35 s, and left the resource in AWS.  AWS words a hold that
   never ends (a listener cdkd does not manage) the same way.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/deployment/dependent-release-wait.ts
     src/deployment/same-id-holder.ts
     src/deployment/retryable-errors/dependent-release.ts

   Code map (one tick is about 30 s):
     LetGo     same-id-holder.ts: the listener's delete or update returned,
               #noteDeleted / #noteUpdated
     Release   AWS stops counting the listener
     Refused   one refused send: dependent-release-wait.ts#deleteOnceReleased
               waits, or the caller's own short budget does
     Deleted   the send AWS takes
     GiveUp    the refusal reaches the user
     Late      no retry fits before the resource's --resource-timeout
   Wait: "short"    the caller's budget alone (main before #9820)
         "always"   the long budget for every refusal of these wordings
         "named"    the long budget once anything that named the resource went,
                    a parameter holding its ARN too (#9820's first cut)
         "release"  the long budget from the let-go of a listener (main)
   Not modelled: a listener of this run beside one it does not manage (the
   wait runs its full length), and Ctrl-C and a sibling's failure, which end it
   (unit-pinned: dependent-release-class-9820.test.ts). *)
EXTENDS Naturals

CONSTANTS Wait, ShortBudget, LongBudget, SlowestRelease

\* mention: a parameter naming the resource goes with it.
VARIABLES holder, mention, waited, phase, late

vars == <<holder, mention, waited, phase, late>>

Init ==
  \* "own": this run's listener; "foreign": one that never lets go.
  /\ holder \in {"own", "foreign"}
  /\ mention \in BOOLEAN /\ waited = 0 /\ late = FALSE
  /\ phase = "listener"

LetGo ==
  /\ phase = "listener" /\ phase' = "deleting"
  /\ UNCHANGED <<holder, mention, waited, late>>

Release ==
  /\ phase = "deleting" /\ holder = "own" /\ holder' = "none"
  /\ UNCHANGED <<mention, waited, phase, late>>

Late ==
  /\ phase = "deleting" /\ ~late /\ late' = TRUE
  /\ UNCHANGED <<holder, mention, waited, phase>>

Known == holder = "own" \/ (Wait = "named" /\ mention)
Budget ==
  IF Wait = "always" \/ (Wait \in {"release", "named"} /\ Known) THEN LongBudget ELSE ShortBudget

\* AWS lets go of the run's own listener within SlowestRelease.
Refused ==
  /\ phase = "deleting" /\ holder # "none" /\ ~late /\ waited < Budget
  /\ holder = "own" => waited < SlowestRelease
  /\ waited' = waited + 1
  /\ UNCHANGED <<holder, mention, phase, late>>

Deleted ==
  /\ phase = "deleting" /\ holder = "none" /\ phase' = "deleted"
  /\ UNCHANGED <<holder, mention, waited, late>>

GiveUp ==
  /\ phase = "deleting" /\ holder # "none" /\ (late \/ waited >= Budget)
  /\ phase' = "failed"
  /\ UNCHANGED <<holder, mention, waited, late>>

Done == phase \in {"deleted", "failed"} /\ UNCHANGED vars

Next == LetGo \/ Release \/ Late \/ Refused \/ Deleted \/ GiveUp \/ Done

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ holder \in {"own", "foreign", "none"}
  /\ mention \in BOOLEAN /\ waited \in 0..LongBudget
  /\ phase \in {"listener", "deleting", "deleted", "failed"}
  /\ late \in BOOLEAN

\* A delete AWS would take in time is not reported as failed.
NoLeftover == phase = "failed" /\ holder = "own" => late
\* A hold that never ends is reported after the short budget.
NoLongWaitOnStandingHold == holder = "foreign" => waited <= ShortBudget
=============================================================================
