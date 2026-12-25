/**
 * A reader that was not sent after its producer may have moved carries a mark until a deploy sends
 * it, or until a rollback puts every producer named on the mark back.
 */
import { describe, expect, it, vi } from 'vite-plus/test';

import { SecretsRunState } from '../../../src/deployment/deploy-engine/masking.js';
import {
  noteOwedReaders,
  withOwedReadsMarked,
  type OwedReaders,
} from '../../../src/deployment/deploy-engine/owed-readers.js';
import {
  PASSED_SECRET_MACS,
  passedSecretSendFailed,
  resendPassedSecretMacs,
  withoutRestoredResends,
} from '../../../src/deployment/passed-secret-marks.js';
import { replayRollback } from '../../../src/deployment/rollback-executor.js';
import type {
  CompletedOperation,
  RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, ResourceState } from '../../../src/types/state.js';

const TYPE = 'AWS::SSM::Parameter';
const record = (properties: Record<string, unknown>, mark?: object): ResourceState =>
  ({
    physicalId: 'phys',
    resourceType: TYPE,
    properties,
    attributes: {},
    dependencies: [],
    ...(mark && { noEchoValueMacs: { Value: { [PASSED_SECRET_MACS]: mark } } }),
  }) as ResourceState;
const reader = (mark?: object): ResourceState => record({ Value: '***' }, mark);
const markOf = (state: ResourceState): unknown =>
  (state.noEchoValueMacs as Record<string, Record<string, unknown>> | undefined)?.['Value']?.[
    PASSED_SECRET_MACS
  ];
const owed = (...producers: string[]): OwedReaders =>
  new Map(producers.map((id) => [id, new Map([['R', new Set(['Value'])]])]));

