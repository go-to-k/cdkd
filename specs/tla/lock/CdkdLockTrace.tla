---------------------------- MODULE CdkdLockTrace ----------------------------
(* Trace validation of CdkdLock against the real TypeScript code.

   tests/unit/state/lock-trace.test.ts drives real LockManager /
   S3StateBackend / persistStateAfterOutputFailure flows against an in-memory
   S3 with conditional writes, and records every call on lock.json and
   state.json at the S3 boundary.  It writes the traces as the module
   TraceData (`Traces`, a sequence of traces; each trace a sequence of event
   records).  This spec accepts a trace iff it is a behavior of CdkdLock:
   each step consumes one event and must be the CdkdLock action that event
   corresponds to, with the condition the code sent and the outcome S3 gave.

   A trace no CdkdLock action explains leaves this spec with no successor
   state, which TLC reports as a DEADLOCK: run it with deadlock checking on
   (specs/tla/run.sh trace does).  Technique: Cirstea, Kuppe, Merz et al.,
   "Validating Traces of Distributed Programs Against TLA+ Specifications"
   (2024).

   Event fields:
     proc     "p1" | "p2" (deploy processes) | "force" (`cdkd force-unlock`)
     obj      "lock" | "state"
     op       "put" | "get" | "del"
     cond     "none" | "ifNoneMatch" | "ifMatch";  condEtag: the If-Match ETag, else 0
     outcome  "ok" | "412" | "404" | "503" (transient fault the harness injected)
     etag     ETag minted by a successful PUT / returned by a GET, else 0
     exp      the lock body's expiresAt on a lock PUT, else 0
     existed  whether the object existed when S3 applied the call
     t        the clock (ms, relative to the harness's epoch) when S3 applied it

   Steps that are NOT events:
     - AdvanceTime: a run of CdkdLock Ticks, compressed into one jump to the
       next event's time.  Sound because the trace is checked with
       TimelyRenewal = FALSE, where Tick's only guard is `now < MaxTime`.
     - SilentRelease: Release by a process that lost its lock sends nothing
       to S3 (src/state/lock-manager/release.ts, #doReleaseLock), so it is taken as soon as enabled.
     - A transient renewal failure (outcome "503") changes no CdkdLock
       variable (assumption L3): a stuttering step, but its condition is still
       checked -- an unconditional renewal is rejected whatever S3 answered. *)
EXTENDS Naturals, Sequences, TraceData

CONSTANTS Procs, TTL, MaxTime, Saves, MaxAttempts,
          TimelyRenewal, RetryMode, ForceUnlocks

VARIABLES now, lock, etag, state, pc, heldEtag, lost, seen, curEtag,
          incorporated, savesLeft, attempts, forced, lostUpdate, renewedAt,
          stamp,
          tr,   \* which trace (one initial state per trace)
          i     \* index of the next unconsumed event

L == INSTANCE CdkdLock
\* Spelled out rather than L!vars: TLC cannot prime an instance's tuple.
lvars == <<now, lock, etag, state, pc, heldEtag, lost, seen, curEtag,
          incorporated, savesLeft, attempts, forced, lostUpdate, renewedAt, stamp>>
NoLock == L!NoLock

Log == Traces[tr]
E == Log[i]

Init == L!Init /\ tr \in DOMAIN Traces /\ i = 1

\* What S3 answers a conditional or unconditional DELETE on lock.json.
DeleteOutcomeOK(e) ==
  /\ e.existed = (lock /= NoLock)
  /\ e.outcome \in {"ok", "404", "412"}
  /\ IF e.cond = "none"
     THEN e.outcome = "ok"            \* an unconditional DELETE of nothing succeeds
     ELSE /\ (e.outcome = "404") = (lock = NoLock)
          /\ (e.outcome = "ok") = (lock /= NoLock /\ lock.ver = e.condEtag)

\* PUT lock.json If-None-Match:* -- Acquire (idle) or PutAfterDel.
LockCreate(e) ==
  LET p == e.proc IN
  /\ p \in Procs
  /\ e.cond = "ifNoneMatch"
  /\ L!Acquire(p) \/ L!PutAfterDel(p)
  /\ IF e.outcome = "ok"
     THEN lock' = [owner |-> p, exp |-> e.exp, ver |-> e.etag]
     ELSE /\ e.outcome = "412"
          /\ lock /= NoLock
          /\ lock' = lock

\* PUT lock.json If-Match:<held> -- Renew.
LockRenew(e) ==
  LET p == e.proc IN
  /\ p \in Procs
  /\ e.cond = "ifMatch"
  /\ e.condEtag = heldEtag[p]
  /\ IF e.outcome = "503"
     THEN /\ pc[p] \in L!WorkStates \cup {"releasing"}
          /\ ~lost[p]
          /\ UNCHANGED lvars
     ELSE /\ L!Renew(p)
          /\ IF e.outcome = "ok"
             THEN /\ ~lost'[p]
                  /\ lock'.ver = e.etag
                  /\ lock'.exp = e.exp
             ELSE /\ lost'[p]
                  /\ (e.outcome = "404") = (lock = NoLock)
                  /\ e.outcome \in {"404", "412"}

\* GET lock.json -- ReadExisting after a refused acquire; any other read
\* (the retry loop's getLockInfo, adoptOwnWrite, force-unlock's read)
\* changes no CdkdLock variable.
LockRead(e) ==
  LET p == e.proc IN
  /\ e.outcome \in {"ok", "404"}
  /\ (e.outcome = "404") = (lock = NoLock)
  /\ e.outcome = "ok" => lock.ver = e.etag
  /\ IF p \in Procs /\ pc[p] = "readExisting"
     THEN L!ReadExisting(p)
     ELSE UNCHANGED lvars

\* DELETE lock.json If-Match -- DelExpired (takeover) or Release.
LockDelete(e) ==
  LET p == e.proc IN
  /\ p \in Procs
  /\ e.cond = "ifMatch"
  /\ DeleteOutcomeOK(e)
  /\ \/ /\ pc[p] = "delExpired"
        /\ e.condEtag = seen[p]
        /\ L!DelExpired(p)
     \/ /\ pc[p] = "releasing"
        /\ ~lost[p]
        /\ e.condEtag = heldEtag[p]
        /\ L!Release(p)

\* Unconditional DELETE lock.json by `cdkd force-unlock`.
LockForce(e) ==
  /\ e.cond = "none"
  /\ DeleteOutcomeOK(e)
  /\ IF lock /= NoLock THEN L!ForceUnlock ELSE UNCHANGED lvars

\* GET state.json -- ReadState after acquiring, RetryRead after a 412.
StateRead(e) ==
  LET p == e.proc IN
  /\ p \in Procs
  /\ e.outcome = "ok"
  /\ e.etag = state.ver
  /\ \/ pc[p] = "readState" /\ L!ReadState(p)
     \/ pc[p] = "retryRead" /\ L!RetryRead(p)

\* PUT state.json If-Match -- Save, or RetrySave after RetryRead.
StateWrite(e) ==
  LET p == e.proc IN
  /\ p \in Procs
  /\ e.cond = "ifMatch"
  /\ e.condEtag = curEtag[p]
  /\ \/ pc[p] = "working" /\ L!Save(p)
     \/ pc[p] = "retrySave" /\ L!RetrySave(p)
  /\ e.outcome = "ok" => state'.ver = e.etag
  /\ e.outcome = "412" => state' = state
  /\ e.outcome \in {"ok", "412"}

Step(e) ==
  CASE e.obj = "lock" /\ e.op = "put" /\ e.cond = "ifNoneMatch" -> LockCreate(e)
    [] e.obj = "lock" /\ e.op = "put" /\ e.cond /= "ifNoneMatch" -> LockRenew(e)
    [] e.obj = "lock" /\ e.op = "get"                             -> LockRead(e)
    [] e.obj = "lock" /\ e.op = "del" /\ e.proc = "force"         -> LockForce(e)
    [] e.obj = "lock" /\ e.op = "del" /\ e.proc /= "force"        -> LockDelete(e)
    [] e.obj = "state" /\ e.op = "get"                            -> StateRead(e)
    [] e.obj = "state" /\ e.op = "put"                            -> StateWrite(e)
    [] OTHER                                                      -> FALSE

LostReleasing == \E p \in Procs : pc[p] = "releasing" /\ lost[p]

SilentRelease ==
  /\ \E p \in Procs : pc[p] = "releasing" /\ lost[p] /\ L!Release(p)
  /\ UNCHANGED <<tr, i>>

AdvanceTime ==
  /\ i <= Len(Log)
  /\ now < E.t
  /\ E.t <= MaxTime
  /\ now' = E.t
  /\ UNCHANGED <<lock, etag, state, pc, heldEtag, lost, seen, curEtag,
                 incorporated, savesLeft, attempts, forced, lostUpdate,
                 renewedAt, stamp, tr, i>>

Consume ==
  /\ i <= Len(Log)
  /\ now = E.t
  /\ Step(E)
  /\ i' = i + 1
  /\ UNCHANGED tr

\* The whole trace was explained: stutter so TLC does not call it a deadlock.
Finished ==
  /\ i > Len(Log)
  /\ UNCHANGED <<lvars, tr, i>>

Next ==
  IF LostReleasing
  THEN SilentRelease
  ELSE AdvanceTime \/ Consume \/ Finished

Spec == Init /\ [][Next]_<<lvars, tr, i>>
=============================================================================
