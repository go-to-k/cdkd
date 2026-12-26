import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { fakeAttempts } from './fake-attempts.js';
import { withResourceDeadline } from '../../../src/deployment/resource-deadline.js';
import { stampRemovalShownKeys } from '../../../src/deployment/deploy-engine/removal-shown-keys.js';
import { CC_TOP_LEVEL_REMOVALS } from '../../../src/provisioning/cc-top-level-removals.js';
import {
  ENVIRONMENT_FIELDS,
  ENVIRONMENT_TYPE,
} from '../../../src/provisioning/cloud-control/assurance-environment-update.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { clearCreateOnlyPropertiesCache } from '../../../src/provisioning/create-only-properties.js';
import { clearReadOnlyPropertiesCache } from '../../../src/provisioning/read-only-properties.js';
import { TOP_LEVEL_PROPERTIES } from '../../../src/provisioning/top-level-required.generated.js';
import { clearWriteOnlyPropertiesCache } from '../../../src/provisioning/write-only-properties.js';
import type { ResourceState } from '../../../src/types/state.js';

const { cc, cfn, assurance } = vi.hoisted(() => ({ cc: vi.fn(), cfn: vi.fn(), assurance: vi.fn() }));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: cc, config: { region: () => Promise.resolve('eu-west-1') } },
    cloudFormation: { send: cfn },
  }),
}));
vi.mock('@aws-sdk/client-assurance', async (original) => ({
  ...(await original<object>()),
  AssuranceClient: class {
    private readonly attempts = fakeAttempts();
    middlewareStack = this.attempts.middlewareStack;
    constructor(readonly config: { region: unknown }) {}
    send = (command: Command) =>
      this.attempts.attempt(async () => {
        expect(this.config.region).toBe('eu-west-1');
        return assurance(command);
      });
    destroy = () => undefined;
  },
}));

type Bag = Record<string, unknown>;
type Command = { constructor: { name: string }; input: Bag };
type Context = NonNullable<Parameters<CloudControlProvider['update']>[5]>;
const ARN = 'arn:aws:assurance:eu-west-1:account:environment/1';
const ROLE = 'arn:aws:iam::account:role/one';
const KEY = 'arn:aws:kms:eu-west-1:account:key/one';
const STORE = { InstanceArn: 'arn:aws:sso:::instance/one', IdentityCenterRole: ROLE };
const tag = (Value: string) => [{ Key: 'P', Value }];
const NAMES = ['EnvironmentName', 'DomainPrefix', 'EnvironmentArn', 'Tags', ...ENVIRONMENT_FIELDS.keys()];

let model: Bag;
/** What Cloud Control reads, when it lags behind the model. */
let stale: Bag | undefined;
let provider: CloudControlProvider;
/** Fails the nth call of a kind, before or after it applied. */
let fault: { kind: string; status?: number; applied: boolean } | undefined;

const sent = () =>
  assurance.mock.calls.map(([c]) => [(c as Command).constructor.name.replace('Command', ''), (c as Command).input]);
const kinds = () => sent().map(([kind]) => kind);
const count = (kind: string) =>
  cc.mock.calls.filter(([c]) => (c as Command).constructor.name === kind).length;

