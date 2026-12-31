import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { UpdateCredentialProviderRequest$ } from '@aws-sdk/client-credentialbroker-control';
import { fakeAttempts } from './fake-attempts.js';
import { CC_TOP_LEVEL_REMOVALS } from '../../../src/provisioning/cc-top-level-removals.js';
import {
  PROVIDER_CONFIGURATION_LISTS,
  PROVIDER_CONFIGURATION_MEMBERS,
  SERVICE_UPDATES,
} from '../../../src/provisioning/cloud-control/service-api-update-types.js';
import { planServiceUpdate } from '../../../src/provisioning/cloud-control/service-api-update.js';
import { SERVICE_TAG_TYPES } from '../../../src/provisioning/cloud-control/service-tag-types.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { clearCreateOnlyPropertiesCache } from '../../../src/provisioning/create-only-properties.js';
import { clearReadOnlyPropertiesCache } from '../../../src/provisioning/read-only-properties.js';
import { setResolvedResourceTimeouts } from '../../../src/provisioning/resource-timeout-registry.js';
import { TOP_LEVEL_PROPERTIES } from '../../../src/provisioning/top-level-required.generated.js';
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
vi.mock('@aws-sdk/client-acm', async (original) => ({
  ...(await original<object>()),
  ACMClient: fake(() => fakeAttempts()),
}));
vi.mock('@aws-sdk/client-credentialbroker-control', async (original) => ({
  ...(await original<object>()),
  CredentialBrokerControlClient: fake(() => fakeAttempts()),
}));
vi.mock('@aws-sdk/client-rtbfabric', async (original) => ({
  ...(await original<object>()),
  RTBFabricClient: fake(() => fakeAttempts()),
}));
vi.mock('@aws-sdk/client-supplychain', async (original) => ({
  ...(await original<object>()),
  SupplyChainClient: fake(() => fakeAttempts()),
}));

type Bag = Record<string, unknown>;
type Command = { constructor: { name: string }; input: Bag };
type Context = NonNullable<Parameters<CloudControlProvider['update']>[5]>;
const ENDPOINT = 'AWS::CertificateManager::AcmeEndpoint';
const PROVIDER = 'AWS::CredentialBroker::CredentialProvider';
const DATASET = 'AWS::SCN::Dataset';
const LINK = 'AWS::RTBFabric::Link';
const POOL = 'arn:aws:credentialbroker:eu-west-1:account:credentialproviderpool/pool1';
const ARNS: Record<string, string> = {
  [ENDPOINT]: 'arn:aws:acm:eu-west-1:account:acme-endpoint/1',
  [PROVIDER]: `${POOL}/credentialprovider/one`,
  [DATASET]: 'arn:aws:scn:eu-west-1:account:instance/i-1/namespaces/ns/datasets/ds',
  [LINK]: 'arn:aws:rtbfabric:eu-west-1:account:gateway/rtb-gw-1/link/link-1',
};
const REFUSALS: Record<string, string> = {
  [ENDPOINT]: '#: required key [CertificateAuthority] not found',
  [PROVIDER]: '#: required key [ProviderConfigurationInput] not found',
  [DATASET]: '#/Schema/PrimaryKeys: expected minimum item count: 1, found: 0',
  [LINK]: '#/LinkAttributes/ResponderErrorMasking: expected minimum item count: 1, found: 0',
};
const SCHEMAS: Record<string, Bag> = {
  [ENDPOINT]: { createOnlyProperties: ['/properties/AuthorizationBehavior'] },
  [PROVIDER]: {
    writeOnlyProperties: ['/properties/ProviderConfigurationInput'],
    readOnlyProperties: ['/properties/Status'],
    createOnlyProperties: ['/properties/CredentialProviderPoolIdentifier'],
  },
  [DATASET]: { createOnlyProperties: ['/properties/Name', '/properties/Schema'] },
  [LINK]: {
    writeOnlyProperties: ['/properties/HttpResponderAllowed', '/properties/ModuleConfigurationList'],
  },
};
const rates = (ErrorLog: number) => ({
  ApplicationLogs: { LinkApplicationLogSampling: { ErrorLog, FilterLog: 0 } },
});
const wireRates = (errorLog: number) => ({ applicationLogs: { sampling: { errorLog, filterLog: 0 } } });
const tag = (Value: string) => [{ Key: 'P', Value }];
const limit = (...AllowedKeyAlgorithms: string[]) => ({
  PublicCertificateAuthority: AllowedKeyAlgorithms.length ? { AllowedKeyAlgorithms } : {},
});
const key = (ApiKey: string) => ({ ApiKeyConfiguration: { ApiKeySecretInput: { ApiKey } } });
const wireKey = (apiKey: string) => ({ apiKeyConfiguration: { apiKeySecretInput: { apiKey } } });

let type: string;
let model: Bag;
/** The key AWS holds, which no read shows. */
let heldKey: unknown;
let heldModules: unknown;
/** What the provider's update answers, when not the status a read shows. */
let answered: string | undefined;
let provider: CloudControlProvider;
let fault: { kind: string; status?: number; applied: boolean } | undefined;

