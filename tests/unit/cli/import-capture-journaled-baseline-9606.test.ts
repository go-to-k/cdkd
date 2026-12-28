import { expect, it, vi } from 'vite-plus/test';
import { captureOptionsFor } from '../../../src/cli/commands/import/capture-with-other-stacks.js';
import { captureObservedForImportedResources } from '../../../src/cli/commands/import/observed-capture.js';
import { ObservedBaselineRefusals } from '../../../src/cli/commands/import/types.js';
import { keysMissingFromIncompleteRead } from '../../../src/provisioning/incomplete-cc-read.js';
import { IncompleteReadError, type ReadCurrentStateContext } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

const RG = 'AWS::ElastiCache::ReplicationGroup';
const whole = { ReplicationGroupId: 'rg', ReplicationGroupDescription: 'd', Port: 6379 };
const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

// go-to-k/cdkd#9606: `cdkd import` over a stack that already records the resource. The last good
// baseline is on the record it replaces, or in the journal of a deploy that did not finish; either
// can stand under another logical id.
const partial = { ReplicationGroupId: 'rg', Port: 6379 };
it.each([
  ['the record it replaces', 'M', partial, false],
  ['the record it replaces', 'Old', partial, false],
  ['the record it replaces', 'Old', whole, true],
  ['the journal', 'M', partial, false],
  ['the journal', 'Old', partial, false],
  ['the journal', 'Old', whole, true],
  ['nothing', 'Old', partial, true],
] as const)('a baseline in %s under %s, and the answer %j: recorded %s', async (where, id, answer, recorded) => {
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
  const stack = (resources: Record<string, ResourceState>): StackState =>
    ({ resources, lastModified: 1, outputs: {} }) as unknown as StackState;
  const state = stack({ M: { ...bare } });
  const existing = stack({ [id]: where === 'the record it replaces' ? before : { ...bare } });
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
    new Set(['M']),
    new Set(),
    existing,
    {
      loadJournal: async () =>
        where !== 'the journal'
          ? null
          : {
              segments: [
                {
                  timestamp: 1,
                  operations: [{ logicalId: id, changeType: 'UPDATE', resourceType: RG, physicalId: 'rg', previousState: before, properties: bare.properties }],
                },
              ] as never,
            },
    }
  );
  expect(state.resources['M']!.observedProperties !== undefined).toBe(recorded);
});

it('names the journal an import could not read', async () => {
  const warn = vi.fn();
  const options = await captureOptionsFor(
    {
      stateBackend: {
        loadRollbackJournal: async () => {
          throw new Error('refused');
        },
      } as never,
      logger: { ...logger, warn } as never,
      stackName: 's',
      region: 'us-east-1',
    },
    { resources: {}, outputs: {} } as never,
    false
  );
  await expect(options.loadJournal()).rejects.toThrow('refused');
  expect(warn.mock.calls.join()).toContain('rollback journal');
});
