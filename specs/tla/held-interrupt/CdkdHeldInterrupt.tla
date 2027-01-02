------------------------- MODULE CdkdHeldInterrupt -------------------------
(* A command that registers no SIGINT listener of its own and holds stack locks
   one after another, each around some work and a state write (go-to-k/cdkd#10004:
   `cdkd drift --revert`; also --accept, import, orphan, scrub, state orphan,
   state refresh-observed). An unheard signal ends the process at once and
   skips every `finally`.

   `Guard` says whether the lock manager holds the signal while it holds a lock
   (main); FALSE is the code before the fix. A second signal force-quits and
   may strand the lock, with the unlock command printed.

   Assumption: a run-wide hold is not modelled. `drift --revert` holds from its
   first lock to its last note in a parent, so after a signal it takes further
   locks, each released before the hold ends.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/state/lock-interrupt-guard.ts
     src/state/lock-manager.ts
     src/state/lock-manager/acquire.ts
     src/cli/commands/drift/plan.ts

   Code map:
     Request  lock-manager/acquire.ts#acquireLock: takes the hold
              (lock-interrupt-guard.ts#holdInterrupts), then sends the write
     Landed   the lock object exists in S3, the response not read yet
     Work     one call sent to AWS (drift/plan.ts#runInDependencyOrder starts
              none once lock-interrupt-guard.ts#interruptHeld)
     Save     the state write of what was done
     Release  lock-manager.ts#releaseLock: deletes the object, then ends the
              hold (#uninstall delivers the waiting signal just after,
              #holdInterrupts before another lock is taken)
     Signal   lock-interrupt-guard.ts#onSignal, or Node's default *)
EXTENDS Naturals

CONSTANTS Guard, Stacks, Calls, MaxSignals

VARIABLES pc, stack, locked, sent, saved, held, signals, forced, late

vars == <<pc, stack, locked, sent, saved, held, signals, forced, late>>

TypeOK ==
  /\ pc \in {"idle", "requested", "working", "saved", "dead", "done"}
  /\ stack \in 0..Stacks
  /\ locked \in BOOLEAN
  /\ sent \in 0..Calls
  /\ saved \in 0..Calls
  /\ held \in BOOLEAN
  /\ signals \in 0..MaxSignals
  /\ forced \in BOOLEAN
  /\ late \in BOOLEAN

Init ==
  /\ pc = "idle"
  /\ stack = 0
  /\ locked = FALSE
  /\ sent = 0
  /\ saved = 0
  /\ held = FALSE
  /\ signals = 0
  /\ forced = FALSE
  /\ late = FALSE

Request ==
  /\ pc = "idle"
  /\ stack < Stacks
  /\ pc' = "requested"
  /\ stack' = stack + 1
  /\ sent' = 0
  /\ saved' = 0
  /\ UNCHANGED <<locked, held, signals, forced, late>>

Landed ==
  /\ pc = "requested"
  /\ ~locked
  /\ locked' = TRUE
  /\ UNCHANGED <<pc, stack, sent, saved, held, signals, forced, late>>

Acquired ==
  /\ pc = "requested"
  /\ locked
  /\ pc' = "working"
  /\ UNCHANGED <<stack, locked, sent, saved, held, signals, forced, late>>

Work ==
  /\ pc = "working"
  /\ sent < Calls
  /\ ~held
  /\ sent' = sent + 1
  /\ UNCHANGED <<pc, stack, locked, saved, held, signals, forced, late>>

Save ==
  /\ pc = "working"
  /\ sent = Calls \/ held
  /\ saved' = sent
  /\ pc' = "saved"
  /\ UNCHANGED <<stack, locked, sent, held, signals, forced, late>>

Release ==
  /\ pc = "saved"
  /\ locked' = FALSE
  /\ pc' = IF held THEN "dead" ELSE "idle"
  /\ UNCHANGED <<stack, sent, saved, held, signals, forced, late>>

Finish ==
  /\ pc = "idle"
  /\ stack = Stacks
  /\ pc' = "done"
  /\ UNCHANGED <<stack, locked, sent, saved, held, signals, forced, late>>

Signal ==
  /\ pc \notin {"dead", "done"}
  /\ signals < MaxSignals
  /\ signals' = signals + 1
  /\ IF Guard /\ pc # "idle" /\ ~held
       THEN held' = TRUE /\ UNCHANGED <<pc, forced>>
       ELSE pc' = "dead" /\ forced' = held /\ UNCHANGED held
  (* The lock write was sent and the process died before it landed. *)
  /\ late' = (late \/ (pc = "requested" /\ ~locked /\ pc' = "dead"))
  /\ UNCHANGED <<stack, locked, sent, saved>>

LandsAfterDeath ==
  /\ pc = "dead"
  /\ late
  /\ locked' = TRUE
  /\ late' = FALSE
  /\ UNCHANGED <<pc, stack, sent, saved, held, signals, forced>>

Next ==
  \/ Request \/ Landed \/ Acquired \/ Work \/ Save \/ Release \/ Finish
  \/ Signal \/ LandsAfterDeath

Spec == Init /\ [][Next]_vars

(* What the lock docs promise: one Ctrl-C does not leave a lock. *)
OneSignalLeavesNoLock == (pc \in {"dead", "done"} /\ ~forced) => ~locked

(* What one Ctrl-C lets finish is in the state record. *)
OneSignalRecordsWork == (pc \in {"dead", "done"} /\ ~forced) => saved = sent
=============================================================================