const sent = () =>
  service.mock.calls.filter(([c]) => (c as Command).constructor.name !== 'GetLinkCommand').map(([c]) => [
    (c as Command).constructor.name.replace('Command', ''),
    (c as Command).input,
  ]);

/** Each service as measured: it changes only the members it is sent. */
function apply({ constructor, input }: Command): void {
  switch (constructor.name) {
    case 'UpdateAcmeEndpointCommand': {
      if (input['Contact'] !== undefined) model['Contact'] = input['Contact'];
      const authority = input['CertificateAuthority'] as Bag | undefined;
      const allowed = (authority?.['PublicCertificateAuthority'] as Bag | undefined)?.['AllowedKeyAlgorithms'];
      // An emptied limit is kept.
      if (allowed !== undefined) model['CertificateAuthority'] = authority;
      return;
    }
    case 'UpdateCredentialProviderCommand':
      if (input['name'] !== undefined) model['Name'] = input['name'];
      heldKey = input['providerConfigurationInput'] ?? heldKey;
      return;
    case 'UpdateDataLakeDatasetCommand':
      model['Description'] = input['description'];
      return;
    case 'GetLinkCommand':
      return;
    case 'UpdateLinkCommand':
      model['LinkLogSettings'] = rates((input['logSettings'] as ReturnType<typeof wireRates>).applicationLogs.sampling.errorLog);
      return;
    case 'UpdateLinkModuleFlowCommand':
      heldModules = input['modules'];
      return;
  }
  const next = new Map(((model['Tags'] as Bag[]) ?? []).map((t) => [t['Key'], t['Value']]));
  const add = input['Tags'] ?? input['tags'] ?? {};
  const pairs = Array.isArray(add)
    ? (add as Bag[]).map((t) => [t['Key'], t['Value']] as const)
    : Object.entries(add);
  for (const [name, value] of pairs) next.set(name, value);
  for (const name of (input['TagKeys'] ?? input['tagKeys'] ?? []) as string[]) next.delete(name);
  model['Tags'] = [...next].map(([Key, Value]) => ({ Key, Value }));
}

function use(resourceType: string, live: Bag = {}): void {
  type = resourceType;
  model = { Arn: ARNS[type], ...(type === PROVIDER && { Status: 'READY' }), ...live };
  const names = [...TOP_LEVEL_PROPERTIES.get(type)!, 'Arn'];
  cfn.mockResolvedValue({
    Schema: JSON.stringify({
      properties: Object.fromEntries(names.map((name) => [name, {}])),
      primaryIdentifier: ['/properties/Arn'],
      ...SCHEMAS[type],
    }),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
  clearCreateOnlyPropertiesCache();
  clearReadOnlyPropertiesCache();
  clearWriteOnlyPropertiesCache();
  fault = undefined;
  heldKey = undefined;
  heldModules = undefined;
  answered = undefined;
  setResolvedResourceTimeouts(undefined);
  cc.mockImplementation((command: Command) => {
    if (command.constructor.name === 'GetResourceCommand') {
      const Properties = JSON.stringify(model);
      return Promise.resolve({ ResourceDescription: { Identifier: ARNS[type], Properties } });
    }
    const message = `Model validation failed (${REFUSALS[type]})`;
    return Promise.reject(Object.assign(new Error(message), { name: 'ValidationException' }));
  });
  service.mockImplementation((command: Command) => {
    const failing = fault !== undefined && command.constructor.name === `${fault.kind}Command`;
    if (!failing || fault!.applied) apply(command);
    if (!failing) {
      if (command.constructor.name === 'GetLinkCommand') {
        const held = model['LinkLogSettings'] as ReturnType<typeof rates> | undefined;
        const logSettings = wireRates(held?.ApplicationLogs.LinkApplicationLogSampling.ErrorLog ?? 0);
        return Promise.resolve({ status: 'ACTIVE', logSettings, flowModules: heldModules });
      }
      const update = command.constructor.name === 'UpdateCredentialProviderCommand';
      return Promise.resolve(update ? { status: answered ?? model['Status'] } : {});
    }
    const $metadata = { httpStatusCode: fault!.status };
    return Promise.reject(Object.assign(new Error(`${fault!.kind} failed`), { $metadata }));
  });
  provider = new CloudControlProvider();
  provider.sleep = () => Promise.resolve();
});

const update = (desired: Bag, previous: Bag, context?: Context) =>
  provider.update('R', ARNS[type]!, type, desired, previous, context);
/** The confirmation of an unsettled property waits by the clock. */
const fakeClock = () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  provider.sleep = (ms) => {
    vi.setSystemTime(Date.now() + ms);
    return Promise.resolve();
  };
};
const IDS: Record<string, Bag> = {
  [ENDPOINT]: { AcmeEndpointArn: ARNS[ENDPOINT] },
  [PROVIDER]: {
    credentialProviderPoolIdentifier: POOL,
    credentialProviderIdentifier: ARNS[PROVIDER],
  },
  [DATASET]: { instanceId: 'i-1', namespace: 'ns', name: 'ds' },
  [LINK]: { gatewayId: 'rtb-gw-1', linkId: 'link-1' },
};

