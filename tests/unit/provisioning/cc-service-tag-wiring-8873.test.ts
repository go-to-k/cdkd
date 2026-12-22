import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { fakeAttempts } from './fake-attempts.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { clearCreateOnlyPropertiesCache } from '../../../src/provisioning/create-only-properties.js';
import { clearReadOnlyPropertiesCache } from '../../../src/provisioning/read-only-properties.js';
import { clearWriteOnlyPropertiesCache } from '../../../src/provisioning/write-only-properties.js';

const { cc, cfn, broker } = vi.hoisted(() => ({ cc: vi.fn(), cfn: vi.fn(), broker: vi.fn() }));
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
