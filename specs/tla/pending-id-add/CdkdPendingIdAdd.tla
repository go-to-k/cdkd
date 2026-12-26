------------------------- MODULE CdkdPendingIdAdd -------------------------
(* One id (a subnet) of an `AWS::EC2::VPCEndpoint` list across updates, with
   and without --no-wait (go-to-k/cdkd#9372).  Measured (us-east-1): an id
   added back while the endpoint reads `pending` for its removal is accepted
   and then dropped; sent after `available`, it stays.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/provisioning/providers/ec2-vpc-endpoint-provider.ts

   Code map (ec2-vpc-endpoint-provider.ts#update):
     Send      the ModifyVpcEndpoint of a deploy or a rollback.  WaitFirst: an
               update adding an id is sent only once the endpoint left pending.
     Settle    AWS finishes the change; a wait of either kind ends here.
   Without --no-wait no Send follows before Settle (waitForSettled).

   AWS trait: `drops`, an add accepted during the same id's removal. *)
EXTENDS Naturals

CONSTANTS WaitFirst, MaxUpdates

VARIABLES recorded, live, change, drops, noWait, updates
vars == <<recorded, live, change, drops, noWait, updates>>

Init == /\ recorded = TRUE /\ live = TRUE /\ change = "none" /\ drops = FALSE
        /\ noWait \in BOOLEAN /\ updates = 0

Pending == change # "none"

Send == LET adds == ~recorded IN
        /\ updates < MaxUpdates
        /\ Pending => noWait
        /\ (WaitFirst /\ adds) => ~Pending
        /\ updates' = updates + 1
        /\ recorded' = ~recorded
        /\ drops' = (drops \/ (adds /\ change = "remove"))
        /\ change' = IF adds /\ change = "remove" THEN "remove"
                     ELSE IF adds THEN "add" ELSE "remove"
        /\ UNCHANGED <<live, noWait>>

Settle == /\ Pending
          /\ live' = (change = "add")
          /\ change' = "none"
          /\ UNCHANGED <<recorded, drops, noWait, updates>>

Next == Send \/ Settle \/ (updates = MaxUpdates /\ ~Pending /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars

TypeOK == /\ recorded \in BOOLEAN /\ live \in BOOLEAN /\ drops \in BOOLEAN
          /\ noWait \in BOOLEAN /\ change \in {"none", "add", "remove"}
          /\ updates \in 0..MaxUpdates

\* Once AWS is done, it holds what the last update recorded.
RecordIsLive == ~Pending => live = recorded
=============================================================================
