import type { DeployEngine } from '../../deploy-engine.js';
import {
  nestedOutsideReadDeferredNote,
  nestedRowsWithMovedOutsideReads,
  outsideReadResolver,
} from '../../nested-outside-reads.js';
import { makeCanonicalizePropertiesFn } from '../../../provisioning/canonicalize-properties.js';
import { getCurrentNestedStackContext } from '../../../provisioning/nested-stack-context.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { ResourceState } from '../../../types/state.js';

/** The nested stack rows this deploy runs because a value read below them moved. */
export async function nestedOutsideReadRowsOf(
  engine: DeployEngine,
  args: {
    template: CloudFormationTemplate;
    resources: Record<string, ResourceState>;
    stackName: string;
    alreadyForced: ReadonlySet<string>;
  }
): Promise<ReadonlySet<string>> {
  const nested = getCurrentNestedStackContext();
  const { options, stateBackend, exportIndexStore, stackRegion: region } = engine;
  const { forcedRows, deferredRows } = await nestedRowsWithMovedOutsideReads({
    ...args,
    region,
    nestedTemplates: nested?.nestedTemplates,
    assetRedirect: nested?.assetRedirect,
    stackTags: options.stackTags,
    stateBackend,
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
  for (const row of deferredRows) engine.logger.info(nestedOutsideReadDeferredNote(row));
  return forcedRows;
}
