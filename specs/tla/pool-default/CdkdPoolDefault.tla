------------------------- MODULE CdkdPoolDefault -------------------------
(* #9979. Cognito answers a read of a client's UI customization with the
   pool-wide (ClientId ALL) one while the client has none. The create handler
   reads before it writes and refuses what it finds, so a client's attachment
   is refused once the pool-wide one exists. Nothing in the template orders
   the two.

   Cited files:
     src/analyzer/pool-default-edges.ts
     src/analyzer/dag-builder.ts

   Ordered: dag-builder.ts#addPoolDefaultEdges. An edge that would close a
   cycle is skipped; no order of that template creates every attachment, and
   it is not modelled. *)
EXTENDS Naturals

CONSTANTS Ordered, Clients

VARIABLES default, client
vars == <<default, client>>

Init == /\ default = "waiting"
        /\ client = [c \in Clients |-> "waiting"]

StartDefault == /\ default = "waiting"
                /\ Ordered => \A c \in Clients : client[c] = "created"
                /\ default' = "creating" /\ UNCHANGED client
WriteDefault == default = "creating" /\ default' = "created" /\ UNCHANGED client

(* The handler's read and its write are two steps: a default written between
   them does not refuse the client. *)
Check(c) == /\ client[c] = "waiting"
            /\ client' = [client EXCEPT ![c] =
                 IF default = "created" THEN "refused" ELSE "checked"]
            /\ UNCHANGED default
Write(c) == /\ client[c] = "checked"
            /\ client' = [client EXCEPT ![c] = "created"]
            /\ UNCHANGED default

Next == \/ StartDefault \/ WriteDefault
        \/ \E c \in Clients : Check(c) \/ Write(c)
Spec == Init /\ [][Next]_vars /\ WF_vars(Next)

TypeOK == /\ default \in {"waiting", "creating", "created"}
          /\ client \in [Clients -> {"waiting", "checked", "created", "refused"}]
NoRefusedClient == \A c \in Clients : client[c] # "refused"
AllCreated == <>(default = "created" /\ \A c \in Clients : client[c] = "created")
=========================================================================
