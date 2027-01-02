import { refuseUnsettledKeyHoldsOf } from '../../../deployment/unsettled-key-holds.js';
import { withSharedDrainBudget } from '../../../deployment/drain-budget.js';
import {
  prepareCloudFormationStackRetirement,
  deleteRetiredCloudFormationStack,
  findReplacedCfnResources,
  SUPERSEDED_COPY_HINT,
  cfnFailureText,
  type ReplacedCfnResource,
  getCloudFormationResourceTree,
  NESTED_STACK_RESOURCE_TYPE,
  type CfnStackResourceTree,
} from '../retire-cfn-stack.js';
import { readDeployedParameters } from '../import-deployed-parameters.js';
import { namesAnyDeclaredParameter } from '../../../analyzer/parameter-dependence.js';
import { displaySafe, safeMsg } from '../../../utils/display-safe.js';
import { cdkdRemedy } from '../../../utils/pasteable-command.js';
import { logicalIdShown } from '../../../provisioning/composite-id.js';
import { nullPrototypeRecord } from '../../../utils/own-keys.js';
import type { StackState } from '../../../types/state.js';
import { throwIfInterruptHeld } from '../../../state/lock-interrupt-guard.js';
import { CdkdError } from '../../../utils/error-handler/base-errors.js';
import { refuseMalformedResourceEntriesForImportSave } from '../../../state/malformed-resources-bag.js';
import {
  confirmPrompt,
  importOne,
  refuseIncompleteImport,
  printSummary,
  refuseLostReplacedRows,
  warnMigrationOrphans,
} from './import-one.js';
import { importNestedStackChildrenRecursive, synthesizeNestedStackArn } from './nested.js';
import { refuseImportOfKeysHeldElsewhere } from './held-key-elsewhere.js';
import { importConditionVerdictsOf, NO_PARENT_FED_PARAMETERS } from './nested-noecho.js';
import {
  parameterIndependentVerdicts,
  planNestedImportChecks,
  refuseNestedImportPropertyViolations,
  type NestedImportCheck,
} from './nested-preflight.js';
import {
  type CaptureArgs,
  captureAfterChildren,
  captureOptionsFor,
} from './capture-with-other-stacks.js';
import { captureObservedForImportedResources } from './observed-capture.js';
import { writeRecordedMapping } from './overrides.js';
import { deployedSideOf } from './deployed-side.js';
import { recordedSpelling } from './recorded-spelling.js';
import { dispatchInRefOrder } from './sibling-refs.js';
import { resolveImportedProperties } from './resolve-properties.js';
import { recordImportedOutputs } from './outputs.js';
import { outputsMayReadNestedStacks, withNestedOutputAttributes } from './nested-outputs.js';
import { warnConsumersOfRenamedMigration } from './renamed-migration-consumers.js';
import type { ExportIndexStore } from '../../../state/export-index-store.js';
import { refuseImportPropertyViolations } from './required-properties.js';
import {
  planDeployedOnlyResources,
  settleDeployedOnly,
  warnUnadoptedDeployedOnly,
  withDeployedOnlyResources,
  withRemovedFromCodeNote,
  withoutRowsHeldByTemplateRows,
  withSettledDependsOn,
  unmanagedTemplateRows,
  type DeployedOnlyPlan,
} from './deployed-only.js';
import {
  dropRecordsHeldElsewhere,
  newMigrationRecordIndex,
  registerStackRecords,
} from './deployed-only-cross-stack.js';
import {
  overlayDeployedProperties,
  migratedNestedStackTags,
  readDeployedStackTags,
  readDeployedTemplate,
  withMigratedNestedStackTags,
  withDeployedDefinitions,
} from './deployed-properties.js';
import { applyStackTagsToTemplate } from '../../../provisioning/stack-tag-targets.js';
import {
  buildStackState,
  claimRegistryMarkerAfterImport,
  dropExcludedDependencies,
  rebuiltLogicalIdsFrom,
  recordImportOnRollbackJournal,
} from './stack-state.js';
import type { ImportRow } from './types.js';
import type { ConsoleLogger } from '../../../utils/logger.js';
import type { LockManager } from '../../../state/lock-manager.js';
import type { S3StateBackend } from '../../../state/s3-state-backend.js';
import type { AssetRedirectMap } from '../../../assets/asset-redirect.js';
import type { LockRecoveryContext } from '../../../state/lock-contention-message.js';
import type { StackInfo } from '../../../synthesis/assembly-reader.js';
import type { AwsClients } from '../../../utils/aws-clients.js';
import type { ProviderRegistry } from '../../../provisioning/provider-registry.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { TemplateParser } from '../../../analyzer/template-parser.js';
import type { collectImportableResources } from './overrides.js';
import type { ImportOptions } from './types.js';
import { registerMigratedStackIds, withMigratedStackId } from './migrated-stack-ids.js';

