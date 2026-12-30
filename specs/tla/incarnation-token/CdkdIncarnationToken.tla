----------------------- MODULE CdkdIncarnationToken -----------------------
(* `cdkd rollback` over an older segment's op on one logical id whose own
   copy is id 1 (a CREATE to delete, or a replacement to reverse), under
   newer segments whose forward ops changed the record and whose reversals
   re-create the copy each op replaced, as a fresh incarnation of some id.
   The older op acts on the record's id only through the journal's re-create
   links.  #9741: a link names ids, and ids recur (fixed names,
   name-idempotent creates, custom resources), so a link can outlive the copy
   it named and send the op to an unrelated incarnation.

   Journal bookkeeping is not trusted here: links are never removed, and a
   link PUT may land or be lost whatever the caller learns.  Safety rests on
   the record alone.  Replay runs newest first, so the older op acts only
   once every newer forward op is reversed.  Assumed (held-copies covers it,
   #9446): no writer outside the journal's segments re-adopts id 1 itself.

   Cited files (each short citation below resolves to one of these; the
   tla-sync gate in .markgate.yml covers every one):
     src/types/state/incarnation.ts
     src/types/state.ts
     src/types/rollback-journal.ts
     src/state/s3-state-backend/rollback-journal.ts
     src/deployment/rollback-executor/proven-copies.ts
     src/deployment/rollback-executor/revision-readers.ts
     src/deployment/rollback-executor/plan/classify.ts
     src/deployment/rollback-executor/replay-completed.ts
     src/deployment/rollback-executor/replay-retry.ts

   The fix, one flag each:
     TokenCheck  -- a link vouches only when its token equals the token the
                    record carries (proven-copies.ts `vouches`); a reversal's
                    re-create mints the token into both (`mintIncarnation`).
     AtUse       -- the predicate runs when the op acts, not when the run
                    plans (replay-completed.ts); `planned` is the plan's verdict.
     VersionGate -- a state holding a token is schema v20 (state.ts
                    `stateSchemaVersionFor`), which an older cdkd opens
                    read-only, so it never re-creates a copy keeping the field.
     ChainCheck  -- each hop records the token its source record had
                    (`prevToken`); every hop after the first must carry the
                    previous hop's token.
     Bind        -- the record's token reads only while `incarnation.id` is
                    the record's id (incarnation.ts `recreatedTokenOf`), and a
                    writer that makes a new copy without minting drops the
                    field (incarnation.ts `withoutIncarnation`, replay-retry.ts).
   Ghost state: `lineage` holds the incarnations descending from the op's own
   copy through re-creates; NoStaleAct says the op acts only on one of them. *)
EXTENDS Naturals, Sequences, TLC

CONSTANTS TokenCheck, AtUse, VersionGate, ChainCheck, Bind

Ids == {1, 2, 3}
Toks == {"t1", "t2"}
NoTok == "none"
MaxInc == 2
MaxSegments == 2

VARIABLES live, gone, record, links, segments, minted, lineage, planned, planTarget,
          writer, putOutcome, acted, stale

vars == <<live, gone, record, links, segments, minted, lineage, planned, planTarget,
          writer, putOutcome, acted, stale>>

Link == [from : Ids, to : Ids, tok : Toks, prev : Toks \cup {NoTok}]
Rec == [id : Ids, tok : Toks \cup {NoTok}, at : Ids]
Prior == [id : Ids, tok : Toks \cup {NoTok}, at : Ids, inc : 1..MaxInc]

TypeOK ==
  /\ live \in [Ids -> 0..MaxInc]
  /\ gone \subseteq (Ids \X (1..MaxInc))
  /\ record \in Rec
  /\ links \subseteq Link
  /\ segments \in Seq(Prior) /\ Len(segments) <= MaxSegments
  /\ minted \subseteq Toks
  /\ lineage \subseteq (Ids \X (1..MaxInc))
  /\ planned \in BOOLEAN /\ planTarget \in Ids
  /\ writer \in {"new", "old"}
  /\ putOutcome \in {"none", "landed", "lost"}
  /\ acted \in BOOLEAN /\ stale \in BOOLEAN

