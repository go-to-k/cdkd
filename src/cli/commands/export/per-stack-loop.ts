import { pasteableCommand } from '../../../utils/pasteable-command.js';
import { isPasteableIdent, safeMsg } from '../../../utils/display-safe.js';
import {
  refuseMalformedResourcePropertiesForExport,
  refuseMalformedResourcesForExport,
} from '../../../state/malformed-resources-bag.js';
import { type Parameter } from '@aws-sdk/client-cloudformation';
import { withSharedDrainBudget } from '../../../deployment/drain-budget.js';
import { getLogger } from '../../../utils/logger.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import type { StackExportsRemover } from '../../../state/stack-record-removal.js';
import { S3StateBackend } from '../../../state/s3-state-backend.js';
import { LockManager } from '../../../state/lock-manager.js';
import {
  buildLockContentionMessage,
  type LockRecoveryContext,
} from '../../../state/lock-contention-message.js';
import { IntrinsicFunctionResolver } from '../../../deployment/intrinsic-function-resolver.js';
import { AwsClients } from '../../../utils/aws-clients.js';
import { type TemplateFormat } from '../../yaml-cfn.js';
import { withPasteableAwsProfile } from '../../../utils/pasteable-aws-profile.js';
import { type ChangeSetUploadOpts, runTemplateUploadCleanup } from './changeset.js';
import {
  type CdkdStateStackTree,
  orphanCommandFor,
  quotedOrNotShown,
  quotedRegion,
  safeDetail,
} from './render.js';
import {
  buildPerStackImportNodes,
  cdkd2cfnStackName,
  flattenCdkdStateTreeLeafFirst,
  nestedNodes,
  refuseStateChangedSincePlan,
} from './stack-tree.js';
import { CHILD_LOCK_RETRY_DELAY_MS, CHILD_LOCK_RETRY_MAX_ATTEMPTS } from './plan-types.js';
import {
  SsmChildParameterRefusalError,
  buildResolvedParametersPerStack,
  parameterValuesOf,
  ssmParameterReader,
} from './parameters.js';
import { blockedMigrationTail, buildImportPlan, groupBlockedReasons } from './import-plan.js';
import { phase1StackLabel, preflightPhase1References } from './phase1-references.js';
import {
  preDeleteListingLines,
  recreateConfirmNote,
  recreateSummary,
  resumePreDeleteBlock,
} from './pre-delete.js';
import { assertCfnStackAbsent, awsStackNameArg, confirmPrompt } from './command-helpers.js';
import { type ExportInterruptGuard } from './interrupt-guard.js';
import { runPerStackImportPhases } from './per-stack-phases.js';
import {
  bucketNotificationConfirmNote,
  bucketNotificationPlanLines,
  bucketRulesBeforeRerunLines,
  planBucketNotificationReleases,
} from './bucket-notification-release.js';
import { type PerStackPlan, stackNeedsPhase2 } from './per-stack-plan.js';
import { exportedStackTagsByStack, refuseFlipTagBudget } from './exported-stack-tags.js';

export interface ImportedStackRecord {
  cdkdStackName: string;
  cfnStackName: string;
  cfnStackArn: string;
}

export interface PerStackImportLoopResult {
  outcome: 'success' | 'dry-run' | 'cancelled';
  importedStacks: ImportedStackRecord[];
}

export interface RunPerStackImportLoopDeps {
  cfnClient: AwsClients['cloudFormation'];
  ec2Client?: AwsClients['ec2'];
  /**
   * REQUIRED so a caller cannot drop it and leave a nested child's SSM-typed parent Parameter row
   * to refuse.
   */
  ssmClient: AwsClients['ssm'];
  stateBackend: S3StateBackend;
  exportIndexStore: StackExportsRemover;
  lockManager: LockManager;
  uploadOpts: ChangeSetUploadOpts;
  lockOwner: string;
  /**
   * Called once, after confirmation and before the first change, only if some phase 2 creates a
   * custom resource; a throw ends the run with nothing changed.
   */
  publishAssets: () => Promise<unknown>;
}

