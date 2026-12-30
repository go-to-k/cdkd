import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import fc from 'fast-check';
import { withRetry } from '../../../src/deployment/retry.js';
import { withResourceDeadline } from '../../../src/deployment/resource-deadline.js';
import {
  disarmInterruptWatchForTests,
  interruptWatchTestSeam,
} from '../../../src/provisioning/interrupt-watch.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors/marks.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import {
  CANARY_ANSWER_TIMEOUT_MS,
  GONE_WAIT_MS,
  canaryFailedAt,
} from '../../../src/provisioning/cloud-control/canary-remnant.js';
import { REMNANT_DELETE_RETRY_DELAYS_MS } from '../../../src/provisioning/cloud-control/create.js';

const PRIMARY = 'us-east-2';
const REPLICA = 'us-west-2';
const NAME = 'my-canary';
const TYPE = 'AWS::Synthetics::Canary';
const ACCOUNT = '111122223333';
const ROLE = `arn:aws:iam::${ACCOUNT}:role/r`;
const REQUEST = '8aacef04-4231-4a10-8995-2ca8eadefd55';
const OTHER_REQUEST = '0acdb24f-869e-4109-9096-af2dd31b8a6b';
/** The text both Cloud Control and GetCanary returned for one request (us-east-2). */
const refusal = (request: string): string =>
  'The role defined for the function cannot be assumed by Lambda. (Service: AWSLambda; Status ' +
  `Code: 400; Error Code: InvalidParameterValueException; Request ID: ${request}; Proxy: null)`;

interface Live {
  Id?: string;
  Name?: string;
  ExecutionRoleArn?: string;
  Status?: { State?: string; StateReason?: string };
  Timeline?: { Created?: Date };
  MultiLocationConfig?: Record<string, unknown>;
}

const aws = vi.hoisted(() => ({
  cc: vi.fn(),
  ccDeleteConfig: vi.fn(),
  lambda: vi.fn(),
  log: vi.fn(),
  warn: vi.fn(),
  /** Everything but `--verbose`, which prints AWS's own text (#2319). */
  shown: vi.fn(),
  synthetics: vi.fn(),
  broken: false,
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: aws.cc, config: { region: async () => 'us-east-2' } },
    lambda: { send: vi.fn(), config: { region: async () => 'us-east-2' } },
  }),
}));
vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    child: () => ({
      debug: aws.log,
      info: (line: string) => {
        aws.log(line);
        aws.shown(line);
      },
      warn: (line: string) => {
        aws.log(line);
        aws.warn(line);
        aws.shown(line);
      },
      error: (line: string) => {
        aws.log(line);
        aws.shown(line);
      },
    }),
  }),
}));
vi.mock('@aws-sdk/client-cloudcontrol', async (original) => ({
  ...(await original<typeof import('@aws-sdk/client-cloudcontrol')>()),
  CloudControlClient: class {
    constructor(private readonly config: { region: string; maxAttempts?: number }) {}
    send(command: { constructor: { name: string }; input: unknown }) {
      aws.ccDeleteConfig(this.config, command.constructor.name);
      return aws.cc(command);
    }
    destroy() {}
  },
}));
vi.mock('@aws-sdk/client-lambda', async (original) => ({
  ...(await original<typeof import('@aws-sdk/client-lambda')>()),
  LambdaClient: class {
    constructor(private readonly config: { region: string }) {}
    send(command: { constructor: { name: string }; input: unknown }) {
      return aws.lambda(this.config.region, command.constructor.name, command.input);
    }
    destroy() {}
  },
}));
vi.mock('@aws-sdk/client-synthetics', async (original) => ({
  ...(await original<typeof import('@aws-sdk/client-synthetics')>()),
  SyntheticsClient: class {
    constructor(private readonly config: { region: string; maxAttempts?: number }) {
      if (aws.broken) throw new Error('broken');
    }
    send(command: { constructor: { name: string }; input: unknown }, options?: unknown) {
      return aws.synthetics(this.config, command.constructor.name, command.input, options);
    }
    destroy() {}
  },
}));

const awsError = (name: string, message = name) => Object.assign(new Error(message), { name });
const denial = (action: string) =>
  awsError(
    'AccessDeniedException',
    `User: arn:aws:sts::${ACCOUNT}:assumed-role/Admin/me is not authorized to perform: ${action}`
  );
type Verdict = { ErrorCode: string; StatusMessage: string } | 'unanswered';
/** Cloud Control answers a create about 2.5 s before Synthetics stamps the canary (measured). */
const CREATE_TO_CANARY_MS = 2_500;

type Command = { constructor: { name: string }; input: Record<string, unknown> };

/** AWS as measured: which call removes which canary, and what a taken name answers. */
class World {
  readonly live = new Map<string, Live>();
  creates = 0;
  ccDeletes = 0;
  directDeletes = 0;
  /** Failures the next reads and deletes answer instead, in order. */
  reads: Array<Error | undefined> = [];
  /** `lost`: Cloud Control accepts the delete, but its answer never arrives. */
  deletes: Array<Error | 'hangs' | 'lost' | undefined> = [];
  clientTokens: string[] = [];
  private readonly accepted = new Map<string, unknown>();
  /** How the accepted Cloud Control deletes end, in order. */
  verdicts: Array<Verdict | undefined> = [];
  eventTime = true;
  afterFailure?: (world: World) => void;
  failures: Array<'primary' | 'replica' | undefined> = ['primary'];
  code = 'GeneralServiceException';
  identifier: string | undefined;
  message = (failedAt: 'primary' | 'replica', request: string): string =>
    failedAt === 'primary'
      ? refusal(request)
      : `Replication failed: ${REPLICA}: ${refusal(request)}`;
  private readonly statuses = new Map<string, Record<string, unknown>>();

