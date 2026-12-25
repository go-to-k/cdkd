import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { crossStackTaintOf, markCrossStackReadTainted } from '../display-taint.js';
import type { IntrinsicFunctionResolver } from '../../intrinsic-function-resolver.js';
import { displayLeaf, displayMasked, logOperand } from '../masking-display.js';
import { markNonRetryable } from '../../retryable-errors.js';
import { IntrinsicResolutionRefusalError } from '../../../utils/error-handler.js';
import { safeMsg } from '../../../utils/display-safe.js';
import type { ExportIndexEntry, ExportIndexStore } from '../../../state/export-index-store.js';
import {
  importableOutputKeys,
  type StackState,
  type StateImportEntry,
} from '../../../types/state.js';
import { sameRegion } from '../../../utils/aws-partition.js';
import { type ResolverContext, carriesDynamicReference, quotedRender } from '../support.js';
import { crossStackSourceKey } from '../../secret-redaction.js';
import { reresolveCrossStackValue } from './reresolve.js';
import { cfnStackNameOfStackId } from '../cfn-fallback.js';
import { refuseSecretDerivedName } from './derived-name.js';
import { recordMarkedExportNeedles } from './producer-credentials.js';
import { credentialValueJudgeOf } from '../../../provisioning/nested-output-credentials.js';

async function sameRegionExportEntry(
  resolver: IntrinsicFunctionResolver,
  context: ResolverContext,
  exportName: string,
  entry: NonNullable<Awaited<ReturnType<ExportIndexStore['lookup']>>>
): Promise<typeof entry | undefined> {
  try {
    const local = await context.stateBackend!.getState(
      entry.producerStack,
      resolver.resolverRegion,
      { readOnly: true }
    );
    if (!local || !importableOutputKeys(local.state).includes(exportName)) return undefined;
    // allow-template-keyed-bag-read: membership was just established by
    // `importableOutputKeys(local.state).includes(exportName)` above.
    const value = local.state.outputs[exportName];
    return {
      value,
      producerStack: entry.producerStack,
      producerRegion: resolver.resolverRegion,
      ...(credentialValueJudgeOf(local.state)(value) && { credential: true as const }),
    };
  } catch (err) {
    resolver.logger.debug(
      safeMsg`Same-region read for an exports index entry failed: ${logOperand(resolver, describeAwsFailure(err).detail, context, { render: 'plain' })}`
    );
    return undefined;
  }
}

