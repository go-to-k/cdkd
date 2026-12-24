import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { StackStatus } from '@aws-sdk/client-cloudformation';

const cfn = vi.hoisted(() => ({
  /** `<region>/<stack name>` to its status, or to the error DescribeStacks throws. */
  stacks: new Map<string, string | Error>(),
  asked: [] as string[],
  profiles: [] as (string | undefined)[],
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(({ region, profile }: { region: string; profile?: string }) => ({
    destroy: vi.fn(),
    cloudFormation: {
      send: async ({ input }: { input: { StackName: string } }) => {
        const key = `${region}/${input.StackName}`;
        cfn.asked.push(key);
        cfn.profiles.push(profile);
        const found = cfn.stacks.get(key);
        if (found instanceof Error) throw found;
        if (found === undefined) {
          throw Object.assign(new Error(`Stack with id ${input.StackName} does not exist`), {
            name: 'ValidationError',
          });
        }
        return { Stacks: [{ StackName: input.StackName, StackStatus: found }] };
      },
    },
  })),
}));

import type { ClosureStack } from '../../../src/cli/commands/deploy/dependency-closure.js';
import {
  isLiveCfnStackStatus,
  selectDeployStacks,
} from '../../../src/cli/commands/deploy/cfn-managed-dependencies.js';

const LIVE: Record<StackStatus, boolean> = {
  CREATE_IN_PROGRESS: true,
  CREATE_FAILED: false,
  CREATE_COMPLETE: true,
  ROLLBACK_IN_PROGRESS: false,
  ROLLBACK_FAILED: false,
  ROLLBACK_COMPLETE: false,
  DELETE_IN_PROGRESS: false,
  DELETE_FAILED: false,
  DELETE_COMPLETE: false,
  UPDATE_IN_PROGRESS: true,
  UPDATE_COMPLETE_CLEANUP_IN_PROGRESS: true,
  UPDATE_COMPLETE: true,
  UPDATE_FAILED: true,
  UPDATE_ROLLBACK_IN_PROGRESS: true,
  UPDATE_ROLLBACK_FAILED: true,
  UPDATE_ROLLBACK_COMPLETE_CLEANUP_IN_PROGRESS: true,
  UPDATE_ROLLBACK_COMPLETE: true,
  REVIEW_IN_PROGRESS: false,
  IMPORT_IN_PROGRESS: true,
  IMPORT_COMPLETE: true,
  IMPORT_ROLLBACK_IN_PROGRESS: true,
  IMPORT_ROLLBACK_FAILED: true,
  IMPORT_ROLLBACK_COMPLETE: true,
};

describe('isLiveCfnStackStatus', () => {
  it('has a reviewed answer for every status the SDK knows', () => {
    expect(Object.keys(LIVE).sort()).toEqual(Object.values(StackStatus).sort());
  });
  it.each(Object.values(StackStatus))('%s', (status) => {
    expect(isLiveCfnStackStatus(status)).toBe(LIVE[status]);
  });
  it.each([undefined, 'A_LATER_STATUS', 'constructor'])('counts %s as live', (status) => {
    expect(isLiveCfnStackStatus(status)).toBe(true);
  });
});

type Stack = ClosureStack;

const stack = (
  stackName: string,
  over: Partial<Stack> & { imports?: string; exports?: string; reads?: string } = {}
): Stack => {
  const { imports, exports, reads, ...rest } = over;
  const value =
    imports !== undefined
      ? { 'Fn::ImportValue': imports }
      : reads !== undefined
        ? { 'Fn::GetStackOutput': { StackName: reads, OutputName: 'O' } }
        : 'v';
  return {
    stackName,
    displayName: stackName,
    region: 'us-east-1',
    dependencyNames: [],
    template: {
      Resources: { P: { Type: 'AWS::SSM::Parameter', Properties: { Value: value } } },
      ...(exports !== undefined && {
        Outputs: { O: { Value: 'v', Export: { Name: exports } } },
      }),
    },
    ...rest,
  };
};

const EMPTY = { version: 19, resources: {}, outputs: {} };
const HELD = { ...EMPTY, resources: { Q: { physicalId: 'q' } } };

const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() };
const reads: string[] = [];

