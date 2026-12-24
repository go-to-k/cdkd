-------------------------- MODULE CdkdLedgerEntry --------------------------
(* The create-token ledger entry of ONE logical id, from the create that
   writes it to the command that lets go of it (go-to-k/cdkd#9145).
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
               the one the same token made
     Forget    create-token-holders.ts#forgetSettledCreates after a success,
               create-token-holders.ts#letGoTakenBackCreates after a rollback
     Destroy   ledger-only-creates.ts#ledgerOnlyCreatesKeepRecord
   SettleBy: "record"  an entry goes when the final record names its logical
                       id, or a rollback took the id back (main before #9145)
             "id"      as "aws", and also when the deploy deleted the id's
                       resource, unasked whether the token made that one
             "aws"     when nothing its token made is left outside the record
   FindUndeclared: a destroy looks an entry up that no template declares
     (the entry's type, or every token type for an older entry).
   Not modelled: a lookup AWS refuses, and an FSx file system another stack
   made meanwhile: both keep the entry (unit-pinned:
   ledger-entry-settle-9145.test.ts). *)
EXTENDS Naturals

CONSTANTS SettleBy, FindUndeclared, MaxDeploys

VARIABLES aws,      \* live resources; a resource is named by the token that made it
          st,       \* the one the state record names, or 0
          entry,    \* the token the ledger names, or 0
          declared, \* the last template declares the logical id
          result, next, deploys

vars == <<aws, st, entry, declared, result, next, deploys>>

Init ==
  /\ aws = {} /\ st = 0 /\ entry = 0 /\ declared = FALSE
  /\ result = "none" /\ next = 1 /\ deploys = 0

\* The entry after a command that ended with `live` in AWS and `rec` recorded;
\* `gone`: the command deleted the logical id's resource.
Forget(e, live, rec, gone) ==
  CASE SettleBy = "record" -> IF rec # 0 THEN 0 ELSE e
    [] SettleBy = "id"     -> IF ~gone /\ e \in live \ {rec} THEN e ELSE 0
    [] SettleBy = "aws"    -> IF e \in live \ {rec} THEN e ELSE 0

Deploy == result # "destroyed" /\ deploys < MaxDeploys /\ deploys' = deploys + 1

\* The same create sent again gets what the killed one made.
Token == IF entry \in aws \ {st} THEN entry ELSE next

Send ==
  /\ Deploy /\ declared' = TRUE /\ result' = "none"
  /\ next' = IF Token = next THEN next + 1 ELSE next
  /\ entry' \in {0, Token}
  /\ \/ entry' = Token /\ aws' = aws \cup {Token} /\ st' = st       \* killed
     \/ entry' = Token /\ aws' = aws \cup {Token} /\ st = 0 /\ st' = Token \* failed later, kept
     \/ entry' = Token /\ aws' = aws \ {Token} /\ st' = st          \* failed and rolled back
     \/ entry' = 0 /\ aws' = (aws \cup {Token}) \ {st} /\ st' = Token \* succeeded

\* A successful deploy that sends no create for the logical id.
Unchanged ==
  /\ Deploy /\ st # 0 /\ declared' = TRUE /\ result' = "none"
  /\ entry' = Forget(entry, aws, st, FALSE)
  /\ UNCHANGED <<aws, st, next>>

\* A successful deploy whose template dropped the logical id.
Drop ==
  /\ Deploy /\ declared' = FALSE /\ result' = "none"
  /\ aws' = aws \ {st} /\ st' = 0
  /\ entry' = Forget(entry, aws', 0, st # 0)
  /\ UNCHANGED next

\* `cdkd rollback` of the deploy that made the recorded resource.
Rollback ==
  /\ result = "none" /\ st # 0 /\ entry # 0
  /\ aws' = aws \ {st} /\ st' = 0
  /\ entry' = IF SettleBy = "aws" THEN Forget(entry, aws', 0, TRUE) ELSE 0
  /\ UNCHANGED <<declared, result, next, deploys>>

\* `app`: the destroy has a template that declares the logical id
\* (`cdkd state destroy` has none).
Destroy == \E app \in {declared, FALSE} :
  /\ result = "none" /\ (st # 0 \/ entry # 0)
  /\ st' = 0
  /\ LET left == aws \ {st}
         held == entry \in left
     IN IF entry = 0 \/ entry = st \/ (~held /\ (app \/ FindUndeclared)) \/ (held /\ app)
          THEN aws' = left \ {entry} /\ entry' = 0 /\ result' = "destroyed"
          ELSE aws' = left /\ entry' = entry /\ result' = "kept"
  /\ UNCHANGED <<declared, next, deploys>>

Again == result = "kept" /\ result' = "none" /\ UNCHANGED <<aws, st, entry, declared, next, deploys>>

Next == Send \/ Unchanged \/ Drop \/ Rollback \/ Destroy \/ Again

TypeOK ==
  /\ aws \subseteq 1..MaxDeploys /\ st \in 0..MaxDeploys /\ entry \in 0..MaxDeploys
  /\ declared \in BOOLEAN /\ result \in {"none", "kept", "destroyed"}
  /\ next \in 1..(MaxDeploys + 1) /\ deploys \in 0..MaxDeploys

\* Every live resource is named by the record or by the ledger.
NoUntracked == \A p \in aws : p = st \/ p = entry
\* A destroy keeps its record only while something is left in AWS.
KeptMeansLeft == result = "kept" => aws # {}
=============================================================================
