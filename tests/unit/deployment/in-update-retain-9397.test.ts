/**
 * go-to-k/cdkd#9397, the deploy side: a provider replacing inside its own `update()` under the
 * template's `UpdateReplacePolicy: Retain` keeps the old resource, untracked, as the engine's own
 * create-first replacement does. `Delete`, `Snapshot` and no policy still delete it.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { replacementHarness, type Harness } from './_replacement-delete-harness.js';
import { supersededResourcesOf } from '../../../src/deployment/superseded-resources.js';
import type { UpdateContext } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';
import { ReplacementRunState } from '../../../src/deployment/deploy-engine/replacement/run-state.js';
import { keepRetainedInUpdateOld } from '../../../src/deployment/deploy-engine/update-in-place/retain-on-replace.js';
import { isRefusedBeforeApplying } from '../../../src/deployment/prior-attempt-scope.js';

const printed = vi.hoisted(() => ({
  info: [] as string[],
  warn: [] as string[],
}));
vi.mock('../../../src/utils/logger.js', async () => {
  const sink = (level: 'info' | 'warn') =>
    vi.fn((message: unknown) => {
      printed[level].push(String(message));
    });
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: sink('info'),
    warn: sink('warn'),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  IntrinsicFunctionResolver: vi.fn(() => ({
    getPhysicalIdFallbackCount: vi.fn().mockReturnValue(0),
    resetPhysicalIdFallbackCount: vi.fn(),
    resolve: vi.fn().mockImplementation((value: unknown) => Promise.resolve(value)),
    resolveParameters: vi.fn().mockReturnValue({}),
    evaluateConditions: vi.fn().mockResolvedValue({}),
  })),
}));

vi.mock('../../../src/deployment/resource-deadline.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/deployment/resource-deadline.js')>()),
  withResourceDeadline: vi.fn(async (operation: () => Promise<unknown>) => operation()),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

vi.mock('../../../src/utils/live-renderer.js', () => ({
  getLiveRenderer: () => ({
    start: vi.fn(),
    stop: vi.fn(),
    addTask: vi.fn(),
    removeTask: vi.fn(),
    updateTaskLabel: vi.fn(),
    printAbove: (write: () => void) => write(),
  }),
}));

const linkContexts = (h: Harness): Array<UpdateContext | undefined> =>
  vi
    .mocked(h.provider.update)
    .mock.calls.filter((call) => call[0] === 'Link')
    .map((call) => call[5]);

describe("a provider's own create-first replacement under UpdateReplacePolicy: Retain (#9397)", () => {
  let h: Harness;
  beforeEach(() => {
    printed.info.length = 0;
    printed.warn.length = 0;
    h = replacementHarness();
  });

  it('keeps the old resource, untracked, and names it retained for the rollback', async () => {
    const { state, completedOperations } = await h.deploy({
      entry: 'provider-create-first',
      updateReplacePolicy: 'Retain',
    });
    expect(linkContexts(h).map((c) => c?.retainOldOnReplace)).toEqual([true]);
    expect(h.order).not.toContain('delete Link-a');
    expect(h.live.has('Link-a')).toBe(true);
    expect(state.resources['Link']!.physicalId).toBe('Link-b');
    expect(supersededResourcesOf(state)).toEqual([]);
    expect(state.destroyUnsettled).toBeUndefined();
    for (const save of h.saves) {
      expect(supersededResourcesOf(save).map((e) => e.state.physicalId)).not.toContain('Link-a');
      expect(save.destroyUnsettled).toBeUndefined();
    }
    const op = completedOperations.find((o) => o.logicalId === 'Link')!;
    expect(op.oldResourceRetained).toBe(true);
    expect(op.oldResourceMaySurvive).toBeUndefined();
    const warned = printed.warn.join('\n');
    expect(warned).toContain('Link has UpdateReplacePolicy: Retain');
    expect(warned).toContain('(Link-a) is RETAINED and no longer tracked by cdkd');
  });

  for (const policy of ['Delete', 'Snapshot', undefined] as const) {
    it(`UpdateReplacePolicy ${policy ?? 'absent'}: the old resource is deleted as before`, async () => {
      const { state, completedOperations } = await h.deploy({
        entry: 'provider-create-first',
        ...(policy !== undefined && { updateReplacePolicy: policy }),
      });
      expect(linkContexts(h).map((c) => c?.retainOldOnReplace)).toEqual([undefined]);
      expect(h.order).toContain('delete Link-a');
      expect(h.live.has('Link-a')).toBe(false);
      expect(state.resources['Link']!.physicalId).toBe('Link-b');
      expect(completedOperations.find((o) => o.logicalId === 'Link')!.oldResourceRetained).toBe(
        false
      );
      expect(printed.warn.join('\n')).not.toContain('UpdateReplacePolicy: Retain');
    });
  }

  it('a provider ignoring the flag meets a refused delete: nothing is sent, the old copy is kept', async () => {
    h.ignoresRetain = true;
    const { state, completedOperations } = await h.deploy({
      entry: 'provider-create-first',
      updateReplacePolicy: 'Retain',
    });
    expect(h.order).not.toContain('delete Link-a');
    expect(h.live.has('Link-a')).toBe(true);
    expect(state.resources['Link']!.physicalId).toBe('Link-b');
    const op = completedOperations.find((o) => o.logicalId === 'Link')!;
    expect(op.oldResourceMaySurvive).toBe('kept');
    // Reported once, as the provider's survivor: never also as a Retain one.
    expect(op.oldResourceRetained).toBe(false);
    expect(printed.warn.join('\n')).not.toContain('UpdateReplacePolicy: Retain');
  });

  it('a delete-first provider honouring Retain creates first and keeps the old resource (#9407)', async () => {
    const { state, completedOperations } = await h.deploy({
      entry: 'provider-delete-first',
      updateReplacePolicy: 'Retain',
    });
    expect(h.order).not.toContain('delete Link-a');
    expect(h.live.has('Link-a')).toBe(true);
    expect(state.resources['Link']!.physicalId).toBe('Link-b');
    expect(completedOperations.find((o) => o.logicalId === 'Link')!.oldResourceRetained).toBe(true);
    expect(printed.warn.join('\n')).toContain('UpdateReplacePolicy: Retain');
  });

  it('a delete-first provider ignoring Retain is refused before it sends anything (#9407)', async () => {
    h.ignoresRetain = true;
    const error = await h
      .deploy({ entry: 'provider-delete-first', updateReplacePolicy: 'Retain' })
      .then(() => undefined, (e: unknown) => e);
    expect(errorText(error)).toMatch(/UpdateReplacePolicy: Retain, but its update replaces it by deleting it first/);
    expect(h.order).not.toContain('delete Link-a');
    expect(h.order).not.toContain('create Link-b');
    expect(h.live.has('Link-a')).toBe(true);
  });

  it("a first attempt's refusal is journaled as refused before applying; a later one's is not (#9407)", async () => {
    h.ignoresRetain = true;
    const first = await h
      .deploy({ entry: 'provider-delete-first', updateReplacePolicy: 'Retain' })
      .then(() => undefined, (e: unknown) => e);
    expect(isRefusedBeforeApplying(first, 'Link')).toBe(true);

    h = replacementHarness();
    h.ignoresRetain = true;
    h.deleteFirstThrottledOnce = true;
    (h.provider as { disableOuterRetry?: boolean }).disableOuterRetry = false;
    const later = await h
      .deploy({ entry: 'provider-delete-first', updateReplacePolicy: 'Retain' })
      .then(() => undefined, (e: unknown) => e);
    expect(errorText(later)).toMatch(/replaces it by deleting it first/);
    expect(h.deleteFirstThrottledOnce).toBe(false);
    expect(isRefusedBeforeApplying(later, 'Link')).toBe(false);
  });

  it('a delete-first re-create CloudFormation updates in place deletes first under Retain (#9407)', async () => {
    h.deleteFirstCfnInPlace = true;
    const { state, completedOperations } = await h.deploy({
      entry: 'provider-delete-first',
      updateReplacePolicy: 'Retain',
    });
    expect(h.order.indexOf('create Link-b')).toBeGreaterThan(h.order.indexOf('delete Link-a'));
    expect(h.order.indexOf('delete Link-a')).toBeGreaterThanOrEqual(0);
    expect(state.resources['Link']!.physicalId).toBe('Link-b');
    expect(completedOperations.find((o) => o.logicalId === 'Link')!.oldResourceRetained).toBe(false);
  });

  it.each([undefined, 'Delete', 'Snapshot'] as const)(
    'a delete-first provider under %s still deletes first',
    async (policy) => {
      await h.deploy({
        entry: 'provider-delete-first',
        ...(policy !== undefined && { updateReplacePolicy: policy }),
      });
      expect(h.order.indexOf('delete Link-a')).toBeGreaterThanOrEqual(0);
      expect(h.order.indexOf('create Link-b')).toBeGreaterThan(h.order.indexOf('delete Link-a'));
    }
  );
});

/** The error and every `cause` it wraps. */
function errorText(error: unknown): string {
  const parts: string[] = [];
  for (let e = error, depth = 0; e instanceof Error && depth < 8; e = e.cause, depth++) {
    parts.push(e.message);
  }
  return parts.join('\n');
}