export interface LockedImportContext {
  options: ImportOptions;
  logger: ConsoleLogger;
  stateBucket: string;
  lockRecovery: LockRecoveryContext;
  stateBackend: S3StateBackend;
  lockManager: LockManager;
  stackInfo: StackInfo;
  targetRegion: string;
  /** The command's region: a legacy record with no region is read there. */
  baseRegion: string;
  regionClients: AwsClients;
  providerRegistry: ProviderRegistry;
  assetRedirect: AssetRedirectMap | undefined;
  stateTemplate: CloudFormationTemplate;
  stackTagsOverride: Readonly<Record<string, string>> | undefined;
  overrides: Map<string, string>;
  userOverrideIds: ReadonlySet<string>;
  autoModeCfnStackName: string | undefined;
  migrationCfnStackName: string | undefined;
  template: CloudFormationTemplate;
  templateParser: TemplateParser;
  resources: ReturnType<typeof collectImportableResources>;
  templateLogicalIds: Set<string>;
  migrationTree: CfnStackResourceTree | undefined;
  accountIdForNestedSynth: string | undefined;
  selectiveMode: boolean;
  existingState: StackState | null;
  existingEtag: string | undefined;
  migrationPending: boolean;
  owner: string;
  exportIndexStore?: ExportIndexStore;
}

const MIGRATION_STOPPED =
  'cdkd state was not written and the CloudFormation stack was not deleted.';