  constructor(readonly name = NAME) {
    this.identifier = name;
    aws.cc.mockImplementation(async (c: Command) => this.cloudControl(c));
    aws.synthetics.mockImplementation(
      async (config: { region: string }, command: string, input: { Name: string }) =>
        this.synthetics(config.region, command, input)
    );
    aws.lambda.mockImplementation(async () => ({}));
  }

  canary(id: string, status: Live['Status'], replica?: { State: string; StateReason?: string }) {
    return {
      Id: id,
      Name: this.name,
      ExecutionRoleArn: ROLE,
      Status: status,
      Timeline: { Created: new Date(Date.now() + CREATE_TO_CANARY_MS) },
      MultiLocationConfig: {
        LocationType: 'Primary',
        PrimaryLocation: PRIMARY,
        Replicas: [{ Location: REPLICA, ReplicationStatus: replica ?? { State: 'Inconsistent' } }],
      },
    } satisfies Live;
  }

  private answer(token: string, status: Record<string, unknown>): unknown {
    this.statuses.set(token, status);
    return {
      ProgressEvent: {
        RequestToken: token,
        ...(this.eventTime && { EventTime: new Date(Date.now()) }),
      },
    };
  }

  private runDelete(token: string): unknown {
    const verdict = this.verdicts.shift();
    if (verdict === 'unanswered') return this.answer(token, { OperationStatus: 'IN_PROGRESS' });
    if (verdict) return this.answer(token, { OperationStatus: 'FAILED', ...verdict });
    // The handler updates the primary to drop its replicas; one with no function refuses that.
    if (this.live.get(PRIMARY)?.Status?.State === 'ERROR') {
      return this.answer(token, {
        OperationStatus: 'FAILED',
        ErrorCode: 'GeneralServiceException',
        StatusMessage: `Failed to remove replicas: ${REPLICA}: null`,
      });
    }
    this.live.clear();
    return this.answer(token, { OperationStatus: 'SUCCESS' });
  }

  private cloudControl(command: Command): unknown {
    switch (command.constructor.name) {
      case 'CreateResourceCommand': {
        this.creates++;
        if (this.live.has(PRIMARY)) {
          return this.answer('create', {
            OperationStatus: 'FAILED',
            ErrorCode: 'AlreadyExists',
            StatusMessage: `Canary name already exists. (Request ID: ${OTHER_REQUEST})`,
            Identifier: NAME,
          });
        }
        const failedAt = this.failures[this.creates - 1];
        const id = `id-${this.creates}`;
        const replica = {
          Id: id,
          Name: this.name,
          MultiLocationConfig: { LocationType: 'Replica', PrimaryLocation: PRIMARY },
        };
        if (failedAt === undefined) {
          this.live.set(PRIMARY, this.canary(id, { State: 'READY' }, { State: 'InSync' }));
          this.live.set(REPLICA, replica);
          return this.answer('create', { OperationStatus: 'SUCCESS', Identifier: this.name });
        } else {
          const reason = refusal(REQUEST);
          if (failedAt === 'primary') {
            this.live.set(PRIMARY, this.canary(id, { State: 'ERROR', StateReason: reason }));
          } else {
            this.live.set(
              PRIMARY,
              this.canary(id, { State: 'READY' }, { State: 'Inconsistent', StateReason: reason })
            );
            this.live.set(REPLICA, replica);
          }
          this.afterFailure?.(this);
          return this.answer('create', {
            OperationStatus: 'FAILED',
            ErrorCode: this.code,
            StatusMessage: this.message(failedAt, REQUEST),
            Identifier: this.identifier,
          });
        }
      }
      case 'DeleteResourceCommand': {
        const { ClientToken, ...target } = command.input;
        expect(target).toEqual({ TypeName: TYPE, Identifier: this.name });
        this.clientTokens.push(ClientToken as string);
        const token = `delete-${++this.ccDeletes}`;
        const known = this.accepted.get(ClientToken as string);
        if (known !== undefined) return known;
        const failure = this.deletes.shift();
        if (failure === 'hangs') return new Promise(() => {});
        if (failure instanceof Error) throw failure;
        const answer = this.runDelete(token);
        this.accepted.set(ClientToken as string, answer);
        return failure === 'lost' ? new Promise(() => {}) : answer;
      }
      case 'GetResourceRequestStatusCommand': {
        const status = this.statuses.get(command.input['RequestToken'] as string);
        if (status === undefined) throw awsError('RequestTokenNotFoundException');
        return { ProgressEvent: { TypeName: TYPE, ...status } };
      }
      default:
        return { ResourceDescription: { Properties: JSON.stringify({ Name: NAME }) } };
    }
  }

  private synthetics(region: string, command: string, input: { Name: string }): unknown {
    expect(input.Name).toBe(this.name);
    if (command === 'GetCanaryCommand') {
      const failure = this.reads.shift();
      if (failure) throw failure;
      const canary = this.live.get(region);
      if (canary === undefined) throw awsError('ResourceNotFoundException');
      return { Canary: canary };
    }
    expect(command).toBe('DeleteCanaryCommand');
    expect(region).toBe(PRIMARY);
    this.directDeletes++;
    const failure = this.deletes.shift();
    if (failure === 'hangs') return new Promise(() => {});
    if (failure instanceof Error) throw failure;
    if (this.live.has(REPLICA)) throw awsError('ValidationException', 'active replicas');
    this.live.clear();
    return {};
  }

  get deleteCalls(): number {
    return this.ccDeletes + this.directDeletes;
  }
}

async function settle<T>(promise: Promise<T>): Promise<T> {
  let done = false;
  const end = (): void => void (done = true);
  promise.then(end, end);
  while (!done) {
    await vi.advanceTimersByTimeAsync(1_000);
    await new Promise((resolve) => setImmediate(resolve));
  }
  return promise;
}

