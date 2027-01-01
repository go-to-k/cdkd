------------------------- MODULE CdkdObservedRestore -------------------------
(* The observed-snapshot lifecycle the keep-on-removal fixes rely on
   (#7509, #7513, #7519-#7522, #7534, #7541, #7543, #7545): a template that
   REMOVES a keep-on-removal property sends nothing (CloudFormation keeps the
   live value), so a record without the property says nothing about what AWS
   holds, and the two callers that must still converge it read a recorded AWS
   reading instead -- a rollback revert the RESTORED record's
   `observedProperties`, a retry of an unsettled key the CURRENT record's.
   Whether that reading is the value AWS held before the failed deploy depends
   on when `observedProperties` is written, kept and read across sequences of
   deploys; this model checks every short sequence.  #7507 (a blind rollback
   reset after a kept removal) and #7545's first design (a blind 24 for an
   unsettled retention) were both bugs of this class.

   Cited files (each short citation below resolves to one of these; the
   tla-sync gate in .markgate.yml covers every one):
     src/deployment/deploy-engine/create.ts
     src/deployment/deploy-engine/update-in-place.ts
     src/deployment/deploy-engine/update-in-place/unsettled-marks.ts
     src/deployment/deploy-engine/observed-capture.ts
     src/deployment/deploy-engine/deploy-flow.ts
     src/deployment/deploy-engine/execute/provision-node.ts
     src/deployment/deploy-engine/execute/rollback-after-failure.ts
     src/deployment/deploy-engine/execute/helpers.ts
     src/deployment/unsettled-convergence.ts
     src/deployment/rollback-executor/replay-revert.ts
     src/deployment/rollback-executor/replay-failed.ts
     src/deployment/rollback-executor/replay-observed-refresh.ts
     src/deployment/rollback-executor/replay-revert-unapplied.ts
     src/cli/commands/rollback/replay.ts
     src/provisioning/providers/fsx-filesystem/update.ts
     src/provisioning/providers/s3-bucket/accelerate-restore.ts
     src/provisioning/providers/s3-bucket/apply-diffs.ts
     src/provisioning/providers/kinesis/retention-restore.ts
     src/provisioning/providers/kinesis/update.ts
     src/provisioning/providers/ecs/cluster-rollback-restore.ts
     src/provisioning/providers/ecs/service-removal-keep.ts
     src/provisioning/providers/stepfunctions/removal-restore.ts
     src/provisioning/providers/stepfunctions/update.ts
     src/provisioning/providers/lambda-event-invoke-config-restore.ts
     src/provisioning/providers/lambda-event-invoke-config-provider.ts
     src/provisioning/providers/lambda-eventsource/kms-restore.ts
     src/provisioning/providers/iam-user-group/path-restore.ts
     src/provisioning/providers/iam-user-group/login-profile-restore.ts
     src/provisioning/providers/ec2-vpc-endpoint/private-dns-restore.ts
     src/provisioning/providers/ec2-vpc-endpoint-provider.ts
     src/provisioning/providers/apigateway/removal-restore.ts
     src/provisioning/providers/apigateway/rest-api-held-binary-types.ts
     src/provisioning/providers/appconfig-environment-restore.ts
     src/provisioning/providers/appconfig-environment-provider.ts
     src/provisioning/providers/pipes/removal-restore.ts
     src/provisioning/providers/pipes/key-referent-detach.ts
     src/provisioning/providers/dynamodb-globaltable/billing-removal.ts
     src/provisioning/cloud-control/update.ts
     src/provisioning/cc-kept-removal-revert.ts

   ONE resource, ONE keep-on-removal property P.  Values Vals, AWS's default
   Default (Kinesis 24 h, acceleration off, no cluster setting, IAM path /,
   no forced password reset).
   The record is rec = [decl, obs, uns]: the template's declared value (None
   = the template omits P), the `observedProperties` reading (None = no
   snapshot) and whether P is in `unsettledProperties`.

   CODE MAP (main):
     CREATE   Init.  The create's capture (create.ts#provisionCreate) is drained on the
              success path (deploy-flow.ts#doDeployWithPrefetch, observed-capture.ts#drainObservedCaptures),
              so the record's snapshot is what AWS holds.
     Deploy   one `cdkd deploy` with template t.  The journal's previousState
              is the record at deploy start (provision-node.ts#provisionCreateUpdateNode).
       NO_CHANGE  t = rec.decl, P settled, nothing else changed: no update.
              A record with no snapshot is refreshed at deploy start
              (deploy-flow.ts#doDeployWithPrefetch, observed-capture.ts#kickOffAutoRefreshObservedProperties) and drained on
              success only.
       UPDATE  (update-in-place.ts#updateInPlace) the provider's write of P:
          - t declared, P settled: send t unless it equals the previous side,
            which is the RECORD's value, or AWS's live value when the record
            omits P (kinesis/update.ts#update, readLiveRetentionHours, #7563;
            ec2-vpc-endpoint-provider.ts#update; S3 diffs record vs
            template, apply-diffs.ts#applySubConfigDiffs).
            LiveReadOnAbsent = FALSE: main before #7568, an absent record
            value read as Default.
          - t declared, P unsettled: the previous side is what AWS holds now
            (unsettled-convergence.ts#settleUnsettledPrevious,
            update-in-place.ts#updateInPlace), so t is sent unless AWS holds it.
          - t omits P, P settled: a template removal sends NOTHING
            (apply-diffs.ts#applySubConfigDiffs, kinesis/update.ts#update, retention-restore.ts#absentRetentionTarget,
            lambda-event-invoke-config-provider.ts#update -- with another
            change, the merging Update omits P (#update) --, kms-restore.ts#removedKmsKeyArn,
            private-dns-restore.ts#restoredPrivateDns, apigateway/removal-restore.ts#withKeptRemovals
            (a canary override key, #withKeptOverrides; an AccessLogSetting member
            the block keeps, #withKeptAccessLogMembers, #7943; a MethodSettings member,
            shared.ts's keepDroppedFields), rest-api-held-binary-types.ts#binaryMediaTypesHeldAcrossPut
            (a RestApi binary media type the definition drops: AWS's own list,
            put back after the overwrite put),
            appconfig-environment-restore.ts#descriptionToSend, a revert's snapshot handed
            only under replayingState, appconfig-environment-provider.ts#update
            -- P diffs as unchanged; a reference whose referent this deploy
            deletes, apigateway/removal-restore.ts#withKeptRemovals (or one kept by
            an earlier deploy, #keptReferentDetachOps, and on the
            referent's refused delete, stage-referent-detach.ts, which also
            drops P from a capture still pending, dropPendingObservedKey in
            stack-records-scope.ts, #7784), is detached instead: the model
            has no referent --,
            pipes/removal-restore.ts#withPipeKeptRemovals -- P leaves the diff; a KMS key
            this deploy deletes is detached, and one a later deploy
            deletes on the key's delete path, key-referent-detach.ts --,
            ecs/service-removal-keep.ts#withKeptServiceRemovals -- likewise for an ECS
            service's target group or Cloud Map service, one kept
            by an earlier deploy (#withoutRemovedReferents), and before the referent's delete,
            service-referent-detach.ts --).
            One value is outside the model: a DynamoDB global table's
            declared PAY_PER_REQUEST, whose removal (and a retry of it) sends
            the default PROVISIONED (billing-removal.ts#billingModeForAbsentDesired,
            #8877); a removed PROVISIONED sends nothing.  A revert of either
            is the arms below.
          - t omits P, P unsettled: a retry of cdkd's own unfinished change
            converges to the CURRENT record's snapshot
            (`currentRecordObservedProperties`, unsettled-marks.ts#unsettledObservedContext,
            update-in-place.ts#updateInPlace, retention-restore.ts#absentRetentionTarget,
            pipes/removal-restore.ts#withPipeKeptRemovals); no usable snapshot: send nothing
            and warn (retention-restore.ts#observedHours, pipes/removal-restore.ts#converge).
            BlindUnsettledReset = TRUE: #7545's first design, Default.
            (Unreached for the VPC endpoint's PrivateDnsEnabled, the AppConfig
            environment's Description and the ECS service's LoadBalancers /
            ServiceRegistries: their providers mark nothing unsettled.)
          A completed update REBUILDS the record with no snapshot
          (update-in-place.ts#updateInPlace) and kicks off a capture
          (update-in-place.ts#updateInPlace) that only the success path drains.  P stays
          unsettled only when it was, the template declares it and AWS does
          not show it yet (update-in-place.ts#updateInPlace, unsettled-convergence.ts#unsettledAfterUpdate;
          an undeclared name is proven unless the provider's removal verdict
          sees the read still holding it, unsettled-convergence.ts#keptAfterUpdate; a
          keep-on-removal property sends nothing and has none).
          (A Cloud Control update also marks a name its read-back showed
          unapplied, update-in-place.ts#updateInPlace; no provider here routes through
          Cloud Control, so that write is modelled in late-apply/.  The
          success drain likewise marks a declared P the update changed when
          its read still shows the previous snapshot, observed-capture.ts#drainObservedCaptures,
          #8610; here every update lands (A6), so it never fires: late-apply/.)
       outcomes
          ok        success: the capture is drained into the record
                    (deploy-flow.ts#doDeployWithPrefetch).
          failRb    R completed, a later resource fails, automatic rollback
                    (rollback-after-failure.ts#rollbackFailedDeploy) reverts R's completed op.
          failNoRb  R completed, a later resource fails, `--no-rollback`: the
                    rebuilt record is saved with NO snapshot (no drain,
                    rollback-after-failure.ts#rollbackFailedDeploy).  A `kill -9` after
                    R's record save and before the drain leaves the same state
                    and journal, so it is not a separate action.
          dlRb / dlNoRb  R's own update fails after its call was sent (the
                    deadline, #5380): AWS may or may not have applied it, P is
                    marked unsettled (kinesis/update.ts#update,
                    unsettled-marks.ts#unsettledMarkSinks) and the record KEEPS its snapshot
                    (the old record plus the marks, execute/helpers.ts#recordUnsettledMarks).
                    dlRb: the failed op is reverted (replay-failed.ts#replayFailedOperationsUnbound).
     Revert   (replay-revert.ts#replayRevert, replay-failed.ts#replayFailedOperationsUnbound): desired = the
              restored record (journal previousState), previous side = the
              failed record or the attempted bag (replay-failed.ts#replayFailedOperationsUnbound),
              `restoredObservedProperties` = the restored record's snapshot
              (replay-revert.ts#replayRevert, replay-failed.ts#replayFailedOperationsUnbound):
          - restored record declares P: send it (unless equal to the previous
            side; path-restore.ts#pathToSend, login-profile-restore.ts#passwordResetRequiredToSend).  A Step Functions logging block that
            declares no Level (#7712) declares OFF (Default) and sends it on a
            forward write, but its revert sends the restored snapshot when
            usable (restoredLevelLessLogging, stepfunctions/removal-restore.ts#configToSend,
            #restoredLevelLessLogging): a binary before #7712 sent nothing for that block, so
            such a record's live level is the kept old one, which the snapshot
            reads.  LevelLessPrefersSnapshot = TRUE; FALSE is the PR's first
            shape, the declared OFF.  AWS refusing that snapshot (a log group
            a later deploy removed; the model has no referent) resends the
            declared OFF and warns (stepfunctions/removal-restore.ts#withoutRestored), outside the
            model;
          - it omits P and the failed side neither declared nor left P
            unsettled: the failed deploy changed nothing, send nothing
            (retention-restore.ts#absentRetentionTarget, stepfunctions/removal-restore.ts#configToSend,
            lambda-event-invoke-config-restore.ts#restoredPutFields,
            path-restore.ts#pathToSend, login-profile-restore.ts#passwordResetRequiredToSend,
            private-dns-restore.ts#restoredPrivateDns,
            appconfig-environment-restore.ts#descriptionToSend,
            apigateway/removal-restore.ts#withKeptRemovals, pipes/removal-restore.ts#withPipeKeptRemovals,
            service-removal-keep.ts#withKeptServiceRemovals, billing-removal.ts#billingModeForAbsentDesired;
            kms-restore.ts is
            reached only when the failed side declared P; S3 diffs two
            absents to no call);
          - otherwise the snapshot's value (accelerate-restore.ts#restoredAccelerateConfiguration,
            retention-restore.ts#absentRetentionTarget, cluster-rollback-restore.ts#restoredClusterSettings,
            stepfunctions/removal-restore.ts#configToSend, lambda-event-invoke-config-restore.ts#restoredPutFields
            -- a full Put, where a field the snapshot lacks is AWS's unset
            default; onto a moved function the whole snapshot, #movedRevertPutFields --,
            kms-restore.ts#removedKmsKeyArn, where an absent key is the
            AWS-owned one, path-restore.ts#pathToSend, login-profile-restore.ts#passwordResetRequiredToSend,
            private-dns-restore.ts#restoredPrivateDns,
            which skips a snapshot equal to the failed side's declared value,
            what AWS already holds; appconfig-environment-restore.ts#descriptionToSend,
            which does the same, a snapshot lacking the key being AWS holding
            none (sent as ''); apigateway/removal-restore.ts#withKeptRemovals, #withKeptOverrides,
            #withKeptAccessLogMembers (an AccessLogSetting member: API Gateway takes no empty
            reset, and holds both members while the block stays, so a
            snapshot lacking one is unusable, not none: the warn arm below)
            and rest-api-held-binary-types.ts#restoredBinaryMediaTypes (never dropped by
            the failed side's declared list, and with no put compared with
            AWS's own list, #liveBinaryMediaTypesWithoutPut), where a key the snapshot
            lacks is AWS holding none and the update's reset arm runs (a
            MethodSettings member has no usable snapshot, the reader emitting
            only declared fields: kept and named,
            apigateway/removal-restore.ts#warnKeptMethodSettingFields); pipes/removal-restore.ts#withPipeKeptRemovals, #converge, where the
            read-back's '' / {} placeholders restore none;
            service-removal-keep.ts#withKeptServiceRemovals, the same, where
            readCurrentState emits `[]` for none; billing-removal.ts#billingModeForAbsentDesired,
            a DynamoDB global table's BillingMode); no usable snapshot: send
            nothing and warn
            (accelerate-restore.ts#restoredAccelerateConfiguration, retention-restore.ts#observedHours,
            cluster-rollback-restore.ts#restoredClusterSettings, stepfunctions/removal-restore.ts#configToSend,
            lambda-event-invoke-config-restore.ts#restoredPutFields and #movedRevertPutFields, kms-restore.ts#removedKmsKeyArn,
            path-restore.ts#pathToSend, login-profile-restore.ts#passwordResetRequiredToSend (a login
            profile the failed deploy DELETED is re-created at IAM's default
            there, outside the model), private-dns-restore.ts#restoredPrivateDns,
            appconfig-environment-restore.ts#descriptionToSend,
            apigateway/removal-restore.ts#withKeptRemovals, #withKeptOverrides and #withKeptAccessLogMembers,
            rest-api-held-binary-types.ts#binaryMediaTypesHeldAcrossPut, pipes/removal-restore.ts#converge,
            service-removal-keep.ts#withKeptServiceRemovals, billing-removal.ts#billingModeForAbsentDesired).
            AWS refusing a restored value (a log group, key or destination
            the restored deploy removed) resends without it and warns
            (stepfunctions/removal-restore.ts#withoutRestored,
            lambda-event-invoke-config-provider.ts#update, a disabled or
            pending-deletion key, pipes/removal-restore.ts#isUnusableKeyRefusal): the same
            send-nothing-and-warn arm.
            A Cloud Control property AWS cannot reset at all (#8039, a
            `refuse-cfn-fails` row) is outside the model: its revert keeps
            the forward record's value (a readback on `--revert-failed`),
            records it and warns, so no restored value is ever sent.  So is
            a refused write-only one (#8081, which Cloud Control never reads
            back): kept from the forward record the same way, while on
            `--revert-failed` it is only warned, never read nor sent.  So is
            an unmeasured block whose read-only member AWS holds (#8811,
            refused forward by #8797's plan check), proven by the forward
            record's read model or else one read-back: kept, its read model
            left to the post-revert refresh; on `--revert-failed` the
            read-back is the kept value, as for the other keeps, and the
            automatic rollback judges a block its own unsettled update
            added the same way.  A failed read-back refuses the op before
            the update (no value to keep, the removal certain to fail), as
            does an unsettled name only the convergence's read shows
            holding one.
            BlindRollbackReset = TRUE: main before #7513, Default.
          LegacyLevelLess = TRUE adds the record a binary before #7712 left
          for a level-less block: it declares Default yet AWS holds any value,
          its snapshot reads that value, and nothing marks it drifted.  Those
          configs model the Step Functions provider, whose every update sends
          the declared config (FwdSends), so the next update turns the kept
          level off.
          The restored record's snapshot is re-read after the revert, only
          when it has one (replay-observed-refresh.ts#withRefreshedObservedBaseline); P stays
          unsettled only if declared and not shown, or undeclared while the
          read still shows the forward value, not the snapshot
          (replay-revert.ts#replayRevert, #8464).
     ManualRollback  `cdkd rollback` after a `--no-rollback` failure replays
              the segment's completed op the same way; a plain `cdkd rollback`
              does not replay a failed op (rollback/replay.ts#runRollbackReplay passes the
              failed ops only under --revert-failed), so it is enabled only
              after failNoRb.
     Oob      an out-of-band change of the live value (drift).

   PROPERTIES (each a predicate on `ev`, the last step's evidence):
     RemovalKeepsLive          a template removal of a settled P leaves the
                               live value unchanged.
     DeclaredIsApplied         a completed update whose template declares P
                               leaves P at that value.
     RollbackRestoresPreDeploy after a completed rollback whose restored record
                               was settled and no out-of-band change happened
                               since its snapshot, P holds the value it held
                               before the failed deploy -- or, when the
                               restored record neither declares P nor has a
                               usable snapshot, the code promises only to keep
                               the live value (as the revert started from) and
                               warn.
     UnsettledRetryNeverInvents a step that converges an unsettled P (a retry
                               with P undeclared, or a rollback restoring an
                               unsettled record that omits P; a declared value
                               is the template's) either leaves the live value
                               as it is or sets the value AWS held before the
                               failed attempt that left P unsettled.

   FIXED (#7563, by #7568; K1.cfg holds, K1-prefix.cfg is the pre-fix
   witness with LiveReadOnAbsent = FALSE): kinesis/update.ts read an ABSENT
   previous side as AWS's default 24, which a template removal no longer
   makes true (#7545 keeps the live retention).  Declare 48, remove it (48
   kept, record omits it), declare 24: effectiveNew 24 = effectiveOld 24, no
   DecreaseStreamRetentionPeriod call, the stream kept 48 while the record
   said 24 -- DeclaredIsApplied.  The fix compares a declared value with the
   LIVE retention when the record omits it (one DescribeStreamSummary,
   kinesis/update.ts#update), as CloudFormation does (A/B: 48, removed, 24
   -> 24).  A rollback revert over a failed record that omits P and left it
   settled sends nothing (revertOverRemoval, kinesis/update.ts#update): the
   failed deploy removed P and sent nothing, so AWS holds the pre-deploy
   value; an unsettled P still converges, against the live value.  (S3
   diffs record vs template and sends.)  Kinesis DesiredShardLevelMetrics
   takes the same fix for a NON-EMPTY list over a record WITHOUT the list,
   but a declared [] there is CloudFormation's no-op and a list over a
   recorded one ([] included) is a plain diff that keeps an out-of-band
   metric (A/Bs, #7563), so that set-valued property is outside
   DeclaredIsApplied and not modelled.

   PARITY CONFIG (not a finding): K2.cfg checks RollbackRestoresPreDeployStrict
   (no warned exemption).  Create at w, remove P under --no-rollback while a
   later resource fails (the rebuilt record has no snapshot,
   update-in-place.ts#updateInPlace, and the failure save drains nothing,
   rollback-after-failure.ts#rollbackFailedDeploy), then declare v and fail with the automatic
   rollback: the restored record neither declares P nor has a snapshot, so the
   revert warns and v stays, not w.  CloudFormation rolls an UPDATE_FAILED
   stack's next failure back to the failed template, which omits P, and sends
   nothing either, so v stays there too; cdkd adds the warning.

   FIXED IN ITS PR (#7712; LL.cfg holds, LL-prefix.cfg is the witness with
   LevelLessPrefersSnapshot = FALSE): with LegacyLevelLess, the record a
   pre-#7712 binary left declares a level-less block (Default) while AWS kept
   level v.  A later deploy fails with the automatic rollback; a revert
   sending the declared OFF turns v off although the failed deploy was the
   one to change it -- RollbackRestoresPreDeploy.  Sending the restored
   snapshot puts v back.  Over a record the fixed binary wrote, the snapshot
   reads the declared value unless drifted, so the preference changes
   nothing there.

   FIXED IN ITS PR (#8765; RX.cfg holds, RX-prefix.cfg is the witness with
   SkipUnsentReadd = FALSE): a Cloud Control keep-on-removal property (an
   `omitRemoval` row of cc-top-level-removals.ts, which the forward update
   leaves out of its patch: cloud-control/update.ts#applyUpdateInIdLogScope) whose handler
   refuses ANY re-send of P once created (ImmutableReadd: an RDS instance's
   restore input DBClusterSnapshotIdentifier, "Resource is immutable").  A
   template can then only keep or remove P (a changed P is a replacement,
   the stateful guard's, outside the model).  Remove P while a later
   resource fails: the revert's desired side declares P, the failed side
   omits it, so the revert re-sent `add /P`; the handler refused it and the
   rollback failed -- RevertCompletes.  The fix (cc-kept-removal-revert.ts,
   called at cloud-control/update.ts#applyUpdateInIdLogScope) leaves P out of the revert when
   the failed side omits it and left it settled: its deploy sent nothing,
   AWS holds the pre-deploy value, the record is restored only.  It is the
   Kinesis skip (LiveReadOnAbsent) on the Cloud Control route.

   ASSUMPTION CONFIG (not a finding): L.cfg, Lag = TRUE.  A readback taken
   right after a write may still show the old value.  Counterexample: an
   unsettled P (a deadline left the attempted w applied, the record keeps v's
   snapshot), a retry declaring v succeeds but AWS does not show v yet, so P
   stays unsettled (update-in-place.ts#updateInPlace) while the drain installs the
   reading w as the snapshot; the next template removes P and the retry
   converges to w, the failed attempt's value.  The code keeps P unsettled
   exactly because that reading is unproven, yet installs it.  Kinesis reads
   after its own wait (waitForStreamActive, kinesis/update.ts#update), so on main
   the shape needs a provider with a snapshot-restore arm whose update returns
   before AWS shows the value; the config shows read-after-write is
   load-bearing.

   Assumptions:
     A1  One property; other properties only decide whether R's record is
         rebuilt (`touched`).  A NO_CHANGE resource in a failed deploy is not
         in the journal and is left alone.
     A2  A provider write applies atomically; the deadline outcome applies all
         or nothing.  The revert itself never fails (a failed rollback is not
         "completed" and is out of scope), except under ImmutableReadd below.
     A3  `cdkd rollback` replays one segment; a redeploy after a
         `--no-rollback` failure supersedes it (#7524's StampSuperseded).
     A4  An out-of-band change happens only between commands.
     A5  ECS's "a snapshot without the member = the unconfigured cluster"
         (cluster-rollback-restore.ts#restoredClusterSettings) is a snapshot holding Default.
     A6  A readback always reports P and AWS is never mid-change at the next
         deploy: the code also keeps a name unsettled when it is moving or the
         read fails (unsettled-convergence.ts#keptAfterUpdate), and refuses the update
         while it moves (unsettled-convergence.ts#settleUnsettledPrevious); neither writes P. *)
EXTENDS Naturals

CONSTANTS Vals, Default, MaxDeploys, MaxOob, DeclareDefault, Lag,
          BlindRollbackReset, BlindUnsettledReset, LiveReadOnAbsent,
          LegacyLevelLess, LevelLessPrefersSnapshot, ImmutableReadd, SkipUnsentReadd

None == "none"
Decl == IF DeclareDefault THEN Vals ELSE Vals \ {Default}
Tmpl == Decl \cup {None}
Rec(d, o, u) == [decl |-> d, obs |-> o, uns |-> u]
\* LiveReadOnAbsent = FALSE (main before #7568): an absent previous side reads
\* as AWS's default.  TRUE: the live value L (kinesis/update.ts#update).
EffOld(d, L) == IF d # None THEN d ELSE IF LiveReadOnAbsent THEN L ELSE Default

VARIABLES live, rec, phase, seg, n, oob, drift, preAttempt, ev
vars == <<live, rec, phase, seg, n, oob, drift, preAttempt, ev>>

Ev(k) == [k |-> k, t |-> None, unsBefore |-> FALSE, before |-> Default, mid |-> Default,
          fwdDone |-> FALSE, fwdWarned |-> FALSE, rb |-> FALSE, rbFrom |-> Default,
          after |-> Default, rbWarned |-> FALSE, prevUns |-> FALSE, prevDecl |-> None, drift |-> FALSE,
          preAttempt |-> None, rbRefused |-> FALSE]
NoSeg == [prev |-> Rec(None, None, FALSE), failedDecl |-> None, failedUns |-> FALSE,
          pre |-> Default, pa |-> None]

\* ------------------------------------------------- the provider's forward write
\* <<target, warned>>; target None = send nothing.
FwdTarget(t, r, L) ==
  IF t # None
  THEN <<t, FALSE>>
  ELSE IF ~r.uns THEN <<None, FALSE>>                  \* removal: nothing sent
  ELSE IF BlindUnsettledReset THEN <<Default, FALSE>>
  ELSE IF r.obs # None THEN <<r.obs, FALSE>>          \* currentRecordObservedProperties
  ELSE <<None, TRUE>>                                 \* no usable reading: warn
\* The previous side the provider compares the target with: the record's
\* value, or (P unsettled) what AWS holds now (update-in-place.ts#updateInPlace).
FwdOld(r, L) == IF r.uns THEN L ELSE EffOld(r.decl, L)
\* LegacyLevelLess configs model the Step Functions provider, whose update
\* sends every declared config with the definition (stepfunctions/update.ts#update), so a
\* declared value is sent even when the record already holds it.
FwdSends(t, r, L) ==
  LET x == FwdTarget(t, r, L)[1] IN x # None /\ (LegacyLevelLess \/ x # FwdOld(r, L))

\* ------------------------------------------------- the rollback revert
RevTarget(prev, failedDecl, u) ==
  \* stepfunctions/removal-restore.ts#configToSend: a level-less logging block (Default) prefers
  \* the restored snapshot when usable.
  IF prev.decl # None
  THEN IF LevelLessPrefersSnapshot /\ prev.decl = Default /\ prev.obs # None
       THEN <<prev.obs, FALSE>>
       ELSE <<prev.decl, FALSE>>
  ELSE IF failedDecl = None /\ ~u THEN <<None, FALSE>>  \* the failed deploy changed nothing
  ELSE IF BlindRollbackReset THEN <<Default, FALSE>>
  ELSE IF prev.obs # None THEN <<prev.obs, FALSE>>     \* restoredObservedProperties
  ELSE <<None, TRUE>>
\* Returns <<live after, warned, record after, refused>>.
Revert(prev, failedDecl, u, cur) ==
  LET x == RevTarget(prev, failedDecl, u)
      \* kinesis/update.ts#update (revertOverRemoval): the failed record omits P
      \* and left it settled, so its deploy sent nothing for P.
      \* cc-kept-removal-revert.ts (#8765): the same skip on Cloud Control.
      skip == (LiveReadOnAbsent \/ SkipUnsentReadd) /\ prev.decl # None /\ failedDecl = None /\ ~u
      sent == ~skip /\ x[1] # None /\ x[1] # EffOld(failedDecl, cur)
      \* ImmutableReadd: the handler refuses the re-send; the revert fails, AWS unchanged.
      refused == ImmutableReadd /\ sent
      after == IF sent /\ ~refused THEN x[1] ELSE cur
      \* unsettled-convergence.ts (#8464): an undeclared P stays unsettled
      \* while the read still shows the forward value and not the restored
      \* snapshot; any other read is proven by the call.
      uns == (u \/ prev.uns) /\
             IF prev.decl # None THEN after # prev.decl
             ELSE prev.obs # None /\ failedDecl # None /\ after = failedDecl
                  /\ after # prev.obs
      \* replay-revert-unapplied.ts#baselineAfterRevert (#8963): the revert sent
      \* nothing for a declared P, so its snapshot stays unless AWS holds the declared
      \* value.  An undeclared P takes the read, as after a deploy, unless the read
      \* still shows what only the failed deploy declared: then it keeps the snapshot
      \* (#leftoversIn, #9067).  No P here reaches that, as the revert sends prev.obs.
      untouched == prev.decl # None /\ failedDecl = prev.decl /\ ~u /\ after # prev.decl
  IN <<after, x[2],
       \* replay-observed-refresh.ts#withRefreshedObservedBaseline: re-read only a record that has a snapshot;
       \* an undeclared P kept unsettled keeps the restored snapshot's value
       \* (withUnprovenUnsettled, unsettled-convergence.ts, #8464).
       Rec(prev.decl,
           IF prev.obs = None THEN None
           ELSE IF (uns /\ prev.decl = None) \/ untouched THEN prev.obs ELSE after,
           uns), refused>>

\* A capture clears the out-of-band flag only when AWS holds what the record
\* declares: a reading of a drifted declared value keeps it (drift, which
\* CloudFormation does not repair on an unrelated update either).
Captured(r, l) == r.decl # None /\ r.decl # l
\* A rollback that sent nothing for a declared P keeps the snapshot (#8963), so a drift it
\* shows stays one.
RolledBack(r, rv) ==
  Captured(r, rv[1]) \/ (drift /\ ~rv[3].uns /\ rv[3].obs # None /\ rv[3].obs # rv[1])

\* ------------------------------------------------- spec
Init ==
  /\ \/ \E t \in Tmpl :
          /\ live = IF t = None THEN Default ELSE t
          /\ rec = Rec(t, live, FALSE)
     \* LegacyLevelLess: a pre-#7712 binary's level-less block kept the old level.
     \/ /\ LegacyLevelLess /\ Default \in Decl
        /\ live \in Vals
        /\ rec = Rec(Default, live, FALSE)
  /\ phase = "idle"
  /\ seg = NoSeg
  /\ n = 0
  /\ oob = 0
  /\ drift = FALSE
  /\ preAttempt = None
  /\ ev = Ev("init")

Outcomes == {"ok", "failRb", "failNoRb", "dlRb", "dlNoRb"}

Deploy(t, touched, out, applied, lagged) ==
  /\ n < MaxDeploys
  /\ n' = n + 1
  \* ImmutableReadd: a changed P is a replacement (outside the model).
  /\ ImmutableReadd => t \in {rec.decl, None}
  /\ phase' = IF out \in {"failNoRb", "dlNoRb"} THEN "noRb" ELSE "idle"
  /\ UNCHANGED oob
  /\ LET r == rec
         L == live
         changes == t # r.decl \/ r.uns \/ touched
         ft == FwdTarget(t, r, L)
         sends == FwdSends(t, r, L)
         mid == IF sends THEN ft[1] ELSE L
         base == [Ev("deploy") EXCEPT !.t = t, !.unsBefore = r.uns, !.before = L,
                                      !.drift = drift, !.preAttempt = preAttempt]
     IN
     IF ~changes
     THEN \* NO_CHANGE: only the deploy-start refresh of a record with no snapshot
          /\ applied = FALSE /\ lagged = FALSE /\ out \in {"ok", "failNoRb"}
          /\ live' = L
          /\ rec' = IF out = "ok" /\ r.obs = None THEN Rec(r.decl, L, FALSE) ELSE r
          /\ drift' = IF out = "ok" /\ r.obs = None THEN Captured(r, L) ELSE drift
          /\ preAttempt' = preAttempt
          /\ seg' = NoSeg
          /\ ev' = [base EXCEPT !.mid = L]
     ELSE IF out \in {"ok", "failRb", "failNoRb"}
     THEN \* R's update completed
          /\ applied = FALSE
          /\ lagged \in (IF Lag /\ sends THEN BOOLEAN ELSE {FALSE})
          /\ LET reading == IF lagged THEN L ELSE mid
                 stillUns == r.uns /\ t # None /\ reading # t
                 built == Rec(t, None, stillUns)              \* update-in-place.ts#updateInPlace
                 fwd == [base EXCEPT !.mid = mid, !.fwdDone = TRUE, !.fwdWarned = ft[2]]
             IN
             CASE out = "ok" ->
                    /\ live' = mid
                    /\ rec' = [built EXCEPT !.obs = reading]  \* deploy-flow.ts#doDeployWithPrefetch
                    /\ drift' = Captured(built, mid)
                    /\ preAttempt' = IF stillUns THEN preAttempt ELSE None
                    /\ seg' = NoSeg
                    /\ ev' = fwd
               [] out = "failNoRb" ->
                    /\ live' = mid
                    /\ rec' = built                          \* no drain
                    /\ UNCHANGED drift
                    /\ preAttempt' = IF stillUns THEN preAttempt ELSE None
                    /\ seg' = [prev |-> r, failedDecl |-> t, failedUns |-> stillUns, pre |-> L,
                                    pa |-> preAttempt]
                    /\ ev' = fwd
               [] out = "failRb" ->
                    LET rv == Revert(r, t, stillUns \/ r.uns, mid) IN
                    /\ live' = rv[1]
                    /\ rec' = rv[3]
                    /\ drift' = IF r.obs # None THEN RolledBack(r, rv) ELSE drift
                    /\ preAttempt' = IF rv[3].uns THEN preAttempt ELSE None
                    /\ seg' = NoSeg
                    /\ ev' = [fwd EXCEPT !.rb = TRUE, !.rbFrom = mid, !.after = rv[1],
                                         !.rbWarned = rv[2], !.rbRefused = rv[4], !.prevUns = r.uns,
                                         !.prevDecl = r.decl]
     ELSE \* dlRb / dlNoRb: R's own update was sent and failed at the deadline
          /\ sends
          /\ lagged = FALSE
          /\ LET L1 == IF applied THEN ft[1] ELSE L
                 pa == IF r.uns THEN preAttempt ELSE L
             IN
             IF out = "dlNoRb"
             THEN /\ live' = L1
                  /\ rec' = [r EXCEPT !.uns = TRUE]          \* keeps its snapshot
                  /\ UNCHANGED drift
                  /\ preAttempt' = pa
                  /\ seg' = NoSeg                            \* a plain rollback skips it
                  /\ ev' = [base EXCEPT !.mid = L1]
             ELSE \* replay-failed.ts#replayFailedOperationsUnbound: this run's marks (P), attempted bag t
                  LET rv == Revert(r, t, TRUE, L1) IN
                  /\ live' = rv[1]
                  /\ rec' = rv[3]
                  /\ drift' = IF r.obs # None THEN RolledBack(r, rv) ELSE drift
                  /\ preAttempt' = IF rv[3].uns THEN pa ELSE None
                  /\ seg' = NoSeg
                  /\ ev' = [base EXCEPT !.mid = L1, !.rb = TRUE, !.rbFrom = L1, !.after = rv[1],
                                        !.rbWarned = rv[2], !.rbRefused = rv[4], !.prevUns = r.uns,
                                        !.prevDecl = r.decl, !.preAttempt = pa]

\* `cdkd rollback` of the segment a --no-rollback failure left (completed op).
ManualRollback ==
  /\ phase = "noRb"
  /\ seg # NoSeg
  /\ LET rv == Revert(seg.prev, seg.failedDecl, seg.failedUns \/ seg.prev.uns, live) IN
     /\ live' = rv[1]
     /\ rec' = rv[3]
     /\ drift' = IF seg.prev.obs # None THEN RolledBack(seg.prev, rv) ELSE drift
     /\ preAttempt' = IF rv[3].uns THEN seg.pa ELSE None
     /\ ev' = [Ev("rollback") EXCEPT !.rb = TRUE, !.before = seg.pre, !.rbFrom = live,
                                     !.after = rv[1], !.rbWarned = rv[2], !.rbRefused = rv[4],
                                     !.prevUns = seg.prev.uns, !.prevDecl = seg.prev.decl,
                                     !.drift = drift,
                                     !.preAttempt = seg.pa]
  /\ phase' = "idle"
  /\ seg' = NoSeg
  /\ UNCHANGED <<n, oob>>

Oob ==
  /\ oob < MaxOob
  /\ \E x \in Vals \ {live} : live' = x
  /\ oob' = oob + 1
  /\ drift' = TRUE
  /\ ev' = Ev("oob")
  /\ UNCHANGED <<rec, phase, seg, n, preAttempt>>

Next ==
  \/ \E t \in Tmpl, touched \in BOOLEAN, out \in Outcomes, applied \in BOOLEAN,
        lagged \in BOOLEAN : Deploy(t, touched, out, applied, lagged)
  \/ ManualRollback
  \/ Oob

Spec == Init /\ [][Next]_vars

\* One FSx association, or one Windows audit level. An interrupted update
\* leaves the member absent in the template that the next command sees.
\* The two possible route readings span journals on either side of #9925.
FsxInit ==
  /\ n = 0 /\ oob = 0 /\ drift = FALSE /\ preAttempt = None
  /\ ev = Ev("init")
  /\ \E v \in Vals \ {Default} :
      \/ /\ phase = "noRb" /\ live \in {v, Default}
         /\ rec = Rec(None, None, FALSE)
         /\ seg = [NoSeg EXCEPT !.prev = Rec(v, v, FALSE), !.pre = v]
      \/ /\ phase = "retry" /\ live \in Vals
         /\ rec = Rec(None, live, FALSE)
         /\ seg = [NoSeg EXCEPT !.failedDecl = v]
      \/ /\ phase = "retry" /\ live \in Vals
         /\ rec = Rec(v, live, FALSE)
         /\ seg = [NoSeg EXCEPT !.failedDecl = Default]
      \/ /\ phase = "routes" /\ live \in {v, Default}
         /\ rec = Rec(None, v, FALSE)
         /\ seg = [NoSeg EXCEPT !.failedDecl = Default]
      \/ /\ phase \in {"pending", "omit"} /\ live = Default
         /\ rec = Rec(None, Default, FALSE)
         /\ seg = [NoSeg EXCEPT !.failedDecl = v]
      \/ /\ phase \in {"sibling", "refresh"} /\ live = v
         /\ rec \in {Rec(None, Default, FALSE), Rec(None, None, FALSE)}
         /\ seg \in {[NoSeg EXCEPT !.failedDecl = Default],
                     [NoSeg EXCEPT !.prev = Rec(None, Default, FALSE)]}
      \/ /\ phase = "readded" /\ live = v
         /\ rec = Rec(None, None, FALSE)
         /\ seg = [NoSeg EXCEPT !.prev = Rec(None, v, FALSE)]
      \/ /\ phase = "interrupted" /\ live = v
         /\ rec = Rec(None, None, FALSE)
         /\ \E held \in {v, Default} : seg = [NoSeg EXCEPT !.pre = held]

\* The successful omission has no readback yet. The same retained list
\* governs a direct clear, undo, and a refresh followed by clear.
FsxInterrupted(fault) ==
  \/ /\ phase = "interrupted"
     /\ \/ /\ phase' = "clearAfterRead" /\ UNCHANGED <<ev, live>>
           /\ rec' = Rec(None, IF fault = "history" THEN live ELSE seg.pre, FALSE)
        \/ /\ phase' = "undoClear" /\ UNCHANGED rec
           /\ live' = IF fault # "direct" /\ seg.pre = live THEN Default ELSE live
           /\ ev' = [Ev("deploy") EXCEPT !.fwdDone = TRUE, !.before = live,
                        !.mid = live', !.t = IF seg.pre = live THEN Default ELSE None]
     /\ UNCHANGED <<seg, n, oob, drift, preAttempt>>
  \/ /\ phase = "clearAfterRead" /\ phase' = "undoClear"
     /\ live' = IF rec.obs = live THEN Default ELSE live
     /\ ev' = [Ev("deploy") EXCEPT !.fwdDone = TRUE, !.before = live,
                  !.mid = live', !.t = IF seg.pre = live THEN Default ELSE None]
     /\ UNCHANGED <<rec, seg, n, oob, drift, preAttempt>>
  \/ /\ phase = "undoClear" /\ phase' = "afterUndo"
     /\ live' = IF seg.pre = Default THEN live ELSE seg.pre
     /\ rec' = Rec(None, IF fault = "history" THEN live' ELSE seg.pre, FALSE)
     /\ ev' = [Ev("rollback") EXCEPT !.rb = TRUE, !.before = ev.before,
                                  !.after = live', !.rbFrom = live]
     /\ UNCHANGED <<seg, n, oob, drift, preAttempt>>
  \/ /\ phase = "afterUndo" /\ phase' = "idle"
     /\ live' = IF rec.obs = live THEN Default ELSE live
     /\ ev' = [Ev("deploy") EXCEPT !.fwdDone = TRUE, !.before = live,
                  !.mid = live', !.t = IF seg.pre = live THEN Default ELSE None]
     /\ UNCHANGED <<rec, seg, n, oob, drift, preAttempt>>

\* Track just the outside route. A change to maintenance time sends no
\* route delta. Clearing managed routes later must leave this one alone.
FsxOutside(fault) ==
  \/ /\ phase \in {"sibling", "refresh", "readded"} /\ phase' = "clearOwned"
     \* A completed declaration removed this route after the old snapshot.
     /\ LET held == IF phase = "readded" /\ fault # "older" THEN Default
                    ELSE IF rec.obs # None THEN rec.obs ELSE seg.prev.obs
        IN rec' = Rec(None, IF fault = "outside" THEN live ELSE held, FALSE)
     /\ UNCHANGED <<live, seg, n, oob, drift, preAttempt, ev>>
  \/ /\ phase = "clearOwned" /\ phase' = "idle"
     /\ live' = IF rec.obs = live THEN Default ELSE live
     /\ ev' = [Ev("deploy") EXCEPT !.before = live, !.mid = live', !.t = None]
     /\ UNCHANGED <<rec, seg, n, oob, drift, preAttempt>>

\* Omission keeps B. The next explicit clear needs that settled observation.
FsxOmission(keepOld) ==
  \/ /\ phase = "omit" /\ phase' = "clear"
     /\ live' = seg.failedDecl
     /\ rec' = Rec(None, IF keepOld THEN rec.obs ELSE live', FALSE)
     /\ UNCHANGED <<seg, n, oob, drift, preAttempt, ev>>
  \/ /\ phase = "clear" /\ phase' = "idle"
     /\ live' = IF rec.obs = live THEN Default ELSE live
     /\ ev' = [Ev("deploy") EXCEPT !.fwdDone = TRUE, !.before = live, !.mid = live',
                                  !.t = Default]
     /\ UNCHANGED <<rec, seg, n, oob, drift, preAttempt>>

\* The prior write is still adding B. The next template excludes B.
FsxPending(wait) ==
  /\ phase = "pending"
  /\ LET settled == seg.failedDecl
         read == IF wait THEN settled ELSE live
         remove == read = seg.failedDecl
     IN live' = IF remove THEN Default ELSE settled
  /\ ev' = [Ev("deploy") EXCEPT !.fwdDone = TRUE, !.before = live, !.mid = live',
                               !.t = Default]
  /\ phase' = "idle"
  /\ UNCHANGED <<rec, seg, n, oob, drift, preAttempt>>

\* Re-declaring B should remove A, whether the first attempt removed it or not.
FsxRouteRetry(ignoreObserved) ==
  /\ phase = "routes"
  /\ LET known == {seg.failedDecl} \cup (IF ignoreObserved THEN {} ELSE {rec.obs})
         remove == known \ {seg.failedDecl}
     IN live' = IF live \in remove THEN Default ELSE live
  /\ ev' = [Ev("deploy") EXCEPT !.fwdDone = TRUE, !.before = live, !.mid = live',
                               !.t = Default]
  /\ phase' = "idle"
  /\ UNCHANGED <<rec, seg, n, oob, drift, preAttempt>>

FsxRecover(trustAttempt) ==
  /\ phase \in {"noRb", "retry"}
  /\ IF phase = "noRb"
     \* An omitted list alone proves neither that a route is gone nor that
     \* it remains. Compare the old declaration against its live membership.
     THEN LET previous == IF SkipUnsentReadd THEN None ELSE live
              rv == Revert(seg.prev, previous, FALSE, live)
          IN /\ live' = rv[1]
             /\ ev' = [Ev("rollback") EXCEPT !.rb = TRUE, !.before = seg.pre,
                                              !.after = rv[1], !.rbFrom = live]
     \* A retry's synthetic previous value includes the attempt, even when
     \* the last successful template never declared the audit block (#9934).
     ELSE LET prior == IF BlindUnsettledReset THEN seg.failedDecl ELSE rec.decl
              \* The last attempt may not have reached AWS.
              skip == trustAttempt /\ seg.failedDecl = Default
          IN /\ live' = IF prior = None \/ skip THEN live ELSE Default
             /\ ev' = [Ev("deploy") EXCEPT !.fwdDone = TRUE, !.before = live, !.mid = live',
                        !.t = IF rec.decl = None THEN None ELSE Default]
  /\ phase' = "idle"
  /\ UNCHANGED <<rec, seg, n, oob, drift, preAttempt>>

FsxNext(fault) ==
  \/ FsxRecover(fault = "audit")
  \/ FsxRouteRetry(fault = "routes")
  \/ FsxPending(fault # "pending")
  \/ FsxOmission(fault = "omit")
  \/ FsxOutside(fault)
  \/ FsxInterrupted(fault)

FsxSpec == FsxInit /\ [][FsxNext("fixed")]_vars
FsxRetryPrefixSpec == FsxInit /\ [][FsxNext("audit")]_vars
FsxRouteRetryPrefixSpec == FsxInit /\ [][FsxNext("routes")]_vars
FsxPendingPrefixSpec == FsxInit /\ [][FsxNext("pending")]_vars
FsxOmitPrefixSpec == FsxInit /\ [][FsxNext("omit")]_vars
FsxOutsidePrefixSpec == FsxInit /\ [][FsxNext("outside")]_vars
FsxOlderPrefixSpec == FsxInit /\ [][FsxNext("older")]_vars
FsxHistoryPrefixSpec == FsxInit /\ [][FsxNext("history")]_vars
FsxDirectPrefixSpec == FsxInit /\ [][FsxNext("direct")]_vars

\* ------------------------------------------------- properties
TypeOK ==
  /\ live \in Vals
  /\ rec.decl \in Tmpl /\ rec.obs \in Vals \cup {None} /\ rec.uns \in BOOLEAN
  /\ phase \in {"idle", "noRb"}
  /\ preAttempt \in Vals \cup {None}
  /\ rec.uns => preAttempt # None

RemovalKeepsLive ==
  (ev.k = "deploy" /\ ev.t = None /\ ~ev.unsBefore) => ev.mid = ev.before

DeclaredIsApplied ==
  (ev.k = "deploy" /\ ev.fwdDone /\ ev.t # None /\ ~ev.drift) => ev.mid = ev.t

RollbackRestoresPreDeploy ==
  /\ (ev.rb /\ ~ev.prevUns /\ ~ev.drift) => (ev.after = ev.before \/ ev.rbWarned)
  \* the warned exemption keeps the live value the revert started from
  /\ (ev.rb /\ ev.rbWarned) => ev.after = ev.rbFrom
\* K2.cfg: the same without the warned exemption (parity, model header).
RollbackRestoresPreDeployStrict ==
  (ev.rb /\ ~ev.prevUns /\ ~ev.drift) => ev.after = ev.before

\* RX.cfg (#8765): a rollback revert completes.
RevertCompletes == ~ev.rbRefused

UnsettledRetryNeverInvents ==
  /\ (ev.k = "deploy" /\ ev.fwdDone /\ ev.t = None /\ ev.unsBefore /\ ~ev.drift)
       => (ev.mid = ev.before \/ ev.mid = ev.preAttempt)
  /\ (ev.rb /\ ev.prevUns /\ ev.prevDecl = None /\ ~ev.drift)
       => (ev.after = ev.rbFrom \/ ev.after = ev.preAttempt)
=============================================================================
