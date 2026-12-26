------------------------ MODULE CdkdLateFill ------------------------
(* #9351. AWS always holds a key but reports it only some time after the
   create returns (ACM's KeyAlgorithm). A capture that reads first lacks it.
   The capture stamps absent readback keys as unset; drift reports a stamped
   key AWS later holds. A second key may truly be unset at capture and set
   out of band later, which drift must keep reporting. A record written by an
   older binary carries a stamp made without narrowing.

   Cited files:
     src/provisioning/cc-unset-at-capture.ts
     src/provisioning/providers/acm-certificate-provider.ts

   ProviderNarrows: acm-certificate-provider.ts#ACM_LATE_FILLED_KEYS leaves the
   late key out of the readback keys when the captured bag lacks it, so
   cc-unset-at-capture.ts#stampCcUnsetKeysAtCapture never stamps it.
   ReadUsesCapture: cc-unset-at-capture.ts#unsetKeysForRead asks
   cc-unset-at-capture.ts#readbackKeysOf with the record's own captured bag,
   so an older stamp reads as a fresh one would; it narrows only what the
   provider narrows.
   Property twin: the readback-keys-capture-read-agree-9351 unit test, generated
   over every registered SDK provider and captured-bag shape. *)
EXTENDS Naturals

CONSTANTS ProviderNarrows, ReadUsesCapture

VARIABLES lateLive, optLive, captured, lateSeen, optSeen, lateStamped,
          optStamped, legacy
vars == <<lateLive, optLive, captured, lateSeen, optSeen, lateStamped,
          optStamped, legacy>>

Init == /\ lateLive = FALSE
        /\ optLive = FALSE
        /\ captured = FALSE
        /\ lateSeen = FALSE
        /\ optSeen = FALSE
        /\ lateStamped = FALSE
        /\ optStamped = FALSE
        /\ legacy \in BOOLEAN

AwsFills == /\ ~lateLive
            /\ lateLive' = TRUE
            /\ UNCHANGED <<optLive, captured, lateSeen, optSeen, lateStamped,
                           optStamped, legacy>>

Capture == /\ ~captured
           /\ captured' = TRUE
           /\ lateSeen' = lateLive
           /\ optSeen' = optLive
           /\ lateStamped' = (~lateLive /\ (legacy \/ ~ProviderNarrows))
           /\ optStamped' = ~optLive
           /\ UNCHANGED <<lateLive, optLive, legacy>>

UserSetsOptional == /\ captured /\ ~optLive
                    /\ optLive' = TRUE
                    /\ UNCHANGED <<lateLive, captured, lateSeen, optSeen,
                                   lateStamped, optStamped, legacy>>

Next == AwsFills \/ Capture \/ UserSetsOptional
Spec == Init /\ [][Next]_vars

LateReported == /\ captured /\ lateStamped /\ lateLive /\ ~lateSeen
                /\ ~(ProviderNarrows /\ ReadUsesCapture)
OptReported == captured /\ optStamped /\ optLive /\ ~optSeen

TypeOK == /\ lateLive \in BOOLEAN /\ optLive \in BOOLEAN /\ captured \in BOOLEAN
          /\ lateSeen \in BOOLEAN /\ optSeen \in BOOLEAN
          /\ lateStamped \in BOOLEAN /\ optStamped \in BOOLEAN /\ legacy \in BOOLEAN
NoPhantomDrift == ~LateReported
OutOfBandSetReported == (captured /\ optLive /\ ~optSeen) => OptReported
=========================================================================
