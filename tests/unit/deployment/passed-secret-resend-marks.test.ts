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
import { noteSentVerdict } from '../../../src/deployment/deploy-engine/sent-verdicts.js';
import { secretResendOf, withoutRestoredResends } from '../../../src/deployment/secret-resends.js';
import { replayRollback } from '../../../src/deployment/rollback-executor.js';
import type {
  CompletedOperation,
  RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, ResourceState } from '../../../src/types/state.js';
import type { SecretResend } from '../../../src/types/state/resource-state.js';

const TYPE = 'AWS::SSM::Parameter';
const resend = (...producers: string[]): SecretResend => ({
  move: 'unknown',
  ...(producers.length > 0 && { producers }),
});
const record = (properties: Record<string, unknown>, mark?: SecretResend): ResourceState =>
  ({
    physicalId: 'phys',
    resourceType: TYPE,
    properties,
    attributes: {},
    dependencies: [],
    ...(mark && { secretResends: { Value: mark } }),
  }) as ResourceState;
const reader = (mark?: SecretResend): ResourceState => record({ Value: '***' }, mark);
const markOf = (state: ResourceState): unknown => secretResendOf(state, 'Value');
const owed = (...producers: string[]): OwedReaders =>
  new Map(producers.map((id) => [id, new Map([['R', new Map([['Value', 'unknown' as const]])]])]));

describe('the mark of a reader that was not sent', () => {
  it('goes only when every producer on it was put back', () => {
    const marked = reader(resend('P', 'Q'));
    expect(withoutRestoredResends(marked, new Set(['P']))).toBe(marked);
    expect(markOf(withoutRestoredResends(marked, new Set(['P', 'Q'])))).toBeUndefined();
  });

  it('names the producers of this run', () => {
    const marked = withOwedReadsMarked(owed('Q', 'P'), 'R', reader());
    expect(markOf(marked)).toEqual(resend('P', 'Q'));
  });

  it('of an earlier run stays when this run is undone', () => {
    const earlier = reader(resend('P'));
    const marked = withOwedReadsMarked(owed('P'), 'R', earlier);
    expect((markOf(marked) !== undefined)).toBe(true);
    expect((markOf(withoutRestoredResends(marked, new Set(['P']))) !== undefined)).toBe(
      true
    );
  });

  it('of a send that failed is not taken for one a rollback undoes', () => {
    const failed = reader(resend());
    expect(markOf(withOwedReadsMarked(owed('P'), 'R', failed))).toEqual(resend());
  });

  it.each([false, true])('is owed only after a producer that was sent (unsent: %s)', (unsent) => {
    const secretsRun = new SecretsRunState();
    noteSentVerdict({ secretsRun }, 'P', new Map([['Value', 'unknown']]), !unsent);
    const template = {
      Resources: {
        P: { Type: TYPE, Properties: { Value: 'x' } },
        R: { Type: TYPE, Properties: { Value: { 'Fn::GetAtt': ['P', 'Value'] } } },
      },
    } as unknown as CloudFormationTemplate;
    const change = { logicalId: 'P', changeType: 'UPDATE', resourceType: TYPE } as ResourceChange;
    const resources = { P: reader(), R: reader() };
    noteOwedReaders({ secretsRun, options: {} }, 'P', change, false, resources, template, undefined);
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
      R: reader(resend('P')),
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
    expect((markOf(state['R']) !== undefined)).toBe(fails);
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
  ] as const)('sent unproven %s: a producer restored with %s', async (unproven, _name, kept) => {
    const state = { P: masked('new'), R: reader(resend('P')) };
    const { failures, update } = await rollback(
      state,
      { previousState: masked('old'), secretMoves: unproven ? { Value: 'unknown' } : {} },
      { Value: 'what AWS holds now', Description: 'new' }
    );
    expect(failures).toBe(0);
    expect(update).toHaveBeenCalled();
    expect((markOf(state.R) !== undefined)).toBe(kept);
  });

  it.each([
    ['its own edit', 'written'],
    ['its producer', 'producer'],
  ] as const)('a producer that keeps what the deploy sent still owes its readers: moved by %s', async (_name, how) => {
    // Its masks compare equal to the earlier record's.
    const state = { P: masked('old'), R: reader(resend('P')) };
    const { failures, update } = await rollback(
      state,
      { previousState: masked('old'), secretMoves: { Value: how } },
      { Value: 'what AWS holds now', Description: 'old' }
    );
    expect([failures, update.mock.calls.length]).toEqual([0, 0]);
    expect((markOf(state.R) !== undefined)).toBe(true);
  });

  it.each([
    ['was put back', { Value: '***', Description: 'old' }, 'unknown'],
    ['kept it too', { Value: '***', Description: 'new' }, undefined],
  ])('a reader that keeps what its producer returned is named, and marked where that producer %s', async (_name, left, move) => {
    const held = (): ResourceState =>
      ({ ...reader(), noEchoLeaves: [['Value']], dependencies: ['P'] }) as ResourceState;
    const restores = left.Description === 'old';
    const state = { P: record({ Description: 'new' }), R: held() };
    const lines: string[] = [];
    const push = vi.fn((line: unknown) => void lines.push(String(line)));
    const logger = { debug: push, info: push, warn: push, error: push, setLevel: push, child: () => logger };
    const update = restores
      ? vi.fn().mockResolvedValue({ physicalId: 'phys', wasReplaced: false })
      : vi.fn().mockRejectedValue(Object.assign(new Error('no'), { name: 'ValidationException' }));
    const op = { changeType: 'UPDATE' as const, resourceType: TYPE, physicalId: 'phys' };
    await replayRollback(
      [
        { ...op, logicalId: 'P', previousState: record({ Description: 'old' }), secretMoves: {} },
        { ...op, logicalId: 'R', previousState: held(), secretMoves: { Value: 'producer' } },
      ],
      state,
      'S',
      {
        region: 'us-east-1',
        logger,
        providerRegistry: { getProviderFor: () => ({ provider: { update } }) },
        recordEvent: () => undefined,
      } as unknown as RollbackExecutorContext
    );
    expect(lines.join('\n')).toContain('R was not sent; Value keeps the value AWS holds now');
    expect(lines.join('\n')).not.toContain('R already reverted');
    expect(secretResendOf(state.R, 'Value')?.move).toBe(move);
  });
});
