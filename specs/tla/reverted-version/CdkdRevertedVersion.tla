------------------------ MODULE CdkdRevertedVersion ------------------------
(* A resource AWS versions (an EC2 launch template) and a reader that holds
   one version number through `Fn::GetAtt` (an instance launched from it).
   Every update makes one more version, a revert included, so the version a
   rollback or `cdkd drift --revert` makes is new although its content is not.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/deployment/rollback-executor/reverted-versions.ts
     src/deployment/rollback-executor/replay-retry.ts

   Code map:
     Deploy(c)      a deploy of content c that succeeds.  Unchanged content
                    leaves the producer alone; the plan then compares the
                    reader's recorded number with the producer's
     FailedDeploy   a deploy of content c that fails after the producer's
                    update, with the reader updated or not, and its rollback:
                    replay-retry.ts#recordAfterRollbackUpdate records the revert
     DriftRevert    a change made outside cdkd and its `drift --revert`, which
                    records through the same function
     Recorded(n)    reverted-versions.ts#keepVersionsReadersHold (`Keep` =
                    "revert"): the record keeps the earlier number

   ASSUMPTIONS: AWS keeps every version it made; the rollback restores the
   reader's record and the resource itself to the version it held before. *)
EXTENDS Naturals, Sequences

CONSTANTS Keep, Contents, MaxVersions

VARIABLES versions, recorded, held, applied, movedUnchanged

vars == <<versions, recorded, held, applied, movedUnchanged>>

Init ==
  /\ applied \in Contents
  /\ versions = <<applied>>
  /\ recorded = 1 /\ held = 1
  /\ movedUnchanged = FALSE

Recorded(n) == IF Keep = "never" THEN n ELSE recorded

Deploy(c) ==
  /\ IF c = applied
       THEN /\ held' = recorded
            /\ movedUnchanged' = (movedUnchanged \/ held # recorded)
            /\ UNCHANGED <<versions, recorded>>
       ELSE /\ Len(versions) < MaxVersions
            /\ versions' = Append(versions, c)
            /\ recorded' = IF Keep = "always" THEN recorded ELSE Len(versions')
            /\ held' = recorded'
            /\ UNCHANGED movedUnchanged
  /\ applied' = c

RevertedAfter(c) ==
  /\ Len(versions) + 1 < MaxVersions
  /\ versions' = versions \o <<c, applied>>
  /\ recorded' = Recorded(Len(versions'))
  /\ UNCHANGED <<held, applied, movedUnchanged>>

FailedDeploy == \E c \in Contents \ {applied} : RevertedAfter(c)
DriftRevert == \E c \in Contents \ {applied} : RevertedAfter(c)

Next == (\E c \in Contents : Deploy(c)) \/ FailedDeploy \/ DriftRevert

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ versions \in Seq(Contents)
  /\ recorded \in 1..Len(versions)
  /\ held \in 1..Len(versions)
  /\ applied \in Contents
  /\ movedUnchanged \in BOOLEAN

\* A deploy of the content already applied moves no reader: for a create-only
\* reader a move is a replacement.
UnmovedReaderKept == ~movedUnchanged

\* The version a reader holds, and the one a new reader would get, both have
\* the content the last successful deploy applied.
MovedReaderFollows ==
  /\ versions[held] = applied
  /\ versions[recorded] = applied
=============================================================================
