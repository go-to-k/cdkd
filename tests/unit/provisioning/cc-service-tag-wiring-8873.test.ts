import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { fakeAttempts } from './fake-attempts.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { clearCreateOnlyPropertiesCache } from '../../../src/provisioning/create-only-properties.js';
import { clearReadOnlyPropertiesCache } from '../../../src/provisioning/read-only-properties.js';
import { clearWriteOnlyPropertiesCache } from '../../../src/provisioning/write-only-properties.js';

const { cc, cfn, broker, assurance } = vi.hoisted(() => ({
  cc: vi.fn(),
  cfn: vi.fn(),
  broker: vi.fn(),
  assurance: vi.fn(),
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: cc, config: { region: () => Promise.resolve('eu-west-1') } },
    cloudFormation: { send: cfn },
  }),
}));
vi.mock('@aws-sdk/client-credentialbroker-control', async (original) => ({
  ...(await original<object>()),
  CredentialBrokerControlClient: class {
    private readonly attempts = fakeAttempts();
    middlewareStack = this.attempts.middlewareStack;
    send = (command: unknown) => this.attempts.attempt(async () => broker(command));
    destroy = () => undefined;
  },
}));
vi.mock('@aws-sdk/client-assurance', async (original) => ({
  ...(await original<object>()),
  AssuranceClient: class {
    private readonly attempts = fakeAttempts();
    middlewareStack = this.attempts.middlewareStack;
    send = (command: unknown) => this.attempts.attempt(async () => assurance(command));
    destroy = () => undefined;
  },
}));

type Bag = Record<string, unknown>;
type Command = { constructor: { name: string }; input: Bag };
const TYPE = 'AWS::CredentialBroker::CredentialProvider';
const ARN = 'arn:aws:credentialbroker:eu-west-1:account:provider/1';
const REFERENCE = '{{resolve:secretsmanager:key}}';
const key = (ApiKey: string) => ({ ApiKeyConfiguration: { ApiKeySecretInput: { ApiKey } } });
let live: Record<string, string>;
let provider: CloudControlProvider;
const updates = () =>
  cc.mock.calls.filter(([c]) => (c as Command).constructor.name === 'UpdateResourceCommand');
const bag = (tags: Record<string, string>, input: unknown = key('v')) => ({
  Name: 'n',
  ProviderConfigurationInput: input,
  Tags: Object.entries(tags).map(([Key, Value]) => ({ Key, Value })),
});

beforeEach(() => {
  vi.clearAllMocks();
  clearCreateOnlyPropertiesCache();
  clearReadOnlyPropertiesCache();
  clearWriteOnlyPropertiesCache();
  live = { a: 'old', gone: 'x', 'aws:cloudformation:stack-name': 'S' };
  cfn.mockResolvedValue({
    Schema: JSON.stringify({
      properties: { Name: {}, ProviderConfigurationInput: {}, Tags: {}, Arn: {} },
      readOnlyProperties: ['/properties/Arn'],
      writeOnlyProperties: ['/properties/ProviderConfigurationInput'],
      required: ['Name', 'ProviderConfigurationInput'],
      primaryIdentifier: ['/properties/Arn'],
    }),
  });
  cc.mockImplementation((command: Command) => {
    if (command.constructor.name === 'GetResourceCommand') {
      const Tags = Object.entries(live).map(([Key, Value]) => ({ Key, Value }));
      const Properties = JSON.stringify({ Name: 'n', Arn: ARN, Tags });
      return Promise.resolve({ ResourceDescription: { Identifier: ARN, Properties } });
    }
    return Promise.reject(
      Object.assign(
        new Error('Model validation failed (#: required key [ProviderConfigurationInput] not found)'),
        { name: 'ValidationException' }
      )
    );
  });
  broker.mockImplementation((command: Command) => {
    Object.assign(live, command.input['tags']);
    for (const name of (command.input['tagKeys'] as string[]) ?? []) delete live[name];
    return Promise.resolve({});
  });
  provider = new CloudControlProvider();
  provider.sleep = () => Promise.resolve();
});

