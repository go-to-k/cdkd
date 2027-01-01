import {
  refuseUnreadableKeyJournal,
  refuseUnsettledKeyHolds,
} from '../../../deployment/unsettled-key-holds.js';
import { resolveStackTagsOverride } from '../../options/stack-tags.js';
import {
  deleteSignalReceiver,
  removeSignalReceiverNamed,
} from '../../../deployment/deploy-engine/signal-receiver.js';
import { cdkdRemedy, pasteableCommand, proseQuoted } from '../../../utils/pasteable-command.js';
import { previousRunOutcome } from '../../../deployment/previous-run-outcome.js';
import {
  refuseMalformedResourcePropertiesForExport,
  refuseMalformedResourcesForExport,
} from '../../../state/malformed-resources-bag.js';
import { parseContextOptions } from '../../options.js';
import { getLogger } from '../../../utils/logger.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { applyRoleArnIfSet } from '../../../utils/role-arn.js';
import {
  exportInferredRegionForSdk,
  foldRegionOption,
  legacyStateBucketFallbackRegion,
  resolveEffectiveRegion,
} from '../../region-options.js';
import { nullPrototypeRecord } from '../../../utils/own-keys.js';
import { Synthesizer, synthesisStatusMessage } from '../../../synthesis/synthesizer.js';
import { refuseFailedLookups } from '../../../synthesis/failed-lookups.js';
import { S3StateBackend } from '../../../state/s3-state-backend.js';
import { LockManager } from '../../../state/lock-manager.js';
import {
  buildLockContentionMessage,
  type LockRecoveryContext,
} from '../../../state/lock-contention-message.js';
import { setAwsClients, AwsClients } from '../../../utils/aws-clients.js';
import {
  resolveApp,
  resolveStateBucketWithDefault,
  resolveUseCdkBootstrapAssets,
} from '../../config-loader.js';
import { describeStack, renderNoStackMatch } from '../../stack-matcher.js';
import { type TemplateFormat } from '../../yaml-cfn.js';
import { type ExportOptions } from './plan-types.js';
import {
  assertCfnStackAbsent,
  confirmPrompt,
  parseTemplateFile,
  pickStackRegion,
  printNextSteps,
  refuseTransientContextIfUnsafe,
  reportCrossStackReferences,
} from './command-helpers.js';
import { orphanCommandFor, quotedOrNotShown, quotedRegion, rowIdent } from './render.js';
import { blockedMigrationTail, buildImportPlan, groupBlockedReasons } from './import-plan.js';
import { phase1SubstitutionsMessage, preflightPhase1References } from './phase1-references.js';
import {
  parseParameterOverrides,
  resolveTemplateParameters,
  rootParameterValues,
  ssmParameterReader,
} from './parameters.js';
import {
  findMissingSsmParameters,
  missingSsmParametersMessage,
} from './ssm-parameter-preflight.js';
import {
  buildCdkdStateStackTree,
  refuseStateChangedSincePlan,
  refuseUnsettledChildKeyHolds,
  cdkd2cfnStackName,
  parseCfnChildStackNameOverrides,
} from './stack-tree.js';
import { reportDriftBaselineGaps } from './drift-baseline.js';
import {
  applyImportOverlayForPhase2,
  filterTemplateForImport,
  injectDeletionPolicyForImport,
  phase2UpdateNeeded,
  printPlan,
  refuseCdkdOnlyJsonText,
} from './template-overlay.js';
import type { StackInfo } from '../../../synthesis/assembly-reader.js';
import { bindLegacyStackAssetParameters } from '../../../assets/legacy-synthesizer-assets.js';
import { runPerStackImportLoop } from './per-stack-loop.js';
import { commandExportIndex } from '../../export-index.js';
import { removeExportedStackRecord } from './per-stack-plan.js';
import {
  preDeleteListingLines,
  recreateConfirmNote,
  recreateHow,
  recreateSplit,
} from './pre-delete.js';
import { PHASE2_UPDATE_ONLY_PLAN_LINE, singleStackForceQuitRecovery } from './phase2-recovery.js';
import { runSingleStackPreDeleteAndPhase2 } from './single-stack-phase2.js';
import * as bucketRules from './bucket-notification-release.js';
import { publishAssetsForExport } from './phase2-assets.js';
import {
  applyExportedStackTags,
  executeImportChangeSet,
  ImportChangeSetInterruptedError,
} from './changeset.js';
import {
  armExportInterruptGuard,
  failedImportLines,
  FINISHING_NOTICE,
  finishingLines,
  importChangeSetInterrupt,
  importInterruptedError,
  nothingSubmittedText,
  rerunLine,
} from './interrupt-guard.js';

