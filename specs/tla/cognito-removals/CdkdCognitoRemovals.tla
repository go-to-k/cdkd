------------------------- MODULE CdkdCognitoRemovals -------------------------
(* One Cloud Control update to an AWS::Cognito::UserPool. Its three code
   verification text fields each have a nested and a legacy spelling. A
   read-back may show both, and the handler can preserve text through the
   spelling the patch left behind (#8325). Removing WebAuthnUserVerification
   alone must keep the live setting, as CloudFormation does (#8326).

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/provisioning/cloud-control/update.ts
     src/provisioning/cc-cognito-removals.ts
     src/provisioning/cc-top-level-removals.ts
     src/provisioning/cc-top-level-removals-batch-8.ts

   Code map:
     Update       Forward deploy, rollback replay, and drift revert all
                  apply the same Cloud Control patch. The caller chooses
                  the previous/desired pair; replay may read the live
                  model. Cloud Control generates operations from that
                  pair (cloud-control/update.ts:257).
     TextPatch    Before #8325, removes only the paths the previous side
                  names. ClearAliases adds both paths for a removed text
                  field when neither is declared on the desired side.
     VerificationPatch  Before #8326, removes the verification setting
                  when omitted. KeepLastVerification keeps it if the
                  desired side has no remaining MFA factor setting
                  (cc-top-level-removals.ts:764,
                  cc-top-level-removals-batch-8.ts:146).

   ASSUMPTIONS: model an accepted patch, its immediate read-back, and one
   update per execution. Each initial custom text can be read back through
   both spellings even when the previous side names only one. Unrelated
   leaves and the three logical text fields are independently writable.
   TextPatch treats edits to a nested object as edits to its leaves.
   The finite aliases, replacement values and MFA bags represent the
   measured cases; errors and routing decisions are outside this model. *)

CONSTANTS ClearAliases, KeepLastVerification

VARIABLES done, last

Modes == {"forward", "rollback", "drift"}
TextFields == {"EmailMessage", "EmailSubject", "SmsMessage"}
Spellings == {"nested", "legacy"}
Siblings == {<<"DefaultEmailOption", "nested">>,
             <<"EmailMessageByLink", "nested">>,
             <<"EmailSubjectByLink", "nested">>}
TextPaths == (TextFields \X Spellings) \cup Siblings

TextChange(prior, desired, value) ==
  [prior |-> prior, desired |-> desired, value |-> value]

TextChanges ==
  {TextChange({}, {}, "unset"), TextChange(Spellings, {}, "unset")}
  \cup UNION {{TextChange({s}, {}, "unset"),
               TextChange({}, {s}, "new"),
               TextChange({s}, {s}, "old"),
               TextChange({s}, {s}, "new"),
               TextChange({s}, Spellings \ {s}, "new")} : s \in Spellings}

VerificationChanges ==
  {[prior |-> "required", desired |-> "unset"],
   [prior |-> "required", desired |-> "preferred"],
   [prior |-> "required", desired |-> "required"],
   [prior |-> "unset", desired |-> "required"],
   [prior |-> "unset", desired |-> "unset"]}

MfaInputs == {"none", "MfaConfiguration=OFF", "SmsAuthenticationMessage",
              "Tags", "EnabledMfas=[]", "EnabledMfas=[SMS_MFA]",
              "WebAuthnRelyingPartyID", "WebAuthnFactorConfiguration"}

HasFactor(mfa) ==
  mfa \in {"EnabledMfas=[]", "EnabledMfas=[SMS_MFA]",
           "WebAuthnRelyingPartyID", "WebAuthnFactorConfiguration"}

ReadText(text) ==
  [path \in TextPaths |->
    IF path \in Siblings THEN "sibling"
    ELSE IF text[path[1]].prior # {} THEN "old" ELSE "unset"]

RemovedSpellings(change) ==
  IF ClearAliases /\ change.prior # {} /\ change.desired = {}
  THEN Spellings
  ELSE change.prior \ change.desired

TextPatch(text) ==
  [removals |-> UNION {{<<field, spelling>> : spelling \in RemovedSpellings(text[field])}
                       : field \in TextFields},
   writes |-> {path \in TextFields \X Spellings :
                /\ path[2] \in text[path[1]].desired
                /\ (path[2] \notin text[path[1]].prior \/ text[path[1]].value # "old")}]

ApplyText(text) ==
  LET before == ReadText(text)
      patch == TextPatch(text)
  IN [path \in TextPaths |->
        IF path \in patch.writes THEN text[path[1]].value
        ELSE IF path \in patch.removals THEN "unset"
        ELSE before[path]]

VerificationPatch(change, mfa) ==
  IF change.prior = change.desired THEN "keep"
  ELSE IF KeepLastVerification /\ change.desired = "unset" /\ ~HasFactor(mfa)
       THEN "keep"
       ELSE change.desired

ApplyVerification(change, mfa) ==
  LET patch == VerificationPatch(change, mfa)
  IN IF patch = "keep" THEN change.prior ELSE patch

Init == /\ done = FALSE /\ last = <<>>

Update ==
  /\ ~done
  /\ done' = TRUE
  /\ \E mode \in Modes, text \in [TextFields -> TextChanges],
        verification \in VerificationChanges, mfa \in MfaInputs :
       last' = [mode |-> mode, text |-> text, verification |-> verification,
                mfa |-> mfa, textAfter |-> ApplyText(text),
                verificationAfter |-> ApplyVerification(verification, mfa)]

Spec == Init /\ [][Update]_<<done, last>>

NoStaleText ==
  IF ~done THEN TRUE
  ELSE \A field \in TextFields :
    last.text[field].prior # {} /\ last.text[field].desired = {} =>
      \A spelling \in Spellings : last.textAfter[<<field, spelling>>] = "unset"

NoSiblingLoss ==
  IF ~done THEN TRUE
  ELSE /\ \A path \in Siblings : last.textAfter[path] = "sibling"
       /\ \A field \in TextFields :
            /\ \A spelling \in last.text[field].desired :
                 last.textAfter[<<field, spelling>>] = last.text[field].value
            /\ (last.text[field].prior = last.text[field].desired /\
                last.text[field].value = "old") =>
                 \A spelling \in Spellings : last.textAfter[<<field, spelling>>] = "old"

VerificationParity ==
  IF ~done THEN TRUE
  ELSE CASE last.verification.desired # "unset" ->
              last.verificationAfter = last.verification.desired
         [] last.mfa \in {"none", "MfaConfiguration=OFF", "SmsAuthenticationMessage", "Tags"} ->
              last.verificationAfter = last.verification.prior
         [] OTHER -> last.verificationAfter = "unset"
=============================================================================
