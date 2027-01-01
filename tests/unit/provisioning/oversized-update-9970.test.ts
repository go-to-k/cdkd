import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { fakeAttempts } from './fake-attempts.js';
import { applyPatch, type Op } from './_json-patch.js';
import { characterCount } from '../../../src/provisioning/cloud-control/compact-patch-ops.js';
import { MAX_PATCH_CHARACTERS } from '../../../src/provisioning/cloud-control/oversized-update.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { withResourceDeadline } from '../../../src/deployment/resource-deadline.js';
import { clearCreateOnlyPropertiesCache } from '../../../src/provisioning/create-only-properties.js';
import { clearReadOnlyPropertiesCache } from '../../../src/provisioning/read-only-properties.js';
import { clearWriteOnlyPropertiesCache } from '../../../src/provisioning/write-only-properties.js';

const { cc, cfn, service } = vi.hoisted(() => ({ cc: vi.fn(), cfn: vi.fn(), service: vi.fn() }));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: cc, config: { region: () => Promise.resolve('eu-west-1') } },
    cloudFormation: { send: cfn },
  }),
}));
const fake = vi.hoisted(() => (attemptsOf: () => ReturnType<typeof fakeAttempts>) =>
  class {
    private readonly attempts = attemptsOf();
    middlewareStack = this.attempts.middlewareStack;
    constructor(readonly config: { region: unknown }) {}
    send = (command: unknown) =>
      this.attempts.attempt(async () => {
        if (this.config.region !== 'eu-west-1') throw new Error('wrong region');
        return service(command);
      });
    destroy = () => undefined;
  }
);
vi.mock('@aws-sdk/client-cloudwatch', async (original) => ({
  ...(await original<object>()),
  CloudWatchClient: fake(() => fakeAttempts()),
}));
vi.mock('@aws-sdk/client-network-firewall', async (original) => ({
  ...(await original<object>()),
  NetworkFirewallClient: fake(() => fakeAttempts()),
}));
vi.mock('@aws-sdk/client-wafv2', async (original) => ({
  ...(await original<object>()),
  WAFV2Client: fake(() => fakeAttempts()),
}));

type Bag = Record<string, unknown>;
type Command = { constructor: { name: string }; input: Bag };
type Context = NonNullable<Parameters<CloudControlProvider['update']>[5]>;
const DASHBOARD = 'AWS::CloudWatch::Dashboard';
const RULES = 'AWS::NetworkFirewall::RuleGroup';
const IPS = 'AWS::WAFv2::IPSet';
const IDS: Record<string, string> = {
  [DASHBOARD]: 'board',
  [RULES]: 'arn:aws:network-firewall:eu-west-1:account:stateful-rulegroup/rules',
  [IPS]: 'ips|id-1|REGIONAL',
};
const long = (text: string) => text.repeat(Math.ceil(300_000 / text.length));
const tags = (Value: string) => [{ Key: 'P', Value }];
const addresses = (from: number) =>
  Array.from(
    { length: 7000 },
    (_, i) => `2001:0db8:0000:0000:0000:0000:0000:${(from + i).toString(16).padStart(4, '0')}/128`
  );

let model: Bag;
let refused: Error | undefined;
const name = (command: Command) => command.constructor.name.replace('Command', '');
const patches = () =>
  cc.mock.calls
    .filter(([c]) => name(c as Command) === 'UpdateResource')
    .map(([c]) => (c as Command).input['PatchDocument'] as string);
const calls = () => service.mock.calls.map(([c]) => [name(c as Command), (c as Command).input]);

