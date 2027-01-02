------------------------- MODULE CdkdDeleteInFlight -------------------------
(* A delete sent again while AWS is still deleting the resource
   (go-to-k/cdkd#7933, #8947): this run's retry after its gone-wait failed,
   or a re-run after an earlier run's wait ran out, or a delete someone else
   started.  AWS refuses a second delete while one runs; what cdkd may do with
   that refusal is decided by the snapshot the delete in flight is taking, or,
   for a type that takes none (Kind = "plain"), by the resource's own status.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/provisioning/final-snapshot/in-flight-delete.ts
     src/provisioning/final-snapshot/pre-delete.ts
     src/provisioning/confirm-delete-miss.ts
     src/provisioning/providers/rds/instance-delete.ts
     src/provisioning/providers/rds/cluster-delete.ts
     src/provisioning/providers/neptune/cluster-delete.ts
     src/provisioning/providers/docdb/cluster-delete.ts
     src/provisioning/providers/elasticache/cache-cluster.ts
     src/provisioning/providers/neptune/instance.ts
     src/provisioning/providers/docdb/instance.ts
     src/provisioning/providers/servicediscovery/namespace.ts
     src/deployment/rollback-executor/replaced-survivor.ts
     src/provisioning/providers/fsx-filesystem/delete.ts
     src/provisioning/providers/fsx-filesystem/lifecycle.ts
     src/provisioning/providers/lambda-function/delete.ts
     src/provisioning/providers/lambda-microvm-image-provider.ts
     src/provisioning/providers/lambda-web-function-endpoint-provider.ts
     src/provisioning/status-read-again.ts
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
               `sendDeleteOrJoin` (plain): the status reads deleting, or the
               service says the resource is gone; any other status (busy with
               another change) fails with the refusal
     Miss      FSx DeleteFileSystem can report FileSystemNotFound even on
               a file system that still exists (ONTAP in CREATING, #9951).
     Confirm   confirm-delete-miss.ts#confirmDeleteMiss checks the region, then
               reads that id (#9951, #9955): FSx, and the RDS family and
               ElastiCache through joinUnlessDatabaseGone, where a delete
               under way is joined only with cdkd's own snapshot when one was
               asked for (Kind = "atomic").
               lifecycle.ts#describeDeleteTarget requires an exact result.
               Only a typed miss confirms absence, in the FSx wait too; the
               database waits also take an empty answer, which AWS does not
               give to a read by id.
               An unreadable response fails closed. The model assumes the
               correct region and an authoritative miss from the read.
     Denied    Negative control for replacedDeleteFailureVerdict: refusing the
               initial request on a live or busy copy leaves that copy kept.
               Concurrent external deletion is outside this control.
     Unreadable A denied status read after a miss or an accepted delete
               cannot prove the old copy survived for replacement rollback.
     Wait      the site's gone-wait; WaitFails is a wait that ran out, or a poll
               that failed for a reason `readsStatusAgain` does not read
               again; the destroy loop or a re-run retries the delete whole

   AWS traits (measured on #7933, us-east-1):
     a delete in flight refuses every second delete (the RDS family's same
       final id as "snapshot already exists", also once the resource is gone);
     the resource is gone only after the snapshot its delete takes is done;
     snapshot ids: "own" (this attempt's identifier), "earlier" (a cdkd
       generated one of an earlier run of THIS generation of the resource),
       "foreign" (anyone else's, a sibling's sharing cdkd's cut name prefix,
       or an earlier generation's under the same name).
   Not modelled: a status that lags behind an accepted delete (it is read
   again, then fails closed), and AWS accepting a second delete WITH the snapshot dropped
   (Aurora / Neptune / DocDB do, measured): cdkd never sends one;
   the recorded creation time a MicroVM image or web function endpoint join also needs.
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
  /\ res \in IF Kind = "plain" THEN {"live", "busy", "deleting"} ELSE {"live", "deleting"}
  /\ inflight \in CASE res # "deleting" -> {"none"}
                   [] Kind = "plain" -> {"nosnap"}
                   [] OTHER -> {"earlier", "foreign", "nosnap"}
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
  /\ Kind = "plain" \/ inflight = "nosnap" \/ (inflight \in Ids /\ snap[inflight] = "available")
  /\ res' = "gone"
  /\ UNCHANGED <<inflight, snap, phase, result, retries>>

Settle ==
  /\ res = "busy" /\ res' = "live"
  /\ UNCHANGED <<inflight, snap, phase, result, retries>>

Generated(i) == i \in {"own", "earlier"}

Join ==
  CASE Kind = "atomic" ->
         snap["own"] \in {"creating", "available"} \/ snap["earlier"] \in {"creating", "available"}
    [] Kind = "plain" -> res \in {"deleting", "gone"}
    [] Kind = "predelete" ->
         /\ res = "deleting"
         /\ \E i \in Ids : Generated(i) /\ snap[i] \in {"creating", "available"}

\* AWS refused the call: the fixed rule, or the two pre-fix arms.
Refused ==
  IF Mode \in {"fixed", "fsx", "fsxPrefix", "fsxReadPrefix"}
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
            /\ snap' = [snap EXCEPT !["own"] = CASE Kind = "atomic" -> "creating"
                                                [] Kind = "predelete" -> "available"
                                                [] Kind = "plain" -> "none"]
            /\ phase' = "wait" /\ UNCHANGED result
       [] res \in {"busy", "deleting"} -> Refused /\ UNCHANGED <<res, inflight, snap>>
       [] res = "gone" ->
            IF snap["own"] # "none" /\ Kind = "atomic"
              THEN Refused /\ UNCHANGED <<res, inflight, snap>>
              ELSE phase' = "done" /\ result' = "absent" /\ UNCHANGED <<res, inflight, snap>>
  /\ UNCHANGED retries

Miss ==
  /\ Mode \in {"fsx", "fsxPrefix", "fsxReadPrefix"}
  /\ phase = "send" /\ res \in {"live", "busy", "deleting", "gone"}
  /\ IF Mode = "fsxPrefix" THEN phase' = "done" /\ result' = "absent"
                           ELSE phase' = "confirm" /\ UNCHANGED result
  /\ UNCHANGED <<res, inflight, snap, retries>>

Confirm ==
  /\ phase = "confirm"
  /\ IF res = "gone" THEN phase' = "done" /\ result' = "absent"
     ELSE IF res = "deleting" THEN Refused
     ELSE phase' = "done" /\ result' = "fail"
  /\ UNCHANGED <<res, inflight, snap, retries>>

Denied ==
  /\ Mode \in {"fsx", "fsxPrefix", "fsxReadPrefix"}
  /\ phase = "send" /\ res \in {"live", "busy"}
  /\ phase' = "done" /\ result' = "kept"
  /\ UNCHANGED <<res, inflight, snap, retries>>

Unreadable ==
  /\ Mode \in {"fsx", "fsxPrefix", "fsxReadPrefix"}
  /\ phase \in {"confirm", "wait"}
  /\ phase' = "done"
  /\ result' = IF Mode = "fsxReadPrefix" THEN "kept" ELSE "fail"
  /\ UNCHANGED <<res, inflight, snap, retries>>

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
  \/ DeleteDone \/ Settle \/ Send \/ WaitGone \/ WaitFails
  \/ Miss \/ Confirm \/ Denied \/ Unreadable

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ res \in {"live", "busy", "deleting", "gone"}
  /\ inflight \in Ids \cup {"none", "nosnap"}
  /\ snap \in [Ids -> {"none", "creating", "available"}]
  /\ phase \in {"send", "confirm", "wait", "done"}
  /\ result \in {"none", "ok", "fail", "absent", "kept"}
  /\ retries \in 0..MaxRetries

\* A delete reported done under a snapshot request stands on cdkd's snapshot.
SnapshotBehindOk ==
  result = "ok" => \E i \in Ids : Generated(i) /\ snap[i] # "none"

\* A retry never fails on the delete this run itself started.
OwnRetryJoins == result = "fail" => inflight # "own"

NoAdoptDuringDelete == result = "kept" => res \notin {"deleting", "gone"}

GoneOnlyOnAbsence == result \in {"absent", "ok"} => res = "gone"

WaitsOnADelete == phase = "wait" => res \in {"deleting", "gone"}
=============================================================================
