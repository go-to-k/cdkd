------------------------- MODULE CdkdSgDefaultEgress -------------------------
(* The allow-all egress slot of one security group (go-to-k/cdkd#8915, #8916).
   AWS fills it when the group is created.  Two separate
   `AWS::EC2::SecurityGroupEgress` creates run side by side: a narrow rule and,
   when `all`, one equal to AWS's default.  AWS keeps one rule per identity and
   answers Duplicate for the second, which Cloud Control reports as a success,
   so a create over the default adopts it.  A later deploy may move the
   declared rule inline: the group's update writes it first (Duplicate again),
   then the separate record is deleted.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/provisioning/cloud-control/sg-default-egress.ts
     src/provisioning/sg-egress-holders.ts
     src/provisioning/cloud-control/delete.ts
     src/provisioning/providers/ec2/security-group.ts

   Code map:
     NarrowCreate  the narrow rule's Cloud Control create
     NarrowRevoke  sg-default-egress.ts#createSeparateEgressRule after it: a
                   holder of the slot (`egressHolderCandidates`, the write in
                   flight included) skips the revoke, else the revoke starts
     RevokeLands   that revoke reaches AWS
     AllStart      the equal rule's create starts and is a write in flight; with
                   Shared it joins a revoke already running (`oncePerRun`), or
                   makes its own first
     AllCreate     its create: fills an empty slot, adopts a full one
     MoveInline    the next deploy's group update declares the rule inline
     DeleteOld     that deploy deletes the separate record; with Holder the
                   delete leaves a rule the group now declares
                   (delete.ts#deleteInIdLogScope, `stackEgressRuleHolder`) *)
CONSTANTS Revoke, Shared, Holder

VARIABLES slot, all, narrow, revoking, big, inline

vars == <<slot, all, narrow, revoking, big, inline>>

\* slot: "default" AWS's rule, "declared" the template's, "none" empty.
Init ==
  /\ slot = "default" /\ all \in BOOLEAN /\ narrow = "start"
  /\ revoking = FALSE /\ big = "start" /\ inline = "no"

NarrowCreate ==
  /\ narrow = "start" /\ narrow' = "created"
  /\ UNCHANGED <<slot, all, revoking, big, inline>>

NarrowRevoke ==
  /\ narrow = "created"
  /\ IF Revoke /\ big = "start" /\ slot = "default"
       THEN narrow' = "revoking" /\ revoking' = TRUE
       ELSE narrow' = "done" /\ UNCHANGED revoking
  /\ UNCHANGED <<slot, all, big, inline>>

RevokeLands ==
  /\ revoking /\ revoking' = FALSE /\ narrow' = "done" /\ slot' = "none"
  /\ UNCHANGED <<all, big, inline>>

AllStart ==
  /\ all /\ big = "start" /\ big' = "inflight"
  /\ UNCHANGED <<slot, all, narrow, revoking, inline>>

AllCreate ==
  /\ big = "inflight" /\ (Shared => ~revoking)
  /\ slot' = IF Revoke \/ slot = "none" THEN "declared" ELSE slot
  /\ big' = "done"
  /\ UNCHANGED <<all, narrow, revoking, inline>>

Deployed == narrow = "done" /\ ~revoking /\ (all => big = "done")

MoveInline ==
  /\ Deployed /\ all /\ inline = "no" /\ inline' = "written"
  /\ slot' = "declared"
  /\ UNCHANGED <<all, narrow, revoking, big>>

DeleteOld ==
  /\ inline = "written" /\ inline' = "moved"
  /\ slot' = IF Holder THEN slot ELSE "none"
  /\ UNCHANGED <<all, narrow, revoking, big>>

Next == NarrowCreate \/ NarrowRevoke \/ RevokeLands \/ AllStart \/ AllCreate
        \/ MoveInline \/ DeleteOld \/ (Deployed /\ UNCHANGED vars)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ slot \in {"default", "declared", "none"} /\ all \in BOOLEAN
  /\ narrow \in {"start", "created", "revoking", "done"} /\ revoking \in BOOLEAN
  /\ big \in {"start", "inflight", "done"} /\ inline \in {"no", "written", "moved"}

\* Once a deploy ends, the group allows all egress only as the template says.
OnlyDeclaredEgress == Deployed => slot = (IF all THEN "declared" ELSE "none")
=============================================================================
