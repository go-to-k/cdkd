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
               #noteLetGo
     Release   AWS stops counting the listener
     Refused   one refused send: dependent-release-wait.ts#deleteOnceReleased
               waits, or the caller's own short budget does
     Deleted   the send AWS takes
     GiveUp    the refusal reaches the user
     Late      no retry fits before the resource's --resource-timeout
   Wait: "short"    the caller's budget alone (main before #9820)
         "always"   the long budget for every refusal of these wordings
         "release"  the long budget from the let-go this run knows of (main)
   Not modelled: Ctrl-C and a sibling's failure, which end the wait
   (unit-pinned: dependent-release-class-9820.test.ts). *)
EXTENDS Naturals

CONSTANTS Wait, ShortBudget, LongBudget, SlowestRelease

VARIABLES holder, sinceLetGo, waited, phase, late

vars == <<holder, sinceLetGo, waited, phase, late>>

Init ==
  \* "own": this run's listener; "foreign": one that never lets go.
  /\ holder \in {"own", "foreign"}
  /\ sinceLetGo = 0 /\ waited = 0 /\ late = FALSE
  /\ phase = "listener"

LetGo ==
  /\ phase = "listener" /\ phase' = "deleting"
  /\ UNCHANGED <<holder, sinceLetGo, waited, late>>

Release ==
  /\ phase = "deleting" /\ holder = "own" /\ holder' = "none"
  /\ UNCHANGED <<sinceLetGo, waited, phase, late>>

Late ==
  /\ phase = "deleting" /\ ~late /\ late' = TRUE
  /\ UNCHANGED <<holder, sinceLetGo, waited, phase>>

Known == holder = "own"
Budget ==
  IF Wait = "always" \/ (Wait = "release" /\ Known) THEN LongBudget ELSE ShortBudget

\* AWS lets go of the run's own listener within SlowestRelease.
Refused ==
  /\ phase = "deleting" /\ holder # "none" /\ ~late /\ waited < Budget
  /\ holder = "own" => sinceLetGo < SlowestRelease
  /\ waited' = waited + 1 /\ sinceLetGo' = sinceLetGo + 1
  /\ UNCHANGED <<holder, phase, late>>

Deleted ==
  /\ phase = "deleting" /\ holder = "none" /\ phase' = "deleted"
  /\ UNCHANGED <<holder, sinceLetGo, waited, late>>

GiveUp ==
  /\ phase = "deleting" /\ holder # "none" /\ (late \/ waited >= Budget)
  /\ phase' = "failed"
  /\ UNCHANGED <<holder, sinceLetGo, waited, late>>

Done == phase \in {"deleted", "failed"} /\ UNCHANGED vars

Next == LetGo \/ Release \/ Late \/ Refused \/ Deleted \/ GiveUp \/ Done

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ holder \in {"own", "foreign", "none"}
  /\ sinceLetGo \in 0..(LongBudget + ShortBudget) /\ waited \in 0..LongBudget
  /\ phase \in {"listener", "deleting", "deleted", "failed"}
  /\ late \in BOOLEAN

\* A delete AWS would take in time is not reported as failed.
NoLeftover == phase = "failed" /\ holder = "own" => late
\* A hold that never ends is reported after the short budget.
NoLongWaitOnStandingHold == holder = "foreign" => waited <= ShortBudget
=============================================================================
