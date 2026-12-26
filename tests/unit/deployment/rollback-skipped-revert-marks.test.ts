import { expect, it, vi } from 'vite-plus/test';
import { replayRollback } from '../../../src/deployment/rollback-executor.js';
import type {
  CompletedOperation,
  RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor/types.js';
import { RevertWriteMarks } from '../../../src/deployment/rollback-executor/revert-write-marks.js';
import type { ResourceState } from '../../../src/types/state.js';

it('a revert the replay skips leaves no mark for the next deploy', async () => {
  const record = (): ResourceState => ({
    physicalId: 'r-1',
    resourceType: 'AWS::SSM::Parameter',
    properties: { Value: '***' },
    attributes: {},
    dependencies: [],
  });
  const op: CompletedOperation = {
    logicalId: 'R',
    changeType: 'UPDATE',
    resourceType: 'AWS::SSM::Parameter',
    physicalId: 'r-1',
    previousState: record(),
    secretMoves: { Value: 'producer' },
  };
  const state = { R: record() };
  const marks = new RevertWriteMarks([op], state, 'all');
  expect(marks.overlay(state).R.unsettledProperties).toEqual(['Value']);

  const update = vi.fn();
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  await replayRollback([op], state, 'S', {
    region: 'us-east-1',
    logger: { ...logger, setLevel: vi.fn(), child: () => logger },
    providerRegistry: { getProviderFor: () => ({ provider: { update } }) },
    recordEvent: vi.fn(),
    revertFailed: (id: string) => marks.failed(id),
  } as unknown as RollbackExecutorContext);

  expect(update).not.toHaveBeenCalled();
  expect(marks.overlay(state)).toBe(state);
});