async function select(
  selected: Stack[],
  allStacks: Stack[],
  state: Record<string, unknown> = {},
  over: { cfnFallback?: boolean; profile?: string } = {}
): Promise<string[]> {
  const { stacks, leftToCloudFormation } = await selectDeployStacks({
    selected,
    allStacks,
    stateBackend: {
      getState: vi.fn(async (name: string, region: string) => {
        reads.push(`${region}/${name}`);
        const found = state[`${region}/${name}`];
        if (found instanceof Error) throw found;
        return found === undefined ? null : { state: found, etag: 'e' };
      }) as never,
    },
    regionFor: async (_name, pinned) => pinned ?? 'eu-west-1',
    cfnFallback: true,
    logger: log,
    ...over,
  });
  const name = (s: Stack): string => `${s.region ?? 'eu-west-1'}/${s.stackName}`;
  expect(leftToCloudFormation.filter((s) => stacks.includes(s))).toEqual([]);
  expect(log.info).toHaveBeenCalledTimes(leftToCloudFormation.length);
  return stacks.map(name);
}

beforeEach(() => {
  vi.clearAllMocks();
  cfn.stacks.clear();
  cfn.asked.length = 0;
  cfn.profiles.length = 0;
  reads.length = 0;
});

const APP = 'us-east-1/App';
const SHARED = 'us-east-1/Shared';

describe('selectDeployStacks: who manages a dependency', () => {
  const routes = {
    'Fn::ImportValue': [stack('App', { imports: 'x' }), stack('Shared', { exports: 'x' })],
    'declared dependency': [stack('App', { dependencyNames: ['Shared'] }), stack('Shared')],
  };
  const records: [string, unknown, boolean][] = [
    ['no record', undefined, false],
    ['the record of a rolled-back first deploy', EMPTY, false],
    ['a record with a resource', HELD, true],
    ['a record with only an output', { ...EMPTY, outputs: { O: 'v' } }, true],
    ['a record with only a skipped output', { ...EMPTY, skippedOutputs: { O: 'r' } }, true],
    ['a record with only an orphan', { ...EMPTY, orphans: [{}] }, true],
    ['a record with only a superseded copy', { ...EMPTY, supersededResources: [{}] }, true],
    ['a malformed record', { ...EMPTY, resources: 'x' }, true],
    ['a record that cannot be read', new Error('AccessDenied'), true],
  ];
  const engines: [string, string | Error | undefined, 'left' | 'deployed'][] = [
    ['live in CloudFormation', 'UPDATE_COMPLETE', 'left'],
    ['rolled back in CloudFormation', 'ROLLBACK_COMPLETE', 'deployed'],
    ['not in CloudFormation', undefined, 'deployed'],
  ];
  for (const [route, app] of Object.entries(routes)) {
    for (const [record, state, held] of records) {
      for (const [engine, status, answer] of engines) {
        it(`${route}, ${record}, ${engine}`, async () => {
          if (status !== undefined) cfn.stacks.set(SHARED, status);
          const got = await select([app[0]!], app, state === undefined ? {} : { [SHARED]: state });
          expect(got).toEqual(!held && answer === 'left' ? [APP] : [APP, SHARED]);
          expect(reads).toEqual([SHARED]);
          expect(cfn.asked).toEqual(held ? [] : [SHARED]);
          expect(log.warn).not.toHaveBeenCalled();
        });
      }
    }
  }
});