/** The service as measured: it changes only the members it is sent. */
function apply({ constructor, input }: Command): void {
  if (constructor.name === 'UpdateEnvironmentCommand') {
    expect(input['environmentArn']).toBe(ARN);
    const put = (name: string, value: unknown) => {
      if (value === undefined || value === '') delete model[name];
      else model[name] = value;
    };
    if ('description' in input) put('Description', input['description']);
    if ('regions' in input) put('Regions', input['regions']);
    if ('operatorRole' in input) put('OperatorRole', input['operatorRole']);
    if ('kmsKeyArn' in input) put('KmsKeyArn', input['kmsKeyArn']);
    if ('environmentScope' in input) put('EnvironmentScope', input['environmentScope']);
    if ('organizationalUnitIds' in input)
      put('OrganizationalUnitIds', (input['organizationalUnitIds'] as Bag)['organizationalUnitIds']);
    if ('identityStore' in input) {
      const config = (input['identityStore'] as Bag)['config'] as Bag | undefined;
      put(
        'IdentityStore',
        config && {
          InstanceArn: config['instanceArn'],
          IdentityCenterRole: config['identityCenterRole'],
          ApplicationArn: 'read-only',
          Region: 'eu-west-1',
        }
      );
    }
    return;
  }
  const next = new Map(((model['Tags'] as Bag[]) ?? []).map((t) => [t['Key'], t['Value']]));
  for (const t of (input['tags'] as Bag[]) ?? []) next.set(t['key'], t['value']);
  for (const key of (input['tagKeys'] as string[]) ?? []) next.delete(key);
  model['Tags'] = [...next].map(([Key, Value]) => ({ Key, Value }));
}

beforeEach(() => {
  vi.clearAllMocks();
  clearCreateOnlyPropertiesCache();
  clearReadOnlyPropertiesCache();
  clearWriteOnlyPropertiesCache();
  stale = undefined;
  fault = undefined;
  model = { EnvironmentName: 'n', DomainPrefix: '4f03c11f-9d97', EnvironmentArn: ARN };
  cfn.mockResolvedValue({
    Schema: JSON.stringify({
      properties: Object.fromEntries([...NAMES, 'Other'].map((name) => [name, {}])),
      readOnlyProperties: ['/properties/EnvironmentArn'],
      createOnlyProperties: ['/properties/EnvironmentName', '/properties/DomainPrefix'],
      primaryIdentifier: ['/properties/EnvironmentArn'],
    }),
  });
  cc.mockImplementation((command: Command) => {
    if (command.constructor.name === 'GetResourceCommand') {
      const Properties = JSON.stringify(stale ?? model);
      return Promise.resolve({ ResourceDescription: { Identifier: ARN, Properties } });
    }
    const message =
      'Model validation failed (#/DomainPrefix: failed validation constraint for keyword [pattern])';
    return Promise.reject(Object.assign(new Error(message), { name: 'ValidationException' }));
  });
  assurance.mockImplementation((command: Command) => {
    const failing = fault !== undefined && command.constructor.name === `${fault.kind}Command`;
    if (!failing || fault!.applied) apply(command);
    if (!failing) return Promise.resolve({});
    const $metadata = { httpStatusCode: fault!.status };
    return Promise.reject(Object.assign(new Error(`${fault!.kind} failed`), { $metadata }));
  });
  provider = new CloudControlProvider();
  provider.sleep = () => Promise.resolve();
});
afterEach(() => {
  vi.useRealTimers();
});

const base = { EnvironmentName: 'n' };
const update = (desired: Bag, previous: Bag, context?: Context) =>
  provider.update('R', ARN, ENVIRONMENT_TYPE, { ...base, ...desired }, { ...base, ...previous }, context);

