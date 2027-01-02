---------------------------- MODULE CdkdBusyCall ----------------------------
(* An update or a delete of a resource AWS is still changing for someone else
   (go-to-k/cdkd#9924), and a create refused while another operation runs (#9927).
   Measured on `AWS::KinesisFirehose::DeliveryStream`
   (us-east-1): while the stream's encryption reads ENABLING or DISABLING
   (about a minute), or the stream reads CREATING, `UpdateDestination` and
   `DeleteDeliveryStream` are refused and change nothing; CloudFormation sends
   them again until they pass.  Before the fix the first refusal failed the
   deploy or the destroy.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/provisioning/providers/firehose/encryption.ts
     src/provisioning/cloud-control/update-conflict-resend.ts
     src/provisioning/providers/acm-certificate/shared.ts
     src/provisioning/providers/elasticache/cache-cluster.ts
     src/deployment/dependent-release-wait.ts

   Reads = FALSE is #9927: `resendOnConflict` for a Cloud Control create (an
   AppConfig deployment in an environment that runs another).  It reads nothing,
   and waits twice as long after each refusal, as CloudFormation does.  It is
   also #9994: `sendCertificateDelete`, a delete ACM refuses with
   ConflictException while it works on the certificate (measured to clear in
   18 s), and #10014: `deleteOnceReleased`, a Cloud Control delete refused
   with ResourceConflict (an EKS cluster with an update in progress).

   #10035 is Reads = TRUE for `AWS::ElastiCache::CacheCluster`
   (`sendWhenCacheClusterAvailable`): ModifyCacheCluster and DeleteCacheCluster
   are refused while the cluster is not `available`.  Its re-sends end with its
   time limit, not a count.

   Code map:
     Send     `sendWhenSettled`: the call; a refusal is final once `resends`
              reaches SETTLE_RESENDS
     Pause    its sleep before the first read
     Poll     `waitForEncryption` ("settle"), which reads until the stream is
              settled
     Stop     Ctrl-C or --resource-timeout, in the wait
   Not modelled: the wait's own cap, which is longer than any switch measured
   (unit-pinned: firehose-encryption-switch-9924.test.ts).

   AWS traits:
     busy      ticks until the change ends
     Lag       ticks a read says "settled" before AWS takes calls again
     switches  further changes someone starts meanwhile
   ASSUMPTION with Reads: (Switches + 1) * (Lag + 1) <= Budget, as each change can refuse
   the call Lag + 1 times.  Without: Switches = 0 and MaxBusy <= 2^Budget - 1;
   past that CloudFormation fails too (B-create-long). *)
EXTENDS Naturals

CONSTANTS Reads, Budget, MaxBusy, Lag, Switches

VARIABLES busy, switches, phase, resends
vars == <<busy, switches, phase, resends>>

Tick == busy' = IF busy > 0 THEN busy - 1 ELSE 0

Init == /\ busy \in 0..MaxBusy /\ switches \in 0..Switches
        /\ phase = "send" /\ resends = 0

Send == /\ phase = "send"
        /\ phase' = IF busy = 0 THEN "applied"
                    ELSE IF resends < Budget THEN "pause" ELSE "failed"
        /\ UNCHANGED <<busy, switches, resends>>

Pause == /\ phase = "pause" /\ UNCHANGED switches
         /\ IF Reads
              THEN phase' = "poll" /\ Tick /\ UNCHANGED resends
              ELSE /\ phase' = "send" /\ resends' = resends + 1
                   /\ busy' = IF busy > 2^resends THEN busy - 2^resends ELSE 0

Poll == /\ phase = "poll"
        /\ IF busy <= Lag
             THEN phase' = "send" /\ resends' = resends + 1 /\ UNCHANGED busy
             ELSE Tick /\ UNCHANGED <<phase, resends>>
        /\ UNCHANGED switches

\* Someone starts another change once the last one ended.
Switch == /\ busy = 0 /\ switches > 0 /\ phase \in {"send", "pause", "poll"}
          /\ busy' = MaxBusy /\ switches' = switches - 1
          /\ UNCHANGED <<phase, resends>>

Stop == /\ phase \in {"pause", "poll"} /\ phase' = "stopped"
        /\ UNCHANGED <<busy, switches, resends>>

Done == phase \in {"applied", "failed", "stopped"} /\ UNCHANGED vars

Next == Send \/ Pause \/ Poll \/ Switch \/ Stop \/ Done
Spec == Init /\ [][Next]_vars

TypeOK == /\ busy \in 0..MaxBusy /\ switches \in 0..Switches /\ resends \in 0..Budget
          /\ phase \in {"send", "pause", "poll", "applied", "failed", "stopped"}

\* A change that ends on its own never fails the call.
BusyNeverFails == phase # "failed"
=============================================================================
