/**
 * Build bags with `JSON.parse`: a `{ __proto__: 'x' }` literal sets the prototype and makes the
 * case vacuous.
 */

import { describe, it, expect, vi } from 'vite-plus/test';
import {
  replayRollback,
  replayFailedOperations,
  type CompletedOperation,
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import type { ResourceState } from '../../../src/types/state.js';

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const TYPE = 'Custom::Thing';

const silentLogger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  setLevel: vi.fn(),
  child: () => silentLogger,
} as unknown as RollbackExecutorContext['logger'];

function res(overrides: Partial<ResourceState> = {}): ResourceState {
  return {
    physicalId: 'phys',
    resourceType: TYPE,
    properties: {},
    attributes: {},
    dependencies: [],
    ...overrides,
  };
}

function makeCtx(provider: { update?: unknown; create?: unknown; delete?: unknown }) {
  const ctx: RollbackExecutorContext = {
    region: 'us-east-1',
    logger: silentLogger,
    providerRegistry: {
      getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
    } as unknown as RollbackExecutorContext['providerRegistry'],
    recordEvent: () => {},
  };
  return ctx;
}

const bag = (marker: string): Record<string, unknown> =>
  JSON.parse(
    `{"__proto__":"top-${marker}","Nested":{"__proto__":"inner-${marker}","Ordinary":"o"},` +
      `"List":[{"__proto__":"in-array-${marker}"}]}`
  ) as Record<string, unknown>;

/**
 * Check own keys: `bag['__proto__']` returns a truthy Object.prototype even when the key was
 * dropped.
 */
function expectProtoKept(received: unknown, marker: string): void {
  const top = received as Record<string, unknown>;
  expect(Object.keys(top).sort()).toEqual(['List', 'Nested', '__proto__']);
  expect(Object.hasOwn(top, '__proto__')).toBe(true);
  expect(top['__proto__']).toBe(`top-${marker}`);

  const nested = top['Nested'] as Record<string, unknown>;
  expect(Object.keys(nested).sort()).toEqual(['Ordinary', '__proto__']);
  expect(nested['__proto__']).toBe(`inner-${marker}`);

  const inArray = (top['List'] as Record<string, unknown>[])[0]!;
  expect(Object.hasOwn(inArray, '__proto__')).toBe(true);
  expect(inArray['__proto__']).toBe(`in-array-${marker}`);

  expect(Object.getPrototypeOf(top)).toBe(Object.prototype);
  expect(Object.getPrototypeOf(nested)).toBe(Object.prototype);
  expect(String(top)).toBe('[object Object]');
}

describe('rollback replay keeps a __proto__ property key (#2776)', () => {
  it('revert: both the desired and the previous bag handed to update() keep the key', async () => {
    const update = vi.fn().mockResolvedValue({ physicalId: 'phys' });
    const ctx = makeCtx({ update });
    const ops: CompletedOperation[] = [
      {
        logicalId: 'R',
        changeType: 'UPDATE',
        resourceType: TYPE,
        physicalId: 'phys',
        previousState: res({ properties: bag('desired') }),
      },
    ];
    // Must differ from previousState, or the op is `skip-already-done`.
    const state: Record<string, ResourceState> = { R: res({ properties: bag('current') }) };

    await replayRollback(ops, state, 'S', ctx);

    expect(update).toHaveBeenCalledTimes(1);
    expectProtoKept(update.mock.calls[0]![3], 'desired');
    expectProtoKept(update.mock.calls[0]![4], 'current');
  });

  it('--revert-failed: the desired and the attempted bag handed to update() keep the key', async () => {
    const update = vi.fn().mockResolvedValue({ physicalId: 'phys' });
    const ctx = makeCtx({ update });
    const failed: FailedOperation[] = [
      {
        logicalId: 'R',
        changeType: 'UPDATE',
        resourceType: TYPE,
        physicalId: 'phys',
        previousState: res({ properties: bag('desired') }),
        attemptedProperties: bag('attempted'),
      },
    ];
    const state: Record<string, ResourceState> = { R: res({ properties: bag('attempted') }) };

    await replayFailedOperations(failed, state, 'S', ctx);

    expect(update).toHaveBeenCalledTimes(1);
    expectProtoKept(update.mock.calls[0]![3], 'desired');
    expectProtoKept(update.mock.calls[0]![4], 'attempted');
  });

  it('an OBJECT-valued __proto__ stays data and does not become the bag prototype', async () => {
    const update = vi.fn().mockResolvedValue({ physicalId: 'phys' });
    const ctx = makeCtx({ update });
    const injected = (): Record<string, unknown> =>
      JSON.parse('{"__proto__":{"Injected":"x"},"Ordinary":"o"}') as Record<string, unknown>;
    const ops: CompletedOperation[] = [
      {
        logicalId: 'R',
        changeType: 'UPDATE',
        resourceType: TYPE,
        physicalId: 'phys',
        previousState: res({ properties: injected() }),
      },
    ];
    const state: Record<string, ResourceState> = {
      R: res({ properties: { Ordinary: 'changed' } }),
    };

    await replayRollback(ops, state, 'S', ctx);

    const desired = update.mock.calls[0]![3] as Record<string, unknown>;
    expect(Object.getPrototypeOf(desired)).toBe(Object.prototype);
    expect(desired['Injected']).toBeUndefined();
    expect(Object.hasOwn(desired, '__proto__')).toBe(true);
    expect(desired['__proto__']).toEqual({ Injected: 'x' });
  });

  it('reverse-replacement: the bag handed to the replay create() keeps the key', async () => {
    const create = vi.fn().mockResolvedValue({ physicalId: 'old-phys' });
    const del = vi.fn().mockResolvedValue(undefined);
    const ctx = makeCtx({ create, delete: del });
    const ops: CompletedOperation[] = [
      {
        logicalId: 'R',
        changeType: 'UPDATE',
        resourceType: TYPE,
        physicalId: 'new-phys',
        previousState: res({ physicalId: 'old-phys', properties: bag('recreate') }),
      },
    ];
    const state: Record<string, ResourceState> = {
      R: res({ physicalId: 'new-phys', properties: bag('current') }),
    };

    await replayRollback(ops, state, 'S', ctx);

    expect(create).toHaveBeenCalledTimes(1);
    expectProtoKept(create.mock.calls[0]![2], 'recreate');
  });
});
