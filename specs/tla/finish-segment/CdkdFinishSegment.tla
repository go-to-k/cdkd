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
     src/deployment/rollback-executor/shared-name-neighbours.ts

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

   Verdicts (`verdict`, with Verdicts): an op acts (changes its copy when it
   runs), is fixed (`--orphan` or a refused replacement routing: read from the
   flag and the journaled op alone, it never changes its copy), or is liftable
   (a stale-update refusal: `staleInPlaceId` reads other records and the
   run's moves, so at its own step it may act).  A hit counts only an acting
   target (newer-readers-preflight.ts#newerReaderHits, `acting`); the held
   closure's read rule skips only the fixed ops (`INERT`, `inert`), and
   ExemptLiftable = TRUE (`F-stale-prefix`, before 6b26f8d2b5) skipped the
   liftable ones too.  T and M read no liftable op: a hit skips it on main as
   well, which is main's case, not this model's.

   Run moves (`moved`, with RunMoves): one read the run's own moves create
   (the failed pass moves an id the replay order then follows) that the
   preflight and the plan do not see.  The run closes its held set over it
   as well (replay-completed.ts#replayRollbackUnbound, `heldOrder`;
   segment-finish.ts#widenedHolds, the `Also HELD` line).  Where a move may
   widen it, the plan keeps its sure set and names the rest as possibly held
   on its "May be HELD at run time" line (preview.ts#printPass, `failedMoves`,
   MOVED_MORE, MOVED_HOLD; a move that may decide the check, `moveDecides`,
   prints no sure set, which this model's sure set covers), so what the run
   holds is in the plan's sure set or, with a move, its possible line.

   Shared names (`shares`, with SharedNames): two ops whose records name one
   AWS-side object written in place (an inline policy on a principal, a
   Route 53 record set, a group membership, one type and id, any op of an
   unkeyed shared type, a parent whose delete takes a child naming it, a
   principal or parent an unreadable value may name;
   shared-name-neighbours.ts#sharedNameNeighbours).  An
   op that acts writes over what the other's record holds, so the closure
   holds both (segment-holds.ts#closeHeld, `sharesName`); a fixed op sends
   no call and is not held (`inert`).

     Start  the held set: the fixpoint of what T or M reads among the acting
            ops, what a held op reads but a fixed op, and every op an edge
            (the run's moves' too, RunWidens) puts after a held op, and
            every op naming an object a held op names (ShareHold).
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
   while the run finishes it; ExemptLiftable = TRUE (`F-stale-prefix`): a
   lifted stale refusal reverts under a held reader; RunWidens = FALSE
   (`F-moved-prefix`): the run holds only the preflight's set and runs past
   a read its own move made; PlanMoved = FALSE (`F-moved-plan`): the plan
   names a sure set a move widens; ShareHold = FALSE (`F-shares-prefix`,
   before the shared-name closure): an unheld op overwrites the inline
   policy a held op's record holds. *)
EXTENDS Naturals, FiniteSets

CONSTANTS Finish, Seed, WalkHeld, ByOrder, PreDrop, FailedAwaits, KeepHeld, PlanSame,
  MaxInterrupts, HiddenReads, InPlaces, Unselected, FailedOps, Cycles,
  Verdicts, ExemptLiftable, RunMoves, RunWidens, PlanMoved, SharedNames, ShareHold

Ops == {"X", "Y", "Z"}
Ids == Ops \cup {"M"}
NoId == "none"

VARIABLES tRead, mRead, cur, old, hidden, inPlace, unsel, failedOp, awaits, rank,
  verdict, moved, shares, ran, acted, journal, held, phase, interrupts, planHeld, planMay

vars == <<tRead, mRead, cur, old, hidden, inPlace, unsel, failedOp, awaits, rank,
  verdict, moved, shares, ran, acted, journal, held, phase, interrupts, planHeld, planMay>>
graph == <<tRead, mRead, cur, old, hidden, inPlace, unsel, failedOp, awaits, rank,
  verdict, moved, shares>>
NoEdge == <<NoId, NoId>>

\* An order edge the preflight sees: x runs before y.
Edge(x, y) == (cur[x] = y /\ ~inPlace[y]) \/ old[y] = x \/ hidden[y] = x
\* y reads x's old version through a move only the run makes: y runs after x.
Moved(x, y) == moved = <<x, y>>
RunEdge(x, y) == Edge(x, y) \/ Moved(x, y)
\* x's and y's records name one object written in place.
Shares(x, y) == shares = <<x, y>> \/ shares = <<y, x>>
\* A late failed op awaits the completed op whose reverted value it reads.
Await(x, y) == awaits = <<y, x>>
\* The edges the replay keeps once it dropped those closing a cycle.
Kept(x, y) == (RunEdge(x, y) /\ rank[x] < rank[y]) \/ Await(x, y)
\* A failed op in its own pass runs before the completed ops.
Pass(x, y) == x \in Ops /\ failedOp = x /\ awaits = <<NoId, NoId>> /\ y # x
Before(x, y) == Kept(x, y) \/ Pass(x, y)

Reads(r) == IF r = "T" THEN {tRead} ELSE IF r = "M" THEN {mRead} ELSE {cur[r]}
Reach(rs) == LET direct == UNION {Reads(r) : r \in rs}
             IN direct \cup (IF "M" \in direct THEN {mRead} ELSE {})
Acting == {x \in Ops : verdict[x] = "act"}
\* What the read rule skips: the fixed ops, and the liftable ones with ExemptLiftable.
Exempt == {x \in Ops : verdict[x] = "fixed" \/ (ExemptLiftable /\ verdict[x] = "liftable")}

\* `run`: the run's own closure, over its moves' reads too (RunWidens); else the preflight's.
RECURSIVE Close(_, _, _)
Close(h, todo, run) ==
  LET seeded == ((Reach({"T", "M"}) \cap Acting) \cup
                 (IF WalkHeld THEN Reach(h) \ Exempt ELSE {})) \cap todo
      edge(x, y) == IF PreDrop THEN (Edge(x, y) \/ (run /\ Moved(x, y))) ELSE Kept(x, y)
      after == {y \in todo : \E x \in h :
                  IF ByOrder THEN (edge(x, y) /\ ~Await(x, y)) \/ (FailedAwaits /\ Await(x, y))
                  ELSE old[y] = x \/ cur[x] = y}
      named == {y \in todo : ShareHold /\ verdict[y] # "fixed" /\ \E x \in h : Shares(x, y)}
      next == h \cup seeded \cup after \cup named
  IN IF next = h THEN h ELSE Close(next, todo, run)

HeldFrom(done, run) == IF Seed THEN Close({}, Ops \ (done \cup unsel), run) ELSE {}

PlanHeldFrom(h) == IF PlanSame THEN h ELSE (IF h # {} THEN Ops ELSE {})
\* A move the plan sees: it keeps its sure set and names every op as possibly held.
MoveDecides == PlanMoved /\ moved # NoEdge

Init ==
  /\ tRead \in Ids \cup {NoId} /\ mRead \in Ops \cup {NoId}
  /\ cur \in [Ops -> Ids \cup {NoId}] /\ old \in [Ops -> Ops \cup {NoId}]
  /\ hidden \in [Ops -> (IF HiddenReads THEN Ops \cup {NoId} ELSE {NoId})]
  /\ verdict \in [Ops -> (IF Verdicts THEN {"act", "fixed", "liftable"} ELSE {"act"})]
  /\ Cardinality({x \in Ops : verdict[x] # "act"}) <= 1
  \* A liftable op is held by a share as an acting one is: F-shares bounds it: the closure treats it as acting, and it may only act less.
  /\ SharedNames => \A x \in Ops : verdict[x] # "liftable"
  \* A lifted stale refusal is an in-place revert: it moves no copy and takes no order edge.
  /\ inPlace \in {f \in [Ops -> BOOLEAN] :
       \A x \in Ops : IF verdict[x] = "liftable" THEN f[x] ELSE (f[x] => InPlaces)}
  /\ \A x \in Ops : cur[x] # x /\ old[x] # x /\ hidden[x] # x
  /\ unsel \in (IF Unselected THEN {{}} \cup {{x} : x \in Ops} ELSE {{}})
  \* What reverts onto an op that never runs is main's case.
  /\ \A x \in Ops : old[x] \notin unsel /\ hidden[x] \notin unsel
  /\ failedOp \in (IF FailedOps THEN Ops \cup {NoId} ELSE {NoId}) /\ {failedOp} \cap unsel = {}
  \* A failed op of an id sends its own call: it is never inert.
  /\ failedOp # NoId => verdict[failedOp] = "act"
  \* <<late failed op, the completed op it awaits>>.
  /\ awaits \in {<<NoId, NoId>>} \cup (IF failedOp = NoId THEN {} ELSE {<<failedOp, c>> : c \in Ops \ ({failedOp} \cup unsel)})
  /\ rank \in [Ops -> 1..3] /\ \A x, y \in Ops : x # y => rank[x] # rank[y]
  \* Without Cycles the graph is acyclic and the replay drops no edge.
  /\ \A x, y \in Ops : Await(x, y) => rank[x] < rank[y]
  /\ Cycles \/ \A x, y \in Ops : Edge(x, y) => rank[x] < rank[y]
  \* A hit skips a liftable op on main too: main's case, not this model's.
  /\ \A x \in Reach({"T", "M"}) \cap Ops : verdict[x] # "liftable"
  /\ moved \in {NoEdge} \cup (IF RunMoves THEN {<<x, y>> : x, y \in Ops \ unsel} ELSE {})
  /\ moved # NoEdge => moved[1] # moved[2] /\ rank[moved[1]] < rank[moved[2]]
  /\ shares \in {NoEdge} \cup (IF SharedNames THEN {<<x, y>> : x, y \in Ops \ unsel} ELSE {})
  /\ shares # NoEdge => shares[1] # shares[2]
  \* A failed op's own pass and an edge into it cannot both hold: main's pass order wins.
  /\ \A x \in Ops : Pass(failedOp, x) => ~Kept(x, failedOp)
  /\ ran = {} /\ acted = {} /\ journal = TRUE /\ held = {} /\ phase = "idle" /\ interrupts = 0
  /\ planHeld = PlanHeldFrom(HeldFrom({}, FALSE))
  /\ planMay = IF MoveDecides THEN Ops ELSE {}

Start ==
  /\ phase = "idle" /\ journal
  /\ IF ~Finish /\ Close({}, Ops \ (ran \cup unsel), FALSE) # {}
       THEN phase' = "refused" /\ UNCHANGED held
       ELSE held' = HeldFrom(ran, RunWidens) /\ phase' = "run"
  /\ UNCHANGED <<graph, ran, acted, journal, interrupts, planHeld, planMay>>

Step(x) ==
  /\ phase = "run" /\ x \notin ran \cup held \cup unsel
  /\ \A y \in Ops : Before(y, x) => y \in ran \cup held \cup unsel
  /\ ran' = ran \cup {x}
  \* A fixed op never changes its copy; a liftable one may, once its refusal is lifted.
  /\ \E acts \in (IF verdict[x] = "liftable" THEN BOOLEAN ELSE {verdict[x] = "act"}) :
       acted' = IF acts THEN acted \cup {x} ELSE acted
  /\ UNCHANGED <<graph, journal, held, phase, interrupts, planHeld, planMay>>

End ==
  /\ phase = "run" /\ ~\E x \in Ops : ENABLED Step(x)
  /\ journal' = (KeepHeld /\ held # {})
  /\ phase' = "done"
  /\ UNCHANGED <<graph, ran, acted, held, interrupts, planHeld, planMay>>

Interrupt ==
  /\ phase = "run" /\ interrupts < MaxInterrupts
  /\ phase' = "idle" /\ held' = {} /\ interrupts' = interrupts + 1
  /\ UNCHANGED <<graph, ran, acted, journal, planHeld, planMay>>

Stop == phase \in {"done", "refused"}
Done == Stop /\ UNCHANGED vars

Next == Start \/ (\E x \in Ops : Step(x)) \/ End \/ Interrupt \/ Done
Spec == Init /\ [][Next]_vars /\ WF_vars(Start) /\ WF_vars(End) /\ \A x \in Ops : WF_vars(Step(x))

\* An op that ran without acting left its copy as it was: reading it at new holds, and reading
\* its old version is main's refused or orphaned op, not this model's.
Holds(y, v) == y \in {"M", NoId} \/ (v = "new" /\ y \notin acted) \/ (v = "old" /\ y \in ran)

TypeOK == ran \subseteq Ops /\ acted \subseteq ran /\ held \subseteq Ops /\ planHeld \subseteq Ops
  /\ planMay \subseteq Ops /\ journal \in BOOLEAN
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
  /\ \A x \in ran : moved[2] = x => Holds(moved[1], "old")
  \* A held op's record still holds the object it names: no op that acted wrote over it.
  /\ \A y \in held : \A x \in acted : ~Shares(x, y)
  /\ \A x \in Ops \ (ran \cup unsel) : cur[x] \in acted =>
       x \notin held /\ ~Stop /\ (inPlace[cur[x]] \/ rank[cur[x]] < rank[x])
\* An op that has not run stays in the journal (no orphan of the copies only it records).
NoOrphan == (Ops \ unsel) \ ran # {} => journal
\* Every op no staying record needs has run once the run stops, over any re-run.
FinishesUnheld == Stop => \A x \in Ops \ (unsel \cup Close({}, Ops \ unsel, RunWidens)) : x \in ran
\* The plan never shows held an op the run does, and names every op the run holds: in its sure
\* set, or, where a move may decide, in its "May be HELD at run time" line.
PlanShowsEveryAct == (\A x \in ran : x \notin planHeld) /\ held \subseteq planHeld \cup planMay
\* With no newer reader, finishing holds nothing: the run is main's.
NoReaderNoHold == Reach({"T", "M"}) \cap Ops = {} => held = {}
Converges == <>Stop
=============================================================================
