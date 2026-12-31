------------------------- MODULE CdkdListEntryRemoval -------------------------
(* Taking an entry out of a write-only list on Cloud Control (#9761): the
   resources of a RAM share, the replica Regions of a payment key, the targets of
   a stack set, the tags of a Lex test alias or a canary replica.  The handler adds the entries it is sent and removes the ones the
   PREVIOUS model has beyond them; Cloud Control builds that model from its own
   read, which never holds the list, so it removes none and reports success.  cdkd
   removes them with the service's own call after the update.

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/provisioning/cloud-control/list-entry-removals.ts
     src/provisioning/cloud-control/stack-set-instances.ts
     src/deployment/resent-updates.ts
     src/cli/commands/drift/revert-apply.ts

   Code map:
     Known      list-entry-removals.ts#sentEntries.  Evidence = "all" is the
                code: the record and, while a failed update left the list
                unsettled, what each failed one sent
                (resent-updates.ts#sentByFailedUpdates).  "recorded" leaves the
                failed ones out; "none" is no step at all.
     Update     one deploy, or a rollback, to template t: it succeeds, fails before
                the handler, after it, or after the step.
     DriftRevert  `cdkd drift --revert` of another property: it sends the record
                and is not told what a failed update sent.  MarkKept is the
                code (revert-apply.ts#applyRevertUpdateInScope keeps the mark
                of these lists); FALSE lets the revert settle it.
     ByHand     someone adds the foreign entry out of band.

   Abstraction: a set of entries stands for the list.  A late or partial removal
   is the step's own wait and a failed update. *)
EXTENDS Naturals

CONSTANTS Evidence, MarkKept, MaxSteps

VARIABLES live, rec, tried, unsettled, n

vars == <<live, rec, tried, unsettled, n>>

Own == {"a", "b", "c"}
Foreign == "x"

Init == rec \in SUBSET Own /\ live = rec /\ tried = {} /\ unsettled = FALSE /\ n = 0

Known == CASE Evidence = "none"     -> {}
           [] Evidence = "recorded" -> rec
           [] Evidence = "all"      -> rec \cup tried

Added(t) == live \cup t
Landed(t) == Added(t) \ (Known \ t)

Succeeds(t) == live' = Landed(t) /\ rec' = t /\ tried' = {} /\ unsettled' = FALSE

Fails(t) == /\ live' \in {live, Added(t), Landed(t)}
            /\ tried' = tried \cup t /\ unsettled' = TRUE /\ UNCHANGED rec

\* A template equal to the record is sent again only over a failed update.
Update(t) == (t # rec \/ unsettled) /\ (Succeeds(t) \/ Fails(t))

DriftRevert == /\ live' = live \cup rec
               /\ unsettled' = (unsettled /\ MarkKept) /\ UNCHANGED <<rec, tried>>

ByHand == live' = live \cup {Foreign} /\ UNCHANGED <<rec, tried, unsettled>>

Next == n < MaxSteps /\ n' = n + 1 /\ (ByHand \/ DriftRevert \/ \E t \in SUBSET Own : Update(t))

Spec == Init /\ [][Next]_vars

TypeOK == /\ live \subseteq Own \cup {Foreign} /\ rec \subseteq Own
          /\ tried \subseteq Own /\ unsettled \in BOOLEAN /\ n \in 0..MaxSteps

(* While no failed update is owed, AWS holds what the template declares, and
   beyond it only what this stack never sent. *)
SuccessIsDeployed == ~unsettled => live \cap Own = rec

(* An entry this stack never sent is never taken out. *)
StaysForeign == Foreign \in live => Foreign \in (live')
KeepsForeign == [][StaysForeign]_vars
=============================================================================