beforeEach(() => {
  clearCreateOnlyPropertiesCache();
  clearReadOnlyPropertiesCache();
  clearWriteOnlyPropertiesCache();
  refused = undefined;
  cfn.mockResolvedValue({ Schema: '{}' });
  cc.mockImplementation(async (command: Command) => {
    const Properties = (): string => JSON.stringify(model);
    switch (name(command)) {
      case 'GetResource':
        return { ResourceDescription: { Identifier: 'id', Properties: Properties() } };
      case 'UpdateResource': {
        const document = command.input['PatchDocument'] as string;
        if ([...document].length > 262_144) {
          const message =
            "1 validation error detected: Value at 'patchDocument' failed to satisfy constraint: Member must have length less than or equal to 262144";
          throw Object.assign(new Error(message), { name: 'ValidationException' });
        }
        model = applyPatch(model, JSON.parse(document) as Op[]) as Bag;
        return { ProgressEvent: { RequestToken: 'token' } };
      }
      default:
        return { ProgressEvent: { OperationStatus: 'SUCCESS', ResourceModel: Properties() } };
    }
  });
  service.mockImplementation(async ({ constructor, input }: Command) => {
    switch (constructor.name) {
      case 'DescribeRuleGroupCommand':
        return {
          UpdateToken: 'lock',
          RuleGroupResponse: {
            Description: 'held',
            EncryptionConfiguration: { Type: 'CUSTOMER_KMS', KeyId: 'key' },
            SourceMetadata: { SourceArn: 'source' },
            SummaryConfiguration: { RuleOptions: ['SID'] },
          },
        };
      case 'GetIPSetCommand':
        return { LockToken: 'lock', IPSet: { Description: 'held' } };
    }
    if (refused) throw refused;
    for (const key of ['DashboardBody', 'RuleGroup', 'Addresses'])
      if (key in input) model[key] = input[key];
    return {};
  });
});

function update(type: string, desired: Bag, previous: Bag, context: Partial<Context> = {}, undeclared: Bag = {}) {
  model = structuredClone({ ...previous, ...undeclared });
  return new CloudControlProvider().update(
    'R',
    IDS[type] ?? 'id',
    type,
    desired,
    previous,
    context as Context
  );
}