describe('selectDeployStacks: selection', () => {
  it('asks nothing for a selection with no dependency', async () => {
    expect(await select([stack('App')], [stack('App'), stack('Shared')])).toEqual([APP]);
    expect([...reads, ...cfn.asked]).toEqual([]);
  });

  it('never leaves out, or asks about, a selected stack', async () => {
    const app = [stack('App', { imports: 'x' }), stack('Shared', { exports: 'x' })];
    cfn.stacks.set(SHARED, 'CREATE_COMPLETE');
    expect(await select(app, app)).toEqual([APP, SHARED]);
    expect([...reads, ...cfn.asked]).toEqual([]);
  });

  it('asks nothing under --no-cfn-fallback', async () => {
    const app = [stack('App', { imports: 'x' }), stack('Shared', { exports: 'x' })];
    cfn.stacks.set(SHARED, 'CREATE_COMPLETE');
    expect(await select([app[0]!], app, {}, { cfnFallback: false })).toEqual([APP, SHARED]);
    expect([...reads, ...cfn.asked]).toEqual([]);
  });

  it('never pulls in the producer of a Fn::GetStackOutput', async () => {
    const app = [stack('App', { reads: 'Shared' }), stack('Shared')];
    expect(await select([app[0]!], app)).toEqual([APP]);
    expect(reads).toEqual([]);
  });

  it('leaves out what only a CloudFormation stack needs, and keeps what a cdkd stack needs', async () => {
    const app = [
      stack('App', { dependencyNames: ['Shared', 'Both'] }),
      stack('Shared', { dependencyNames: ['OnlyShared', 'Both'] }),
      stack('OnlyShared'),
      stack('Both'),
    ];
    cfn.stacks.set(SHARED, 'CREATE_COMPLETE');
    expect(await select([app[0]!], app)).toEqual([APP, 'us-east-1/Both']);
    expect(log.info).toHaveBeenCalledTimes(1);
  });

  it('leaves out a CloudFormation stack that a dependency held by cdkd needs', async () => {
    const app = [
      stack('App', { dependencyNames: ['Mid'] }),
      stack('Mid', { dependencyNames: ['Shared'] }),
      stack('Shared'),
    ];
    cfn.stacks.set(SHARED, 'CREATE_COMPLETE');
    expect(await select([app[0]!], app, { 'us-east-1/Mid': HELD })).toEqual([
      APP,
      'us-east-1/Mid',
    ]);
  });

  it('decides each region of a shared stack name on its own', async () => {
    const east = stack('Shared', { stagePath: 'East', displayName: 'East/Shared' });
    const west = stack('Shared', {
      stagePath: 'West',
      displayName: 'West/Shared',
      region: 'us-west-2',
    });
    const app = [
      stack('App', { stagePath: 'East', dependencyNames: ['Shared'] }),
      stack('App', { stagePath: 'West', region: 'us-west-2', dependencyNames: ['Shared'] }),
      east,
      west,
    ];
    cfn.stacks.set('us-west-2/Shared', 'CREATE_COMPLETE');
    expect(await select(app.slice(0, 2), app)).toEqual([APP, 'us-west-2/App', SHARED]);
  });

  it('asks in the region and with the profile the stack deploys with', async () => {
    const app = [
      stack('App', { dependencyNames: ['Shared'] }),
      { ...stack('Shared'), region: undefined } as unknown as Stack,
    ];
    await select([app[0]!], app, {}, { profile: 'dev' });
    expect(reads).toEqual(['eu-west-1/Shared']);
    expect(cfn.asked).toEqual(['eu-west-1/Shared']);
    expect(cfn.profiles).toEqual(['dev']);
  });

  it('deploys the dependency with a warning when CloudFormation cannot be asked', async () => {
    const app = [stack('App', { imports: 'x' }), stack('Shared', { exports: 'x' })];
    cfn.stacks.set(SHARED, Object.assign(new Error('no'), { name: 'AccessDenied' }));
    expect(await select([app[0]!], app)).toEqual([APP, SHARED]);
    const [text] = log.warn.mock.calls[0]!;
    for (const part of ['Shared (us-east-1)', 'second copy', '-e', 'cloudformation:DescribeStacks']) {
      expect(text).toContain(part);
    }
  });

  it('starts every state read before any answers', async () => {
    const app = [
      stack('App', { dependencyNames: ['A'] }),
      stack('A', { dependencyNames: ['B'] }),
      stack('B'),
    ];
    const started: string[] = [];
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const whileAsking = vi.fn();
    const done = selectDeployStacks({
      selected: [app[0]!],
      allStacks: app,
      stateBackend: {
        getState: (async (name: string) => {
          started.push(name);
          await gate;
          return { state: HELD, etag: 'e' };
        }) as never,
      },
      regionFor: async () => 'us-east-1',
      cfnFallback: true,
      logger: log,
      whileAsking,
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(started).toEqual(['A', 'B']);
    expect(whileAsking).toHaveBeenCalledWith(app);
    release();
    expect((await done).stacks).toEqual(app);
  });
});
