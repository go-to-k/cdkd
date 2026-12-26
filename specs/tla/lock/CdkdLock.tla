------------------------------ MODULE CdkdLock ------------------------------
(* Model of cdkd's S3 lease lock (src/state/lock-manager/*.ts) and the deploy
   engine's state.json saves (src/deployment/deploy-engine/execute.ts).

   S3 is linearizable per key; each successful write mints a new ETag (a
   global counter here).  Each S3 call is one atomic step; the gaps between a
   process's calls are where other processes interleave.

   Cited files (each short citation below resolves to one of these; the
   tla-sync gate in .markgate.yml covers every one):
     src/state/lock-manager.ts
     src/state/lock-manager/acquire.ts
     src/state/lock-manager/read.ts
     src/state/lock-manager/release.ts
     src/state/lock-manager/renewal.ts
     src/state/lock-manager/shared.ts
     src/state/s3-state-backend/state-record.ts
     src/state/state-save-conflict.ts
     src/deployment/deploy-engine/execute.ts
     tests/unit/state/lock-trace.test.ts         (the trace harness)
     tests/unit/state/_conditional-s3.ts

   Code map (paths relative to src/; lock-manager/ = state/lock-manager/):
     Acquire        lock-manager/acquire.ts#acquireLock   PUT lock IfNoneMatch:'*'
     ReadExisting   lock-manager/acquire.ts#getLockRecord + isLockExpired
     DelExpired     lock-manager/acquire.ts#acquireLock  DELETE lock IfMatch:<read etag>
     PutAfterDel    lock-manager/acquire.ts#acquireLock  PUT lock IfNoneMatch:'*' (retry once)
     Renew          lock-manager/renewal.ts#doRenewLock   PUT lock IfMatch:<held etag>, 412/404 => lost
                    (also lock-manager/renewal.ts#listRetiringExports, one such renewal
                    whose body adds the names; it waits for any renewal in flight and
                    is refused once the release has begun)
     Release        lock-manager/release.ts#doReleaseLock   DELETE lock IfMatch:<held etag>, skip if lost
     ForceUnlock    lock-manager/release.ts#forceReleaseLock  DELETE lock, unconditional
     ReadState      state/s3-state-backend/state-record.ts#getState GET state
     Save           deployment/deploy-engine/execute.ts#persistStateAfterOutputFailure  PUT state IfMatch:<currentEtag>
     RetryRead/Save deployment/deploy-engine/execute.ts#persistStateAfterOutputFailure -> state/state-save-conflict.ts#retryStateSaveOverOwnWrite
                    RetryMode "own" (main since #7523's fix): readOwnStateWrite
                    (state/s3-state-backend/state-record.ts#readOwnStateWrite) GETs the body only
                    when this process has landed a write, and the retry PUTs only
                    over this process's own last write; otherwise it refuses.
                    RetryMode "blind" (before the fix): re-read the ETag only and
                    PUT the SAME in-memory body IfMatch:<fresh etag>.
                    (state/s3-state-backend/state-record.ts#saveState is the PUT itself)

   Modelling assumptions:
     L1 One S3 call = one atomic step; S3 is strongly consistent per key.
        No response is lost, so under RetryMode "own" the retry always
        refuses: the lost-response case it exists for (a PUT that landed
        but whose answer did not arrive) is not modelled.
     L2 A deadline is the clock reading the code took plus TTL.  A renewal
        reads the clock just before its PUT; the trace harness never advances
        the clock while a lock PUT is in flight, so that is the PUT's step.
        An acquisition attempt reads it ONCE, at its start (acquire.ts#acquireLock),
        and the takeover PUT after DelExpired reuses that body
        (acquire.ts#acquireLock): `stamp` carries that reading, so a takeover's lease
        is short by the takeover's own latency.  (Found by trace validation:
        the first cut stamped every deadline at its PUT.)  The harness relies
        on the code getting from its clock read to the parked S3 call in
        microtasks only (its settle() drains them before the clock may move):
        a cited path that starts awaiting real I/O there breaks L2 in the
        harness, not in the code.
     L3 A renewal that fails transiently (throttle, 5xx) changes nothing and is
        not a step.  `TimelyRenewal = FALSE` lets the clock pass a live
        holder's deadline: that is how starved renewals are represented.
     L4 A renewal already in flight when the process starts to release can
        still land: `releaseLock` awaits it (lock-manager/release.ts#doReleaseLock) before
        it reads the ETag.  Renew is therefore enabled in "releasing" too.
        The code lands at most ONE such renewal (`releaseLock` stops the
        timer first); the model allows more, a deliberate over-approximation.
     L5 Acquisition retries are bounded by MaxAttempts; the free re-attempts
        after an empty read (acquire.ts#acquireLockWithRetry) and the reads behind them change
        no S3 object, so they are not separate steps.
     L6 A save is one PUT; any failed save ends the process's write phase.
*)
EXTENDS Naturals, FiniteSets

CONSTANTS Procs, TTL, MaxTime, Saves, MaxAttempts,
          TimelyRenewal,   \* TRUE: a live holder always renews before expiry
          RetryMode,       \* "none" | "blind" (before #7523's fix) | "own" (main)
          ForceUnlocks     \* how many `cdkd force-unlock` runs may happen

NoLock == [owner |-> "none", exp |-> 0, ver |-> 0]

VARIABLES now, lock, etag, state, pc, heldEtag, lost, seen, curEtag,
          incorporated, savesLeft, attempts, forced, lostUpdate, renewedAt,
          stamp   \* when p's current acquisition attempt read the clock (L2)

vars == <<now, lock, etag, state, pc, heldEtag, lost, seen, curEtag,
          incorporated, savesLeft, attempts, forced, lostUpdate, renewedAt, stamp>>

WorkStates == {"readState", "working", "retryRead", "retrySave"}

Init ==
  /\ now = 0
  /\ lock = NoLock
  /\ etag = 1
  /\ state = [ver |-> 1, writer |-> "init"]
  /\ pc = [p \in Procs |-> "idle"]
  /\ heldEtag = [p \in Procs |-> 0]
  /\ lost = [p \in Procs |-> FALSE]
  /\ seen = [p \in Procs |-> 0]
  /\ curEtag = [p \in Procs |-> 0]
  /\ incorporated = [p \in Procs |-> {}]
  /\ savesLeft = [p \in Procs |-> Saves]
  /\ attempts = [p \in Procs |-> 0]
  /\ forced = 0
  /\ lostUpdate = FALSE
  /\ renewedAt = [p \in Procs |-> 0]
  /\ stamp = [p \in Procs |-> 0]

Expired(l) == l /= NoLock /\ l.exp <= now

GiveUpOrRetry(p) ==
  IF attempts[p] + 1 >= MaxAttempts
  THEN /\ pc' = [pc EXCEPT ![p] = "done"]
       /\ attempts' = [attempts EXCEPT ![p] = attempts[p] + 1]
  ELSE /\ pc' = [pc EXCEPT ![p] = "idle"]
       /\ attempts' = [attempts EXCEPT ![p] = attempts[p] + 1]

\* `t`: the clock reading the lock's deadline is computed from (L2).
Take(p, t) ==
  /\ lock' = [owner |-> p, exp |-> t + TTL, ver |-> etag + 1]
  /\ etag' = etag + 1
  /\ heldEtag' = [heldEtag EXCEPT ![p] = etag + 1]
  /\ pc' = [pc EXCEPT ![p] = "readState"]

Acquire(p) ==
  /\ pc[p] = "idle"
  /\ stamp' = [stamp EXCEPT ![p] = now]   \* acquire.ts#acquireLock
  /\ IF lock = NoLock
     THEN Take(p, now) /\ UNCHANGED attempts
     ELSE /\ pc' = [pc EXCEPT ![p] = "readExisting"]
          /\ UNCHANGED <<lock, etag, heldEtag, attempts>>
  /\ UNCHANGED <<now, state, lost, seen, curEtag, incorporated, savesLeft, forced, lostUpdate, renewedAt>>

ReadExisting(p) ==
  /\ pc[p] = "readExisting"
  /\ IF Expired(lock)
     THEN /\ seen' = [seen EXCEPT ![p] = lock.ver]
          /\ pc' = [pc EXCEPT ![p] = "delExpired"]
          /\ UNCHANGED attempts
     ELSE /\ GiveUpOrRetry(p)     \* live lock, or released meanwhile
          /\ UNCHANGED seen
  /\ UNCHANGED <<now, lock, etag, state, heldEtag, lost, curEtag, incorporated, savesLeft, forced, lostUpdate, renewedAt, stamp>>

DelExpired(p) ==
  /\ pc[p] = "delExpired"
  /\ IF lock /= NoLock /\ lock.ver = seen[p]
     THEN /\ lock' = NoLock
          /\ pc' = [pc EXCEPT ![p] = "putAfterDel"]
          /\ UNCHANGED attempts
     ELSE /\ GiveUpOrRetry(p) /\ UNCHANGED lock   \* 412: changed before takeover
  /\ UNCHANGED <<now, etag, state, heldEtag, lost, seen, curEtag, incorporated, savesLeft, forced, lostUpdate, renewedAt, stamp>>

PutAfterDel(p) ==
  /\ pc[p] = "putAfterDel"
  /\ IF lock = NoLock
     THEN Take(p, stamp[p]) /\ UNCHANGED attempts   \* acquire.ts#acquireLock reuses the lockInfo
     ELSE GiveUpOrRetry(p) /\ UNCHANGED <<lock, etag, heldEtag>>
  /\ UNCHANGED <<now, state, lost, seen, curEtag, incorporated, savesLeft, forced, lostUpdate, renewedAt, stamp>>

\* The deploy reads state.json once after taking the lock.
ReadState(p) ==
  /\ pc[p] = "readState"
  /\ curEtag' = [curEtag EXCEPT ![p] = state.ver]
  /\ incorporated' = [incorporated EXCEPT ![p] = {state.ver}]
  /\ pc' = [pc EXCEPT ![p] = IF Saves = 0 THEN "releasing" ELSE "working"]
  /\ UNCHANGED <<now, lock, etag, state, heldEtag, lost, seen, savesLeft, attempts, forced, lostUpdate, renewedAt, stamp>>

WriteState(p) ==
  /\ state' = [ver |-> etag + 1, writer |-> p]
  /\ etag' = etag + 1
  /\ curEtag' = [curEtag EXCEPT ![p] = etag + 1]
  \* The body is built from p's memory: it carries p's own lineage only.
  /\ lostUpdate' = (lostUpdate \/ state.ver \notin incorporated[p])
  /\ incorporated' = [incorporated EXCEPT ![p] = incorporated[p] \cup {etag + 1}]
  /\ savesLeft' = [savesLeft EXCEPT ![p] = savesLeft[p] - 1]
  /\ pc' = [pc EXCEPT ![p] = IF savesLeft[p] - 1 = 0 THEN "releasing" ELSE "working"]

Save(p) ==
  /\ pc[p] = "working"
  /\ IF state.ver = curEtag[p]
     THEN WriteState(p)
     \* "own" asks S3 only when this process landed a write (state-record.ts#readOwnStateWrite).
     ELSE /\ pc' = [pc EXCEPT ![p] =
                     IF RetryMode = "blind" \/ (RetryMode = "own" /\ savesLeft[p] < Saves)
                     THEN "retryRead" ELSE "releasing"]
          /\ UNCHANGED <<state, etag, curEtag, incorporated, savesLeft, lostUpdate>>
  /\ UNCHANGED <<now, lock, heldEtag, lost, seen, attempts, forced, renewedAt, stamp>>

RetryRead(p) ==
  /\ pc[p] = "retryRead"
  /\ IF RetryMode = "blind"
     THEN /\ curEtag' = [curEtag EXCEPT ![p] = state.ver]   \* ETag only, not the content
          /\ pc' = [pc EXCEPT ![p] = "retrySave"]
     ELSE \* "own": overwrite only this process's own last write, else refuse
          /\ pc' = [pc EXCEPT ![p] = IF state.ver = curEtag[p] THEN "retrySave" ELSE "releasing"]
          /\ UNCHANGED curEtag
  /\ UNCHANGED <<now, lock, etag, state, heldEtag, lost, seen, incorporated, savesLeft, attempts, forced, lostUpdate, renewedAt, stamp>>

RetrySave(p) ==
  /\ pc[p] = "retrySave"
  /\ IF state.ver = curEtag[p]
     THEN WriteState(p)
     ELSE /\ pc' = [pc EXCEPT ![p] = "releasing"]      \* warn and move on
          /\ UNCHANGED <<state, etag, curEtag, incorporated, savesLeft, lostUpdate>>
  /\ UNCHANGED <<now, lock, heldEtag, lost, seen, attempts, forced, renewedAt, stamp>>

Renew(p) ==
  /\ pc[p] \in WorkStates \cup {"releasing"}   \* L4
  /\ ~lost[p]
  \* The interval timer fires once per tick at most (renewedAt bounds it).
  /\ renewedAt[p] < now
  /\ renewedAt' = [renewedAt EXCEPT ![p] = now]
  /\ IF lock /= NoLock /\ lock.ver = heldEtag[p]
     THEN /\ lock' = [lock EXCEPT !.exp = now + TTL, !.ver = etag + 1]
          /\ etag' = etag + 1
          /\ heldEtag' = [heldEtag EXCEPT ![p] = etag + 1]
          /\ UNCHANGED lost
     ELSE /\ lost' = [lost EXCEPT ![p] = TRUE]   \* warns; the deploy keeps going
          /\ UNCHANGED <<lock, etag, heldEtag>>
  /\ UNCHANGED <<now, state, pc, seen, curEtag, incorporated, savesLeft, attempts, forced, lostUpdate, stamp>>

Release(p) ==
  /\ pc[p] = "releasing"
  /\ lock' = IF ~lost[p] /\ lock /= NoLock /\ lock.ver = heldEtag[p] THEN NoLock ELSE lock
  /\ pc' = [pc EXCEPT ![p] = "done"]
  /\ UNCHANGED <<now, etag, state, heldEtag, lost, seen, curEtag, incorporated, savesLeft, attempts, forced, lostUpdate, renewedAt, stamp>>

ForceUnlock ==
  /\ forced < ForceUnlocks
  /\ lock /= NoLock
  /\ lock' = NoLock
  /\ forced' = forced + 1
  /\ UNCHANGED <<now, etag, state, pc, heldEtag, lost, seen, curEtag, incorporated, savesLeft, attempts, lostUpdate, renewedAt, stamp>>

\* Under TimelyRenewal the clock cannot pass a live holder's deadline.
Tick ==
  /\ now < MaxTime
  /\ TimelyRenewal =>
       \A p \in Procs : (pc[p] \in WorkStates /\ ~lost[p] /\ lock.owner = p
                         /\ lock.ver = heldEtag[p]) => lock.exp > now + 1
  /\ now' = now + 1
  /\ UNCHANGED <<lock, etag, state, pc, heldEtag, lost, seen, curEtag, incorporated, savesLeft, attempts, forced, lostUpdate, renewedAt, stamp>>

Next ==
  \/ Tick \/ ForceUnlock
  \/ \E p \in Procs :
       \/ Acquire(p) \/ ReadExisting(p) \/ DelExpired(p) \/ PutAfterDel(p)
       \/ ReadState(p) \/ Save(p) \/ RetryRead(p) \/ RetrySave(p)
       \/ Renew(p) \/ Release(p)

Spec == Init /\ [][Next]_vars

\* Two processes inside a deploy's write phase at once.
MutualExclusion ==
  \A p, q \in Procs : (p /= q) => ~(pc[p] \in WorkStates /\ pc[q] \in WorkStates)

\* A state.json PUT replaced a version whose content the writer never read.
NoLostUpdate == ~lostUpdate

TypeOK == /\ now \in 0..MaxTime /\ forced \in 0..ForceUnlocks
=============================================================================
