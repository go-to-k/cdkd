import { refuseDetachingSource } from '../../../deployment/retained-nested-child.js';
import { refuseUnsettledKeyHoldsOf } from '../../../deployment/unsettled-key-holds.js';
import { readFileSync } from 'node:fs';
import { refuseImportOfKeysHeldElsewhere } from './held-key-elsewhere.js';
import * as nodePath from 'node:path';
import { logicalIdShown } from '../../../provisioning/composite-id.js';
import { withSharedDrainBudget } from '../../../deployment/drain-budget.js';
import { getLogger, type ConsoleLogger } from '../../../utils/logger.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import {
  describeJsonParseFailure,
  parseFailureDebugDetail,
  utf8ByteLength,
} from '../../../utils/json-parse-failure.js';
import { S3StateBackend } from '../../../state/s3-state-backend.js';
import { LockManager } from '../../../state/lock-manager.js';
import {
  buildLockContentionMessage,
  type LockRecoveryContext,
} from '../../../state/lock-contention-message.js';
import { ProviderRegistry } from '../../../provisioning/provider-registry.js';
import { TemplateParser } from '../../../analyzer/template-parser.js';
import {
  rewriteTemplateAssetReferences,
  type AssetRedirectMap,
} from '../../../assets/asset-redirect.js';
import {
  type ReplacedCfnResource,
  NESTED_STACK_RESOURCE_TYPE,
  type CfnStackResourceTree,
} from '../retire-cfn-stack.js';
import { readDeployedParameters } from '../import-deployed-parameters.js';
import { namesAnyDeclaredParameter } from '../../../analyzer/parameter-dependence.js';
import { displayIdent, displaySafe, safeMsg } from '../../../utils/display-safe.js';
import {
  displayAssemblyPath,
  renderAssemblyPathEscape,
  resolveAssemblyPath,
} from '../../../utils/assembly-path.js';
import { nullPrototypeRecord } from '../../../utils/own-keys.js';
import type { CloudFormationClient } from '@aws-sdk/client-cloudformation';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import { stackInstanceIdCarriedFrom, type StackState } from '../../../types/state.js';
import { stackInstanceIdOf } from '../../../state/stack-instance-id.js';
import { cfnStackNameOfArn, withMigratedStackId } from './migrated-stack-ids.js';
import { deployedSideOf } from './deployed-side.js';
import { recordedSpelling } from './recorded-spelling.js';
import { dispatchInRefOrder } from './sibling-refs.js';
import { importOne, refuseLostReplacedRows, warnMigrationOrphans } from './import-one.js';
import { parameterIndependentVerdicts } from './nested-preflight.js';
import {
  type CaptureArgs,
  captureAfterChildren,
  captureOptionsFor,
} from './capture-with-other-stacks.js';
import { captureObservedForImportedResources } from './observed-capture.js';
import { collectImportableResources, mergeCfnDerivedOverrides } from './overrides.js';
import { resolveImportedProperties } from './resolve-properties.js';
import { recordImportedOutputs } from './outputs.js';
import {
  childParametersFromParentRecord,
  outputsMayReadNestedStacks,
  withNestedOutputAttributes,
} from './nested-outputs.js';
import type { ExportIndexStore } from '../../../state/export-index-store.js';
import {
  overlayDeployedProperties,
  migratedNestedStackTags,
  nestedChildStackTags,
  withMigratedNestedStackTags,
  readDeployedTemplate,
  withDeployedDefinitions,
  type DeployedPropertiesOverlay,
} from './deployed-properties.js';
import { applyStackTagsToTemplate } from '../../../provisioning/stack-tag-targets.js';
import {
  buildStackState,
  withPriorSecretPositions,
  dropExcludedDependencies,
  rebuiltLogicalIdsFrom,
  recordImportOnRollbackJournal,
  withoutHeld,
} from './stack-state.js';
import {
  planDeployedOnlyResources,
  settleDeployedOnly,
  warnUnadoptedDeployedOnly,
  withoutRowsHeldByTemplateRows,
  withDeployedOnlyResources,
  withRemovedFromCodeNote,
  withSettledDependsOn,
  unmanagedTemplateRows,
  type DeployedOnlyPlan,
} from './deployed-only.js';
import { refuseImportPropertyViolations } from './required-properties.js';
import { registerStackRecords, type MigrationRecordIndex } from './deployed-only-cross-stack.js';
import {
  importConditionVerdictsOf,
  migrationNoEchoFedChildParameters,
  verdictsIndependentOfParameters,
  type ParentFedParameters,
} from './nested-noecho.js';