export async function exportCommand(
  stackArg: string | undefined,
  options: ExportOptions
): Promise<void> {
  const logger = getLogger();
  if (options.verbose) {
    logger.setLevel('debug');
    process.env['CDKD_NO_LIVE'] = '1';
  }

  refuseTransientContextIfUnsafe(options);

  foldRegionOption(options);
  await applyRoleArnIfSet({ roleArn: options.roleArn, region: options.region });

  const effectiveRegion = await resolveEffectiveRegion(options);
  exportInferredRegionForSdk(effectiveRegion);
  const region = effectiveRegion.region;
  const stateBucket = await resolveStateBucketWithDefault(
    options.stateBucket,
    region,
    legacyStateBucketFallbackRegion(effectiveRegion)
  );

  if (options.region) {
    process.env['AWS_REGION'] = options.region;
    process.env['AWS_DEFAULT_REGION'] = options.region;
  }
  // Pass the region explicitly: the SDK chain never reads AWS_DEFAULT_REGION.
  const awsClients = new AwsClients({
    region: effectiveRegion.region,
    ...(options.profile && { profile: options.profile }),
  });
  setAwsClients(awsClients);

  try {
    const stateConfig = { bucket: stateBucket, prefix: options.statePrefix };
    const lockRecovery: LockRecoveryContext = {
      profile: options.profile,
      stateBucket,
      statePrefix: options.statePrefix,
    };
    const stateBackend = new S3StateBackend(awsClients.s3, stateConfig, {
      ...(options.region && { region: options.region }),
      ...(options.profile && { profile: options.profile }),
    });
    await stateBackend.verifyBucketExists();
    const lockManager = new LockManager(awsClients.s3, stateConfig);
    const exportIndexStore = await commandExportIndex({
      effective: effectiveRegion,
      s3: awsClients.s3,
      bucket: stateBucket,
      prefix: options.statePrefix,
      profile: options.profile,
      stateBackend,
      logger,
    });

    let template: Record<string, unknown>;
    let legacyAssetStack: StackInfo | undefined;
    let stackTags: Record<string, string> | undefined;
    let resolvedStackName: string;
    let synthedRegion: string | undefined;
    let templateFormat: TemplateFormat = 'json';
    let allSynthStacks: Array<{ stackName: string; template: unknown }> = [];
    // Null prototype so a child row named e.g. `toString` is not found on Object.prototype.
    let rootNestedTemplatePaths: Record<string, string> = nullPrototypeRecord<string>();

    const stackTagsOverride = resolveStackTagsOverride(options.tags, (line) => logger.warn(line));
    stackTags = stackTagsOverride;
    if (options.template) {
      if (!stackArg) {
        throw new Error(
          '--template requires a stack name as a positional argument to identify the cdkd state record.'
        );
      }
      const parsed = parseTemplateFile(options.template);
      template = parsed.template;
      templateFormat = parsed.format;
      resolvedStackName = stackArg;
    } else {
      const appCmd = options.app || resolveApp();
      if (!appCmd) {
        throw new Error(
          "'cdkd export' requires a CDK app (pass --app or set it in cdk.json) " +
            "OR a pre-rendered CFn template (--template '<path>')."
        );
      }
      logger.info(synthesisStatusMessage(appCmd, 'Synthesizing CDK app to read template...'));
      const synthesizer = new Synthesizer();
      const context = parseContextOptions(options.context);
      const result = await synthesizer.synthesize({
        app: appCmd,
        output: options.output || 'cdk.out',
        ...(Object.keys(context).length > 0 && { context }),
        ...(options.lookups !== undefined && { lookups: options.lookups }),
        stateBucket,
        ...(options.profile && { macroExpandS3ClientOpts: { profile: options.profile } }),
        failedLookupsCheckedByCaller: true,
      });

      const stackPatterns = stackArg ? [stackArg] : [];
      if (result.stacks.length === 0) {
        throw new Error(renderNoStackMatch(stackPatterns, result.stacks));
      }
      let stackInfo: StackInfo | undefined;
      if (stackArg) {
        stackInfo = result.stacks.find(
          (s) => s.stackName === stackArg || s.displayName === stackArg
        );
        if (!stackInfo) {
          const exactOnly = stackArg.includes('*')
            ? ". cdkd export matches a stack name exactly, so '*' is not a wildcard here"
            : '';
          throw new Error(renderNoStackMatch(stackPatterns, result.stacks) + exactOnly);
        }
      } else if (result.stacks.length === 1) {
        stackInfo = result.stacks[0]!;
      } else {
        throw new Error(
          `Multiple stacks found: ${result.stacks.map(describeStack).join(', ')}. ` +
            `Specify the stack name as a positional argument.`
        );
      }
      refuseFailedLookups([stackInfo], result.stacks, result.failedLookups);
      template = stackInfo.template as unknown as Record<string, unknown>;
      refuseCdkdOnlyJsonText(template, stackInfo.stackName);
      legacyAssetStack = stackInfo;
      stackTags = stackTagsOverride ?? stackInfo.tags;
      resolvedStackName = stackInfo.stackName;
      synthedRegion = stackInfo.region;
      rootNestedTemplatePaths = stackInfo.nestedTemplates ?? nullPrototypeRecord<string>();
      allSynthStacks = result.stacks.map((s) => ({
        stackName: s.stackName,
        template: s.template,
      }));
    }

    const cfnStackName = options.cfnStackName ?? resolvedStackName;
    const targetRegion = await pickStackRegion(
      stateBackend,
      resolvedStackName,
      synthedRegion,
      options.stackRegion
    );

    logger.info(
      `Migrating cdkd stack ${quotedOrNotShown(resolvedStackName)} (${quotedRegion(targetRegion)}) → CloudFormation stack ${quotedOrNotShown(cfnStackName)}`
    );

    if (legacyAssetStack) {
      await bindLegacyStackAssetParameters(legacyAssetStack, targetRegion, {
        stateBackend,
        stsRegion: effectiveRegion.region,
        useCdkBootstrapAssets: resolveUseCdkBootstrapAssets(),
        ...(options.profile && { profile: options.profile }),
      });
    }

    await assertCfnStackAbsent(awsClients.cloudFormation, cfnStackName, resolvedStackName);

    const stateData = await stateBackend.getState(resolvedStackName, targetRegion);
    if (!stateData) {
      throw new Error(
        `No cdkd state found for stack ${quotedOrNotShown(resolvedStackName)} (${quotedRegion(targetRegion)}). ` +
          `Nothing to migrate.`
      );
    }
    const { state, etag, migrationPending } = stateData;
    const recordRegion = migrationPending ? undefined : targetRegion;
    refuseMalformedResourcesForExport(state, resolvedStackName, recordRegion, lockRecovery);
    refuseMalformedResourcePropertiesForExport(
      state,
      resolvedStackName,
      recordRegion,
      lockRecovery
    );

    const exportJournal = await stateBackend
      .loadRollbackJournal(resolvedStackName, targetRegion)
      .catch((error: unknown) => {
        refuseUnreadableKeyJournal(resolvedStackName, error, state, 'cdkd export');
        throw error;
      });
    refuseUnsettledKeyHolds(resolvedStackName, exportJournal, state, 'cdkd export');
    if (exportJournal && exportJournal.segments.length > 0) {
      logger.warn(
        `Stack ${quotedOrNotShown(resolvedStackName)} has a rollback journal — a previous deploy ` +
          `${previousRunOutcome(exportJournal.segments)}, and cdkd rollback has not reverted what the ` +
          `journal records. Exporting this state to ` +
          `CloudFormation is likely unintended; revert it first (or ${proseQuoted(cdkdRemedy('cdkd deploy'))} to fix ` +
          `forward).` +
          `\nRevert it with: ${
            pasteableCommand('cdkd rollback', [{ value: resolvedStackName, hole: 'stack' }]).command
          }`
      );
      if (!options.yes && !options.dryRun) {
        const proceed = await confirmPrompt('Export anyway?');
        if (!proceed) {
          logger.info('Export cancelled');
          return;
        }
      }
    }

    // Planning must make no AWS write: it runs before the lock is taken.
    const { phase1Imports, phase2Creates, recreateBeforePhase2, nestedStackRows, blocked } =
      await buildImportPlan(state, template, awsClients.cloudFormation, resolvedStackName, {
        recreateImportUnsupported: options.recreateImportUnsupported,
        skipImportSupportPreflight: options.skipImportSupportPreflight,
        rootStackName: resolvedStackName,
        parameterValues: rootParameterValues(template, options.parameter),
        parametersFromCli: true,
        ec2Client: awsClients.ec2,
      });

    const missingSsm = await findMissingSsmParameters(
      template,
      options.parameter,
      ssmParameterReader(awsClients.ssm)
    );
    const missingSsmMessage =
      missingSsm.length > 0 ? missingSsmParametersMessage(missingSsm, region) : undefined;
    if (blocked.length > 0) {
      if (missingSsmMessage !== undefined) logger.error(missingSsmMessage);
      logger.error('The following resources block migration:');
      for (const line of groupBlockedReasons(blocked)) {
        logger.error(line);
      }
      throw new Error(
        `${new Set(blocked.map((b) => b.logicalId)).size} resource(s) block migration. ` +
          blockedMigrationTail(blocked)
      );
    }
    if (missingSsmMessage !== undefined) throw new Error(missingSsmMessage);
    const phase1Substitutions = preflightPhase1References({
      template,
      importedLogicalIds: phase1Imports.map((p) => p.logicalId),
      records: state.resources,
      listOnDryRun: false,
      info: (line) => logger.info(line),
    });

    // `acquireLock` returns false, not throws, when another holder is live.
    const owner = `${process.env['USER'] || 'unknown'}@${process.env['HOSTNAME'] || 'host'}:${process.pid}`;
    // Arm the interrupt guard before the lock acquire and dispose it after the release.
    const guard = options.dryRun
      ? undefined
      : armExportInterruptGuard({
          lockManager,
          recovery: lockRecovery,
          stage: { forceQuit: () => nothingSubmittedText(resolvedStackName) },
        });
    if (!options.dryRun) {
      let acquired = false;
      try {
        acquired = await lockManager.acquireLock(resolvedStackName, targetRegion, owner, 'export');
      } finally {
        if (!acquired) guard?.dispose();
      }
      if (!acquired) {
        throw new Error(
          await buildLockContentionMessage({
            lockManager,
            stackName: resolvedStackName,
            region: targetRegion,
            recovery: lockRecovery,
          })
        );
      }
      guard?.lockHeld(resolvedStackName, targetRegion);
    }
    const stopBeforeImport = (): void =>
      guard?.stopIfInterrupted(
        () => `Interrupted before phase 1 (IMPORT).\n${nothingSubmittedText(resolvedStackName)}`
      );

    try {
      stopBeforeImport();
      if (!options.dryRun) {
        await refuseStateChangedSincePlan(stateBackend, {
          stackName: resolvedStackName,
          region: targetRegion,
          etag,
        });
      }
      if (nestedStackRows.length > 0) {
        const nestedStackTree = await buildCdkdStateStackTree(
          resolvedStackName,
          targetRegion,
          stateBackend,
          state,
          lockRecovery
        );
        await refuseUnsettledChildKeyHolds(stateBackend, nestedStackTree);

        reportDriftBaselineGaps(
          state,
          logger,
          {
            stackName: resolvedStackName,
            // A legacy record's key has no region; a command carrying one matches no record.
            region: migrationPending ? undefined : targetRegion,
          },
          options.template ? undefined : template,
          lockRecovery
        );
        reportCrossStackReferences(allSynthStacks, resolvedStackName, options.strictCrossStack);

        const userParametersNested = parseParameterOverrides(options.parameter);
        const { parameters: rootParametersForNested, missing: missingNested } =
          resolveTemplateParameters(template, userParametersNested);
        if (missingNested.length > 0) {
          throw new Error(
            `Template requires parameter(s) without defaults: ${missingNested.map((n) => quotedOrNotShown(n)).join(', ')}. ` +
              `Pass each one as --parameter Key=Value (or set a Default in the CDK code).`
          );
        }

        const childOverrides = parseCfnChildStackNameOverrides(options.cfnChildStackName);
        const result = await runPerStackImportLoop({
          lockRecovery,
          rootStackName: resolvedStackName,
          rootRegion: targetRegion,
          rootStackInfoNestedTemplates: rootNestedTemplatePaths,
          rootTemplateFormat: templateFormat,
          tree: nestedStackTree,
          rootTemplate: template,
          cfnStackNameOverrides: {
            root: options.cfnStackName,
            childMap: childOverrides,
          },
          rootParameters: rootParametersForNested,
          rootStackTags: stackTags,
          interruptGuard: guard,
          deps: {
            cfnClient: awsClients.cloudFormation,
            ec2Client: awsClients.ec2,
            ssmClient: awsClients.ssm,
            stateBackend,
            exportIndexStore,
            lockManager,
            uploadOpts: {
              stateBucket,
              ...(options.profile && { s3ClientOpts: { profile: options.profile } }),
            },
            lockOwner: owner,
            publishAssets: () =>
              publishAssetsForExport(legacyAssetStack, {
                region: targetRegion,
                profile: options.profile,
              }),
          },
          options: {
            dryRun: options.dryRun,
            yes: options.yes,
            includeNonImportable: options.includeNonImportable,
            recreateImportUnsupported: options.recreateImportUnsupported,
            skipImportSupportPreflight: options.skipImportSupportPreflight,
          },
        });

        if (result.outcome === 'success') {
          // Recompute: the outer `cfnStackName` can differ from the name the orchestrator
          // submitted for the root.
          const rootCfnNameForNextSteps =
            options.cfnStackName ?? cdkd2cfnStackName(resolvedStackName);
          printNextSteps({
            cfnStackName: rootCfnNameForNextSteps,
            cdkStackName: resolvedStackName,
            contextOverrides: options.context ?? [],
          });
        }

        void migrationPending;
        return;
      }

      if (
        phase1Imports.length === 0 &&
        phase2Creates.length === 0 &&
        recreateBeforePhase2.length === 0
      ) {
        logger.warn('No resources to migrate — cdkd state is empty.');
        return;
      }
      if (phase1Imports.length === 0) {
        throw new Error(
          'No importable resources in the template. CloudFormation IMPORT changeset ' +
            'requires at least one importable resource for phase 1.'
        );
      }

      const phase2Count = phase2Creates.length + recreateBeforePhase2.length;
      const records = state.resources;
      const releases = await bucketRules.planBucketNotificationReleases(
        phase2Creates,
        records,
        targetRegion
      );
      const runsPhase2 = phase2UpdateNeeded({ template, phase1Imports, records, phase2Count });
      printPlan(phase1Imports, cfnStackName);
      if (runsPhase2 && phase2Count === 0) logger.info(PHASE2_UPDATE_ONLY_PLAN_LINE);
      if (phase2Creates.length > 0) {
        logger.info(`Phase 2 will CREATE ${phase2Creates.length} non-importable resource(s):`);
        for (const p of phase2Creates) {
          logger.info(`  ${rowIdent(p.logicalId)} (${rowIdent(p.resourceType)})`);
        }
        for (const line of bucketRules.bucketNotificationPlanLines(releases)) logger.info(line);
        logger.info('');
      }
      if (recreateBeforePhase2.length > 0) {
        logger.info(
          `Phase 2 will also re-CREATE ${recreateBeforePhase2.length} ` +
            `IMPORT-unsupported resource(s) ${recreateHow(recreateBeforePhase2)}:`
        );
        for (const r of recreateBeforePhase2) {
          for (const line of preDeleteListingLines(r)) logger.info(`  ${line}`);
        }
        if (recreateSplit(recreateBeforePhase2).deleted > 0)
          logger.info(
            '  Brief unavailability window per type (IAM::Policy: the inline ' +
              'policy is removed from each listed Role/User/Group between phases — any ' +
              'in-flight AWS API call that depends on the granted permission will fail until ' +
              'CFn re-CREATEs it in phase 2 from the template, whose principals cdkd has checked ' +
              'against the listed ones; a principal it could not confirm is marked). Pass ' +
              '--no-recreate-import-unsupported to block instead.'
          );
        logger.info('');
      }

      if (options.dryRun) {
        if (phase2Creates.length > 0 && !options.includeNonImportable) {
          logger.warn(
            `${phase2Creates.length} non-importable resource(s) detected (Custom::*). ` +
              `A real run (without --dry-run) would require --include-non-importable ` +
              `to run a 2-phase migration: phase 1 imports the importable resources; ` +
              `phase 2 CFn-CREATEs the non-importable ones (re-invoking each Custom ` +
              `Resource's backing Lambda onCreate handler — make sure those are idempotent).`
          );
        }
        if (phase1Substitutions.length > 0) {
          logger.info(phase1SubstitutionsMessage(phase1Substitutions, 'Phase 1'));
        }
        logger.info('--dry-run: no CloudFormation changeset will be created.');
        return;
      }

      if (phase2Creates.length > 0 && !options.includeNonImportable) {
        logger.error('The following resources cannot be imported into CloudFormation:');
        for (const p of phase2Creates) {
          logger.error(
            `  - ${rowIdent(p.logicalId)} (${rowIdent(p.resourceType)}): CFn cannot import ` +
              `this type`
          );
        }
        throw new Error(
          `${phase2Creates.length} non-importable resource(s) detected (Custom::*). ` +
            `Pass --include-non-importable to run a 2-phase migration: phase 1 imports ` +
            `the importable resources; phase 2 CFn-CREATEs the non-importable ones ` +
            `(re-invoking each Custom Resource's backing Lambda onCreate handler — ` +
            `make sure those are idempotent). Or destroy these resources first.`
        );
      }

      if (!options.yes) {
        const phase2Note =
          phase2Creates.length > 0
            ? ` Phase 2 will then CREATE ${phase2Creates.length} non-importable resource(s) ` +
              `(invoking each Custom Resource's onCreate handler).`
            : '';
        const recreateNote = recreateConfirmNote(
          recreateBeforePhase2,
          'see plan above for the affected resources'
        );
        const unchangedClaim =
          recreateBeforePhase2.length > 0
            ? ` All other AWS resources are unchanged on import.`
            : ` AWS resources are unchanged on import.`;
        const ok = await confirmPrompt(
          `Create CloudFormation stack ${quotedOrNotShown(cfnStackName)} by importing ${phase1Imports.length} ` +
            `resource(s) from cdkd state ${quotedOrNotShown(resolvedStackName)} (${quotedRegion(targetRegion)})?` +
            phase2Note +
            bucketRules.bucketNotificationConfirmNote(releases.length) +
            recreateNote +
            unchangedClaim +
            ` cdkd state for ${quotedOrNotShown(resolvedStackName)} will be deleted on success.`
        );
        if (!ok) {
          logger.info('Migration cancelled. cdkd state and CloudFormation are unchanged.');
          return;
        }
      }

      reportDriftBaselineGaps(
        state,
        logger,
        {
          stackName: resolvedStackName,
          region: migrationPending ? undefined : targetRegion,
        },
        options.template ? undefined : template,
        lockRecovery
      );

      reportCrossStackReferences(allSynthStacks, resolvedStackName, options.strictCrossStack);

      const userParameters = parseParameterOverrides(options.parameter);
      const { parameters: cfnParameters, missing } = resolveTemplateParameters(
        template,
        userParameters
      );
      if (missing.length > 0) {
        throw new Error(
          `Template requires parameter(s) without defaults: ${missing.map((n) => quotedOrNotShown(n)).join(', ')}. ` +
            `Pass each one as --parameter Key=Value (or set a Default in the CDK code).`
        );
      }

      // Custom resources created in phase 2 read the template's asset locations: publish before
      // the first change.
      if (phase2Creates.length > 0) {
        await publishAssetsForExport(legacyAssetStack, {
          region: targetRegion,
          profile: options.profile,
        });
      }
      const phase1Template = filterTemplateForImport(
        template,
        phase1Imports,
        true,
        state.resources
      );
      const injectedCount = injectDeletionPolicyForImport(phase1Template);
      if (injectedCount > 0) {
        logger.info(
          `Injected DeletionPolicy: Delete on ${injectedCount} resource(s) without an ` +
            `explicit DeletionPolicy (required by CFn IMPORT — matches the CDK/CFn ` +
            `default for resources without RemovalPolicy).`
        );
      }
      stopBeforeImport();
      if (typeof state.signalReceiverStackId === 'string' && cfnStackName === resolvedStackName) {
        await removeSignalReceiverNamed(awsClients.cloudFormation, cfnStackName, logger);
      }
      const orphan = orphanCommandFor(resolvedStackName, targetRegion, lockRecovery);
      try {
        await executeImportChangeSet(
          awsClients.cloudFormation,
          cfnStackName,
          phase1Template,
          phase1Imports,
          cfnParameters,
          templateFormat,
          {
            stateBucket,
            ...(options.profile && { s3ClientOpts: { profile: options.profile } }),
          },
          guard &&
            importChangeSetInterrupt(guard, {
              what: `The phase-1 IMPORT change set of ${quotedOrNotShown(cfnStackName)}`,
              cfnStackName,
              newStack: true,
              unexecuted: () => rerunLine(resolvedStackName),
              done: () =>
                runsPhase2 || recreateBeforePhase2.length > 0
                  ? singleStackForceQuitRecovery({
                      cfnStackName,
                      phase2Sent: false,
                      recreate: recreateBeforePhase2,
                      journal: [],
                      orphan,
                      releases,
                    })
                  : `Clean up cdkd's stale state record.${orphan.note}\nRun: ${orphan.command}\n`,
              failed: () => failedImportLines(cfnStackName, resolvedStackName),
            })
        );
      } catch (err) {
        if (!(err instanceof ImportChangeSetInterruptedError)) throw err;
        throw importInterruptedError(err, {
          head: 'Interrupted before the phase-1 IMPORT change set was executed; cdkd state is unchanged.',
          cfnStackName,
          newStack: true,
          tail: rerunLine(resolvedStackName),
        });
      }

      logger.info(
        `✓ Phase 1: CloudFormation stack ${quotedOrNotShown(cfnStackName)} created via IMPORT. ` +
          `${phase1Imports.length} resource(s) imported.`
      );

      await runSingleStackPreDeleteAndPhase2({
        cfnClient: awsClients.cloudFormation,
        cfnStackName,
        recreate: recreateBeforePhase2,
        releases,
        phase2Creates: phase2Creates.length,
        runsPhase2,
        // Phase 2 needs the same overlay as phase 1, or resources are silently REPLACED.
        phase2Template: () => applyImportOverlayForPhase2(template, phase1Imports),
        cfnParameters,
        templateFormat,
        uploadOpts: {
          stateBucket,
          ...(options.profile && { s3ClientOpts: { profile: options.profile } }),
        },
        orphan,
        interruptGuard: guard,
        lock: {
          manager: lockManager,
          stackName: resolvedStackName,
          region: targetRegion,
          recovery: lockRecovery,
        },
      });

      guard?.stage({
        notice: FINISHING_NOTICE,
        forceQuit: () => finishingLines([{ cfnStackName, orphan }]),
      });
      await applyExportedStackTags(
        awsClients.cloudFormation,
        cfnStackName,
        cfnParameters,
        stackTags
      );

      // Delete state only after phase 2, so a phase-2 failure stays recoverable.
      await removeExportedStackRecord(
        stateBackend,
        exportIndexStore,
        resolvedStackName,
        targetRegion,
        state,
        logger
      );
      if (typeof state.signalReceiverStackId === 'string') {
        await deleteSignalReceiver(awsClients.cloudFormation, state.signalReceiverStackId, logger);
      }
      logger.info(
        `cdkd state for ${quotedOrNotShown(resolvedStackName)} (${quotedRegion(targetRegion)}) removed. ` +
          `Manage the stack with 'cdk deploy' or 'aws cloudformation' from here on.`
      );

      printNextSteps({
        cfnStackName,
        cdkStackName: resolvedStackName,
        contextOverrides: options.context ?? [],
      });

      void migrationPending;
    } finally {
      if (!options.dryRun) {
        try {
          await lockManager.releaseLock(resolvedStackName, targetRegion).catch((err) => {
            logger.warn(`Failed to release lock: ${describeAwsFailure(err).detail}`);
          });
        } finally {
          guard?.dispose();
        }
      }
    }
  } finally {
    awsClients.destroy();
  }
}