export interface RunPerStackImportLoopOptions {
  dryRun: boolean;
  yes: boolean;
  includeNonImportable: boolean;
  recreateImportUnsupported: boolean;
  skipImportSupportPreflight?: boolean;
}

export async function runPerStackImportLoop(args: {
  rootStackName: string;
  rootRegion: string;
  rootStackInfoNestedTemplates: Record<string, string>;
  rootTemplateFormat: TemplateFormat;
  tree: CdkdStateStackTree;
  rootTemplate: Record<string, unknown>;
  cfnStackNameOverrides: {
    root?: string | undefined;
    childMap: Map<string, string>;
  };
  rootParameters: Parameter[];
  rootStackTags?: Readonly<Record<string, string>> | undefined;
  deps: RunPerStackImportLoopDeps;
  options: RunPerStackImportLoopOptions;
  lockRecovery: LockRecoveryContext;
  interruptGuard?: ExportInterruptGuard | undefined;
}): Promise<PerStackImportLoopResult> {
  const logger = getLogger();
  const {
    rootStackName,
    rootRegion,
    rootStackInfoNestedTemplates,
    rootTemplateFormat,
    tree,
    rootTemplate,
    cfnStackNameOverrides,
    rootParameters,
    deps,
    options,
  } = args;

  const cfnStackNameOf = (cdkdName: string): string => {
    if (cdkdName === rootStackName) {
      return cfnStackNameOverrides.root ?? cdkd2cfnStackName(cdkdName);
    }
    return (
      cfnStackNameOverrides.childMap.get(cdkdName) ??
      cdkd2cfnStackName(cdkdName, (name) => nodesByCdkdName.get(name)?.state)
    );
  };

  const nodesByCdkdName = buildPerStackImportNodes(
    rootStackName,
    rootTemplate,
    rootStackInfoNestedTemplates,
    rootTemplateFormat,
    tree,
    args.lockRecovery
  );
  const leafFirst = flattenCdkdStateTreeLeafFirst(tree);

  for (const n of leafFirst) {
    if (!nodesByCdkdName.has(n.stackName)) {
      throw new Error(
        `runPerStackImportLoop: missing per-stack template for ${quotedOrNotShown(n.stackName)} — ` +
          `tree node has cdkd state but no synth template was loaded. This is a cdkd bug.`
      );
    }
  }

  for (const n of leafFirst) {
    const meta = nodesByCdkdName.get(n.stackName)!;
    refuseMalformedResourcesForExport(
      meta.state,
      meta.cdkdStackName,
      meta.region,
      args.lockRecovery
    );
    refuseMalformedResourcePropertiesForExport(
      meta.state,
      meta.cdkdStackName,
      meta.region,
      args.lockRecovery
    );
  }

  const perStackPlans: PerStackPlan[] = [];
  // Parameters resolve ROOT-FIRST (child values read the parent's), from one resolution shared by
  // the IAM::Policy check and each changeset.
  const paramResolver = new IntrinsicFunctionResolver(rootRegion);
  const resolveAll = (): Promise<{
    paramsByCdkdName: Map<string, Parameter[]>;
    intrinsicSkippedByCdkdName: Map<string, string[]>;
  }> =>
    withSharedDrainBudget(() =>
      buildResolvedParametersPerStack({
        rootStackName,
        rootParameters,
        perStackNodes: leafFirst.map((n) => {
          const meta = nodesByCdkdName.get(n.stackName)!;
          return { cdkdName: meta.cdkdStackName, template: meta.template, state: meta.state };
        }),
        tree,
        resolver: paramResolver,
        stateBackend: deps.stateBackend,
        readSsmParameter: ssmParameterReader(deps.ssmClient),
      })
    );
  let resolved: Awaited<ReturnType<typeof resolveAll>>;
  try {
    resolved = await resolveAll();
  } catch (err) {
    // A dry run warns and plans without child values; a real run must still refuse, since it would
    // submit them.
    const message = describeAwsFailure(err).detail;
    const plannable =
      message.startsWith('buildResolvedParametersPerStack:') ||
      err instanceof SsmChildParameterRefusalError;
    if (!options.dryRun || !plannable) throw err;
    logger.warn(
      safeMsg`${message} --dry-run plans without the nested stacks' Parameter values; a real run ` +
        `refuses here.`
    );
    resolved = {
      paramsByCdkdName: new Map([[rootStackName, rootParameters]]),
      intrinsicSkippedByCdkdName: new Map(),
    };
  }
  const { paramsByCdkdName, intrinsicSkippedByCdkdName: sessionIntrinsicSkipped } = resolved;
  for (const [cdkdName, skipped] of sessionIntrinsicSkipped) {
    logger.warn(
      `  Child ${quotedOrNotShown(cdkdName)}: could not resolve intrinsic-valued Parameter(s) ` +
        `${skipped.map((n) => quotedOrNotShown(n)).join(', ')} at IMPORT time. The child ` +
        `template's Parameter Default ` +
        `values must cover these — otherwise CFn will reject the IMPORT.`
    );
  }

  for (const node of leafFirst) {
    const meta = nodesByCdkdName.get(node.stackName)!;
    const plan = await buildImportPlan(
      meta.state,
      meta.template,
      deps.cfnClient,
      meta.cdkdStackName,
      {
        recreateImportUnsupported: options.recreateImportUnsupported,
        skipImportSupportPreflight: options.skipImportSupportPreflight === true,
        ...(deps.ec2Client && { ec2Client: deps.ec2Client }),
        rootStackName,
        parameterValues: parameterValuesOf(paramsByCdkdName.get(meta.cdkdStackName) ?? []),
        parametersFromCli: meta.cdkdStackName === rootStackName,
      }
    );
    if (plan.blocked.length > 0) {
      const lines = groupBlockedReasons(plan.blocked);
      throw new Error(
        // The message is multi-line: never print the minted stack name raw, a planted newline
        // forges a blocked-resource row.
        `Stack ${quotedOrNotShown(meta.cdkdStackName)} has ` +
          `${new Set(plan.blocked.map((b) => b.logicalId)).size} resource(s) that block ` +
          `migration:\n${lines.join('\n')}\n${blockedMigrationTail(plan.blocked)}`
      );
    }
    preflightPhase1References({
      template: meta.template,
      importedLogicalIds: plan.phase1Imports.map((p) => p.logicalId),
      records: meta.state.resources,
      nestedRowLogicalIds: plan.nestedStackRows.map((r) => r.logicalId),
      listOnDryRun: options.dryRun,
      label: phase1StackLabel(meta.cdkdStackName),
      info: (line) => logger.info(line),
    });
    perStackPlans.push({
      cdkdName: meta.cdkdStackName,
      cfnName: cfnStackNameOf(meta.cdkdStackName),
      region: meta.region,
      template: meta.template,
      templateFormat: meta.templateFormat,
      state: meta.state,
      phase1Imports: plan.phase1Imports,
      phase2Creates: plan.phase2Creates,
      recreateBeforePhase2: plan.recreateBeforePhase2,
      releases: await planBucketNotificationReleases(
        plan.phase2Creates,
        meta.state.resources,
        meta.region
      ),
      nestedStackRows: plan.nestedStackRows,
    });
  }

  const stackTagsByCdkdName = exportedStackTagsByStack(
    perStackPlans,
    rootStackName,
    args.rootStackTags,
    (line) => logger.warn(line)
  );
  refuseFlipTagBudget(stackTagsByCdkdName, rootStackName);
  const totalPhase2Creates = perStackPlans.reduce((acc, p) => acc + p.phase2Creates.length, 0);
  const totalRecreate = perStackPlans.reduce((acc, p) => acc + p.recreateBeforePhase2.length, 0);

  logger.info('');
  logger.info(
    `Migrating cdkd nested-stack tree rooted at ${quotedOrNotShown(rootStackName)} → CloudFormation ` +
      `(${perStackPlans.length} stack(s), leaf-first):`
  );
  for (const plan of perStackPlans) {
    logger.info(
      `  [${quotedOrNotShown(plan.cdkdName)}] → CFn stack ${quotedOrNotShown(plan.cfnName)}: ` +
        `${plan.phase1Imports.length} leaf import(s)` +
        (plan.nestedStackRows.length > 0
          ? `, ${plan.nestedStackRows.length} nested-child adoption(s)`
          : '') +
        (plan.phase2Creates.length > 0 ? `, ${plan.phase2Creates.length} phase-2 CREATE(s)` : '') +
        (plan.recreateBeforePhase2.length > 0
          ? `, ${recreateSummary(plan.recreateBeforePhase2)}`
          : '') +
        (plan.phase2Creates.length + plan.recreateBeforePhase2.length === 0 &&
        stackNeedsPhase2(plan)
          ? ', a phase-2 UPDATE restoring its Outputs'
          : '')
    );
    for (const r of plan.recreateBeforePhase2) {
      for (const line of preDeleteListingLines(r)) logger.info(`    ${line}`);
    }
    for (const line of bucketNotificationPlanLines(plan.releases))
      logger.info(safeMsg`    ${line}`);
  }
  logger.info('');

  if (totalPhase2Creates > 0 && !options.includeNonImportable) {
    if (options.dryRun) {
      logger.warn(
        `${totalPhase2Creates} non-importable resource(s) (Custom::*) across the tree. ` +
          `A real run would require --include-non-importable for phase-2 CFn CREATE (re-invokes ` +
          `each Custom Resource's backing Lambda onCreate handler — ensure idempotent).`
      );
      logger.info('--dry-run: no CloudFormation changesets will be created.');
      return { outcome: 'dry-run', importedStacks: [] };
    }
    throw new Error(
      `${totalPhase2Creates} non-importable resource(s) (Custom::*) across the cdkd ` +
        `nested-stack tree. Pass --include-non-importable to run a per-stack 2-phase migration ` +
        `(phase 1 imports the importable resources for each stack; phase 2 CFn-CREATEs the ` +
        `non-importable ones per stack, which re-invokes each Custom Resource's onCreate ` +
        `handler — make sure those are idempotent). Or destroy the Custom Resources first.`
    );
  }

  for (const plan of perStackPlans) {
    await assertCfnStackAbsent(deps.cfnClient, plan.cfnName, plan.cdkdName);
  }

  if (options.dryRun) {
    logger.info('--dry-run: no CloudFormation changesets will be created.');
    return { outcome: 'dry-run', importedStacks: [] };
  }

  if (!options.yes) {
    const phase2Note =
      totalPhase2Creates > 0
        ? ` Phase 2 will CREATE ${totalPhase2Creates} non-importable resource(s) across the tree.`
        : '';
    const recreateNote = recreateConfirmNote(
      perStackPlans.flatMap((p) => p.recreateBeforePhase2),
      'see the plan above for the affected resources, and for any marked as not confirmed to be re-created'
    );
    const ok = await confirmPrompt(
      `Create ${perStackPlans.length} CloudFormation stack(s) by importing the cdkd ` +
        `nested-stack tree rooted at ${quotedOrNotShown(rootStackName)} (${quotedRegion(rootRegion)}) — ` +
        `leaf-first, per-stack IMPORT loop.` +
        phase2Note +
        bucketNotificationConfirmNote(perStackPlans.reduce((n, p) => n + p.releases.length, 0)) +
        recreateNote +
        (totalRecreate > 0
          ? ` All other AWS resources are unchanged.`
          : ` AWS resources are unchanged.`) +
        ` cdkd state for every adopted stack will be deleted on success.`
    );
    if (!ok) {
      logger.info('Migration cancelled. cdkd state and CloudFormation are unchanged.');
      return { outcome: 'cancelled', importedStacks: [] };
    }
  }

  if (totalPhase2Creates > 0) await deps.publishAssets();

  const acquiredChildLocks: Array<{ stackName: string; region: string }> = [];
  try {
    for (const node of leafFirst) {
      if (node.stackName === rootStackName) continue;
      // acquireLockWithRetry throws (never returns false) on terminal failure.
      try {
        await deps.lockManager.acquireLockWithRetry(
          node.stackName,
          node.region,
          deps.lockOwner,
          'export',
          CHILD_LOCK_RETRY_MAX_ATTEMPTS,
          CHILD_LOCK_RETRY_DELAY_MS
        );
      } catch (err) {
        throw new Error(
          await buildLockContentionMessage({
            lockManager: deps.lockManager,
            stackName: node.stackName,
            region: node.region,
            subject: 'nested-stack child',
            heldClause: 'another cdkd process held it through the retry window',
            recovery: args.lockRecovery,
            suffix: 'No CloudFormation changeset has been submitted; cdkd state is unchanged.',
          }),
          { cause: err instanceof Error ? err : undefined }
        );
      }
      acquiredChildLocks.push({ stackName: node.stackName, region: node.region });
      args.interruptGuard?.lockHeld(node.stackName, node.region);
    }
    await Promise.all(
      nestedNodes(tree).map((node) => refuseStateChangedSincePlan(deps.stateBackend, node))
    );

    const cfnArnByCdkdName = new Map<string, string>();
    const uploadCleanups: Array<() => Promise<void>> = [];
    const importedStacks: ImportedStackRecord[] = [];

    // A re-run never resumes, so clean up stack i's cdkd record only after finishing it by hand:
    // it alone records what phase 2 creates.
    const nestedResumeTail = (
      i: number,
      failed: 'phase1' | 'not-started' | 'imported' | 'adopted' | 'phase2'
    ): string => {
      const plan = perStackPlans[i]!;
      const completed = perStackPlans.slice(0, i);
      const notYetImported = perStackPlans
        .slice(i + 1)
        .map((p) => quotedOrNotShown(p.cdkdName))
        .join(', ');
      // Name the stack only if plain: a $(...) override still runs when pasted, even in JSON
      // quotes. A withheld name's note goes on the line above its command.
      const orphanLines = (plans: readonly PerStackPlan[]): string =>
        plans
          .map((p) => {
            const orphan = orphanCommandFor(p.cdkdName, p.region, args.lockRecovery);
            const target = isPasteableIdent(p.cfnName)
              ? `CloudFormation stack ${p.cfnName}`
              : 'a CloudFormation stack whose name is not a plain identifier';
            const note = orphan.note ? `\n  For the record targeting ${target}:${orphan.note}` : '';
            return `${note}\n  ${orphan.command}`;
          })
          .join('');
      const toImport = failed === 'phase1' || failed === 'not-started';
      const refusal =
        failed === 'not-started'
          ? `Re-running cdkd export is refused for the whole tree: CloudFormation stacks now ` +
            `exist for every stack IMPORTed before this one. `
          : failed !== 'phase1'
            ? `Re-running cdkd export is refused for the whole tree: CloudFormation stacks now ` +
              `exist for this stack and every one IMPORTed before it. `
            : completed.length > 0
              ? `Re-running cdkd export is refused for the whole tree: CloudFormation stacks now ` +
                `exist for every stack IMPORTed before this one, and this stack's may exist too ` +
                `(a failed IMPORT can leave it behind). `
              : // Never suggest deleting a mid-IMPORT stack unchecked: the IMPORT template has
                // DeletionPolicy: Delete, so imported resources would go.
                `No stack was imported. A failed IMPORT can leave CloudFormation stack ` +
                `${quotedOrNotShown(plan.cfnName)} behind, and a re-run is refused while ` +
                `it exists. Check that it holds no resources:\n  ${
                  pasteableCommand(
                    withPasteableAwsProfile('aws cloudformation list-stack-resources'),
                    [awsStackNameArg(plan.cfnName)]
                  ).command
                }\nthen delete it, and re-run with: ${
                  pasteableCommand('cdkd export', [{ value: rootStackName, hole: 'stack' }]).command
                }\n`;
      if (failed === 'phase1' && completed.length === 0) return refusal.trimEnd();
      const hasPhase2 = stackNeedsPhase2(plan);
      const steps = [
        ...(toImport ? ['IMPORT'] : []),
        ...(failed === 'imported' && plan.nestedStackRows.length > 0
          ? ['nested-child adoption']
          : []),
        ...(failed === 'phase2' || hasPhase2 ? ['phase 2'] : []),
        // Without a phase-2 UPDATE, a non-root stack stays IMPORT_COMPLETE, which its parent
        // cannot adopt; the no-op tag update comes LAST.
        ...(plan.cdkdName !== rootStackName && failed !== 'phase2' && !hasPhase2
          ? [
              'closing no-op tag update (which moves it out of IMPORT_COMPLETE, for the adoption by its parent)',
            ]
          : []),
        ...(plan.cdkdName !== rootStackName &&
        failed !== 'phase2' &&
        hasPhase2 &&
        plan.phase2Creates.length + plan.recreateBeforePhase2.length === 0
          ? [
              'closing no-op tag update if CloudFormation answers that phase 2 with no changes (which moves it out of IMPORT_COMPLETE, for the adoption by its parent)',
            ]
          : []),
      ];
      const preDeletes =
        failed !== 'phase2'
          ? resumePreDeleteBlock(plan.recreateBeforePhase2) +
            bucketRulesBeforeRerunLines(plan.releases, '')
          : '';
      return (
        refusal +
        (completed.length > 0
          ? `These stacks finished phase 2 but still have cdkd state, which the export deletes ` +
            `only at its end — clean each up now, so a later cdkd destroy does not delete ` +
            `CloudFormation-managed resources:${orphanLines(completed)}\n`
          : '') +
        preDeletes +
        (steps.length === 0
          ? `This stack needs no further IMPORT, adoption or phase 2; clean up its record the same way:`
          : `Once this stack's ${steps.join(' and ')} ` +
            `${steps.length > 1 ? 'succeed' : 'succeeds'} by hand, clean up its record the ` +
            `same way` +
            (toImport && plan.nestedStackRows.length > 0
              ? ` (its IMPORT must also adopt its already-imported nested children, per the AWS ` +
                `docs "Nest an existing stack" procedure)`
              : '') +
            `:`) +
        `${orphanLines([plan])}\n` +
        `Stacks not yet imported (still cdkd-managed): ${notYetImported || '(none)'}. ` +
        (notYetImported
          ? `cdkd export cannot migrate them now; do it by hand with CloudFormation IMPORT, ` +
            `adopting their nested children per the AWS docs "Nest an existing stack" ` +
            `procedure.`
          : '')
      );
    };

    try {
      return await runPerStackImportPhases({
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
      });
    } finally {
      // Best-effort: CFn copies child templates at CreateChangeSet, so these S3 objects are no
      // longer needed.
      for (const cleanup of uploadCleanups) {
        await runTemplateUploadCleanup(cleanup, deps.uploadOpts.stateBucket);
      }
    }
  } finally {
    for (let i = acquiredChildLocks.length - 1; i >= 0; i--) {
      const lock = acquiredChildLocks[i]!;
      await deps.lockManager.releaseLock(lock.stackName, lock.region).then(
        () => args.interruptGuard?.lockReleased(lock.stackName, lock.region),
        (err) => {
          logger.warn(
            `Failed to release lock for ${quotedOrNotShown(lock.stackName)} ` +
              `(${quotedRegion(lock.region)}): ${safeDetail(err)}`
          );
        }
      );
    }
  }
}