Init ==
  /\ live = [i \in Ids |-> IF i = 1 THEN 1 ELSE 0]
  /\ gone = {}
  /\ record = [id |-> 1, tok |-> NoTok, at |-> 1]
  /\ links = {}
  /\ segments = <<>>
  /\ minted = {}
  /\ lineage = {<<1, 1>>}
  /\ planned = FALSE /\ planTarget = 1
  /\ writer = "new"
  /\ putOutcome = "none"
  /\ acted = FALSE /\ stale = FALSE

(* The record's token as the accessor reads it. *)
TokenOf(r) == IF ~Bind \/ r.at = r.id THEN r.tok ELSE NoTok

Ends(l, r) ==
  /\ l.to = r.id
  /\ TokenCheck => (TokenOf(r) # NoTok /\ l.tok = TokenOf(r))

(* A chain of one or two links from the op's own id 1 to the record's id. *)
Vouches(r) ==
  /\ r.id # 1
  /\ \/ \E l \in links : l.from = 1 /\ Ends(l, r)
     \/ \E l1, l2 \in links :
          /\ l1.from = 1 /\ l2.from = l1.to /\ Ends(l2, r)
          /\ ChainCheck => l2.prev = l1.tok

NewInc(x) == live[x] + 1

(* The held-copies assumption: a new incarnation of the op's own id 1 that
   does not stand for its copy comes only from a newer segment's forward op,
   which the replay reverses before the older op acts. *)
OwnId(x, inLineage) == x = 1 => inLineage


(* A newer deploy's op (journaled as a segment) moves the record to a new
   incarnation of `x`.  A forward writer builds the record from its own
   field list, so the record carries no token. *)
Forward(x) ==
  /\ writer = "new" /\ ~acted
  /\ live[x] < MaxInc /\ Len(segments) < MaxSegments
  /\ segments' = Append(segments, [id |-> record.id, tok |-> record.tok, at |-> record.at,
                                   inc |-> live[record.id]])
  /\ live' = [live EXCEPT ![x] = NewInc(x)]
  /\ record' = [id |-> x, tok |-> NoTok, at |-> x]
  /\ UNCHANGED <<gone, links, minted, lineage, planned, planTarget, writer, putOutcome, acted, stale>>

(* The newest segment's reversal re-creates the copy its op replaced as a
   fresh incarnation of `to`, minting a token into the link and the record.
   The link PUT comes first (it may be lost), then the state save, which a
   kill (`killed`) stops. *)
Mint(to, t, killed) ==
  /\ writer = "new" /\ ~acted /\ segments # <<>>
  /\ LET p == segments[Len(segments)] IN
       /\ live[to] < MaxInc /\ t \notin minted
       /\ OwnId(to, <<p.id, p.inc>> \in lineage)
       /\ \E landed \in BOOLEAN :
            /\ links' = IF landed
                          THEN links \cup {[from |-> p.id, to |-> to, tok |-> t,
                                            prev |-> TokenOf(p)]}
                          ELSE links
            /\ putOutcome' = IF landed THEN "landed" ELSE "lost"
       /\ live' = [live EXCEPT ![to] = NewInc(to)]
       /\ minted' = minted \cup {t}
       /\ lineage' = IF <<p.id, p.inc>> \in lineage
                       THEN lineage \cup {<<to, NewInc(to)>>} ELSE lineage
       /\ record' = IF killed THEN record ELSE [id |-> to, tok |-> t, at |-> to]
       \* After its save, the reversal deletes the copy the forward op made.
       /\ gone' = IF killed THEN gone ELSE gone \cup {<<record.id, live[record.id]>>}
       \* A kill before the state save leaves the segment for the re-run.
       /\ segments' = IF killed THEN segments ELSE SubSeq(segments, 1, Len(segments) - 1)
  /\ UNCHANGED <<planned, planTarget, writer, acted, stale>>

(* A writer outside the segments that builds the record from its own field
   list (an import) makes a new incarnation of `x` with no token. *)
Reuse(x) ==
  /\ writer = "new" /\ ~acted /\ x # 1 /\ live[x] < MaxInc
  /\ live' = [live EXCEPT ![x] = NewInc(x)]
  /\ record' = [id |-> x, tok |-> NoTok, at |-> x]
  /\ UNCHANGED <<gone, links, segments, minted, lineage, planned, planTarget, writer, putOutcome,
                 acted, stale>>

