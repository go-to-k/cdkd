import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const h = vi.hoisted(() => ({
  app: 'node app.js' as string | undefined,
  stacks: [] as { stackName: string; displayName: string; region?: string }[],
  regions: {} as Record<string, string[]>,
  synth: [] as Record<string, unknown>[],
  read: [] as string[],
}));
vi.mock('../../../src/cli/config-loader.js', () => ({
  resolveApp: (app?: string) => app ?? h.app,
  resolveStateBucketWithDefault: async () => 'bucket',
}));
vi.mock('../../../src/synthesis/synthesizer.js', () => ({
  synthesisStatusMessage: (_app: string, message: string) => message,
  Synthesizer: class {
    synthesize = async (options: Record<string, unknown>): Promise<unknown> => {
      h.synth.push({ ...options, env: [process.env['AWS_REGION'], process.env['AWS_DEFAULT_REGION']] });
      return { stacks: h.stacks };
    };
  },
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
  },
}));
vi.mock('../../../src/state/deployment-events-store.js', () => ({
  DEPLOYMENT_EVENTS_MAX_INDEX_RUNS: 20,
  DeploymentEventsReader: class {
    listRegions = async (stack: string): Promise<string[]> => h.regions[stack] ?? [];
    listRuns = async (stack: string, region: string): Promise<unknown> => {
      h.read.push(`${stack}@${region}`);
      return [];
    };
  },
}));

import { createDiagnoseCommand } from '../../../src/cli/commands/diagnose.js';
import { createEventsCommand } from '../../../src/cli/commands/events.js';
import { releaseStdoutForPayload } from '../../../src/utils/logger.js';

describe.each([
  ['diagnose', createDiagnoseCommand],
  ['events', createEventsCommand],
])('cdkd %s without a stack name', (_name, create) => {
  let out = '';
  let log = '';

  async function run(...args: string[]): Promise<void> {
    out = '';
    log = '';
    const spies = [
      vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
        out += String(chunk);
        return true;
      }),
      vi.spyOn(process, 'exit').mockImplementation(() => {
        throw new Error('exit');
      }),
      ...(['log', 'info', 'debug'] as const).map((m) =>
        vi.spyOn(console, m).mockImplementation((line: unknown) => {
          out += `${String(line)}\n`;
        })
      ),
      ...(['warn', 'error'] as const).map((m) =>
        vi.spyOn(console, m).mockImplementation((line: unknown) => {
          log += `${String(line)}\n`;
        })
      ),
    ];
    try {
      await create().parseAsync([...args, '--region', 'us-east-1'], { from: 'user' });
    } finally {
      spies.forEach((spy) => spy.mockRestore());
      releaseStdoutForPayload();
    }
  }

  beforeEach(() => {
    vi.stubEnv('AWS_REGION', undefined);
    vi.stubEnv('AWS_DEFAULT_REGION', undefined);
    h.app = 'node app.js';
    h.stacks = [{ stackName: 'Only', displayName: 'Only' }];
    h.regions = { Only: ['us-east-1'], Named: ['us-east-1'] };
    h.synth = [];
    h.read = [];
  });

  afterEach(() => vi.unstubAllEnvs());

  it("reads the app's only stack", async () => {
    vi.stubEnv('AWS_REGION', 'eu-west-1');
    vi.stubEnv('AWS_DEFAULT_REGION', 'eu-west-1');
    await run('--app', 'other', '-c', 'a=b', '--no-lookups', '--profile', 'p');
    expect(h.read).toEqual(['Only@us-east-1']);
    expect(h.synth).toMatchObject([
      {
        app: 'other',
        context: { a: 'b' },
        lookups: false,
        profile: 'p',
        region: 'us-east-1',
        env: ['us-east-1', 'us-east-1'],
      },
    ]);
  });

  it('keeps stdout a JSON payload', async () => {
    await run('--json');
    expect(() => JSON.parse(out) as unknown).not.toThrow();
    expect(out).toContain('Only');
    expect(log).toContain('Synthesizing CDK app');
  });

  it('does not synthesize when a stack is named', async () => {
    h.app = undefined;
    await run('Named');
    expect(h.read).toEqual(['Named@us-east-1']);
    expect(h.synth).toEqual([]);
  });

  it('settles several regions with the one the app sets, unless --stack-region is given', async () => {
    h.stacks = [{ stackName: 'Only', displayName: 'Only', region: 'us-west-2' }];
    h.regions = { Only: ['us-east-1', 'us-west-2'] };
    await run();
    await run('--stack-region', 'us-east-1');
    expect(h.read).toEqual(['Only@us-west-2', 'Only@us-east-1']);
  });

  it('still refuses several regions when the app sets none of them', async () => {
    h.regions = { Only: ['us-east-1', 'us-west-2'] };
    await expect(run()).rejects.toThrow('exit');
    expect(log).toContain('multiple regions');
  });

  it.each([
    ['several stacks', 'Multiple stacks found: A, B', ['A', 'B']],
    ['no stack', 'No stacks found in assembly', []],
  ])('refuses an app with %s', async (_case, message, names) => {
    h.stacks = names.map((stackName) => ({ stackName, displayName: stackName }));
    await expect(run()).rejects.toThrow('exit');
    expect(log).toContain(message);
    expect(h.read).toEqual([]);
  });

  it('refuses when there is no app to read', async () => {
    h.app = undefined;
    await expect(run()).rejects.toThrow('exit');
    expect(log).toContain('No stack name given, and no app to find it from');
  });
});

it('events prune still requires a stack name', async () => {
  const errors = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  const exit = vi.spyOn(process, 'exit').mockImplementation(() => {
    throw new Error('exit');
  });
  h.synth = [];
  await expect(
    createEventsCommand().parseAsync(['prune', '--all'], { from: 'user' })
  ).rejects.toThrow('exit');
  expect(errors.mock.calls.join()).toContain("missing required argument 'stack'");
  expect(h.synth).toEqual([]);
  exit.mockRestore();
  errors.mockRestore();
});
