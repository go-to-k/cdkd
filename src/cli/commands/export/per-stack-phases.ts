import { displayPhysicalId } from '../../../provisioning/secret-physical-id.js';
import {
  deleteSignalReceiver,
  removeSignalReceiverNamed,
} from '../../../deployment/deploy-engine/signal-receiver.js';
import { pasteableCommand } from '../../../utils/pasteable-command.js';
import { displayAwsMessage } from '../../../utils/display-safe.js';
import { accountArgs } from '../../../state/malformed-resources-bag.js';
import {
  DescribeStacksCommand,
  type ResourceToImport,
  type Parameter,
} from '@aws-sdk/client-cloudformation';
import { getLogger } from '../../../utils/logger.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { uploadCfnTemplate } from '../../upload-cfn-template.js';
import { NESTED_STACK_RESOURCE_TYPE } from '../retire-cfn-stack.js';
import {
  executeUpdateChangeSet,
  fetchCfnStackTemplate,
  applyExportedStackTags,
  flipStackToUpdateComplete,
  ImportChangeSetInterruptedError,
  isPhase2InterruptError,
  submitImportChangeSet,
} from './changeset.js';
import {
  FINISHING_NOTICE,
  finishingLines,
  importChangeSetInterrupt,
  importInterruptedError,
  nothingSubmittedText,
  rerunLine,
  untilPhase2Sent,
} from './interrupt-guard.js';
import {
  adoptionPreparingLabel,
  orphanCommandFor,
  plainOrNotShown,
  preDeletedLine,
  quotedOrNotShown,
  quotedRegion,
  recordValueOrNotShown,
  safeDetail,
  spacedAccountClause,
} from './render.js';
import { type flattenCdkdStateTreeLeafFirst } from './stack-tree.js';
import {
  type PerStackPlan,
  removeExportedStackRecord,
  stackNeedsPhase2,
} from './per-stack-plan.js';
import {
  PRE_DELETE_HANDLERS,
  deletesBeforePhase2,
  preDeleteManualCommands,
  preDeleteStepLine,
  recreateSplit,
} from './pre-delete.js';
import { type PreDeleteJournal } from './pre-delete-restore.js';
import * as bucketRules from './bucket-notification-release.js';
import { forceQuitPhase2Lines, putBackPreDeleted } from './phase2-recovery.js';
import { ExportInterruptedError, watchPutBackInterrupt } from './interrupt-put-back.js';
import { forceQuitRecoveryClause } from '../../../state/lock-contention-message.js';
import {
  applyImportOverlayForPhase2,
  filterTemplateForImport,
  getResourceFromTemplate,
  injectDeletionPolicyForImport,
  injectRetainAndRewriteTemplateUrl,
  nestedRowWithPhase1References,
  withoutDependsOnOutside,
} from './template-overlay.js';
import type {
  ImportedStackRecord,
  PerStackImportLoopResult,
  RunPerStackImportLoopDeps,
  runPerStackImportLoop,
} from './per-stack-loop.js';

export interface PerStackImportPhasesContext {
  logger: ReturnType<typeof getLogger>;
  args: Parameters<typeof runPerStackImportLoop>[0];
  deps: RunPerStackImportLoopDeps;
  rootStackName: string;
  leafFirst: ReturnType<typeof flattenCdkdStateTreeLeafFirst>;
  cfnStackNameOf: (cdkdName: string) => string;
  perStackPlans: PerStackPlan[];
  paramsByCdkdName: Map<string, Parameter[]>;
  stackTagsByCdkdName: Map<string, Record<string, string>>;
  sessionIntrinsicSkipped: Map<string, string[]>;
  cfnArnByCdkdName: Map<string, string>;
  uploadCleanups: Array<() => Promise<void>>;
  importedStacks: ImportedStackRecord[];
  nestedResumeTail: (
    i: number,
    failed: 'phase1' | 'not-started' | 'imported' | 'adopted' | 'phase2'
  ) => string;
}

