import { expect, it, vi } from 'vite-plus/test';
import { captureObservedForImportedResources } from '../../../src/cli/commands/import/observed-capture.js';
import { ObservedBaselineRefusals } from '../../../src/cli/commands/import/types.js';
import { guardReadRetryDelays } from '../../../src/deployment/guard-read-retry.js';
import type { ReadCurrentStateContext } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';

guardReadRetryDelays.sleep = async () => {};

it('an import retries a throttled read, and records nothing the throttled attempt noted', async () => {
  const state = {
    resources: {
      Queue: {
        physicalId: 'q',
        resourceType: 'AWS::SQS::Queue',
        properties: { DelaySeconds: 1 },
        attributes: {},
        dependencies: [],
      },
    },
    lastModified: 1,
    outputs: {},
  } as unknown as StackState;
  let calls = 0;
  const provider = {
    readCurrentState: async (
      _id: string,
      _logicalId: string,
      _type: string,
      _properties: unknown,
      context: ReadCurrentStateContext
    ) => {
      if (++calls === 1) {
        context.unreadKeys?.add('DelaySeconds');
        throw Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' });
      }
      return { DelaySeconds: 1 };
    },
  };

  await captureObservedForImportedResources(
    state,
    { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) } as never,
    { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
    new ObservedBaselineRefusals(),
    new Set(['Queue']),
    new Set(),
    undefined,
    {}
  );

  expect(calls).toBe(2);
  expect(state.resources['Queue']!.observedProperties).toEqual({ DelaySeconds: 1 });
  expect(state.resources['Queue']!.unreadKeysAtCapture).toBeUndefined();
});
