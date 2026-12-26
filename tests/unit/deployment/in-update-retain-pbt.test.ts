/**
 * Property twin of `specs/tla/in-update-replace`'s RetainKeepsOld (go-to-k/cdkd#9397): whatever the
 * template's `UpdateReplacePolicy`, whether the provider honours `retainOldOnReplace`, and whether
 * the old delete fails, a provider's own create-first replacement under `Retain` sends no delete of
 * the old resource; under any other policy it sends one. The record always names the copy.
 * Replay a failure with the `{ seed, path, endOnFailure: true }` fast-check prints.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import fc from 'fast-check';
import { replacementHarness } from './_replacement-delete-harness.js';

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

describe('RetainKeepsOld, over policy x provider x delete outcome (#9397)', () => {
  it('Retain keeps the old resource; every other policy sends its delete', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom('Retain', 'Delete', 'Snapshot', undefined),
        fc.boolean(),
        fc.boolean(),
        async (policy, ignoresRetain, deleteFails) => {
          const h = replacementHarness();
          h.ignoresRetain = ignoresRetain;
          if (deleteFails) {
            h.deleteFails.set('Link-a', () => new Error('InternalFailure: the delete failed'));
          }
          const { state } = await h.deploy({
            entry: 'provider-create-first',
            ...(policy !== undefined && { updateReplacePolicy: policy }),
          });
          expect(state.resources['Link']!.physicalId).toBe('Link-b');
          if (policy === 'Retain') {
            expect(h.order).not.toContain('delete Link-a');
            expect(h.live.has('Link-a')).toBe(true);
          } else {
            expect(h.order).toContain('delete Link-a');
            expect(h.live.has('Link-a')).toBe(deleteFails);
          }
        }
      ),
      { numRuns: Number(process.env['CDKD_PBT_RUNS'] ?? 40) }
    );
  });
});
