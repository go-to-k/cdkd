import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const h = vi.hoisted(() => ({
  runs: [] as Record<string, unknown>[],
  events: [] as Record<string, unknown>[],
  end: 'finished',
  cloudTrail: 0,
}));
vi.mock('../../../src/cli/config-loader.js', () => ({
  resolveStateBucketWithDefault: async () => 'bucket',
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: class {
    s3 = {};
    destroy(): void {}
  },
  setAwsClients: () => undefined,
  getAwsClients: () => undefined,
}));
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: class {
    verifyBucketExists = async (): Promise<void> => undefined;
    getState = async (): Promise<unknown> => ({
      state: { resources: { R: { resourceType: 'AWS::IAM::Role', physicalId: 'role' } } },
      etag: 'e',
    });
  },
}));
vi.mock('../../../src/state/deployment-events-store.js', () => ({
  DeploymentEventsReader: class {
    listRegions = async (): Promise<string[]> => ['us-east-1'];
    listRuns = async (): Promise<unknown> => h.runs;
    readRunEvents = async (): Promise<unknown> => h.events;
  },
}));
vi.mock('../../../src/deployment/diagnosis/run.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/deployment/diagnosis/run.js')>()),
  investigateFailures: async (failures: { logicalId: string }[]) => ({
    diagnosed: failures.map((failure) => ({
      failure,
      sections: [{ source: 'Log', lines: [`cause of ${failure.logicalId}`] }],
    })),
    end: h.end,
    omitted: 0,
  }),
  withinDiagnosisBudget: async () => {
    h.cloudTrail++;
    return 'finished';
  },
}));

import { createDiagnoseCommand } from '../../../src/cli/commands/diagnose.js';
import { releaseStdoutForPayload } from '../../../src/utils/logger.js';

const FN = 'arn:aws:lambda:us-east-1:123456789012:function:f';
const failed = (logicalId: string, over: Record<string, unknown> = {}) => ({
  timestamp: '2026-12-23T00:00:00.000Z',
  eventType: 'RESOURCE_FAILED',
  stackName: 'S',
  logicalId,
  resourceType: 'Custom::X',
  error: { name: 'E', message: `${logicalId} failed` },
  diagnosisTarget: { kind: 'custom-resource', functionArn: FN },
  ...over,
});

async function run(...args: string[]): Promise<{ out: string; log: string }> {
  let out = '';
  let log = '';
  const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    out += String(chunk);
    return true;
  });
  const toLog = (line: unknown): void => {
    log += `${String(line)}\n`;
  };
  const spies = (['log', 'info', 'warn', 'error'] as const).map((m) =>
    vi.spyOn(console, m).mockImplementation(toLog)
  );
  try {
    await createDiagnoseCommand().parseAsync([...args, '--region', 'us-east-1'], { from: 'user' });
  } finally {
    [write, ...spies].forEach((spy) => spy.mockRestore());
    releaseStdoutForPayload();
  }
  return { out, log };
}

describe('cdkd diagnose', () => {
  beforeEach(() => {
    h.runs = [{ runId: 'r1', command: 'deploy', result: 'FAILED' }];
    h.events = [failed('A'), failed('B')];
    h.end = 'finished';
    h.cloudTrail = 0;
  });

  it('prints only a JSON array on stdout, each failure with its own findings', async () => {
    const { out, log } = await run('S', '--json');
    expect(log).toBe('');
    const [stack] = JSON.parse(out) as [Record<string, unknown>];
    expect(stack).toMatchObject({
      stackName: 'S',
      runId: 'r1',
      result: 'failed',
      failures: [
        { logicalId: 'A', error: 'A failed', sections: [{ lines: ['cause of A'] }] },
        { logicalId: 'B', error: 'B failed', sections: [{ lines: ['cause of B'] }] },
      ],
    });
  });

  it('prints the error and its cause as text', async () => {
    const { log } = await run('S');
    expect(log).toContain('A failed');
    expect(log).toContain('cause of A');
  });

  it('asks CloudTrail also when no failed type can be looked up, but not after Ctrl-C', async () => {
    h.events = [failed('Q', { resourceType: 'AWS::SQS::Queue', diagnosisTarget: undefined })];
    await run('S');
    expect(h.cloudTrail).toBe(1);
    h.events = [failed('A')];
    h.end = 'interrupted';
    await run('S');
    expect(h.cloudTrail).toBe(1);
  });

  it('says when there is nothing to diagnose', async () => {
    h.runs = [{ runId: 'r2', command: 'deploy', result: 'SUCCEEDED' }];
    expect((await run('S')).log).toContain('the latest run has no failure to diagnose');
  });

  it('refuses --run with several stacks', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('exit');
    });
    await expect(run('S', 'T', '--run', 'r1')).rejects.toThrow();
    exit.mockRestore();
    expect(h.cloudTrail).toBe(0);
  });
});