describe('every property the types can update (#8934)', () => {
  const FIXED: Record<string, readonly string[]> = {
    [ENDPOINT]: ['AcmeEndpointArn', 'AuthorizationBehavior', 'CertificateTags', 'EndpointUrl'],
    [PROVIDER]: [
      ...['CreatedAt', 'CredentialProviderArn', 'CredentialProviderIdentifier', 'ProviderType'],
      ...['CredentialProviderPoolIdentifier', 'ProviderConfiguration', 'Status', 'UpdatedAt'],
    ],
    [DATASET]: [
      ...['Arn', 'CreatedTime', 'InstanceId', 'LastModifiedTime', 'Name', 'Namespace'],
      ...['PartitionSpec', 'Schema'],
    ],
    // RTB Fabric has no call that changes the first four.
    [LINK]: [
      ...['GatewayId', 'HttpResponderAllowed', 'LinkAttributes', 'PeerGatewayId'],
      ...['Arn', 'CreatedTimestamp', 'LinkDirection', 'LinkId', 'LinkStatus', 'UpdatedTimestamp'],
    ],
  };

  it.each(Object.keys(FIXED))('%s: the table covers each', (name) => {
    const updatable = TOP_LEVEL_PROPERTIES.get(name)!.filter(
      (property) => property !== 'Tags' && !FIXED[name]!.includes(property)
    );
    expect([...SERVICE_UPDATES.get(name)!.fields.keys()].sort()).toEqual([...updatable].sort());
  });

  it('leaves out only the types with no other property to update by the service', () => {
    // Cloud Control applies the rest of the update of a type without a refusal.
    const without = [...SERVICE_TAG_TYPES]
      .filter(([name, { refusal }]) => refusal !== undefined && !SERVICE_UPDATES.has(name))
      .map(([name]) => name);
    expect(without).toEqual([
      'AWS::CleanRoomsML::ConfiguredModelAlgorithmAssociation',
      // AutoEnableMembers needs an AWS Organization, where Cloud Control can update the graph.
      'AWS::Detective::Graph',
      'AWS::RTBFabric::InboundExternalLink',
      'AWS::RTBFabric::OutboundExternalLink',
    ]);
    for (const name of SERVICE_UPDATES.keys()) expect(SERVICE_TAG_TYPES.has(name)).toBe(true);
  });

  it('ends each removal as measured', () => {
    const verdict = (name: string, property: string) => CC_TOP_LEVEL_REMOVALS.get(name)![property]?.verdict;
    expect(verdict(ENDPOINT, 'Contact')).toBe('kept-cfn-parity');
    expect(verdict(DATASET, 'Description')).toBe('refuse-cfn-fails');
    for (const name of [ENDPOINT, PROVIDER, DATASET, LINK]) expect(verdict(name, 'Tags')).toBe('reset');
    for (const [name, { fields }] of SERVICE_UPDATES) {
      const rows = CC_TOP_LEVEL_REMOVALS.get(name)!;
      for (const [property, field] of fields) {
        const verdict = rows[property]?.verdict;
        if (verdict === 'kept-cfn-parity') {
          expect([property, field.cleared, field.removalFails]).toEqual([property, undefined, undefined]);
        }
        if (verdict === 'refuse-cfn-fails') expect(field.removalFails).toBe(true);
      }
    }
  });

  const cases: ReadonlyArray<[string, string, unknown, unknown, Bag]> = [
    [ENDPOINT, 'Contact', 'REQUIRED', 'NOT_REQUIRED', { Contact: 'NOT_REQUIRED' }],
    [
      ENDPOINT,
      'CertificateAuthority',
      limit(),
      limit('RSA_2048', 'EC_prime256v1'),
      { CertificateAuthority: limit('RSA_2048', 'EC_prime256v1') },
    ],
    [PROVIDER, 'Name', 'old', 'new', { name: 'new' }],
    [PROVIDER, 'ProviderConfigurationInput', key('one'), key('two'), { providerConfigurationInput: wireKey('two') }],
    [DATASET, 'Description', 'old', 'new', { description: 'new' }],
    [LINK, 'LinkLogSettings', rates(1), rates(2), { logSettings: wireRates(2) }],
    [LINK, 'ModuleConfigurationList', [{ Name: 'a' }], [{ Name: 'b' }], { modules: [{ name: 'b' }] }],
  ];

  /** Write-only, so no Cloud Control read shows them. */
  const UNREAD = ['ProviderConfigurationInput', 'ModuleConfigurationList'];

  it('tests each of them', () => {
    const own = [...SERVICE_UPDATES].filter(([name]) => name !== 'AWS::Assurance::Environment');
    expect(cases.map(([name, property]) => `${name} ${property}`)).toEqual(
      own.flatMap(([name, { fields }]) => [...fields.keys()].map((p) => `${name} ${p}`)).sort(
        (a, b) => cases.findIndex(([n, p]) => a === `${n} ${p}`) - cases.findIndex(([n, p]) => b === `${n} ${p}`)
      )
    );
  });

  it.each(cases)('%s %s: alone, and beside a tag', async (name, property, old, next, wire) => {
    use(name, { Tags: tag('1'), ...(!UNREAD.includes(property) && { [property]: old }) });
    const command = {
      [ENDPOINT]: 'UpdateAcmeEndpoint',
      [PROVIDER]: 'UpdateCredentialProvider',
      [DATASET]: 'UpdateDataLakeDataset',
      [LINK]: property === 'LinkLogSettings' ? 'UpdateLink' : 'UpdateLinkModuleFlow',
    }[name];
    const result = await update({ [property]: next, Tags: tag('1') }, { [property]: old, Tags: tag('1') });
    expect(sent()).toEqual([[command, { ...IDS[name], ...wire }]]);
    expect(result).toMatchObject({ wasReplaced: false, sentTopLevelKeys: [property] });
    expect(result.leftUnsettled).toBeUndefined();
    expect(result.sentNothing).toBeUndefined();
    service.mockClear();
    await update({ [property]: old, Tags: tag('2') }, { [property]: next, Tags: tag('1') });
    expect(sent().map(([kind]) => kind)).toEqual([command, 'TagResource']);
    expect(model['Tags']).toEqual(tag('2'));
  });
});

