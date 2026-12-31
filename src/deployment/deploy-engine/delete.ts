import { leavingSharedIds } from '../same-id-holder.js';
import { owedDeleteContext } from '../../state/unsettled-properties.js';
import { displayPhysicalId } from '../../provisioning/secret-physical-id.js';
import { createUnionSecretMasker } from '../secret-redaction.js';
import { boundPrintingBags } from '../resource-secrets-scope.js';
import { convertDeleteBag } from '../scalar-coerce.js';
import { secretNameBagFor, stackSecretNameMasker } from './masking.js';
import { prepareFinalSnapshotForDelete, type ReplacementDeps } from './replacement.js';
import type { DeployEngine } from '../deploy-engine.js';
import type { ProvisionCounts, ResourceOutcomeSignal } from '../deploy-engine.js';
import { effectiveDeletionPolicy } from '../../provisioning/final-snapshot.js';
import type { CloudFormationTemplate, ResourceDeleteResult } from '../../types/resource.js';
import {
  type ResourceChange,
  type ResourceState,
  shouldRetainResource,
} from '../../types/state.js';
import {
  accountArgs,
  hasAddressablePhysicalId,
  withheldAccountClause,
} from '../../state/malformed-resources-bag.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { asIsMessage, displaySafe, safeMsg } from '../../utils/display-safe.js';
import { getLiveRenderer } from '../../utils/live-renderer.js';
import { cdkdRemedy, pasteableCommand, proseQuoted } from '../../utils/pasteable-command.js';
import { formatResourceLine } from '../../utils/resource-line.js';
import { deleteSkipReason, deleteSkippedMessage } from '../delete-outcome.js';
import { reportDeleteGuards } from '../delete-guard-scope.js';
import { isAlreadyDeletedFailure } from '../already-deleted.js';
import { nestedChildStackName } from '../nested-child-journal.js';
import { noteRetainedResource } from '../../provisioning/providers/create-token-ledger.js';
import {
  KeptForReadoption,
  keptForReadoption,
  keptForRetainedRecord,
} from '../retained-readoption.js';
import { policyAssumedRetain } from '../../state/recorded-policies.js';
import { keptRecordRow } from '../retained-copy-identity.js';
import { getCurrentStackInstanceId } from '../../provisioning/resource-name.js';

export interface DeleteDeps {
  owner: object;
  options: DeployEngine['options'];
  stateBackend: DeployEngine['stateBackend'];
  stackRegion: DeployEngine['stackRegion'];
  logger: DeployEngine['logger'];
  providerRegistry: DeployEngine['providerRegistry'];
  secretsRun: () => DeployEngine['secretsRun'];
  replacementDeps: () => ReplacementDeps;
  withRetry: DeployEngine['withRetry'];
  inlinePolicyClaimedFor: DeployEngine['inlinePolicyClaimedFor'];
}

const keptByEngine = new WeakMap<object, KeptForReadoption>();

export async function flushKeptForReadoption(engine: DeployEngine): Promise<void> {
  await keptByEngine.get(engine)?.flush();
}

