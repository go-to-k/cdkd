/**
 * go-to-k/cdkd#8224: the non-deploy writers that install a full Cloud Control
 * read stamp `ccUnsetKeysAtCapture` from THAT read (`cdkd import`,
 * `cdkd state refresh-observed`, the documented path for a record captured
 * before the list existed), and `cdkd drift --accept` lists a key it accepts
 * as removed. Behavioural: each runs the real writer over a `cc-api` record.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  captureObservedForImportedResources,
  ObservedBaselineRefusals,
} from '../../../src/cli/commands/import.js';
import { refreshObservedForStack } from '../../../src/cli/commands/state/refresh-observed-stack.js';
import { listAcceptedRemovals } from '../../../src/provisioning/cc-unset-at-capture.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

const TOPIC = 'AWS::SNS::Topic';
const READ = { TopicName: 't', TopicArn: 'arn:aws:sns:us-east-1:123456789012:t', FifoTopic: false };

function stackOf(resources: Record<string, ResourceState>): StackState {
  return {
    version: STATE_SCHEMA_VERSION_CURRENT,
    stackName: 'App',
    region: 'us-east-1',
    resources,
    outputs: {},
    lastModified: 0,
  };
}

function topic(extra: Partial<ResourceState> = {}): ResourceState {
  return {
    physicalId: READ.TopicArn,
    resourceType: TOPIC,
    provisionedBy: 'cc-api',
    properties: { TopicName: 't' },
    attributes: {},
    dependencies: [],
    ...extra,
  };
}

const silent = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() };

function registry(provisionedBy: 'cc-api' | 'sdk', readbackKeys?: readonly string[]) {
  const provider = {
    readCurrentState: async () => structuredClone(READ),
    ...(readbackKeys && { getDriftReadbackKeys: () => readbackKeys }),
  };
  return {
    getProviderFor: () => ({ provider, provisionedBy }),
    getProvider: () => provider,
    shouldSkipResource: () => false,
  };
}

describe('cdkd import stamps the list from its read (#8224)', () => {
  it('lists DisplayName on a cc-api record, from the read it just took', async () => {
    const state = stackOf({ Topic: topic() });
    await captureObservedForImportedResources(
      state,
      registry('cc-api') as never,
      silent as never,
      new ObservedBaselineRefusals(new Set()),
      new Set(['Topic']),
      'reconcile-with-aws'
    );
    const r = state.resources['Topic']!;
    expect(r.observedProperties).toMatchObject(READ);
    expect(r.ccUnsetKeysAtCapture).toContain('DisplayName');
    expect(r.ccUnsetKeysAtCapture).not.toContain('FifoTopic');
  });

  it('on an SDK record lists the keys its provider declares reading (#8234)', async () => {
    const state = stackOf({ Topic: topic({ provisionedBy: 'sdk' }) });
    await captureObservedForImportedResources(
      state,
      registry('sdk', ['DisplayName', 'FifoTopic']) as never,
      silent as never,
      new ObservedBaselineRefusals(new Set()),
      new Set(['Topic']),
      'reconcile-with-aws'
    );
    expect(state.resources['Topic']!.ccUnsetKeysAtCapture).toEqual(['DisplayName']);
  });

  it('writes none on an SDK record whose provider declares nothing', async () => {
    const state = stackOf({ Topic: topic({ provisionedBy: 'sdk' }) });
    await captureObservedForImportedResources(
      state,
      registry('sdk') as never,
      silent as never,
      new ObservedBaselineRefusals(new Set()),
      new Set(['Topic']),
      'reconcile-with-aws'
    );
    expect(state.resources['Topic']).not.toHaveProperty('ccUnsetKeysAtCapture');
  });
});

describe('cdkd state refresh-observed gives an older record the list (#8224)', () => {
  it('stamps from the refreshed read, never the stale bag', async () => {
    // Captured before #8224 (no list), with a stale bag holding DisplayName.
    const before = stackOf({
      Topic: topic({ observedProperties: { ...READ, DisplayName: 'stale' } }),
    });
    const saved: StackState[] = [];
    const backend = {
      getState: vi.fn(async () => ({ state: structuredClone(before), etag: 'e' })),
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
      registry('cc-api') as never,
      { dryRun: false, logger: silent as never }
    );
    const r = saved.at(-1)!.resources['Topic']!;
    expect(r.observedProperties).not.toHaveProperty('DisplayName');
    expect(r.ccUnsetKeysAtCapture).toContain('DisplayName');
  });
});

describe('cdkd state refresh-observed on the SDK route (#8234)', () => {
  it('stamps from the provider declared keys', async () => {
    const before = stackOf({ Topic: topic({ provisionedBy: 'sdk', observedProperties: { ...READ } }) });
    const saved: StackState[] = [];
    const backend = {
      getState: vi.fn(async () => ({ state: structuredClone(before), etag: 'e' })),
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
      registry('sdk', ['DisplayName']) as never,
      { dryRun: false, logger: silent as never }
    );
    expect(saved.at(-1)!.resources['Topic']!.ccUnsetKeysAtCapture).toEqual(['DisplayName']);
  });
});

describe('the stamp follows the route the read took, not the record (#8234)', () => {
  it('a cc-api record read through the SDK provider takes its declared keys', async () => {
    const state = stackOf({ Topic: topic({ provisionedBy: 'cc-api' }) });
    await captureObservedForImportedResources(
      state,
      registry('sdk', ['DisplayName']) as never,
      silent as never,
      new ObservedBaselineRefusals(new Set()),
      new Set(['Topic']),
      'reconcile-with-aws'
    );
    expect(state.resources['Topic']!.ccUnsetKeysAtCapture).toEqual(['DisplayName']);
  });

  it('an sdk record read through Cloud Control takes the schema universe', async () => {
    const state = stackOf({ Topic: topic({ provisionedBy: 'sdk' }) });
    await captureObservedForImportedResources(
      state,
      registry('cc-api', ['DisplayName']) as never,
      silent as never,
      new ObservedBaselineRefusals(new Set()),
      new Set(['Topic']),
      'reconcile-with-aws'
    );
    expect(state.resources['Topic']!.ccUnsetKeysAtCapture).toContain('KmsMasterKeyId');
  });
});

describe('cdkd drift --accept lists a key it accepts as removed (#8224)', () => {
  it('adds the removed key to an existing list, never mints one', () => {
    const accepted = topic({ observedProperties: { ...READ }, ccUnsetKeysAtCapture: ['Zeta'] });
    listAcceptedRemovals(accepted, { ...READ, DisplayName: 'was-set' });
    expect(accepted.ccUnsetKeysAtCapture).toEqual(['DisplayName', 'Zeta']);
    const legacy = topic({ observedProperties: { ...READ } });
    listAcceptedRemovals(legacy, { ...READ, DisplayName: 'was-set' });
    expect(legacy).not.toHaveProperty('ccUnsetKeysAtCapture');
  });
});
