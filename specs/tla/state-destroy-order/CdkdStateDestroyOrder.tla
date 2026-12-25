------------------------- MODULE CdkdStateDestroyOrder -------------------------
(***************************************************************************)
(* Model of `cdkd state destroy <stack>...` over stacks linked by          *)
(* Fn::ImportValue: the order the named stacks are destroyed in, and the   *)
(* active-import refusal that stops the run (go-to-k/cdkd#9137).           *)
(*                                                                         *)
(* Cited files (the tla-sync gate in .markgate.yml covers every one):      *)
(*   src/cli/commands/state/destroy.ts                                     *)
(*   src/cli/commands/state/destroy-order.ts                               *)
(*   src/cli/commands/destroy/helpers.ts                                   *)
(*   src/state/active-import-consumers.ts                                  *)
(*                                                                         *)
(* Modelling assumptions (explicit):                                       *)
(*  A1 Each stack's record lists the producers it imports from (Imports),  *)
(*     read from state.imports; one region. Imports of another region, and *)
(*     a run with a stack the loop refuses as region-ambiguous (typed      *)
(*     order kept), are outside the model, as is a stack the loop skips    *)
(*     on its own (termination protection, a nested copy or source still   *)
(*     mid-move): it stays live, so a producer it imports from is refused. *)
(*  A2 A stack is destroyed only when no LIVE stack imports from it        *)
(*     (scanActiveConsumers); otherwise StackHasActiveImportsError is      *)
(*     thrown and state/destroy.ts rethrows it, ending the run.            *)
(*  A3 The typed order is any permutation of Named (Typed, chosen at Init).*)
(*  A4 ConsumersFirst = TRUE is orderNamedConsumersFirst (destroy-order):  *)
(*     the next stack is the first typed one not yet processed whose NAMED *)
(*     consumers are all processed, else the first unprocessed (cycle      *)
(*     fallback,                                                           *)
(*     orderConsumersBeforeProducers). FALSE is the typed order.           *)
(***************************************************************************)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS Stacks, Named, Imports, ConsumersFirst

ASSUME Named \subseteq Stacks
ASSUME \A s \in Stacks : Imports[s] \subseteq Stacks \ {s}

VARIABLES live, typed, processed, aborted

vars == <<live, typed, processed, aborted>>

Perms(S) == {f \in [1..Cardinality(S) -> S] : \A i, j \in 1..Cardinality(S) : i # j => f[i] # f[j]}

NamedConsumers(s) == {c \in Named : s \in Imports[c]}

Unprocessed == {i \in 1..Len(typed) : typed[i] \notin processed}

Ready(i) == NamedConsumers(typed[i]) \subseteq processed

FirstOf(S) == CHOOSE i \in S : \A j \in S : i <= j

NextIndex ==
  IF ~ConsumersFirst THEN FirstOf(Unprocessed)
  ELSE IF \E i \in Unprocessed : Ready(i) THEN FirstOf({i \in Unprocessed : Ready(i)})
  ELSE FirstOf(Unprocessed)

Init ==
  /\ live = Stacks
  /\ typed \in {[i \in 1..Cardinality(Named) |-> p[i]] : p \in Perms(Named)}
  /\ processed = {}
  /\ aborted = FALSE

DestroyNext ==
  /\ ~aborted
  /\ Unprocessed # {}
  /\ LET s == typed[NextIndex] IN
       IF \E c \in live : c # s /\ s \in Imports[c]
       THEN /\ aborted' = TRUE
            /\ UNCHANGED <<live, typed, processed>>
       ELSE /\ live' = live \ {s}
            /\ processed' = processed \cup {s}
            /\ UNCHANGED <<typed, aborted>>

Done == aborted \/ Unprocessed = {}

Next == DestroyNext \/ (Done /\ UNCHANGED vars)

Spec == Init /\ [][Next]_vars /\ WF_vars(DestroyNext)

TypeOK ==
  /\ live \subseteq Stacks
  /\ processed \subseteq Named
  /\ aborted \in BOOLEAN

\* Every consumer of a named producer is named, so nothing outside Named blocks it: the run
\* destroys the whole named set.
ClosedUnderConsumers == \A s \in Named : \A c \in Stacks : s \in Imports[c] => c \in Named

AllNamedDestroyed == (Done /\ ClosedUnderConsumers) => (Named \cap live = {} /\ ~aborted)

\* A producer an unnamed live consumer still imports from is never destroyed.
NoImportedProducerDestroyed ==
  \A s \in Stacks \ live : ~\E c \in live : s \in Imports[c]
================================================================================
