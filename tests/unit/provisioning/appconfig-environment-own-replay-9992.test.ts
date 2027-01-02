import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

interface Command {
  constructor: { name: string };
  input: Record<string, unknown>;
}

const h = vi.hoisted(() => {
  const state = {
    service: (async () => ({})) as (command: Command) => Promise<unknown>,
    sts: 0,
    debug: [] as string[],
    /** Per read, whether its client keeps the SDK's 5xx retry. */
    readsReplay: [] as boolean[],
  };
  const strategy = {
    acquireInitialRetryToken: async () => ({}),
    refreshRetryTokenForRetry: async (_token: unknown, info: { error?: unknown }) => {
      if ((info.error as { $fault?: string }).$fault === 'client') throw new Error('final');
      return {};
    },
    recordSuccess: () => undefined,
  };
  /** Models the SDK's own retry inside one `send`. */
  class Client {
    readonly mayReplay = async (): Promise<boolean> =>
      (await this.config.retryStrategy()) === strategy;
    config = { region: async () => 'us-east-1', retryStrategy: async () => strategy };
    async send(command: Command): Promise<unknown> {
      const retry = (await this.config.retryStrategy()) as {
        acquireInitialRetryToken: () => Promise<unknown>;
        refreshRetryTokenForRetry: (t: unknown, i: { error: unknown }) => Promise<unknown>;
      };
      let token = await retry.acquireInitialRetryToken();
      for (let attempt = 1; ; attempt++) {
        try {
          if (command.constructor.name !== 'CreateEnvironmentCommand') {
            state.readsReplay.push(await this.mayReplay());
          }
          return await state.service(command);
        } catch (error) {
          try {
            token = await retry.refreshRetryTokenForRetry(token, { error });
          } catch {
            throw error;
          }
          if (attempt === 3) throw error;
        }
      }
    }
  }
  return { state, Client };
});

