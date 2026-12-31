/**
 * go-to-k/cdkd#8874: Cloud Control refuses every form of removing a connection's
 * `InvocationConnectivityParameters`, so the removal goes to EventBridge as CloudFormation sends it:
 * an empty resource configuration ARN beside the template's authorization.
 */
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vite-plus/test';
import { withResourceDeadline } from '../../../src/deployment/resource-deadline.js';
import {
  beginCommandInterruptScope,
  endCommandInterruptScope,
  isInterruptedWaitError,
  resetInterruptWatchLatch,
} from '../../../src/provisioning/interrupt-watch.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';

const cc = vi.fn();
const native = vi.fn();
const dispose = vi.fn();
const regions = vi.fn();
const logged = vi.hoisted(() => [] as string[]);

vi.mock('../../../src/utils/logger.js', async (original) => {
  const actual = await original<typeof import('../../../src/utils/logger.js')>();
  const line = (...args: unknown[]) => void logged.push(args.map(String).join(' '));
  const logger = { debug: line, info: line, warn: line, error: line, setLevel: () => undefined, child: () => logger };
  return { ...actual, getLogger: () => logger };
});
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: cc, config: { region: async () => region } },
    cloudFormation: {
      send: async () => ({
        Schema: JSON.stringify({
          properties: { Arn: {}, SecretArn: {} },
          readOnlyProperties: [
            '/properties/Arn',
            '/properties/SecretArn',
            '/properties/InvocationConnectivityParameters/ResourceParameters/ResourceAssociationArn',
            '/properties/AuthParameters/ConnectivityParameters/ResourceParameters/ResourceAssociationArn',
          ],
          writeOnlyProperties: ['/properties/AuthParameters/ApiKeyAuthParameters/ApiKeyValue'],
        }),
      }),
    },
  }),
}));
vi.mock('@aws-sdk/client-eventbridge', async (original) => ({
  ...(await original<typeof import('@aws-sdk/client-eventbridge')>()),
  EventBridgeClient: class {
    constructor(config: { region: string }) {
      regions(config.region);
    }
    send = native;
    destroy = dispose;
  },
}));

type Bag = Record<string, unknown>;
const TYPE = 'AWS::Events::Connection';
const PROPERTY = 'InvocationConnectivityParameters';
const SECRET = 'cdkd-8874-secret-value';
const connectivity = {
  ResourceParameters: { ResourceConfigurationArn: 'arn:aws:vpc-lattice:eu-west-1:1:resourceconfiguration/rcfg-1' },
};
const auth = (flag: unknown = true) => ({
  ApiKeyAuthParameters: { ApiKeyName: 'k', ApiKeyValue: SECRET },
  InvocationHttpParameters: { HeaderParameters: [{ Key: 'h', Value: 'v', IsValueSecret: flag }] },
});
const base = { Name: 'c', AuthorizationType: 'API_KEY', AuthParameters: auth(), Description: 'text' };
const previous = { ...base, [PROPERTY]: connectivity };

const yieldToEventLoop = setImmediate;
let region: string | undefined;
let live: Bag;
let state: string;
/** The states DescribeConnection answers after the update, one a poll; the last one stays. */
let settling: string[];
let provider: CloudControlProvider;
const calls = (name: string) =>
  native.mock.calls.map(([cmd]) => cmd).filter((cmd) => cmd.constructor.name === name);
const patches = () =>
  cc.mock.calls
    .map(([cmd]) => cmd)
    .filter((cmd) => cmd.constructor.name === 'UpdateResourceCommand')
    .map((cmd) => JSON.parse(cmd.input.PatchDocument) as Array<{ op: string; path: string; value?: unknown }>);

async function update(desired: Bag, before: Bag = previous, context?: Record<string, unknown>) {
  const run = provider.update('Conn', 'c', TYPE, desired, before, context as never);
  let settled = false;
  const done = run
    .then(
      (result) => ({ result, error: undefined }),
      (error: Error) => ({ result: undefined, error })
    )
    .finally(() => (settled = true));
  // A lazy import settles on the real event loop, so yield to it between faked seconds.
  while (!settled) {
    await vi.advanceTimersByTimeAsync(1000);
    await new Promise((next) => yieldToEventLoop(next));
  }
  return done;
}

