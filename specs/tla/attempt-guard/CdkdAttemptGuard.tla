--------------------------- MODULE CdkdAttemptGuard ---------------------------
(* `cdkd rollback` over two kept journal segments, where the newer segment's
   deploy failed an in-place update of T after AWS may have applied part of it,
   and T's attempt read A, which the older segment's rollback changes.  #9838:
   the newer segment's replay left T's failed update as AWS holds it (its
   revert was refused, or never sent), and the older segment's replay changed
   A under it.

   Cited files (each short citation below resolves to one of these; the
   tla-sync gate in .markgate.yml covers every one):
     src/deployment/rollback-executor/attempt-guard.ts
     src/deployment/rollback-executor/left-attempts.ts
     src/deployment/rollback-executor/segment-attempt-guard.ts
     src/state/s3-state-backend/shared.ts
     src/cli/commands/rollback/replay.ts

   A list carried down, and a compare-and-swap check at each write: the pop of
   a segment writes, in the same journal write, an entry for each failed
   update its run left that may hold an attempt on its record's copy onto the
   next older segment (shared.ts `carrySupersededIds`, left-attempts.ts
   `carryLeftAttempts`).  Before the older segment's replay sends a write that
   may change what such a copy holds or reads, the guard reads the copy once:
   where AWS holds what the record names on every key the attempt may have
   sent, the entry is retired, saved before the write; otherwise the write is
   held, naming `cdkd deploy` (attempt-guard.ts `attemptGuard`, built by
   segment-attempt-guard.ts `segmentAttemptGuard` for rollback/replay.ts).  A
   read that fails proves nothing.

   History (Init): AWS took part of T's attempt or none of it (held).  S2's
   replay leaves T's failed update.  One Ctrl-C at any point; a re-run starts
   S1 again from the journal.

   StepS2   S2's replay leaves T's failed update as AWS holds it.
   PopS2    the pop, carrying T's entry onto S1 when Carry (#9838).
   AdmitA   S1's guard before its write to A: no entry, or a retired one, lets
            it go; Guard = FALSE (main) lets it go too.  A read answers what
            AWS holds or fails (unreadable); without ReadFirst the entry is
            retired unread.  A retirement is saved before the write.
   WriteA   the write changes A.

   Bugs: Guard = FALSE (`G-prefix`), main before #9838: S1 changes the A T's
   attempt read; Carry = FALSE (`G-carry-prefix`): the pop carries no entry;
   ReadFirst = FALSE (`G-noread-prefix`), a rejected design: an entry retired
   without a read. *)
EXTENDS Naturals

CONSTANTS Guard, Carry, ReadFirst, MaxInterrupts

VARIABLES held, entry, retired, aChanged, holdRaised, unreadable, phase, failed, interrupts

vars == <<held, entry, retired, aChanged, holdRaised, unreadable, phase, failed, interrupts>>

Init ==
  /\ held \in BOOLEAN
  /\ entry = "none" /\ retired = FALSE /\ aChanged = FALSE /\ holdRaised = FALSE
  /\ unreadable = FALSE /\ phase = "S2" /\ failed = FALSE /\ interrupts = 0

StepS2 ==
  /\ ~failed /\ phase = "S2"
  /\ entry' = "S2" /\ phase' = "pop"
  /\ UNCHANGED <<held, retired, aChanged, holdRaised, unreadable, failed, interrupts>>

PopS2 ==
  /\ ~failed /\ phase = "pop"
  /\ entry' = (IF Carry THEN "S1" ELSE "none")
  /\ phase' = "admit"
  /\ UNCHANGED <<held, retired, aChanged, holdRaised, unreadable, failed, interrupts>>

AdmitA ==
  /\ ~failed /\ phase = "admit"
  /\ IF ~Guard \/ entry # "S1" \/ retired
       THEN /\ phase' = "write" /\ UNCHANGED <<retired, holdRaised, unreadable>>
       ELSE IF ~ReadFirst
         THEN /\ retired' = TRUE /\ phase' = "write" /\ UNCHANGED <<holdRaised, unreadable>>
         ELSE \E answer \in (IF held THEN {"other", "unreadable"} ELSE {"record", "unreadable"}) :
                IF answer = "record"
                  THEN /\ retired' = TRUE /\ phase' = "write" /\ UNCHANGED <<holdRaised, unreadable>>
                  ELSE /\ holdRaised' = TRUE /\ unreadable' = (answer = "unreadable")
                       /\ phase' = "done" /\ UNCHANGED retired
  /\ UNCHANGED <<held, entry, aChanged, failed, interrupts>>

WriteA ==
  /\ ~failed /\ phase = "write"
  /\ aChanged' = TRUE /\ phase' = "done"
  /\ UNCHANGED <<held, entry, retired, holdRaised, unreadable, failed, interrupts>>

Interrupt ==
  /\ ~failed /\ phase # "done" /\ interrupts < MaxInterrupts
  /\ failed' = TRUE /\ interrupts' = interrupts + 1
  /\ UNCHANGED <<held, entry, retired, aChanged, holdRaised, unreadable, phase>>

\* The journal keeps the entry and its saved retirement; S1 starts again at its first write.
Rerun ==
  /\ failed
  /\ failed' = FALSE
  /\ phase' = IF phase \in {"write", "admit"} THEN "admit" ELSE phase
  /\ UNCHANGED <<held, entry, retired, aChanged, holdRaised, unreadable, interrupts>>

Done == phase = "done" /\ ~failed /\ UNCHANGED vars

Next == StepS2 \/ PopS2 \/ AdmitA \/ WriteA \/ Interrupt \/ Rerun \/ Done
Spec == Init /\ [][Next]_vars /\ WF_vars(StepS2) /\ WF_vars(PopS2) /\ WF_vars(AdmitA)
  /\ WF_vars(WriteA) /\ WF_vars(Rerun)

TypeOK ==
  /\ held \in BOOLEAN /\ entry \in {"none", "S2", "S1"} /\ retired \in BOOLEAN
  /\ aChanged \in BOOLEAN /\ holdRaised \in BOOLEAN /\ unreadable \in BOOLEAN
  /\ phase \in {"S2", "pop", "admit", "write", "done"} /\ failed \in BOOLEAN
  /\ interrupts \in 0..MaxInterrupts

\* NoChangeUnderHeldAttempt (#9838): S1 never changes what T's attempt read while AWS holds part of it.
NoChangeUnderHeldAttempt == held => ~aChanged
\* A hold only where AWS holds part of the attempt, or a read proved nothing.
HoldEarned == holdRaised => held \/ unreadable
Converges == <>(phase = "done")
=============================================================================