async function deploy(properties: Record<string, unknown> = {}, onSleep = () => {}) {
  const provider = new CloudControlProvider();
  const sleep = provider.sleep.bind(provider);
  vi.spyOn(provider, 'sleep').mockImplementation(async (ms) => {
    onSleep();
    await sleep(ms);
  });
  try {
    const result = await settle(
      withRetry(
        () =>
          provider.create('Res', TYPE, {
            Name: NAME,
            ExecutionRoleArn: ROLE,
            Replicas: [{ Location: REPLICA }],
            ...properties,
          }),
        'Res',
        { sleep: async () => {} }
      )
    );
    return { result, error: undefined };
  } catch (error) {
    return { result: undefined, error: error as Error };
  }
}

const TODAY = 'cdkd cannot verify ownership by name, so it did not delete or retry';
const KEPT = `cdkd did not delete the multi-location canary ${NAME} (ID id-1) that this request made`;
const UNCONFIRMED = 'could not confirm that it is gone, so it did not retry';
const LEAVE = 'A canary with another ID is not from this request: leave it';
const logged = (): string => aws.log.mock.calls.flat().join('\n');
const commands = (): string[] => aws.synthetics.mock.calls.map(([, command]) => command as string);

describe('a failed multi-location canary (#9837)', () => {
  let world: World;
  beforeEach(() => {
    vi.clearAllMocks();
    aws.broken = false;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    disarmInterruptWatchForTests();
    interruptWatchTestSeam.commandOwnsInterrupts = () => true;
    interruptWatchTestSeam.forceQuit = () => {};
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    world = new World();
  });
  afterEach(() => {
    expect(aws.shown.mock.calls.flat().join('\n')).not.toContain(ACCOUNT);
    disarmInterruptWatchForTests();
    delete interruptWatchTestSeam.commandOwnsInterrupts;
    delete interruptWatchTestSeam.forceQuit;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([
    ['primary', { directDeletes: 1, ccDeletes: 0 }],
    ['replica', { directDeletes: 0, ccDeletes: 1 }],
  ] as const)('is deleted and created again when it failed in the %s', async (failedAt, deletes) => {
    world.failures = [failedAt, undefined];
    const { result, error } = await deploy();
    expect(error).toBeUndefined();
    expect(result?.physicalId).toBe(NAME);
    expect(world).toMatchObject({ creates: 2, ...deletes });
    expect([...world.live.values()].map((c) => c.Id)).toEqual(['id-2', 'id-2']);
  });

  it('is left alone, with no Synthetics call, when the create succeeds', async () => {
    world.failures = [undefined];
    expect((await deploy()).error).toBeUndefined();
    expect(aws.synthetics).not.toHaveBeenCalled();
    expect(aws.lambda).not.toHaveBeenCalled();
    expect(world.deleteCalls).toBe(0);
  });

  it('deletes with DeleteLambda, and never lets the SDK resend a delete that goes by name', async () => {
    world.failures = ['primary', undefined];
    await deploy();
    const [config, , input] = aws.synthetics.mock.calls.find(
      ([, command]) => command === 'DeleteCanaryCommand'
    )!;
    expect(config.maxAttempts).toBe(1);
    expect(input).toEqual({ Name: NAME, DeleteLambda: true });

    world = new World();
    world.failures = ['replica', undefined];
    expect((await deploy()).error).toBeUndefined();
    expect(aws.ccDeleteConfig.mock.calls).toEqual([
      [expect.objectContaining({ region: PRIMARY, maxAttempts: 1 }), 'DeleteResourceCommand'],
    ]);
  });

  it('removes the functions of a replica failure in each Region by the Id of the deleted canary', async () => {
    world.failures = ['replica', undefined];
    await deploy();
    const removed = aws.lambda.mock.calls.filter(([, c]) => c === 'DeleteFunctionCommand');
    expect(removed).toEqual(
      [PRIMARY, REPLICA].map((region) => [
        region,
        'DeleteFunctionCommand',
        { FunctionName: `cwsyn-${NAME}-id-1` },
      ])
    );
  });

  it('still retries, and names the function, when it cannot delete it', async () => {
    world.failures = ['replica', undefined];
    aws.lambda.mockRejectedValue(denial('lambda:ListLayerVersions'));
    expect((await deploy()).error).toBeUndefined();
    expect(logged()).toContain(
      `the Lambda function and the Lambda layer named cwsyn-${NAME}-id-1 in ${REPLICA}, and delete them`
    );
    expect(logged()).toContain('lambda:ListLayerVersions and lambda:DeleteLayerVersion');
  });

  describe('is kept, with no delete and no retry, when nothing proves it is this request’s', () => {
    const set = (change: (canary: Live) => void) => (w: World) => {
      w.afterFailure = () => change(w.live.get(PRIMARY)!);
    };
    const replace = (canary: (w: World) => Live) => (w: World) => {
      w.afterFailure = () => {
        w.live.set(PRIMARY, canary(w));
        w.live.delete(REPLICA);
      };
    };
    const reading = (error: Error) => (w: World) => {
      w.reads = [error];
    };
    const cases: Array<[string, (w: World) => void, string]> = [
      [
        'same role, name and settings, but an earlier deploy’s failure',
        replace((w) => w.canary('old', { State: 'ERROR', StateReason: refusal(OTHER_REQUEST) })),
        'does not show',
      ],
      [
        'same role, name and settings, and healthy',
        replace((w) => w.canary('theirs', { State: 'READY' }, { State: 'InSync' })),
        'does not show',
      ],
      ['no state reason', set((c) => void delete c.Status!.StateReason), 'does not show'],
      ['an empty state reason', set((c) => void (c.Status!.StateReason = '')), 'does not show'],
      ['a cut state reason', set((c) => void (c.Status!.StateReason = REQUEST)), 'does not show'],
      ['no status', set((c) => void delete c.Status), 'does not show'],
      ['no Id', set((c) => void delete c.Id), 'does not show'],
      ['another name', set((c) => void (c.Name = 'other')), 'does not show'],
      ['a state that is no failure', set((c) => void (c.Status!.State = 'READY')), 'does not show'],
      [
        'another primary’s replica',
        set((c) => void (c.MultiLocationConfig!['LocationType'] = 'Replica')),
        'does not show',
      ],
      ['an older canary with the identical text', set((c) => void (c.Timeline!.Created = new Date(Date.now() - 1))), 'does not show'],
      ['no creation time', set((c) => void delete c.Timeline), 'does not show'],
      ['a create AWS gave no time for', (w) => void (w.eventTime = false), 'does not show'],
      ['no canary at all', (w) => void (w.afterFailure = () => w.live.clear()), 'no canary has'],
      ['a denied read', reading(denial('synthetics:GetCanary')), 'allow synthetics:GetCanary'],
      ['a throttled read', reading(awsError('TooManyRequestsException')), 'could not read'],
      ['an unanswered read', reading(awsError('TimeoutError')), 'could not read'],
      [
        'a failure text with no request id',
        (w) => {
          const text = 'The role defined for the function cannot be assumed by Lambda.';
          w.message = () => text;
          set((c) => void (c.Status!.StateReason = text))(w);
        },
        'names no AWS request',
      ],
      [
        'the right reason under another Region',
        (w) => {
          w.failures = ['replica'];
          w.message = () => `Replication failed: eu-west-1: ${refusal(REQUEST)}`;
        },
        'does not show',
      ],
    ];
    it.each(cases)('%s', async (_name, arrange, reason) => {
      arrange(world);
      const { error } = await deploy();
      expect(world).toMatchObject({ creates: 1, ccDeletes: 0, directDeletes: 0 });
      expect(aws.lambda).not.toHaveBeenCalled();
      expect(isMarkedNonRetryable(error!)).toBe(true);
      expect(error!.message).toContain(TODAY);
      expect(error!.message).toContain(reason);
      expect(error!.message).toContain('--request-token create');
    });

    it('a failure that reports no name', async () => {
      world.identifier = undefined;
      const { error } = await deploy();
      expect(world).toMatchObject({ creates: 1, ccDeletes: 0, directDeletes: 0 });
      expect(aws.synthetics).not.toHaveBeenCalled();
      expect(error!.message).toContain(TODAY);
    });

    it('a replica whose location is no Region', async () => {
      const { error } = await deploy({ Replicas: [{ Location: REPLICA }, { Location: '*' }] });
      expect(world.deleteCalls).toBe(0);
      expect(error!.message).toContain('which Regions to check');
    });
  });

  it.each(['AlreadyExists', 'ResourceConflict'])(
    'is not even read on %s, which names another holder',
    async (code) => {
      world.code = code;
      await deploy();
      expect(aws.synthetics).not.toHaveBeenCalled();
      expect(world.deleteCalls).toBe(0);
    }
  );

  it('does not delete a canary another create made under the freed name', async () => {
    world.deletes = [awsError('ConflictException')];
    const { error } = await deploy({}, () => {
      if (world.directDeletes === 1 && world.live.get(PRIMARY)?.Id === 'id-1') {
        world.live.set(PRIMARY, world.canary('theirs', { State: 'READY' }));
      }
    });
    expect(world).toMatchObject({ creates: 1, directDeletes: 1, ccDeletes: 0 });
    expect(world.live.get(PRIMARY)?.Id).toBe('theirs');
    expect(error!.message).toContain(UNCONFIRMED);
    expect(error!.message).toContain(`another canary has the name in ${PRIMARY}`);
    expect(error!.message).toContain(LEAVE);
  });

  it('sends a refused delete again on the bounded schedule, reading the Id before each', async () => {
    world.failures = ['primary', undefined];
    world.deletes = [awsError('ConflictException'), awsError('TooManyRequestsException')];
    expect((await deploy()).error).toBeUndefined();
    expect(world.directDeletes).toBe(3);
    // The proof, then before each delete: the replica Region, and the primary last.
    const read = 'GetCanaryCommand';
    const round = [read, read, 'DeleteCanaryCommand'];
    expect(commands().slice(0, 10)).toEqual([read, ...round, ...round, ...round]);
    const regions = aws.synthetics.mock.calls.map(([config]) => config.region).slice(0, 10);
    const order = [REPLICA, PRIMARY, PRIMARY];
    expect(regions).toEqual([PRIMARY, ...order, ...order, ...order]);
    expect(logged()).toContain('did not succeed: ');
  });

  it('does not retry the create when every delete is refused', async () => {
    const sends = REMNANT_DELETE_RETRY_DELAYS_MS.length + 1;
    world.deletes = Array.from({ length: sends }, () => awsError('ConflictException'));
    const { error } = await deploy();
    expect(world).toMatchObject({ creates: 1, directDeletes: sends });
    expect(error!.message).toContain(UNCONFIRMED);
    expect(isMarkedNonRetryable(error!)).toBe(true);
  });

  it.each(['primary', 'replica'] as const)('keeps the canary and names the permissions when the delete is denied (%s)', async (failedAt) => {
    world.failures = [failedAt];
    world.deletes = [denial('synthetics:DeleteCanary')];
    const { error } = await deploy();
    expect(world).toMatchObject({ creates: 1, deleteCalls: 1 });
    expect(error!.message).toContain(KEPT);
    expect(error!.message).not.toContain(TODAY);
    expect(error!.message).toContain('lambda:ListLayerVersions');
    expect(error!.message).toContain('synthetics:DeleteCanary');
    expect(error!.message).toContain('lambda:DeleteFunction');
  });

  it.each([
    [PRIMARY, 'listed'],
    [REPLICA, 'listed'],
    [REPLICA, 'not listed by the canary'],
  ])('waits until the name is free in %s (replica %s)', async (region, listed) => {
    world.failures = ['primary', undefined];
    if (listed !== 'listed') {
      world.afterFailure = (w) => {
        w.live.get(PRIMARY)!.MultiLocationConfig!['Replicas'] = [];
      };
    }
    let polls = 3;
    const measured = aws.synthetics.getMockImplementation()!;
    aws.synthetics.mockImplementation(async (config, command, input) => {
      if (
        world.directDeletes > 0 &&
        world.creates === 1 &&
        command === 'GetCanaryCommand' &&
        config.region === region &&
        polls-- > 0
      ) {
        return { Canary: { Id: 'id-1', Name: NAME } };
      }
      return measured(config, command, input);
    });
    expect((await deploy()).error).toBeUndefined();
    expect(polls).toBeLessThan(0);
    expect(world.creates).toBe(2);
  });

  /** Answers the reads of one Region after the delete was sent. */
  const afterDelete = (region: string, answer: () => Live | undefined) => {
    const measured = aws.synthetics.getMockImplementation()!;
    let reads = 0;
    aws.synthetics.mockImplementation(async (config, command, input) => {
      if (command !== 'GetCanaryCommand' || config.region !== region || world.deleteCalls === 0) {
        return measured(config, command, input);
      }
      reads++;
      const canary = answer();
      return canary === undefined ? measured(config, command, input) : { Canary: canary };
    });
    return () => reads;
  };

  it('stops after a bounded time, announced once, when the name stays taken', async () => {
    const reads = afterDelete(REPLICA, () => ({ Id: 'id-1', Name: NAME }));
    const started = Date.now();
    const { error } = await deploy();
    expect(world.creates).toBe(1);
    expect(Date.now() - started).toBeGreaterThanOrEqual(GONE_WAIT_MS);
    expect(Date.now() - started).toBeLessThan(GONE_WAIT_MS + 30_000);
    expect(reads()).toBeGreaterThan(30);
    expect(logged().split('Waiting up to')).toHaveLength(2);
    expect(error!.message).toContain(UNCONFIRMED);
    expect(error!.message).toContain(`it still has the name in ${REPLICA}`);
  });

  it.each([PRIMARY, REPLICA])('stops at once when another canary takes the freed name in %s', async (region) => {
    const reads = afterDelete(region, () => ({ Id: 'theirs', Name: NAME }));
    const { error } = await deploy();
    expect(world).toMatchObject({ creates: 1, deleteCalls: 1 });
    expect(reads()).toBe(1);
    expect(error!.message).toContain(`another canary has the name in ${region} now`);
    expect(error!.message).toContain(LEAVE);
  });

  it('waits out a throttled read, and gives up on one that never clears', async () => {
    world.failures = ['primary', undefined];
    let throttles = 2;
    afterDelete(REPLICA, () => {
      if (throttles-- > 0) throw awsError('TooManyRequestsException');
      return undefined;
    });
    expect((await deploy()).error).toBeUndefined();

    world = new World();
    afterDelete(REPLICA, () => {
      throw awsError('TooManyRequestsException');
    });
    const { error } = await deploy();
    expect(world.creates).toBe(1);
    expect(error!.message).toContain(`could not read the canary in ${REPLICA} (TooManyRequestsException)`);
  });

  it('does not wait on a denied read', async () => {
    const reads = afterDelete(REPLICA, () => {
      throw denial('synthetics:GetCanary');
    });
    const { error } = await deploy();
    expect(reads()).toBe(1);
    expect(error!.message).toContain(UNCONFIRMED);
    expect(error!.message).toContain('allow synthetics:GetCanary');
  });

  describe('is kept, proven as it is, when another Region is not proven clear', () => {
    const cases: Array<[string, () => Live | Error, string]> = [
      ['another holder', () => ({ Id: 'theirs', Name: NAME }), 'another canary has the name'],
      ['the same Id, not as a replica', () => ({ Id: 'id-1', Name: NAME }), 'another canary has'],
      [
        'the same Id, as another primary’s replica',
        () => ({
          Id: 'id-1',
          Name: NAME,
          MultiLocationConfig: { LocationType: 'Replica', PrimaryLocation: 'eu-west-1' },
        }),
        'another canary has the name',
      ],
      [
        'another Id, as a replica of this primary',
        () => ({
          Id: 'theirs',
          Name: NAME,
          MultiLocationConfig: { LocationType: 'Replica', PrimaryLocation: PRIMARY },
        }),
        'another canary has the name',
      ],
      ['a denied read', () => denial('synthetics:GetCanary'), 'allow synthetics:GetCanary'],
      ['a throttled read', () => awsError('TooManyRequestsException'), 'could not read'],
      ['an unanswered read', () => awsError('TimeoutError'), 'could not read'],
    ];
    const each = cases.flatMap(([name, answer, reason]) =>
      (['primary', 'replica'] as const).flatMap((failedAt) =>
        [true, false].map((declared) => ({ name, answer, reason, failedAt, declared }))
      )
    );
    it.each(each)('$name ($failedAt failed, declared $declared)', async (row) => {
      world.failures = [row.failedAt];
      const measured = aws.synthetics.getMockImplementation()!;
      aws.synthetics.mockImplementation(async (config, command, input) => {
        if (config.region !== REPLICA) return measured(config, command, input);
        const answer = row.answer();
        if (answer instanceof Error) throw answer;
        return { Canary: answer };
      });
      const { error } = await deploy(row.declared ? {} : { Replicas: [{ Location: PRIMARY }] });
      expect(world).toMatchObject({ creates: 1, ccDeletes: 0, directDeletes: 0 });
      expect(aws.lambda).not.toHaveBeenCalled();
      expect(isMarkedNonRetryable(error!)).toBe(true);
      expect(error!.message).toContain(KEPT);
      expect(error!.message).toContain(LEAVE);
      expect(error!.message).toContain(row.reason);
      expect(error!.message).toContain(REPLICA);
    });
  });

  describe('sends no second delete without a new read of the canary', () => {
    it.each(['primary', 'replica'] as const)('when that read fails (%s)', async (failedAt) => {
      world.failures = [failedAt];
      world.deletes = [awsError('ThrottlingException')];
      afterDelete(PRIMARY, () => {
        throw awsError('TooManyRequestsException');
      });
      const { error } = await deploy();
      expect(world).toMatchObject({ creates: 1, deleteCalls: 1 });
      expect(error!.message).toContain(UNCONFIRMED);
      expect(error!.message).toContain('its delete failed (ThrottlingException), and cdkd could not');
    });

    it.each(['primary', 'replica'] as const)('and none when it is gone (%s)', async (failedAt) => {
      world.failures = [failedAt, undefined];
      world.deletes = [awsError('InternalServerException')];
      const { error } = await deploy({}, () => {
        if (world.creates === 1 && world.deleteCalls === 1) world.live.clear();
      });
      expect(error).toBeUndefined();
      expect(world).toMatchObject({ creates: 2, deleteCalls: 1 });
    });

    it.each(['primary', 'replica'] as const)('after a delete AWS never answers (%s)', async (failedAt) => {
      world.failures = [failedAt, undefined];
      world.deletes = ['hangs'];
      const started = Date.now();
      expect((await deploy()).error).toBeUndefined();
      expect(Date.now() - started).toBeGreaterThanOrEqual(CANARY_ANSWER_TIMEOUT_MS);
      expect(world.deleteCalls).toBe(2);
    });
  });

  it('keeps the canary when its read gets no answer', async () => {
    const measured = aws.synthetics.getMockImplementation()!;
    let signal: AbortSignal | undefined;
    aws.synthetics.mockImplementation((config, command, input, options) => {
      if (command !== 'GetCanaryCommand') return measured(config, command, input);
      signal = options.abortSignal;
      return new Promise(() => {});
    });
    const { error } = await deploy();
    expect(signal?.aborted).toBe(true);
    expect(world.deleteCalls).toBe(0);
    expect(error!.message).toContain(`could not read the canary in ${PRIMARY} (no answer)`);
  });

  it('says a delete got no answer, not that a read failed', async () => {
    world.deletes = Array.from({ length: 5 }, () => 'hangs' as const);
    const { error } = await deploy();
    expect(error!.message).toContain('its delete got no answer');
    expect(logged()).toContain('the delete request did not answer within 30s');
    expect(logged()).not.toContain('the read did not answer');
    expect(logged()).not.toContain('(Error)');
  });

  it('does not call a delete unsent when only a later one is denied', async () => {
    world.deletes = [awsError('ConflictException'), denial('synthetics:DeleteCanary')];
    const { error } = await deploy();
    expect(world).toMatchObject({ creates: 1, directDeletes: 2 });
    expect(error!.message).toContain(UNCONFIRMED);
  });

  it('sends nothing when the canary vanishes between the proof and the delete', async () => {
    const measured = aws.synthetics.getMockImplementation()!;
    aws.synthetics.mockImplementation(async (config, command, input) => {
      const answer = await measured(config, command, input);
      world.live.clear();
      return answer;
    });
    const { error } = await deploy();
    expect(world).toMatchObject({ creates: 1, deleteCalls: 0 });
    expect(error!.message).toContain(KEPT);
    expect(error!.message).toContain(`it is no longer in ${PRIMARY}`);
  });

  describe('sends nothing more after Ctrl-C during the reads', () => {
    const interruptOnRead = (nth: number): void => {
      const measured = aws.synthetics.getMockImplementation()!;
      let reads = 0;
      aws.synthetics.mockImplementation(async (config, command, input) => {
        if (command === 'GetCanaryCommand' && ++reads === nth) process.emit('SIGINT');
        return measured(config, command, input);
      });
    };
    it.each(['primary', 'replica'] as const)('before the first delete (%s)', async (failedAt) => {
      world.failures = [failedAt];
      interruptOnRead(2);
      const { error } = await deploy();
      expect(world).toMatchObject({ creates: 1, deleteCalls: 0 });
      expect(error!.message).toContain(KEPT);
      expect(error!.message).toContain('interrupted before it sent a delete');
    });

    it.each(['primary', 'replica'] as const)('before a resend (%s)', async (failedAt) => {
      world.failures = [failedAt];
      world.deletes = [awsError('ConflictException')];
      interruptOnRead(4);
      const { error } = await deploy();
      expect(world).toMatchObject({ creates: 1, deleteCalls: 1 });
      expect(error!.message).toContain(UNCONFIRMED);
    });

    it('before the functions, which it names', async () => {
      world.failures = ['replica'];
      interruptOnRead(5);
      await deploy();
      expect(world.ccDeletes).toBe(1);
      expect(aws.lambda).not.toHaveBeenCalled();
      expect(logged()).toContain(`named cwsyn-${NAME}-id-1 in ${PRIMARY}, ${REPLICA}`);
    });
  });

  it('gives up after the bounded time also when each read is slow and finds the name free', async () => {
    const measured = aws.synthetics.getMockImplementation()!;
    let from = 0;
    aws.synthetics.mockImplementation(async (config, command, input) => {
      if (command === 'GetCanaryCommand' && world.deleteCalls > 0) {
        from ||= Date.now();
        await new Promise((resolve) => setTimeout(resolve, 25_000));
      }
      return measured(config, command, input);
    });
    const Replicas = [1, 2, 3, 4, 5, 6, 7].map((n) => ({ Location: `eu-west-${n}` }));
    const { error } = await deploy({ Replicas });
    expect(from).toBeGreaterThan(0);
    expect(Date.now() - from).toBeLessThanOrEqual(GONE_WAIT_MS);
    expect(world.creates).toBe(1);
    expect(error!.message).toContain(UNCONFIRMED);
  });

  it('keeps what the last full read said when the bound cuts the next one short', async () => {
    // Each read takes 25 s, so the one after 4 reads and 4 sleeps has 12 s left.
    const measured = aws.synthetics.getMockImplementation()!;
    let from = 0;
    let slowReads = 0;
    aws.synthetics.mockImplementation(async (config, command, input) => {
      if (command !== 'GetCanaryCommand' || world.deleteCalls === 0) {
        return measured(config, command, input);
      }
      from ||= Date.now();
      slowReads++;
      await new Promise((resolve) => setTimeout(resolve, 25_000));
      return { Canary: { Id: 'id-1', Name: NAME } };
    });
    const { error } = await deploy();
    expect(slowReads).toBe(5);
    expect(Date.now() - from).toBeLessThanOrEqual(GONE_WAIT_MS);
    expect(error!.message).toContain(`it still has the name in ${PRIMARY}`);
    expect(error!.message).not.toContain('no answer');
  });

  it('does not sleep past the bound', async () => {
    const measured = aws.synthetics.getMockImplementation()!;
    let from = 0;
    aws.synthetics.mockImplementation(async (config, command, input) => {
      if (command !== 'GetCanaryCommand' || world.deleteCalls === 0) {
        return measured(config, command, input);
      }
      from ||= Date.now();
      await new Promise((resolve) => setTimeout(resolve, 22_200));
      return { Canary: { Id: 'id-1', Name: NAME } };
    });
    await deploy();
    expect(Date.now() - from).toBeLessThanOrEqual(GONE_WAIT_MS);
  });

  describe('with a name whose function name Lambda would cut', () => {
    const LONG = `a-canary-with-a-long-name-${'x'.repeat(40)}`;
    beforeEach(() => void (world = new World(LONG)));
    const ENDS = 'names start with cwsyn- and end with id-1';

    it('looks for no guessed name, and says so once for each failed canary', async () => {
      world.failures = ['replica', 'replica', undefined];
      expect((await deploy({ Name: LONG })).error).toBeUndefined();
      expect(world.creates).toBe(3);
      expect(aws.lambda).not.toHaveBeenCalled();
      expect(logged()).not.toContain(`cwsyn-${LONG}`);
      const warned = aws.warn.mock.calls.flat().filter((line) => line.includes('is too long'));
      expect(warned).toHaveLength(2);
      expect(warned[0]).toContain(ENDS);
      expect(warned[1]).toContain('names start with cwsyn- and end with id-2');
    });

    it('names no cut function in the error either', async () => {
      world.failures = ['replica'];
      world.verdicts = ['unanswered'];
      const { error } = await deploy({ Name: LONG }, () => {
        if (world.ccDeletes === 1) process.emit('SIGINT');
      });
      expect(error!.message).toContain(ENDS);
      expect(error!.message).not.toContain(`cwsyn-${LONG}`);
    });
  });

  describe('a Cloud Control delete that AWS accepted', () => {
    beforeEach(() => void (world.failures = ['replica', undefined]));
    const FAILED = { ErrorCode: 'GeneralServiceException', StatusMessage: 'Internal failure' };
    const COMPANIONS = `the Lambda function and the Lambda layer named cwsyn-${NAME}-id-1 in ${PRIMARY}, ${REPLICA}`;

    it('is joined, not doubled, when its answer was lost', async () => {
      world.deletes = ['lost'];
      world.verdicts = ['unanswered'];
      const { error } = await deploy({}, () => {
        if (world.ccDeletes === 2) process.emit('SIGINT');
      });
      expect(world.clientTokens).toHaveLength(2);
      expect(world.clientTokens[0]).toMatch(/^[0-9a-f-]{36}$/);
      expect(world.clientTokens[1]).toBe(world.clientTokens[0]);
      expect(logged()).toContain('--request-token delete-1');
      expect(error!.message).toContain(UNCONFIRMED);
    });

    it('is sent again, as a new request, when its handler fails', async () => {
      world.verdicts = [FAILED, FAILED];
      expect((await deploy()).error).toBeUndefined();
      expect(world).toMatchObject({ creates: 2, ccDeletes: 3 });
      expect(new Set(world.clientTokens).size).toBe(3);
    });

    it('stops when its handler is denied, and names what may be left', async () => {
      world.verdicts = [
        { ErrorCode: 'AccessDenied', StatusMessage: denial('lambda:DeleteFunction').message },
      ];
      const { error } = await deploy();
      expect(world).toMatchObject({ creates: 1, ccDeletes: 1 });
      expect(error!.message).toContain(UNCONFIRMED);
      expect(error!.message).toContain('allow synthetics:DeleteCanary');
      expect(error!.message).toContain(COMPANIONS);
      expect(error!.message).not.toContain(ACCOUNT);
    });

    const abandoned = (error: Error): void => {
      expect(world).toMatchObject({ creates: 1, ccDeletes: 1 });
      expect(error.message).toContain(UNCONFIRMED);
      expect(error.message).toContain('AWS accepted the delete, but cdkd stopped waiting');
      expect(error.message).toContain(COMPANIONS);
      const warning = aws.log.mock.calls.flat().find((line) => line.includes('Check that delete'));
      expect(warning).toMatch(/--request-token delete-1( --region \S+)?$/);
    };

    it('is not sent again when its status is denied, and keeps the way to look it up', async () => {
      world.verdicts = ['unanswered'];
      const measured = aws.cc.getMockImplementation()!;
      aws.cc.mockImplementation(async (command: Command) => {
        if (command.input['RequestToken'] === 'delete-1') throw denial('cloudformation:GetResourceRequestStatus');
        return measured(command);
      });
      abandoned((await deploy()).error!);
    });

    it('is not sent again after Ctrl-C, and keeps the way to look it up', async () => {
      world.verdicts = ['unanswered'];
      const started = Date.now();
      const { error } = await deploy({}, () => {
        if (world.ccDeletes === 1) process.emit('SIGINT');
      });
      expect(Date.now() - started).toBeLessThan(15_000);
      abandoned(error!);
    });

    it('names no function for a failure in the primary, whose delete takes it along', async () => {
      world.failures = ['primary'];
      afterDelete(REPLICA, () => ({ Id: 'theirs', Name: NAME }));
      expect((await deploy()).error!.message).not.toContain('cwsyn-');
    });
  });

  it.each([
    ['another delete', () => void (world.deletes = [awsError('ConflictException')])],
    ['the name', () => void afterDelete(REPLICA, () => ({ Id: 'id-1', Name: NAME }))],
  ])('ends its wait for %s on Ctrl-C', async (_name, arrange) => {
    arrange();
    const started = Date.now();
    const { error } = await deploy({}, () => {
      if (world.deleteCalls === 1) process.emit('SIGINT');
    });
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(world).toMatchObject({ creates: 1, deleteCalls: 1 });
    expect(error!.message).toContain('the wait was interrupted');
  });

  it('finishes the cleanup after the resource deadline has passed', async () => {
    world.deletes = [awsError('ConflictException'), awsError('ConflictException')];
    const provider = new CloudControlProvider();
    let inner!: Promise<unknown>;
    const outer = withResourceDeadline(
      () => {
        inner = provider
          .create('Res', TYPE, { Name: NAME, Replicas: [{ Location: REPLICA }] })
          .catch((error: unknown) => error);
        return inner;
      },
      { warnAfterMs: 1_000, timeoutMs: 3_000, onTimeout: () => new Error('deadline fired') }
    );
    const fired = expect(outer).rejects.toThrow('deadline fired');
    await settle(fired);
    await settle(inner);
    expect(world.directDeletes).toBe(3);
    expect(world.live.size).toBe(0);
  });

  it('compares the text AWS sent, and keeps the account out of what it records', async () => {
    const text = `User: arn:aws:sts::${ACCOUNT}:assumed-role/Admin/me is not authorized (Request ID: ${REQUEST})`;
    world.message = () => text;
    world.afterFailure = (w) => void (w.live.get(PRIMARY)!.Status!.StateReason = text);
    const { error } = await deploy();
    expect(world.directDeletes).toBeGreaterThan(0);
    expect(logged()).toContain('Res');
    expect(error!.message).not.toContain(ACCOUNT);
    expect(JSON.stringify(error)).not.toContain(ACCOUNT);
  });

  it('reports the failure of the create when the check itself breaks', async () => {
    aws.broken = true;
    const { error } = await deploy();
    expect(world).toMatchObject({ creates: 1, ccDeletes: 0, directDeletes: 0 });
    expect(error!.message).toContain('cannot be assumed by Lambda');
    expect(error!.message).toContain(TODAY);
  });

  it('property: a canary is proven only by the exact failure text of this request', () => {
    const text = fc
      .tuple(fc.constantFrom('role refused', '', 'x'), fc.uuid(), fc.boolean())
      .map(([lead, id, named]) =>
        named ? `${lead} (Request ID: ${id}; Proxy: null)` : `${lead} ${id}`
      );
    fc.assert(
      fc.property(
        text,
        fc.option(text, { nil: undefined }),
        fc.constantFrom('primary', 'replica'),
        fc.constantFrom('ERROR', 'READY', undefined),
        fc.constantFrom('same', 'prefix', 'suffix', 'case', 'other'),
        fc.constantFrom(-1, 0, 2_500, undefined),
        (mine, theirs, at, State, relation, age) => {
          const accepted = new Date(1_000_000);
          const shown = {
            same: mine,
            prefix: mine.slice(0, -1),
            suffix: `${mine} `,
            case: mine.toUpperCase(),
            other: theirs,
          }[relation];
          const live = {
            Id: 'id',
            Name: NAME,
            Status: { State, StateReason: at === 'primary' ? shown : undefined },
            Timeline: {
              Created: age === undefined ? undefined : new Date(accepted.getTime() + age),
            },
            MultiLocationConfig: {
              LocationType: 'Primary',
              Replicas: [
                {
                  Location: REPLICA,
                  ReplicationStatus: { StateReason: at === 'replica' ? shown : undefined },
                },
              ],
            },
          } as Parameters<typeof canaryFailedAt>[2];
          const handler = at === 'primary' ? mine : `Replication failed: ${REPLICA}: ${mine}`;
          const proven =
            shown === mine &&
            age !== undefined &&
            age >= 0 &&
            mine.includes('Request ID: ') &&
            (at === 'replica' || State === 'ERROR');
          expect(canaryFailedAt(handler, NAME, live, accepted)).toBe(proven ? at : undefined);
        }
      ),
      { numRuns: 500 }
    );
  });
});
