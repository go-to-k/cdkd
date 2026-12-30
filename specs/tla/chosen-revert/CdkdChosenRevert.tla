-------------------------- MODULE CdkdChosenRevert --------------------------
(* `cdkd drift --revert` of a property holding a member the template omits and
   AWS chooses again on every write: the start time of a DLM schedule
   (go-to-k/cdkd#9789).  The property is [c, t]: `c` a declared value (a
   retention count), `t` the chosen one.

   Drift compares AWS with `base`, the read right after the last write.  The
   revert refuses a property AWS holds as the last deploy left it over a
   baseline read before AWS applied that deploy (go-to-k/cdkd#9108).  Its sign
   is that AWS agrees with the template, and that comparison passes any `t`.
     ChosenApart  the sign does not count where `base` and AWS differ only in
                  `t`.  FALSE: main before #9789; every `t` set by hand is
                  refused.
     NoteShown    the capture notes a read that still shows the `t` from before
                  the write (`sentUnshownKeys`), and the revert refuses the
                  property.  FALSE with ChosenApart: a late write that changed
                  no `c` is undone.
     FilledApart  the capture does not count a `t` only AWS shows as a value it
                  did not send, inside a list entry too.  FALSE: main before
                  #9815, where a list was compared whole; every deploy notes the
                  property, and its revert is refused.
     NoteCarried  a deploy that does not send the property keeps the note while
                  `base` is still the late read.  (A property without a chosen
                  member loses it once a later deploy reads the late value again:
                  a spelling of AWS's own would keep it forever.)
                  FALSE: main before #9815; the applied write is undone.

   Properties:
     HandRestorable    a `t` set by hand over a deploy whose value `base` holds
                       is not refused.
     RevertKeepsDeploy no revert replaces what the last deploy (or an accept)
                       left with an earlier value.

   Assumptions: AWS never chooses the `t` it held (a match is about 1 in 1000;
   it is then noted, and only refused).  A change by hand is reverted or
   accepted before the next deploy, and of two writes in a row one is read late at
   most: over a value cdkd never read, a late read cannot be told from a new `t`.
   A rollback is a write from the failed deploy's value (replay-observed-refresh.ts).
   late-apply/ has the marks and the other guards of the revert.

   Cited files:
     src/cli/commands/drift/revert-deploy-sent.ts   Refused
     src/deployment/mirrored-members.ts             the note (withChosenNoted)
     src/provisioning/repicked-members.ts           which members are chosen
     src/deployment/aws-filled-members.ts           FilledApart
     src/deployment/deploy-engine/observed-capture-unapplied.ts
                                                    noted, NoteCarried *)
EXTENDS Naturals

CONSTANTS MaxWrites, ChosenApart, NoteShown, FilledApart, NoteCarried

ByHand == 100
None == [c |-> 0, t |-> 0]
Counts == {1, 2}

VARIABLES tmpl, aws, pending, base, noted, goal, hand, n, undone
vars == <<tmpl, aws, pending, base, noted, goal, hand, n, undone>>

Init ==
  /\ tmpl \in Counts
  /\ aws = [c |-> tmpl, t |-> 1]
  /\ pending = None
  /\ base = aws
  /\ noted = FALSE
  /\ goal = aws
  /\ hand = "no"
  /\ n = 1
  /\ undone = FALSE

\* `c` unchanged: an update of another property sends this one too.
Deploy(c, late) ==
  /\ n < MaxWrites
  /\ pending = None /\ hand = "no"
  /\ late => ~noted
  /\ LET sent == [c |-> c, t |-> n + 1]
         read == IF late THEN aws ELSE sent
     IN /\ aws' = read
        /\ pending' = IF late THEN sent ELSE None
        /\ base' = read
        /\ noted' = (~FilledApart \/ read.c # c \/ (NoteShown /\ read.t = base.t))
        /\ goal' = sent
  /\ tmpl' = c
  /\ n' = n + 1
  /\ UNCHANGED <<hand, undone>>

\* An update of another property that leaves this one out, before or after the last write landed. A
\* value AWS moved to since `base` stays drift.
DeployOther ==
  /\ hand = "no"
  /\ noted
  /\ noted' = NoteCarried
  /\ UNCHANGED <<tmpl, aws, pending, base, goal, hand, n, undone>>

Land ==
  /\ pending # None
  /\ aws' = pending
  /\ pending' = None
  /\ UNCHANGED <<tmpl, base, noted, goal, hand, n, undone>>

SetByHand(what) ==
  /\ pending = None
  /\ aws' = IF what = "t" THEN [aws EXCEPT !.t = ByHand] ELSE [aws EXCEPT !.c = 3]
  /\ aws' # aws
  /\ hand' = IF what = "t" /\ hand = "no" THEN "t" ELSE "c"
  /\ UNCHANGED <<tmpl, pending, base, noted, goal, n, undone>>

AgreesWithTemplate == aws.c = tmpl

Refused ==
  \/ noted
  \/ AgreesWithTemplate /\ ~(ChosenApart /\ base.c = aws.c)

Revert ==
  /\ pending = None
  /\ aws # base
  /\ ~Refused
  /\ undone' = (undone \/ (aws = goal /\ base # goal) \/ (aws.c = goal.c /\ base.c # goal.c))
  /\ aws' = base
  /\ goal' = base
  /\ hand' = "no"
  /\ UNCHANGED <<tmpl, pending, base, noted, n>>

Accept ==
  /\ pending = None
  /\ aws # base
  /\ base' = aws
  /\ goal' = aws
  /\ noted' = FALSE
  /\ hand' = "no"
  /\ UNCHANGED <<tmpl, aws, pending, n, undone>>

Next ==
  \/ \E c \in Counts, late \in BOOLEAN : Deploy(c, late)
  \/ DeployOther
  \/ Land
  \/ SetByHand("t")
  \/ SetByHand("c")
  \/ Revert
  \/ Accept

Spec == Init /\ [][Next]_vars

Held == [c : 0..3, t : (0..MaxWrites) \cup {ByHand}]

TypeOK ==
  /\ tmpl \in Counts
  /\ aws \in Held /\ pending \in Held /\ base \in Held /\ goal \in Held
  /\ noted \in BOOLEAN /\ undone \in BOOLEAN
  /\ hand \in {"no", "t", "c"}
  /\ n \in 1..MaxWrites

HandRestorable == (hand = "t" /\ pending = None /\ base = goal) => ~Refused

RevertKeepsDeploy == ~undone
=============================================================================
