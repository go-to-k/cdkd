------------------------ MODULE CdkdRevertedVersion ------------------------
(* A resource AWS versions (an EC2 launch template, a state machine) and a
   reader that holds one version through `Fn::GetAtt` (an instance launched
   from it, a published state machine version).
   Every update makes one more version, a revert included, so the version a
   rollback or `cdkd drift --revert` makes is new although its content is not.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/deployment/same-content-versions.ts
     src/deployment/rollback-executor/replay-retry.ts

   Code map:
     Deploy(c)      a deploy of content c that succeeds.  Unchanged content
                    leaves the producer alone; holdVersions then keeps a
                    reader whose version is the recorded one or in `equal`
     FailedDeploy   a deploy of content c that fails after the producer's
                    update, with the reader updated or not, and its rollback:
                    replay-retry.ts#recordAfterRollbackUpdate records the revert
     DriftRevert    a change made outside cdkd and its `drift --revert`, which
                    records through the same function
     TagEdit        an in-place update that makes no version (a tag edit of a
                    state machine): versionsAfterUpdate carries `equal`
     AcceptRevert   the same after `drift --accept`: the revert sends the
                    accepted content, not the one the template declares
     Reverted       same-content-versions.ts#withRevertedVersions: `equal` is
                    `earlier`, and `declared = FALSE` an empty `earlier`

   ASSUMPTIONS: AWS keeps every version it made; the rollback restores the
   reader's record and the resource itself to the version it held before. *)
EXTENDS Naturals, Sequences

CONSTANTS
  \* "proven": main.  "never": no version is known equal (main before #9140).
  \* "assumed": every revert is taken for the earlier content.
  \* "keep": the record goes on naming the earlier version.
  \* "rebuilt": every update drops `equal`, one that makes no version too.
  Rule,
  Contents, MaxVersions

VARIABLES versions, recorded, equal, declared, held, applied, doubt, movedUnchanged

vars == <<versions, recorded, equal, declared, held, applied, doubt, movedUnchanged>>

Init ==
  /\ applied \in Contents
  /\ versions = <<applied>>
  /\ recorded = 1 /\ held = 1
  /\ equal = {} /\ declared = TRUE
  /\ doubt = FALSE /\ movedUnchanged = FALSE

Deploy(c) ==
  /\ IF c = applied
       THEN LET moves == held # recorded /\ held \notin equal IN
            /\ held' = IF moves THEN recorded ELSE held
            /\ movedUnchanged' = (movedUnchanged \/ (moves /\ ~doubt))
            /\ doubt' = (doubt /\ ~(moves /\ declared))
            /\ UNCHANGED <<versions, recorded, equal, declared>>
       ELSE /\ Len(versions) < MaxVersions
            /\ versions' = Append(versions, c)
            /\ recorded' = Len(versions')
            /\ held' = recorded'
            /\ equal' = {} /\ declared' = TRUE
            /\ doubt' = FALSE
            /\ UNCHANGED movedUnchanged
  /\ applied' = c

\* `out` is the version between; `sent` the content the revert sends.
Reverted(out, sent) ==
  LET same == Rule = "assumed" \/ sent = applied IN
  /\ Len(versions) + 1 < MaxVersions
  /\ versions' = versions \o <<out, sent>>
  /\ recorded' = IF Rule = "keep" THEN recorded ELSE Len(versions')
  /\ equal' = IF Rule \in {"proven", "assumed", "rebuilt"} /\ same /\ declared
                THEN equal \cup {recorded}
                ELSE {}
  /\ declared' = same
  /\ doubt' = (doubt \/ ~same)
  /\ UNCHANGED <<held, applied, movedUnchanged>>

FailedDeploy == \E c \in Contents \ {applied} : Reverted(c, applied)
DriftRevert == \E c \in Contents \ {applied} : Reverted(c, applied)
AcceptRevert == \E c \in Contents \ {applied} : Reverted(c, c)

TagEdit ==
  /\ equal' = IF Rule = "rebuilt" THEN {} ELSE equal
  /\ UNCHANGED <<versions, recorded, declared, held, applied, doubt, movedUnchanged>>

Next ==
  \/ \E c \in Contents : Deploy(c)
  \/ FailedDeploy \/ DriftRevert \/ AcceptRevert \/ TagEdit

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ versions \in Seq(Contents)
  /\ recorded \in 1..Len(versions)
  /\ held \in 1..Len(versions)
  /\ equal \subseteq 1..Len(versions)
  /\ applied \in Contents
  /\ {declared, doubt, movedUnchanged} \subseteq BOOLEAN

\* A deploy of the content already applied moves no reader: for a create-only
\* reader a move is a replacement.  A revert of accepted content is exempt.
UnmovedReaderKept == ~movedUnchanged

\* A reader is kept only on the content a new reader would get.
KeptReaderSameContent == \A v \in equal : versions[v] = versions[recorded]

\* A new reader gets the version AWS calls current, which is the only one a
\* state machine version can be published from.
NewReaderCurrent == recorded = Len(versions)
=============================================================================
