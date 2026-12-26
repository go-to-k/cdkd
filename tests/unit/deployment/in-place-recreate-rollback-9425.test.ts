/**
 * go-to-k/cdkd#9425: a provider re-creating inside its own `update()` a change CloudFormation
 * updates in place (an SNS subscription's FilterPolicy with its scope) keeps nothing under
 * `UpdateReplacePolicy: Retain` (#9407). The journal now records that verdict, so a rollback
 * reverses it as CloudFormation reverts the update: the new copy is deleted first, then the old
 * configuration re-created, instead of re-creating beside a copy the policy kept.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { replacementHarness, type Harness } from './_replacement-delete-harness.js';
import type { CompletedOperation } from '../../../src/deployment/rollback-executor.js';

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

const journaledLink = (h: Harness): CompletedOperation[] =>
  h.journals
    .flatMap((j) => j.segments.flatMap((s) => s.operations))
    .filter((o) => o.logicalId === 'Link');

describe('an in-place re-create under UpdateReplacePolicy: Retain is reversed as an update (#9425)', () => {
  let h: Harness;
  beforeEach(() => {
    printed.info.length = 0;
    printed.warn.length = 0;
    h = replacementHarness();
  });

  it('journals the verdict on the completed op', async () => {
    h.deleteFirstCfnInPlace = true;
    const { completedOperations } = await h.deploy({
      entry: 'provider-delete-first',
      updateReplacePolicy: 'Retain',
    });
    const op = completedOperations.find((o) => o.logicalId === 'Link')!;
    expect(op).toMatchObject({
      physicalId: 'Link-b',
      oldResourceRetained: false,
      oldDeletedBeforeCreate: true,
      cfnUpdatesInPlace: true,
    });
  });

  it.each([
    ['a delete-first replacement', { deleteFirstCfnInPlace: false, policy: undefined }],
    ['a create-first replacement under Retain', { deleteFirstCfnInPlace: false, policy: 'Retain' }],
    ['an in-place re-create without Retain', { deleteFirstCfnInPlace: true, policy: undefined }],
  ] as const)('journals no verdict for %s', async (_name, c) => {
    h.deleteFirstCfnInPlace = c.deleteFirstCfnInPlace;
    const { completedOperations } = await h.deploy({
      entry: 'provider-delete-first',
      ...(c.policy !== undefined && { updateReplacePolicy: c.policy }),
    });
    const op = completedOperations.find((o) => o.logicalId === 'Link')!;
    expect(op.cfnUpdatesInPlace).toBe(c.deleteFirstCfnInPlace ? true : undefined);
  });

  it('the automatic rollback deletes the new copy first and keeps nothing', async () => {
    h.deleteFirstCfnInPlace = true;
    h.otherFailsAfter = true;
    await expect(
      h.deploy({ entry: 'provider-delete-first', updateReplacePolicy: 'Retain', noRollback: false })
    ).rejects.toThrow();
    expect(journaledLink(h)[0]).toMatchObject({ physicalId: 'Link-b', cfnUpdatesInPlace: true });
    const rollback = h.order.slice(h.order.lastIndexOf('create Link-b') + 1);
    expect(rollback.indexOf('delete Link-b')).toBeGreaterThanOrEqual(0);
    expect(rollback.indexOf('create Link-a')).toBeGreaterThan(rollback.indexOf('delete Link-b'));
    expect([...h.live.keys()].sort()).toEqual(['Link-a', 'other-1']);
    expect(h.store.state!.resources['Link']!.physicalId).toBe('Link-a');
    expect(printed.warn.join('\n')).not.toContain('is RETAINED by this rollback');
  });

  it('a Retain replacement the provider created first still keeps its copy on rollback', async () => {
    h.otherFailsAfter = true;
    await expect(
      h.deploy({ entry: 'provider-delete-first', updateReplacePolicy: 'Retain', noRollback: false })
    ).rejects.toThrow();
    expect(journaledLink(h)[0]!.cfnUpdatesInPlace).toBeUndefined();
    expect(h.order).not.toContain('delete Link-a');
    expect(h.live.has('Link-a')).toBe(true);
    expect(h.live.has('Link-b')).toBe(true);
  });
});
