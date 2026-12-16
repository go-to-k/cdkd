------------------------ MODULE CdkdArmingIdentity ------------------------
(* `cdkd drift --revert` of an `AWS::EC2::Instance` setting a volume's
   `BlockDeviceMappings[].Ebs.DeleteOnTermination` back to `true`
   (go-to-k/cdkd#8463). `true` deletes the volume when the instance
   terminates. `ModifyInstanceAttribute` names the DEVICE, not the volume, so
   the write lands on whatever volume is attached there when it runs.

   One device. Out of band, at any time and at most `Swaps` times, its volume
   is replaced (`Swap`: another volume attached at the device) or the root is
   replaced from another AMI (`ReplaceRoot`: a new volume and the instance's
   `ImageId` changes; MEASURED us-east-1 2026-12-17, a
   `CreateReplaceRootVolumeTask` with an `ImageId` changed both).

   The Cloud Control route (`Route = "cc"`, go-to-k/cdkd#8477) writes through
   the registry handler, which (MEASURED us-east-1 2026-12-17) calls
   `ModifyInstanceAttribute` with EVERY listed device's flag whenever the list
   changes, and the update re-sends the list whole on ANY change (its
   write-only members): this device is written `true` even when the revert
   flips only another device or another key (`Flipped = FALSE`). `Gate` says which devices the plan proves:
   "everyTrue" (main) every device the sent list sets true; "flipped" only the
   flipped ones; "none" no gate (the route before #8477).

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/provisioning/providers/ec2/read-instance-state.ts
     src/provisioning/providers/ec2/instance-volume-identity.ts
     src/provisioning/providers/ec2/instance-delete-on-termination.ts
     src/provisioning/providers/ec2/instance-apply.ts
     src/provisioning/cloud-control/read.ts
     src/provisioning/cloud-control/ec2-instance-arming.ts

   Code map:
     Read      read-instance-state.ts: `cdkd drift` reads the instance and
               `recordDetectedInstanceVolumes` records the volume at each
               device and the image (`detected`, `readImage`); on the Cloud
               Control route read.ts `readCurrentState` records them from the
               model's `Volumes` (`recordDetectedCcInstanceVolumes`)
     ReRead    read-instance-state.ts again, after the prompt (the revert's
               settle step re-reads an instance with unsettled names): one
               more record (`reread`). A swap is either identical in every
               member the mappings carry (`Swap`) or differs only in one the
               comparison drops (`SwapEnc`: Encrypted / KmsKeyId), so its
               read returns other mappings
     Plan      instance-delete-on-termination.ts `withholdUnprovenArming` with
               instance-volume-identity.ts `detectedVolumesFor`. `update()` is
               handed the drift read's mappings or, when the settle step
               substitutes an unsettled BlockDeviceMappings, the re-read's
               (`handed`). Arming is planned only when the drift read's image
               is the recorded one, and then by `Bind`: "oldest" (main) proves
               the drift read's volume and withholds unless every read found
               it; "matching" (review round 1) proves the volume the reads
               returning the handed mappings agree on; "latest" (the first
               version) proves the latest read's volume
     Write     instance-apply.ts `revalidatedDeleteOnTermination`: with
               `Revalidate`, `revalidateArming` re-reads the instance and the
               write goes out only while the planned volume is still at the
               device on the recorded image; the write arms the device's
               volume at that moment. On the Cloud Control route,
               ec2-instance-arming.ts `ccInstanceArmingGate` plans and
               re-reads (per update attempt, from the provider's
               `updateInIdLogScope`) and otherwise leaves the flag out of
               each armed device (the handler writes none there)
     A failed write is retried from Plan (`withRetry` re-runs `update()`).

   `Window` lets a swap land between the re-read and the write (the
   milliseconds between `DescribeInstances` and `ModifyInstanceAttribute`; on
   the Cloud Control route also the handler's asynchronous apply; EC2 has no
   conditional write). It is FALSE in the holding config: an assumption.

   Volumes: 0 is the launched one; each swap attaches a new one (1, 2, ...).
   Images: 0 is the recorded one; a root replacement moves to 1. *)
EXTENDS Naturals

CONSTANTS Revalidate, Bind, Window, Swaps, Route, Gate, Flipped

VARIABLES atDevice, image, swaps, enc, detected, readImage, reread, proof, phase, armed, armedImage

vars == <<atDevice, image, swaps, enc, detected, readImage, reread, proof, phase, armed, armedImage>>

Cdkd == <<detected, readImage, reread, proof, phase, armed, armedImage>>

NONE == 99

Init ==
  /\ atDevice = 0 /\ image = 0 /\ swaps = 0 /\ enc = {}
  /\ detected = NONE /\ readImage = NONE /\ reread = NONE /\ proof = NONE
  /\ phase = "read" /\ armed = NONE /\ armedImage = NONE

(* Out of band, while cdkd is anywhere but inside the re-read/write step. *)
CanSwap == swaps < Swaps /\ phase # "done" /\ (Window \/ phase # "window")

Swap ==
  /\ CanSwap
  /\ atDevice' = swaps + 1 /\ swaps' = swaps + 1
  /\ UNCHANGED <<image, enc>> /\ UNCHANGED Cdkd

SwapEnc ==
  /\ CanSwap
  /\ atDevice' = swaps + 1 /\ swaps' = swaps + 1 /\ enc' = enc \cup {swaps + 1}
  /\ UNCHANGED <<image>> /\ UNCHANGED Cdkd

ReplaceRoot ==
  /\ CanSwap
  /\ atDevice' = swaps + 1 /\ swaps' = swaps + 1 /\ image' = 1
  /\ UNCHANGED <<enc>> /\ UNCHANGED Cdkd

Read ==
  /\ phase = "read"
  /\ detected' = atDevice /\ readImage' = image /\ phase' = "prompt"
  /\ UNCHANGED <<atDevice, image, swaps, enc, reread, proof, armed, armedImage>>

ReRead ==
  /\ phase = "prompt" /\ reread = NONE
  /\ reread' = atDevice
  /\ UNCHANGED <<atDevice, image, swaps, enc, detected, readImage, proof, phase, armed, armedImage>>

(* The mappings a read of volume `v` returns. *)
Mappings(v) == IF v \in enc THEN "other" ELSE "same"

Reads == {detected} \cup (IF reread # NONE THEN {reread} ELSE {})

(* The volume the plan proves when `update()` is handed the mappings of a read
   of `h`, or NONE when it withholds. *)
ProofFor(h) ==
  CASE Bind = "oldest" ->
         IF \A v \in Reads : v = detected THEN detected ELSE NONE
    [] Bind = "matching" ->
         LET m == {v \in Reads : Mappings(v) = Mappings(h)}
         IN IF \A a, b \in m : a = b THEN h ELSE NONE
    [] Bind = "latest" ->
         IF reread # NONE THEN reread ELSE detected

(* Does the write reach this device: the SDK route writes the flipped
   devices only, the Cloud Control handler every listed one. *)
Written == Route = "cc" \/ Flipped

(* Does the plan prove this device before the write. *)
Gated == Route = "sdk" \/ Gate = "everyTrue" \/ (Gate = "flipped" /\ Flipped)

(* The user confirmed what the read showed; the plan withholds or goes on. *)
Plan ==
  /\ phase = "prompt"
  /\ \E h \in Reads :
       CASE ~Written -> phase' = "done" /\ proof' = proof
         [] ~Gated -> phase' = "window" /\ proof' = proof
         [] readImage # 0 \/ ProofFor(h) = NONE -> phase' = "done" /\ proof' = proof
         [] OTHER -> phase' = "check" /\ proof' = ProofFor(h)
  /\ UNCHANGED <<atDevice, image, swaps, enc, detected, readImage, reread, armed, armedImage>>

(* The write-time re-read: withhold on a changed volume or image. *)
Check ==
  /\ phase = "check"
  /\ phase' = IF Revalidate /\ (atDevice # proof \/ image # 0) THEN "done" ELSE "window"
  /\ UNCHANGED <<atDevice, image, swaps, enc, detected, readImage, reread, proof, armed, armedImage>>

(* `ModifyInstanceAttribute` by device name: whatever is attached now. *)
Write ==
  /\ phase = "window"
  /\ armed' = atDevice /\ armedImage' = image /\ phase' = "done"
  /\ UNCHANGED <<atDevice, image, swaps, enc, detected, readImage, reread, proof>>

(* A failed write: `withRetry` re-runs `update()` from the plan. *)
FailWrite ==
  /\ phase = "window"
  /\ phase' = "prompt"
  /\ UNCHANGED <<atDevice, image, swaps, enc, detected, readImage, reread, proof, armed, armedImage>>

Done == phase = "done" /\ UNCHANGED vars

Next == Swap \/ SwapEnc \/ ReplaceRoot \/ Read \/ ReRead \/ Plan \/ Check \/ Write \/ FailWrite \/ Done

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ atDevice \in 0..Swaps /\ image \in 0..1 /\ swaps \in 0..Swaps /\ enc \subseteq 1..Swaps
  /\ detected \in (0..Swaps) \cup {NONE} /\ readImage \in {0, 1, NONE}
  /\ reread \in (0..Swaps) \cup {NONE} /\ proof \in (0..Swaps) \cup {NONE}
  /\ phase \in {"read", "prompt", "check", "window", "done"}
  /\ armed \in (0..Swaps) \cup {NONE} /\ armedImage \in {0, 1, NONE}

(* Only the volume the confirmed drift read showed is armed, and only on the
   recorded image (the launch values the comparison derived come from it). *)
ArmsOnlyDetected == armed # NONE => armed = detected /\ armedImage = 0
=============================================================================
