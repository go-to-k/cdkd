--------------------- MODULE CdkdKmsPendingDeletion -------------------------
(* go-to-k/cdkd#8786. A KMS key's delete is asynchronous: `ScheduleKeyDeletion`
   moves the key to `PendingDeletion`, and KMS deletes it at its deletion date
   (7 to 30 days later). Until then `DescribeKey` still answers, with the key
   disabled, and a second `ScheduleKeyDeletion` is refused with
   `KMSInvalidStateException`. A key reaches that state out of band (the
   console's "Schedule key deletion"), or by cdkd's own destroy interrupted
   after the call and before the state save.

   CloudFormation reads such a key as gone: drift `DELETED`, and its delete
   handler succeeds.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/provisioning/providers/kms/read-state.ts
     src/provisioning/providers/kms/delete.ts

   Code map:
     Read      `readCurrentStateKey`: `RESOURCE_NOT_FOUND` for a key whose
               `KeyState` is pending deletion (Fix), else the key's
               properties with `Enabled: false`, which `cdkd drift` compares
               with the record's `Enabled`.
     Accept    `cdkd drift --accept`: the record takes the read's `Enabled`.
     Destroy   `deleteKey`: `ScheduleKeyDeletion`; on
               `KMSInvalidStateException` a `DescribeKey` that reads the key
               pending deletion counts as deleted (Fix), else the error fails
               the destroy and the record stays.
     Interrupt the destroy's AWS call lands and the run stops before the
               state save: the record stays over a pending key.

   AWS traits (measured on #8786, us-east-1): a pending key describes as
   `KeyState: PendingDeletion`, `Enabled: false`; a second schedule is
   `KMSInvalidStateException`; a deleted key is `NotFoundException`.

   Fix = FALSE is main before #8786. *)
EXTENDS Naturals

CONSTANTS Fix, MaxRuns

VARIABLES aws, record, recordedEnabled, report, reportAws, stuck, runs
vars == <<aws, record, recordedEnabled, report, reportAws, stuck, runs>>

Init ==
  /\ aws = "live"
  /\ record = TRUE
  /\ recordedEnabled = TRUE
  /\ report = "none"
  /\ reportAws = "live"
  /\ stuck = FALSE
  /\ runs = 0

\* What `cdkd drift` reports for the key.
DriftOf ==
  CASE aws = "gone" -> "deleted"
    [] aws = "pending" /\ Fix -> "deleted"
    [] aws = "pending" /\ ~Fix -> (IF recordedEnabled THEN "drifted" ELSE "clean")
    [] OTHER -> "clean"

OobSchedule ==
  /\ aws = "live"
  /\ aws' = "pending"
  /\ UNCHANGED <<record, recordedEnabled, report, reportAws, stuck, runs>>

Expire ==
  /\ aws = "pending"
  /\ aws' = "gone"
  /\ UNCHANGED <<record, recordedEnabled, report, reportAws, stuck, runs>>

Drift ==
  /\ record
  /\ report' = DriftOf
  /\ reportAws' = aws
  /\ UNCHANGED <<aws, record, recordedEnabled, stuck, runs>>

\* `--accept` acts on a drifted property only; a deleted resource is refused.
Accept ==
  /\ record
  /\ DriftOf = "drifted"
  /\ recordedEnabled' = FALSE
  /\ UNCHANGED <<aws, record, report, reportAws, stuck, runs>>

Destroy ==
  /\ record
  /\ runs < MaxRuns
  /\ runs' = runs + 1
  /\ CASE aws = "live" ->
            /\ aws' = "pending" /\ record' = FALSE /\ UNCHANGED stuck
       [] aws = "gone" ->
            /\ record' = FALSE /\ UNCHANGED <<aws, stuck>>
       [] aws = "pending" /\ Fix ->
            /\ record' = FALSE /\ UNCHANGED <<aws, stuck>>
       [] OTHER ->
            /\ stuck' = TRUE /\ UNCHANGED <<aws, record>>
  /\ UNCHANGED <<recordedEnabled, report, reportAws>>

Interrupt ==
  /\ record
  /\ aws = "live"
  /\ runs < MaxRuns
  /\ runs' = runs + 1
  /\ aws' = "pending"
  /\ UNCHANGED <<record, recordedEnabled, report, reportAws, stuck>>

Next == OobSchedule \/ Expire \/ Drift \/ Accept \/ Destroy \/ Interrupt

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ aws \in {"live", "pending", "gone"}
  /\ record \in BOOLEAN
  /\ recordedEnabled \in BOOLEAN
  /\ report \in {"none", "clean", "drifted", "deleted"}
  /\ reportAws \in {"live", "pending", "gone"}
  /\ stuck \in BOOLEAN
  /\ runs \in 0..MaxRuns

\* Drift never reports clean over a key KMS is about to delete: a clean
\* report was read from a live key.
NoSilentPending == report = "clean" => reportAws = "live"

\* A destroy never fails on a key that is already being deleted (CloudFormation
\* succeeds there): no run is left that cannot remove the record.
NoStuckDestroy == ~stuck
===========================================================================
