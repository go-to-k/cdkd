/**
 * go-to-k/cdkd#9242: the real `executeDeployment`'s automatic rollback, case by case: a marker
 * that cannot be saved sends no delete, a revert that fails leaves its keys unsettled in the last
 * save, and every save chains the ETag the one before it returned.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { replacementHarness } from './_replacement-delete-harness.js';
import { destroySuspectsOf } from '../../../src/state/destroy-unsettled.js';
import { unsettledPropertiesOf } from '../../../src/state/unsettled-properties.js';

vi.mock('../../../src/utils/logger.js', () => {
  const quiet = () => ({
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => quiet(),
  });
  return { getLogger: () => quiet() };
});
vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  IntrinsicFunctionResolver: vi.fn(() => ({
    getPhysicalIdFallbackCount: vi.fn(() => 0),
    resetPhysicalIdFallbackCount: vi.fn(),
    resolve: vi.fn((value: unknown) => Promise.resolve(value)),
    resolveParameters: vi.fn(() => ({})),
    evaluateConditions: vi.fn(async () => ({})),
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


describe('the automatic rollback through the real engine (#9242)', () => {
  it('sends no delete whose marker could not be saved, and keeps its record', async () => {
    const h = replacementHarness();
    h.otherFailsAfter = true;
    h.failSaveWhen = (state) => {
      const suspects = destroySuspectsOf(state);
      return suspects !== undefined && suspects !== 'all' && suspects.has('C0');
    };
    await h.deploy({ ids: [], creates: ['C0'], noRollback: false }).catch(() => undefined);
    expect(h.order).toContain('create C0-b');
    expect(h.order).not.toContain('delete C0-b');
    expect(h.live.has('C0-b')).toBe(true);
    expect(h.saves.at(-1)!.resources['C0']?.physicalId).toBe('C0-b');
  });

  it("leaves a failed revert's keys unsettled in the last save", async () => {
    const h = replacementHarness();
    h.otherFailsAfter = true;
    h.revertFails.add('U0');
    await h.deploy({ ids: [], inPlace: ['U0'], noRollback: false }).catch(() => undefined);
    expect(h.order.filter((c) => c === 'update U0-1')).toHaveLength(2);
    const last = h.saves.at(-1)!;
    expect(last.resources['U0']?.properties).toEqual({ Tag: 'v2' });
    expect([...unsettledPropertiesOf(last.resources['U0'])]).toEqual(['Tag']);
  });

  it("sends no revert whose keys could not be saved unsettled, and keeps its record", async () => {
    const h = replacementHarness();
    h.otherFailsAfter = true;
    h.failSaveWhen = (state) => unsettledPropertiesOf(state.resources['U0']).size > 0;
    await h.deploy({ ids: [], inPlace: ['U0'], noRollback: false }).catch(() => undefined);
    expect(h.order.filter((c) => c === 'update U0-1')).toHaveLength(1);
    expect(h.live.get('U0-1')).toEqual({ Tag: 'v2' });
    expect(h.saves.at(-1)!.resources['U0']?.properties).toEqual({ Tag: 'v2' });
  });

  it('CONTROL: a revert that lands leaves no key unsettled', async () => {
    const h = replacementHarness();
    h.otherFailsAfter = true;
    await h.deploy({ ids: [], inPlace: ['U0'], noRollback: false }).catch(() => undefined);
    const last = h.saves.at(-1)!;
    expect(last.resources['U0']?.properties).toEqual({ Tag: 'v1' });
    expect(unsettledPropertiesOf(last.resources['U0']).size).toBe(0);
  });

  it('sends each save, the step saves and the last one, with the ETag the one before returned', async () => {
    const h = replacementHarness();
    h.otherFailsAfter = true;
    await h
      .deploy({ ids: ['L0'], creates: ['C0'], inPlace: ['U0'], noRollback: false })
      .catch(() => undefined);
    expect(h.saves.length).toBeGreaterThanOrEqual(5);
    expect(h.expectedEtags).toEqual(h.expectedEtags.map((_, i) => (i === 0 ? 'etag-0' : `e${i}`)));
  });
});