/**
 * Region segment is parsed back to resolve child secrets: pass the CHILD's region. Format must
 * match NestedStackProvider.synthesizeArn.
 */
export function synthesizeNestedStackArn(
  childRegion: string,
  accountId: string,
  parentStackName: string,
  logicalId: string
): string {
  return `arn:cdkd-local:${childRegion}:${accountId}:nested-stack/${parentStackName}/${logicalId}`;
}

export function validateNestedStackShape(
  template: CloudFormationTemplate,
  tree: CfnStackResourceTree,
  parentStackName: string,
  nestedTemplates: Record<string, string>
): void {
  const templateNestedIds = new Set<string>();
  for (const [logicalId, resource] of Object.entries(template.Resources)) {
    if (resource.Type === NESTED_STACK_RESOURCE_TYPE) {
      templateNestedIds.add(logicalId);
    }
  }
  const treeNestedIds = new Set<string>(tree.nested.keys());

  const inTemplateMissingFromAws: string[] = [];
  for (const id of templateNestedIds) {
    if (!treeNestedIds.has(id)) inTemplateMissingFromAws.push(id);
  }
  const inAwsMissingFromTemplate: string[] = [];
  for (const id of treeNestedIds) {
    if (!templateNestedIds.has(id)) inAwsMissingFromTemplate.push(id);
  }
  const inTemplateMissingNestedTemplatePath: string[] = [];
  for (const id of templateNestedIds) {
    if (!nestedTemplates[id]) inTemplateMissingNestedTemplatePath.push(id);
  }

  const problems: string[] = [];
  if (inTemplateMissingFromAws.length > 0) {
    problems.push(
      `template has nested-stack row(s) not present in CloudFormation: ` +
        `[${inTemplateMissingFromAws.join(', ')}] — run \`cdk deploy\` first ` +
        `so the AWS-side stack matches the synth template`
    );
  }
  if (inAwsMissingFromTemplate.length > 0) {
    problems.push(
      `CloudFormation has nested-child stack(s) not present in the synth template: ` +
        `[${inAwsMissingFromTemplate.join(', ')}] — the CDK code was edited ` +
        `to remove these children, but the live CFn stack still has them. ` +
        `Run \`cdk deploy\` to apply the removal, or revert the CDK edit`
    );
  }
  if (inTemplateMissingNestedTemplatePath.length > 0) {
    problems.push(
      `synth cloud assembly is missing nested-template asset paths for row(s) ` +
        `[${inTemplateMissingNestedTemplatePath.join(', ')}] — verify CDK 2.x ` +
        `\`cdk.NestedStack\` emits Metadata['aws:asset:path'] (default behavior)`
    );
  }
  if (problems.length > 0) {
    throw new Error(
      `cdkd import --migrate-from-cloudformation: parent stack '${parentStackName}' ` +
        `template ↔ CloudFormation shape mismatch:\n  - ${problems.join('\n  - ')}`
    );
  }
}

/**
 * Lock order: acquire parent-first and release leaves-first, so a child's lock is held until its
 * descendants release theirs.
 */
