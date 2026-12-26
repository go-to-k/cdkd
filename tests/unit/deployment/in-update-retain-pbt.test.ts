/**
 * Property twin of `specs/tla/in-update-replace`'s RetainKeepsOld (go-to-k/cdkd#9397, #9407):
 * whatever the template's `UpdateReplacePolicy`, the replacement's order, whether the provider
 * honours `retainOldOnReplace`, and whether the old delete fails, a provider's own replacement
 * under `Retain` sends no delete of the old resource. It journals the old resource retained only
 * when the provider kept it; a delete-first provider ignoring the flag is refused before it sends
 * anything. Under any other policy the delete is sent. A deploy that completes records the copy.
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

function causeText(error: unknown): string {
  const parts: string[] = [];
  for (let e = error, depth = 0; e instanceof Error && depth < 8; e = e.cause, depth++) {
    parts.push(e.message);
  }
  return parts.join('\n');
}

describe('RetainKeepsOld, over policy x provider x delete outcome (#9397, #9407)', () => {
  it('Retain keeps the old resource; every other policy sends its delete', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom('Retain', 'Delete', 'Snapshot', undefined),
        fc.constantFrom('provider-create-first', 'provider-delete-first'),
        fc.boolean(),
        fc.boolean(),
        async (policy, entry, ignoresRetain, deleteFails) => {
          const h = replacementHarness();
          h.ignoresRetain = ignoresRetain;
          if (deleteFails) {
            h.deleteFails.set('Link-a', () => new Error('InternalFailure: the delete failed'));
          }
          let state;
          let completedOperations;
          try {
            ({ state, completedOperations } = await h.deploy({
              entry,
              ...(policy !== undefined && { updateReplacePolicy: policy }),
            }));
          } catch (error) {
            expect(entry, String(error)).toBe('provider-delete-first');
            expect(h.order).not.toContain('create Link-b');
            if (policy === 'Retain') {
              // A delete-first provider ignoring the flag is refused before it sends anything.
              expect(ignoresRetain, String(error)).toBe(true);
              expect(causeText(error)).toMatch(/UpdateReplacePolicy: Retain/);
              expect(h.order).not.toContain('delete Link-a');
              expect(h.live.has('Link-a')).toBe(true);
              return;
            }
            // A delete-first replacement whose delete fails stops before its create.
            expect(deleteFails, String(error)).toBe(true);
            expect(h.order).toContain('delete Link-a');
            return;
          }
          expect(state.resources['Link']!.physicalId).toBe('Link-b');
          const retained = completedOperations.find((o) => o.logicalId === 'Link')!;
          if (policy === 'Retain') {
            expect(h.order).not.toContain('delete Link-a');
            expect(h.live.has('Link-a')).toBe(true);
            expect(retained.oldResourceRetained).toBe(!ignoresRetain);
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
