/**
 * go-to-k/cdkd#9445: the put-back after a revert reads the identity of a copy only an earlier run
 * re-created too. When that read refuses, the step is a skip: no stamp of it is journaled, the saved
 * record keeps no baseline read from that copy, and the next run, finding no stamp, skips it again.
 */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', () => {
  const l = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), setLevel: vi.fn(), child: () => l };
  return { getLogger: () => l };
});
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));
const holder = vi.hoisted(() => ({ provider: {} as Record<string, unknown> }));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProviderFor: () => ({ provider: holder.provider, provisionedBy: 'sdk' }),
    getProvider: () => holder.provider,
    setCustomResourceResponseBucket: vi.fn(),
  })),
  isCustomResource: () => false,
}));
vi.mock('../../../src/cli/commands/deployment-events-run.js', () => ({
  startRunRecorder: () => ({ record: vi.fn(), finalize: vi.fn().mockResolvedValue(undefined) }),
}));
vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  // One retry after a throttle, as the real schedule would after its backoff.
  const withRetry = vi.fn(async (fn: () => Promise<unknown>) =>
    fn().catch((error: unknown) => {
      if ((error as Error).name !== 'ThrottlingException') throw error;
      return fn();
    })
  );
  return { ...actual, withRetry };
});
const setupMock = vi.hoisted(() => vi.fn());
vi.mock('../../../src/cli/commands/state.js', async () => {
  const actual = await vi.importActual<typeof import('../../../src/cli/commands/state.js')>(
    '../../../src/cli/commands/state.js'
  );
  return { ...actual, setupStateBackend: (...args: unknown[]) => setupMock(...args) };
});
vi.mock('../../../src/provisioning/create-only-properties.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/provisioning/create-only-properties.js')>();
  return { ...actual, getCreateOnlyPropertyPaths: async () => [] };
});

import { D, E, createD, harness as worldHarness, rec, replace, segment, skipsOf, type World } from './_live-identity-harness.js';
import type { CompletedOperation } from '../../../src/deployment/rollback-executor.js';

const harness = (opts: Parameters<typeof worldHarness>[1] = {}) => worldHarness({ holder, setupMock }, opts);

beforeEach(() => {
  setupMock.mockReset();
});

// T's in-place update also set Description, which the restored template does not declare: the
// revert leaves it, and the put-back sends the earlier value.
const updateD = {
  ...createD,
  changeType: 'UPDATE',
  properties: { DisplayName: 'v1b', Description: 'x' },
  previousState: { ...rec(D, 'v1'), observedProperties: { DisplayName: 'v1', Description: 'old' } },
} as CompletedOperation;
const world = (): World => ({
  segments: [segment(1, [createD]), segment(2, [updateD]), segment(3, [replace(D, E, 'v1b', 'v2')])],
  resources: { T: rec(E, 'v2') },
  live: [[E, { DisplayName: 'v2' }]],
});
// Reads of D in the re-run: before the first send, at the attempt, then at the put-back.
const PUT_BACK_READ = 3;

describe("a put-back refused by a carried copy's identity read (#9445)", () => {
  const rerun = async (reuse: boolean) => {
    const h = harness({
      world: world(),
      createAnswers: D,
      killAfterPop: 1,
      mergeUpdates: true,
    });
    await h.run();
    h.live.set(D, { ...h.live.get(D), Description: 'x' });
    // The name is freed and taken right after the revert lands, before the put-back.
    if (reuse) h.armUpdate({ id: D, reuseAfter: { DisplayName: 'v1', Description: 'x', owner: 'another' } });
    const run = await h.run();
    return { h, run };
  };

  it('sends the put-back while AWS answers the identity', async () => {
    const { h } = await rerun(false);
    expect(h.updates.filter((u) => u.physicalId === D)).toHaveLength(2);
    expect(h.identityReads.filter((id) => id === D)).toHaveLength(PUT_BACK_READ);
  }, 60_000);

  it('journals no stamp of the step, and the next run skips it again', async () => {
    const { h, run } = await rerun(true);
    expect(h.updates.filter((u) => u.physicalId === D), 'only the revert was sent').toHaveLength(1);
    expect(skipsOf(run.warnings, 'T', D).some((l) => l.includes('AWS no longer answers the identity'))).toBe(true);
    expect(run.lines.some((l) => l.includes('T restored')), 'no restored line beside the skip').toBe(false);
    const journaled = h.journal.segments.flatMap((s) => s.operations).find((op) => op.changeType === 'UPDATE');
    expect(journaled?.maskedValuesLeft, 'a stamp lets the next run take it as done').toBeUndefined();
    expect(journaled?.reversal).toBeUndefined();
    expect(h.saved().resources['T']?.observedProperties).toEqual({ DisplayName: 'v1', Description: 'old' });
    // Unstamped, the restored record is not taken as done: the next run skips it again.
    const next = await h.run();
    expect(skipsOf(next.warnings, 'T', D)).toHaveLength(1);
    expect(next.failed).toBe(true);
    expect(h.updates.filter((u) => u.physicalId === D)).toEqual([]);
  }, 60_000);
});