vi.mock('@aws-sdk/client-appconfig', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  AppConfigClient: h.Client,
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: {
      send: async () => {
        h.state.sts++;
        return { Account: '123456789012', Arn: 'arn:aws:iam::123456789012:user/u' };
      },
    },
  }),
}));
vi.mock('../../../src/utils/logger.js', () => {
  const log: Record<string, unknown> = {
    debug: (message: string) => h.state.debug.push(message),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
  log['child'] = () => log;
  return { getLogger: () => log };
});

import { withRetry } from '../../../src/deployment/retry.js';
import { deployStackRecordsView, withStackRecords } from '../../../src/deployment/stack-records-scope.js';
import {
  createEnvironmentLatch,
  resetEnvironmentReplayForTests,
} from '../../../src/provisioning/providers/appconfig-environment-own-replay.js';
import { AppConfigEnvironmentProvider } from '../../../src/provisioning/providers/appconfig-environment-provider.js';

const TYPE = 'AWS::AppConfig::Environment';
const ALARM = { AlarmArn: 'arn:aws:cloudwatch:us-east-1:123456789012:alarm:a', AlarmRoleArn: 'r' };
const ALARM_2 = { AlarmArn: 'arn:aws:cloudwatch:us-east-1:123456789012:alarm:b' };
const PROPS = {
  ApplicationId: 'app1',
  Name: 'prod',
  Description: 'd',
  Monitors: [ALARM, ALARM_2],
  Tags: [{ Key: 'k', Value: 'v' }],
};

interface Env {
  Id: string;
  Name: string;
  Description?: string;
  Monitors?: object[];
  tags: Record<string, string>;
}

const serverError = (): Error =>
  Object.assign(new Error('Internal failure'), {
    name: 'InternalServerException',
    $fault: 'server',
    $metadata: { httpStatusCode: 500 },
  });
const reset = (): Error => Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
const clientError = (name: string, message: string): Error =>
  Object.assign(new Error(message), {
    name,
    $fault: 'client',
    $metadata: { httpStatusCode: 400 },
  });

/** An application whose create can land and lose its answer. */
class FakeAppConfig {
  environments: Env[] = [];
  calls: string[] = [];
  lose: Error | undefined;
  /** What the lost create made, as AWS then shows it. */
  landed: (env: Env) => Env = (env) => env;
  deployments: Record<string, unknown> = { Items: [] };
  failing: string | undefined;
  pageSize = 50;

  send = async ({ constructor: { name }, input }: Command): Promise<unknown> => {
    this.calls.push(name);
    if (name === this.failing) throw clientError('AccessDeniedException', 'no');
    switch (name) {
      case 'CreateEnvironmentCommand': {
        const taken = this.environments.find((e) => e.Name === input['Name']);
        if (taken) {
          throw clientError(
            'BadRequestException',
            `Environment with name ${taken.Name} already exists with id ${taken.Id} in application app1`
          );
        }
        const made: Env = {
          Id: `env${this.environments.length + 1}`,
          Name: input['Name'] as string,
          Description: input['Description'] as string,
          // AWS keeps no order for them.
          Monitors: [...((input['Monitors'] as object[]) ?? [])].reverse(),
          tags: { ...(input['Tags'] as Record<string, string>) },
        };
        const { lose } = this;
        this.lose = undefined;
        this.environments.push(lose ? this.landed(made) : made);
        if (lose) throw lose;
        return made;
      }
      case 'ListEnvironmentsCommand': {
        const from = Number(input['NextToken'] ?? 0);
        const to = from + this.pageSize;
        return {
          Items: this.environments.slice(from, to),
          ...(to < this.environments.length && { NextToken: String(to) }),
        };
      }
      case 'ListTagsForResourceCommand': {
        const id = (input['ResourceArn'] as string).split('/').at(-1);
        return { Tags: this.environments.find((e) => e.Id === id)!.tags };
      }
      case 'ListDeploymentsCommand':
        return this.deployments;
      default:
        throw new Error(`unexpected ${name}`);
    }
  };
}

const other = (id: string, name: string): Env => ({ Id: id, Name: name, tags: {} });

describe('CreateEnvironment whose own earlier send landed (go-to-k/cdkd#9992)', () => {
  let aws: FakeAppConfig;
  let provider: AppConfigEnvironmentProvider;

  beforeEach(() => {
    resetEnvironmentReplayForTests();
    aws = new FakeAppConfig();
    h.state.service = aws.send;
    h.state.sts = 0;
    h.state.debug.length = 0;
    h.state.readsReplay.length = 0;
    provider = new AppConfigEnvironmentProvider();
  });
  afterEach(() => vi.useRealTimers());

  const APP = { resourceType: 'AWS::AppConfig::Application', physicalId: 'app1', properties: {} };
  const freshApp = {
    live: () => [['App', APP]] as [string, { resourceType: string; physicalId: string }][],
    writtenFreshThisRun: (id: string): boolean => id === 'App',
  };
  const create = (
    props: Record<string, unknown> = PROPS,
    logicalId = 'Env',
    records: object | null = freshApp
  ): Promise<{ physicalId: string }> =>
    withStackRecords(records as never, () =>
      withRetry(() => provider.create(logicalId, TYPE, props), logicalId, {
        sleep: async () => undefined,
      })
    );
  const sends = (): number => aws.calls.filter((c) => c === 'CreateEnvironmentCommand').length;

  /** The two ways a lost answer is seen: the engine sends again, or the SDK does. */
  const LOST = [
    ['a 5xx, sent again by the engine', serverError],
    ['a dropped connection, sent again by the SDK', reset],
  ] as const;

  describe.each(LOST)('after %s', (_, lost) => {
    it('uses the environment that send made', async () => {
      aws.lose = lost();

      await expect(create()).resolves.toMatchObject({
        physicalId: 'app1|env1',
        attributes: { EnvironmentId: 'env1' },
      });
      expect(aws.environments).toHaveLength(1);
      expect(sends()).toBe(2);
    });

    it('finds it on a later page', async () => {
      aws.environments = [other('x1', 'a'), other('x2', 'b')];
      aws.pageSize = 1;
      aws.lose = lost();

      await expect(create()).resolves.toMatchObject({ physicalId: 'app1|env3' });
    });

    it('uses one without description, monitors and tags', async () => {
      aws.landed = (env) => ({ ...env, Description: undefined, Monitors: undefined });
      aws.lose = lost();

      await expect(create({ ApplicationId: 'app1', Name: 'prod' })).resolves.toMatchObject({
        physicalId: 'app1|env1',
      });
    });

    it.each<[string, (fake: FakeAppConfig) => void]>([
      [
        'two environments have the name',
        (f) => {
          f.environments = [];
          const { send } = f;
          h.state.service = async (command) => {
            if (command.constructor.name === 'ListEnvironmentsCommand') {
              return { Items: [...f.environments, { ...f.environments[0], Id: 'env9' }] };
            }
            return send(command);
          };
        },
      ],
      [
        'the second of that name is on a later page',
        (f) => {
          const { send } = f;
          h.state.service = async (command) => {
            if (command.constructor.name === 'ListEnvironmentsCommand') {
              return command.input['NextToken']
                ? { Items: [{ ...f.environments[0], Id: 'env9' }] }
                : { Items: f.environments, NextToken: 'n' };
            }
            return send(command);
          };
        },
      ],
      ['its description differs', (f) => (f.landed = (e) => ({ ...e, Description: 'x' }))],
      ['it has no description', (f) => (f.landed = (e) => ({ ...e, Description: undefined }))],
      ['a monitor is missing', (f) => (f.landed = (e) => ({ ...e, Monitors: [ALARM] }))],
      [
        'a monitor has another role',
        (f) => (f.landed = (e) => ({ ...e, Monitors: [{ ...ALARM, AlarmRoleArn: 'q' }, ALARM_2] })),
      ],
      ['a tag value differs', (f) => (f.landed = (e) => ({ ...e, tags: { k: 'w' } }))],
      [
        'it has one more tag',
        (f) =>
          (f.landed = (e) => ({ ...e, tags: { ...e.tags, 'aws:cloudformation:stack-name': 's' } })),
      ],
      ['it has a deployment', (f) => (f.deployments = { Items: [{ DeploymentNumber: 1 }] })],
      ['its deployments have another page', (f) => (f.deployments = { NextToken: 'n' })],
      ['the environments cannot be listed', (f) => (f.failing = 'ListEnvironmentsCommand')],
      ['the tags cannot be read', (f) => (f.failing = 'ListTagsForResourceCommand')],
      ['the deployments cannot be listed', (f) => (f.failing = 'ListDeploymentsCommand')],
    ])('keeps the refusal when %s', async (_why, arrange) => {
      arrange(aws);
      aws.lose = lost();

      await expect(create()).rejects.toThrow(/already exists/);
      expect(h.state.debug.join('\n')).toContain("is not taken for this create's own");
    });

    it('keeps the refusal when another resource of this process owns it', async () => {
      await create(PROPS, 'First');
      const latch = vi.spyOn(createEnvironmentLatch, 'take');
      latch.mockReturnValue({ floorMs: 0, ceilingMs: Date.now() });
      try {
        await expect(create(PROPS, 'Second')).rejects.toThrow(/already exists/);
      } finally {
        latch.mockRestore();
      }
    });

    it.each<[string, object | null]>([
      ['no record names it', { ...freshApp, live: () => [] }],
      ['there are no records', null],
      ['it existed before this run', { ...freshApp, writtenFreshThisRun: () => false }],
      [
        'another application is the new one',
        { ...freshApp, live: () => [['App', { ...APP, physicalId: 'app2' }]] },
      ],
      [
        'the fresh record is of another type',
        { ...freshApp, live: () => [['App', { ...APP, resourceType: TYPE }]] },
      ],
    ])('keeps the refusal, with the next step, when %s', async (_why, records) => {
      aws.lose = lost();

      const error = await create(PROPS, 'Env', records).catch((e: unknown) => e as Error);

      expect((error as Error).message).toMatch(/already exists/);
      expect((error as Error).message).toContain(
        "An earlier attempt of this deploy got no definite answer, so it may have made this environment, but cdkd cannot prove that. Check the environment named prod in application app1 (aws appconfig list-environments --application-id app1). If it is this stack's, adopt it with 'cdkd import' (--resource Env=app1|<environment id>) or delete it, and deploy again."
      );
      // Nothing is read for an environment that cannot be proven this create's.
      expect(aws.calls).toEqual(['CreateEnvironmentCommand', 'CreateEnvironmentCommand']);
    });
  });

  // A later run takes over the application whose create an earlier one stopped waiting for.
  it.each([
    ['refuses in the application an earlier run made', 'app1', false],
    ['uses its own in an application made instead of it', 'app0', true],
  ])('%s', async (_, resumed, taken) => {
    aws.lose = serverError();
    const records = { App: APP } as never;
    const resumes = new Map([['App', { resourceType: APP.resourceType, identifier: resumed }]]);
    const view = deployStackRecordsView(
      records,
      {},
      new Set(),
      undefined,
      undefined,
      () => true,
      undefined,
      new Set(),
      { state: { resources: records }, segments: [], resumes } as never
    );

    const result = create(PROPS, 'Env', view);

    if (taken) await expect(result).resolves.toMatchObject({ physicalId: 'app1|env1' });
    else await expect(result).rejects.toThrow(/may have made this environment/);
  });

  it('masks the name and the application in the next step', async () => {
    aws.lose = serverError();
    const error = await withRetry(
      () =>
        provider.create('Env', TYPE, PROPS, {
          maskSecrets: (text: string) => text.replaceAll('prod', '***').replaceAll('app1', '***'),
        } as never),
      'Env',
      { sleep: async () => undefined }
    ).catch((e: unknown) => e as Error);
    expect((error as Error).message).toContain('may have made this environment');
    expect((error as Error).message).not.toMatch(/prod|app1/);
  });

  it('masks the error text in the debug log of a failed adoption read', async () => {
    const secret = 'made-up-secret';
    aws.lose = serverError();
    const { send } = aws;
    h.state.service = async (command) => {
      if (command.constructor.name === 'ListEnvironmentsCommand') {
        throw new Error(`no ${secret}`);
      }
      return send(command);
    };

    await expect(
      withStackRecords(freshApp as never, () =>
        withRetry(
          () =>
            provider.create('Env', TYPE, PROPS, {
              maskSecrets: (text: string) => text.replaceAll(secret, '***'),
            } as never),
          'Env',
          { sleep: async () => undefined }
        )
      )
    ).rejects.toThrow(/already exists/);

    const logged = h.state.debug.filter((line) => line.includes('reading it failed'));
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain('***');
    expect(logged[0]).not.toContain(secret);
  });

  it('keeps the lost answer through a throttle', async () => {
    aws.lose = serverError();
    const { send } = aws;
    h.state.service = async (command) => {
      if (command.constructor.name === 'CreateEnvironmentCommand' && sends() === 1) {
        aws.calls.push('CreateEnvironmentCommand');
        throw clientError('ThrottlingException', 'Rate exceeded');
      }
      return send(command);
    };

    await expect(create()).resolves.toMatchObject({ physicalId: 'app1|env1' });
    expect(sends()).toBe(3);
  });

  it('reads through the client that retries a 5xx', async () => {
    aws.lose = serverError();
    await create();
    expect(h.state.readsReplay).toEqual([true, true, true]);
  });

  it('keeps the refusal when the listed environment has no id', async () => {
    aws.landed = (env) => ({ ...env, Id: '' });
    aws.lose = serverError();
    await expect(create()).rejects.toThrow(/already exists/);
    expect(h.state.debug.join('\n')).toContain('the listed environment has no id');
  });

  it('gives no next step for a name taken before anything was lost', async () => {
    aws.environments = [other('env1', 'prod')];
    await expect(create()).rejects.not.toThrow(/earlier attempt/);
  });

  it('takes one environment for one of two resources that lost their answers', async () => {
    aws.environments = [
      { Id: 'env1', Name: 'prod', Description: 'd', Monitors: [ALARM, ALARM_2], tags: { k: 'v' } },
    ];
    for (const id of ['A', 'B']) createEnvironmentLatch.noteFailure(id, serverError(), Date.now());

    const results = await Promise.allSettled([create(PROPS, 'A'), create(PROPS, 'B')]);

    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
  });

  it('refuses a name another owner holds without reading it', async () => {
    aws.environments = [
      { Id: 'env1', Name: 'prod', Description: 'd', Monitors: [ALARM, ALARM_2], tags: { k: 'v' } },
    ];

    await expect(create()).rejects.toThrow(/already exists/);
    expect(aws.calls).toEqual(['CreateEnvironmentCommand']);
  });

  it('refuses for another resource whose own create was not ambiguous', async () => {
    createEnvironmentLatch.noteFailure('Env', serverError(), Date.now());
    aws.environments = [
      { Id: 'env1', Name: 'prod', Description: 'd', Monitors: [ALARM, ALARM_2], tags: { k: 'v' } },
    ];

    await expect(create(PROPS, 'Other')).rejects.toThrow(/already exists/);
    expect(aws.calls).toEqual(['CreateEnvironmentCommand']);
  });

  it('reads nothing when the second create is refused for another reason', async () => {
    aws.lose = serverError();
    const { send } = aws;
    h.state.service = async (command) => {
      if (sends() === 1) {
        aws.calls.push('CreateEnvironmentCommand');
        throw clientError('BadRequestException', 'Invalid monitor');
      }
      return send(command);
    };

    await expect(create()).rejects.toThrow(/BadRequestException/);
    expect(aws.calls).toEqual(['CreateEnvironmentCommand', 'CreateEnvironmentCommand']);
  });

  // Every path of specs/tla/lost-create-answer, against the provider: who holds the name first,
  // what each lost answer did, who takes the name after them, and whether this run made the
  // application. In such an application only this deploy can hold a name.
  const HOLDERS = ['none', 'same', 'used', 'differs'] as const;
  const paths = [true, false].flatMap((fresh) =>
    (fresh ? (['none'] as const) : HOLDERS).flatMap((first) =>
      LOST.flatMap(([, lost]) =>
        [[], [true], [false], [false, true], [false, false]].flatMap((answers) =>
          (fresh ? (['none'] as const) : HOLDERS).map((later) => ({
            fresh,
            first,
            lost,
            answers,
            later,
          }))
        )
      )
    )
  );
  it.each(paths)(
    'application made by this run: $fresh, holder $first, lost answers that landed: $answers, then $later',
    async ({ fresh, first, lost, answers, later }) => {
      const put = (holder: (typeof HOLDERS)[number]): void => {
        if (holder === 'none' || aws.environments.length > 0) return;
        if (holder === 'used') aws.deployments = { Items: [{ DeploymentNumber: 1 }] };
        aws.environments.push({
          Id: holder,
          Name: 'prod',
          Description: holder === 'differs' ? 'x' : 'd',
          Monitors: [ALARM, ALARM_2],
          tags: { k: 'v' },
        });
      };
      put(first);
      const left = [...answers];
      const { send } = aws;
      h.state.service = async (command) => {
        if (command.constructor.name !== 'CreateEnvironmentCommand') return send(command);
        const landed = left.shift();
        if (landed === undefined) return send(command);
        // A lost answer tells nothing: under a holder the request made nothing either way.
        if (landed) await send(command).catch(() => undefined);
        if (left.length === 0) put(later);
        throw lost();
      };

      const result = await create(PROPS, 'Env', {
        ...freshApp,
        writtenFreshThisRun: () => fresh,
      }).catch((error: unknown) => error as Error);

      expect(aws.environments).toHaveLength(1);
      const holder = aws.environments[0]!.Id;
      const taken = answers.length > 0 && later !== 'none';
      const answered = first === 'none' && !answers.includes(true) && !taken;
      if (answered || (fresh && answers.includes(true))) {
        expect(result).toMatchObject({ physicalId: 'app1|env1' });
      } else {
        expect(result).toBeInstanceOf(Error);
        expect((result as Error).message).toMatch(/already exists/);
      }
      // Another owner's environment is never taken, whatever was lost.
      if (!(result instanceof Error)) expect(holder).toBe('env1');
    }
  );

  it('makes one call for a create that answers', async () => {
    await expect(create()).resolves.toMatchObject({ physicalId: 'app1|env1' });

    expect(aws.calls).toEqual(['CreateEnvironmentCommand']);
    expect(h.state.sts).toBe(0);
  });
});
