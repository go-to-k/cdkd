------------------------- MODULE CdkdCognitoRemovals -------------------------
(* Cloud Control updates to an AWS::Cognito::UserPool. Its three code
   verification text fields each have a nested and a legacy spelling. A
   read-back may show both, and the handler can preserve text through the
   spelling the patch left behind (#8325); where the two differ, it takes
   the nested one (#9692). Removing WebAuthnUserVerification
   alone must keep the live setting, as CloudFormation does (#8326).

   Cited files (the tla-sync gate in .markgate.yml covers each):
     src/provisioning/cloud-control/update.ts
     src/provisioning/cc-cognito-removals.ts
     src/provisioning/cc-mirrored-values.ts
     src/provisioning/cc-top-level-removals.ts
     src/provisioning/cc-top-level-removals-batch-8.ts
     src/deployment/rollback-executor/replay-revert.ts
     src/deployment/rollback-executor/replay-failed.ts

   Code map:
     Update       Forward deploy, rollback replay, and drift revert all
                  apply the same Cloud Control patch. The caller chooses
                  the previous/desired pair; replay may read the live
                  model. Cloud Control generates operations from that
                  pair (cloud-control/update.ts#applyUpdateInIdLogScope).
     TextPatch    Before #8325, removes only the paths the previous side
                  names. ClearAliases adds both paths for a removed text
                  field when neither is declared on the desired side
                  (cc-cognito-removals.ts#withCognitoRemovals).
     DropOldCopy  Before #9692, a changed legacy text lost to the old
                  nested copy, which the template does not declare. The
                  patch now removes that copy
                  (cc-mirrored-values.ts#withMirroredCopiesRemoved).
     VerificationPatch  Before #8326, removes the verification setting
                  when omitted. KeepLastVerification keeps it if the
                  desired side has no remaining MFA factor setting
                  (cc-top-level-removals.ts#ccKeptRemovalKeysToOmit,
                  cc-top-level-removals-batch-8.ts#CC_TOP_LEVEL_REMOVALS_BATCH_8).
     CaptureTags  A tag update observes the live verification setting,
                  including a value set outside the stack.
     AddFactor    After the declaration was removed, adding
                  WebAuthnFactorConfiguration: SINGLE_FACTOR clears the
                  omitted setting when the live value still agrees with
                  the earlier confirmed observation
                  (cc-cognito-removals.ts#withCognitoRemovals).
     Replay       Restore the saved setting when the live value still
                  matches the effect of the failed update: unset after
                  adding the factor, or the explicitly written value
                  (cc-cognito-removals.ts#restoreCognitoVerification). A factor added by the
                  update remains an addition if replay copied it into
                  the restored bag (replay-revert.ts#replayRevert, replay-failed.ts#replayFailedOperationsUnbound).

   ASSUMPTIONS: model an accepted patch and its immediate read-back. The
   single-update cases and the retained-verification sequence are separate
   executions. Each initial custom text can be read back through
   both spellings even when the previous side names only one. Unrelated
   leaves and the three logical text fields are independently writable.
   TextPatch treats edits to a nested object as edits to its leaves.
   The finite aliases, replacement values and MFA bags represent the
   measured cases. The failed update arm models a write that reached AWS
   before failure; other errors and routing decisions are outside this
   model. *)

CONSTANTS ClearAliases, DropOldCopy, KeepLastVerification, CheckCopiedFactor

VARIABLES done, last, sequence

vars == <<done, last, sequence>>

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
  ELSE (change.prior \ change.desired)
       \cup (IF DropOldCopy /\ change.desired = {"legacy"} /\ change.value = "new"
             THEN {"nested"} ELSE {})

TextPatch(text) ==
  [removals |-> UNION {{<<field, spelling>> : spelling \in RemovedSpellings(text[field])}
                       : field \in TextFields},
   writes |-> {path \in TextFields \X Spellings :
                /\ path[2] \in text[path[1]].desired
                /\ (path[2] \notin text[path[1]].prior \/ text[path[1]].value # "old")}]

ApplyText(text) ==
  LET before == ReadText(text)
      patch == TextPatch(text)
      \* The handler takes the nested text, so an old one left there undoes a legacy write.
      loses(field) == /\ <<field, "nested">> \notin patch.writes \cup patch.removals
                      /\ before[<<field, "nested">>] = "old"
  IN [path \in TextPaths |->
        IF path \in patch.writes /\ path[2] = "legacy" /\ loses(path[1]) THEN "old"
        ELSE IF path \in patch.writes THEN text[path[1]].value
        ELSE IF path \in patch.removals THEN "unset"
        ELSE before[path]]

ValidVerification(value) == value \in {"required", "preferred"}

VerificationPatch(change, mfa, live, observed) ==
  IF KeepLastVerification /\ change.prior = "unset" /\ change.desired = "unset"
     /\ HasFactor(mfa) /\ ValidVerification(observed) /\ live = observed
  THEN "unset"
  ELSE IF change.prior = change.desired THEN "keep"
  ELSE IF KeepLastVerification /\ change.desired = "unset" /\ ~HasFactor(mfa)
       THEN "keep"
       ELSE change.desired

ApplyVerification(change, mfa, live, observed) ==
  LET patch == VerificationPatch(change, mfa, live, observed)
  IN IF patch = "keep" THEN live ELSE patch

Init ==
  /\ done = FALSE /\ last = <<>>
  /\ sequence = [stage |-> "declared", live |-> "required",
                 saved |-> "unset", capture |-> "missing", before |-> "unset"]

Update ==
  /\ ~done
  /\ sequence.stage = "declared"
  /\ done' = TRUE
  /\ UNCHANGED sequence
  /\ \E mode \in Modes, text \in [TextFields -> TextChanges],
        verification \in VerificationChanges, mfa \in MfaInputs :
       last' = [mode |-> mode, text |-> text, verification |-> verification,
                mfa |-> mfa, textAfter |-> ApplyText(text),
                verificationAfter |-> ApplyVerification(verification, mfa,
                                                        verification.prior, "unset")]

DropDeclaration ==
  /\ sequence.stage = "declared"
  /\ \E capture \in {"confirmed", "missing", "malformed"} :
       LET change == [prior |-> "required", desired |-> "unset"]
           result == ApplyVerification(change, "none", sequence.live, "unset")
           saved == CASE capture = "confirmed" -> result
                      [] capture = "malformed" -> "unusable"
                      [] OTHER -> "unset"
       IN sequence' = [sequence EXCEPT !.stage = "retained", !.live = result,
                                       !.capture = capture, !.saved = saved]

ExternalWrite ==
  /\ sequence.stage \in {"retained", "external", "recaptured"}
  /\ \E live \in {"required", "preferred", "unset"} :
       sequence' = [sequence EXCEPT !.stage = "external", !.live = live]

CaptureTags ==
  /\ sequence.stage = "external"
  /\ sequence.live = "required"
  /\ sequence' = [sequence EXCEPT !.stage = "recaptured", !.capture = "confirmed",
                                  !.saved = sequence.live]

AddFactor ==
  /\ sequence.stage \in {"retained", "external", "recaptured"}
  /\ LET change == [prior |-> "unset", desired |-> "unset"]
         result == ApplyVerification(change, "WebAuthnFactorConfiguration",
                                     sequence.live, sequence.saved)
     IN sequence' = [sequence EXCEPT !.stage = "factor-added", !.live = result,
                                     !.before = sequence.live]

FailedUpdate ==
  /\ sequence.stage \in {"retained", "external", "recaptured"}
  /\ LET change == [prior |-> "unset", desired |-> "preferred"]
         result == ApplyVerification(change, "none", sequence.live, sequence.saved)
     IN sequence' = [sequence EXCEPT !.stage = "failed", !.live = result]

ObserveForReplay ==
  /\ sequence.stage \in {"factor-added", "failed"}
  \* The rollback read may see the effect of the failed write or a later external value.
  /\ \E live \in {"required", "preferred", "unset"} :
       LET stage == IF sequence.stage = "factor-added" THEN "factor-failed" ELSE "value-failed"
       IN sequence' = [sequence EXCEPT !.stage = stage, !.live = live]

RevertWithMethods ==
  \* Both bags now include EnabledMfas. Either a completed update introduced
  \* the methods and rollback copied them, or only a tag changed. The saved
  \* setting can have been cleared by the factor update or externally.
  /\ sequence.stage = "retained" /\ sequence.capture = "confirmed"
  /\ \E copied \in BOOLEAN, live \in {"unset", "preferred", "required"} :
       LET stage == IF copied THEN "copied" ELSE "tags-only"
       IN sequence' = [sequence EXCEPT !.stage = stage, !.live = live]

Replay ==
  /\ sequence.stage \in {"factor-failed", "value-failed", "copied", "tags-only"}
  /\ LET factor == sequence.stage # "value-failed"
         expected == IF factor THEN "unset" ELSE "preferred"
         unchanged == sequence.stage = "tags-only"
         stage == IF unchanged THEN "tags-replayed"
                  ELSE IF factor THEN "factor-replayed" ELSE "value-replayed"
         change == [prior |-> expected, desired |-> sequence.saved]
         result == IF KeepLastVerification /\ ValidVerification(sequence.saved)
                      /\ (~CheckCopiedFactor \/ ~unchanged)
                      /\ sequence.live = expected
                   THEN ApplyVerification(change, "none", sequence.live, "unset")
                   ELSE sequence.live
     IN sequence' = [sequence EXCEPT !.stage = stage, !.live = result,
                                     !.before = sequence.live]

RetainedVerification ==
  /\ ~done
  /\ (DropDeclaration \/ ExternalWrite \/ CaptureTags \/ AddFactor \/ FailedUpdate
      \/ ObserveForReplay \/ RevertWithMethods \/ Replay)
  /\ UNCHANGED <<done, last>>

Next == Update \/ RetainedVerification

Spec == Init /\ [][Next]_vars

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

SingleUpdateParity ==
  IF ~done THEN TRUE
  ELSE CASE last.verification.desired # "unset" ->
              last.verificationAfter = last.verification.desired
         [] last.mfa \in {"none", "MfaConfiguration=OFF", "SmsAuthenticationMessage", "Tags"} ->
              last.verificationAfter = last.verification.prior
         [] OTHER -> last.verificationAfter = "unset"

NoUnrelatedRestore ==
  sequence.stage = "tags-replayed" => sequence.live = sequence.before

VerificationParity ==
  /\ SingleUpdateParity
  /\ (sequence.capture = "confirmed" => sequence.saved = "required")
  /\ CASE sequence.stage = "retained" -> sequence.live = "required"
       [] sequence.stage = "recaptured" ->
            sequence.capture = "confirmed" /\ sequence.saved = "required"
       [] sequence.stage = "factor-added" ->
            IF sequence.before = "required" /\ sequence.capture = "confirmed"
            THEN sequence.live = "unset"
            ELSE sequence.live = sequence.before
       [] sequence.stage = "failed" -> sequence.live = "preferred"
       [] sequence.stage = "factor-replayed" ->
            IF sequence.before = "unset" /\ sequence.capture = "confirmed"
            THEN sequence.live = "required"
            ELSE sequence.live = sequence.before
       [] sequence.stage = "value-replayed" ->
            IF sequence.before = "preferred" /\ sequence.capture = "confirmed"
            THEN sequence.live = "required"
            ELSE sequence.live = sequence.before
       [] OTHER -> TRUE
=============================================================================