describe('an update longer than Cloud Control takes (#9970)', () => {
  const body = (text: string) => ({ DashboardBody: long(text) });
  const rules = (text: string, extra: Bag = {}) => ({ RuleGroup: { RulesSource: { RulesString: long(text), ...extra } } });
  it('counts characters as Cloud Control does', () => {
    expect(characterCount('😀'.repeat(MAX_PATCH_CHARACTERS))).toBe(MAX_PATCH_CHARACTERS);
    expect(characterCount('a'.repeat(MAX_PATCH_CHARACTERS + 1))).toBe(MAX_PATCH_CHARACTERS + 1);
  });

  it('leaves a patch that fits as it is, without a read', async () => {
    const Addresses = ['192.0.2.1/32'];
    await update(IPS, { Addresses, Description: 'b' }, { Addresses, Description: 'a' });
    expect(JSON.parse(patches()[0]!)).toEqual([{ op: 'add', path: '/Description', value: 'b' }]);
    const sent = cc.mock.calls.map(([c]) => name(c as Command));
    // An update reads the model once itself; the length check adds no read.
    expect(sent.slice(0, sent.indexOf('UpdateResource')).filter((c) => c === 'GetResource').length).toBeLessThanOrEqual(1);
    expect(calls()).toEqual([]);
  });

  it('sends the changed entries of a long list', async () => {
    const before = addresses(0);
    const Addresses = addresses(3);
    // AWS keeps no order.
    model = {};
    const result = await update(IPS, { Addresses }, { Addresses: [...before].reverse() });
    expect(patches()).toHaveLength(1);
    expect((JSON.parse(patches()[0]!) as Op[]).map(({ op }) => op).sort()).toEqual([
      ...Array<string>(3).fill('add'),
      ...Array<string>(3).fill('remove'),
      ...Array<string>(3).fill('test'),
    ]);
    expect([...(model['Addresses'] as string[])].sort()).toEqual([...Addresses].sort());
    expect(calls()).toEqual([]);
    expect(result.wasReplaced).toBe(false);
  });

  it('sends a whole new IP list to WAF, and the rest to Cloud Control', async () => {
    const Addresses = addresses(20_000);
    await update(
      IPS,
      { Addresses, Description: 'new' },
      { Addresses: addresses(0), Description: 'held' }
    );
    expect(calls()).toEqual([
      ['GetIPSet', { Name: 'ips', Id: 'id-1', Scope: 'REGIONAL' }],
      [
        'UpdateIPSet',
        {
          ...{ Name: 'ips', Id: 'id-1', Scope: 'REGIONAL', LockToken: 'lock' },
          ...{ Addresses, Description: 'held' },
        },
      ],
    ]);
    expect(patches().map((p) => JSON.parse(p))).toEqual([
      [{ op: 'add', path: '/Description', value: 'new' }],
    ]);
  });

  it('sends a long dashboard to CloudWatch alone when nothing else changes', async () => {
    const markUnsettled = vi.fn();
    const noteRequest = vi.fn();
    const DashboardBody = long('{"b":1}');
    const result = await update(
      DASHBOARD,
      { DashboardBody },
      // Cloud Control's read of a dashboard without tags, which every patch then removes.
      { DashboardBody: long('{"a":1}') },
      { markUnsettled, noteRequest },
      { Tags: [] }
    );
    expect(calls()).toEqual([['PutDashboard', { DashboardName: 'board', DashboardBody }]]);
    expect(patches()).toEqual([]);
    expect(model['DashboardBody']).toBe(DashboardBody);
    expect(result.sentTopLevelKeys).toEqual(['DashboardBody']);
    expect(result.leftUnsettled).toBeUndefined();
    expect(markUnsettled.mock.calls).toEqual([['DashboardBody']]);
    expect(noteRequest).toHaveBeenCalledTimes(1);
    await expect(noteRequest.mock.calls[0]![0]).resolves.toBe(true);
  });

  it.each([
    ['DescribeRuleGroupCommand', RULES, rules('b'), rules('a')],
    ['GetIPSetCommand', IPS, { Addresses: addresses(20_000) }, { Addresses: addresses(0) }],
  ])('marks nothing when %s fails before the write', async (read, type, desired, previous) => {
    const markUnsettled = vi.fn();
    const noteRequest = vi.fn();
    const answer = service.getMockImplementation()!;
    service.mockImplementation((command: Command) =>
      command.constructor.name === read
        ? Promise.reject(Object.assign(new Error('down'), { $metadata: { httpStatusCode: 500 } }))
        : answer(command)
    );
    await expect(update(type, desired, previous, { markUnsettled, noteRequest })).rejects.toThrow('down');
    expect(markUnsettled).not.toHaveBeenCalled();
    expect(noteRequest).not.toHaveBeenCalled();
    expect(patches()).toEqual([]);
  });

  it('sends nothing more once the deadline passed during its read', async () => {
    const lists = [{ Addresses: addresses(3) }, { Addresses: addresses(0) }] as const;
    await update(IPS, ...lists);
    const before = cc.mock.calls.findIndex(([c]) => name(c as Command) === 'UpdateResource');
    cc.mockClear();
    const answer = cc.getMockImplementation()!;
    cc.mockImplementation(async (command: Command) => {
      // The read just before the patch.
      if (cc.mock.calls.length === before) await new Promise((r) => setTimeout(r, 900));
      return answer(command);
    });
    let inner: Promise<unknown> | undefined;
    await withResourceDeadline(() => (inner = update(IPS, ...lists)), {
      warnAfterMs: 400,
      timeoutMs: 600,
      onTimeout: () => new Error('timed out'),
    }).catch(() => undefined);
    await expect(inner).rejects.toThrow();
    expect(cc.mock.calls).toHaveLength(before);
    expect(name(cc.mock.calls.at(-1)![0] as Command)).toBe('GetResource');
  });

  it('removes real tags beside a long dashboard', async () => {
    await update(
      DASHBOARD,
      { DashboardBody: long('b') },
      { DashboardBody: long('a'), Tags: tags('a') }
    );
    expect(model).toEqual({ DashboardBody: long('b') });
    expect(patches().map((p) => JSON.parse(p))).toEqual([[{ op: 'remove', path: '/Tags' }]]);
  });

  it('counts the characters, not the UTF-16 units, of an update', async () => {
    const DashboardBody = '😀'.repeat(200_000);
    await update(DASHBOARD, { DashboardBody }, { DashboardBody: 'a' });
    expect(calls()).toEqual([]);
    expect(model).toEqual({ DashboardBody });
  });

  it('sends nothing but an empty patch when AWS already holds the list', async () => {
    await update(
      IPS,
      { Addresses: addresses(0) },
      { Addresses: addresses(20_000) },
      {},
      { Addresses: addresses(0).reverse() }
    );
    expect(patches()).toEqual(['[]']);
    expect(calls()).toEqual([]);
  });

  it('sends every member of a rule group that the call takes', async () => {
    const RuleGroup = {
      RuleVariables: { PortSets: { WEB: { Definition: ['443'] } } },
      ReferenceSets: { IPSetReferences: { LIST: { ReferenceArn: 'arn' } } },
      RulesSource: {
        StatefulRules: [
          {
            Action: 'PASS',
            Header: {
              ...{ Protocol: 'TCP', Source: 'ANY', SourcePort: 'ANY', Direction: 'ANY' },
              ...{ Destination: 'ANY', DestinationPort: 'ANY' },
            },
            RuleOptions: [{ Keyword: 'msg', Settings: [long('b')] }],
          },
        ],
        RulesSourceList: {
          ...{ Targets: ['a.test'], TargetTypes: ['HTTP_HOST'], GeneratedRulesType: 'DENYLIST' },
        },
      },
    };
    await update(RULES, { RuleGroup }, { RuleGroup: { RulesSource: { RulesString: long('a') } } });
    expect(calls()[1]![1]).toMatchObject({ RuleGroup });
  });

  it('keeps what the rule group call would reset, and tags through Cloud Control', async () => {
    const group = (text: string) => ({
      RuleVariables: { IPSets: { HOME: { Definition: ['10.0.0.0/8'] } } },
      RulesSource: { RulesString: long(text) },
      StatefulRuleOptions: { RuleOrder: 'STRICT_ORDER' },
    });
    await update(
      RULES,
      { RuleGroup: group('pass b\n'), Tags: tags('b') },
      { RuleGroup: group('pass a\n'), Tags: tags('a') }
    );
    expect(calls()[1]).toEqual([
      'UpdateRuleGroup',
      {
        UpdateToken: 'lock',
        RuleGroupArn: IDS[RULES],
        RuleGroup: group('pass b\n'),
        Description: 'held',
        EncryptionConfiguration: { Type: 'CUSTOMER_KMS', KeyId: 'key' },
        SourceMetadata: { SourceArn: 'source' },
        SummaryConfiguration: { RuleOptions: ['SID'] },
      },
    ]);
    expect(model).toEqual({ RuleGroup: group('pass b\n'), Tags: tags('b') });
  });

  it.each<[string, string, Bag, Bag, Partial<Context>, RegExp]>([
    ['no call for the type', 'AWS::Connect::ContactFlow', { Content: long('b') }, { Content: long('a') }, {}, /Most of it is Content/],
    ['a member the SDK may drop', RULES, rules('b', { New: 1 }), rules('a'), {}, /Most of it is RuleGroup/],
    ['a masked recorded value', IPS, { Addresses: [long('b'), '***'] }, { Addresses: [long('a')] }, { desiredFromAwsReadback: true }, /only a masked or unresolved value/],
    ['a masked member in a rollback', RULES, rules('b', { RulesSourceList: { Targets: ['***'] } }), rules('a'), { replayingState: true }, /only a masked or unresolved value/],
    ['an unresolved value in a rollback', DASHBOARD, body('b {{resolve:secretsmanager:s}}'), body('a'), { replayingState: true }, /only a masked or unresolved value/],
  ])('changes nothing and names the limit: %s', async (_, type, desired, previous, context, why) => {
    const failure = await update(type, desired, previous, context).then(
      () => new Error('no failure'),
      (error: Error) => error
    );
    expect(failure.message).toMatch(/takes at most 262144 characters in one update, and this one has 3/);
    expect(failure.message).toMatch(why);
    expect(failure.message).toContain('cdkd did not send it');
    expect(patches()).toEqual([]);
    expect(calls()).toEqual([]);
  });

  it.each<[string, Partial<Context>]>([
    ['***', {}],
    ['***', { replayingState: true }],
    ['{{resolve:secretsmanager:s}}', {}],
  ])('sends a text that holds `%s` itself: %j', async (text, context) => {
    await update(DASHBOARD, body(`## a\n${text}\n`), body('a'), context);
    expect(calls()).toHaveLength(1);
  });

  it('does not write a dashboard it cannot read', async () => {
    const answer = cc.getMockImplementation()!;
    cc.mockImplementation((command: Command) =>
      name(command) === 'GetResource'
        ? Promise.reject(Object.assign(new Error('gone'), { name: 'ResourceNotFoundException' }))
        : answer(command)
    );
    await expect(update(DASHBOARD, body('b'), body('a'))).rejects.toThrow(/could not read the resource to shorten it \(.+\)/);
    expect(calls()).toEqual([]);
  });

  it.each([
    ['a refusal', 400, []],
    ['a server error', 500, [['DashboardBody']]],
  ])('marks the property unsettled only if it can have changed: %s', async (_, status, marks) => {
    refused = Object.assign(new Error('refused'), { $metadata: { httpStatusCode: status } });
    const markUnsettled = vi.fn();
    await expect(update(DASHBOARD, body('b'), body('a'), { markUnsettled })).rejects.toThrow(
      'refused'
    );
    expect(markUnsettled.mock.calls).toEqual(marks);
    expect(patches()).toEqual([]);
  });
});
