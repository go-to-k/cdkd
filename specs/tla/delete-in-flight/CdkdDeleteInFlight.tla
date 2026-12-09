------------------------- MODULE CdkdDeleteInFlight -------------------------
(* A final-snapshot delete sent again while AWS is still deleting the
   resource (go-to-k/cdkd#7933): this run's retry after its gone-wait failed,
   or a re-run after an earlier run's wait ran out, or a delete someone else
   started.  AWS refuses a second delete while one runs; what cdkd may do with
   that refusal is decided by the snapshot the delete in flight is taking.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/provisioning/final-snapshot/in-flight-delete.ts
     src/provisioning/final-snapshot/pre-delete.ts
     src/provisioning/providers/rds/instance-delete.ts
     src/provisioning/providers/rds/cluster-delete.ts
     src/provisioning/providers/neptune/cluster-delete.ts
     src/provisioning/providers/docdb/cluster-delete.ts
     src/provisioning/providers/elasticache/cache-cluster.ts
     src/provisioning/cloud-control/write-only-delete-parameters/direct-delete-wait.ts

   Code map:
     Send      the site's delete (`sendDelete`, `DeleteCacheCluster`, the
               direct delete's `remove`); for Kind = "predelete" the
               snapshot-then-delete of `createPreDeleteFinalSnapshot`, whose
               snapshot call is what AWS refuses
     Decide    `joinsInFlightDelete` (atomic): this delete's own snapshot
               `creating` / `available`, or a cdkd-generated one `creating`,
               or `available` when its recorded source creation time is the
               live resource's (same generation; "earlier" here);
               `joinInFlightPreDeleteDelete` (predelete): the source reads
               `deleting` and a cdkd-generated snapshot of this generation is
               `creating` / `available` (own and earlier are both generated
               names there; a finished one within 3 h, of this group only).
               A foreign or no-snapshot delete fails.  Once gone, the
               pre-delete join also waits for the snapshot to read
               `available` (`confirmSnapshotAvailable`): snapshots never fail
               in this model, so that wait always ends.
     Wait      the site's gone-wait; WaitFails is a throttled poll or a wait
               that ran out, which the destroy loop or a re-run retries whole

   AWS traits (measured on #7933, us-east-1):
     a delete in flight refuses every second delete (the RDS family's same
       final id as "snapshot already exists", also once the resource is gone);
     the resource is gone only after the snapshot its delete takes is done;
     snapshot ids: "own" (this attempt's identifier), "earlier" (a cdkd
       generated one of an earlier run of THIS generation of the resource),
       "foreign" (anyone else's, a sibling's sharing cdkd's cut name prefix,
       or an earlier generation's under the same name).
   Not modelled: AWS accepting a second delete WITH the snapshot dropped
   (Aurora / Neptune / DocDB do, measured): cdkd never sends one.
   Narrower than Kind = "atomic" here: the direct delete
   (`deleteThenWaitGone`, `templateNamedSnapshot: true`) names the template's
   snapshot, which may be an earlier generation's, so it joins only on "own"
   still `creating` and never on "earlier"; "own" `available` while the
   resource still reads deleting fails that attempt (fail closed, so
   SnapshotBehindOk still holds; OwnRetryJoins does not in that window), and
   a later attempt that reads the resource gone returns before the join. *)
EXTENDS Naturals

CONSTANTS Kind, Mode, MaxRetries

Ids == {"own", "earlier", "foreign"}

VARIABLES res, inflight, snap, phase, result, retries

vars == <<res, inflight, snap, phase, result, retries>>

Init ==
  /\ res \in {"live", "deleting"}
  /\ inflight \in IF res = "live" THEN {"none"} ELSE {"earlier", "foreign", "nosnap"}
  /\ snap \in [Ids -> {"none", "creating", "available"}]
  /\ snap["own"] = "none"
  /\ \A i \in {"earlier", "foreign"} : (snap[i] # "none") <=> (inflight = i)
  /\ phase = "send" /\ result = "none" /\ retries = 0

SnapDone(i) ==
  /\ snap[i] = "creating"
  /\ snap' = [snap EXCEPT ![i] = "available"]
  /\ UNCHANGED <<res, inflight, phase, result, retries>>

DeleteDone ==
  /\ res = "deleting"
  /\ inflight = "nosnap" \/ (inflight \in Ids /\ snap[inflight] = "available")
  /\ res' = "gone"
  /\ UNCHANGED <<inflight, snap, phase, result, retries>>

Generated(i) == i \in {"own", "earlier"}

Join ==
  IF Kind = "atomic"
    THEN snap["own"] \in {"creating", "available"} \/ snap["earlier"] \in {"creating", "available"}
    ELSE /\ res = "deleting"
         /\ \E i \in Ids : Generated(i) /\ snap[i] \in {"creating", "available"}

\* AWS refused the call: the fixed rule, or the two pre-fix arms.
Refused ==
  IF Mode = "fixed"
    THEN IF Join THEN phase' = "wait" /\ UNCHANGED result
         ELSE phase' = "done" /\ result' = "fail"
    ELSE IF Mode = "failPrefix"
      THEN phase' = "done" /\ result' = "fail"
      \* skipPrefix: the pre-delete "likely already deleting" skip
      ELSE phase' = "wait" /\ UNCHANGED result

Send ==
  /\ phase = "send"
  /\ CASE res = "live" ->
            /\ res' = "deleting" /\ inflight' = "own"
            /\ snap' = [snap EXCEPT !["own"] = IF Kind = "atomic" THEN "creating" ELSE "available"]
            /\ phase' = "wait" /\ UNCHANGED result
       [] res = "deleting" -> Refused /\ UNCHANGED <<res, inflight, snap>>
       [] res = "gone" ->
            IF snap["own"] # "none" /\ Kind = "atomic"
              THEN Refused /\ UNCHANGED <<res, inflight, snap>>
              ELSE phase' = "done" /\ result' = "absent" /\ UNCHANGED <<res, inflight, snap>>
  /\ UNCHANGED retries

WaitGone ==
  /\ phase = "wait" /\ res = "gone"
  /\ phase' = "done" /\ result' = "ok"
  /\ UNCHANGED <<res, inflight, snap, retries>>

WaitFails ==
  /\ phase = "wait" /\ retries < MaxRetries
  /\ phase' = "send" /\ retries' = retries + 1
  /\ UNCHANGED <<res, inflight, snap, result>>

Next ==
  \/ \E i \in Ids : SnapDone(i)
  \/ DeleteDone \/ Send \/ WaitGone \/ WaitFails

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ res \in {"live", "deleting", "gone"}
  /\ inflight \in Ids \cup {"none", "nosnap"}
  /\ snap \in [Ids -> {"none", "creating", "available"}]
  /\ phase \in {"send", "wait", "done"}
  /\ result \in {"none", "ok", "fail", "absent"}
  /\ retries \in 0..MaxRetries

\* A delete reported done under a snapshot request stands on cdkd's snapshot.
SnapshotBehindOk ==
  result = "ok" => \E i \in Ids : Generated(i) /\ snap[i] # "none"

\* A retry never fails on the delete this run itself started.
OwnRetryJoins == result = "fail" => inflight # "own"
=============================================================================