describe('CloudControlProvider.update of a type Cloud Control cannot update (#8873)', () => {
  it('changes only the tags, and sends neither a patch nor the write-only value', async () => {
    const maskSecrets = (text: string) => text.replaceAll('hunter22', REFERENCE);
    const result = await provider.update(
      'R',
      ARN,
      TYPE,
      bag({ a: 'new' }, key('hunter22')),
      bag({ a: 'old', gone: 'x' }, key(REFERENCE)),
      { maskSecrets, changedProperties: new Set(['Tags']) }
    );
    expect(result).toMatchObject({ physicalId: ARN, wasReplaced: false, sentTopLevelKeys: ['Tags'] });
    expect(result.leftUnsettled).toBeUndefined();
    expect(updates()).toEqual([]);
    expect(live).toEqual({ a: 'new', 'aws:cloudformation:stack-name': 'S' });
    expect(JSON.stringify(broker.mock.calls.map(([c]) => (c as Command).input))).not.toContain(
      'hunter22'
    );
  });

  it('removes every tag the template dropped', async () => {
    const { Tags: _, ...untagged } = bag({});
    await provider.update('R', ARN, TYPE, untagged, bag({ a: 'old', gone: 'x' }));
    expect(live).toEqual({ 'aws:cloudformation:stack-name': 'S' });
  });

  it('fails a mixed update before any tag call, and says what can be changed', async () => {
    const failed = provider.update(
      'R',
      ARN,
      TYPE,
      bag({ a: 'new' }, key('v2')),
      bag({ a: 'old', gone: 'x' })
    );
    await expect(failed).rejects.toThrow(
      /required key \[ProviderConfigurationInput\] not found[^]*did not change the resource\. cdkd can change its Tags/
    );
    expect(updates().length).toBeGreaterThan(0);
    expect(broker).not.toHaveBeenCalled();
  });

  it('reports the tags unsettled with the old value when AWS does not show them yet', async () => {
    broker.mockResolvedValue({});
    const result = await provider.update('R', ARN, TYPE, bag({ a: 'new' }), bag({ a: 'old' }));
    expect(result.leftUnsettled).toEqual(['Tags']);
    expect(result.effectiveProperties?.['Tags']).toEqual([{ Key: 'a', Value: 'old' }]);
  });

  it('confirms tags an earlier failure left unsettled beside the tags AWS adds', async () => {
    const same = bag({ a: 'old', gone: 'x' });
    vi.useFakeTimers({ toFake: ['Date'] });
    provider.sleep = (ms) => {
      vi.setSystemTime(Date.now() + ms);
      return Promise.resolve();
    };
    const result = await provider.update('R', ARN, TYPE, same, same, {
      unsettledProperties: new Set(['Tags']),
    });
    vi.useRealTimers();
    expect(result.leftUnsettled).toBeUndefined();
    expect(broker).toHaveBeenCalledTimes(1);
  });
});