export async function provisionDelete(
  deps: DeleteDeps,
  logicalId: string,
  change: ResourceChange,
  stateResources: Record<string, ResourceState>,
  stackName: string,
  template?: CloudFormationTemplate,
  counts?: ProvisionCounts,
  progress?: { current: number; total: number }
): Promise<ResourceOutcomeSignal | void> {
  const resourceType = change.resourceType;
  const existingState = stateResources[logicalId];
  const renderer = getLiveRenderer();
  const currentResource = existingState;
  if (!currentResource) {
    throw new Error(safeMsg`Cannot delete ${logicalId}: resource not found in state`);
  }

  const deletionPolicy =
    currentResource.deletionPolicy ?? template?.Resources?.[logicalId]?.DeletionPolicy;
  if (shouldRetainResource(deletionPolicy)) {
    // Mask separately: the log sink skips short needles, and a secret-derived name can be short.
    const keptAs =
      typeof currentResource.physicalId === 'string' && currentResource.physicalId !== ''
        ? safeMsg` as ${createUnionSecretMasker(boundPrintingBags())(String(displayPhysicalId(currentResource.resourceType, currentResource.physicalId)))}`
        : '';
    deps.logger.info(
      safeMsg`Retaining ${logicalId} (${resourceType})${keptAs} - DeletionPolicy: ${deletionPolicy}`
    );
    if (policyAssumedRetain(currentResource, 'deletionPolicy')) {
      deps.logger.warn(
        safeMsg`An older cdkd recorded the DeletionPolicy of ${logicalId} (${resourceType})${keptAs} without resolving it, so cdkd cannot tell whether to delete it and keeps it. Delete it yourself if the template said Delete — it is no longer tracked in state.`
      );
    }
    await noteRetainedResource(resourceType, logicalId, currentResource.physicalId);
    delete stateResources[logicalId];
    // A stack without an instance id records only what a later create re-adopts: a wider record
    // would end the generated-name guard's history fallback.
    const recorded =
      getCurrentStackInstanceId() !== undefined
        ? keptForRetainedRecord(currentResource)
        : keptForReadoption(currentResource);
    if (recorded) {
      let kept = keptByEngine.get(deps.owner);
      if (kept === undefined) {
        kept = new KeptForReadoption(deps.stateBackend, stackName, deps.stackRegion, deps.logger);
        keptByEngine.set(deps.owner, kept);
      }
      kept.add(keptRecordRow(logicalId, currentResource));
    }
    return;
  }

  // A nested-stack delete finds the child by name, not physical id; Cloud Control deletes need the
  // id.
  const deletedByName =
    currentResource.resourceType === 'AWS::CloudFormation::Stack' &&
    currentResource.provisionedBy !== 'cc-api';
  if (!deletedByName && !hasAddressablePhysicalId(currentResource)) {
    const reason = 'state record has no physical id';
    if (progress) progress.current++;
    const skipPrefix = progress ? `[${progress.current}/${progress.total}] ` : '  ';
    renderer.removeTask(logicalId);
    const skipLine = formatResourceLine('skipped', logicalId, resourceType, `skipped (${reason})`);
    deps.logger.info(safeMsg`${skipPrefix}${skipLine}`);
    const recovery = deps.options.refusalRecovery;
    const account = accountArgs(recovery);
    const showCommand = pasteableCommand('cdkd state show', [
      { value: stackName, hole: 'stack', opts: { plainIdent: true } },
      { flag: '--stack-region', value: deps.stackRegion, hole: 'region' },
      ...account,
    ]).command;
    const dropCommand = pasteableCommand('cdkd state orphan', [
      { value: stackName, hole: 'stack', opts: { plainIdent: true } },
      { flag: '--stack-region', value: deps.stackRegion, hole: 'region' },
      { flag: '--resource', value: logicalId, hole: 'logicalId', opts: { plainIdent: true } },
      ...account,
    ]).command;
    const accountClause = withheldAccountClause(
      recovery,
      'the command lines below print'
    ).trimEnd();
    deps.logger.warn(
      safeMsg`Resource ${displaySafe(logicalId)} (${displaySafe(resourceType)}) has no non-empty string 'physicalId' in its state record, so cdkd cannot address it in AWS and did not try to delete it while removing it from the template. Its cdkd state record was KEPT, so the next 'cdkd deploy' re-attempts the delete. Repair the record's 'physicalId', or delete the resource by hand and drop the record.${accountClause === '' ? '' : ` ${accountClause}`}
Inspect it with: ${showCommand}
Drop the record with: ${dropCommand}`
    );
    if (counts) counts.deleteSkipped++;
    return { deleteSkipped: reason };
  }

  const governingPolicy = effectiveDeletionPolicy(
    resourceType,
    deletionPolicy,
    currentResource.properties
  );
  const finalSnapshotIdentifier = await prepareFinalSnapshotForDelete(
    deps.replacementDeps(),
    logicalId,
    resourceType,
    currentResource,
    governingPolicy,
    createUnionSecretMasker([secretNameBagFor(deps.secretsRun(), logicalId)])
  );

  const deleteRoute = deps.providerRegistry.getProviderFor({
    resourceType,
    provisionedBy: currentResource.provisionedBy,
  });
  const deleteProvider = deleteRoute.provider;

  deps.logger.debug(safeMsg`Deleting ${logicalId} (${resourceType})`);
  let deleteResult: void | ResourceDeleteResult = undefined;
  const inlinePolicyClaimed = deps.inlinePolicyClaimedFor(resourceType, logicalId, stateResources);
  const deleteProperties = await convertDeleteBag(
    resourceType,
    currentResource.properties,
    [secretNameBagFor(deps.secretsRun(), logicalId)],
    currentResource
  );
  try {
    deleteResult = await deps.withRetry(
      () =>
        leavingSharedIds(deleteProvider, currentResource).delete(
          logicalId,
          currentResource.physicalId,
          resourceType,
          deleteProperties,
          {
            expectedRegion: deps.stackRegion,
            ...(inlinePolicyClaimed && { inlinePolicyClaimed }),
            ...(finalSnapshotIdentifier !== undefined && { finalSnapshotIdentifier }),
            deletionPolicy: governingPolicy ?? 'Delete',
            ...(deps.options.skipFinalSnapshot === true && { skipFinalSnapshot: true }),
            recordedAttributes: currentResource.attributes,
            recordedCreateOnlyDrops: currentResource.acceptedCreateOnlyDrops,
            recordedNoEchoLeaves: currentResource.noEchoLeaves,
            recordedTypedPayloadLeaves: currentResource.typedPayloadLeaves,
            recordedCustomResourceStackId: currentResource.customResourceStackId,
            ...owedDeleteContext(currentResource),
            maskSecrets: createUnionSecretMasker([secretNameBagFor(deps.secretsRun(), logicalId)]),
            maskStackSecretNames: stackSecretNameMasker(deps.secretsRun()),
          }
        ),
      logicalId,
      3,
      5_000,
      deleteProvider
    );
  } catch (deleteError) {
    const msg = describeAwsFailure(deleteError).detail;
    // Typed guards first: error messages contain user-chosen names that can match `NotFound`
    // substrings.
    if (isAlreadyDeletedFailure(deleteError, msg, [logicalId, currentResource.physicalId])) {
      deps.logger.debug(
        safeMsg`Resource ${logicalId} already deleted (${asIsMessage(msg)}), removing from state`
      );
    } else {
      throw deleteError;
    }
  }

  reportDeleteGuards(deleteResult, {
    physicalId: currentResource.physicalId,
    resourceType,
    provisionedBy: deleteRoute.provisionedBy,
  });

  // Keep outside the catch above so a skip reason is never classified as "already deleted".
  const deleteSkipped = deleteSkipReason(deleteResult);
  if (deleteSkipped !== undefined) {
    if (progress) progress.current++;
    const skipPrefix = progress ? `[${progress.current}/${progress.total}] ` : '  ';
    renderer.removeTask(logicalId);
    deps.logger.info(
      safeMsg`${skipPrefix}${formatResourceLine(
        'skipped',
        logicalId,
        resourceType,
        `skipped (${deleteSkipped})`
      )}`
    );
    // Never suggest whole-stack `state orphan` of this stack: it drops every live record. For a
    // nested-stack row, target the child stack's record instead.
    const nested = resourceType === 'AWS::CloudFormation::Stack';
    const recordStack = nested ? nestedChildStackName(stackName, logicalId) : stackName;
    // The interrupt suffix is last in the reason so a child name cannot forge it.
    const interrupted = nested && deleteSkipped.endsWith(' was interrupted');
    const recovery = deps.options.refusalRecovery;
    const account = accountArgs(recovery);
    const accountClause = withheldAccountClause(
      recovery,
      'the command lines below print'
    ).trimEnd();
    const stackArg = {
      value: recordStack,
      hole: nested ? 'child-stack' : 'stack',
      opts: { plainIdent: true },
    };
    deps.logger.warn(
      safeMsg`${deleteSkippedMessage(
        logicalId,
        displayPhysicalId(currentResource.resourceType, currentResource.physicalId),
        deleteSkipped,
        'while removing it from the template'
      )}` +
        `. Its cdkd state record was KEPT, so the next 'cdkd deploy' re-attempts the ` +
        `delete. Repair the record first (for a nested stack it is the CHILD's own ` +
        `state, whose other resources may already be gone), or delete the resource by ` +
        `hand and drop the record.` +
        (interrupted
          ? ` The commands name the child stack record. Its destroy was interrupted: re-run ` +
            safeMsg`${proseQuoted(cdkdRemedy('cdkd deploy'))} to resume it, and drop the child record only if that cannot finish, ` +
            `after deleting by hand what the child still holds (the inspect command with ` +
            `--show-nested lists every level; a child with nested stacks of its own has records ` +
            `under '<child>~<logicalId>' too, each needing the same drop).`
          : nested
            ? ` The commands name the child stack record. Dropping it drops every record the ` +
              `child still has and nothing reaches those resources again, so first delete by hand ` +
              `what the child still holds (the inspect command with --show-nested lists every ` +
              `level; a child with nested stacks of its own has records under ` +
              `'<child>~<logicalId>' too, each needing the same drop). The next 'cdkd deploy' ` +
              `then removes this row.`
            : ` Keep '--resource' on the drop: without it the command drops the record of every ` +
              `resource in this still-deployed stack.`) +
        // `--stack-region` is required: without it `state orphan` drops this name's records in
        // every region.
        (accountClause === '' ? '' : safeMsg` ${accountClause}`) +
        safeMsg`\nInspect it with: ${
          pasteableCommand('cdkd state show', [
            stackArg,
            { flag: '--stack-region', value: deps.stackRegion, hole: 'region' },
            ...account,
          ]).command
        }` +
        safeMsg`\nDrop the record with: ${
          pasteableCommand('cdkd state orphan', [
            stackArg,
            { flag: '--stack-region', value: deps.stackRegion, hole: 'region' },
            ...(nested
              ? []
              : [
                  {
                    flag: '--resource',
                    value: logicalId,
                    hole: 'logicalId',
                    opts: { plainIdent: true },
                  },
                ]),
            ...account,
          ]).command
        }`
    );
    // Keep the state record and don't count it deleted: the resource may still exist; next deploy
    // retries.
    if (counts) counts.deleteSkipped++;
    return { deleteSkipped };
  }

  delete stateResources[logicalId];
  if (counts) counts.deleted++;
  if (progress) progress.current++;
  const deletePrefix = progress ? `[${progress.current}/${progress.total}] ` : '  ';
  renderer.removeTask(logicalId);
  deps.logger.info(
    safeMsg`${deletePrefix}${formatResourceLine('deleted', logicalId, resourceType)}`
  );
  return;
}
