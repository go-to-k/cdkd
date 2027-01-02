------------------------ MODULE CdkdDependentRelease ------------------------
(* A trust store or certificate whose listener the same run has just deleted
   or changed (go-to-k/cdkd#9820, recurrence of #7874).  Measured (us-east-2):
   AWS refuses its delete as in use for 13-25 s after an Application Load
   Balancer's listener is gone, and for 220-296 s after a Network Load
   Balancer's.  Before the fix every delete loop spent the budget of a brief
   refusal, about 35 s, and left the resource in AWS.  AWS words a hold that
   never ends (a listener cdkd does not manage) the same way.

   Many more services count a dropped reference for seconds and word it in ways
   no list holds (go-to-k/cdkd#9887: a Network Firewall rule group, 13 s after
   its policy stopped naming it).  Before that fix such a refusal ended the
   delete at once.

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
     worded    retryable-errors/dependent-release.ts knows the wording; if not,
               #isUnwordedRefusal asks what this run let go of
     Deleted   the send AWS takes
     GiveUp    the refusal reaches the user
     Late      no retry fits before the resource's --resource-timeout
   Wait: "short"    the caller's budget alone (main before #9820)
         "always"   the long budget for every refusal of these wordings
         "named"    the long budget once anything that named the resource went,
                    a parameter holding its ARN too (#9820's first cut)
         "release"  the long budget from the let-go of a listener (main)
   UnwordedBudget: 0 (main before #9887), or the brief resends once the run let
   go of the resource.  Unworded holds last at most BriefRelease; both are in
   ticks of about 10 s.
   Not modelled: a listener of this run beside one it does not manage (the
   wait runs its full length); --remove-protection, under which a type whose
   guard cdkd turns off gets no brief resend (unit-pinned:
   unworded-delete-refusal-9887.test.ts); the resend of a Cloud Control
   `ResourceConflict` (CdkdBusyCall.tla); and Ctrl-C and a sibling's failure, which end it
   (unit-pinned: dependent-release-class-9820.test.ts). *)
EXTENDS Naturals

CONSTANTS Wait, ShortBudget, LongBudget, SlowestRelease, UnwordedBudget, BriefRelease

\* mention: a parameter naming the resource goes with it.
VARIABLES holder, mention, waited, phase, late, worded

vars == <<holder, mention, waited, phase, late, worded>>

Init ==
  \* "own": this run's listener; "foreign": one that never lets go.
  /\ holder \in {"own", "foreign"}
  /\ mention \in BOOLEAN /\ waited = 0 /\ late = FALSE
  /\ worded \in BOOLEAN
  /\ phase = "listener"

LetGo ==
  /\ phase = "listener" /\ phase' = "deleting"
  /\ UNCHANGED <<holder, mention, waited, late, worded>>

Release ==
  /\ phase = "deleting" /\ holder = "own" /\ holder' = "none"
  /\ UNCHANGED <<mention, waited, phase, late, worded>>

Late ==
  /\ phase = "deleting" /\ ~late /\ late' = TRUE
  /\ UNCHANGED <<holder, mention, waited, phase, worded>>

Known == holder = "own" \/ (Wait = "named" /\ mention)
Budget ==
  IF ~worded THEN (IF holder = "own" THEN UnwordedBudget ELSE 0)
  ELSE IF Wait = "always" \/ (Wait \in {"release", "named"} /\ Known) THEN LongBudget ELSE ShortBudget

\* AWS lets go of what the run dropped within this many ticks.
Slowest == IF worded THEN SlowestRelease ELSE BriefRelease

Refused ==
  /\ phase = "deleting" /\ holder # "none" /\ ~late /\ waited < Budget
  /\ holder = "own" => waited < Slowest
  /\ waited' = waited + 1
  /\ UNCHANGED <<holder, mention, phase, late, worded>>

Deleted ==
  /\ phase = "deleting" /\ holder = "none" /\ phase' = "deleted"
  /\ UNCHANGED <<holder, mention, waited, late, worded>>

GiveUp ==
  /\ phase = "deleting" /\ holder # "none" /\ (late \/ waited >= Budget)
  /\ phase' = "failed"
  /\ UNCHANGED <<holder, mention, waited, late, worded>>

Done == phase \in {"deleted", "failed"} /\ UNCHANGED vars

Next == LetGo \/ Release \/ Late \/ Refused \/ Deleted \/ GiveUp \/ Done

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ holder \in {"own", "foreign", "none"}
  /\ mention \in BOOLEAN /\ waited \in 0..LongBudget
  /\ phase \in {"listener", "deleting", "deleted", "failed"}
  /\ late \in BOOLEAN /\ worded \in BOOLEAN

\* A delete AWS would take in time is not reported as failed.
NoLeftover == phase = "failed" /\ holder = "own" => late
\* A hold that never ends is reported after the short budget.
NoLongWaitOnStandingHold == holder = "foreign" => waited <= ShortBudget
=============================================================================