/** Must be called inside the try whose finally releases the stack lock. */
export async function runLockedImport(ctx: LockedImportContext): Promise<void> {
  const {
    options,
    logger,
    stateBucket,
    lockRecovery,
    stateBackend,
    lockManager,
    stackInfo,
    targetRegion,
    baseRegion,
    regionClients,
    providerRegistry,
    assetRedirect,
    stateTemplate,
    stackTagsOverride,
    overrides,
    userOverrideIds,
    autoModeCfnStackName,
    migrationCfnStackName,
    template,
    templateParser,
    resources,
    templateLogicalIds,
    accountIdForNestedSynth,
    selectiveMode,
    existingState,
    existingEtag,
    migrationPending,
    owner,
    exportIndexStore,
  } = ctx;
  let { migrationTree } = ctx;

  // Read deployed templates before dispatch so a failure leaves nothing written.
  let recordTemplate = stateTemplate;
  let dispatchResources = resources;
  let deployedTemplate: CloudFormationTemplate | undefined;
  let deployedOnly: DeployedOnlyPlan = { adoptable: [], blocked: [] };
  let nestedPreRetainTemplates: ReadonlyMap<string, CloudFormationTemplate> = new Map();
  let deployedSourcedIds: ReadonlySet<string> = new Set();
  if (migrationCfnStackName === undefined && autoModeCfnStackName !== undefined) {
    try {
      deployedTemplate = await readDeployedTemplate(
        regionClients.cloudFormation,
        autoModeCfnStackName,
        'Continuing without it.'
      );
    } catch (err) {
      logger.debug(
        `Reading the deployed template of the same-named CloudFormation stack failed (${err instanceof Error ? err.name : typeof err}); continuing without it.`
      );
    }
  }
  if (migrationCfnStackName !== undefined) {
    deployedTemplate = await readDeployedTemplate(
      regionClients.cloudFormation,
      migrationCfnStackName,
      'cdkd state was not written and the CloudFormation stack was not changed.'
    );
    deployedOnly = planDeployedOnlyResources(
      stateTemplate,
      deployedTemplate,
      migrationTree?.resources ?? new Map()
    );
    const overlay = overlayDeployedProperties(
      stateTemplate,
      deployedTemplate,
      logger,
      displaySafe(stackInfo.stackName),
      new Set(deployedOnly.adoptable.map((r) => r.logicalId))
    );
    recordTemplate = withDeployedOnlyResources(overlay.template, deployedOnly.adoptable);
    deployedSourcedIds = new Set([
      ...overlay.recordsDeployed,
      ...deployedOnly.adoptable.map((r) => r.logicalId),
    ]);
    dispatchResources = [
      ...withDeployedDefinitions(resources, overlay),
      ...deployedOnly.adoptable.map(({ logicalId, resource }) => ({ logicalId, resource })),
    ];
    for (const { logicalId, physicalId } of deployedOnly.adoptable) {
      overrides.set(logicalId, physicalId);
    }
  }
  const deployedOnlyIds: ReadonlySet<string> = new Set(
    deployedOnly.adoptable.map((r) => r.logicalId)
  );
  const deployedOnlyResource = new Map(
    deployedOnly.adoptable.map((r) => [r.logicalId, r] as const)
  );
  const importedTemplateRows = (all: readonly ImportRow[]): number =>
    all.filter((r) => r.outcome === 'imported' && !deployedOnlyIds.has(r.logicalId)).length;
  const recordStackTags =
    migrationCfnStackName !== undefined
      ? await readDeployedStackTags(
          regionClients.cloudFormation,
          migrationCfnStackName,
          'cdkd state was not written and the CloudFormation stack was not changed.'
        )
      : (stackTagsOverride ?? stackInfo.tags);
  recordTemplate = await applyStackTagsToTemplate(recordTemplate, recordStackTags, (line) =>
    logger.warn(line)
  );
  const plannedDeployedOnly = deployedOnly;
  const plannedRecordTemplate = recordTemplate;
  // A deployed-only row renamed in code is recorded once, under the template row; no record may
  // name an id state lacks.
  const settleRows = async (dispatched: ImportRow[]): Promise<ImportRow[]> => {
    if (deployedTemplate === undefined || deployedOnlyIds.size === 0) return dispatched;
    const settled = settleDeployedOnly(
      plannedDeployedOnly,
      withoutRowsHeldByTemplateRows(
        logger,
        dispatched,
        deployedOnlyIds,
        displaySafe(stackInfo.stackName)
      ),
      stateTemplate,
      deployedTemplate
    );
    deployedOnly = settled.plan;
    if (settled.adopted.size === deployedOnlyIds.size) {
      recordTemplate = plannedRecordTemplate;
    } else {
      const reOverlay = overlayDeployedProperties(
        stateTemplate,
        deployedTemplate,
        logger,
        displaySafe(stackInfo.stackName),
        settled.adopted
      );
      deployedSourcedIds = new Set([...reOverlay.recordsDeployed, ...settled.adopted]);
      recordTemplate = await applyStackTagsToTemplate(
        withDeployedOnlyResources(
          reOverlay.template,
          settled.plan.adoptable.filter((r) => settled.adopted.has(r.logicalId))
        ),
        recordStackTags,
        (line) => logger.warn(line)
      );
    }
    recordTemplate = withSettledDependsOn(recordTemplate, settled.plan.adoptable);
    return settled.rows;
  };

  const routeConditions = await parameterIndependentVerdicts(stateTemplate, targetRegion);
  const deployedSide = await deployedSideOf(deployedTemplate, dispatchResources, targetRegion);
  let retainApplied = false;
  const collectRows = (): Promise<ImportRow[]> =>
    dispatchInRefOrder(
      dispatchResources,
      overrides,
      async ({ logicalId, resource }, refValues, imported) => {
        // After the Retain update the rows must still be settled: the mapping file holds old ids.
        if (!retainApplied) throwIfInterruptHeld('Nothing was imported.');
        if (selectiveMode && !overrides.has(logicalId)) {
          return {
            logicalId,
            resourceType: resource.Type,
            outcome: 'skipped-out-of-scope',
            reason: 'not in --resource / --resource-mapping (use --auto to include)',
          };
        }

        // NestedStackProvider has no import(): adopt nested rows here with the synthesized ARN, or
        // Ref to them mis-resolves.
        if (
          resource.Type === NESTED_STACK_RESOURCE_TYPE &&
          migrationTree &&
          migrationTree.nested.has(logicalId) &&
          accountIdForNestedSynth
        ) {
          return {
            logicalId,
            resourceType: resource.Type,
            outcome: 'imported',
            physicalId: synthesizeNestedStackArn(
              targetRegion,
              accountIdForNestedSynth,
              stackInfo.stackName,
              logicalId
            ),
          };
        }

        const row = await importOne({
          logicalId,
          resource,
          stackName: stackInfo.stackName,
          region: targetRegion,
          providerRegistry,
          override: refValues.get(logicalId),
          overrides: refValues,
          imported,
          overrideFromCloudFormation: !userOverrideIds.has(logicalId),
          siblings: (id) => {
            const entry = dispatchResources.find((r) => r.logicalId === id);
            const physicalId = refValues.get(id);
            // A sibling still to be looked up can get another id than its old record has.
            if (physicalId === undefined) {
              return entry !== undefined && !selectiveMode
                ? undefined
                : existingState?.resources?.[id];
            }
            return entry && { resourceType: entry.resource.Type, physicalId };
          },
          deployed: deployedSide(logicalId),
          overrideReadsSecret: deployedOnlyResource.get(logicalId)?.idFromSecret === true,
          conditions: routeConditions,
          previous: existingState?.resources?.[logicalId],
        });
        const removed = deployedOnlyResource.get(logicalId);
        return removed !== undefined ? withRemovedFromCodeNote(row, removed) : row;
      },
      deployedSide,
      recordedSpelling(existingState)
    );
  await refuseImportPropertyViolations(
    dispatchResources.filter((r) => !selectiveMode || overrides.has(r.logicalId)),
    undefined,
    'nothing was imported and cdkd state was not written'
  );
  let nestedChecks: NestedImportCheck[] = [];
  if (
    migrationCfnStackName !== undefined &&
    migrationTree !== undefined &&
    migrationTree.nested.size > 0
  ) {
    const planned = await planNestedImportChecks({
      rootStackName: stackInfo.stackName,
      rootNestedTemplates: stackInfo.nestedTemplates ?? nullPrototypeRecord<string>(),
      tree: migrationTree,
      rootSynthTemplate: stateTemplate,
      rootDeployedTemplate: deployedTemplate,
      rootInheritedNoEchoParameters: NO_PARENT_FED_PARAMETERS,
      cfnClient: regionClients.cloudFormation,
      consequence: 'cdkd state was not written and the CloudFormation stack was not changed.',
    });
    nestedChecks = planned.checks;
    nestedPreRetainTemplates = planned.deployedTemplates;
    await refuseNestedImportPropertyViolations(
      nestedChecks,
      1,
      targetRegion,
      'nothing was imported and cdkd state was not written'
    );
    // Before the root's first write; each child is checked again under its own lock.
    await Promise.all(
      nestedChecks.map(async ({ stackName }) =>
        refuseUnsettledKeyHoldsOf(
          stateBackend,
          stackName,
          targetRegion,
          (await stateBackend.getState(stackName, targetRegion))?.state,
          'cdkd import'
        )
      )
    );
  }
  let rows = await settleRows(await collectRows());

  printSummary(rows);
  const warnedDeployedOnly = new Set<string>();
  let unadoptedDeployedOnly = warnUnadoptedDeployedOnly(
    logger,
    deployedOnly,
    rows,
    displaySafe(stackInfo.stackName),
    warnedDeployedOnly
  );

  // Write the mapping before any early return (dry-run, declined prompt, zero imports); a write
  // failure must not abort.
  if (options.recordResourceMapping) {
    writeRecordedMapping(options.recordResourceMapping, rows);
  }

  // Build and re-check state before the dry-run return and prompt: a failed or skipped row keeps
  // its stored, maybe unreadable, record.
  const assembleStackState = (): StackState => {
    const assembled = buildStackState(
      stackInfo.stackName,
      targetRegion,
      rows,
      templateParser,
      recordTemplate,
      existingState,
      selectiveMode
    );
    refuseMalformedResourceEntriesForImportSave(
      assembled,
      stackInfo.stackName,
      targetRegion,
      lockRecovery
    );
    if (migrationCfnStackName !== undefined && migrationTree !== undefined) {
      withMigratedStackId(assembled, migrationTree.stackId, stackInfo.stackName, logger);
      withMigratedNestedStackTags(
        assembled,
        migratedNestedStackTags(
          recordStackTags ?? {},
          deployedTemplate,
          migrationTree.nested.keys()
        )
      );
    }
    return assembled;
  };
  await refuseImportOfKeysHeldElsewhere(stateBackend, rows, {
    stackName: stackInfo.stackName,
    region: targetRegion,
  });
  let stackState = assembleStackState();

  if (options.dryRun) {
    logger.info('--dry-run: state will NOT be written. Re-run without --dry-run to apply.');
    refuseIncompleteImport(rows, userOverrideIds);
    return;
  }

  let importedRows = rows.filter((r) => r.outcome === 'imported');
  if (importedRows.length === 0) {
    logger.warn('No resources were successfully imported. State will not be written.');
    refuseIncompleteImport(rows, userOverrideIds);
    return;
  }

  if (migrationCfnStackName !== undefined) {
    await warnConsumersOfRenamedMigration({
      stateBackend,
      cfnStackName: migrationCfnStackName,
      stackName: stackInfo.stackName,
      region: targetRegion,
      baseRegion,
      logger,
    });
  }

  throwIfInterruptHeld('Nothing was imported.');
  if (!options.yes) {
    const importedCount = importedRows.length;
    const preservedCount =
      selectiveMode && existingState
        ? Object.keys(existingState.resources ?? {}).filter((id) => !overrides.has(id)).length
        : 0;
    const totalAfter = importedCount + preservedCount;
    const breakdown =
      preservedCount > 0 ? ` (${importedCount} new/overwritten + ${preservedCount} preserved)` : '';
    const ok = await confirmPrompt(
      `Write state for ${displaySafe(stackInfo.stackName)} (${displaySafe(targetRegion, { asciiOnly: true })}) ` +
        `with ${totalAfter} resource(s)${breakdown}?`
    );
    if (!ok) {
      logger.info('Import cancelled.');
      return;
    }
  }

  // Retire before the state write: the Retain update can REPLACE resources (e.g. unnamed SSM
  // Document), staling the ids read earlier.
  let retireCfnStack = false;
  let nestedReplaced: ReplacedCfnResource[] = [];
  if (migrationCfnStackName) {
    warnMigrationOrphans(logger, resources.length, importedTemplateRows(rows));
    const preparation = await prepareCloudFormationStackRetirement({
      cfnStackName: migrationCfnStackName,
      cfnClient: regionClients.cloudFormation,
      yes: options.yes,
      stateBucket,
      ...(options.profile && { s3ClientOpts: { profile: options.profile } }),
      ...(migrationTree && { resourceTree: migrationTree }),
    });
    // A declined retirement still writes the confirmed state and leaves the stack alone.
    retireCfnStack = preparation.outcome === 'ready';
    retainApplied = true;
    if (preparation.outcome === 'ready' && preparation.templateUpdated && migrationTree) {
      let updatedTree: CfnStackResourceTree;
      try {
        updatedTree = await getCloudFormationResourceTree(
          migrationCfnStackName,
          regionClients.cloudFormation
        );
      } catch (err) {
        throw new Error(
          safeMsg`--migrate-from-cloudformation: the Retain-policy update completed, but ` +
            safeMsg`re-reading the stack's resources failed: ${cfnFailureText(err)}. ` +
            `cdkd state was not written and the CloudFormation stack was not deleted. ` +
            SUPERSEDED_COPY_HINT
        );
      }
      const replaced = findReplacedCfnResources(migrationTree, updatedTree).filter(
        (r) =>
          r.nestedPath.length > 0 ||
          deployedOnlyIds.has(r.logicalId) ||
          (templateLogicalIds.has(r.logicalId) &&
            template.Resources[r.logicalId]?.Type !== NESTED_STACK_RESOURCE_TYPE)
      );
      // migrationTree is read by the nested-child writes, so reassigning it carries replaced child
      // ids to them.
      migrationTree = updatedTree;
      registerMigratedStackIds(stackInfo.stackName, targetRegion, updatedTree);
      nestedReplaced = replaced.filter((r) => r.nestedPath.length > 0);
      for (const r of replaced) {
        const where =
          r.nestedPath.length > 0
            ? safeMsg`nested stack ${r.nestedPath.map((p) => logicalIdShown(p)).join(' > ')}: `
            : '';
        const pinned =
          r.nestedPath.length === 0 &&
          overrides.has(r.logicalId) &&
          overrides.get(r.logicalId) !== r.before;
        if (r.nestedPath.length === 0 && overrides.get(r.logicalId) === r.before) {
          overrides.set(r.logicalId, r.after);
        }
        logger.warn(
          safeMsg`CloudFormation replaced ${where}${logicalIdShown(r.logicalId)} while applying ` +
            safeMsg`the Retain policies: the stack now holds ${displaySafe(r.after)}` +
            (pinned
              ? safeMsg`; cdkd keeps the physical id you passed with --resource, so ${displaySafe(r.after)} ` +
                `(kept by DeletionPolicy=Retain) is managed by neither CloudFormation nor cdkd either. `
              : `, which cdkd adopts. `) +
            safeMsg`The replaced ${displaySafe(r.before)} is RETAINED and managed by neither ` +
            `CloudFormation nor cdkd; delete it yourself once you no longer need it.`
        );
      }
      if (replaced.some((r) => r.nestedPath.length === 0)) {
        // Re-run the whole dispatch: dependents pre-resolve Ref to a replaced resource through
        // overrides.
        rows = await settleRows(await collectRows());
        printSummary(rows);
        await refuseImportOfKeysHeldElsewhere(stateBackend, rows, {
          stackName: stackInfo.stackName,
          region: targetRegion,
        });
        stackState = assembleStackState();
        unadoptedDeployedOnly = warnUnadoptedDeployedOnly(
          logger,
          deployedOnly,
          rows,
          displaySafe(stackInfo.stackName),
          warnedDeployedOnly
        );
        const adoptedBefore = importedRows.map((r) => r.logicalId);
        importedRows = rows.filter((r) => r.outcome === 'imported');
        const adoptedNow = new Set(importedRows.map((r) => r.logicalId));
        // Rewrite the mapping before the lost-row refusal: it holds superseded ids a later
        // --resource-mapping run would pin.
        if (options.recordResourceMapping) {
          writeRecordedMapping(options.recordResourceMapping, rows);
        }
        refuseLostReplacedRows(
          adoptedBefore.filter((id) => !adoptedNow.has(id)),
          'cdkd state was not written and the CloudFormation stack was not deleted.'
        );
        if (importedRows.length !== adoptedBefore.length) {
          logger.warn(
            safeMsg`--migrate-from-cloudformation: the re-import after the replacement adopts ` +
              safeMsg`${importedRows.length} resource(s); ${adoptedBefore.length} were confirmed.`
          );
          warnMigrationOrphans(logger, resources.length, importedTemplateRows(rows));
        }
      }
    }
    throwIfInterruptHeld(MIGRATION_STOPPED);
  }

  // Read only when a declared parameter is named. Do not key this on auto mode's lookup: it
  // degrades to null on a permission error, which would fail open.
  const deployedParameters = !namesAnyDeclaredParameter(recordTemplate)
    ? undefined
    : migrationCfnStackName !== undefined
      ? await readDeployedParameters(
          migrationCfnStackName,
          regionClients.cloudFormation,
          logger,
          displaySafe(migrationCfnStackName)
        )
      : await readDeployedParameters(
          stackInfo.stackName,
          regionClients.cloudFormation,
          logger,
          displaySafe(stackInfo.stackName),
          { absentStackIsNoSource: true }
        );
  if (existingState === null && typeof stateBackend.peekStackInstanceSibling === 'function') {
    const sibling = await stateBackend.peekStackInstanceSibling(stackInfo.stackName, targetRegion);
    if (sibling?.stackIdFromInstance === true) {
      stackState = {
        ...stackState,
        stackInstanceId: sibling.stackInstanceId,
        stackIdFromInstance: true,
      };
    }
  }
  const unsafeObservedBaselineLogicalIds = await withSharedDrainBudget(() =>
    resolveImportedProperties(
      stackState,
      recordTemplate,
      targetRegion,
      stateBackend,
      logger,
      deployedParameters
    )
  );
  const rootConditionVerdicts = importConditionVerdictsOf(stackState);
  const rebuiltIds = rebuiltLogicalIdsFrom(rows, recordTemplate);
  dropExcludedDependencies(stackState, recordTemplate, rebuiltIds, rootConditionVerdicts);
  const recordOutcome =
    migrationCfnStackName !== undefined
      ? 'cdkd state was not written and the CloudFormation stack was not deleted'
      : 'cdkd state was not written';
  await refuseImportPropertyViolations(
    [...rebuiltIds].map((logicalId) => ({
      logicalId,
      resource: recordTemplate.Resources[logicalId]!,
    })),
    rootConditionVerdicts,
    recordOutcome
  );
  await refuseNestedImportPropertyViolations(nestedChecks, 2, targetRegion, recordOutcome);

  const importedStack = {
    stateBackend,
    logger,
    stackName: stackInfo.stackName,
    region: targetRegion,
  };
  const captureArgs: CaptureArgs = [
    stackState,
    providerRegistry,
    logger,
    unsafeObservedBaselineLogicalIds,
    rebuiltIds,
    migrationCfnStackName === undefined
      ? 'reconcile-with-aws'
      : new Set([...rebuiltIds].filter((id) => !deployedSourcedIds.has(id))),
    existingState,
  ];
  const captureOptions = await captureOptionsFor(
    importedStack,
    stackState,
    migrationCfnStackName !== undefined && (migrationTree?.nested.size ?? 0) > 0
  );
  await captureObservedForImportedResources(
    captureArgs[0],
    captureArgs[1],
    captureArgs[2],
    captureArgs[3],
    captureArgs[4],
    captureArgs[5],
    captureArgs[6],
    captureOptions
  );

  const saveOptions: { expectedEtag?: string; migrateLegacy?: boolean } = {};
  if (existingEtag) {
    saveOptions.expectedEtag = existingEtag;
  }
  if (migrationPending) {
    saveOptions.migrateLegacy = true;
  }
  if (existingState === null) {
    // In place: the post-children capture saves this same object again.
    stackState.stackInstanceId = await stateBackend.stackInstanceIdForFirstWrite(
      stackInfo.stackName,
      targetRegion,
      { writeAhead: false }
    );
  }
  const recordOutputs = () =>
    recordImportedOutputs(
      { stateBackend, lockManager, providerRegistry, exportIndexStore, logger },
      stackInfo.stackName,
      targetRegion,
      recordTemplate,
      stackState,
      existingState,
      deployedTemplate,
      stackInfo.nestedTemplates
    );
  // An output reading a nested stack's runs once the children's records hold theirs.
  // One verdict for both the deferral and the walk: a deferred pass must always run.
  const childWalk =
    migrationCfnStackName !== undefined &&
    migrationTree !== undefined &&
    accountIdForNestedSynth !== undefined
      ? { tree: migrationTree, accountId: accountIdForNestedSynth }
      : undefined;
  const outputsAfterChildren =
    childWalk !== undefined &&
    outputsMayReadNestedStacks(recordTemplate, childWalk.tree.nested.keys());
  const importedOutputs = outputsAfterChildren ? undefined : await recordOutputs();
  throwIfInterruptHeld(
    migrationCfnStackName === undefined ? 'Nothing was imported.' : MIGRATION_STOPPED
  );
  await recordImportOnRollbackJournal(
    stateBackend,
    stackInfo.stackName,
    targetRegion,
    importedRows.map((r) => r.logicalId),
    stackState.resources,
    existingState,
    logger
  );
  const savedEtag = await stateBackend.saveState(
    stackInfo.stackName,
    targetRegion,
    stackState,
    saveOptions
  );
  logger.info(`✓ State written: ${stackInfo.stackName} (${targetRegion})`);
  await importedOutputs?.publish(stackState);
  const recordIndex = newMigrationRecordIndex();
  const failedInChildren: string[] = [];
  registerStackRecords(recordIndex, stackInfo.stackName, rows, deployedOnlyIds);
  await claimRegistryMarkerAfterImport(stateBackend, stackInfo.stackName, targetRegion, logger);
  logger.info(
    safeMsg`  ${importedRows.length} resource(s) imported. ` +
      safeMsg`See how the imported state lines up with the template with: ${cdkdRemedy('cdkd diff')}`
  );

  // Keep after the root state write so a failed child walk leaves a usable root; lock children
  // leaves-first, release in reverse.
  let unmanagedInChildren = 0;
  let undroppedRecords: string[] = [];
  if (childWalk !== undefined) {
    const childRecords = new Map<string, StackState>();
    try {
      unmanagedInChildren = await importNestedStackChildrenRecursive({
        lockRecovery,
        parentStackName: stackInfo.stackName,
        parentRegion: targetRegion,
        parentNestedTemplates: stackInfo.nestedTemplates ?? nullPrototypeRecord<string>(),
        parentTree: childWalk.tree,
        parentStackTags: recordStackTags ?? {},
        parentDeployedTemplate: deployedTemplate,
        parentSynthTemplate: stateTemplate,
        parentInheritedNoEchoParameters: NO_PARENT_FED_PARAMETERS,
        parentConditions: rootConditionVerdicts,
        parentRecord: stackState,
        childRecords,
        exportIndexStore,
        nestedPath: [],
        replaced: nestedReplaced,
        stateBackend,
        lockManager,
        providerRegistry,
        templateParser,
        lockOwner: owner,
        accountId: childWalk.accountId,
        logger,
        assetRedirect,
        cfnClient: regionClients.cloudFormation,
        recordIndex,
        failedInChildren,
        preRetainTemplates: nestedPreRetainTemplates,
      });
      const etag = await captureAfterChildren(
        importedStack,
        captureArgs,
        captureOptions.refused,
        savedEtag
      );
      if (outputsAfterChildren) {
        const outputs = await withNestedOutputAttributes(stackState, childRecords, recordOutputs);
        await stateBackend.saveState(stackInfo.stackName, targetRegion, stackState, {
          expectedEtag: etag,
        });
        await outputs.publish(stackState);
      }
    } finally {
      undroppedRecords = await dropRecordsHeldElsewhere({
        index: recordIndex,
        rootStackName: stackInfo.stackName,
        region: targetRegion,
        stateBackend,
        lockManager,
        owner,
        logger,
      });
    }
  }
  // Fail before deleting the CFn stack: a duplicate record makes the next deploy delete a resource
  // another stack manages.
  if (undroppedRecords.length > 0) {
    throw new CdkdError(
      safeMsg`--migrate-from-cloudformation: ${undroppedRecords.length} record(s) of a resource the code ` +
        safeMsg`removed could not be dropped although another stack records the same AWS resource ` +
        safeMsg`(${undroppedRecords.join(', ')}; each is named above). cdkd state is written and the ` +
        safeMsg`CloudFormation stack was NOT deleted. Remove each record with ${cdkdRemedy('cdkd state orphan')} ` +
        `(naming it with --resource), then delete the CloudFormation stack yourself (every resource carries ` +
        `DeletionPolicy=Retain), before the next deploy.`,
      'MIGRATION_DUPLICATE_RECORD'
    );
  }

  if (migrationCfnStackName && retireCfnStack) {
    await deleteRetiredCloudFormationStack(
      migrationCfnStackName,
      regionClients.cloudFormation,
      unmanagedTemplateRows(resources, rows, migrationTree?.resources ?? new Map()) +
        unadoptedDeployedOnly +
        unmanagedInChildren
    );
  }
  refuseIncompleteImport(rows, userOverrideIds, failedInChildren);
}