describe('an ACME endpoint (#8934)', () => {
  it('confirms a dropped algorithm limit, which AWS keeps', async () => {
    use(ENDPOINT, { CertificateAuthority: limit('RSA_2048') });
    const result = await update(
      { CertificateAuthority: limit() },
      { CertificateAuthority: limit('RSA_2048') }
    );
    expect(result.leftUnsettled).toBeUndefined();
    expect(model['CertificateAuthority']).toEqual(limit('RSA_2048'));
  });

  it('takes the algorithms in any order, and no other set', () => {
    const { shows } = SERVICE_UPDATES.get(ENDPOINT)!;
    const wanted = limit('a', 'b');
    expect(shows('CertificateAuthority', wanted, limit('b', 'a'))).toBe(true);
    expect(shows('CertificateAuthority', wanted, limit('a'))).toBe(false);
    expect(shows('CertificateAuthority', wanted, undefined)).toBe(false);
  });

  it.each([
    [{ PrivateCertificateAuthority: {} }],
    [{ PublicCertificateAuthority: { AllowedKeyAlgorithms: ['a'], New: 1 } }],
    ['text'],
  ])('keeps the refusal for the authority %j, which the call may not hold', async (value) => {
    use(ENDPOINT);
    await expect(
      update({ CertificateAuthority: value, Contact: 'REQUIRED' }, { CertificateAuthority: limit() })
    ).rejects.toThrow('cdkd can change its Tags, CertificateAuthority (but not remove it), Contact, in an update');
    expect(service).not.toHaveBeenCalled();
  });
});

describe('a dataset (#8934)', () => {
  it('keeps the refusal of a removed description, which CloudFormation cannot remove either', async () => {
    use(DATASET, { Description: 'old', Tags: tag('1') });
    await expect(
      update({ Tags: tag('2') }, { Description: 'old', Tags: tag('1') })
    ).rejects.toThrow('did not change the resource');
    expect(service).not.toHaveBeenCalled();
  });
});

