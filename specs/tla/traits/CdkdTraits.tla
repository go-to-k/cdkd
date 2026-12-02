---------------------------- MODULE CdkdTraits ----------------------------
(* cdkd's orchestration under measured AWS timing traits: three resources, one
   path per run, AWS traits chosen nondeterministically in Init.  Found #7532
   (a rollback delete refused while a consumer the rollback just deleted was
   still DELETING was surfaced as a failure, leaving the producer in AWS).

   Cited files (each short citation below resolves to one of these; the
   tla-sync gate in .markgate.yml covers every one):
     src/deployment/deploy-engine/create.ts
     src/deployment/deploy-engine/update-in-place.ts
     src/deployment/deploy-engine/replacement/delete-first.ts
     src/deployment/rollback-executor/plan.ts
     src/deployment/rollback-executor/replay-completed.ts
     src/deployment/rollback-executor/replay-orphan-delete.ts
     src/deployment/rollback-executor/replay-retry.ts
     src/cli/commands/destroy-runner/delete-resource.ts
     src/cli/commands/destroy-runner/delete-dag.ts

   Resources: P (producer: role / function / stream / queue), C (consumer of
   P: subscription / ESM / Version / policy user), F (a sibling whose create
   may fail hard and trigger the automatic rollback).

   Paths (one per run):
     fwd      create P, C, F (create.ts:348 engine.withRetry)        CrBudget
     rb       automatic rollback of completed CREATEs, dependents first
              (plan.ts:78 sortRollbackCreates), best-effort continue
              (replay-completed.ts:713); each delete retried by
              deleteWithRollbackRetry (replay-orphan-delete.ts:308,
              replay-retry.ts:454, budget replay-retry.ts:414)     RbDelBudget
              (3 on main; 0 = main before #7532, the `-prefix` witness)
     destroy  delete F, C, P (delete-resource.ts:390 maxAttempts 3); a failed
              delete still lets its producers run (delete-dag.ts:39-41)
                                                                DestroyDelBudget
     replace  delete-first replacement of P, then C updated: old delete one
              call (delete-first.ts:149)                    DelFirstOldBudget
              re-create retried (delete-first.ts:289)       DelFirstNewBudget
              C update (update-in-place.ts:427)                     UpdBudget

   AWS traits (per run):
     prop   C's create/update fails transiently while P's principal propagates
            (Bound ticks after P's create)                            trait 1
     asyncC/asyncP  a delete returns, the resource stays "deleting" Bound
            ticks, holding its name and its reference to P            trait 2
     pend   P is "pending" Bound ticks after create; C refused        trait 3
     inuse  P's delete refused while C exists (active OR deleting)    trait 4

   Time: one Tick per retry sleep (every cdkd retry sleeps >= 1 s, and the
   traits are abstracted to Bound ticks <= every non-zero budget), plus up to
   MaxEnv free env ticks between cdkd steps. *)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS Bound, MaxEnv, CrBudget, UpdBudget, RbDelBudget, DestroyDelBudget,
          DelFirstOldBudget, DelFirstNewBudget

Res == {"P", "C", "F"}
Dep(d, r) == d = "C" /\ r = "P"

VARIABLES phase, ops, idx, att, aws, tm, pc, st, created,
          prop, asyncC, asyncP, pend, inuse, fFails,
          envT, hardFails, p2bad, ended

vars == <<phase, ops, idx, att, aws, tm, pc, st, created,
          prop, asyncC, asyncP, pend, inuse, fFails, envT, hardFails, p2bad, ended>>

Op(k, r) == [k |-> k, r |-> r]

Init ==
  /\ phase = "fwd"
  /\ ops = << Op("cr","P"), Op("cr","C"), Op("cr","F") >>
  /\ idx = 1 /\ att = 0
  /\ aws = [r \in Res |-> "none"] /\ tm = [r \in Res |-> 0] /\ pc = 0
  /\ st = [r \in Res |-> FALSE] /\ created = <<>>
  /\ prop \in BOOLEAN /\ asyncC \in BOOLEAN /\ asyncP \in BOOLEAN
  /\ pend \in BOOLEAN /\ inuse \in BOOLEAN /\ fFails \in BOOLEAN
  /\ envT = 0 /\ hardFails = {} /\ p2bad = FALSE /\ ended = "none"

Exists(r) == aws[r] \in {"pending", "active"}

\* AWS advances one tick: pending -> active, deleting -> gone, propagation done.
TickAws ==
  /\ tm' = [r \in Res |-> IF tm[r] > 0 THEN tm[r] - 1 ELSE 0]
  /\ aws' = [r \in Res |->
              IF tm[r] = 1 /\ aws[r] = "pending" THEN "active"
              ELSE IF tm[r] = 1 /\ aws[r] = "deleting" THEN "none"
              ELSE aws[r]]
  /\ pc' = IF pc > 0 THEN pc - 1 ELSE 0

\* Outcome of one attempt of op o: "ok", "transient" (clears on its own within
\* Bound ticks), or "perm".
Outcome(o) ==
  LET r == o.r IN
  CASE o.k = "cr" /\ r = "F" -> IF fFails THEN "perm" ELSE "ok"
    [] o.k = "cr" /\ r = "P" -> IF aws["P"] = "deleting" THEN "transient"  \* name hold
                                ELSE "ok"
    [] o.k \in {"cr", "upd"} /\ r = "C" ->
         IF aws["P"] = "pending" THEN "transient"                    \* trait 3
         ELSE IF ~Exists("P") THEN "perm"
         ELSE IF pc > 0 THEN "transient"                             \* trait 1
         ELSE "ok"
    [] o.k \in {"del", "delOld"} ->
         IF aws[r] \in {"none", "deleting"} THEN "ok"                \* not found = gone
         ELSE IF r = "P" /\ inuse /\ Exists("C") THEN "perm"         \* live user
         ELSE IF r = "P" /\ inuse /\ aws["C"] = "deleting" THEN "transient" \* trait 4
         ELSE "ok"

Budget(o) ==
  CASE phase = "fwd"     -> CrBudget
    [] phase = "rb"      -> RbDelBudget
    [] phase = "destroy" -> DestroyDelBudget
    [] phase = "replace" -> CASE o.k = "delOld" -> DelFirstOldBudget
                              [] o.k = "cr"     -> DelFirstNewBudget
                              [] OTHER          -> UpdBudget

Apply(o) ==
  LET r == o.r IN
  CASE o.k = "cr" ->
         /\ aws' = [aws EXCEPT ![r] = IF r = "P" /\ pend THEN "pending" ELSE "active"]
         /\ tm' = [tm EXCEPT ![r] = IF r = "P" /\ pend THEN Bound ELSE 0]
         /\ pc' = IF r = "P" /\ prop THEN Bound ELSE pc
         /\ st' = [st EXCEPT ![r] = TRUE]
         /\ created' = IF phase = "fwd" THEN Append(created, r) ELSE created
    [] o.k \in {"del", "delOld"} ->
         /\ IF aws[r] \in {"pending", "active"}
              THEN LET async == (r = "C" /\ asyncC) \/ (r = "P" /\ asyncP) IN
                   /\ aws' = [aws EXCEPT ![r] = IF async THEN "deleting" ELSE "none"]
                   /\ tm' = [tm EXCEPT ![r] = IF async THEN Bound ELSE 0]
              ELSE UNCHANGED <<aws, tm>>
         /\ pc' = pc
         \* rollback / destroy drop the record (replay-orphan-delete.ts:329);
         \* delete-first keeps P's record until the re-create records the new one.
         /\ st' = IF o.k = "del" THEN [st EXCEPT ![r] = FALSE] ELSE st
         /\ UNCHANGED created
    [] o.k = "upd" -> UNCHANGED <<aws, tm, pc, st, created>>

Rev(s) == [i \in 1..Len(s) |-> s[Len(s) - i + 1]]
DelOps(s) == [i \in 1..Len(s) |-> Op("del", s[i])]

\* Leave a phase after a hard failure or after its last op.
NextPhaseFromFwd(failed) ==
  IF failed
    THEN /\ phase' = "rb" /\ ops' = DelOps(Rev(created')) /\ UNCHANGED ended
    ELSE \/ /\ phase' = "destroy" /\ ops' = DelOps(<< "F", "C", "P" >>) /\ UNCHANGED ended
         \/ /\ phase' = "replace"
            /\ ops' = << Op("delOld","P"), Op("cr","P"), Op("upd","C") >>
            /\ UNCHANGED ended
         \/ /\ phase' = "done" /\ ops' = ops /\ ended' = "fwd" 

Step ==
  /\ phase # "done"
  /\ idx <= Len(ops)
  /\ LET o == ops[idx] IN
     LET out == Outcome(o) IN
     \/ /\ out = "ok"
        /\ Apply(o)
        /\ att' = 0
        /\ UNCHANGED <<hardFails, p2bad>>
        /\ IF phase = "fwd" /\ idx = Len(ops)
             THEN NextPhaseFromFwd(FALSE) /\ idx' = 1
             ELSE IF idx = Len(ops) /\ phase # "fwd"
               THEN phase' = "done" /\ ended' = phase /\ idx' = idx + 1 /\ UNCHANGED ops
               ELSE idx' = idx + 1 /\ UNCHANGED <<phase, ops, ended>>
     \/ /\ out = "transient" /\ att < Budget(o)            \* retry after a sleep
        /\ att' = att + 1
        /\ TickAws
        /\ UNCHANGED <<phase, ops, idx, st, created, hardFails, p2bad, ended>>
     \/ /\ (out = "perm" \/ (out = "transient" /\ att >= Budget(o)))  \* surfaced
        /\ hardFails' = hardFails \cup {[ph |-> phase, op |-> o, cause |-> out]}
        /\ p2bad' = (p2bad \/ out = "transient")
        /\ att' = 0
        /\ UNCHANGED <<aws, tm, pc, st, created>>
        /\ CASE phase = "fwd" ->
                  /\ NextPhaseFromFwd(TRUE) /\ idx' = 1
             [] phase \in {"rb", "destroy"} ->              \* best-effort: continue
                  IF idx = Len(ops) THEN phase' = "done" /\ ended' = phase /\ idx' = idx + 1 /\ UNCHANGED ops
                  ELSE idx' = idx + 1 /\ UNCHANGED <<phase, ops, ended>>
             [] phase = "replace" ->                        \* deploy fails (rollback of a
                  phase' = "done" /\ ended' = phase /\ idx' = idx /\ UNCHANGED ops
  /\ UNCHANGED <<prop, asyncC, asyncP, pend, inuse, fFails, envT>>

EnvTick ==
  /\ phase # "done" /\ envT < MaxEnv
  /\ envT' = envT + 1
  /\ TickAws
  /\ UNCHANGED <<phase, ops, idx, att, st, created, prop, asyncC, asyncP, pend,
                 inuse, fFails, hardFails, p2bad, ended>>

\* An empty op list (rollback of a run that created nothing).
Finish ==
  /\ phase \notin {"done", "fwd"} /\ idx > Len(ops)
  /\ phase' = "done" /\ ended' = phase
  /\ UNCHANGED <<ops, idx, att, aws, tm, pc, st, created, prop, asyncC, asyncP,
                 pend, inuse, fFails, envT, hardFails, p2bad>>

Done == phase = "done" /\ UNCHANGED vars

Next == Step \/ Finish \/ EnvTick \/ Done
Spec == Init /\ [][Next]_vars /\ WF_vars(Step) /\ WF_vars(Finish)

TypeOK ==
  /\ phase \in {"fwd", "rb", "destroy", "replace", "done"}
  /\ aws \in [Res -> {"none", "pending", "active", "deleting"}]
  /\ att \in 0..10

\* P1: at the end, everything existing in AWS is recorded.
P1 == phase = "done" => \A r \in Res : Exists(r) => st[r]
\* P2: a transient failure within its bound is never surfaced.
P2 == ~p2bad
\* P3 (rollback): no live record references a resource the rollback deleted.
P3rb == (phase = "done" /\ ended = "rb")
          => ~(st["C"] /\ ~st["P"] /\ aws["P"] \in {"none", "deleting"})
\* P3 (destroy): a destroy reporting success leaves nothing cdkd owns.
P3destroy == (phase = "done" /\ ended = "destroy"
              /\ \A h \in hardFails : h.ph # "destroy")
               => \A r \in Res : ~Exists(r)
\* P4: every path ends.
P4 == <>(phase = "done")
=============================================================================