describe('every property of an environment Cloud Control refuses to update (#8908)', () => {
  it('covers each property the type can update', () => {
    const fixed = ['CreatedAt', 'DomainPrefix', 'EnvironmentArn', 'EnvironmentId', 'EnvironmentName'];
    const updatable = TOP_LEVEL_PROPERTIES.get(ENVIRONMENT_TYPE)!.filter(
      (name) => ![...fixed, 'ServiceRole', 'Status', 'Tags', 'UpdatedAt'].includes(name)
    );
    expect([...ENVIRONMENT_FIELDS.keys()].sort()).toEqual([...updatable].sort());
  });

  it('keeps on a removal exactly what the measured removals say AWS keeps', () => {
    const rows = CC_TOP_LEVEL_REMOVALS.get(ENVIRONMENT_TYPE)!;
    const kept = [...ENVIRONMENT_FIELDS].filter(([, f]) => f.cleared === undefined).map(([n]) => n);
    expect(kept.sort()).toEqual(
      Object.keys(rows).filter((name) => rows[name]!.verdict === 'kept-cfn-parity').sort()
    );
  });

  const cases: ReadonlyArray<[string, unknown, unknown, string, unknown, unknown, unknown]> = [
    // property, old, new, input member, sent for the new, sent for a removal, model after a removal
    ['Description', 'old', 'new', 'description', 'new', undefined, 'new'],
    ['EnvironmentScope', 'SINGLE_ACCOUNT', 'ORGANIZATION', 'environmentScope', 'ORGANIZATION', 'SINGLE_ACCOUNT', 'SINGLE_ACCOUNT'],
    [
      'IdentityStore',
      { ...STORE, InstanceArn: 'arn:aws:sso:::instance/old' },
      STORE,
      'identityStore',
      { config: { instanceArn: STORE.InstanceArn, identityCenterRole: ROLE } },
      { disabled: true },
      undefined,
    ],
    ['KmsKeyArn', `${KEY}-old`, KEY, 'kmsKeyArn', KEY, '', undefined],
    ['OperatorRole', `${ROLE}-old`, ROLE, 'operatorRole', ROLE, undefined, ROLE],
    [
      'OrganizationalUnitIds',
      ['ou-1'],
      ['ou-2', 'ou-1'],
      'organizationalUnitIds',
      { organizationalUnitIds: ['ou-2', 'ou-1'] },
      { cleared: true },
      undefined,
    ],
    ['Regions', ['eu-west-1'], ['us-east-1', 'eu-west-1'], 'regions', ['us-east-1', 'eu-west-1'], undefined, ['us-east-1', 'eu-west-1']],
  ];

  it('tests each of them', () => {
    expect(cases.map(([name]) => name)).toEqual([...ENVIRONMENT_FIELDS.keys()]);
  });

  it.each(cases)('%s: set, changed and removed', async (name, old, next, member, wire, cleared, after) => {
    const outside = { Description: 'set outside the template' };
    if (name !== 'Description') Object.assign(model, outside);
    for (const [desired, previous, value] of [
      [old, undefined, undefined],
      [next, old, wire],
    ] as const) {
      const result = await update({ [name]: desired }, previous === undefined ? {} : { [name]: previous });
      expect(result).toMatchObject({ wasReplaced: false, sentTopLevelKeys: [name] });
      expect(result.sentNothing).toBeUndefined();
      expect(result.leftUnsettled).toBeUndefined();
      expect(model).toMatchObject({ [name]: desired });
      if (value !== undefined) expect(sent().at(-1)).toEqual(['UpdateEnvironment', { environmentArn: ARN, [member]: value }]);
    }
    assurance.mockClear();
    const removed = await update({}, { [name]: next });
    expect(sent()).toEqual(
      cleared === undefined ? [] : [['UpdateEnvironment', { environmentArn: ARN, [member]: cleared }]]
    );
    expect(removed.sentNothing).toBe(cleared === undefined ? true : undefined);
    expect(removed.leftUnsettled).toBeUndefined();
    expect(model[name]).toEqual(after);
    // CloudFormation would overwrite this with the template's value; a member not sent stays.
    if (name !== 'Description') expect(model).toMatchObject(outside);
  });

  it('sends every change in one call, then the tags', async () => {
    model = { ...model, Description: 'old', Regions: ['a'], KmsKeyArn: KEY, Tags: tag('1') };
    const result = await update(
      { Description: 'new', EnvironmentScope: 'SINGLE_ACCOUNT', Tags: tag('2') },
      { Description: 'old', Regions: ['a'], KmsKeyArn: KEY, Tags: tag('1') }
    );
    expect(sent()).toEqual([
      ['UpdateEnvironment', { environmentArn: ARN, description: 'new', environmentScope: 'SINGLE_ACCOUNT', kmsKeyArn: '' }],
      ['TagResource', { resourceArn: ARN, tags: [{ key: 'P', value: '2' }] }],
    ]);
    expect(model).toMatchObject({ Description: 'new', Regions: ['a'], Tags: tag('2') });
    expect(model['KmsKeyArn']).toBeUndefined();
    expect(result.attributes).toMatchObject({ EnvironmentArn: ARN });
    expect(count('UpdateResourceCommand')).toBe(1);
  });

  it('counts a value AWS already holds as sent', async () => {
    Object.assign(model, { Description: 'new', Tags: tag('1') });
    const result = await update({ Description: 'new' }, { Description: 'old' });
    expect(result.sentTopLevelKeys).toEqual(['Description']);
    expect(result.sentNothing).toBeUndefined();
    expect(kinds()).toEqual(['UpdateEnvironment']);
  });

  it('changes the tags beside a removal AWS keeps, with no other call', async () => {
    Object.assign(model, { Description: 'old', Tags: tag('1') });
    const result = await update({ Tags: tag('2') }, { Description: 'old', Tags: tag('1') });
    expect(kinds()).toEqual(['TagResource']);
    expect(result.sentTopLevelKeys).toEqual(['Tags']);
    expect(model).toMatchObject({ Description: 'old', Tags: tag('2') });
  });

  it('records a kept removal as the other kept rows are, so a later re-add does not wait', () => {
    const record = (resourceType: string, properties: Bag) =>
      ({ physicalId: ARN, resourceType, properties }) as ResourceState;
    const names = { Description: 'x', EnvironmentScope: 'SINGLE_ACCOUNT', OperatorRole: ROLE, Regions: ['a'] };
    for (const type of [ENVIRONMENT_TYPE, 'AWS::AppIntegrations::DataIntegration']) {
      const target = record(type, {});
      const before = type === ENVIRONMENT_TYPE ? names : { Description: 'x' };
      stampRemovalShownKeys(target, record(type, before), before, undefined);
      expect(target.ccRemovalShownKeys).toBeUndefined();
    }
  });
});

