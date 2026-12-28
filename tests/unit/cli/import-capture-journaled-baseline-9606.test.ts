import { expect, it, vi } from 'vite-plus/test';
import { captureObservedForImportedResources } from '../../../src/cli/commands/import/observed-capture.js';
import { ObservedBaselineRefusals } from '../../../src/cli/commands/import/types.js';
import { keysMissingFromIncompleteRead } from '../../../src/provisioning/incomplete-cc-read.js';
import { IncompleteReadError, type ReadCurrentStateContext } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

const RG = 'AWS::ElastiCache::ReplicationGroup';
const whole = { ReplicationGroupId: 'rg', ReplicationGroupDescription: 'd', Port: 6379 };
const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

// go-to-k/cdkd#9606: `cdkd import` over a stack whose last deploy did not finish.
it.each([
  ['a partial answer', { ReplicationGroupId: 'rg', Port: 6379 }, false],
  ['a whole answer', whole, true],
])('records a baseline from %s: %s', async (_name, answer, recorded) => {
  const before = {
    physicalId: 'rg',
    resourceType: RG,
    provisionedBy: 'cc-api',
    properties: { ReplicationGroupDescription: 'd', Port: 6379 },
    observedProperties: whole,
    attributes: {},
    dependencies: [],
  } as ResourceState;
  const { observedProperties: _none, ...bare } = before;
  const state = { resources: { M: bare }, lastModified: 1, outputs: {} } as unknown as StackState;
  const provider = {
    readCurrentState: async (physicalId: string, logicalId: string, resourceType: string, properties: Record<string, unknown>, context: ReadCurrentStateContext) => {
      const missing = await keysMissingFromIncompleteRead({ logicalId, physicalId, resourceType }, answer, {
        baseline: context.driftBaseline,
        baselineFromCloudControl: context.ccApiRead,
        properties,
      });
      if (missing.length > 0) throw new IncompleteReadError(resourceType, missing);
      return answer;
    },
  };
  await captureObservedForImportedResources(
    state,
    { getProviderFor: () => ({ provider, provisionedBy: 'cc-api' }) } as never,
    logger as never,
    new ObservedBaselineRefusals(),
    new Set(),
    new Set(),
    undefined,
    {
      loadJournal: async () => ({
        segments: [
          {
            timestamp: 1,
            operations: [{ logicalId: 'M', changeType: 'UPDATE', resourceType: RG, physicalId: 'rg', previousState: before, properties: bare.properties }],
          },
        ] as never,
      }),
    }
  );
  expect(state.resources['M']!.observedProperties !== undefined).toBe(recorded);
});