describe('the secret of a credential provider (#8934)', () => {
  const REFERENCE = '{{resolve:secretsmanager:s}}';
  const maskSecrets = (text: string) => text.replaceAll('hunter22', REFERENCE);
  const bag = (Name: string, input: unknown, Tags = tag('1')) => ({
    ...{ Name, ProviderConfigurationInput: input, Tags },
  });

  it('goes with a rename, as with every update of a write-only property', async () => {
    use(PROVIDER, { Name: 'old', Tags: tag('1') });
    const context = { maskSecrets, changedProperties: new Set(['Name']) };
    await update(bag('new', key('hunter22')), bag('old', key(REFERENCE)), context);
    expect(sent()).toEqual([
      [
        'UpdateCredentialProvider',
        { ...IDS[PROVIDER], name: 'new', providerConfigurationInput: wireKey('hunter22') },
      ],
    ]);
  });

  it('stays out of a tag change', async () => {
    use(PROVIDER, { Name: 'n', Tags: tag('1') });
    const context = { maskSecrets, changedProperties: new Set(['Tags']) };
    await update(bag('n', key('hunter22'), tag('2')), bag('n', key(REFERENCE)), context);
    expect(sent().map(([kind]) => kind)).toEqual(['TagResource']);
  });

  it.each([['***'], [REFERENCE], [`Bearer ${REFERENCE}`]])(
    'is refused while cdkd holds only %s, before any call and without naming it',
    async (value) => {
      use(PROVIDER, { Name: 'old', Tags: tag('1') });
      const markUnsettled = vi.fn();
      const failed = update(bag('new', key(value), tag('2')), bag('old', key('v')), { markUnsettled });
      await expect(failed).rejects.toThrow(
        'only a masked or unresolved value for ProviderConfigurationInput, so nothing was changed'
      );
      expect(service).not.toHaveBeenCalled();
      expect(cc.mock.calls.map(([c]) => (c as Command).constructor.name)).not.toContain('UpdateResourceCommand');
      expect(markUnsettled).not.toHaveBeenCalled();
    }
  );

  it('is left out where a revert has no value for it', async () => {
    use(PROVIDER, { Name: 'drifted' });
    const context = { desiredFromAwsReadback: true } as Context;
    await update({ Name: 'n' }, { Name: 'drifted' }, context);
    expect(sent()).toEqual([['UpdateCredentialProvider', { ...IDS[PROVIDER], name: 'n' }]]);
  });

  it('comes back in a rollback after the tags failed, and in the deploy after that', async () => {
    use(PROVIDER, { Name: 'n', Tags: tag('1') });
    heldKey = wireKey('one');
    fault = { kind: 'TagResource', status: 403, applied: false };
    const marks = new Set<string>();
    const context = { markUnsettled: (name: string) => void marks.add(name) };
    await expect(update(bag('n', key('two'), tag('2')), bag('n', key('one')), context)).rejects.toThrow(
      'TagResource failed'
    );
    expect(heldKey).toEqual(wireKey('two'));
    expect([...marks].sort()).toEqual(['ProviderConfigurationInput', 'Tags']);

    fault = undefined;
    fakeClock();
    // A deploy that asks for the recorded key again, with another tag, must not take it for held.
    const previous: Bag = bag('n', key('one'));
    delete previous['ProviderConfigurationInput'];
    const result = await update(bag('n', key('one'), tag('3')), previous, {
      unsettledProperties: marks,
      changedProperties: marks,
    });
    expect(heldKey).toEqual(wireKey('one'));
    expect(result.leftUnsettled).toBeUndefined();
    expect(model['Tags']).toEqual(tag('3'));

    service.mockClear();
    heldKey = wireKey('two');
    await update(bag('n', key('one')), previous, { unsettledProperties: marks, replayingState: true });
    expect(heldKey).toEqual(wireKey('one'));
    expect(model['Tags']).toEqual(tag('1'));
  });

  it.each<[string, Bag, string[]]>([
    ['refused', { status: 400, applied: false }, []],
    ['lost', { applied: true }, ['Name', 'ProviderConfigurationInput']],
  ])('an update that was %s marks what it may have changed', async (_, how, marked) => {
    use(PROVIDER, { Name: 'old' });
    fault = { kind: 'UpdateCredentialProvider', ...how } as typeof fault;
    const marks = new Set<string>();
    const context = { markUnsettled: (name: string) => void marks.add(name) };
    await expect(update(bag('new', key('two')), bag('old', key('one')), context)).rejects.toThrow(
      'UpdateCredentialProvider failed'
    );
    expect([...marks].sort()).toEqual(marked);
  });

  it('is not confirmed while the provider still updates, and fails with it', async () => {
    use(PROVIDER, { Name: 'old', Status: 'UPDATING' });
    const names = ['Name', 'ProviderConfigurationInput'];
    const pending = await update(bag('new', key('two')), bag('old', key('one')));
    expect(pending.leftUnsettled?.toSorted()).toEqual(names);
    expect(JSON.stringify(pending.effectiveProperties)).not.toContain('two');
    model['Status'] = 'FAILED';
    const markUnsettled = vi.fn();
    await expect(
      update(bag('new', key('two')), bag('old', key('one')), { markUnsettled })
    ).rejects.toThrow('reports that the update of the credential provider failed');
    expect(new Set(markUnsettled.mock.calls.flat())).toEqual(new Set(names));
    model['Status'] = 'READY';
    const done = await update(bag('new', key('two')), bag('old', key('one')));
    expect(done.leftUnsettled).toBeUndefined();
  });

  it.each<[string, string, 'settled' | 'unsettled' | 'fails', number | undefined]>([
    ['stays UPDATING', 'UPDATING', 'unsettled', undefined],
    ['turns FAILED', 'FAILED', 'fails', undefined],
    ['turns FAILED before a short resource timeout', 'FAILED', 'fails', 100_000],
    ['ends READY', 'READY', 'settled', undefined],
  ])('of a marked property is sent once to a provider that %s', async (_, last, end, timeout) => {
    use(PROVIDER, { Name: 'n', Status: 'UPDATING' });
    // READY from the call, so that only the confirmation sees the later status.
    answered = 'READY';
    fakeClock();
    const pause = provider.sleep;
    provider.sleep = (ms) => {
      model['Status'] = last;
      return pause(ms);
    };
    if (timeout !== undefined) setResolvedResourceTimeouts({ globalMs: timeout });
    const updating = update(bag('n', key('two'), []), bag('n', key('one'), []), {
      unsettledProperties: new Set(['ProviderConfigurationInput']),
    });
    if (end === 'fails') {
      await expect(updating).rejects.toThrow('reports that the update of the credential provider failed');
    } else {
      expect((await updating).leftUnsettled).toEqual(
        end === 'unsettled' ? ['ProviderConfigurationInput'] : undefined
      );
    }
    // A send while the last one still runs would restart it.
    expect(sent()).toHaveLength(1);
  });

  it('is not sent again for a marked tag while the provider still updates', async () => {
    use(PROVIDER, { Name: 'n', Status: 'UPDATING', Tags: tag('1') });
    fakeClock();
    const applied = service.getMockImplementation()!;
    service.mockImplementation(async (command) => {
      const answer = await applied(command);
      model['Tags'] = tag('1');
      return answer;
    });
    const { leftUnsettled } = await update(bag('n', key('two'), tag('2')), bag('n', key('one'), tag('1')), {
      unsettledProperties: new Set(['Tags']),
    });
    expect(leftUnsettled).toEqual(['ProviderConfigurationInput', 'Tags']);
    expect(sent().filter(([kind]) => kind === 'UpdateCredentialProvider')).toHaveLength(1);
  });

  it.each([
    ['the tag never shows', false, false],
    ['the tag shows', true, false],
    ['only a second send left the key unsettled', false, true],
  ])('fails when the key does while only its tag is confirmed: %s', async (_, shown, resent) => {
    use(PROVIDER, { Name: 'n', Status: resent ? 'READY' : 'UPDATING', Tags: tag('1') });
    fakeClock();
    const applied = service.getMockImplementation()!;
    let sends = 0;
    service.mockImplementation(async (command) => {
      if ((command as Command).constructor.name === 'UpdateCredentialProviderCommand' && ++sends === 2) {
        model['Status'] = 'UPDATING';
      }
      const answer = await applied(command);
      if (!shown) model['Tags'] = tag('1');
      return answer;
    });
    const pause = provider.sleep;
    let failsAt = resent ? Infinity : Date.now() + 90_000;
    provider.sleep = (ms) => {
      if (sends === 2 && failsAt === Infinity) failsAt = Date.now() + 70_000;
      if (Date.now() > failsAt) model['Status'] = 'FAILED';
      return pause(ms);
    };
    await expect(
      update(bag('n', key('two'), tag('2')), bag('n', key('one'), tag('1')), {
        unsettledProperties: new Set(['Tags']),
      })
    ).rejects.toThrow('reports that the update of the credential provider failed');
    expect(sends).toBe(resent ? 2 : 1);
  });

  it('is not failed by a read from before the last send', async () => {
    use(PROVIDER, { Name: 'n', Status: 'READY', Tags: tag('1') });
    fakeClock();
    setResolvedResourceTimeouts({ globalMs: 120_000 });
    const applied = service.getMockImplementation()!;
    let sends = 0;
    service.mockImplementation(async (command) => {
      if ((command as Command).constructor.name === 'UpdateCredentialProviderCommand') sends += 1;
      model['Status'] = sends === 2 ? 'UPDATING' : 'READY';
      const answer = await applied(command);
      model['Tags'] = tag('1');
      return answer;
    });
    const pause = provider.sleep;
    const start = Date.now();
    provider.sleep = (ms) => {
      // One FAILED read, in the pass that sends again.
      if (sends === 1 && Date.now() - start >= 58_000) model['Status'] = 'FAILED';
      return pause(ms);
    };
    const { leftUnsettled } = await update(bag('n', key('two'), tag('2')), bag('n', key('one'), tag('1')), {
      unsettledProperties: new Set(['Tags']),
    });
    expect(sends).toBe(2);
    expect(leftUnsettled).toEqual(['ProviderConfigurationInput', 'Tags']);
  });

  it('names the grant types AWS keeps, and only when the update drops them', async () => {
    use(PROVIDER, { Name: 'n' });
    const warn = vi.spyOn(provider['logger'], 'warn').mockImplementation(() => undefined);
    const { AllowedGrantTypes: _, ...rest } = oauth.OauthConfiguration;
    await update(bag('n', { OauthConfiguration: rest }), bag('n', oauth));
    expect(warn.mock.calls.flat().join()).toContain('keeps the previous AllowedGrantTypes');
    warn.mockClear();
    await update(bag('m', { OauthConfiguration: rest }), bag('n', { OauthConfiguration: rest }));
    expect(warn).not.toHaveBeenCalled();
  });

  const oauth = {
    OauthConfiguration: {
      AllowedGrantTypes: ['AUTHORIZATION_CODE'],
      AllowedSessionBindingUrls: ['https://example.com/cb'],
      ProviderEncryptionConfiguration: { InheritFromPool: {} },
      VendorConfigurationInput: {
        CustomConfiguration: {
          ClientAuthenticationConfiguration: {
            ClientId: 'Id',
            ClientSecret: { ClientSecretReference: { SecretId: 'S', JsonKey: 'K' } },
          },
          OauthDiscovery: { DiscoveryUrl: 'https://example.com/.well-known/openid-configuration' },
        },
      },
    },
  };

  it('has the shape of the call, with every value as written', () => {
    const plan = planServiceUpdate(
      SERVICE_UPDATES.get(PROVIDER)!,
      [{ op: 'add', path: '/ProviderConfigurationInput', value: oauth }],
      { ProviderConfigurationInput: oauth }
    );
    expect(plan?.fields['providerConfigurationInput']).toEqual({
      oauthConfiguration: {
        allowedGrantTypes: ['AUTHORIZATION_CODE'],
        allowedSessionBindingUrls: ['https://example.com/cb'],
        providerEncryptionConfiguration: { inheritFromPool: {} },
        vendorConfigurationInput: {
          customConfiguration: {
            clientAuthenticationConfiguration: {
              clientId: 'Id',
              clientSecret: { clientSecretReference: { secretId: 'S', jsonKey: 'K' } },
            },
            oauthDiscovery: { discoveryUrl: 'https://example.com/.well-known/openid-configuration' },
          },
        },
      },
    });
  });

  /**
   * What each member below a schema of the SDK holds: `[kind, , , , names or element, members]` with
   * kind 1 for a list and 3 or 4 for a structure, 64 or more for a list of scalars, else a scalar.
   */
  function memberKinds(schema: unknown, name: string, kinds: Record<string, Set<string>> = {}, depth = 0) {
    expect(depth).toBeLessThan(20);
    const node: unknown = typeof schema === 'function' ? (schema as () => unknown)() : schema;
    const note = (kind: string) => (kinds[name] ??= new Set()).add(kind);
    if (!Array.isArray(node)) {
      if (node === 'unit') note('structure:');
      else note(typeof node === 'number' && (node & 64) !== 0 ? 'list' : 'scalar');
      return kinds;
    }
    if (Array.isArray(node[0]) || typeof node[0] === 'function') return memberKinds(node[0], name, kinds, depth);
    if (node[0] === 0) note('scalar');
    else if (node[0] === 1) note('list');
    else {
      expect([3, 4]).toContain(node[0]);
      const members = (node[4] as string[]).map((member) => member.charAt(0).toUpperCase() + member.slice(1));
      note(`structure:${members.toSorted().join(' ')}`);
      members.forEach((member, i) => memberKinds((node[5] as unknown[])[i], member, kinds, depth + 1));
    }
    return kinds;
  }

  it('may hold exactly the members the SDK sends, each in its place and shape', () => {
    const kinds = memberKinds(UpdateCredentialProviderRequest$, '');
    const known = Object.entries(kinds).filter(
      ([name]) => !['', 'Name', 'CredentialProviderIdentifier', 'CredentialProviderPoolIdentifier'].includes(name)
    );
    expect(known.length).toBeGreaterThan(40);
    const structures = Object.fromEntries(
      Object.entries(PROVIDER_CONFIGURATION_MEMBERS).map(([name, members]) => [
        name,
        [`structure:${members.split(' ').toSorted().join(' ')}`],
      ])
    );
    const kindOf = (name: string) =>
      structures[name] ?? [PROVIDER_CONFIGURATION_LISTS.includes(name) ? 'list' : 'scalar'];
    for (const [name, found] of known) {
      // `ClientSecret` is a structure, and the text inside that structure.
      const expected = name === 'ClientSecret' ? [...kindOf(name), 'scalar'] : kindOf(name);
      expect([name, [...found].toSorted()]).toEqual([name, expected.toSorted()]);
    }
    const named = new Set(known.map(([name]) => name));
    expect([...Object.keys(structures), ...PROVIDER_CONFIGURATION_LISTS].filter((name) => !named.has(name))).toEqual([]);
    const { shape } = SERVICE_UPDATES.get(PROVIDER)!.fields.get('ProviderConfigurationInput')!;
    expect(shape!(key('v'))).toEqual(wireKey('v'));
    expect(shape!({ ApiKeyConfiguration: { ApiKey: 'v' } })).toBeUndefined();
    expect(shape!({ ApiKeyConfiguration: [{ ApiKeySecretInput: { ApiKey: 'v' } }] })).toBeUndefined();
    expect(shape!({ ApiKeyConfiguration: { ApiKeySecretInput: { ApiKey: { ApiKey: 'v' } } } })).toBeUndefined();
    expect(shape!('text')).toBeUndefined();
    expect(shape!({ ApiKeyConfiguration: { ApiKeySecretInput: ['v'] } })).toBeUndefined();
    expect(shape!({ ApiKeyConfiguration: { ApiKeySecretInput: 'v' } })).toBeUndefined();
    const client = (ClientSecret: unknown) => ({
      OauthConfiguration: {
        VendorConfigurationInput: {
          GithubConfiguration: { ClientAuthenticationConfiguration: { ClientId: 'i', ClientSecret } },
        },
      },
    });
    expect(shape!(client({ ClientSecret: 'v' }))).toBeDefined();
    expect(shape!(client({ ClientSecret: { ClientSecretReference: {} } }))).toBeUndefined();
    expect(shape!(client({ ClientSecret: { ClientSecret: 'v' } }))).toBeUndefined();
    const inherit = (InheritFromPool: unknown) => ({
      OauthConfiguration: { ProviderEncryptionConfiguration: { InheritFromPool } },
    });
    expect(shape!(inherit({}))).toBeDefined();
    for (const other of ['bad', ['bad'], { Bad: 1 }, { '': 1 }]) expect(shape!(inherit(other))).toBeUndefined();
    expect(shape!(key({} as string))).toBeUndefined();
    expect(shape!({ OauthConfiguration: { AllowedGrantTypes: 'x' } })).toBeUndefined();
  });

  it('fails when the call itself answers FAILED, whatever a read still shows', async () => {
    use(PROVIDER, { Name: 'old' });
    answered = 'FAILED';
    const markUnsettled = vi.fn();
    await expect(
      update(bag('new', key('two')), bag('old', key('one')), { markUnsettled })
    ).rejects.toThrow('reports that the update of the credential provider failed');
    expect(new Set(markUnsettled.mock.calls.flat())).toEqual(new Set(['Name', 'ProviderConfigurationInput']));
  });

  it.each<[string, string, string, string, number]>([
    ['settles once READY', 'UPDATING', 'READY', '', 2],
    ['settles after an older READY', 'READY', 'READY', '', 1],
    ['settles after an older FAILED', 'FAILED', 'READY', '', 1],
    ['fails once FAILED', 'READY', 'FAILED', 'reports that the update', 1],
    ['fails a rollback that never ends', 'UPDATING', 'UPDATING', 'did not confirm', 12],
  ])('waits for an update that answers UPDATING: %s', async (_, first, last, error, waits) => {
    use(PROVIDER, { Name: 'n', Status: first });
    answered = 'UPDATING';
    let waited = 0;
    provider.sleep = async (ms) => {
      waited += ms;
      if (waited >= waits * 5_000) model['Status'] = last;
    };
    const context: Context = { replayingState: true };
    const updating = update(bag('n', key('two')), bag('n', key('one')), context);
    if (error) await expect(updating).rejects.toThrow(error);
    else expect((await updating).leftUnsettled).toBeUndefined();
    expect(waited).toBe(waits * 5_000);
    expect(sent()).toHaveLength(1);
  });

  it.each([
    ['settles after unanswered reads', 3, undefined],
    ['says what no read confirmed', 1e9, "did not confirm the credential provider's new Name"],
  ])('sends the update once for a throttled read: %s (#9884)', async (_, times, refused) => {
    use(PROVIDER, { Name: 'old', Status: 'READY' });
    vi.useFakeTimers();
    provider.sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const answer = cc.getMockImplementation()!;
    let unanswered = times;
    cc.mockImplementation((command: Command) =>
      command.constructor.name === 'GetResourceCommand' && sent().length > 0 && unanswered-- > 0
        ? Promise.reject(Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' }))
        : answer(command)
    );
    const outcome = update(bag('new', key('two')), bag('old', key('one'))).then(
      () => undefined,
      (error: unknown) => error as Error
    );
    await vi.advanceTimersByTimeAsync(3_600_000);
    const error = await outcome;
    if (refused === undefined) expect(error).toBeUndefined();
    else expect(error?.message).toContain(refused);
    expect(sent()).toHaveLength(1);
  });

  it.each<[string, () => [Bag, Bag]]>([
    ['a type without a status', () => [{ Contact: 'NONE' }, { Contact: 'REQUIRED' }]],
    ['an update answered READY', () => [bag('new', key('two')), bag('old', key('one'))]],
  ])('reads again after a throttle, then names it: %s (#9884)', async (what, props) => {
    const [desired, previous] = props();
    for (const times of [3, 1e9]) {
      const status = what.includes('READY');
      use(status ? PROVIDER : ENDPOINT, { ...previous });
      service.mockClear();
      if (status) answered = 'READY';
      vi.useFakeTimers();
      provider.sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const answer = cc.getMockImplementation()!;
      let unanswered = times;
      cc.mockImplementation((command: Command) =>
        command.constructor.name === 'GetResourceCommand' && sent().length > 0 && unanswered-- > 0
          ? Promise.reject(Object.assign(new Error('down'), { $metadata: { httpStatusCode: 503 } }))
          : answer(command)
      );
      const outcome = update(desired, previous).then(
        () => undefined,
        (error: unknown) => error as Error
      );
      await vi.advanceTimersByTimeAsync(3_600_000);
      const error = await outcome;
      if (times === 3) expect(error).toBeUndefined();
      else expect(error?.message).toMatch(/did not confirm .* \(GetResource failed \(/);
      expect(sent()).toHaveLength(1);
    }
  });

  it.each(['FAILED', 'UPDATING'])('takes READY from the call over an older %s, without a wait', async (Status) => {
    use(PROVIDER, { Name: 'n', Status });
    answered = 'READY';
    const sleep = vi.spyOn(provider, 'sleep');
    const done = await update(bag('n', key('two')), bag('n', key('one')));
    expect(done.leftUnsettled).toBeUndefined();
    expect(sleep).not.toHaveBeenCalled();
  });

  it('is not confirmed by a read that shows no status', async () => {
    use(PROVIDER, { Name: 'old', Status: undefined });
    const { leftUnsettled } = await update(bag('new', key('two')), bag('old', key('one')));
    expect(leftUnsettled).toContain('ProviderConfigurationInput');
  });
});