describe('an update the call cannot carry (#8908)', () => {
  it.each<[string, Bag]>([
    ['a property outside the table', { Other: 'x' }],
    ['an unknown identity store member', { IdentityStore: { ...STORE, New: 'x' } }],
  ])('%s keeps the refusal, and changes nothing', async (_, extra) => {
    const markUnsettled = vi.fn();
    Object.assign(model, { Description: 'old', Tags: tag('1') });
    const failed = update(
      { Description: 'new', Tags: tag('2'), ...extra },
      { Description: 'old', Tags: tag('1') },
      { markUnsettled }
    );
    await expect(failed).rejects.toThrow(
      /did not change the resource\. cdkd can change its Tags, Description, .*Regions, in an update that changes nothing else/
    );
    expect(assurance).not.toHaveBeenCalled();
    expect(markUnsettled).not.toHaveBeenCalled();
  });

  it.each<[string, Error]>([
    ['another refusal of the model', Object.assign(new Error('Model validation failed (#/Description: maxLength)'), { name: 'ValidationException' })],
    ['a missing permission', Object.assign(new Error('not authorized: cloudformation:UpdateResource'), { name: 'AccessDeniedException' })],
  ])('leaves %s to Cloud Control', async (_, error) => {
    const answer = cc.getMockImplementation()!;
    cc.mockImplementation((command: Command) =>
      command.constructor.name === 'UpdateResourceCommand' ? Promise.reject(error) : answer(command)
    );
    await expect(update({ Description: 'new' }, { Description: 'old' })).rejects.toThrow(error.message);
    expect(assurance).not.toHaveBeenCalled();
  });

  it('refuses an identifier that is not an ARN', async () => {
    const failed = provider.update('R', 'name', ENVIRONMENT_TYPE, { Description: 'new' }, {});
    await expect(failed).rejects.toThrow('Cannot identify the environment');
    expect(assurance).not.toHaveBeenCalled();
  });

  it.each(['***', 'for ***', '{{resolve:secretsmanager:s:SecretString}}'])(
    'refuses the value %s before any call to Assurance',
    async (value) => {
      const markUnsettled = vi.fn();
      const failed = update({ Description: value, Tags: tag('2') }, { Tags: tag('1') }, { markUnsettled });
      await expect(failed).rejects.toThrow('only a masked or unresolved value for Description');
      expect(assurance).not.toHaveBeenCalled();
      expect(markUnsettled).not.toHaveBeenCalled();
    }
  );

  it.each<[string, Bag, string]>([
    ['alone', {}, '***'],
    ['alone', {}, '{{resolve:secretsmanager:s:SecretString}}'],
    ['beside another property', { Description: 'new' }, '***'],
  ])('sends no masked tag value %s, but leaves an unchanged one alone', async (_, extra, Value) => {
    model['Tags'] = tag('1');
    const masked = [{ Key: 'Q', Value }];
    await expect(update({ ...extra, Tags: masked }, { Tags: tag('1') })).rejects.toThrow(
      'only a masked or unresolved value for one of its Tags'
    );
    expect(assurance).not.toHaveBeenCalled();
    await update({ ...extra, Tags: [...masked, ...tag('2')] }, { Tags: [...masked, ...tag('1')] });
    expect(sent().at(-1)).toEqual(['TagResource', { resourceArn: ARN, tags: [{ key: 'P', value: '2' }] }]);
    // Unsettled tags are all sent again, the unchanged ones too.
    vi.useFakeTimers({ toFake: ['Date'] });
    provider.sleep = (ms) => {
      vi.setSystemTime(Date.now() + ms);
      return Promise.resolve();
    };
    assurance.mockClear();
    const unsettledProperties = new Set(['Tags']);
    const failed = update({ ...extra, Tags: masked }, { Tags: masked }, { unsettledProperties });
    await expect(failed).rejects.toThrow('only a masked or unresolved value for one of its Tags');
    expect(assurance).not.toHaveBeenCalled();
  });

  it('refuses tags AWS cannot take before it changes the other property', async () => {
    const twice = [...tag('1'), ...tag('2')];
    await expect(update({ Description: 'new', Tags: twice }, {})).rejects.toThrow('Duplicate');
    expect(assurance).not.toHaveBeenCalled();
  });
});

