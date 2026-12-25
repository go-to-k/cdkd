import { describe, expect, it, vi } from 'vite-plus/test';
import {
  createDiagnosisSourceReader,
  selectRunToDiagnose,
} from '../../../src/cli/commands/diagnose/recorded-failures.js';
import { InterruptedWaitError } from '../../../src/provisioning/interrupt-watch.js';
import { DeploymentEventsReader } from '../../../src/state/deployment-events-store.js';
import type { DeploymentEvent } from '../../../src/types/deployment-events.js';

const FN = 'arn:aws:lambda:us-east-1:123456789012:function:handler';
const event = (over: Partial<DeploymentEvent>): DeploymentEvent => ({
  timestamp: '2026-12-23T00:00:10.000Z',
  eventType: 'RESOURCE_FAILED',
  stackName: 'S',
  ...over,
});

function reader(runs: { runId: string; command: string; result: string }[]) {
  return {
    listRuns: vi.fn(async () => runs),
    readRunEvents: vi.fn(async (_s: string, _r: string, id: string) =>
      runs.some((r) => r.runId === id)
        ? [event({ eventType: 'RUN_FINISHED', result: 'FAILED' as never })]
        : null
    ),
  } as never;
}
const run = (runId: string, command: string, result: string) => ({ runId, command, result });

describe('selectRunToDiagnose', () => {
  it.each(['SUCCEEDED', 'FAILED'])('takes the deploy under a %s rollback', async (result) => {
    const found = await selectRunToDiagnose(
      reader([run('3', 'rollback', result), run('2', 'deploy', 'FAILED')]),
      'S',
      'us-east-1',
      undefined
    );
    expect(found?.runId).toBe('2');
  });

  it.each(['deploy', 'destroy'])('finds nothing when a later %s succeeded', async (command) => {
    const runs = [run('3', command, 'SUCCEEDED'), run('2', 'deploy', 'FAILED')];
    expect(await selectRunToDiagnose(reader(runs), 'S', 'us-east-1', undefined)).toBeUndefined();
  });

  it('skips an unfinished run that recorded no failure', async () => {
    const runs = [run('3', 'deploy', 'UNKNOWN'), run('2', 'deploy', 'FAILED')];
    expect((await selectRunToDiagnose(reader(runs), 'S', 'us-east-1', undefined))?.runId).toBe('2');
  });

  it('does not call a named run failed while it may still be running', async () => {
    const running = {
      listRuns: async () => [],
      readRunEvents: async () => [event({ eventType: 'RUN_STARTED' })],
    };
    const found = await selectRunToDiagnose(running as never, 'S', 'us-east-1', '9');
    expect(found?.failed).toBe(false);
  });

  it('finds a killed run that recorded a failure, though the index names only older runs (#9293)', async () => {
    const dir = 'cdkd/S/us-east-1/deployments/';
    const objects = new Map<string, string>([
      [
        `${dir}index.json`,
        JSON.stringify({
          indexVersion: 1,
          stackName: 'S',
          region: 'us-east-1',
          runs: [run('20261223T000000000Z-a', 'deploy', 'SUCCEEDED')],
          lastModified: 1,
        }),
      ],
      [`${dir}20261223T000000000Z-a.jsonl`, '{}\n'],
      [
        `${dir}20261223T000100000Z-b.jsonl`,
        [
          event({ eventType: 'RUN_STARTED', command: 'deploy' }),
          event({ logicalId: 'Fn', resourceType: 'AWS::Lambda::Function' }),
        ]
          .map((e) => JSON.stringify(e))
          .join('\n') + '\n',
      ],
    ]);
    const backend = {
      prefix: 'cdkd',
      getRawObject: async (key: string) => objects.get(key) ?? null,
      listRawKeys: async (p: string) => [...objects.keys()].filter((k) => k.startsWith(p)),
    } as never;
    const found = await selectRunToDiagnose(
      new DeploymentEventsReader(backend),
      'S',
      'us-east-1',
      undefined
    );
    expect(found).toMatchObject({ runId: '20261223T000100000Z-b', failed: true });
  });

  it('reads the named run even under a later success, and refuses an unknown one', async () => {
    const runs = [run('3', 'deploy', 'SUCCEEDED'), run('2', 'deploy', 'FAILED')];
    const found = await selectRunToDiagnose(reader(runs), 'S', 'us-east-1', '2');
    expect(found).toMatchObject({ runId: '2', failed: true });
    await expect(selectRunToDiagnose(reader(runs), 'S', 'us-east-1', 'x')).rejects.toThrow(
      'No deployment-event stream'
    );
  });
});

