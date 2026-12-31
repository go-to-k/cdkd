import type { DeployEngine } from '../../deploy-engine.js';
import {
  type NestedOutsideReadRows,
  nestedOutsideReadDeferredNote,
  nestedRowsHoldingUnsentProperties,
  nestedRowsWithMovedOutsideReads,
  outsideReadResolver,
} from '../../nested-outside-reads.js';
import { nestedUnsentPropertyDeferredNote } from '../../nested-unsent-properties.js';
import { childTemplateLoader } from '../../nested-output-templates.js';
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
): Promise<{
  outside: Pick<NestedOutsideReadRows, 'forcedRows' | 'deferredRows'>;
  unsent: Pick<NestedOutsideReadRows, 'forcedRows' | 'deferredRows'>;
}> {
  const nested = getCurrentNestedStackContext();
  const { options, exportIndexStore, stackRegion: region } = engine;
  // The two checks read a child they share once.
  const stateBackend = withReadOnceStateReads(engine.stateBackend);
  const check = {
    contexts: new Map(),
    ...args,
    region,
    loader: childTemplateLoader(nested?.nestedTemplates),
    assetRedirect: nested?.assetRedirect,
    stackTags: options.stackTags,
    stateBackend,
    readRecord: async (name: string, childRegion: string) =>
      (await stateBackend.getState(name, childRegion, { readOnly: true }))?.state,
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
  };
  const [{ forcedRows, unprovenRows, deferredRows }, unsent] = await Promise.all([
    nestedRowsWithMovedOutsideReads(check),
    nestedRowsHoldingUnsentProperties(check),
  ]);
  return {
    outside: { forcedRows: new Set([...forcedRows, ...unprovenRows]), deferredRows },
    unsent: {
      forcedRows: unsent.forcedRows,
      deferredRows: new Set([...unsent.deferredRows, ...unsent.unprovenRows]),
    },
  };
}

export function noteNestedRowsLeftBehind(
  engine: DeployEngine,
  deferredRows: ReadonlySet<string>,
  unsentRows: ReadonlySet<string>,
  changes: ReadonlyMap<string, ResourceChange>
): void {
  engine.replacementRun.deferredOutsideReadRows = deferredRows;
  engine.replacementRun.deferredUnsentPropertyRows = unsentRows;
  for (const row of new Set([...unsentRows, ...deferredRows])) {
    if (changes.get(row)?.changeType === 'NO_CHANGE') noteNestedRowLeftBehind(engine, row);
  }
}

/** For a row this deploy does not run; one that does run sends the value. */
export function noteNestedRowLeftBehind(engine: DeployEngine, logicalId: string): void {
  if (engine.replacementRun.deferredUnsentPropertyRows.has(logicalId)) {
    engine.logger.info(nestedUnsentPropertyDeferredNote(logicalId));
  }
  if (!engine.replacementRun.deferredOutsideReadRows.has(logicalId)) return;
  engine.logger.info(nestedOutsideReadDeferredNote(logicalId));
  engine.options.onNestedStackLeftBehind?.();
}