export async function importNestedStackChildrenRecursive(args: {
  parentStackName: string;
  parentRegion: string;
  parentNestedTemplates: Record<string, string>;
  parentTree: CfnStackResourceTree;
  parentStackTags: Readonly<Record<string, string>>;
  parentDeployedTemplate: CloudFormationTemplate | undefined;
  parentSynthTemplate: CloudFormationTemplate;
  parentInheritedNoEchoParameters: ParentFedParameters;
  parentConditions: Readonly<Record<string, boolean>> | undefined;
  /** The parent's record as written: its nested-stack rows hold the parameters each child gets. */
  parentRecord: StackState;
  /** Filled with each direct child's record as written, outputs included. */
  childRecords: Map<string, StackState>;
  exportIndexStore: ExportIndexStore | undefined;
  nestedPath: string[];
  replaced: ReplacedCfnResource[];
  stateBackend: S3StateBackend;
  lockManager: LockManager;
  providerRegistry: ProviderRegistry;
  templateParser: TemplateParser;
  lockOwner: string;
  accountId: string;
  logger: ReturnType<typeof getLogger>;
  lockRecovery: LockRecoveryContext;
  assetRedirect?: AssetRedirectMap | undefined;
  cfnClient: CloudFormationClient;
  recordIndex: MigrationRecordIndex;
  /** Filled with every resource of a nested stack that failed to import. */
  failedInChildren: string[];
  preRetainTemplates: ReadonlyMap<string, CloudFormationTemplate>;
}): Promise<number> {
  let leftUnmanaged = 0;
  const {
    parentStackName,
    parentRegion,
    parentNestedTemplates,
    parentTree,
    stateBackend,
    lockManager,
    providerRegistry,
    templateParser,
    lockOwner,
    accountId,
    logger,
    assetRedirect,
  } = args;

  for (const [childLogicalId, childTreeNode] of parentTree.nested) {
    const childStackName = `${parentStackName}~${childLogicalId}`;
    const childRegion = parentRegion;
    const childTemplatePath = parentNestedTemplates[childLogicalId];
    if (!childTemplatePath) {
      throw new Error(
        `cdkd import --migrate-from-cloudformation: missing nested-template ` +
          `path for '${childLogicalId}' under parent '${parentStackName}' — ` +
          `validateNestedStackShape should have rejected this; please file a bug.`
      );
    }

    logger.info(
      `Adopting nested stack '${childLogicalId}' as cdkd stack '${childStackName}' ` +
        `(${childRegion})...`
    );

    const childTemplate = readNestedChildTemplate(childTemplatePath, childLogicalId);
    // Snapshot before the asset rewrite: state must keep the bootstrap values AWS holds, so the
    // next deploy issues the corrective UPDATE.
    let childStateTemplate = childTemplate;
    if (assetRedirect) {
      childStateTemplate = structuredClone(childTemplate);
      const childRewritten = rewriteTemplateAssetReferences(childTemplate, assetRedirect);
      if (childRewritten > 0) {
        logger.info(
          `Note: ${childRewritten} asset reference(s) in nested stack ${childStackName} are ` +
            `recorded in state at their pre-rewrite (CDK bootstrap) values, so the next ` +
            `'cdkd deploy' repoints any resource that still holds them to cdkd asset storage.`
        );
      }
    }

    // acquireLock returns false, without throwing, for a live foreign lock: check it.
    const childAcquired = await lockManager.acquireLock(
      childStackName,
      childRegion,
      lockOwner,
      'import'
    );
    if (!childAcquired) {
      throw new Error(
        await buildLockContentionMessage({
          lockManager,
          stackName: childStackName,
          region: childRegion,
          subject: 'nested stack',
          recovery: args.lockRecovery,
        })
      );
    }
    try {
      const childResources = collectImportableResources(childTemplate);
      const childTemplateLogicalIds = new Set(childResources.map((r) => r.logicalId));
      const childOverrides = new Map<string, string>();
      mergeCfnDerivedOverrides({
        cfnMapping: childTreeNode.resources,
        template: childTemplate,
        templateLogicalIds: childTemplateLogicalIds,
        overrides: childOverrides,
      });

      // Read before this child's dispatch and save, so a failure leaves the child unsaved and the
      // stack undeleted.
      const childDeployedTemplate =
        args.preRetainTemplates.get(childTreeNode.stackName) ??
        (await readDeployedTemplate(
          args.cfnClient,
          childTreeNode.stackName,
          safeMsg`cdkd state for nested stack ${displaySafe(childStackName)} was not written ` +
            `(the parent's and earlier nested stacks' were), and the CloudFormation stack ` +
            `was not deleted; the re-run needs --force.`
        ));
      const {
        parentFed: childParentFed,
        deployedOnly: childDeployedOnly,
        overlay: childOverlay,
      } = planNestedChildDefinitions({
        childLogicalId,
        childStackName,
        childStateTemplate,
        childDeployedTemplate,
        childTreeNode,
        parentSynthTemplate: args.parentSynthTemplate,
        parentDeployedTemplate: args.parentDeployedTemplate,
        parentInheritedNoEchoParameters: args.parentInheritedNoEchoParameters,
        parentConditions: args.parentConditions,
        logger,
      });
      for (const { logicalId, physicalId } of childDeployedOnly.adoptable) {
        childOverrides.set(logicalId, physicalId);
      }
      const childDeployedOnlyIds = new Set(childDeployedOnly.adoptable.map((r) => r.logicalId));
      const childDeployedOnlyEntry = new Map(
        childDeployedOnly.adoptable.map((r) => [r.logicalId, r] as const)
      );
      const childStackTags = nestedChildStackTags(
        args.parentStackTags,
        args.parentDeployedTemplate,
        childLogicalId
      );
      let childDeployedSourcedIds: ReadonlySet<string> = new Set([
        ...childOverlay.recordsDeployed,
        ...childDeployedOnlyIds,
      ]);
      let childRecordTemplate = await applyStackTagsToTemplate(
        withDeployedOnlyResources(childOverlay.template, childDeployedOnly.adoptable),
        childStackTags,
        (line) => logger.warn(line)
      );

      const childPrior = await stateBackend.getState(childStackName, childRegion);
      refuseDetachingSource(childStackName, childPrior?.state);
      await refuseUnsettledKeyHoldsOf(
        stateBackend,
        childStackName,
        childRegion,
        childPrior?.state,
        'cdkd import'
      );
      const childRouteConditions = await parameterIndependentVerdicts(
        childStateTemplate,
        childRegion
      );
      const childEntries = [
        ...withDeployedDefinitions(childResources, childOverlay),
        ...childDeployedOnly.adoptable,
      ];
      const deployedSide = await deployedSideOf(childDeployedTemplate, childEntries, childRegion);
      const dispatched = await dispatchInRefOrder(
        childEntries,
        childOverrides,
        async ({ logicalId, resource }, refValues, imported) => {
          if (resource.Type === NESTED_STACK_RESOURCE_TYPE && childTreeNode.nested.has(logicalId)) {
            return {
              logicalId,
              resourceType: resource.Type,
              outcome: 'imported',
              physicalId: synthesizeNestedStackArn(
                childRegion,
                accountId,
                childStackName,
                logicalId
              ),
            };
          }
          const outcome = await importOne({
            logicalId,
            resource,
            stackName: childStackName,
            region: childRegion,
            providerRegistry,
            override: refValues.get(logicalId),
            overrides: refValues,
            imported,
            overrideFromCloudFormation: true,
            deployed: deployedSide(logicalId),
            overrideReadsSecret: childDeployedOnlyEntry.get(logicalId)?.idFromSecret === true,
            conditions: childRouteConditions,
            previous: childPrior?.state.resources?.[logicalId],
          });
          return childDeployedOnlyEntry.has(logicalId)
            ? withRemovedFromCodeNote(outcome, childDeployedOnlyEntry.get(logicalId)!)
            : outcome;
        },
        deployedSide,
        recordedSpelling(childPrior?.state)
      );
      const settled = settleDeployedOnly(
        childDeployedOnly,
        withoutRowsHeldByTemplateRows(
          logger,
          dispatched,
          childDeployedOnlyIds,
          displaySafe(childStackName),
          args.recordIndex.held
        ),
        childStateTemplate,
        childDeployedTemplate
      );
      const rows = settled.rows;
      if (settled.adopted.size !== childDeployedOnlyIds.size) {
        const reOverlay = overlayDeployedProperties(
          childStateTemplate,
          childDeployedTemplate,
          logger,
          displaySafe(childStackName),
          settled.adopted,
          childParentFed.secret
        );
        childDeployedSourcedIds = new Set([...reOverlay.recordsDeployed, ...settled.adopted]);
        childRecordTemplate = await applyStackTagsToTemplate(
          withDeployedOnlyResources(
            reOverlay.template,
            settled.plan.adoptable.filter((r) => settled.adopted.has(r.logicalId))
          ),
          childStackTags,
          (line) => logger.warn(line)
        );
      }
      childRecordTemplate = withSettledDependsOn(childRecordTemplate, settled.plan.adoptable);

      // Check before this child's save, so a refusal leaves this child unsaved and the stack
      // undeleted.
      const childPath = [...args.nestedPath, childLogicalId];
      const childImported = new Set(
        rows.filter((r) => r.outcome === 'imported').map((r) => r.logicalId)
      );
      const childDispatchedImported = new Set(
        dispatched.filter((r) => r.outcome === 'imported').map((r) => r.logicalId)
      );
      refuseLostReplacedRows(
        args.replaced
          .filter(
            (r) =>
              r.nestedPath.length === childPath.length &&
              r.nestedPath.every((p, i) => p === childPath[i]) &&
              (childTemplateLogicalIds.has(r.logicalId) || childDeployedOnlyIds.has(r.logicalId)) &&
              !childDispatchedImported.has(r.logicalId)
          )
          .map((r) => r.logicalId),
        safeMsg`cdkd state for nested stack ${displaySafe(childStackName)} was not written ` +
          `(the parent's and earlier nested stacks' were), and the CloudFormation stack ` +
          `was not deleted; the re-run needs --force.`
      );
      const childImportedTemplateRows = [...childImported].filter(
        (id) => !childDeployedOnlyIds.has(id)
      ).length;
      warnMigrationOrphans(
        logger,
        childResources.length,
        childImportedTemplateRows,
        childStackName
      );
      leftUnmanaged +=
        unmanagedTemplateRows(childResources, rows, childTreeNode.resources) +
        warnUnadoptedDeployedOnly(logger, settled.plan, rows, displaySafe(childStackName));

      await refuseImportOfKeysHeldElsewhere(stateBackend, rows, {
        stackName: childStackName,
        region: childRegion,
      });
      const childStackState = buildStackState(
        childStackName,
        childRegion,
        rows,
        templateParser,
        childRecordTemplate,
        null,
        false
      );
      for (const [id, record] of Object.entries(childStackState.resources)) {
        childStackState.resources[id] = withPriorSecretPositions(childPrior?.state, id, record);
      }
      childStackState.parentStack = parentStackName;
      childStackState.parentLogicalId = childLogicalId;
      childStackState.parentRegion = parentRegion;
      const childStackInstanceId = childPrior
        ? stackInstanceIdOf(childPrior.state, displaySafe(childStackName))
        : await stateBackend.stackInstanceIdForFirstWrite(childStackName, childRegion, {
            writeAhead: false,
          });
      if (childPrior) {
        Object.assign(childStackState, stackInstanceIdCarriedFrom(withoutHeld(childPrior.state)));
        const { imports, outputReads } = childPrior.state;
        if (imports !== undefined) childStackState.imports = imports;
        if (outputReads !== undefined) childStackState.outputReads = outputReads;
      } else if (childStackInstanceId !== undefined) {
        childStackState.stackInstanceId = childStackInstanceId;
      }
      // Must follow the carry: CloudFormation named the child's resources from its name and id.
      const childCfnStackId = childTreeNode.stackId ?? childTreeNode.physicalId;
      withMigratedStackId(childStackState, childCfnStackId, childStackName, logger);
      const migratedStackName = cfnStackNameOfArn(childCfnStackId);
      if (migratedStackName !== undefined) childStackState.migratedStackName = migratedStackName;
      else {
        delete childStackState.migratedStackName;
        logger.warn(
          safeMsg`Could not read the CloudFormation stack name of nested stack ${displaySafe(childStackName)}; ` +
            'its AWS::StackName becomes the name cdkd derives, so resources named from it may change.'
        );
      }
      // Must follow the carry above, which would bring back a prior record's field.
      withMigratedNestedStackTags(
        childStackState,
        migratedNestedStackTags(childStackTags, childDeployedTemplate, childTreeNode.nested.keys())
      );

      const childDeployedParameters = namesAnyDeclaredParameter(childRecordTemplate)
        ? await readDeployedParameters(
            childTreeNode.stackName,
            args.cfnClient,
            logger,
            displaySafe(childStackName)
          )
        : undefined;
      const childUnsafeObservedBaselineLogicalIds = await withSharedDrainBudget(() =>
        resolveImportedProperties(
          childStackState,
          childRecordTemplate,
          childRegion,
          stateBackend,
          logger,
          childDeployedParameters,
          childParentFed
        )
      );
      const childRebuiltIds = rebuiltLogicalIdsFrom(rows, childRecordTemplate);
      const childConditions = verdictsIndependentOfParameters(
        childStateTemplate,
        importConditionVerdictsOf(childStackState)
      );
      dropExcludedDependencies(
        childStackState,
        childRecordTemplate,
        childRebuiltIds,
        childConditions
      );
      await refuseImportPropertyViolations(
        [...childRebuiltIds].map((logicalId) => ({
          logicalId,
          resource: childRecordTemplate.Resources[logicalId]!,
        })),
        childConditions,
        safeMsg`cdkd state for nested stack ${displaySafe(childStackName)} was not written ` +
          `(the parent's and earlier nested stacks' were), and the CloudFormation stack ` +
          `was not deleted; the re-run needs --force`,
        displaySafe(childStackName)
      );
      const childStack = {
        stateBackend,
        logger,
        stackName: childStackName,
        region: childRegion,
      };
      const captureArgs: CaptureArgs = [
        childStackState,
        providerRegistry,
        logger,
        childUnsafeObservedBaselineLogicalIds,
        childRebuiltIds,
        new Set([...childRebuiltIds].filter((id) => !childDeployedSourcedIds.has(id))),
        childPrior?.state,
      ];
      const captureOptions = await captureOptionsFor(
        childStack,
        childStackState,
        childTreeNode.nested.size > 0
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

      const outputsDeps = {
        stateBackend,
        lockManager,
        providerRegistry,
        exportIndexStore: args.exportIndexStore,
        logger,
      };
      const childBinding = childParametersFromParentRecord(
        args.parentRecord,
        childLogicalId,
        childRecordTemplate,
        childParentFed
      );
      // Index from the PRE-rewrite template: the asset rewrite also alters `aws:asset:path`.
      const grandchildTemplates =
        childTreeNode.nested.size > 0
          ? indexGrandchildTemplatePaths(childStateTemplate, childTemplatePath)
          : nullPrototypeRecord<string>();
      const recordChildOutputs = () =>
        recordImportedOutputs(
          outputsDeps,
          childStackName,
          childRegion,
          childBinding.template,
          childStackState,
          childPrior?.state ?? null,
          childDeployedTemplate,
          grandchildTemplates,
          { parameters: childBinding.parameters }
        );
      // An output reading a grandchild's runs once the grandchildren's records hold theirs.
      const outputsAfterGrandchildren = outputsMayReadNestedStacks(
        childBinding.template,
        childTreeNode.nested.keys()
      );
      const childOutputs = outputsAfterGrandchildren ? undefined : await recordChildOutputs();
      await recordImportOnRollbackJournal(
        stateBackend,
        childStackName,
        childRegion,
        rows.filter((r) => r.outcome === 'imported').map((r) => r.logicalId),
        childStackState.resources,
        childPrior?.state,
        logger
      );
      const savedEtag = await stateBackend.saveState(childStackName, childRegion, childStackState);
      await childOutputs?.publish(childStackState);
      registerStackRecords(args.recordIndex, childStackName, rows, childDeployedOnlyIds);
      for (const row of rows) {
        if (row.outcome !== 'failed') continue;
        args.failedInChildren.push(
          `${logicalIdShown(row.logicalId)} in ${displaySafe(childStackName)}`
        );
      }
      logger.info(
        `✓ Nested stack state written: ${childStackName} (${childRegion}) — ` +
          `${rows.filter((r) => r.outcome === 'imported').length} resource(s) imported.`
      );

      if (childTreeNode.nested.size > 0) {
        const grandchildRecords = new Map<string, StackState>();
        leftUnmanaged += await importNestedStackChildrenRecursive({
          lockRecovery: args.lockRecovery,
          parentStackName: childStackName,
          parentRegion: childRegion,
          parentNestedTemplates: grandchildTemplates,
          parentTree: childTreeNode,
          parentStackTags: childStackTags,
          parentDeployedTemplate: childDeployedTemplate,
          parentSynthTemplate: childStateTemplate,
          parentInheritedNoEchoParameters: childParentFed,
          parentConditions: childConditions,
          parentRecord: childStackState,
          childRecords: grandchildRecords,
          exportIndexStore: args.exportIndexStore,
          nestedPath: [...args.nestedPath, childLogicalId],
          replaced: args.replaced,
          stateBackend,
          lockManager,
          providerRegistry,
          templateParser,
          lockOwner,
          accountId,
          logger,
          assetRedirect,
          cfnClient: args.cfnClient,
          recordIndex: args.recordIndex,
          failedInChildren: args.failedInChildren,
          preRetainTemplates: args.preRetainTemplates,
        });
        const etag = await captureAfterChildren(
          childStack,
          captureArgs,
          captureOptions.refused,
          savedEtag
        );
        if (outputsAfterGrandchildren) {
          const outputs = await withNestedOutputAttributes(
            childStackState,
            grandchildRecords,
            recordChildOutputs
          );
          await stateBackend.saveState(childStackName, childRegion, childStackState, {
            expectedEtag: etag,
          });
          await outputs.publish(childStackState);
        }
      }
      args.childRecords.set(childLogicalId, childStackState);
    } finally {
      await lockManager.releaseLock(childStackName, childRegion).catch((err) => {
        logger.warn(
          `Failed to release lock for nested stack '${childStackName}' (${childRegion}): ` +
            `${describeAwsFailure(err).detail}`
        );
      });
    }
  }
  return leftUnmanaged;
}

export function planNestedChildDefinitions(args: {
  childLogicalId: string;
  childStackName: string;
  childStateTemplate: CloudFormationTemplate;
  childDeployedTemplate: CloudFormationTemplate;
  childTreeNode: CfnStackResourceTree;
  parentSynthTemplate: CloudFormationTemplate;
  parentDeployedTemplate: CloudFormationTemplate | undefined;
  parentInheritedNoEchoParameters: ParentFedParameters;
  parentConditions: Readonly<Record<string, boolean>> | undefined;
  logger: Pick<ConsoleLogger, 'info' | 'warn'>;
}): {
  parentFed: ParentFedParameters;
  deployedOnly: DeployedOnlyPlan;
  overlay: DeployedPropertiesOverlay;
} {
  const parentFed = migrationNoEchoFedChildParameters({
    parentSynthTemplate: args.parentSynthTemplate,
    parentDeployedTemplate: args.parentDeployedTemplate,
    parentInherited: args.parentInheritedNoEchoParameters,
    parentConditions: args.parentConditions,
    childLogicalId: args.childLogicalId,
    childTemplates: [args.childStateTemplate, args.childDeployedTemplate],
  });
  const deployedOnly = planDeployedOnlyResources(
    args.childStateTemplate,
    args.childDeployedTemplate,
    args.childTreeNode.resources,
    parentFed.secret
  );
  const overlay = overlayDeployedProperties(
    args.childStateTemplate,
    args.childDeployedTemplate,
    args.logger,
    displaySafe(args.childStackName),
    new Set(deployedOnly.adoptable.map((r) => r.logicalId)),
    parentFed.secret
  );
  return { parentFed, deployedOnly, overlay };
}

export function readNestedChildTemplate(
  templatePath: string,
  childLogicalId: string
): CloudFormationTemplate {
  let raw: string;
  try {
    raw = readFileSync(templatePath, 'utf-8');
  } catch (err) {
    throw new Error(
      `Failed to read nested-stack template for '${childLogicalId}' at ` +
        `${templatePath}: ${describeAwsFailure(err).detail}`
    );
  }
  try {
    return JSON.parse(raw) as CloudFormationTemplate;
  } catch (err) {
    // V8's SyntaxError quotes template text, which can hold plaintext secrets: send it to debug
    // only.
    getLogger().debug(
      safeMsg`Nested-stack template for '${childLogicalId}' failed to parse: ${parseFailureDebugDetail(err)}`
    );
    throw new Error(
      `Failed to parse nested-stack template for '${childLogicalId}' at ` +
        `${templatePath}: ${describeJsonParseFailure(err, utf8ByteLength(raw))}`
    );
  }
}

export function indexGrandchildTemplatePaths(
  childTemplate: CloudFormationTemplate,
  childTemplatePath: string
): Record<string, string> {
  const dir = nodePath.dirname(childTemplatePath);
  const result = nullPrototypeRecord<string>();
  for (const [grandLogicalId, resource] of Object.entries(childTemplate.Resources)) {
    if (resource.Type !== NESTED_STACK_RESOURCE_TYPE) continue;
    const meta = resource.Metadata as Record<string, unknown> | undefined;
    const assetPath = meta?.['aws:asset:path'];
    if (typeof assetPath !== 'string' || assetPath.length === 0) continue;
    if (nodePath.isAbsolute(assetPath)) {
      throw new Error(
        `cdkd import --migrate-from-cloudformation: grandchild nested-stack ` +
          `${displayIdent(grandLogicalId)} has ` +
          `Metadata['aws:asset:path']=${displayAssemblyPath(assetPath)} ` +
          `which is absolute. CDK emits relative asset paths for nested templates.`
      );
    }
    const resolved = resolveAssemblyPath(dir, assetPath);
    if (!resolved.contained) {
      throw new Error(
        `cdkd import --migrate-from-cloudformation: grandchild nested-stack ` +
          `${displayIdent(grandLogicalId)} has ` +
          `Metadata['aws:asset:path']=${displayAssemblyPath(assetPath)} which ` +
          `${renderAssemblyPathEscape(resolved, dir)}`
      );
    }
    result[grandLogicalId] = resolved.path;
  }
  return result;
}

/** Must be read BEFORE the Retain update, which rewrites every child's policies. */
export async function readNestedDeployedTemplates(
  cfnClient: CloudFormationClient,
  tree: CfnStackResourceTree,
  consequence: string
): Promise<Map<string, CloudFormationTemplate>> {
  const read = new Map<string, CloudFormationTemplate>();
  const walk = async (node: CfnStackResourceTree): Promise<void> => {
    for (const child of node.nested.values()) {
      read.set(
        child.stackName,
        await readDeployedTemplate(cfnClient, child.stackName, consequence)
      );
      await walk(child);
    }
  };
  await walk(tree);
  return read;
}