describe('a failed update of both, and its rollback on the same environment (#8908)', () => {
  const old = { Description: 'old', KmsKeyArn: KEY, Tags: [...tag('1'), { Key: 'gone', Value: 'x' }] };
  const next = { Description: 'new', Regions: ['a'], Tags: [...tag('2'), { Key: 'added', Value: 'y' }] };
  const CHANGED = ['Description', 'KmsKeyArn', 'Regions'];

  /** Replays the old side as the engine does: AWS's own value is the previous one of a marked name. */
  const rollback = (marks: Set<string>, attempted: Map<string, Set<string>>) => {
    const live = Object.fromEntries([...marks].map((name) => [name, model[name]]));
    return update(old, { ...next, ...live }, {
      replayingState: true,
      unsettledProperties: marks,
      unsettledItems: attempted,
      unsettledRecordedValues: Object.fromEntries([...marks].map((n) => [n, (old as Bag)[n]])),
      unsettledForwardValues: Object.fromEntries([...marks].map((n) => [n, (next as Bag)[n]])),
    });
  };

  it.each<[string, NonNullable<typeof fault>, string[], string[]]>([
    ['refused', { kind: 'UpdateEnvironment', status: 400, applied: false }, [], ['UpdateEnvironment']],
    ['lost before it applied', { kind: 'UpdateEnvironment', applied: false }, CHANGED, ['UpdateEnvironment']],
    ['lost after it applied', { kind: 'UpdateEnvironment', status: 500, applied: true }, CHANGED, ['UpdateEnvironment']],
    ['tags refused', { kind: 'TagResource', status: 403, applied: false }, [...CHANGED, 'Tags'], ['UpdateEnvironment', 'TagResource']],
    ['tags lost after they applied', { kind: 'TagResource', status: 500, applied: true }, [...CHANGED, 'Tags'], ['UpdateEnvironment', 'TagResource']],
    ['untag refused', { kind: 'UntagResource', status: 403, applied: false }, [...CHANGED, 'Tags'], ['UpdateEnvironment', 'TagResource', 'UntagResource']],
  ])('%s: marks what may have changed, and the rollback restores it', async (_, failing, marked, calls) => {
    model = { ...model, ...structuredClone(old) };
    fault = failing;
    const marks = new Set<string>();
    const attempted = new Map<string, Set<string>>();
    const context = {
      markUnsettled: (name: string) => void marks.add(name),
      markAttempted: (name: string, items: readonly string[]) => void attempted.set(name, new Set(items)),
    };
    await expect(update(next, old, context as Context)).rejects.toThrow(`${failing.kind} failed`);
    expect(kinds()).toEqual(calls);
    expect([...marks].sort()).toEqual([...marked].sort());

    fault = undefined;
    if (marks.size === 0) {
      expect(model).toMatchObject(old);
      return;
    }
    vi.useFakeTimers({ toFake: ['Date'] });
    provider.sleep = (ms) => {
      vi.setSystemTime(Date.now() + ms);
      return Promise.resolve();
    };
    const result = await rollback(marks, attempted);
    expect(result.leftUnsettled).toBeUndefined();
    const held = Object.fromEntries((model['Tags'] as Bag[]).map((t) => [t['Key'], t['Value']]));
    expect(held).toEqual({ P: '1', gone: 'x' });
    expect(model).toMatchObject({ Description: 'old', KmsKeyArn: KEY });
    expect(count('UpdateResourceCommand')).toBeGreaterThan(1);
  });

  it('marks the properties at the timeout, while the call still runs, and sends no tag', async () => {
    model = { ...model, ...structuredClone(old) };
    const markUnsettled = vi.fn();
    let inner: Promise<unknown> = Promise.resolve();
    assurance.mockImplementation(async (command: Command) => {
      await new Promise((resolve) => setTimeout(resolve, 80));
      apply(command);
      return {};
    });
    const timedOut = withResourceDeadline(() => (inner = update(next, old, { markUnsettled })), {
      warnAfterMs: 10,
      timeoutMs: 40,
      onTimeout: () => new Error('timed out'),
    });
    await expect(timedOut).rejects.toThrow('timed out');
    expect(markUnsettled.mock.calls.map(([name]) => name as string).sort()).toEqual(CHANGED);
    await inner.catch(() => undefined);
    expect(kinds()).toEqual(['UpdateEnvironment']);
  });

  it('a deploy keeps a value AWS does not show yet unsettled; a rollback fails', async () => {
    stale = { ...model, ...structuredClone(old) };
    const result = await update({ ...old, Description: 'new', Regions: ['a'] }, old);
    expect(result.leftUnsettled).toEqual(['Description', 'Regions']);
    expect(result.effectiveProperties).toMatchObject({ Description: 'old' });
    expect(result.effectiveProperties?.['Regions']).toBeUndefined();
    for (const context of [{ replayingState: true }, { desiredFromAwsReadback: true }]) {
      await expect(update({ ...old, Description: 'new' }, old, context as Context)).rejects.toThrow(
        "did not confirm the environment's new Description"
      );
    }
  });

  it.each<[string, unknown, unknown, unknown]>([
    ['Description', 'prod', 'Prod', 'prod'],
    ['KmsKeyArn', KEY, undefined, KEY],
    ['OrganizationalUnitIds', ['ou-1'], undefined, ['ou-1']],
    ['EnvironmentScope', 'ORGANIZATION', undefined, 'ORGANIZATION'],
    ['IdentityStore', undefined, STORE, { InstanceArn: STORE.InstanceArn }],
    ['Regions', ['a'], ['a', 'b'], ['a']],
  ])('does not take an old %s for the new one', async (name, before, after, shows) => {
    stale = { ...model, [name]: shows };
    const result = await update({ [name]: after }, { [name]: before });
    expect(result.leftUnsettled).toEqual([name]);
  });

  it.each<[string, unknown, unknown]>([
    ['Regions', ['a', 'b'], ['b', 'a']],
    ['IdentityStore', { ...STORE, ApplicationArn: 'recorded', Region: 'eu-west-1' }, { ...STORE, ApplicationArn: 'new' }],
  ])('takes %s for the one a revert sent, in what AWS alone decides', async (name, sentValue, shows) => {
    stale = { ...model, [name]: shows };
    const context = { desiredFromAwsReadback: true } as Context;
    const result = await update({ [name]: sentValue }, { [name]: undefined }, context);
    expect(kinds()).toEqual(['UpdateEnvironment']);
    expect(result.leftUnsettled).toBeUndefined();
  });

  it.each([
    ['a deploy that drops it', {}],
    ['a rollback with no snapshot', { replayingState: true }],
  ])('confirms the scope AWS returns to, in %s', async (_, context) => {
    model['EnvironmentScope'] = 'SINGLE_ACCOUNT';
    vi.useFakeTimers({ toFake: ['Date'] });
    provider.sleep = (ms) => {
      vi.setSystemTime(Date.now() + ms);
      return Promise.resolve();
    };
    const result = await update({}, { EnvironmentScope: 'SINGLE_ACCOUNT' }, {
      ...context,
      unsettledProperties: new Set(['EnvironmentScope']),
    });
    expect(result.leftUnsettled).toBeUndefined();
    expect(kinds()).toEqual(['UpdateEnvironment']);
  });

  it('names both when neither the property nor the tag shows yet', async () => {
    model = { ...model, Description: 'old', Tags: tag('1') };
    stale = structuredClone(model);
    const result = await update({ Description: 'new', Tags: tag('2') }, { Description: 'old', Tags: tag('1') });
    expect(result.leftUnsettled?.toSorted()).toEqual(['Description', 'Tags']);
    expect(result.effectiveProperties).toMatchObject({ Description: 'old', Tags: tag('1') });
  });

  it.each<[string, unknown, unknown]>([
    ['Description', 'Prod', 'prod'],
    ['IdentityStore', STORE, { InstanceArn: STORE.InstanceArn }],
  ])('sends %s again while AWS shows another value, and never confirms it', async (name, next, shows) => {
    stale = undefined;
    model[name] = next;
    vi.useFakeTimers({ toFake: ['Date'] });
    provider.sleep = (ms) => {
      // The first read-back showed the sent value; an earlier update then lands late, each time.
      vi.setSystemTime(Date.now() + ms);
      model[name] = shows;
      return Promise.resolve();
    };
    const context = { replayingState: true, unsettledProperties: new Set([name]) } as Context;
    await expect(update({ [name]: next }, { [name]: next }, context)).rejects.toThrow('Failed to restore');
    expect(kinds().length).toBeGreaterThan(1);
  });

  it.each<[string, Bag]>([
    ['the property', { Description: 'new' }],
    ['the cleared key', { KmsKeyArn: KEY }],
    ['the tags', { Tags: tag('2') }],
  ])('sends the rollback again when the failed update undoes %s late', async (_, late) => {
    model = { ...model, Description: 'new', KmsKeyArn: KEY, Tags: tag('2') };
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = Date.now();
    let undone = false;
    provider.sleep = (ms) => {
      vi.setSystemTime(Date.now() + ms);
      if (!undone && Date.now() - start >= 20_000) {
        undone = true;
        Object.assign(model, late);
      }
      return Promise.resolve();
    };
    const result = await update(
      { Description: 'old', Tags: tag('1') },
      { Description: 'new', KmsKeyArn: KEY, Tags: tag('2') },
      { replayingState: true, unsettledProperties: new Set(['Description', 'KmsKeyArn', 'Tags']) }
    );
    expect(undone).toBe(true);
    expect(result.leftUnsettled).toBeUndefined();
    expect(model).toMatchObject({ Description: 'old', Tags: tag('1') });
    expect(model['KmsKeyArn']).toBeUndefined();
    expect(count('UpdateResourceCommand')).toBe(2);
  });
});