export async function resolveImportValue(
  resolver: IntrinsicFunctionResolver,
  importValueArg: unknown,
  context: ResolverContext
): Promise<unknown> {
  // Build the key from the RAW argument: the persist path has only the unresolved leaf, and the
  // keys must match.
  const sourceKey = crossStackSourceKey({ 'Fn::ImportValue': importValueArg });

  const exportName = await resolver.resolveValue(importValueArg, context);

  if (typeof exportName !== 'string') {
    throw markNonRetryable(
      new Error(`Fn::ImportValue: export name must resolve to a string, got ${typeof exportName}`)
    );
  }
  refuseSecretDerivedName('Fn::ImportValue', 'export name', importValueArg, context);

  if (!context.stateBackend) {
    throw markNonRetryable(
      new Error('Fn::ImportValue: state backend is required for cross-stack references')
    );
  }

  const loggedExportName = logOperand(resolver, exportName, context, { render: 'plain' });
  resolver.logger.debug(`Resolving Fn::ImportValue: ${loggedExportName}`);

  if (crossStackTaintOf(context)?.exportTainted(resolver.resolverRegion, exportName) === true) {
    markCrossStackReadTainted();
  }
  const previewed = context.crossStackPreview?.exportValue(resolver.resolverRegion, exportName);
  const fromOther =
    previewed && previewed.producerStack !== context.stackName ? previewed : undefined;
  const removedFrom = fromOther?.kind === 'removed' ? fromOther.producerStack : undefined;
  if (fromOther && fromOther.kind !== 'removed') {
    const producer = displayMasked(resolver, fromOther.producerStack, context);
    if (fromOther.kind === 'unknown') {
      throw markNonRetryable(
        new IntrinsicResolutionRefusalError(
          `Fn::ImportValue ${quotedRender(loggedExportName, "'")}: stack ${producer}, diffed in this run, publishes a new value only when it deploys`
        )
      );
    }
    resolver.logger.info(
      safeMsg`Resolved Fn::ImportValue: ${loggedExportName} (from this diff of ${producer}, which changes it)`
    );
    return fromOther.value;
  }

  if (context.exportIndex) {
    // Keep this try around the lookup only: a re-resolution failure inside it would surface as
    // "export not found".
    let entry: Awaited<ReturnType<ExportIndexStore['lookup']>>;
    try {
      entry = await context.exportIndex.lookup(exportName);
    } catch (err) {
      resolver.logger.warn(
        `Exports index lookup failed for ${quotedRender(loggedExportName, "'", 'an export whose name is not a plain identifier')}: ` +
          `${logOperand(resolver, describeAwsFailure(err).detail, context, { render: 'plain' })}` +
          `; falling back to state.json scan`
      );
      entry = undefined;
    }
    // Same-named stacks in two regions overwrite each other's index entries, so a same-region
    // producer must win.
    if (
      entry &&
      !sameRegion(entry.producerRegion, resolver.resolverRegion) &&
      entry.producerStack !== context.stackName
    ) {
      entry = (await sameRegionExportEntry(resolver, context, exportName, entry)) ?? entry;
    }
    if (entry && (!context.stackName || entry.producerStack !== context.stackName)) {
      recordImport(resolver, context, exportName, entry.producerStack, entry.producerRegion);
      recordMarkedExportNeedles(context, entry);
      // Never log the value: state written by older binaries holds plaintext, and no needle exists
      // for it yet.
      resolver.logger.info(
        `Resolved Fn::ImportValue: ${loggedExportName} (from index: ` +
          `${displayMasked(resolver, entry.producerStack, context)} / ${displayMasked(resolver, entry.producerRegion, context)}; ` +
          `${carriesDynamicReference(entry.value) ? 'redacted dynamic reference' : 'literal value'})`
      );
      return await reresolveCrossStackValue(
        resolver,
        entry.value,
        entry.producerRegion,
        context,
        `Fn::ImportValue ${quotedRender(displayLeaf(resolver, exportName, context), "'")} (producer ${displayLeaf(resolver, entry.producerStack, context)} / ${displayLeaf(resolver, entry.producerRegion, context)})`,
        sourceKey,
        {
          stackName: entry.producerStack,
          region: entry.producerRegion,
          outputKey: exportName,
        }
      );
    }
  }

  const scannedAt = context.exportIndex?.loadCount;
  const allStacks = await context.stateBackend.listStacks();
  resolver.logger.debug(
    `Found ${allStacks.length} state record(s) to search for export: ${loggedExportName}`
  );

  // Re-resolve outside the per-stack catch, or its failure is reported as "export not found".
  let found:
    | { value: unknown; refStack: string; lookupRegion: string; state: StackState }
    | undefined;

  const inThisRegion = (r: { region?: string | undefined }): boolean =>
    r.region === undefined || sameRegion(r.region, resolver.resolverRegion);
  const scanOrder = [
    ...allStacks.filter(inThisRegion),
    ...allStacks.filter((r) => !inThisRegion(r)),
  ];
  for (const ref of scanOrder) {
    const { stackName: refStack, region: refRegion } = ref;
    if (refStack === removedFrom) continue;
    if (context.stackName && refStack === context.stackName) {
      resolver.logger.debug(
        `Skipping current stack: ${displayMasked(resolver, refStack, context)}`
      );
      continue;
    }

    try {
      const lookupRegion = refRegion ?? resolver.resolverRegion ?? '';
      if (!lookupRegion) {
        resolver.logger.debug(
          `No region available for stack ${quotedRender(displayMasked(resolver, refStack, context), "'")} — skipping (cdkd cannot read state without a region)`
        );
        continue;
      }
      const stateData = await context.stateBackend.getState(refStack, lookupRegion, {
        readOnly: true,
      });
      if (!stateData) {
        resolver.logger.debug(
          `No state found for stack: ${displayMasked(resolver, refStack, context)} (${displayMasked(resolver, lookupRegion, context)})`
        );
        continue;
      }

      const { state } = stateData;

      // `state.outputs` also holds plain Output names, which are not exports.
      if (importableOutputKeys(state).includes(exportName)) {
        // allow-template-keyed-bag-read: membership was just established by
        // `importableOutputKeys(state).includes(exportName)` above.
        const value = state.outputs[exportName];
        resolver.logger.info(
          `Resolved Fn::ImportValue: ${loggedExportName} (from stack: ${displayMasked(resolver, refStack, context)} / ${displayMasked(resolver, lookupRegion, context)}; ` +
            `${carriesDynamicReference(value) ? 'redacted dynamic reference' : 'literal value'})`
        );
        if (context.exportIndex && scannedAt !== undefined) {
          const scanned: ExportIndexEntry = {
            value,
            producerStack: refStack,
            producerRegion: lookupRegion,
            ...(credentialValueJudgeOf(state)(value) && { credential: true as const }),
          };
          context.exportIndex.patchEntry(exportName, scanned, { scannedAt }).catch((err) => {
            resolver.logger.debug(
              `Failed to patch exports index for ` +
                `${quotedRender(logOperand(resolver, exportName, context, { render: 'plain' }), "'", 'an export whose name is not a plain identifier')}: ` +
                `${logOperand(resolver, describeAwsFailure(err).detail, context, { render: 'plain' })}`
            );
          });
        }
        recordImport(resolver, context, exportName, refStack, lookupRegion);
        found = { value, refStack, lookupRegion, state };
        break;
      }
    } catch (error) {
      resolver.logger.warn(
        `Failed to read state for stack ${displayMasked(resolver, refStack, context)}: ` +
          `${logOperand(resolver, describeAwsFailure(error).detail, context, { render: 'plain' })}`
      );
      continue;
    }
  }

  if (found) {
    return await reresolveCrossStackValue(
      resolver,
      found.value,
      found.lookupRegion,
      context,
      `Fn::ImportValue ${quotedRender(displayLeaf(resolver, exportName, context), "'")} (producer ${displayLeaf(resolver, found.refStack, context)} / ${displayLeaf(resolver, found.lookupRegion, context)})`,
      sourceKey,
      {
        stackName: found.refStack,
        region: found.lookupRegion,
        outputKey: exportName,
        state: found.state,
      }
    );
  }

  if (resolver.cfnFallback) {
    const cfnExport = await resolver.cfnFallbackCache.lookupCfnExport(exportName, context);
    if (cfnExport) {
      // Recorded under the record name the producer takes once migrated to cdkd (#9170).
      const { exportingStackId } = cfnExport;
      const exportingStack = cfnStackNameOfStackId(exportingStackId);
      if (
        exportingStackId !== undefined &&
        exportingStack !== undefined &&
        context.recordedImports
      ) {
        const recordName = await resolver.cfnFallbackCache.recordNameOfCfnStack(
          exportingStackId,
          resolver.resolverRegion,
          `Fn::ImportValue ${quotedRender(loggedExportName, "'")}`
        );
        recordImport(
          resolver,
          context,
          exportName,
          recordName ?? exportingStack,
          resolver.resolverRegion,
          'cloudformation'
        );
      }
      // not-in-class(cfnExport.exportingStackId ? `; exporting stack:
      // ${cfnExport.exportingStackId}` : ''): AWS-assigned stack ARN. Never log the export value.
      resolver.logger.info(
        `Resolved Fn::ImportValue: ${loggedExportName} ` +
          `(from CloudFormation exports${
            cfnExport.exportingStackId ? `; exporting stack: ${cfnExport.exportingStackId}` : ''
          }; weak reference — producer is not cdkd-managed)`
      );
      // Not re-resolved: CloudFormation treats `{{resolve:...}}` in an export value as a literal.
      return cfnExport.value;
    }
  }

  if (removedFrom !== undefined) {
    const producer = displayMasked(resolver, removedFrom, context);
    const reason = `Fn::ImportValue ${quotedRender(loggedExportName, "'")}: stack ${producer}, which this run deploys first, stops exporting it, so \`cdkd deploy\` fails on this import. Remove the import, or keep the export.`;
    resolver.onRemovedRead?.(reason);
    throw markNonRetryable(new IntrinsicResolutionRefusalError(reason));
  }

  // Deliberately not markNonRetryable: the miss can follow a swallowed throttle or 5xx.
  throw new Error(
    `Fn::ImportValue: export ${quotedRender(loggedExportName, "'")} not found in any stack. ` +
      `Searched ${allStacks.length} cdkd state record(s)` +
      `${resolver.cfnFallback ? ' and CloudFormation exports' : ''}. ` +
      `Make sure the exporting stack has been deployed and the Output has an Export.Name property.`
  );
}

const cloudFormationImports = new WeakSet<StateImportEntry>();

/** True for an import a CloudFormation export answered: no cdkd record or lock stands behind it. */
export function isCloudFormationImport(entry: StateImportEntry): boolean {
  return cloudFormationImports.has(entry);
}

export function recordImport(
  _resolver: IntrinsicFunctionResolver,
  context: ResolverContext,
  exportName: string,
  producerStack: string,
  producerRegion: string,
  source: 'cdkd' | 'cloudformation' = 'cdkd'
): void {
  if (!context.recordedImports) return;
  const dup = context.recordedImports.find(
    (e) =>
      e.exportName === exportName &&
      e.sourceStack === producerStack &&
      sameRegion(e.sourceRegion, producerRegion)
  );
  // A cdkd answer for the same import outranks a CloudFormation one: the producer is then checked.
  if (dup !== undefined) {
    if (source === 'cdkd') cloudFormationImports.delete(dup);
    return;
  }
  const entry: StateImportEntry = {
    exportName,
    sourceStack: producerStack,
    sourceRegion: producerRegion,
  };
  if (source === 'cloudformation') cloudFormationImports.add(entry);
  context.recordedImports.push(entry);
}
