import type { DeployEngine } from '../../deploy-engine.js';
import {
  type NestedOutsideReadRows,
  nestedOutsideReadDeferredNote,
  nestedRowsWithMovedOutsideReads,
  outsideReadResolver,
} from '../../nested-outside-reads.js';
import { withReadOnceStateReads } from '../../../cli/commands/diff-recursive/read-once-backend.js';
import { makeCanonicalizePropertiesFn } from '../../../provisioning/canonicalize-properties.js';
import { getCurrentNestedStackContext } from '../../../provisioning/nested-stack-context.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { ResourceChange, ResourceState } from '../../../types/state.js';

/** The nested stack rows this deploy runs because a value read below them moved, or may have. */
export async function nestedOutsideReadRowsOf(
  engine: DeployEngine,
  args: {
    template: CloudFormationTemplate;
    resources: Record<string, ResourceState>;
    stackName: string;
    alreadyForced: ReadonlySet<string>;
  }
): Promise<Pick<NestedOutsideReadRows, 'forcedRows' | 'deferredRows'>> {
  const nested = getCurrentNestedStackContext();
  const { options, stateBackend, exportIndexStore, stackRegion: region } = engine;
  const { forcedRows, unprovenRows, deferredRows } = await nestedRowsWithMovedOutsideReads({
    ...args,
    region,
    nestedTemplates: nested?.nestedTemplates,
    assetRedirect: nested?.assetRedirect,
    stackTags: options.stackTags,
    stateBackend: withReadOnceStateReads(stateBackend),
    readRecord: async (name, childRegion) =>
      (await stateBackend.getState(name, childRegion))?.state,
    resolver: outsideReadResolver({
      region,
      cfnFallback: options.cfnFallback,
      producerLookup: options.producerLookup,
      consumerAccount: options.consumerAccount,
    }),
    crossStack: exportIndexStore ? { exportIndex: exportIndexStore } : {},
    calculator: engine.diffCalculator,
    canonicalizeProperties: makeCanonicalizePropertiesFn(engine.providerRegistry),
    allowedUnsupportedProperties: engine.providerRegistry.getAllowedUnsupportedProperties?.(),
  });
  return { forcedRows: new Set([...forcedRows, ...unprovenRows]), deferredRows };
}

export function noteNestedRowsLeftBehind(
  engine: DeployEngine,
  deferredRows: ReadonlySet<string>,
  changes: ReadonlyMap<string, ResourceChange>
): void {
  engine.replacementRun.deferredOutsideReadRows = deferredRows;
  for (const row of deferredRows) {
    if (changes.get(row)?.changeType === 'NO_CHANGE') noteNestedRowLeftBehind(engine, row);
  }
}

/** For a row this deploy does not run; one that does run sends the value. */
export function noteNestedRowLeftBehind(engine: DeployEngine, logicalId: string): void {
  if (!engine.replacementRun.deferredOutsideReadRows.has(logicalId)) return;
  engine.logger.info(nestedOutsideReadDeferredNote(logicalId));
  engine.options.onNestedStackLeftBehind?.();
}
