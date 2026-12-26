import { describe, expect, it, vi } from 'vite-plus/test';

import {
  captureObservedForImportedResources,
  ObservedBaselineRefusals,
} from '../../../src/cli/commands/import.js';
import { refreshObservedForStack } from '../../../src/cli/commands/state/refresh-observed-stack.js';
import type { ReadCurrentStateContext } from '../../../src/types/resource.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

const TYPE = 'AWS::SNS::Topic';

const provider = {
  readCurrentState: async (
    _physicalId: string,
    _logicalId: string,
    _resourceType: string,
    _properties?: Record<string, unknown>,
    context?: ReadCurrentStateContext
  ) => {
    context?.unreadKeys?.add('Tags');
    return { TopicName: 't', Tags: [] };
  },
};

const registry = {
  getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
  getProvider: () => provider,
  shouldSkipResource: () => false,
};

const silent = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() };

const stack = (): StackState => ({
  version: STATE_SCHEMA_VERSION_CURRENT,
  stackName: 'App',
  region: 'us-east-1',
  resources: {
    Topic: {
      physicalId: 'arn:aws:sns:us-east-1:123456789012:t',
      resourceType: TYPE,
      properties: { TopicName: 't', Tags: [{ Key: 'a', Value: '1' }] },
      attributes: {},
      dependencies: [],
    },
  },
  outputs: {},
  lastModified: 0,
});

function expectTagsUnread(record: ResourceState): void {
  expect(record.observedProperties).toHaveProperty('TopicName', 't');
  expect(record.observedProperties).not.toHaveProperty('Tags');
  expect(record.unreadKeysAtCapture).toEqual(['Tags']);
}

describe('a capture settles the keys its read could not answer (#9150)', () => {
  it('cdkd import', async () => {
    const state = stack();
    await captureObservedForImportedResources(
      state,
      registry as never,
      silent as never,
      new ObservedBaselineRefusals(new Set()),
      new Set(['Topic']),
      'reconcile-with-aws'
    );
    expectTagsUnread(state.resources['Topic']!);
  });

  it('cdkd import keeps an accepted value of a record it did not import again (#9364)', async () => {
    const state = stack();
    const accepted = [{ Key: 'a', Value: 'accepted' }];
    state.resources['Topic']!.observedProperties = { TopicName: 't', Tags: accepted };
    await captureObservedForImportedResources(
      state,
      registry as never,
      silent as never,
      new ObservedBaselineRefusals(new Set()),
      new Set(),
      'reconcile-with-aws'
    );
    const record = state.resources['Topic']!;
    expect(record.observedProperties).toHaveProperty('Tags', accepted);
    expect(record.unreadKeysAtCapture).toBeUndefined();
  });

  it('cdkd state refresh-observed', async () => {
    const saved: StackState[] = [];
    const backend = {
      getState: vi.fn(async () => ({ state: stack(), etag: 'e' })),
      saveState: vi.fn(async (_s: string, _r: string, state: StackState) => {
        saved.push(state);
        return 'e2';
      }),
    };
    const locks = {
      acquireLock: vi.fn(async () => true),
      releaseLock: vi.fn(async () => undefined),
      getLockInfo: vi.fn(async () => null),
    };
    await refreshObservedForStack(
      'App',
      'us-east-1',
      backend as never,
      locks as never,
      registry as never,
      { dryRun: false, logger: silent as never }
    );
    expectTagsUnread(saved.at(-1)!.resources['Topic']!);
  });
});
