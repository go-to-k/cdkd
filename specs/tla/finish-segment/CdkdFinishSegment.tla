-------------------------- MODULE CdkdFinishSegment --------------------------
(* `cdkd rollback` of a journal segment S1 that a record left by a newer
   deploy still reads (#9469).  Before #9469 the check before S1 (#9400)
   refused the whole segment.  A top-level run now finishes S1 instead
   (segment-holds.ts `segmentHolds`): it holds the ops a record that stays
   reads, and every op an order edge puts after a held one, runs the rest,
   and keeps S1 in the journal as it is until a run with nothing held pops
   it.  Older segments wait behind a segment that holds.  A nested child
   still refuses S1 whole.

   Cited files (each short citation below resolves to one of these):
     src/deployment/rollback-executor/segment-holds.ts
     src/deployment/rollback-executor/newer-readers-preflight.ts
     src/deployment/rollback-executor/plan/replay-order.ts
     src/deployment/rollback-executor/replay-completed.ts
     src/cli/commands/rollback/segment-finish.ts
     src/cli/commands/rollback/replay.ts
     src/cli/commands/rollback/preview.ts

   Ids: S1's ops X, Y, Z, and M, a record a newer deploy wrote that S1 has
   no op for.  T, a record a newer segment left on its deploy's copy, reads
   at most one id, and M at most one op.  Each op's id has a version: new
   (as S1's deploy left it) until the op runs, then old.  T, M and every op
   not yet run read at new (`cur`); an op that ran reads at old (`old`); one
   unrecorded read (`hidden`: a role's policies, an attempt's reads) only
   the replay order sees.  A held op stays on its new copy and reads like a
   newer record, even one whose revert `owned` counts as putting it back (H1).

   Order edges (replay-order.ts `orderReplaySteps`): an op whose current
   record reads an id runs before that id's op moves its new copy off (an
   in-place revert, `inPlace`, moves none, so no edge); an op whose old
   record or hidden read reads an id runs after that id's op.  The replay
   drops an edge that closes a cycle (`rank`: the order it keeps); the hold
   closure takes every edge, before the drop (PreDrop).  One op may be a
   failed op the run replays (`failedOp`): in its own pass before the
   completed ops, or late, awaiting a completed op (`awaits`), when it is
   held with what it awaits (FailedAwaits; the code holds every late or
   deferred failed op once any completed op is held, a superset).  One failed op may be left
   unselected (`unsel`: no --revert-failed); it never runs, and main's
   run-time gate covers what reads it, which this model leaves out.

     Start  the held set, from disk: the fixpoint of what T, M or a held op
            reads (through M), and every op an edge puts after a held op.
            Without Finish (main) any hold refuses S1.
     Step   a non-held op whose kept predecessors ran.
     End    with no op held the segment pops; else it stays as it is.
     Interrupt / Rerun  a Ctrl-C between any two steps; the re-run computes
            the held set again from what ran (H6).

   Witnesses: Finish = FALSE (`F-prefix`), main: S1 refused whole
   (FinishesUnheld); Seed = FALSE (`F-anyway`): finish by running every op;
   WalkHeld = FALSE (`F-walk`): a held op is not a reader (today's `owned`),
   so what it reads is changed (H1); ByOrder = FALSE (`F-order`): the closure
   follows recorded reads only and misses the hidden one (H2); PreDrop = FALSE
   (`F-drop`): the closure follows only the edges the replay keeps;
   FailedAwaits = FALSE (`F-await`): a late failed op runs though what it
   awaits is held; KeepHeld = FALSE (`F-forget`): finishing pops S1 with held
   ops in it; PlanSame = FALSE (`F-plan`): the plan still says S1 is refused
   while the run finishes it. *)
EXTENDS Naturals

CONSTANTS Finish, Seed, WalkHeld, ByOrder, PreDrop, FailedAwaits, KeepHeld, PlanSame,
  MaxInterrupts, HiddenReads, InPlaces, Unselected, FailedOps, Cycles

Ops == {"X", "Y", "Z"}
Ids == Ops \cup {"M"}
NoId == "none"

VARIABLES tRead, mRead, cur, old, hidden, inPlace, unsel, failedOp, awaits, rank,
  ran, journal, held, phase, interrupts, planHeld

vars == <<tRead, mRead, cur, old, hidden, inPlace, unsel, failedOp, awaits, rank,
  ran, journal, held, phase, interrupts, planHeld>>
graph == <<tRead, mRead, cur, old, hidden, inPlace, unsel, failedOp, awaits, rank>>

\* An order edge: x runs before y.
Edge(x, y) == (cur[x] = y /\ ~inPlace[y]) \/ old[y] = x \/ hidden[y] = x
\* A late failed op awaits the completed op whose reverted value it reads.
Await(x, y) == awaits = <<y, x>>
\* The edges the replay keeps once it dropped those closing a cycle.
Kept(x, y) == (Edge(x, y) /\ rank[x] < rank[y]) \/ Await(x, y)
\* A failed op in its own pass runs before the completed ops.
Pass(x, y) == x \in Ops /\ failedOp = x /\ awaits = <<NoId, NoId>> /\ y # x
Before(x, y) == Kept(x, y) \/ Pass(x, y)

Reads(r) == IF r = "T" THEN {tRead} ELSE IF r = "M" THEN {mRead} ELSE {cur[r]}
Reach(rs) == LET direct == UNION {Reads(r) : r \in rs}
             IN direct \cup (IF "M" \in direct THEN {mRead} ELSE {})

RECURSIVE Close(_, _)
Close(h, todo) ==
  LET seeded == Reach({"T", "M"} \cup (IF WalkHeld THEN h ELSE {})) \cap todo
      edge(x, y) == IF PreDrop THEN Edge(x, y) ELSE Kept(x, y)
      after == {y \in todo : \E x \in h :
                  IF ByOrder THEN (edge(x, y) /\ ~Await(x, y)) \/ (FailedAwaits /\ Await(x, y))
                  ELSE old[y] = x \/ cur[x] = y}
      next == h \cup seeded \cup after
  IN IF next = h THEN h ELSE Close(next, todo)

HeldFrom(done) == IF Seed THEN Close({}, Ops \ (done \cup unsel)) ELSE {}

PlanHeldFrom(h) == IF PlanSame THEN h ELSE (IF h # {} THEN Ops ELSE {})

Init ==
  /\ tRead \in Ids \cup {NoId} /\ mRead \in Ops \cup {NoId}
  /\ cur \in [Ops -> Ids \cup {NoId}] /\ old \in [Ops -> Ops \cup {NoId}]
  /\ hidden \in [Ops -> (IF HiddenReads THEN Ops \cup {NoId} ELSE {NoId})]
  /\ inPlace \in [Ops -> (IF InPlaces THEN BOOLEAN ELSE {FALSE})]
  /\ \A x \in Ops : cur[x] # x /\ old[x] # x /\ hidden[x] # x
  /\ unsel \in (IF Unselected THEN {{}} \cup {{x} : x \in Ops} ELSE {{}})
  \* What reverts onto an op that never runs is main's case.
  /\ \A x \in Ops : old[x] \notin unsel /\ hidden[x] \notin unsel
  /\ failedOp \in (IF FailedOps THEN Ops \cup {NoId} ELSE {NoId}) /\ {failedOp} \cap unsel = {}
  \* <<late failed op, the completed op it awaits>>.
  /\ awaits \in {<<NoId, NoId>>} \cup (IF failedOp = NoId THEN {} ELSE {<<failedOp, c>> : c \in Ops \ ({failedOp} \cup unsel)})
  /\ rank \in [Ops -> 1..3] /\ \A x, y \in Ops : x # y => rank[x] # rank[y]
  \* Without Cycles the graph is acyclic and the replay drops no edge.
  /\ \A x, y \in Ops : Await(x, y) => rank[x] < rank[y]
  /\ Cycles \/ \A x, y \in Ops : Edge(x, y) => rank[x] < rank[y]
  \* A failed op's own pass and an edge into it cannot both hold: main's pass order wins.
  /\ \A x \in Ops : Pass(failedOp, x) => ~Kept(x, failedOp)
  /\ ran = {} /\ journal = TRUE /\ held = {} /\ phase = "idle" /\ interrupts = 0
  /\ planHeld = PlanHeldFrom(HeldFrom({}))

Start ==
  /\ phase = "idle" /\ journal
  /\ IF ~Finish /\ Close({}, Ops \ (ran \cup unsel)) # {}
       THEN phase' = "refused" /\ UNCHANGED held
       ELSE held' = HeldFrom(ran) /\ phase' = "run"
  /\ UNCHANGED <<graph, ran, journal, interrupts, planHeld>>

Step(x) ==
  /\ phase = "run" /\ x \notin ran \cup held \cup unsel
  /\ \A y \in Ops : Before(y, x) => y \in ran \cup held \cup unsel
  /\ ran' = ran \cup {x}
  /\ UNCHANGED <<graph, journal, held, phase, interrupts, planHeld>>

End ==
  /\ phase = "run" /\ ~\E x \in Ops : ENABLED Step(x)
  /\ journal' = (KeepHeld /\ held # {})
  /\ phase' = "done"
  /\ UNCHANGED <<graph, ran, held, interrupts, planHeld>>

Interrupt ==
  /\ phase = "run" /\ interrupts < MaxInterrupts
  /\ phase' = "idle" /\ held' = {} /\ interrupts' = interrupts + 1
  /\ UNCHANGED <<graph, ran, journal, planHeld>>

Stop == phase \in {"done", "refused"}
Done == Stop /\ UNCHANGED vars

Next == Start \/ (\E x \in Ops : Step(x)) \/ End \/ Interrupt \/ Done
Spec == Init /\ [][Next]_vars /\ WF_vars(Start) /\ WF_vars(End) /\ \A x \in Ops : WF_vars(Step(x))

Ver(y) == IF y \in ran THEN "old" ELSE "new"
Holds(y, v) == y \in {"M", NoId} \/ Ver(y) = v

TypeOK == ran \subseteq Ops /\ held \subseteq Ops /\ planHeld \subseteq Ops /\ journal \in BOOLEAN
  /\ phase \in {"idle", "run", "done", "refused"} /\ interrupts \in 0..MaxInterrupts

\* Every record reads the version of each id it expects, stated without the held set.  An op that
\* has not run may read an in-place change until it runs, as in main; once the run stops it stays.
\* A read across an edge the replay dropped is main's warned cycle until the run stops, and what
\* reads an op that never runs is main's run-time gate, which is not asked here.
NoReadOfGone ==
  /\ Holds(tRead, "new") /\ Holds(mRead, "new")
  /\ \A x \in ran : \A y \in {old[x], hidden[x]} :
       (Stop \/ y \notin Ops \/ rank[y] < rank[x]) => Holds(y, "old")
  /\ \A x \in ran : awaits[1] = x => Holds(awaits[2], "old")
  /\ \A x \in Ops \ (ran \cup unsel) : cur[x] \in ran =>
       x \notin held /\ ~Stop /\ (inPlace[cur[x]] \/ rank[cur[x]] < rank[x])
\* An op that has not run stays in the journal (no orphan of the copies only it records).
NoOrphan == (Ops \ unsel) \ ran # {} => journal
\* Every op no staying record needs has run once the run stops, over any re-run.
FinishesUnheld == Stop => \A x \in Ops \ (unsel \cup Close({}, Ops \ unsel)) : x \in ran
\* The plan never shows held an op the run does, and names every op the run holds.
PlanShowsEveryAct == (\A x \in ran : x \notin planHeld) /\ held \subseteq planHeld
\* With no newer reader, finishing holds nothing: the run is main's.
NoReaderNoHold == Reach({"T", "M"}) \cap Ops = {} => held = {}
Converges == <>Stop
=============================================================================
