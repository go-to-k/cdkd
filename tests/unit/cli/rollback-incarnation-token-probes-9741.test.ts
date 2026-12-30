/**
 * go-to-k/cdkd#9741: two guards pinned through `cdkd rollback`. A CREATE moved onto a re-created id
 * at the segment's start is decided again when it acts; and a revert the provider answers with a
 * replacement under the same id leaves a new copy no token vouches for.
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
    setCustomResourceResponseBucket: vi.fn(),
  })),
  isCustomResource: () => false,
}));
vi.mock('../../../src/cli/commands/deployment-events-run.js', () => ({
  startRunRecorder: () => ({ record: vi.fn(), finalize: vi.fn().mockResolvedValue(undefined) }),
}));
vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});
const setupMock = vi.hoisted(() => vi.fn());
vi.mock('../../../src/cli/commands/state.js', async () => {
  const actual = await vi.importActual<typeof import('../../../src/cli/commands/state.js')>(
    '../../../src/cli/commands/state.js'
  );
  return { ...actual, setupStateBackend: (...args: unknown[]) => setupMock(...args) };
});

import { base, createD, D, harness as worldHarness, linked, R, rec, segment, type Options } from './_incarnation-token-harness.js';
import type { CompletedOperation } from '../../../src/deployment/rollback-executor.js';
import type { ResourceState } from '../../../src/types/state.js';
import { recordAfterRollbackUpdate } from '../../../src/deployment/rollback-executor/replay-retry.js';
import { recreatedTokenOf } from '../../../src/types/state/incarnation.js';

const harness = (opts: Options = {}) => worldHarness({ holder, setupMock }, opts);

beforeEach(() => {
  setupMock.mockReset();
});

describe('a CREATE moved at the segment start is decided again when it acts (#9741)', () => {
  // U's revert runs first in the segment and answers R: when T's CREATE acts, U's row holds R.
  it("T's CREATE skips with the named-id warning and T's record stays on R", async () => {
    const updateU = {
      ...base,
      logicalId: 'U',
      changeType: 'UPDATE',
      physicalId: 'u1',
      properties: { DisplayName: 'uv1' },
      previousState: rec('u1', 'uv0'),
      wasReplaced: false,
    } as CompletedOperation;
    const h = harness({
      answers: { U: R },
      world: {
        segments: [segment(1, [createD, updateU], linked({ T: [[D, R, 'token-1']] }))],
        resources: { T: rec(R, 'v1', 'token-1'), U: rec('u1', 'uv1') },
        live: [
          [R, { DisplayName: 'v1' }],
          ['u1', { DisplayName: 'uv1' }],
        ],
      },
    });
    const run = await h.run();
    expect(h.saved().resources['U']?.physicalId).toBe(R);
    expect(h.deletes).not.toContain(R);
    expect(run.lines.some((l) => l.includes('Deleting created resource T')), 'the CREATE acted on R').toBe(false);
    expect(h.saved().resources['T']?.physicalId, "T's record dropped by a CREATE that acted").toBe(R);
    expect(run.warnings.filter((l) => l.includes('Skipping T') && l.includes(R))).toHaveLength(1);
  }, 60_000);
});

describe('a same-id replacement on revert carries no token (#9741)', () => {
  it('recordAfterRollbackUpdate drops the token when the provider reports a replacement under the same id', () => {
    const restored = rec(R, 'v1', 'token-1') as ResourceState;
    expect(recreatedTokenOf(restored)).toBe('token-1');
    const replaced = recordAfterRollbackUpdate(restored, { physicalId: R, wasReplaced: true, attributes: {} } as never);
    expect(replaced.physicalId).toBe(R);
    expect(recreatedTokenOf(replaced)).toBeUndefined();
    const updated = recordAfterRollbackUpdate(restored, { physicalId: R, wasReplaced: false, attributes: {} } as never);
    expect(recreatedTokenOf(updated), 'an in-place revert keeps it').toBe('token-1');
  });

  it("through cdkd rollback: the newer revert replaces R under its id, and the older CREATE leaves the new copy", async () => {
    const updateT = {
      ...base,
      changeType: 'UPDATE',
      physicalId: R,
      properties: { DisplayName: 'v5' },
      previousState: rec(R, 'v1', 'token-1'),
      wasReplaced: false,
      oldResourceRetained: false,
      oldDeletedBeforeCreate: false,
    } as CompletedOperation;
    const h = harness({
      replacesSameId: ['T'],
      world: {
        segments: [segment(1, [createD], linked({ T: [[D, R, 'token-1']] })), segment(2, [updateT])],
        resources: { T: rec(R, 'v5') },
        live: [[R, { DisplayName: 'v5' }]],
      },
    });
    const run = await h.run();
    expect(h.updates.map((u) => u.physicalId)).toEqual([R]);
    expect(h.deletes, 'the replaced copy deleted through the old token').not.toContain(R);
    expect(h.live.has(R)).toBe(true);
    expect(run.warnings.some((l) => l.includes('Skipping T'))).toBe(true);
  }, 60_000);
});
