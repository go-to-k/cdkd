-------------------------- MODULE CdkdLedgerEntry --------------------------
(* The create-token ledger entries of ONE logical id, from the create that
   writes one to the command that lets go of it (go-to-k/cdkd#9145).
   journal/CdkdJournal.tla has the kills between any two writes, but neither
   a template that drops a resource nor a replacement.  Here each command is
   one step, with its outcome, and a killed one leaves what it left.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/provisioning/create-token-holders.ts
     src/provisioning/providers/create-token-ledger.ts
     src/cli/commands/destroy-runner/ledger-only-creates.ts
     src/cli/commands/rollback/ledger-hold.ts
     src/deployment/deploy-engine/deploy-flow/success-settle.ts
     src/deployment/deploy-engine/deploy-flow/no-change.ts

   Code map:
     Send      a create or a replacement's create: create-token-ledger.ts#reserve
               writes the entry, then AWS makes the resource, or hands back
               the one the same token made.  An unchanged create sends the
               token of the killed one again; a changed one sends a new token
     Forget    create-token-holders.ts#forgetSettledCreates after a success,
               create-token-holders.ts#letGoTakenBackCreates after a rollback
     Destroy   ledger-only-creates.ts#ledgerOnlyCreatesKeepRecord
   SettleBy: "record"  every entry goes when the final record names the
                       logical id, or a rollback took the id back (main
                       before #9145)
             "id"      as "aws", and also when the deploy deleted the id's
                       resource, unasked whether the token made that one
             "aws"     when nothing its token made is left outside the record
   FindUndeclared: a destroy looks an entry up that no template declares
     (the entry's type, or every token type for an older entry).
   KeepEarlier: a changed create keeps the entry of the one before it;
     FALSE: it overwrites that entry (main before #9145).
   KeepRefused: a destroy whose lookup AWS refuses keeps the entries;
     FALSE: it deletes the ledger with the record that names the logical id
     (main before #9145).
   ByNewest: how an FSx entry with no id is settled by the recorded file
     system when that one was created after the entry's send.  TRUE: for the
     newest entry left (round 1 of #9145); FALSE: only when no later create
     superseded it, and then the token made it, so it is the record's own.
   Not modelled (unit-pinned: ledger-entry-settle-9145.test.ts): an FSx file
     system another stack made meanwhile, and the creation times themselves;
     a lookup that lags behind the create; DeletionPolicy Retain; an entry
     that names no type; `holderUnknown`, which only stops a later create
     from taking an older resource; an import or a refactor that puts a
     resource under the logical id, which marks the entries superseded. *)
EXTENDS Naturals

CONSTANTS SettleBy, FindUndeclared, KeepEarlier, KeepRefused, ByNewest, MaxDeploys

VARIABLES aws,      \* live resources; a resource is named by the token that made it
          st,       \* the one the state record names, or 0
          ledger,   \* the tokens the ledger names
          declared, \* the last template declares the logical id
          result, next, deploys

vars == <<aws, st, ledger, declared, result, next, deploys>>

Init ==
  /\ aws = {} /\ st = 0 /\ ledger = {} /\ declared = FALSE
  /\ result = "none" /\ next = 1 /\ deploys = 0

\* The entry a later create's recorded resource settles by mistake.
Mistaken(l, rec) ==
  IF ByNewest THEN {t \in l : t < rec /\ \A u \in l : u <= t} ELSE {}

\* The entries after a command that ended with `live` in AWS and `rec` recorded;
\* `gone`: the command deleted the logical id's resource; `asked`: AWS answered.
Forget(l, live, rec, gone, asked) ==
  CASE SettleBy = "record" -> IF rec # 0 THEN {} ELSE l
    [] SettleBy = "id"     -> IF gone THEN {} ELSE l \cap (live \ {rec})
    [] SettleBy = "aws"    -> IF asked THEN (l \cap (live \ {rec})) \ Mistaken(l, rec) ELSE l \ {rec}

Deploy == result # "destroyed" /\ deploys < MaxDeploys /\ deploys' = deploys + 1

\* t: an unchanged create sends a killed one's token again, a changed one a new token.
Send == \E t \in (ledger \cap (aws \ {st})) \cup {next}, asked \in BOOLEAN :
  LET sent == {t} \cup (IF KeepEarlier THEN ledger ELSE {})
  IN
  /\ Deploy /\ declared' = TRUE /\ result' = "none"
  /\ next' = IF t = next THEN next + 1 ELSE next
  /\ \/ aws' = aws \cup {t} /\ st' = st /\ ledger' = sent               \* killed
     \/ aws' = aws \cup {t} /\ st = 0 /\ st' = t /\ ledger' = sent      \* failed later, kept
     \/ aws' = aws \ {t} /\ st' = st /\ ledger' = sent                  \* failed and rolled back
     \/ t = next /\ aws' = aws /\ st' = st /\ ledger' = sent \ {t}       \* AWS refused it
     \/ aws' = (aws \cup {t}) \ {st} /\ st' = t                         \* succeeded
        /\ ledger' = Forget(sent, aws', t, st # 0, asked)

\* A successful deploy that sends no create for the logical id.
Unchanged == \E asked \in BOOLEAN :
  /\ Deploy /\ st # 0 /\ declared' = TRUE /\ result' = "none"
  /\ ledger' = Forget(ledger, aws, st, FALSE, asked)
  /\ UNCHANGED <<aws, st, next>>

\* A successful deploy whose template dropped the logical id.
Drop == \E asked \in BOOLEAN :
  /\ Deploy /\ declared' = FALSE /\ result' = "none"
  /\ aws' = aws \ {st} /\ st' = 0
  /\ ledger' = Forget(ledger, aws', 0, st # 0, asked)
  /\ UNCHANGED next

\* `cdkd rollback` of the deploy that made the recorded resource.
Rollback == \E asked \in BOOLEAN :
  /\ result = "none" /\ st # 0 /\ ledger # {}
  /\ aws' = aws \ {st} /\ st' = 0
  /\ ledger' = IF SettleBy = "aws" THEN Forget(ledger, aws', 0, TRUE, asked) ELSE {}
  /\ UNCHANGED <<declared, result, next, deploys>>

\* `app`: the destroy has a template that declares the logical id
\* (`cdkd state destroy` has none).  The record it names the id with has a
\* policy too.
Destroy == \E app \in {declared, FALSE} :
  /\ result = "none" /\ (st # 0 \/ ledger # {})
  /\ st' = 0
  /\ LET left == aws \ {st}
         policy == app \/ st # 0
         kept == {t \in ledger \ {st} :
                    IF t \in left THEN ~policy ELSE ~policy /\ ~FindUndeclared}
     IN /\ aws' = left \ (ledger \ kept)
        /\ ledger' = kept
        /\ result' = IF kept = {} THEN "destroyed" ELSE "kept"
  /\ UNCHANGED <<declared, next, deploys>>

\* The same, when AWS refuses the lookups.
DestroyRefused ==
  /\ result = "none" /\ ledger \ {st} # {}
  /\ st' = 0 /\ aws' = aws \ {st}
  /\ IF KeepRefused \/ st = 0
       THEN ledger' = ledger \ {st} /\ result' = "refused"
       ELSE ledger' = {} /\ result' = "destroyed"
  /\ UNCHANGED <<declared, next, deploys>>

Again ==
  /\ result \in {"kept", "refused"} /\ result' = "none"
  /\ UNCHANGED <<aws, st, ledger, declared, next, deploys>>

Next == Send \/ Unchanged \/ Drop \/ Rollback \/ Destroy \/ DestroyRefused \/ Again

TypeOK ==
  /\ aws \subseteq 1..MaxDeploys /\ st \in 0..MaxDeploys /\ ledger \subseteq 1..MaxDeploys
  /\ declared \in BOOLEAN /\ result \in {"none", "kept", "refused", "destroyed"}
  /\ next \in 1..(MaxDeploys + 1) /\ deploys \in 0..MaxDeploys

\* Every live resource is named by the record or by the ledger.
NoUntracked == \A p \in aws : p = st \/ p \in ledger
\* A destroy that AWS answered keeps its record only while something is left in AWS.
KeptMeansLeft == result = "kept" => aws # {}
=============================================================================