describe('keepRetainedInUpdateOld (#9397)', () => {
  const old = { physicalId: 'old-id', resourceType: 'AWS::IAM::Role' } as ResourceState;
  const engine = () => ({
    replacementRun: new ReplacementRunState(),
    logger: { warn: vi.fn() } as never,
  });

  it('keeps an old resource the replacement moved off', async () => {
    const e = engine();
    await keepRetainedInUpdateOld(e, 'R', old, { physicalId: 'new-id', wasReplaced: true });
    expect(e.replacementRun.retainedOldOnReplacement.has('R')).toBe(true);
  });

  it('keeps an old resource the copy shares its id with, when the provider says so (#9407)', async () => {
    const e = engine();
    await keepRetainedInUpdateOld(e, 'R', old, {
      physicalId: 'old-id',
      wasReplaced: true,
      oldRetained: true,
    });
    expect(e.replacementRun.retainedOldOnReplacement.has('R')).toBe(true);
  });

  const notKept: Array<[string, Parameters<typeof keepRetainedInUpdateOld>[3]]> = [
    ['an update in place', { physicalId: 'old-id', wasReplaced: false }],
    ['a replacement under the same id', { physicalId: 'old-id', wasReplaced: true }],
    [
      "the provider's own partial survivor",
      { physicalId: 'new-id', wasReplaced: true, outcome: 'partial', reason: 'not deleted' },
    ],
    [
      'a replacement whose old resource was gone (#9407)',
      { physicalId: 'new-id', wasReplaced: true, nothingRetained: true },
    ],
  ];
  it.each(notKept)('keeps nothing for %s', async (_name, result) => {
    const e = engine();
    await keepRetainedInUpdateOld(e, 'R', old, result);
    expect(e.replacementRun.retainedOldOnReplacement.size).toBe(0);
  });
});