describe('a mixed update of an environment, whose generated prefix decides the outcome (#8873)', () => {
  const type = 'AWS::Assurance::Environment';
  const arn = 'arn:aws:assurance:eu-west-1:account:environment/1';
  const env = (Description: string, probe: string) => ({
    EnvironmentName: 'n',
    Description,
    Tags: [{ Key: 'P', Value: probe }],
  });
  let model: Bag;
  /** Cloud Control as measured: it validates its own read model, then applies the whole patch. */
  const environment = (DomainPrefix: string) => {
    model = { ...env('old', '1'), DomainPrefix, EnvironmentArn: arn };
    const names = ['EnvironmentName', 'Description', 'DomainPrefix', 'Tags', 'EnvironmentArn'];
    cfn.mockResolvedValue({
      Schema: JSON.stringify({
        properties: Object.fromEntries(names.map((name) => [name, {}])),
        readOnlyProperties: ['/properties/EnvironmentArn'],
        createOnlyProperties: ['/properties/EnvironmentName', '/properties/DomainPrefix'],
        primaryIdentifier: ['/properties/EnvironmentArn'],
      }),
    });
    cc.mockImplementation((command: Command) => {
      if (command.constructor.name === 'GetResourceCommand') {
        const Properties = JSON.stringify(model);
        return Promise.resolve({ ResourceDescription: { Identifier: arn, Properties } });
      }
      const ProgressEvent = { OperationStatus: 'SUCCESS', Identifier: arn, RequestToken: 't' };
      if (command.constructor.name !== 'UpdateResourceCommand') return Promise.resolve({ ProgressEvent });
      if (!/^[a-z][a-z0-9-]{1,62}[a-z0-9]$/.test(DomainPrefix)) {
        const message =
          'Model validation failed (#/DomainPrefix: failed validation constraint for keyword [pattern])';
        return Promise.reject(Object.assign(new Error(message), { name: 'ValidationException' }));
      }
      const patch = JSON.parse(command.input['PatchDocument'] as string) as Array<{
        path: string;
        value: unknown;
      }>;
      for (const { path, value } of patch) model[path.slice(1)] = value;
      return Promise.resolve({ ProgressEvent });
    });
  };

  it('refused: changes no tag, marks nothing, and says how to replace the environment', async () => {
    environment('4f03c11f-9d97-47a7-bba3-d9a1dfcb99f5');
    const markUnsettled = vi.fn();
    const failed = await provider
      .update('R', arn, type, env('new', '2'), env('old', '1'), { markUnsettled })
      .catch((error: Error) => error);
    const text = (failed as Error).message;
    expect(text).toContain('cdkd can change its Tags, in an update that changes nothing else');
    expect(text).toContain('declare a DomainPrefix that starts with a lowercase letter');
    expect(text).toContain('a new EnvironmentName, and deploy with --force-stateful-recreation');
    expect(text).toContain("starts without the old one's evidence");
    expect(updates().length).toBeGreaterThan(0);
    expect(markUnsettled).not.toHaveBeenCalled();
    expect(assurance).not.toHaveBeenCalled();
    expect(model).toMatchObject(env('old', '1'));
  });

  it('accepted: Cloud Control applies both changes in one update, with no tag call', async () => {
    environment('bd1276f7-9d97-47a7-bba3-d9a1dfcb99f5');
    const result = await provider.update('R', arn, type, env('new', '2'), env('old', '1'));
    expect(result.leftUnsettled).toBeUndefined();
    expect(updates()).toHaveLength(1);
    expect(assurance).not.toHaveBeenCalled();
    expect(model).toMatchObject(env('new', '2'));
  });

  /** Reverts to `desired` while the update it undoes lands once more, 20 s after the first send. */
  const revertUndoneLate = async (
    desired: Bag,
    previous: Bag,
    unsettled: readonly string[],
    undo: () => void
  ) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = Date.now();
    let undone = false;
    provider.sleep = (ms) => {
      vi.setSystemTime(Date.now() + ms);
      if (!undone && Date.now() - start >= 20_000) {
        undone = true;
        undo();
      }
      return Promise.resolve();
    };
    const note = vi.spyOn(provider, 'noteClassicElbAttachmentsHeld');
    try {
      const result = await provider.update('R', arn, type, desired, previous, {
        replayingState: true,
        unsettledProperties: new Set(unsettled),
        // The restored record's snapshot showed them, so a missing one is not held.
        restoredReadModelKeys: new Set(unsettled),
        restoredObservedProperties: desired,
      });
      expect(undone).toBe(true);
      expect(note).not.toHaveBeenCalled();
      return result;
    } finally {
      vi.useRealTimers();
    }
  };

  it('a revert whose tags the failed update undoes late sends them through the tag step again', async () => {
    environment('4f03c11f-9d97-47a7-bba3-d9a1dfcb99f5');
    assurance.mockImplementation(({ input }: Command) => {
      const next = new Map((model['Tags'] as Bag[]).map((tag) => [tag['Key'], tag['Value']]));
      for (const tag of (input['tags'] as Bag[]) ?? []) next.set(tag['key'], tag['value']);
      for (const key of (input['tagKeys'] as string[]) ?? []) next.delete(key);
      model['Tags'] = [...next].map(([Key, Value]) => ({ Key, Value }));
      return Promise.resolve({});
    });
    const untagged = { EnvironmentName: 'n', Description: 'old' };
    // Set outside the template: it stays, and does not keep the revert from being confirmed.
    const foreign = { Key: 'mine', Value: 'x' };
    model['Tags'] = [foreign];
    const result = await revertUndoneLate(env('old', '1'), untagged, ['Tags'], () => {
      model['Tags'] = [foreign];
    });
    expect(result.leftUnsettled).toBeUndefined();
    expect(assurance).toHaveBeenCalledTimes(2);
    expect(updates()).toEqual([]);
    expect(model['Tags']).toEqual([foreign, ...env('old', '1').Tags]);
  });

  it.each([
    ['another property', { Description: undefined }],
    ['the tags', { Tags: [{ Key: 'P', Value: '2' }] }],
  ])('a revert of both, of which %s is undone late, is sent through Cloud Control again', async (_, late) => {
    environment('bd1276f7-9d97-47a7-bba3-d9a1dfcb99f5');
    const failed = { EnvironmentName: 'n', Tags: [{ Key: 'P', Value: '2' }] };
    delete model['Description'];
    model['Tags'] = failed.Tags;
    const result = await revertUndoneLate(
      env('old', '1'),
      failed,
      ['Description', 'Tags'],
      () => Object.assign(model, late)
    );
    expect(result.leftUnsettled).toBeUndefined();
    expect(updates()).toHaveLength(2);
    expect(assurance).not.toHaveBeenCalled();
    expect(model).toMatchObject(env('old', '1'));
  });
});

it('returns the list it confirmed from an update of a target group (#8873)', async () => {
  const type = 'AWS::ElasticLoadBalancingV2::TargetGroup';
  const list = (level: string) => [{ Key: 'level', Value: level }];
  let clock = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => clock);
  provider.sleep = (ms: number) => {
    clock += ms;
    return Promise.resolve();
  };
  const properties = { Arn: {}, TargetGroupAttributes: {} };
  cfn.mockResolvedValue({
    Schema: JSON.stringify({ properties, primaryIdentifier: ['/properties/Arn'] }),
  });
  let level = 'info';
  cc.mockImplementation((command: Command) => {
    if (command.constructor.name === 'GetResourceCommand') {
      const TargetGroupAttributes = [...list(level), { Key: 'idle', Value: '60' }];
      const Properties = JSON.stringify({ Arn: 'tg', TargetGroupAttributes });
      return Promise.resolve({ ResourceDescription: { Identifier: 'tg', Properties } });
    }
    level = 'debug';
    const ProgressEvent = { OperationStatus: 'SUCCESS', Identifier: 'tg', RequestToken: 't' };
    return Promise.resolve({ ProgressEvent });
  });
  const name = 'TargetGroupAttributes';
  try {
    const result = await provider.update('R', 'tg', type, { [name]: list('debug') }, { [name]: list('info') }, {
      unsettledProperties: new Set([name]),
    });
    expect(updates()).toHaveLength(1);
    expect(result.leftUnsettled).toBeUndefined();
    expect(result.confirmedLists).toEqual([name]);
  } finally {
    vi.restoreAllMocks();
  }
});