(* A rollback writer that spreads the record (a provider replacement on a
   retried revert) makes a new incarnation of `x`, the same id or another,
   without minting.  The new copy stands for what the record stood for. *)
Spread(x) ==
  /\ writer = "new" /\ ~acted /\ live[x] < MaxInc
  /\ OwnId(x, <<record.id, live[record.id]>> \in lineage)
  /\ live' = [live EXCEPT ![x] = NewInc(x)]
  /\ lineage' = IF <<record.id, live[record.id]>> \in lineage
                  THEN lineage \cup {<<x, NewInc(x)>>} ELSE lineage
  /\ record' = IF Bind THEN [id |-> x, tok |-> NoTok, at |-> x]
                       ELSE [id |-> x, tok |-> record.tok, at |-> record.at]
  /\ UNCHANGED <<gone, links, segments, minted, planned, planTarget, writer, putOutcome, acted,
                 stale>>

(* A spreading writer points the record at a live copy it did not make (a
   custom resource handler answering an existing id, a readopt), with no
   new incarnation. *)
Answer(x) ==
  /\ writer = "new" /\ ~acted /\ x # record.id /\ x # 1 /\ live[x] > 0 /\ <<x, live[x]>> \notin gone
  /\ record' = IF Bind THEN [id |-> x, tok |-> NoTok, at |-> x]
                       ELSE [id |-> x, tok |-> record.tok, at |-> record.at]
  /\ UNCHANGED <<gone, live, links, segments, minted, lineage, planned, planTarget, writer,
                 putOutcome, acted, stale>>

(* Another owner makes a new incarnation of a fixed name `x` the record does
   not hold (the old one was deleted). *)
Recur(x) ==
  /\ ~acted /\ x # record.id /\ x # 1 /\ live[x] < MaxInc
  /\ live' = [live EXCEPT ![x] = NewInc(x)]
  /\ UNCHANGED <<gone, record, links, segments, minted, lineage, planned, planTarget, writer,
                 putOutcome, acted, stale>>

(* An older cdkd re-creates the record's copy under the same id, keeping
   every field it loaded -- unless the state's version refuses its write. *)
OldRecreate ==
  /\ writer = "old" /\ ~acted /\ record.id # 1 /\ live[record.id] < MaxInc
  /\ VersionGate => record.tok = NoTok
  /\ live' = [live EXCEPT ![record.id] = NewInc(record.id)]
  /\ UNCHANGED <<gone, record, links, segments, minted, lineage, planned, planTarget, writer,
                 putOutcome, acted, stale>>

Switch ==
  /\ ~acted
  /\ writer' = IF writer = "new" THEN "old" ELSE "new"
  /\ UNCHANGED <<gone, live, record, links, segments, minted, lineage, planned, planTarget,
                 putOutcome, acted, stale>>

(* The run plans the older op over the record and links it sees, moving its
   target onto the record's id when the links vouch. *)
Plan ==
  /\ ~acted
  /\ planned' = Vouches(record)
  /\ planTarget' = record.id
  /\ UNCHANGED <<gone, live, record, links, segments, minted, lineage, writer, putOutcome, acted,
                 stale>>

Target == IF AtUse THEN record.id ELSE planTarget

Act ==
  /\ writer = "new" /\ ~acted /\ segments = <<>>
  /\ IF AtUse THEN Vouches(record) ELSE planned
  /\ acted' = TRUE
  /\ stale' = (<<Target, live[Target]>> \notin lineage)
  /\ UNCHANGED <<gone, live, record, links, segments, minted, lineage, planned, planTarget, writer,
                 putOutcome>>

Next ==
  \/ \E to \in Ids, t \in Toks, killed \in BOOLEAN : Mint(to, t, killed)
  \/ \E x \in Ids : Forward(x) \/ Reuse(x) \/ Spread(x) \/ Answer(x) \/ Recur(x)
  \/ OldRecreate \/ Switch \/ Plan \/ Act
  \/ (acted /\ UNCHANGED vars)

Spec == Init /\ [][Next]_vars

(* The older op never acts on an incarnation outside its copy's lineage. *)
NoStaleAct == ~stale

(* Violated on purpose by I-9741-acts: the fixed model still acts. *)
NeverActs == ~acted
=============================================================================