describe('createDiagnosisSourceReader', () => {
  const state = (resources: Record<string, unknown>) =>
    ({ getState: vi.fn(async () => ({ state: { resources }, etag: 'e' })) }) as never;

  it('uses the recorded target and start time without reading state', async () => {
    const backend = state({});
    const [failure] = await createDiagnosisSourceReader(backend, 'us-east-1').failuresOf('S', [
      event({
        eventType: 'RESOURCE_STARTED',
        logicalId: 'CR',
        timestamp: '2026-12-23T00:00:00.000Z',
      }),
      event({
        logicalId: 'CR',
        resourceType: 'Custom::X',
        error: { name: 'E', message: 'boom' },
        diagnosisTarget: { kind: 'custom-resource', functionArn: FN },
      }),
    ]);
    expect(failure).toMatchObject({
      error: 'boom',
      toDiagnose: {
        target: { functionArn: FN },
        startedAt: Date.parse('2026-12-23T00:00:00.000Z'),
      },
    });
    expect((backend as { getState: unknown }).getState).not.toHaveBeenCalled();
  });

  it('falls back to the state record when an event has no target', async () => {
    const backend = state({
      CR: { resourceType: 'Custom::X', physicalId: 'p', properties: { ServiceToken: FN } },
    });
    const [failure] = await createDiagnosisSourceReader(backend, 'us-east-1').failuresOf('S', [
      event({ logicalId: 'CR', resourceType: 'Custom::X' }),
    ]);
    expect(failure?.toDiagnose?.target).toEqual({ kind: 'custom-resource', functionArn: FN });
  });

  it('reports a failure it cannot investigate, with no state read', async () => {
    const backend = state({});
    const [failure] = await createDiagnosisSourceReader(backend, 'us-east-1').failuresOf('S', [
      event({ logicalId: 'Q', resourceType: 'AWS::SQS::Queue' }),
    ]);
    expect(failure).toMatchObject({ logicalId: 'Q', error: 'No error was recorded.' });
    expect(failure?.toDiagnose).toBeUndefined();
    expect((backend as { getState: unknown }).getState).not.toHaveBeenCalled();
  });

  it('reads a nested stack from its own state record', async () => {
    const backend = state({
      CR: { resourceType: 'Custom::X', physicalId: 'p', properties: { ServiceToken: FN } },
    });
    const [failure] = await createDiagnosisSourceReader(backend, 'us-east-1').failuresOf('S', [
      event({ stackName: 'S~Child', logicalId: 'CR', resourceType: 'Custom::X' }),
    ]);
    expect(failure?.stackName).toBe('S~Child');
    expect((backend as { getState: unknown }).getState).toHaveBeenCalledWith('S~Child', 'us-east-1');
  });

  it('lists an aborted wait and a rollback failure without looking them up', async () => {
    const target = { kind: 'custom-resource', functionArn: FN } as const;
    const found = await createDiagnosisSourceReader(state({}), 'us-east-1').failuresOf('S', [
      event({
        logicalId: 'A',
        resourceType: 'Custom::X',
        error: {
          name: 'ProvisioningError',
          message: `Failed: ${new InterruptedWaitError('the wait', 'sibling-failure').message}`,
        },
        diagnosisTarget: target,
      }),
      event({ eventType: 'ROLLBACK_RESOURCE_FAILED', logicalId: 'B', resourceType: 'Custom::X' }),
    ]);
    expect(found.map((f) => [f.logicalId, f.toDiagnose])).toEqual([
      ['A', undefined],
      ['B', undefined],
    ]);
  });

  it("passes on only the stack's own functions, those a rollback deleted included", async () => {
    const [failure] = await createDiagnosisSourceReader(
      state({ Kept: { resourceType: 'AWS::Lambda::Function', physicalId: 'kept' } }),
      'us-east-1'
    ).failuresOf('S', [
      event({
        eventType: 'RESOURCE_SUCCEEDED',
        logicalId: 'Gone',
        resourceType: 'AWS::Lambda::Function',
        physicalId: 'gone',
      }),
      event({
        logicalId: 'CR',
        resourceType: 'Custom::X',
        error: { name: 'E', message: 'boom Logs: /aws/lambda/gone' },
        diagnosisTarget: { kind: 'custom-resource', functionArn: FN },
      }),
    ]);
    expect(failure?.toDiagnose?.stackFunctions).toEqual(['kept', 'gone']);
  });

  it('removes the credentials of a response URL from a recorded error', async () => {
    const [failure] = await createDiagnosisSourceReader(state({}), 'us-east-1').failuresOf('S', [
      event({
        logicalId: 'Q',
        resourceType: 'AWS::SQS::Queue',
        error: { name: 'E', message: 'put https://b/k?X-Amz-Signature=abc123 failed' },
      }),
    ]);
    expect(failure?.error).toBe('put https://b/k?X-Amz-Signature=*** failed');
  });

  it('knows the roles in state and the ones the run created and rolled back', async () => {
    const backend = state({ R1: { resourceType: 'AWS::IAM::Role', physicalId: 'role-one' } });
    const found = await createDiagnosisSourceReader(backend, 'us-east-1').principalsOf('S', [
      event({
        eventType: 'RESOURCE_SUCCEEDED',
        logicalId: 'R2',
        resourceType: 'AWS::IAM::Role',
        physicalId: 'role-two',
      }),
    ]);
    expect(found.map((p) => p.name)).toEqual(['role-one', 'role-two']);
  });

  it('treats an unreadable state record as empty', async () => {
    const backend = { getState: vi.fn(async () => Promise.reject(new Error('x'))) } as never;
    expect(await createDiagnosisSourceReader(backend, 'us-east-1').principalsOf('S', [])).toEqual([]);
  });
});