export async function runPerStackImportPhases(
  ctx: PerStackImportPhasesContext
): Promise<PerStackImportLoopResult> {
  const {
    logger,
    args,
    deps,
    rootStackName,
    leafFirst,
    cfnStackNameOf,
    perStackPlans,
    paramsByCdkdName,
    stackTagsByCdkdName,
    sessionIntrinsicSkipped,
    cfnArnByCdkdName,
    uploadCleanups,
    importedStacks,
    nestedResumeTail,
  } = ctx;
  for (let i = 0; i < perStackPlans.length; i++) {
    const plan = perStackPlans[i]!;
    logger.info(
      `[${i + 1}/${perStackPlans.length}] Importing cdkd stack ${quotedOrNotShown(plan.cdkdName)} → ` +
        `CFn stack ${quotedOrNotShown(plan.cfnName)} (${plan.phase1Imports.length} leaf, ` +
        `${plan.nestedStackRows.length} nested-child adoption)`
    );

    const stackParameters = paramsByCdkdName.get(plan.cdkdName) ?? [];
    const stackTags = stackTagsByCdkdName.get(plan.cdkdName) ?? {};

    const guard = args.interruptGuard;
    const named = `cdkd stack ${quotedOrNotShown(plan.cdkdName)} (CFn name ${quotedOrNotShown(plan.cfnName)})`;
    const unexecuted = (): string =>
      i === 0 ? rerunLine(rootStackName) : `${nestedResumeTail(i, 'not-started')}\n`;
    const notStarted = (): string => (i === 0 ? nothingSubmittedText(rootStackName) : unexecuted());
    guard?.stopIfInterrupted(() => `Interrupted before the IMPORT of ${named}.\n${notStarted()}`);
    guard?.stage({ forceQuit: notStarted });

    const afterImport = async <T>(
      what: string,
      stage: 'imported' | 'adopted',
      step: () => Promise<T>
    ): Promise<T> => {
      try {
        return await step();
      } catch (err) {
        throw new Error(
          `${what} failed for cdkd stack ${quotedOrNotShown(plan.cdkdName)} (CFn name ` +
            `${quotedOrNotShown(plan.cfnName)}), after its Phase 1A IMPORT succeeded. ` +
            `Cause: ${displayAwsMessage(describeAwsFailure(err).detail)}\n` +
            nestedResumeTail(i, stage),
          { cause: err instanceof Error ? err : undefined }
        );
      }
    };

    // CFn cannot create a parent and adopt a child in one IMPORT: both must already exist, hence
    // Phase 1A (leaves) then 1B (nested rows).
    const phase1ATemplate = filterTemplateForImport(
      plan.template,
      plan.phase1Imports,
      true,
      plan.state.resources
    );
    const phase1AResources: ResourceToImport[] = plan.phase1Imports.map((entry) => ({
      ResourceType: entry.resourceType,
      LogicalResourceId: entry.logicalId,
      ResourceIdentifier: entry.resourceIdentifier,
    }));
    const injectedDeletion = injectDeletionPolicyForImport(phase1ATemplate);
    if (injectedDeletion > 0) {
      logger.info(
        `  Injected DeletionPolicy: Delete on ${injectedDeletion} resource(s) in ` +
          `${quotedOrNotShown(plan.cdkdName)} (required by CFn IMPORT; matches CDK/CFn default).`
      );
    }

    if (typeof plan.state.signalReceiverStackId === 'string' && plan.cfnName === plan.cdkdName) {
      await removeSignalReceiverNamed(deps.cfnClient, plan.cfnName, logger);
    }
    const imported = plan.nestedStackRows.length > 0 ? 'imported' : 'adopted';
    try {
      await submitImportChangeSet(
        deps.cfnClient,
        plan.cfnName,
        phase1ATemplate,
        phase1AResources,
        stackParameters,
        plan.templateFormat,
        deps.uploadOpts,
        guard &&
          importChangeSetInterrupt(guard, {
            what: `The Phase 1A IMPORT change set of ${named}`,
            cfnStackName: plan.cfnName,
            newStack: true,
            unexecuted,
            done: () => nestedResumeTail(i, imported),
            failed: () => nestedResumeTail(i, 'phase1'),
          })
      );
    } catch (err) {
      if (err instanceof ImportChangeSetInterruptedError) {
        throw importInterruptedError(err, {
          head: `Interrupted before the Phase 1A IMPORT change set of ${named} was executed.`,
          cfnStackName: plan.cfnName,
          newStack: true,
          tail: unexecuted(),
        });
      }
      throw new Error(
        `Phase 1A IMPORT changeset failed for cdkd stack ${quotedOrNotShown(plan.cdkdName)} (CFn name ` +
          `${quotedOrNotShown(plan.cfnName)}). ` +
          `Cause: ${displayAwsMessage(describeAwsFailure(err).detail)}\n` +
          nestedResumeTail(i, 'phase1'),
        { cause: err instanceof Error ? err : undefined }
      );
    }

    const cfnArn = await afterImport('Reading its CloudFormation stack', 'imported', async () => {
      const desc = await deps.cfnClient.send(
        new DescribeStacksCommand({ StackName: plan.cfnName })
      );
      const arn = desc.Stacks?.[0]?.StackId;
      if (!arn) {
        throw new Error(
          `DescribeStacks returned no StackId immediately after the Phase 1A IMPORT — AWS ` +
            `may be in an unexpected state.`
        );
      }
      return arn;
    });
    cfnArnByCdkdName.set(plan.cdkdName, cfnArn);
    importedStacks.push({
      cdkdStackName: plan.cdkdName,
      cfnStackName: plan.cfnName,
      cfnStackArn: cfnArn,
    });
    logger.info(
      `  ✓ Phase 1A: CFn stack ${quotedOrNotShown(plan.cfnName)} created via IMPORT ` +
        `(${plan.phase1Imports.length} leaf resource(s)).`
    );
    guard?.stage({ forceQuit: () => `${nestedResumeTail(i, imported)}\n` });

    // CFn refuses to adopt a nested member in IMPORT_COMPLETE; a no-op tag update moves a non-root
    // stack to UPDATE_COMPLETE.
    if (plan.cdkdName !== rootStackName) {
      logger.info(
        `  Flipping ${quotedOrNotShown(plan.cfnName)} to UPDATE_COMPLETE so it can be adopted as a ` +
          `nested member by its parent's Phase 1B...`
      );
      await afterImport(
        'The no-op tag update moving its CloudFormation stack out of IMPORT_COMPLETE',
        'imported',
        () => flipStackToUpdateComplete(deps.cfnClient, plan.cfnName, stackParameters, stackTags)
      );
    }

    const rewrittenNestedRows = new Map<string, Record<string, unknown>>();
    if (plan.nestedStackRows.length > 0) {
      guard?.stopIfInterrupted(
        () =>
          `Interrupted after the Phase 1A IMPORT of ${named} completed.\n` +
          `${nestedResumeTail(i, 'imported')}\n`
      );
      // Leaf copies must match Phase 1A's: an IMPORT changeset may not change a resource the stack
      // already holds.
      const phase1BTemplate = filterTemplateForImport(
        plan.template,
        plan.phase1Imports,
        false,
        plan.state.resources
      );
      injectDeletionPolicyForImport(phase1BTemplate);
      const phase1BResources: ResourceToImport[] = [];
      const phase1BKept = new Set([
        ...plan.phase1Imports.map((p) => p.logicalId),
        ...plan.nestedStackRows.map((r) => r.logicalId),
      ]);

      for (const row of plan.nestedStackRows) {
        const childArn = cfnArnByCdkdName.get(row.childStackName);
        if (!childArn) {
          throw new Error(
            `runPerStackImportLoop: nested-stack child ${quotedOrNotShown(row.childStackName)} has no ` +
              `recorded CFn ARN when processing parent ${quotedOrNotShown(plan.cdkdName)}. Leaf-first ` +
              `iteration order should have IMPORTed the child first — this is a cdkd bug.`
          );
        }
        const childCfnName = cfnStackNameOf(row.childStackName);

        // The adopted row's TemplateURL must match the template AWS holds for the child
        // (GetTemplate), not the local synth.
        const preparing = adoptionPreparingLabel(row.logicalId);
        const childTemplateBody = await afterImport(preparing, 'imported', () =>
          fetchCfnStackTemplate(deps.cfnClient, childCfnName)
        );
        const uploaded = await afterImport(preparing, 'imported', () =>
          uploadCfnTemplate({
            bucket: deps.uploadOpts.stateBucket,
            body: childTemplateBody,
            stackName: `${plan.cdkdName}__nested__${row.logicalId}`,
            // GetTemplate(Processed) always returns JSON, whatever the synth format.
            format: 'json',
            ...(deps.uploadOpts.s3ClientOpts && { s3ClientOpts: deps.uploadOpts.s3ClientOpts }),
          })
        );
        uploadCleanups.push(uploaded.cleanup);

        // The row's Tags must match the child's live tags (including cdkd:nested-export-flip), or
        // the nested import fails at execute time.
        const childTagsDesc = await afterImport(preparing, 'imported', () =>
          deps.cfnClient.send(new DescribeStacksCommand({ StackName: childCfnName }))
        );
        const childActualTags = childTagsDesc.Stacks?.[0]?.Tags ?? [];

        const originalRow = getResourceFromTemplate(plan.template, row.logicalId);
        if (!originalRow) {
          throw new Error(
            `runPerStackImportLoop: parent template for ${quotedOrNotShown(plan.cdkdName)} has no ` +
              `resource ${quotedOrNotShown(row.logicalId)}. State and template are out of sync.`
          );
        }
        const rewrittenRow = injectRetainAndRewriteTemplateUrl(
          originalRow,
          uploaded.url,
          childActualTags
        );
        // The row's DependsOn may name a resource phase 2 creates; phase 2 keeps the unfiltered
        // row.
        (phase1BTemplate['Resources'] as Record<string, unknown>)[row.logicalId] =
          withoutDependsOnOutside(
            nestedRowWithPhase1References(
              plan.template,
              row.logicalId,
              rewrittenRow,
              plan.state.resources,
              phase1BKept
            ),
            phase1BKept
          );
        rewrittenNestedRows.set(row.logicalId, rewrittenRow);

        phase1BResources.push({
          ResourceType: NESTED_STACK_RESOURCE_TYPE,
          LogicalResourceId: row.logicalId,
          ResourceIdentifier: { StackId: childArn },
        });
      }

      try {
        await submitImportChangeSet(
          deps.cfnClient,
          plan.cfnName,
          phase1BTemplate,
          phase1BResources,
          stackParameters,
          plan.templateFormat,
          deps.uploadOpts,
          guard &&
            importChangeSetInterrupt(guard, {
              what: `The Phase 1B change set adopting the nested children of ${named}`,
              cfnStackName: plan.cfnName,
              newStack: false,
              unexecuted: () => `${nestedResumeTail(i, 'imported')}\n`,
              done: () => nestedResumeTail(i, 'adopted'),
              failed: () => nestedResumeTail(i, 'imported'),
            })
        );
      } catch (err) {
        if (err instanceof ImportChangeSetInterruptedError) {
          throw importInterruptedError(err, {
            head: `Interrupted before the Phase 1B change set adopting the nested children of ${named} was executed.`,
            cfnStackName: plan.cfnName,
            newStack: false,
            tail: `${nestedResumeTail(i, 'imported')}\n`,
          });
        }
        // Print each name through quotedOrNotShown: a planted cdkd name can otherwise run as shell
        // when this message is pasted.
        const importedSummary =
          importedStacks.length > 0
            ? importedStacks
                .map(
                  (s) =>
                    `${quotedOrNotShown(s.cdkdStackName)} → ${quotedOrNotShown(s.cfnStackName)}`
                )
                .join(', ')
            : '(none)';
        throw new Error(
          `Phase 1B (nested-child adoption) IMPORT changeset failed for parent ` +
            `${quotedOrNotShown(plan.cdkdName)} (CFn name ${quotedOrNotShown(plan.cfnName)}). The parent CFn stack ` +
            `exists with its ${plan.phase1Imports.length} leaf resource(s); ` +
            `${plan.nestedStackRows.length} nested-child adoption(s) did NOT complete. ` +
            `Stacks IMPORTed so far (each a CFn stack): ${importedSummary}. ` +
            `cdkd state for every stack in the tree is preserved. To recover, fix the ` +
            `underlying cause (typically a template-match validation error per AWS-docs ` +
            `"Nested stack import validation"), then re-attempt the parent-side nested ` +
            `adoption by hand via the AWS console or CLI, per the AWS docs "Nest an existing ` +
            `stack" procedure. Do NOT run cdkd destroy on the tree: that would tear down the ` +
            `live AWS resources. ` +
            `Cause: ${displayAwsMessage(describeAwsFailure(err).detail)}\n` +
            nestedResumeTail(i, 'imported'),
          { cause: err instanceof Error ? err : undefined }
        );
      }
      logger.info(
        `  ✓ Phase 1B: parent ${quotedOrNotShown(plan.cfnName)} adopted ${plan.nestedStackRows.length} ` +
          `nested child(ren) via UPDATE-IMPORT.`
      );
      guard?.stage({ forceQuit: () => `${nestedResumeTail(i, 'adopted')}\n` });

      if (plan.cdkdName !== rootStackName) {
        logger.info(
          `  Flipping ${quotedOrNotShown(plan.cfnName)} back to UPDATE_COMPLETE so its own parent's ` +
            `Phase 1B can adopt it...`
        );
        await afterImport(
          'The no-op tag update moving its CloudFormation stack back out of IMPORT_COMPLETE ' +
            'after its nested-child adoption',
          'adopted',
          () => flipStackToUpdateComplete(deps.cfnClient, plan.cfnName, stackParameters, stackTags)
        );
      }
    }

    if (plan.recreateBeforePhase2.length > 0 || stackNeedsPhase2(plan)) {
      guard?.stopIfInterrupted(
        () =>
          `Interrupted after the ${plan.nestedStackRows.length > 0 ? 'nested-child adoption' : 'Phase 1A IMPORT'} ` +
          `of ${named} completed.\n${nestedResumeTail(i, 'adopted')}\n`
      );
    }

    const preDeleted: PreDeleteJournal = [];
    const progress = { phase2Sent: false };
    const phase2ForceQuit = (): string =>
      forceQuitPhase2Lines({
        cfnStackName: plan.cfnName,
        phase2Sent: progress.phase2Sent,
        recreate: plan.recreateBeforePhase2,
        journal: preDeleted,
        releases: plan.releases,
      }) + `${nestedResumeTail(i, 'phase2')}\n`;
    const watch =
      plan.recreateBeforePhase2.length > 0 || plan.releases.length > 0
        ? watchPutBackInterrupt({
            journal: preDeleted,
            forceQuit: () => {
              let text = phase2ForceQuit();
              for (const n of leafFirst) {
                text += `${forceQuitRecoveryClause(n.stackName, n.region, args.lockRecovery).trimStart()}\n`;
              }
              return text;
            },
            releaseLocks: () => {
              for (const n of leafFirst) {
                void deps.lockManager.releaseLock(n.stackName, n.region).catch(() => undefined);
              }
            },
          })
        : undefined;
    const endAside = watch ? guard?.standAside() : undefined;
    guard?.stage({ forceQuit: phase2ForceQuit });
    const source = watch ?? guard;
    const phase2Signal = watch ? watch.signal : guard && untilPhase2Sent(guard.signal, progress);
    const interruptedError = async (err?: unknown): Promise<Error> => {
      const putBack = await putBackPreDeleted({
        journal: preDeleted,
        recreate: plan.recreateBeforePhase2,
        ...(progress.phase2Sent && {
          stack: { cfnClient: deps.cfnClient, cfnStackName: plan.cfnName },
        }),
      });
      const hasInline = recreateSplit(plan.recreateBeforePhase2).deleted > 0;
      return new ExportInterruptedError(
        `Interrupted ` +
          (progress.phase2Sent
            ? `during phase 2 (UPDATE)`
            : `before phase 2 (UPDATE) was executed`) +
          ` for cdkd stack ${quotedOrNotShown(plan.cdkdName)} (CFn name ` +
          `${quotedOrNotShown(plan.cfnName)}). Its phase-1 IMPORT succeeded and cdkd state is ` +
          `preserved; run the phase-2 UPDATE by hand with its full synth template.\n` +
          (err !== undefined && !isPhase2InterruptError(err)
            ? `The step in progress also failed: ` +
              `${displayAwsMessage(describeAwsFailure(err).detail)}\n`
            : '') +
          putBack.text +
          (putBack.phase2Completed
            ? `Its phase 2 completed after all: skip that UPDATE, and only clean up its record.\n`
            : '') +
          (hasInline && putBack.restored > 0
            ? `Delete them again right before that UPDATE:\n`
            : hasInline && !progress.phase2Sent
              ? `Delete the inline policies right before that UPDATE (a NoSuchEntity answer means one is already gone):\n`
              : '') +
          (hasInline && (putBack.restored > 0 || !progress.phase2Sent)
            ? preDeleteManualCommands(plan.recreateBeforePhase2)
                .map((line) => `  ${line}\n`)
                .join('')
            : '') +
          (putBack.phase2Completed
            ? ''
            : bucketRules.bucketRulesBeforeRerunLines(plan.releases, '')) +
          nestedResumeTail(i, 'phase2')
      );
    };
    try {
      for (const entry of plan.recreateBeforePhase2) {
        if (source?.interrupted()) throw await interruptedError();
        const handler = PRE_DELETE_HANDLERS[entry.resourceType];
        if (!handler) {
          throw new Error(
            `No pre-delete handler registered for ${plainOrNotShown(entry.resourceType)} ` +
              `(${plainOrNotShown(entry.logicalId)}) in stack ${quotedOrNotShown(plan.cdkdName)}. This is a cdkd bug — the ` +
              `resource is in IMPORT_UNSUPPORTED_RECREATABLE_TYPES but lacks a ` +
              `PRE_DELETE_HANDLERS entry.\n` +
              nestedResumeTail(i, 'adopted')
          );
        }
        logger.info(`  ${preDeleteStepLine(entry)}`);
        try {
          await handler(entry, preDeleted);
        } catch (err) {
          const putBack = await putBackPreDeleted({
            journal: preDeleted,
            recreate: plan.recreateBeforePhase2,
          });
          const msg = describeAwsFailure(err).detail;
          const importedSummary = importedStacks
            .map(
              (s) => `${quotedOrNotShown(s.cdkdStackName)} → ${quotedOrNotShown(s.cfnStackName)}`
            )
            .join(', ');
          throw new Error(
            `Phase 1 (IMPORT) succeeded for cdkd stack ${quotedOrNotShown(plan.cdkdName)} (CFn ` +
              `name ${quotedOrNotShown(plan.cfnName)}); pre-delete of ${plainOrNotShown(entry.logicalId)} ` +
              `(${plainOrNotShown(entry.resourceType)}, physicalId: ` +
              `${recordValueOrNotShown(displayPhysicalId(entry.resourceType, entry.physicalId))}) failed: ${displayAwsMessage(msg)}\n\n` +
              `Stacks IMPORTed so far (each CFn-managed): ${importedSummary}. cdkd state ` +
              `for every stack in the tree is preserved. This stack's IMPORT-unsupported ` +
              `resources may still exist in AWS unmanaged.\n` +
              putBack.text +
              `To recover: fix the failure ` +
              (recreateSplit(plan.recreateBeforePhase2).deleted > 0
                ? `cause, delete the pre-delete resources of this stack by hand:\n` +
                  preDeleteManualCommands(plan.recreateBeforePhase2)
                    .map((line) => `  ${line}\n`)
                    .join('') +
                  `then `
                : `cause, then `) +
              `run the phase-2 UPDATE for ${quotedOrNotShown(plan.cfnName)} by hand with ` +
              `its full synth template.\n` +
              bucketRules.bucketRulesBeforeRerunLines(plan.releases, '') +
              nestedResumeTail(i, 'phase2'),
            { cause: err instanceof Error ? err : undefined }
          );
        }
        logger.info(
          `    ${preDeletedLine(displayPhysicalId(entry.resourceType, entry.physicalId), !deletesBeforePhase2(entry.resourceType))}`
        );
      }

      if (plan.releases.length > 0) {
        const at = { release: plan.releases[0]! };
        try {
          await bucketRules.releaseBucketNotificationRules({
            releases: plan.releases,
            journal: preDeleted,
            stop: () => source?.interrupted() ?? false,
            onBucket: (r) => (at.release = r),
          });
        } catch (err) {
          const putBack = await putBackPreDeleted({
            journal: preDeleted,
            recreate: plan.recreateBeforePhase2,
          });
          throw bucketRules.bucketReleaseFailureError({
            release: at.release,
            err,
            stackLabel: ` for cdkd stack ${quotedOrNotShown(plan.cdkdName)} (CFn name ${quotedOrNotShown(plan.cfnName)})`,
            releases: plan.releases,
            putBackText: putBack.text,
            recreate: plan.recreateBeforePhase2,
            policiesPutBack: putBack.restored,
            phase2Step: `Run the phase-2 UPDATE for ${quotedOrNotShown(plan.cfnName)} by hand with its full synth template.\n`,
            finish: nestedResumeTail(i, 'phase2'),
          });
        }
      }
      if (stackNeedsPhase2(plan)) {
        // Phase 2 must keep the rewritten nested-stack rows (or CFn removes them) and the phase-1
        // identifier overlay (or CFn may REPLACE).
        const phase2Template = applyImportOverlayForPhase2(plan.template, plan.phase1Imports);
        for (const row of plan.nestedStackRows) {
          const overlaidResources = phase2Template['Resources'] as Record<string, unknown>;
          const rewrittenRow = rewrittenNestedRows.get(row.logicalId);
          if (rewrittenRow !== undefined) {
            overlaidResources[row.logicalId] = rewrittenRow;
          }
        }
        try {
          await executeUpdateChangeSet(
            deps.cfnClient,
            plan.cfnName,
            phase2Template,
            stackParameters,
            plan.templateFormat,
            deps.uploadOpts,
            { ...(phase2Signal && { abortSignal: phase2Signal }), progress }
          );
        } catch (err) {
          if (source?.interrupted()) throw await interruptedError(err);
          // A failure before the UPDATE executed changed nothing: no settle wait, and
          // UPDATE_COMPLETE there does not mean phase 2 ran.
          const putBack = await putBackPreDeleted({
            journal: preDeleted,
            recreate: plan.recreateBeforePhase2,
            ...(progress.phase2Sent && {
              stack: { cfnClient: deps.cfnClient, cfnStackName: plan.cfnName },
            }),
          });
          throw new Error(
            `Phase 2 (UPDATE) failed for cdkd stack ${quotedOrNotShown(plan.cdkdName)} (CFn name ` +
              `${quotedOrNotShown(plan.cfnName)}): ` +
              `${displayAwsMessage(describeAwsFailure(err).detail)}. Its ` +
              `phase-1 IMPORT succeeded and cdkd state is preserved; fix the cause and run the ` +
              `phase-2 UPDATE by hand with its full synth template.\n` +
              putBack.text +
              (putBack.phase2Completed
                ? `Its phase 2 completed after all: skip that UPDATE, and only clean up its record.\n`
                : '') +
              (putBack.restored > 0 && recreateSplit(plan.recreateBeforePhase2).deleted > 0
                ? `Delete them again right before that UPDATE:\n` +
                  preDeleteManualCommands(plan.recreateBeforePhase2)
                    .map((line) => `  ${line}\n`)
                    .join('')
                : '') +
              (putBack.phase2Completed
                ? ''
                : bucketRules.bucketRulesBeforeRerunLines(plan.releases, '')) +
              nestedResumeTail(i, 'phase2'),
            { cause: err instanceof Error ? err : undefined }
          );
        }
        logger.info(
          `  ✓ Phase 2: stack ${quotedOrNotShown(plan.cfnName)} updated ` +
            (plan.phase2Creates.length + plan.recreateBeforePhase2.length > 0
              ? `(${plan.phase2Creates.length} non-importable CREATE, ` +
                `${plan.recreateBeforePhase2.length} re-CREATE).`
              : `to the full synthesized template, its Outputs included.`)
        );
      }
    } finally {
      watch?.dispose();
      endAside?.();
    }
    if (source?.interrupted() && i < perStackPlans.length - 1) {
      throw new ExportInterruptedError(
        `Interrupted after ` +
          (plan.recreateBeforePhase2.length > 0 || stackNeedsPhase2(plan) ? `phase 2 of ` : '') +
          `cdkd stack ${quotedOrNotShown(plan.cdkdName)} (CFn name ` +
          `${quotedOrNotShown(plan.cfnName)}) completed; the export stopped before the next stack.\n` +
          nestedResumeTail(i + 1, 'not-started')
      );
    }
    if (source?.interrupted()) {
      logger.info(
        plan.recreateBeforePhase2.length > 0 || stackNeedsPhase2(plan)
          ? 'Interrupted after the last phase 2 completed: finishing the export.'
          : 'Interrupted after the last stack was imported: finishing the export.'
      );
    }
    if (i === perStackPlans.length - 1) {
      guard?.stage({
        notice: FINISHING_NOTICE,
        forceQuit: () =>
          finishingLines(
            perStackPlans.map((p) => ({
              cfnStackName: p.cfnName,
              orphan: orphanCommandFor(p.cdkdName, p.region, args.lockRecovery),
            }))
          ),
      });
    }

    if (plan.cdkdName === rootStackName) {
      await applyExportedStackTags(deps.cfnClient, plan.cfnName, stackParameters, stackTags);
    }
  }

  const stateDeletionFailures: Array<{ stackName: string; region: string; reason: string }> = [];
  for (const node of leafFirst) {
    try {
      const exported = perStackPlans.find((p) => p.cdkdName === node.stackName)?.state;
      await removeExportedStackRecord(
        deps.stateBackend,
        deps.exportIndexStore,
        node.stackName,
        node.region,
        exported,
        logger
      );
      const receiverId = exported?.signalReceiverStackId;
      if (typeof receiverId === 'string') {
        await deleteSignalReceiver(deps.cfnClient, receiverId, logger);
      }
      logger.info(
        `cdkd state for ${quotedOrNotShown(node.stackName)} (${quotedRegion(node.region)}) removed.`
      );
    } catch (err) {
      stateDeletionFailures.push({
        stackName: node.stackName,
        region: node.region,
        reason: describeAwsFailure(err).detail,
      });
      const orphan = orphanCommandFor(node.stackName, node.region, args.lockRecovery);
      logger.warn(
        `Failed to delete cdkd state for ${quotedOrNotShown(node.stackName)} ` +
          `(${quotedRegion(node.region)}): ` +
          `${safeDetail(err)}. ` +
          `The stack IS CFn-managed; clean up its state record.${orphan.note}\n` +
          `Clean up with: ${orphan.command}`
      );
    }
  }
  if (stateDeletionFailures.length > 0) {
    const lines = stateDeletionFailures
      .map(
        (f) =>
          `  - ${quotedOrNotShown(`cdkd/${f.stackName}/${f.region}/state.json`)}: ` +
          `${safeDetail(f.reason)}`
      )
      .join('\n');
    throw new Error(
      `${stateDeletionFailures.length} cdkd state record(s) could not be deleted after a ` +
        `successful per-stack IMPORT loop. Every stack in the tree IS CFn-managed (the ` +
        `migration succeeded AWS-side); orphan state remains under:\n${lines}\n` +
        // The recovery command must keep --stack-region: without it the record is dropped in EVERY
        // region.
        `Recover with the command below, once per record.` +
        spacedAccountClause(args.lockRecovery, 'the command below prints') +
        `\nRecover with: ${
          pasteableCommand('cdkd state orphan', [
            { hole: 'stack' },
            { flag: '--stack-region', hole: 'region' },
            ...accountArgs(args.lockRecovery),
          ]).command
        }`
    );
  }

  if (sessionIntrinsicSkipped.size > 0) {
    const detail = [...sessionIntrinsicSkipped.entries()]
      .map(
        ([cdkdName, params]) =>
          `${quotedOrNotShown(cdkdName)} (${params.map((n) => quotedOrNotShown(n)).join(', ')})`
      )
      .join('; ');
    logger.warn(
      `${sessionIntrinsicSkipped.size} stack(s) had intrinsic-valued Parameter(s) that cdkd ` +
        `could not resolve at IMPORT time: ${detail}. Verify each child template's Parameter ` +
        `Default values cover these before the first 'cdk deploy'.`
    );
  }

  return { outcome: 'success', importedStacks };
}