beforeEach(() => {
  vi.useFakeTimers();
  logged.length = 0;
  region = 'eu-west-1';
  live = {
    ...previous,
    AuthParameters: { ApiKeyAuthParameters: { ApiKeyName: 'k' } },
    Arn: 'arn:c',
    SecretArn: 'arn:s',
    [PROPERTY]: { ResourceParameters: { ...connectivity.ResourceParameters, ResourceAssociationArn: 'arn:assoc' } },
  };
  state = 'ACTIVE';
  settling = ['DEAUTHORIZING', 'AUTHORIZED'];
  native.mockImplementation(async (cmd) => {
    if (cmd.constructor.name === 'UpdateConnectionCommand') {
      if (cmd.input[PROPERTY]?.ResourceParameters?.ResourceConfigurationArn !== '') throw new Error('not cleared');
      const { [PROPERTY]: _gone, ...rest } = live;
      live = { ...rest, KmsKeyIdentifier: cmd.input.KmsKeyIdentifier || undefined };
      state = settling[0]!;
      return {};
    }
    if (cmd.constructor.name !== 'DescribeConnectionCommand') throw new Error(cmd.constructor.name);
    const answer = {
      ConnectionState: state,
      Description: live['Description'],
      KmsKeyIdentifier: live['KmsKeyIdentifier'],
      [PROPERTY]: live[PROPERTY],
    };
    if (calls('UpdateConnectionCommand').length > 0 && settling.length > 1) {
      settling = settling.slice(1);
      state = settling[0]!;
    }
    return answer;
  });
  cc.mockImplementation(async (cmd) => {
    switch (cmd.constructor.name) {
      case 'GetResourceCommand':
        return { ResourceDescription: { Identifier: 'c', Properties: JSON.stringify(live) } };
      case 'UpdateResourceCommand': {
        const ops = JSON.parse(cmd.input.PatchDocument) as Array<{ op: string; path: string; value?: unknown }>;
        for (const op of ops) {
          const key = op.path.split('/')[1]!;
          if (key === PROPERTY) throw new Error('Cloud Control refuses the block');
          if (op.op === 'remove') delete live[key];
          else live[key] = op.value;
        }
        return { ProgressEvent: { OperationStatus: 'SUCCESS', Identifier: 'c', RequestToken: 't' } };
      }
      default:
        return { ProgressEvent: { OperationStatus: 'SUCCESS', Identifier: 'c', RequestToken: 't' } };
    }
  });
  provider = new CloudControlProvider();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('removing a connection private endpoint (#8874)', () => {
  it('does not count an unanswered read as a second failed state (#9884)', async () => {
    settling = ['DEAUTHORIZED', 'AUTHORIZED'];
    const answer = native.getMockImplementation()!;
    let polls = 0;
    native.mockImplementation(async (cmd) => {
      const polling =
        cmd.constructor.name === 'DescribeConnectionCommand' &&
        calls('UpdateConnectionCommand').length > 0;
      if (polling && ++polls === 2) {
        throw Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' });
      }
      return answer(cmd);
    });
    const { error } = await update(base);
    expect(error).toBeUndefined();
    expect(polls).toBe(3);
  });

  it('clears it through EventBridge with the template authorization, and waits for the state to settle', async () => {
    const markUnsettled = vi.fn();
    const { result, error } = await update(base, previous, { markUnsettled });
    expect(error).toBeUndefined();
    expect(result).toMatchObject({ physicalId: 'c', wasReplaced: false });
    expect(regions).toHaveBeenCalledWith('eu-west-1');
    const [sent] = calls('UpdateConnectionCommand');
    expect(calls('UpdateConnectionCommand')).toHaveLength(1);
    expect(sent.input).toMatchObject({
      Name: 'c',
      AuthorizationType: 'API_KEY',
      AuthParameters: base.AuthParameters,
      Description: 'text',
      [PROPERTY]: { ResourceParameters: { ResourceConfigurationArn: '' } },
    });
    expect(state).toBe('AUTHORIZED');
    expect(markUnsettled).toHaveBeenCalledWith(PROPERTY);
    expect(live).not.toHaveProperty(PROPERTY);
    for (const ops of patches()) expect(ops.some((op) => op.path.startsWith(`/${PROPERTY}`))).toBe(false);
    expect(dispose).toHaveBeenCalled();
    expect(logged.join('\n')).not.toContain(SECRET);
  });

  it('sends the other changes through Cloud Control without the block', async () => {
    const { error } = await update({ ...base, Description: 'other' });
    expect(error).toBeUndefined();
    // The template's own, as CloudFormation sends it; Cloud Control is sent it again.
    expect(calls('UpdateConnectionCommand')[0].input.Description).toBe('other');
    expect(patches().flat().map((op) => op.path)).toContain('/Description');
    expect(live).toMatchObject({ Description: 'other' });
    expect(live).not.toHaveProperty(PROPERTY);
  });

  it.each([['true', true], ['false', false], ['True', true], [true, true]])(
    'sends IsValueSecret %j as the boolean the API takes',
    async (flag, want) => {
      const desired = { ...base, AuthParameters: auth(flag) };
      const { error } = await update(desired, { ...desired, [PROPERTY]: connectivity });
      expect(error).toBeUndefined();
      const [sent] = calls('UpdateConnectionCommand');
      expect(sent.input.AuthParameters.InvocationHttpParameters.HeaderParameters[0].IsValueSecret).toBe(want);
    }
  );

  it('stores a new secret under the new key, and marks everything the call writes', async () => {
    live['KmsKeyIdentifier'] = 'key-1';
    const desired = {
      ...base,
      KmsKeyIdentifier: 'key-2',
      AuthParameters: { ApiKeyAuthParameters: { ApiKeyName: 'k', ApiKeyValue: `${SECRET}-2` } },
    };
    const markUnsettled = vi.fn();
    const before = { ...previous, KmsKeyIdentifier: 'key-1' };
    const { error } = await update(desired, before, { markUnsettled });
    expect(error).toBeUndefined();
    const [sent] = calls('UpdateConnectionCommand');
    expect(sent.input).toMatchObject({
      KmsKeyIdentifier: 'key-2',
      AuthParameters: desired.AuthParameters,
    });
    const marked = markUnsettled.mock.calls.map(([key]) => key);
    expect(marked).toEqual(expect.arrayContaining([PROPERTY, 'AuthParameters', 'KmsKeyIdentifier']));
    expect(marked).not.toContain('Description');
  });

  it('keeps the key and the description AWS holds when the template declares none', async () => {
    live['KmsKeyIdentifier'] = 'key-1';
    const { Description: _text, ...desired } = base;
    const { error } = await update(desired);
    expect(error).toBeUndefined();
    expect(calls('UpdateConnectionCommand')[0].input).toMatchObject({
      KmsKeyIdentifier: 'key-1',
      Description: 'text',
    });
  });

  it('sends Cloud Control nothing the call made stale', async () => {
    const { error } = await update({ ...base, Description: 'other' });
    expect(error).toBeUndefined();
    const written = native.mock.calls.findIndex(([cmd]) => cmd.constructor.name === 'UpdateConnectionCommand');
    const at = native.mock.invocationCallOrder[written]!;
    const order = (name: string) =>
      cc.mock.calls.flatMap(([cmd], i) =>
        cmd.constructor.name === name ? [cc.mock.invocationCallOrder[i]!] : []
      );
    const sent = order('UpdateResourceCommand')[0]!;
    expect(order('GetResourceCommand').some((read) => read > at && read < sent)).toBe(true);
  });

  it.each(['DEAUTHORIZED', 'FAILED_CONNECTIVITY'])('fails when the connection ends %s', async (end) => {
    settling = ['DEAUTHORIZING', end];
    const { error } = await update(base);
    expect(error?.message).toContain(`left the connection ${end}`);
    expect(patches()).toEqual([]);
  });

  it('gives the key up with a new secret when the template drops both', async () => {
    live['KmsKeyIdentifier'] = 'key-1';
    const { error } = await update(base, { ...previous, KmsKeyIdentifier: 'key-1' });
    expect(error).toBeUndefined();
    expect(calls('UpdateConnectionCommand')[0].input.KmsKeyIdentifier).toBe('');
    // Cloud Control's model no longer holds it, so it is not removed twice.
    expect(patches().flat().map((op) => op.path)).not.toContain('/KmsKeyIdentifier');
  });

  it('does not remove a key again that an earlier attempt already removed', async () => {
    const { [PROPERTY]: _gone, ...rest } = live;
    live = rest;
    state = 'AUTHORIZED';
    const { error } = await update(base, { ...previous, KmsKeyIdentifier: 'key-1' });
    expect(error).toBeUndefined();
    expect(patches().flat().map((op) => op.path)).not.toContain('/KmsKeyIdentifier');
  });

  it('still removes a key AWS holds when an earlier attempt removed only the endpoint', async () => {
    const { [PROPERTY]: _gone, ...rest } = live;
    live = { ...rest, KmsKeyIdentifier: 'key-1' };
    state = 'AUTHORIZED';
    const { error } = await update(base, { ...previous, KmsKeyIdentifier: 'key-1' });
    expect(error).toBeUndefined();
    expect(patches().flat()).toContainEqual({ op: 'remove', path: '/KmsKeyIdentifier' });
  });

  it('refuses to guess a region', async () => {
    region = undefined;
    const { error } = await update(base);
    expect(error?.message).toContain('no region for the EventBridge call');
    expect(native).not.toHaveBeenCalled();
  });

  it('goes on when the connection only passes through DEAUTHORIZED', async () => {
    settling = ['DEAUTHORIZED', 'AUTHORIZED'];
    const { error } = await update(base);
    expect(error).toBeUndefined();
  });

  it('reports Ctrl-C during the wait as an interrupt, not as a failed confirmation', async () => {
    settling = ['DEAUTHORIZING'];
    beginCommandInterruptScope();
    // The command's own handler: the watch force-quits when it is the only listener.
    const command = (): void => undefined;
    process.on('SIGINT', command);
    onTestFinished(() => {
      process.off('SIGINT', command);
      endCommandInterruptScope();
      resetInterruptWatchLatch();
    });
    const pending = provider.update('Conn', 'c', TYPE, base, previous).catch((e: unknown) => e);
    for (let second = 0; second < 60 && calls('DescribeConnectionCommand').length < 2; second++) {
      await vi.advanceTimersByTimeAsync(100);
      await new Promise((next) => yieldToEventLoop(next));
    }
    expect(calls('UpdateConnectionCommand')).toHaveLength(1);
    process.emit('SIGINT');
    let error: unknown;
    void pending.then((outcome) => (error = outcome));
    for (let second = 0; second < 60 && error === undefined; second++) {
      await vi.advanceTimersByTimeAsync(1000);
      await new Promise((next) => yieldToEventLoop(next));
    }
    expect(isInterruptedWaitError(error)).toBe(true);
    expect(patches()).toEqual([]);
  });

  it('waits out an earlier attempt that is still settling', async () => {
    const { [PROPERTY]: _gone, ...rest } = live;
    live = rest;
    let polls = 0;
    const describe_ = native.getMockImplementation()!;
    native.mockImplementation(async (cmd) => {
      state = ++polls < 3 ? 'DEAUTHORIZING' : 'AUTHORIZED';
      return describe_(cmd);
    });
    const { error } = await update({ ...base, Description: 'other' });
    expect(error).toBeUndefined();
    expect(polls).toBe(3);
    expect(calls('UpdateConnectionCommand')).toHaveLength(0);
    expect(patches()).toHaveLength(1);
  });

  it('lets Cloud Control re-send the authorization of a connection an earlier attempt left unauthorized', async () => {
    const { [PROPERTY]: _gone, ...rest } = live;
    live = rest;
    state = 'DEAUTHORIZED';
    const { error } = await update(base);
    expect(error).toBeUndefined();
    expect(patches().flat().map((op) => op.path)).toContain('/AuthParameters');
  });

  it('sends nothing once the deadline passed during the first read', async () => {
    const describe_ = native.getMockImplementation()!;
    native.mockImplementation(async (cmd) => {
      await new Promise((done) => setTimeout(done, 30_000));
      return describe_(cmd);
    });
    let inner: Promise<unknown> = Promise.resolve();
    const outer = withResourceDeadline(
      () =>
        (inner = provider
          .update('Conn', 'c', TYPE, base, previous)
          .catch((error: unknown) => error)) as Promise<unknown>,
      { warnAfterMs: 5_000, timeoutMs: 20_000, onTimeout: () => new Error('deadline fired') } as never
    ).catch((error: Error) => error.message);
    for (let second = 0; second < 60; second++) {
      await vi.advanceTimersByTimeAsync(1000);
      await new Promise((next) => yieldToEventLoop(next));
    }
    expect(await outer).toBe('deadline fired');
    expect(await inner).toBeInstanceOf(Error);
    expect(calls('UpdateConnectionCommand')).toHaveLength(0);
  });

  it('writes nothing when AWS already dropped the block (a retried deploy)', async () => {
    const { [PROPERTY]: _gone, ...rest } = live;
    live = rest;
    state = 'AUTHORIZED';
    const { error } = await update(base);
    expect(error).toBeUndefined();
    expect(calls('UpdateConnectionCommand')).toHaveLength(0);
  });

  it('fails when EventBridge never confirms, and when it refuses the update', async () => {
    settling = ['DEAUTHORIZING'];
    const stuck = await update(base);
    expect(stuck.error?.message).toContain(`EventBridge did not confirm the removal of ${PROPERTY}`);

    native.mockRejectedValue(new Error('EventBridge refused it'));
    const refused = await update(base);
    expect(refused.error?.message).toContain('EventBridge refused it');
    expect(patches()).toEqual([]);
    expect(`${stuck.error}${refused.error}${logged.join('\n')}`).not.toContain(SECRET);
  });

  it('stops polling at the resource deadline, with the property marked unsettled', async () => {
    settling = ['DEAUTHORIZING'];
    const markUnsettled = vi.fn();
    let inner: Promise<unknown> = Promise.resolve();
    const outer = withResourceDeadline(
      () =>
        (inner = provider
          .update('Conn', 'c', TYPE, base, previous, { markUnsettled } as never)
          .catch((error: unknown) => error)) as Promise<unknown>,
      { warnAfterMs: 5_000, timeoutMs: 20_000, onTimeout: () => new Error('deadline fired') } as never
    ).catch((error: Error) => error.message);
    for (let second = 0; second < 40; second++) {
      await vi.advanceTimersByTimeAsync(1000);
      await new Promise((next) => yieldToEventLoop(next));
    }
    expect(await outer).toBe('deadline fired');
    expect(await inner).toBeInstanceOf(Error);
    const polls = calls('DescribeConnectionCommand').length;
    await vi.advanceTimersByTimeAsync(300_000);
    expect(calls('DescribeConnectionCommand')).toHaveLength(polls);
    expect(markUnsettled).toHaveBeenCalledWith(PROPERTY);
    expect(patches()).toEqual([]);
  });

  it('leaves every other connection update to Cloud Control', async () => {
    const { error } = await update({ ...previous, Description: 'other' });
    expect(error).toBeUndefined();
    expect(native).not.toHaveBeenCalled();
    expect(patches()).toHaveLength(1);
  });
});