describe('the mark of a reader that was not sent', () => {
  it('goes only when every producer on it was put back', () => {
    const marked = reader(resendPassedSecretMacs(['P', 'Q']));
    expect(withoutRestoredResends(marked, new Set(['P']))).toBe(marked);
    expect(markOf(withoutRestoredResends(marked, new Set(['P', 'Q'])))).toBeUndefined();
  });

  it('names the producers of this run', () => {
    const marked = withOwedReadsMarked(owed('Q', 'P'), 'R', reader());
    expect(markOf(marked)).toEqual(resendPassedSecretMacs(['P', 'Q']));
  });

  it('of an earlier run stays when this run is undone', () => {
    const earlier = reader(resendPassedSecretMacs(['P']));
    const marked = withOwedReadsMarked(owed('P'), 'R', earlier);
    expect(passedSecretSendFailed(marked, 'Value')).toBe(true);
    expect(passedSecretSendFailed(withoutRestoredResends(marked, new Set(['P'])), 'Value')).toBe(
      true
    );
  });

  it('of a send that failed is not taken for one a rollback undoes', () => {
    const failed = reader(resendPassedSecretMacs());
    expect(markOf(withOwedReadsMarked(owed('P'), 'R', failed))).toEqual(resendPassedSecretMacs());
  });

  it.each([false, true])('is owed only after a producer that was sent (unsent: %s)', (unsent) => {
    const secretsRun = new SecretsRunState();
    secretsRun.sentUnprovenMask.add('P');
    if (unsent) secretsRun.unsentUpdates.add('P');
    const template = {
      Resources: {
        P: { Type: TYPE, Properties: { Value: 'x' } },
        R: { Type: TYPE, Properties: { Value: { 'Fn::GetAtt': ['P', 'Value'] } } },
      },
    } as unknown as CloudFormationTemplate;
    const change = { logicalId: 'P', changeType: 'UPDATE', resourceType: TYPE } as ResourceChange;
    const resources = { P: reader(), R: reader() };
    noteOwedReaders({ secretsRun }, 'P', change, false, resources, template, undefined);
    expect([...secretsRun.owedReaders.keys()]).toEqual(unsent ? [] : ['P']);
  });

  it.each([
    ['restores the producer', false],
    ['fails to restore the producer', true],
  ])('a rollback that %s', async (_name, fails) => {
    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      setLevel: vi.fn(),
      child: () => logger,
    } as unknown as RollbackExecutorContext['logger'];
    const update = fails
      ? vi.fn().mockRejectedValue(Object.assign(new Error('no'), { name: 'ValidationException' }))
      : vi.fn().mockResolvedValue({ physicalId: 'phys', wasReplaced: false });
    const state: Record<string, ResourceState> = {
      P: record({ Name: 'n', Value: 'new' }),
      R: reader(resendPassedSecretMacs(['P'])),
    };
    const ops: CompletedOperation[] = [
      {
        logicalId: 'P',
        changeType: 'UPDATE',
        resourceType: TYPE,
        physicalId: 'phys',
        previousState: record({ Name: 'n', Value: 'old' }),
      },
    ];
    await replayRollback(ops, state, 'S', {
      region: 'us-east-1',
      logger,
      providerRegistry: { getProviderFor: () => ({ provider: { update } }) },
      recordEvent: () => undefined,
    } as unknown as RollbackExecutorContext);
    expect(update).toHaveBeenCalled();
    expect(passedSecretSendFailed(state['R'], 'Value')).toBe(fails);
  });

  const rollback = async (
    state: Record<string, ResourceState>,
    op: Partial<CompletedOperation>,
    live?: Record<string, unknown>
  ): Promise<{ failures: number; update: ReturnType<typeof vi.fn>; lines: string }> => {
    const lines: string[] = [];
    const push = vi.fn((line: unknown) => void lines.push(String(line)));
    const logger = { debug: push, info: push, warn: push, error: push, setLevel: push, child: () => logger };
    const update = vi.fn().mockResolvedValue({ physicalId: 'phys', wasReplaced: false });
    const id = op.logicalId ?? 'P';
    const result = await replayRollback(
      [{ logicalId: id, changeType: 'UPDATE', resourceType: TYPE, physicalId: 'phys', ...op }],
      state,
      'S',
      {
        region: 'us-east-1',
        logger,
        providerRegistry: {
          getProviderFor: () => ({
            provider: { update, ...(live && { readCurrentState: () => Promise.resolve(live) }) },
          }),
        },
        recordEvent: () => undefined,
      } as unknown as RollbackExecutorContext
    );
    return { failures: result.failures, update, lines: lines.join('\n') };
  };
  const masked = (Description: string): ResourceState =>
    ({ ...record({ Value: '***', Description }), noEchoLeaves: [['Value']] }) as ResourceState;

  it.each([
    [true, 'a masked value that may have moved', true],
    [undefined, 'a masked value that stood still', false],
  ] as const)('sentUnprovenMask %s: a producer restored with %s', async (unproven, _name, kept) => {
    const state = { P: masked('new'), R: reader(resendPassedSecretMacs(['P'])) };
    const { failures, update } = await rollback(
      state,
      { previousState: masked('old'), movedKeys: [], ...(unproven && { sentUnprovenMask: unproven }) },
      { Value: 'what AWS holds now', Description: 'new' }
    );
    expect(failures).toBe(0);
    expect(update).toHaveBeenCalled();
    expect(passedSecretSendFailed(state.R, 'Value')).toBe(kept);
  });

  it.each([
    ['its own edit', undefined],
    ['its producer', ['Value']],
  ])('a producer whose restore is refused still owes its readers: moved by %s', async (_name, producerMovedKeys) => {
    // Its masks compare equal to the earlier record's.
    const state = { P: masked('old'), R: reader(resendPassedSecretMacs(['P'])) };
    const { failures, update } = await rollback(
      state,
      { previousState: masked('old'), movedKeys: ['Value'], producerMovedKeys },
      { Value: 'what AWS holds now', Description: 'old' }
    );
    expect([failures, update.mock.calls.length]).toEqual([1, 0]);
    expect(passedSecretSendFailed(state.R, 'Value')).toBe(true);
  });

  it('a reader that keeps what its producer returned is named and marked', async () => {
    const held = (): ResourceState => ({ ...reader(), noEchoLeaves: [['Value']] }) as ResourceState;
    const state = { R: held() };
    const { failures, update, lines } = await rollback(state, {
      logicalId: 'R',
      previousState: held(),
      movedKeys: ['Value'],
      producerMovedKeys: ['Value'],
    });
    expect([failures, update.mock.calls.length]).toEqual([1, 0]);
    expect(lines).toContain('the deploy changed Value');
    expect(lines).not.toContain('already reverted');
    expect(markOf(state.R)).toEqual(resendPassedSecretMacs([]));
  });
});
