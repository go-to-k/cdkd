------------------------ MODULE CdkdLateSupplier ------------------------
(* #9507. A VPC holds no IPv6 block until a VPCCidrBlock beside it is
   created. A reader of the VPC's Ipv6CidrBlocks names only the VPC, so
   nothing orders it after the block: a read before the association exists
   finds an empty list and the reader fails. A read while the block is
   associating waits for it.

   Cited files:
     src/analyzer/moved-attr-reader-edges.ts
     src/analyzer/dag-builder.ts

   Ordered: dag-builder.ts#addMovedAttrReaderEdges. An edge that would close
   a cycle is skipped; that template is not modelled. *)
EXTENDS Naturals

CONSTANTS Ordered, Readers

VARIABLES vpc, block, reader
vars == <<vpc, block, reader>>

Init == /\ vpc = "absent"
        /\ block = "absent"
        /\ reader = [r \in Readers |-> "waiting"]

CreateVpc == vpc = "absent" /\ vpc' = "created" /\ UNCHANGED <<block, reader>>
RequestBlock == /\ vpc = "created" /\ block = "absent"
                /\ block' = "associating" /\ UNCHANGED <<vpc, reader>>
Associate == /\ block = "associating" /\ block' = "associated"
             /\ UNCHANGED <<vpc, reader>>

Ready == vpc = "created" /\ (Ordered => block = "associated")
Start(r) == /\ reader[r] = "waiting" /\ Ready
            /\ reader' = [reader EXCEPT ![r] = "reading"]
            /\ UNCHANGED <<vpc, block>>
Read(r) == /\ reader[r] = "reading" /\ block # "associating"
           /\ reader' = [reader EXCEPT ![r] =
                IF block = "absent" THEN "failed" ELSE "created"]
           /\ UNCHANGED <<vpc, block>>

Next == \/ CreateVpc \/ RequestBlock \/ Associate
        \/ \E r \in Readers : Start(r) \/ Read(r)
Spec == Init /\ [][Next]_vars /\ WF_vars(Next)

TypeOK == /\ vpc \in {"absent", "created"}
          /\ block \in {"absent", "associating", "associated"}
          /\ reader \in [Readers -> {"waiting", "reading", "created", "failed"}]
NoReadBeforeSupply == \A r \in Readers : reader[r] # "failed"
AllCreated == <>(\A r \in Readers : reader[r] = "created")
=========================================================================
