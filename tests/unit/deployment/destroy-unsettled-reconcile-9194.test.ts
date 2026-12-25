/**
 * go-to-k/cdkd#9194: `reconcileDestroyUnsettled`, the deploy's read of the
 * records an interrupted destroy left suspect.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  DESTROY_SETTLE_WINDOW_MS,
  reconcileDestroyUnsettled,
  type DestroyUnsettledDeps,
} from '../../../src/deployment/deploy-engine/deploy-flow/destroy-unsettled.js';
import { refuseDestroyUnsettledForRefactor } from '../../../src/state/destroy-unsettled.js';
import { guardReadRetryDelays } from '../../../src/deployment/guard-read-retry.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

const rec = (patch: Partial<ResourceState> = {}): ResourceState => ({
  resourceType: 'AWS::Kinesis::Stream',
  physicalId: 'phys',
  properties: {},
  ...patch,
});

function stateWith(
  resources: Record<string, ResourceState>,
  patch: Partial<StackState> = {}
): StackState {
  return {
    version: 19,
    stackName: 'S',
    region: 'us-east-1',
    resources,
    outputs: {},
    lastModified: 1,
    destroyUnsettled: { since: 1 },
    ...patch,
  };
}

function deps(
  read: (physicalId: string, logicalId: string) => Promise<unknown>,
  extra: Partial<DestroyUnsettledDeps> = {}
) {
  const readCurrentState = vi.fn(read);
  const ccRead = vi.fn(async () => ({}) as unknown);
  const getProviderFor = vi.fn(() => ({ provider: { readCurrentState } }));
  const info = vi.fn();
  const warn = vi.fn();
  const d: DestroyUnsettledDeps = {
    providerRegistry: {
      getProviderFor,
      getCloudControlProvider: () => ({ readCurrentState: ccRead }),
    } as never,
    childState: vi.fn(async () => null),
    logger: { info, warn },
    ...extra,
  };
  return { d, readCurrentState, ccRead, getProviderFor, info, warn };
}

describe('reconcileDestroyUnsettled (go-to-k/cdkd#9194)', () => {
  it('reads nothing when the record carries no marker', async () => {
    const { d, getProviderFor } = deps(async () => RESOURCE_NOT_FOUND);
    const state = stateWith({ A: rec() }, { destroyUnsettled: undefined });
    delete state.destroyUnsettled;
    expect(await reconcileDestroyUnsettled(d, 'S', state)).toBe(0);
    expect(getProviderFor).not.toHaveBeenCalled();
    expect(state.resources['A']).toBeDefined();
  });

  it('drops a gone record, keeps a present one, clears the marker and retires the generation', async () => {
    const { d, info } = deps(async (_p, logicalId) =>
      logicalId === 'Gone' ? RESOURCE_NOT_FOUND : { a: 1 }
    );
    const state = stateWith(
      { Gone: rec({ nameGeneration: 2 }), Here: rec() },
      { stackInstanceId: '11111111-1111-4111-8111-111111111111' }
    );
    expect(await reconcileDestroyUnsettled(d, 'S', state)).toBe(1);
    expect(Object.keys(state.resources)).toEqual(['Here']);
    expect(Object.hasOwn(state, 'destroyUnsettled')).toBe(false);
    expect(state.retiredNameGenerations).toEqual({ Gone: 2 });
    expect(String(info.mock.calls[0]![0])).toContain('Gone (AWS::Kinesis::Stream) was deleted by an interrupted cdkd destroy');
  });

  it('reads only the in-flight records a force-quit named', async () => {
    const { d, readCurrentState } = deps(async () => RESOURCE_NOT_FOUND);
    const state = stateWith(
      { A: rec(), B: rec() },
      { destroyUnsettled: { since: 1, inFlight: ['B'] } }
    );
    await reconcileDestroyUnsettled(d, 'S', state);
    expect(readCurrentState).toHaveBeenCalledTimes(1);
    expect(readCurrentState.mock.calls[0]![1]).toBe('B');
    expect(Object.keys(state.resources)).toEqual(['A']);
  });

  it('a malformed marker makes every record suspect', async () => {
    for (const marker of [null, 'x', [], { since: 1, inFlight: 'B' }, { since: 1, inFlight: [1] }]) {
      const { d, readCurrentState } = deps(async () => ({}));
      const state = stateWith({ A: rec(), B: rec() }, { destroyUnsettled: marker as never });
      await reconcileDestroyUnsettled(d, 'S', state);
      expect(readCurrentState, JSON.stringify(marker)).toHaveBeenCalledTimes(2);
      // No readable `since`: the window starts now, so the present records stay suspect.
      const readable = typeof (marker as { since?: unknown } | null)?.since === 'number';
      if (readable) expect(Object.hasOwn(state, 'destroyUnsettled')).toBe(false);
      else expect(state.destroyUnsettled?.inFlight, JSON.stringify(marker)).toEqual(['A', 'B']);
    }
  });

  it('skips Retain records and records with no physical id', async () => {
    const { d, readCurrentState } = deps(async () => RESOURCE_NOT_FOUND);
    const state = stateWith({
      Kept: rec({ deletionPolicy: 'Retain' }),
      NoId: rec({ physicalId: '' }),
    });
    expect(await reconcileDestroyUnsettled(d, 'S', state)).toBe(0);
    expect(readCurrentState).not.toHaveBeenCalled();
    expect(Object.keys(state.resources)).toEqual(['Kept', 'NoId']);
  });

  it('uses the Cloud Control read for a provider with no reader of its own', async () => {
    const ccRead = vi.fn(async () => RESOURCE_NOT_FOUND);
    const { d } = deps(async () => ({}));
    d.providerRegistry = {
      getProviderFor: () => ({ provider: {} }),
      getCloudControlProvider: () => ({ readCurrentState: ccRead }),
    } as never;
    const state = stateWith({ A: rec() });
    expect(await reconcileDestroyUnsettled(d, 'S', state)).toBe(1);
    expect(ccRead).toHaveBeenCalledWith('phys', 'A', 'AWS::Kinesis::Stream', {});
  });

  it('refuses, changing nothing, on a throw, an unsupported read, a timeout or no reader', async () => {
    const shapes: Array<[string, DestroyUnsettledDeps['providerRegistry']]> = [
      [
        'throw',
        {
          getProviderFor: () => ({
            provider: { readCurrentState: async () => Promise.reject(new Error('AccessDenied')) },
          }),
        } as never,
      ],
      [
        'unsupported',
        { getProviderFor: () => ({ provider: { readCurrentState: async () => undefined } }) } as never,
      ],
      [
        'timeout',
        {
          getProviderFor: () => ({
            provider: { readCurrentState: () => new Promise(() => undefined) },
          }),
        } as never,
      ],
      [
        'no reader',
        {
          getProviderFor: () => ({ provider: {} }),
          getCloudControlProvider: () => ({ readCurrentState: async () => undefined }),
        } as never,
      ],
    ];
    for (const [label, providerRegistry] of shapes) {
      const { d } = deps(async () => ({}), { providerRegistry, readTimeoutMs: 5 });
      const state = stateWith({ A: rec() });
      await expect(reconcileDestroyUnsettled(d, 'S', state), label).rejects.toMatchObject({
        code: 'DEPLOY_DESTROY_UNSETTLED_UNREADABLE',
        message: expect.stringContaining('cdkd destroy S'),
      });
      await expect(reconcileDestroyUnsettled(d, 'S', stateWith({ A: rec() })), label).rejects.not.toThrow(
        /custom resource/
      );
      expect(state.resources['A'], label).toBeDefined();
      expect(state.destroyUnsettled, label).toEqual({ since: 1 });
    }
  });

  it('asks a throttled read again instead of refusing', async () => {
    guardReadRetryDelays.sleep = async () => undefined;
    try {
      let calls = 0;
      const { d } = deps(async () => {
        calls++;
        if (calls === 1) throw Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' });
        return RESOURCE_NOT_FOUND;
      });
      const state = stateWith({ A: rec() });
      expect(await reconcileDestroyUnsettled(d, 'S', state)).toBe(1);
      expect(calls).toBe(2);
    } finally {
      delete guardReadRetryDelays.sleep;
    }
  });

  it('a throttled read that lost to the timeout stops retrying', async () => {
    guardReadRetryDelays.sleep = (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5)));
    try {
      let calls = 0;
      const { d } = deps(async () => {
        calls++;
        await new Promise((r) => setTimeout(r, 10));
        throw Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' });
      }, { readTimeoutMs: 5 });
      await expect(reconcileDestroyUnsettled(d, 'S', stateWith({ A: rec() }))).rejects.toThrow(/interrupted/);
      await new Promise((r) => setTimeout(r, 100));
      expect(calls).toBe(1);
    } finally {
      delete guardReadRetryDelays.sleep;
    }
  });

  it('a custom resource is unreadable without any read', async () => {
    for (const resourceType of ['Custom::Thing', 'AWS::CloudFormation::CustomResource']) {
      const { d, getProviderFor, ccRead } = deps(async () => ({}));
      const state = stateWith({ Cr: rec({ resourceType }) });
      await expect(reconcileDestroyUnsettled(d, 'S', state), resourceType).rejects.toThrow(
        /a custom resource cannot be checked/
      );
      expect(getProviderFor).not.toHaveBeenCalled();
      expect(ccRead).not.toHaveBeenCalled();
    }
  });

  it('runs each read inside the printing scope for its logical id', async () => {
    const scoped: string[] = [];
    const { d, readCurrentState } = deps(async () => ({}), {
      withPrinting: async (logicalId, read) => {
        scoped.push(logicalId);
        return read();
      },
    });
    await reconcileDestroyUnsettled(d, 'S', stateWith({ A: rec() }));
    expect(scoped).toEqual(['A']);
    expect(readCurrentState).toHaveBeenCalledTimes(1);
  });

  it('keeps a present record suspect inside the settle window, and clears it after', async () => {
    const since = 1_000_000;
    const inside = deps(async (_p, id) => (id === 'Gone' ? RESOURCE_NOT_FOUND : {}), {
      now: () => since + DESTROY_SETTLE_WINDOW_MS - 1,
    });
    const state = stateWith({ Gone: rec(), Here: rec() }, { destroyUnsettled: { since } });
    expect(await reconcileDestroyUnsettled(inside.d, 'S', state)).toBe(1);
    expect(state.destroyUnsettled).toEqual({
      since,
      inFlight: ['Here'],
      checkedAt: since + DESTROY_SETTLE_WINDOW_MS - 1,
    });
    expect(String(inside.warn.mock.calls[0]![0])).toContain('the next deploy checks them again');

    const after = deps(async () => ({}), { now: () => since + DESTROY_SETTLE_WINDOW_MS });
    expect(await reconcileDestroyUnsettled(after.d, 'S', state)).toBe(0);
    expect(Object.hasOwn(state, 'destroyUnsettled')).toBe(false);
    expect(after.warn).not.toHaveBeenCalled();
  });

  it('cdkd refactor refuses a marked stack and passes an unmarked one', () => {
    expect(() => refuseDestroyUnsettledForRefactor({ destroyUnsettled: { since: 1 } }, 'S')).toThrow(
      expect.objectContaining({ code: 'REFACTOR_DESTROY_UNSETTLED' })
    );
    expect(() => refuseDestroyUnsettledForRefactor({}, 'S')).not.toThrow();
    // A deploy read every suspect: refactoring a record it did not keep suspect is safe.
    const checked = { destroyUnsettled: { since: 1, inFlight: ['A'], checkedAt: 2 } };
    expect(() => refuseDestroyUnsettledForRefactor(checked, 'S')).not.toThrow();
    expect(() => refuseDestroyUnsettledForRefactor(checked, 'S', ['B'])).not.toThrow();
    expect(() => refuseDestroyUnsettledForRefactor(checked, 'S', ['A'])).toThrow(
      expect.objectContaining({
        code: 'REFACTOR_DESTROY_UNSETTLED',
        message: expect.stringContaining('found the resources this refactor would rename or move still in AWS'),
      })
    );
    // A malformed marker stays every record suspect, checked or not.
    expect(() =>
      refuseDestroyUnsettledForRefactor({ destroyUnsettled: { checkedAt: 2 } as never }, 'S')
    ).toThrow(expect.objectContaining({ code: 'REFACTOR_DESTROY_UNSETTLED' }));
  });

  it('a nested row is gone with its child record, present with a settled one, unreadable with a marked one', async () => {
    const row = rec({ resourceType: 'AWS::CloudFormation::Stack', physicalId: 'arn' });
    const child = stateWith({}, { stackName: 'S~Child' });
    const cases: Array<[string, StackState | null, number | 'refused']> = [
      ['gone', null, 1],
      ['present', { ...child, destroyUnsettled: undefined }, 0],
      ['marked', child, 'refused'],
    ];
    for (const [label, childRecord, expected] of cases) {
      const childState = vi.fn(async () => childRecord);
      const { d, getProviderFor } = deps(async () => ({}), { childState });
      const state = stateWith({ Child: row });
      const run = reconcileDestroyUnsettled(d, 'S', state);
      if (expected === 'refused') await expect(run, label).rejects.toThrow(/interrupted/);
      else expect(await run, label).toBe(expected);
      expect(childState).toHaveBeenCalledWith('S~Child');
      expect(getProviderFor).not.toHaveBeenCalled();
    }
  });
});
