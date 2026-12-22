------------------------ MODULE CdkdInterruptLatch ------------------------
(* The provider interrupt latch of a command scope (go-to-k/cdkd#8860). A
   command that owns interrupts (deploy, destroy, rollback) opens a scope; a
   provider wait starts a watch, which reads the sticky latch. Only the shared
   SIGINT handler sets the latch, so a Ctrl-C delivered while that handler is
   not yet installed reaches the command's own handlers only, and every later
   watch reads "not interrupted".

   `ArmAtScope` says where the handler is installed: TRUE at scope entry
   (main), FALSE at the first watch (the gap #8860 names). Outside a scope no
   handler is installed, so Node's default terminate survives (`cdkd drift`).
   `deferInterrupts` (runSwap's second half) is outside this model.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/provisioning/interrupt-watch.ts
     src/utils/interrupt-signals.ts

   Code map:
     BeginScope  interrupt-watch.ts#beginCommandInterruptScope (called by
                 interrupt-signals.ts#forwardSigtermToSigint): resets the latch
                 and, when ArmAtScope, #armSharedSigintHandler
     StartWatch  interrupt-watch.ts#startInterruptWatch: arms the handler if
                 it is not yet armed, then copies the latch
     SigInt      the shared handler (#armSharedSigintHandler's closure): sets
                 the latch and every live watch; unarmed, nothing in this
                 module sees the signal
     EndScope    interrupt-watch.ts#endCommandInterruptScope: removes the
                 handler, resets the latch *)
EXTENDS Naturals, Sequences

CONSTANTS ArmAtScope, MaxWatches, MaxSignals

VARIABLES inScope, armed, latched, signalled, watches, signals

vars == <<inScope, armed, latched, signalled, watches, signals>>

(* A watch: whether it started after a Ctrl-C of this scope, and what it reads. *)
Watch == [after : BOOLEAN, interrupted : BOOLEAN]

TypeOK ==
  /\ inScope \in BOOLEAN
  /\ armed \in BOOLEAN
  /\ latched \in BOOLEAN
  /\ signalled \in BOOLEAN
  /\ watches \in Seq(Watch)
  /\ signals \in 0..MaxSignals

Init ==
  /\ inScope = FALSE
  /\ armed = FALSE
  /\ latched = FALSE
  /\ signalled = FALSE
  /\ watches = <<>>
  /\ signals = 0

BeginScope ==
  /\ ~inScope
  /\ inScope' = TRUE
  /\ armed' = ArmAtScope
  /\ latched' = FALSE
  /\ signalled' = FALSE
  /\ watches' = <<>>
  /\ UNCHANGED signals

StartWatch ==
  /\ inScope
  /\ Len(watches) < MaxWatches
  /\ armed' = TRUE
  /\ watches' = Append(watches, [after |-> signalled, interrupted |-> latched])
  /\ UNCHANGED <<inScope, latched, signalled, signals>>

SigInt ==
  /\ inScope
  /\ signals < MaxSignals
  /\ signals' = signals + 1
  /\ signalled' = TRUE
  /\ latched' = (latched \/ armed)
  /\ watches' = IF armed
                  THEN [i \in 1..Len(watches) |-> [watches[i] EXCEPT !.interrupted = TRUE]]
                  ELSE watches
  /\ UNCHANGED <<inScope, armed>>

EndScope ==
  /\ inScope
  /\ inScope' = FALSE
  /\ armed' = FALSE
  /\ latched' = FALSE
  /\ UNCHANGED <<signalled, watches, signals>>

Next == BeginScope \/ StartWatch \/ SigInt \/ EndScope

Spec == Init /\ [][Next]_vars

(* Property 2 of interrupt-watch.ts: a watch started after a Ctrl-C of its
   command reads interrupted. *)
LateWatchInterrupted ==
  \A i \in 1..Len(watches) : watches[i].after => watches[i].interrupted

(* Property 3: no SIGINT listener of this module outside a command scope. *)
NoListenerOutsideScope == ~inScope => ~armed
=============================================================================
