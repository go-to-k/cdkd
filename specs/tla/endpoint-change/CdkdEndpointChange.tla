------------------------ MODULE CdkdEndpointChange ------------------------
(* An `AWS::ApiGateway::RestApi` whose endpoint type a deploy changed, and the
   next update of it: a rollback, or a deploy (go-to-k/cdkd#9367).  Measured
   (us-east-1): API Gateway refuses another endpoint change for minutes while
   `apiStatus` reads AVAILABLE, and applies nothing of the refused call.
   Before the fix one refused call left every setting of the failed deploy.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/provisioning/providers/apigateway/rest-api-endpoint-change.ts
     src/provisioning/providers/apigateway/rest-api.ts

   Code map:
     Whole     sendRestApiPatch: the first call, every operation
     Others    the call without the endpoint operations, and the tags; a
               rollback only
     Again     the poll: what is left, every ENDPOINT_CHANGE_POLL_MS
     GiveUp    ENDPOINT_CHANGE_WAIT_MS passed
     Stop      Ctrl-C or --resource-timeout, before Others or in the poll
   Not modelled: a refusal of `Others` because a setting needs the endpoint
   type, after which the poll sends the whole patch
   (unit-pinned: apigateway-endpoint-change-9367.test.ts); and the access
   settings of an API going back to PRIVATE, which wait with the endpoint.

   AWS trait: `busy`, polls until the previous change is done; it can outlast
   the wait. *)
EXTENDS Naturals

CONSTANTS Split, Wait, Bound, MaxBusy

VARIABLES restoring, busy, others, endpoint, phase, polls
vars == <<restoring, busy, others, endpoint, phase, polls>>

Init == /\ restoring \in BOOLEAN /\ busy \in 0..MaxBusy
        /\ others = "before" /\ endpoint = "before"
        /\ phase = "whole" /\ polls = 0

Refused == IF Split /\ restoring THEN "others" ELSE IF Wait THEN "poll" ELSE "failed"

Whole == /\ phase = "whole"
         /\ IF busy = 0
              THEN others' = "sent" /\ endpoint' = "sent" /\ phase' = "done"
              ELSE UNCHANGED <<others, endpoint>> /\ phase' = Refused
         /\ UNCHANGED <<restoring, busy, polls>>

Others == /\ phase = "others"
          /\ others' = "sent" /\ phase' = IF Wait THEN "poll" ELSE "failed"
          /\ UNCHANGED <<restoring, busy, endpoint, polls>>

Again == /\ phase = "poll" /\ polls < Bound
         /\ polls' = polls + 1
         /\ busy' = IF busy > 0 THEN busy - 1 ELSE 0
         /\ IF busy' = 0
              THEN others' = "sent" /\ endpoint' = "sent" /\ phase' = "done"
              ELSE UNCHANGED <<others, endpoint, phase>>
         /\ UNCHANGED restoring

GiveUp == /\ phase = "poll" /\ polls = Bound
          /\ phase' = "failed" /\ UNCHANGED <<restoring, busy, others, endpoint, polls>>

Stop == /\ phase \in {"others", "poll"} /\ phase' = "stopped"
        /\ UNCHANGED <<restoring, busy, others, endpoint, polls>>

Done == phase \in {"done", "failed", "stopped"} /\ UNCHANGED vars

Next == Whole \/ Others \/ Again \/ GiveUp \/ Stop \/ Done
Spec == Init /\ [][Next]_vars

TypeOK == /\ restoring \in BOOLEAN /\ busy \in 0..MaxBusy /\ polls \in 0..Bound
          /\ others \in {"before", "sent"} /\ endpoint \in {"before", "sent"}
          /\ phase \in {"whole", "others", "poll", "done", "failed", "stopped"}

\* A rollback the user did not stop never leaves the settings AWS would have taken.
OthersRestored == restoring /\ phase \in {"done", "failed"} => others = "sent"
\* A window shorter than the wait fails nothing.
ShortWindowPasses == phase = "failed" => busy > 0
\* A deploy's update applies whole or not at all.
DeployWhole == ~restoring => others = endpoint
=============================================================================
