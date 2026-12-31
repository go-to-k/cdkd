import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { UpdateLinkModuleFlowRequest$ } from '@aws-sdk/client-rtbfabric';
import { fakeAttempts } from './fake-attempts.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import {
  LINK_MODULE_SHAPE,
  SERVICE_UPDATES,
  type LinkShape,
} from '../../../src/provisioning/cloud-control/service-api-update-types.js';
import {
  beginCommandInterruptScope,
  disarmInterruptWatchForTests,
} from '../../../src/provisioning/interrupt-watch.js';
import { takeStepResult } from '../../../src/provisioning/cloud-control/service-steps.js';
import {
  clearResolvedResourceTimeouts,
  setResolvedResourceTimeouts,
} from '../../../src/provisioning/resource-timeout-registry.js';
import { withResourceDeadline } from '../../../src/deployment/resource-deadline.js';
import { clearRemovableMembersCache } from '../../../src/provisioning/cc-model-validation-empty-key-retry.js';
import { clearCreateOnlyPropertiesCache } from '../../../src/provisioning/create-only-properties.js';
import { clearReadOnlyPropertiesCache } from '../../../src/provisioning/read-only-properties.js';
import { TOP_LEVEL_PROPERTIES } from '../../../src/provisioning/top-level-required.generated.js';
import { clearWriteOnlyPropertiesCache } from '../../../src/provisioning/write-only-properties.js';

const { cc, cfn, service } = vi.hoisted(() => ({ cc: vi.fn(), cfn: vi.fn(), service: vi.fn() }));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: cc, config: { region: () => Promise.resolve('eu-west-1') } },
    cloudFormation: { send: cfn },
  }),
}));
vi.mock('@aws-sdk/client-rtbfabric', async (original) => ({
  ...(await original<object>()),
  RTBFabricClient: class {
    private readonly attempts = fakeAttempts();
    middlewareStack = this.attempts.middlewareStack;
    send = (command: unknown) => this.attempts.attempt(async () => service(command));
    destroy = () => undefined;
  },
}));

type Bag = Record<string, unknown>;
type Command = { constructor: { name: string }; input: Bag };
type Context = NonNullable<Parameters<CloudControlProvider['update']>[5]>;
const TYPE = 'AWS::RTBFabric::Link';
const ARN = 'arn:aws:rtbfabric:eu-west-1:account:gateway/rtb-gw-1/link/link-1';
const IDS = { gatewayId: 'rtb-gw-1', linkId: 'link-1' };
const rates = (ErrorLog: number) => ({
  ApplicationLogs: { LinkApplicationLogSampling: { ErrorLog, FilterLog: 0 } },
});
const module = (Name: string, PassThroughPercentage = 5) => ({
  Name,
  Version: 'v1',
  ModuleParameters: { NoBid: { PassThroughPercentage } },
});
const wire = (name: string, passThroughPercentage = 5) => ({
  name,
  version: 'v1',
  moduleParameters: { noBid: { passThroughPercentage } },
});
const tags = (Value: string) => [{ Key: 'P', Value }];

/** The link as RTB Fabric holds it: an update runs for some reads, and refuses another beside it. */
let link: { status: string; error: number; modules: Bag[]; tags: Record<string, string>; attributes: Bag };
let pending: { reads: number; land: () => void } | undefined;
let updateReads: number;
/** Reads that still show the state from before an accepted update. */
let staleReads: number;
let fails: 'keeps ACTIVE' | 'turns FAILED' | undefined;
let refuse: Record<string, { status: number }>;
/** The answer of the handler, once the model passes the schema. */
let refusesOnlyModules: boolean;
let provider: CloudControlProvider;

const conflict = () =>
  Object.assign(new Error('Link link-1 has an in-flight update'), {
    name: 'ConflictException',
    $metadata: { httpStatusCode: 409 },
  });
const calls = () =>
  service.mock.calls
    .map(([c]) => c as Command)
    .filter((c) => c.constructor.name !== 'GetLinkCommand')
    .map((c) => [c.constructor.name.replace('Command', ''), c.input] as const);
const kinds = () => calls().map(([kind]) => kind);

function rtbFabric({ constructor: { name }, input }: Command): Bag {
  const start = (land: () => void) => {
    if (pending) throw conflict();
    pending = { reads: updateReads, land: fails ? () => undefined : land };
    return { linkId: 'link-1', status: 'PENDING_UPDATE' };
  };
  const refused = refuse[name.replace('Command', '')];
  if (refused) {
    throw Object.assign(new Error(`${name} refused`), { $metadata: { httpStatusCode: refused.status } });
  }
  switch (name) {
    case 'UpdateLinkCommand':
      return start(() => {
        link.error = (input['logSettings'] as { applicationLogs: { sampling: { errorLog: number } } })
          .applicationLogs.sampling.errorLog;
      });
    case 'UpdateLinkModuleFlowCommand':
      return start(() => {
        link.modules = input['modules'] as Bag[];
      });
    case 'TagResourceCommand':
      Object.assign(link.tags, input['tags']);
      return {};
    case 'UntagResourceCommand':
      for (const key of input['tagKeys'] as string[]) delete link.tags[key];
      return {};
    case 'GetLinkCommand': {
      let status = link.status;
      if (pending && staleReads > 0) staleReads -= 1;
      else if (pending && pending.reads-- > 0) status = 'PENDING_UPDATE';
      else if (pending) {
        pending.land();
        if (fails === 'turns FAILED') status = link.status = 'FAILED';
        pending = undefined;
      }
      const logSettings = { applicationLogs: { sampling: { errorLog: link.error, filterLog: 0 } } };
      return { ...IDS, status, logSettings, flowModules: structuredClone(link.modules) };
    }
  }
  throw new Error(`unexpected ${name}`);
}

/** Cloud Control as measured: it refuses its own empty list, and the model without it. */
function cloudControl({ constructor: { name }, input }: Command) {
  const model = {
    Arn: ARN,
    GatewayId: 'rtb-gw-1',
    PeerGatewayId: 'rtb-gw-2',
    LinkStatus: pending ? 'PENDING_UPDATE' : link.status,
    LinkLogSettings: rates(link.error),
    LinkAttributes: link.attributes,
    Tags: Object.entries(link.tags).map(([Key, Value]) => ({ Key, Value })),
  };
  if (name === 'GetResourceCommand') {
    return { ResourceDescription: { Identifier: ARN, Properties: JSON.stringify(model) } };
  }
  if (name === 'GetResourceRequestStatusCommand' || refusesOnlyModules) {
    const StatusMessage = 'Only tags and LogSettings can be updated for Link resource type.';
    const progress = { RequestToken: 't', Identifier: ARN, Operation: 'UPDATE', TypeName: TYPE };
    return {
      ProgressEvent: { ...progress, OperationStatus: 'FAILED', ErrorCode: 'InvalidRequest', StatusMessage },
    };
  }
  const message = (input['PatchDocument'] as string).includes('"op":"remove"')
    ? 'Only tags and LogSettings can be updated for Link resource type.'
    : 'Model validation failed (#/LinkAttributes/ResponderErrorMasking: expected minimum item count: 1, found: 0)';
  throw Object.assign(new Error(message), { name: 'ValidationException' });
}
const patches = () =>
  cc.mock.calls
    .map(([c]) => c as Command)
    .filter((c) => c.constructor.name === 'UpdateResourceCommand')
    .map((c) => JSON.parse(c.input['PatchDocument'] as string) as Array<{ op: string; path: string }>);

const MASKING = {
  type: 'object',
  properties: {
    ResponderErrorMasking: { type: 'array', minItems: 1, items: { type: 'object' } },
    CustomerProvidedId: { type: 'string' },
  },
};

/** The wait for an unsettled property reads the time. */
const virtualClock = () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  provider.sleep = (ms) => Promise.resolve(void vi.setSystemTime(Date.now() + ms));
};

afterEach(() => vi.useRealTimers());

beforeEach(() => {
  clearCreateOnlyPropertiesCache();
  clearReadOnlyPropertiesCache();
  clearWriteOnlyPropertiesCache();
  clearRemovableMembersCache();
  link = { status: 'ACTIVE', error: 1, modules: [], tags: { P: '1' }, attributes: { ResponderErrorMasking: [] } };
  pending = undefined;
  updateReads = 14;
  staleReads = 0;
  fails = undefined;
  refuse = {};
  refusesOnlyModules = false;
  const names = [...TOP_LEVEL_PROPERTIES.get(TYPE)!];
  cfn.mockResolvedValue({
    Schema: JSON.stringify({
      properties: { ...Object.fromEntries(names.map((name) => [name, {}])), LinkAttributes: MASKING },
      primaryIdentifier: ['/properties/Arn'],
      readOnlyProperties: ['/properties/Arn', '/properties/LinkStatus'],
      writeOnlyProperties: ['/properties/HttpResponderAllowed', '/properties/ModuleConfigurationList'],
    }),
  });
  cc.mockImplementation(async (command: Command) => cloudControl(command));
  service.mockImplementation((command: Command) => rtbFabric(command));
  provider = new CloudControlProvider();
  provider.sleep = () => Promise.resolve();
});

const FIXED = { GatewayId: 'rtb-gw-1', PeerGatewayId: 'rtb-gw-2' };
const bag = (error: number, modules?: unknown[], tag = '1', extra: Bag = {}): Bag => ({
  ...FIXED,
  LinkLogSettings: rates(error),
  ...(modules && { ModuleConfigurationList: modules }),
  Tags: tags(tag),
  ...extra,
});
const update = (desired: Bag, previous: Bag, context?: Context) =>
  provider.update('Link', ARN, TYPE, desired, previous, context);

describe('an RTB Fabric link that masks no errors (go-to-k/cdkd#9816)', () => {
  const flow = (...modules: Bag[]) => ['UpdateLinkModuleFlow', { ...IDS, modules }];
  const logs = (errorLog: number) => [
    'UpdateLink',
    { ...IDS, logSettings: { applicationLogs: { sampling: { errorLog, filterLog: 0 } } } },
  ];
  const A = module('a');
  const B = module('b');
  const ON = { HttpResponderAllowed: true };
  const LIST = 'ModuleConfigurationList';

  it.each<[string, Bag, Bag, unknown[]]>([
    ['modules added', bag(1), bag(1, [A, B]), [flow(wire('a'), wire('b'))]],
    ['one module taken out', bag(1, [A, B]), bag(1, [A]), [flow(wire('a'))]],
    ['every module taken out', bag(1, [A, B]), bag(1, []), [flow()]],
    ['the whole list taken out', bag(1, [A, B]), bag(1), [flow()]],
    ['a module changed', bag(1, [A]), bag(1, [module('a', 9)]), [flow(wire('a', 9))]],
    ['the modules reordered', bag(1, [A, B]), bag(1, [B, A]), [flow(wire('b'), wire('a'))]],
    ['the log settings beside unchanged modules', bag(1, [A]), bag(2, [A]), [logs(2)]],
    ['the log settings beside an unchanged HttpResponderAllowed', bag(1, [], '1', ON), bag(2, [], '1', ON), [logs(2)]],
    ['modules beside an unchanged HttpResponderAllowed', bag(1, undefined, '1', ON), bag(1, [A], '1', ON), [flow(wire('a'))]],
    ['only a tag beside unchanged modules', bag(1, [A]), bag(1, [A], '2'), [['TagResource', { resourceArn: ARN, tags: { P: '2' } }]]],
    [
      'everything at once',
      bag(1, [A, B]),
      bag(2, [B], '2'),
      [flow(wire('b')), logs(2), ['TagResource', { resourceArn: ARN, tags: { P: '2' } }]],
    ],
  ])('%s: sent once each, and held when the update returns', async (_, previous, desired, expected) => {
    link.modules = ((previous['ModuleConfigurationList'] ?? []) as Array<typeof A>).map((m) => wire(m.Name));
    const result = await update(desired, previous);
    expect(calls()).toHaveLength(expected.length);
    expect(calls()).toEqual(expect.arrayContaining(expected));
    expect(pending).toBeUndefined();
    const modules = (desired['ModuleConfigurationList'] ?? []) as Array<typeof A>;
    expect(link.modules.map((m) => m['name'])).toEqual(modules.map((m) => m.Name));
    expect([rates(link.error), link.tags['P']]).toEqual([desired['LinkLogSettings'], (desired['Tags'] as Bag[])[0]!['Value']]);
    expect(result.wasReplaced).toBe(false);
    expect(result.leftUnsettled).toBeUndefined();
  });

  it.each([
    ['', { ResponderErrorMasking: [] }],
    [' with a customer id', { ResponderErrorMasking: [], CustomerProvidedId: 'c' }],
  ])('sends new modules without asking Cloud Control%s', async (_, attributes) => {
    link.attributes = attributes;
    const { ResponderErrorMasking: __, ...declared } = attributes as Bag;
    const extra = Object.keys(declared).length > 0 ? { LinkAttributes: declared } : {};
    await update(bag(2, [A], '1', extra), bag(1, undefined, '1', extra));
    expect(patches()).toEqual([]);
    expect(kinds().toSorted()).toEqual(['UpdateLink', 'UpdateLinkModuleFlow']);
  });

  /** The record holds the reference of a secret, the update its value. */
  it.each([
    ['unchanged', new Set(['LinkLogSettings']), ['UpdateLink']],
    ['changed', new Set(['LinkLogSettings', LIST]), ['UpdateLink', 'UpdateLinkModuleFlow']],
  ])('modules with a secret, which the engine calls %s', async (_, changedProperties, expected) => {
    link.modules = [wire('a')];
    const recorded = { ...A, Version: '{{resolve:secretsmanager:s:SecretString:k}}' };
    await update(bag(2, [A]), bag(1, [recorded]), {
      changedProperties,
      maskSecrets: (text: string) => text.replaceAll('v1', '***'),
    });
    expect(kinds().toSorted()).toEqual(expected);
  });

  it('names as written only what it sent', async () => {
    const result = await update(bag(2, [A], '1', ON), bag(1, [A], '1', ON));
    expect(result.sentTopLevelKeys).toEqual(['LinkLogSettings']);
    expect(result.leftOutProperties?.toSorted()).toEqual(['HttpResponderAllowed', 'ModuleConfigurationList']);
  });

  it.each<[string, Bag, Bag]>([
    ['HttpResponderAllowed', bag(2, [A], '1', ON), bag(1, [A], '1', { HttpResponderAllowed: false })],
    ['a new HttpResponderAllowed', bag(1, [A], '1', ON), bag(1, [A])],
    ['LinkAttributes', bag(2, [A], '1', { LinkAttributes: { CustomerProvidedId: 'c' } }), bag(1, [A])],
    ['an unknown module member', bag(1, [{ ...A, New: 1 }]), bag(1)],
    ['an unknown log member', bag(1, [], '1', { LinkLogSettings: { ApplicationLogs: { New: 1 } } }), bag(1, [])],
  ])('keeps the refusal of a change of %s, with nothing sent', async (_, desired, previous) => {
    await expect(update(desired, previous)).rejects.toThrow(
      'cdkd can change its Tags, LinkLogSettings (but not remove it), ModuleConfigurationList'
    );
    expect(kinds()).toEqual([]);
  });

  it('waits for an update that already runs before it sends its own', async () => {
    pending = { reads: 3, land: () => undefined };
    await update(bag(2), bag(1));
    expect(link.error).toBe(2);
  });

  it('does not take a read from before the update for its end', async () => {
    staleReads = 2;
    const result = await update(bag(2, [A]), bag(1));
    expect(result.leftUnsettled).toBeUndefined();
    expect([link.error, link.modules]).toEqual([2, [wire('a')]]);
  });

  it('reads again after a throttled read', async () => {
    let throttled = 0;
    service.mockImplementation((command: Command) => {
      if (command.constructor.name === 'GetLinkCommand' && pending && throttled++ < 2) {
        throw Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException', $metadata: { httpStatusCode: 429 } });
      }
      return rtbFabric(command);
    });
    await update(bag(2), bag(1));
    expect(link.error).toBe(2);
  });

  it('reports an update that ended without the sent modules', async () => {
    fails = 'keeps ACTIVE';
    const warn = vi.spyOn(provider['logger'], 'warn').mockImplementation(() => undefined);
    const result = await update(bag(1, [A]), bag(1));
    expect(result.leftUnsettled).toEqual(['ModuleConfigurationList']);
    expect(warn.mock.calls.flat().join()).toContain("did not confirm the link's new ModuleConfigurationList");
    link.modules = [];
    await expect(update(bag(1, [A]), bag(1), { replayingState: true })).rejects.toThrow('did not confirm');
  });

  it('fails with a link that turns FAILED, and marks what it sent', async () => {
    fails = 'turns FAILED';
    const markUnsettled = vi.fn();
    await expect(update(bag(2), bag(1), { markUnsettled })).rejects.toThrow('reports that the update of the link failed');
    expect(markUnsettled.mock.calls).toEqual([['LinkLogSettings']]);
  });

  it('marks only the calls AWS took when a later one is refused', async () => {
    refuse = { UpdateLinkModuleFlow: { status: 400 } };
    const markUnsettled = vi.fn();
    await expect(update(bag(2, [A], '2'), bag(1), { markUnsettled })).rejects.toThrow('UpdateLinkModuleFlowCommand refused');
    expect([link.error, link.modules]).toEqual([2, []]);
    expect(markUnsettled.mock.calls).toEqual([['LinkLogSettings']]);
    expect(link.tags).toEqual({ P: '1' });
  });

  it('sends unchanged modules again when a failed update left them unsettled', async () => {
    link.modules = [wire('b')];
    virtualClock();
    const { ModuleConfigurationList: recorded, ...previous } = bag(1, [A]);
    const result = await update(bag(1, [A]), previous, {
      unsettledProperties: new Set(['ModuleConfigurationList']),
      unsettledRecordedValues: { ModuleConfigurationList: recorded },
    });
    expect(link.modules).toEqual([wire('a')]);
    expect(result.leftUnsettled).toBeUndefined();
  });

  it('settles an unchanged HttpResponderAllowed that a failed update left unsettled', async () => {
    virtualClock();
    const { HttpResponderAllowed: recorded, ...previous } = bag(1, [], '1', ON);
    const result = await update(bag(2, [], '1', ON), previous, {
      unsettledProperties: new Set(['HttpResponderAllowed']),
      unsettledRecordedValues: { HttpResponderAllowed: recorded },
    });
    expect(result.leftUnsettled).toBeUndefined();
    expect(calls()).toEqual([logs(2)]);
  });

  it.each<[string, Bag, Context]>([
    ['a retry', bag(1, [A]), {}],
    ['a removal', bag(1), { unsettledItems: new Map([[LIST, new Set(['a'])]]) }],
  ])('%s that RTB Fabric never shows as done stays unsettled', async (_, desired, context) => {
    vi.spyOn(provider['logger'], 'warn').mockImplementation(() => undefined);
    fails = 'keeps ACTIVE';
    link.modules = [wire('a', 9)];
    virtualClock();
    const result = await update(desired, bag(1), { ...context, unsettledProperties: new Set(['ModuleConfigurationList']) });
    expect(result.leftUnsettled).toEqual(['ModuleConfigurationList']);
    expect(kinds().length).toBeGreaterThan(1);
  });

  /**
   * Every route that reads the record of what an update added x who holds the module `a`, or a late
   * one. `b` is always set by hand, and no route may take it out unless it sends a new list.
   */
  const MARK = { unsettledProperties: new Set([LIST]) };
  const BOTH = { ...MARK, unsettledItems: new Map([[LIST, new Set(['a'])]]) };
  const replay = { replayingState: true } as const;
  const sentA = { [LIST]: [A] };
  type Marks = 'added' | 'was there' | 'nothing marked';
  const ROUTES: Record<string, (marks: Marks) => [Bag, Context]> = {
    'own rollback': (marks) => [bag(1), { ...marked(marks), ...replay, unsettledForwardValues: sentA }],
    '--revert-failed': (marks) => [
      bag(1, [A]),
      { ...marked(marks), ...replay, previousIsAttempted: true, unsettledRecordedValues: sentA },
    ],
    'the next deploy after a failed one': (marks) => [bag(1), { ...marked(marks), sentByFailedUpdates: [sentA] }],
    // The deploy succeeded without a confirmation, so no failed update holds what it sent.
    'the next deploy after an unconfirmed one': (marks) => [bag(1), marked(marks)],
  };
  const marked = (marks: Marks): Context => (marks === 'added' ? BOTH : marks === 'was there' ? MARK : {});
  it.each(
    Object.keys(ROUTES).flatMap((route) =>
      (['added', 'was there', 'nothing marked'] as const).flatMap((marks) =>
        (['a', 'b', 'a,b', ''] as const).map((held) => [route, marks, held] as const)
      )
    )
  )('%s without the list, a %s, the link holds [%s]', async (route, marks, held) => {
    virtualClock();
    const warn = vi.spyOn(provider['logger'], 'warn').mockImplementation(() => undefined);
    const live = held.split(',').filter(Boolean);
    link.modules = live.map((name) => wire(name));
    const [previous, context] = ROUTES[route]!(marks);
    const result = await update(bag(1), previous, context);
    const kept = marks === 'added' ? live.filter((name) => name !== 'a') : live;
    expect(link.modules).toEqual(kept.map((name) => wire(name)));
    const said = warn.mock.calls.flat().join();
    // An update that marked nothing sent nothing: there is nothing to say either.
    const unmarkedReplay = marks === 'nothing marked';
    expect(said.includes(`keeps ${kept.join(', ')} in its`)).toBe(kept.length > 0 && !unmarkedReplay && silent(route, marks) === false);
    expect(said.includes('A failed update sent a too')).toBe(
      marks === 'was there' && live.includes('a') && !silent(route, marks)
    );
    expect(result.leftUnsettled).toBeUndefined();
    if (unmarkedReplay) expect(kinds()).toEqual([]);
    // One that did not land yet is superseded by a later send.
    if (marks === 'added') expect(kinds()).toEqual(['UpdateLinkModuleFlow']);
  });
  /** Nothing names a module to this route, so it has nothing to look for. */
  const silent = (route: string, marks: Marks) =>
    marks === 'was there' && route === 'the next deploy after an unconfirmed one';

  it.each<[string, string[], string[], Context, string[]]>([
    ['no record, when the marks were lost', ['a', 'b'], ['a'], { ...replay, previousIsAttempted: 'marks-lost' }, ['a', 'b']],
    ['what is left of the record, when the marks were lost', ['a', 'b'], ['a'], { ...BOTH, ...replay, previousIsAttempted: 'marks-lost' }, ['b']],
    ['the previous side, on a clean removal', ['a', 'b'], ['a'], {}, ['b']],
    ['the previous side, with nothing set by hand', ['a'], ['a'], {}, []],
    ['the previous side, with only other modules left', ['b'], ['a'], {}, ['b']],
  ])('a removal goes by %s', async (_, held, previous, context, kept) => {
    virtualClock();
    link.modules = held.map((name) => wire(name));
    vi.spyOn(provider['logger'], 'warn').mockImplementation(() => undefined);
    await update(bag(1), bag(1, previous.map((name) => module(name))), context);
    expect(link.modules.map((m) => m['name'])).toEqual(kept);
  });

  it('a removal takes out what the record or a retry holds, after a failed update', async () => {
    link.modules = [wire('a'), wire('b'), wire('c')];
    virtualClock();
    vi.spyOn(provider['logger'], 'warn').mockImplementation(() => undefined);
    await update(bag(1), bag(1), {
      ...MARK,
      unsettledRecordedValues: { [LIST]: [B] },
      unsettledItems: new Map([[LIST, new Set(['a'])]]),
    });
    expect(link.modules).toEqual([wire('c')]);
  });

  it.each<[string, string[] | undefined, string[], Context | undefined]>([
    ['forward, gains a', undefined, ['a'], undefined],
    ['forward, changes b to a', ['b'], ['a'], undefined],
    ['a retry', undefined, ['a'], { ...BOTH, sentByFailedUpdates: [sentA] }],
    ['drift --revert', undefined, ['a'], { desiredFromAwsReadback: true } as Context],
  ])('%s: a new list replaces the whole, and names what was set by hand', async (_, previous, desired, context) => {
    virtualClock();
    const warn = vi.spyOn(provider['logger'], 'warn').mockImplementation(() => undefined);
    link.modules = [...(previous ?? []), 'manual'].map((name) => wire(name));
    const listOf = (names?: string[]) => names?.map((name) => module(name));
    await update(bag(1, listOf(desired)), bag(1, listOf(previous)), context);
    expect(link.modules.map((m) => m['name'])).toEqual(desired);
    expect(warn.mock.calls.flat().join()).toContain('it takes out manual,');
  });

  /**
   * One rule for every replay: the restored modules and what no record proves the failed update
   * added, each where the link has it. `m` is set by hand, `x` was added by the failed update.
   */
  const X = { ...MARK, unsettledItems: new Map([[LIST, new Set(['x'])]]) };
  const NOTHING = [] as string[];
  const REPLAYS: ReadonlyArray<readonly [string, string[], string[], string[], Context, string[], string[]]> = [
    // what, live, forward or attempted side, restored, context, expected, kept
    ['own rollback, x added over m', ['a', 'm', 'x'], ['a', 'm', 'x'], ['a'], X, ['a', 'm'], ['m']],
    ['own rollback, x declared and landed', ['a', 'x'], ['a', 'x'], ['a'], X, ['a'], NOTHING],
    ['own rollback, a dropped', ['m', 'x'], ['x'], ['a'], X, ['m', 'a'], ['m']],
    ['own rollback, a removal that never went out', ['a', 'm'], [], ['a'], MARK, ['a', 'm'], ['m']],
    ['--revert-failed, x added over m', ['a', 'm', 'x'], ['a', 'm', 'x'], ['a'], { ...X, previousIsAttempted: true }, ['a', 'm'], ['m']],
    ['--revert-failed, a removal that never went out', ['m', 'a'], [], ['a'], { ...MARK, previousIsAttempted: true }, ['m', 'a'], ['m']],
    ['marks lost, x and m cannot be told apart', ['a', 'm', 'x'], ['a', 'x'], ['a'], { previousIsAttempted: 'marks-lost' }, ['a', 'm', 'x'], ['m', 'x']],
    ['marks lost, a dropped', ['m'], [], ['a'], { previousIsAttempted: 'marks-lost' }, ['m', 'a'], ['m']],
    ['a completed update, which proves x by its template', ['a', 'm', 'x'], ['a', 'x'], ['a'], {}, ['a', 'm'], ['m']],
    ['a completed update that dropped a', ['m'], [], ['a'], {}, ['m', 'a'], ['m']],
    ['a completed update that reordered', ['b', 'm', 'a'], ['b', 'a'], ['a', 'b'], {}, ['a', 'm', 'b'], ['m']],
  ];
  it.each(REPLAYS)('a replay of %s', async (_, held, forward, restored, context, expected, kept) => {
    virtualClock();
    const warn = vi.spyOn(provider['logger'], 'warn').mockImplementation(() => undefined);
    // RTB Fabric holds more of a module set by hand than a template can say.
    const byHand = (name: string) => ({ ...wire(name), dependsOn: ['z'], moduleParameters: { rateLimiter: { tps: 5 } } });
    link.modules = held.map((name) => (name === 'm' ? byHand(name) : wire(name)));
    const listOf = (names: string[]) => (names.length > 0 ? names.map((name) => module(name)) : undefined);
    const attempted = { [LIST]: listOf(forward) };
    const marks = context.unsettledProperties === undefined;
    const result = await update(bag(1, listOf(restored)), bag(1, listOf(forward)), {
      ...replay,
      ...context,
      ...(!marks && (context.previousIsAttempted ? { unsettledRecordedValues: attempted } : { unsettledForwardValues: attempted, unsettledRecordedValues: { [LIST]: listOf(restored) } })),
    });
    expect(link.modules).toEqual(expected.map((name) => (name === 'm' ? byHand(name) : wire(name))));
    expect(kinds()).toEqual(expected.join() === held.join() ? [] : ['UpdateLinkModuleFlow']);
    const said = warn.mock.calls.flat().join();
    expect(said.includes(`the link keeps ${kept.join(', ')} in its`)).toBe(kept.length > 0);
    expect(said).not.toContain('it takes out');
    expect(result.leftUnsettled).toBeUndefined();
  });

  it.each([
    ['a value', { ...wire('a', 9) }],
    ['a member the record does not declare', { ...wire('a'), dependsOn: ['m'] }],
  ])('a replay sends the list when a module it restores differs by %s', async (_, held) => {
    virtualClock();
    vi.spyOn(provider['logger'], 'warn').mockImplementation(() => undefined);
    link.modules = [held, wire('m')];
    await update(bag(1, [A]), bag(1), { ...MARK, ...replay });
    expect(calls()).toEqual([flow(wire('a'), wire('m'))]);
  });

  it('a module added and then changed, neither confirmed, goes with the list', async () => {
    vi.spyOn(provider['logger'], 'warn').mockImplementation(() => undefined);
    virtualClock();
    fails = 'keeps ACTIVE';
    updateReads = 0;
    const names = new Set<string>();
    const markAttempted = (_: string, items: readonly string[]) => items.forEach((name) => names.add(name));
    const first = await update(bag(1, [A]), bag(1), { markAttempted });
    expect([first.leftUnsettled, [...names]]).toEqual([[LIST], ['a']]);
    // It lands late, so the second deploy finds it and adds nothing.
    link.modules = [wire('a')];
    names.clear();
    const second = await update(bag(1, [module('a', 9)]), bag(1), { ...BOTH, markAttempted });
    expect([second.leftUnsettled, [...names]]).toEqual([[LIST], []]);
    fails = undefined;
    await update(bag(1), bag(1), BOTH);
    expect(link.modules).toEqual([]);
  });

  it.each([
    ['the link still updates', 1000, 'PENDING_UPDATE'],
    ['the link cannot be read', 0, undefined],
  ])('sends no tags while %s', async (_, reads, status) => {
    updateReads = reads;
    let sent = false;
    service.mockImplementation((command: Command) => {
      if (sent && !status && command.constructor.name === 'GetLinkCommand') {
        throw Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException', $metadata: { httpStatusCode: 429 } });
      }
      sent ||= command.constructor.name === 'UpdateLinkModuleFlowCommand';
      return rtbFabric(command);
    });
    const [markUnsettled, markAttempted] = [vi.fn(), vi.fn()];
    await expect(update(bag(1, [A], '2'), bag(1), { markUnsettled, markAttempted })).rejects.toThrow(
      'is still updating the link, or cdkd cannot read it, so the new Tags was not sent'
    );
    expect(kinds()).toEqual(['UpdateLinkModuleFlow']);
    expect([markUnsettled.mock.calls, markAttempted.mock.calls]).toEqual([[[LIST]], [[LIST, ['a']]]]);
  });

  /** The first module of a link, over what was set by hand; then its replay from the marks it left. */
  it.each([
    ['is refused, over a hand-set a', 'UpdateLinkModuleFlow', ['a'], [], []],
    ['is refused', 'UpdateLinkModuleFlow', [], [], []],
    ['applies before a refused tag, over a hand-set a', 'TagResource', ['a'], [LIST], []],
    ['applies before a refused tag', 'TagResource', [], [LIST], ['a']],
  ])('a module that %s, then rollback --revert-failed', async (_, refused, byHand, marks, added) => {
    virtualClock();
    vi.spyOn(provider['logger'], 'warn').mockImplementation(() => undefined);
    link.modules = byHand.map((name) => wire(name));
    refuse = { [refused]: { status: 400 } };
    const [names, items] = [new Set<string>(), new Map<string, Set<string>>()];
    await expect(
      update(bag(1, [A], '2'), bag(1), {
        markUnsettled: (name) => void names.add(name),
        markAttempted: (path, of) => void items.set(path, new Set(of)),
      })
    ).rejects.toThrow('refused');
    expect([[...names].filter((name) => name === LIST), [...(items.get(LIST) ?? [])]]).toEqual([marks, added]);
    refuse = {};
    await update(bag(1), bag(1, [A], '2'), {
      ...replay,
      previousIsAttempted: true,
      unsettledRecordedValues: { ...sentA, Tags: tags('2') },
      ...(names.size > 0 && { unsettledProperties: names }),
      ...(items.size > 0 && { unsettledItems: items }),
    });
    expect(link.modules.map((m) => m['name'])).toEqual(byHand);
  });

  it('a module AWS took and never showed stays on the record, and the next deploy takes it out', async () => {
    staleReads = 1000;
    vi.spyOn(provider['logger'], 'warn').mockImplementation(() => undefined);
    const markAttempted = vi.fn();
    const properties = bag(1, [A]);
    const result = await update(properties, bag(1), { markAttempted });
    expect(markAttempted.mock.calls).toEqual([[LIST, ['a']]]);
    expect(result.leftUnsettled).toEqual([LIST]);
    expect(result.effectiveProperties?.[LIST]).toBeUndefined();
    pending!.land();
    pending = undefined;
    staleReads = 0;
    virtualClock();
    await update(bag(1), bag(1), {
      unsettledProperties: new Set(result.leftUnsettled),
      unsettledItems: new Map([[LIST, new Set(markAttempted.mock.calls[0]![1] as string[])]]),
    });
    expect(link.modules).toEqual([]);
  });

  it.each([
    [5, undefined],
    [6, [LIST]],
  ])('takes %i reads from before the update for old ones', async (reads, left) => {
    staleReads = reads;
    vi.spyOn(provider['logger'], 'warn').mockImplementation(() => undefined);
    const result = await update(bag(1, [A]), bag(1));
    expect(result.leftUnsettled).toEqual(left);
  });

  it('keeps the mark when the modules cannot be read back', async () => {
    const warn = vi.spyOn(provider['logger'], 'warn').mockImplementation(() => undefined);
    virtualClock();
    let sent = false;
    service.mockImplementation((command: Command) => {
      if (sent && !pending && command.constructor.name === 'GetLinkCommand') {
        throw Object.assign(new Error('denied'), { name: 'AccessDeniedException', $metadata: { httpStatusCode: 403 } });
      }
      sent ||= command.constructor.name === 'UpdateLinkModuleFlowCommand';
      return rtbFabric(command);
    });
    const context = { unsettledProperties: new Set(['ModuleConfigurationList']) };
    const result = await update(bag(1, [A]), bag(1), context);
    expect(result.leftUnsettled).toEqual(['ModuleConfigurationList']);
    expect(warn.mock.calls.flat().join()).toContain('ModuleConfigurationList');
  });

  it('sends nothing beside an update that does not end', async () => {
    link.status = 'PENDING_UPDATE';
    const markUnsettled = vi.fn();
    await expect(update(bag(2), bag(1), { markUnsettled })).rejects.toThrow('is still updating the link, or cdkd cannot read it');
    expect(calls()).toEqual([]);
    expect(markUnsettled).not.toHaveBeenCalled();
  });

  it('fails at once on a read error that is not transient, before any write', async () => {
    refuse = { GetLink: { status: 403 } };
    await expect(update(bag(2), bag(1))).rejects.toThrow('GetLinkCommand refused');
    expect(service).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['before the first call', 0, []],
    ['between two calls', 1, ['UpdateLink']],
    ['during the last read, before the tags', 2, ['UpdateLink', 'UpdateLinkModuleFlow']],
  ])('stops on a Ctrl-C %s', async (_, after, sent) => {
    beginCommandInterruptScope();
    const others = () => undefined;
    process.on('SIGINT', others);
    service.mockImplementation((command: Command) => {
      const answer = rtbFabric(command);
      if (command.constructor.name === 'GetLinkCommand' && !pending && kinds().length === after) process.emit('SIGINT');
      return answer;
    });
    await expect(update(bag(2, [A], '2'), bag(1))).rejects.toThrow('interrupted by user');
    process.off('SIGINT', others);
    disarmInterruptWatchForTests();
    expect(kinds()).toEqual(sent);
  });

  it('stops waiting on a Ctrl-C while the last update runs, and keeps its mark', async () => {
    beginCommandInterruptScope();
    const others = () => undefined;
    process.on('SIGINT', others);
    let reads = 0;
    const markUnsettled = vi.fn();
    service.mockImplementation((command: Command) => {
      const answer = rtbFabric(command);
      if (pending && command.constructor.name === 'GetLinkCommand' && ++reads === 3) process.emit('SIGINT');
      return answer;
    });
    await expect(update(bag(1, [A], '2'), bag(1), { markUnsettled })).rejects.toThrow('interrupted by user');
    process.off('SIGINT', others);
    disarmInterruptWatchForTests();
    expect([reads, kinds(), markUnsettled.mock.calls]).toEqual([3, ['UpdateLinkModuleFlow'], [[LIST]]]);
  });

  it('waits no longer than --resource-timeout allows', async () => {
    updateReads = 100;
    vi.spyOn(provider['logger'], 'warn').mockImplementation(() => undefined);
    setResolvedResourceTimeouts({ globalMs: 60_000 });
    const result = await withResourceDeadline(() => update(bag(1, [A]), bag(1)), {
      warnAfterMs: 50_000,
      timeoutMs: 60_000,
      onTimeout: () => new Error('deadline fired'),
    });
    clearResolvedResourceTimeouts();
    expect(result.leftUnsettled).toEqual([LIST]);
    const reads = service.mock.calls.filter(([c]) => (c as Command).constructor.name === 'GetLinkCommand').length;
    expect(reads).toBeLessThan(20);
  });

  it('keeps the marks when Cloud Control cannot be read after the service took the change', async () => {
    const [markUnsettled, markAttempted] = [vi.fn(), vi.fn()];
    cc.mockImplementation(async (command: Command) => {
      if (link.modules.length > 0) throw Object.assign(new Error('denied'), { name: 'AccessDeniedException' });
      return cloudControl(command);
    });
    await expect(update(bag(1, [A]), bag(1), { markUnsettled, markAttempted })).rejects.toThrow();
    expect(link.modules).toEqual([wire('a')]);
    expect([markUnsettled.mock.calls, markAttempted.mock.calls]).toEqual([[[LIST]], [[LIST, ['a']]]]);
  });

  it.each([
    [{ sent: true }, true, {}],
    [{ sent: false }, true, { sentNothing: true }],
    [{ sent: false, leftOut: ['X'] }, true, { sentNothing: true, leftOutProperties: ['X'] }],
    [{ sent: true, model: { M: 1 } }, false, { attributes: { M: 1 } }],
    [{ sent: true, model: {}, unsettled: ['X'] }, false, { attributes: {}, leftUnsettled: ['X'] }],
  ])('a step that answers %j', (step, whole, expected) => {
    const result = { physicalId: ARN, wasReplaced: false };
    expect(takeStepResult(result, step)).toBe(whole);
    expect(result).toEqual({ physicalId: ARN, wasReplaced: false, ...expected });
  });

  it.each([
    ['', undefined],
    [' beside a recorded value', { HttpResponderAllowed: true }],
  ])('converges after a refused change of LinkAttributes left them unsettled%s', async (_, recorded) => {
    virtualClock();
    // The engine fills the previous value from AWS, so that the removal is sent.
    const live = { LinkAttributes: { ResponderErrorMasking: [] } };
    const result = await update(bag(1, [A]), bag(1, undefined, '1', live), {
      unsettledProperties: new Set(['LinkAttributes', 'ModuleConfigurationList']),
      ...(recorded && { unsettledRecordedValues: recorded }),
    });
    expect(calls()).toEqual([flow(wire('a'))]);
    expect(result.leftUnsettled).toBeUndefined();
  });

  describe('that masks an error, whose model Cloud Control accepts', () => {
    const MASK = { LinkAttributes: { ResponderErrorMasking: [{ HttpCode: '204', Action: 'NO_BID' }] } };
    beforeEach(() => {
      link.attributes = MASK.LinkAttributes;
      refusesOnlyModules = true;
    });

    it('sends the modules through the service, and never asks Cloud Control', async () => {
      const markUnsettled = vi.fn();
      const result = await update(bag(2, [A], '1', MASK), bag(1, undefined, '1', MASK), { markUnsettled });
      expect(patches()).toEqual([]);
      expect(kinds().toSorted()).toEqual(['UpdateLink', 'UpdateLinkModuleFlow']);
      expect(result.leftUnsettled).toBeUndefined();
    });

    it('warns of a module set by hand that a changed list takes out', async () => {
      link.modules = [wire('a'), wire('manual')];
      const warn = vi.spyOn(provider['logger'], 'warn').mockImplementation(() => undefined);
      await update(bag(1, [B], '1', MASK), bag(1, [A], '1', MASK));
      expect(patches()).toEqual([]);
      expect(link.modules).toEqual([wire('b')]);
      expect(warn.mock.calls.flat().join()).toContain('it takes out manual,');
    });

    // Cloud Control would answer the removal of what its read does not show with a success.
    it('takes the whole list out without asking Cloud Control', async () => {
      link.modules = [wire('a')];
      const result = await update(bag(1, undefined, '2', MASK), bag(1, [A], '1', MASK));
      expect(patches()).toEqual([]);
      expect(calls()).toEqual([flow(), ['TagResource', { resourceArn: ARN, tags: { P: '2' } }]]);
      expect(result.sentTopLevelKeys).toEqual(['Tags']);
      expect(result.sentNothing).toBeUndefined();
    });

    it('explains the refusal of its LinkAttributes, and marks nothing', async () => {
      const markUnsettled = vi.fn();
      const other = { LinkAttributes: { ...MASK.LinkAttributes, CustomerProvidedId: 'c' } };
      await expect(
        update(bag(1, [], '1', other), bag(1, [], '1', MASK), { markUnsettled })
      ).rejects.toThrow('To change another property, replace the resource.');
      expect(kinds()).toEqual([]);
      expect(markUnsettled).not.toHaveBeenCalled();
    });
  });

  it('a rollback puts back what a completed update changed', async () => {
    link = { ...link, error: 2, modules: [wire('b')], tags: { P: '2' } };
    await update(bag(1, [A, B], '1', ON), bag(2, [B], '2', ON), { replayingState: true });
    expect([link.error, link.modules, link.tags]).toEqual([1, [wire('a'), wire('b')], { P: '1' }]);
  });

  it('a drift revert puts back what changed and what AWS never reads back', async () => {
    link = { ...link, error: 7, modules: [wire('b')] };
    const live = { ...FIXED, LinkLogSettings: rates(7), Tags: tags('1'), LinkAttributes: { ResponderErrorMasking: [] } };
    const desired = { ...live, ...ON, LinkLogSettings: rates(1), ModuleConfigurationList: [A] };
    await update(desired, live, { desiredFromAwsReadback: true } as Context);
    expect(calls()).toEqual([logs(1), flow(wire('a'))]);
    expect(link.modules).toEqual([wire('a')]);
  });

  it('compares the rates as the 32-bit floats AWS keeps, and lets AWS add members', () => {
    const { shows } = SERVICE_UPDATES.get(TYPE)!;
    const live = [{ ...module('a', Math.fround(0.1)), DependsOn: [] }];
    expect(shows('ModuleConfigurationList', [module('a', 0.1)], live)).toBe(true);
    expect(shows('ModuleConfigurationList', [module('a', 0.2)], live)).toBe(false);
    expect(shows('ModuleConfigurationList', [], live)).toBe(false);
    expect(shows('ModuleConfigurationList', [module('b', 0.1)], live)).toBe(false);
  });

  it.each<[string, Bag, Bag, boolean]>([
    ['DependsOn still there', { DependsOn: ['b'] }, { DependsOn: ['b'] }, false],
    ['DependsOn empty', { DependsOn: ['b'] }, { DependsOn: [] }, true],
    ['DependsOn gone', { DependsOn: ['b'] }, {}, true],
    ['a member nobody declared', {}, { DependsOn: ['b'] }, true],
    ['another parameter still there', { ModuleParameters: { NoBid: { PassThroughPercentage: 5, Reason: 'r' } } }, { ModuleParameters: { NoBid: { PassThroughPercentage: 5, Reason: 'r' } } }, false],
    ['another parameter at its default', { ModuleParameters: { NoBid: { PassThroughPercentage: 5, ReasonCode: 3 } } }, { ModuleParameters: { NoBid: { PassThroughPercentage: 5, ReasonCode: 0 } } }, true],
  ])('a dropped member of a module: %s', (_, declared, held, shown) => {
    const { shows } = SERVICE_UPDATES.get(TYPE)!;
    const previous = [B, { ...A, ...declared }];
    // The module moved in the list, so its own earlier entry decides.
    expect(shows(LIST, [A], [{ ...A, ...held }], previous)).toBe(shown);
  });

  it('waits for the update that drops a member of a module', async () => {
    link.modules = [{ ...wire('a'), dependsOn: ['b'] }];
    staleReads = 2;
    updateReads = 0;
    await update(bag(1, [A]), bag(1, [{ ...A, DependsOn: ['b'] }]));
    expect(link.modules).toEqual([wire('a')]);
  });

  it.each([
    ['only reads from before the update', 6, undefined, [LIST]],
    ['a value of AWS in its place, once the update ran', 0, ['aws'], undefined],
  ])('a dropped member of a module, after %s', async (_, reads, dependsOn, left) => {
    link.modules = [{ ...wire('a'), dependsOn: ['b'] }];
    staleReads = reads;
    updateReads = 2;
    vi.spyOn(provider['logger'], 'warn').mockImplementation(() => undefined);
    service.mockImplementation((command: Command) => {
      const input = command.input['modules'] && dependsOn
        ? { ...command.input, modules: (command.input['modules'] as Bag[]).map((m) => ({ ...m, dependsOn })) }
        : command.input;
      return rtbFabric({ constructor: { name: command.constructor.name }, input });
    });
    const result = await update(bag(1, [A]), bag(1, [{ ...A, DependsOn: ['b'] }]));
    expect(result.leftUnsettled).toEqual(left);
  });

  describe('a Ctrl-C between two tag calls', () => {
    const many = (from: number, count: number) =>
      Array.from({ length: count }, (_, i) => ({ Key: `k${from + i}`, Value: 'v' }));
    it.each([
      // A key swap at the tag limit takes a key out first.
      ['before the first untag', many(0, 50), many(1, 50), 0, []],
      ['after the first untag', many(0, 50), many(1, 50), 1, ['UntagResource']],
      ['between the tag and the untag', many(0, 1), many(1, 1), 1, ['TagResource']],
    ])('%s', async (_, before, after, sent, expected) => {
      beginCommandInterruptScope();
      const others = () => undefined;
      process.on('SIGINT', others);
      link.tags = Object.fromEntries(before.map(({ Key, Value }) => [Key, Value]));
      if (sent === 0) {
        cc.mockImplementation(async (command: Command) => {
          const answer = cloudControl(command);
          if (command.constructor.name === 'GetResourceCommand') process.emit('SIGINT');
          return answer;
        });
      }
      service.mockImplementation((command: Command) => {
        const answer = rtbFabric(command);
        if (sent > 0 && kinds().length === sent) process.emit('SIGINT');
        return answer;
      });
      const of = (Tags: Bag[]) => ({ ...bag(1, [A]), Tags });
      const run = update(of(after), of(before)).catch((error: unknown) => error);
      const outcome = await run;
      process.off('SIGINT', others);
      disarmInterruptWatchForTests();
      expect(String(outcome)).toContain('interrupted by user');
      expect(kinds()).toEqual(expected);
    });
  });

  /** Members of an SDK schema: `[kind, , , , names, schemas]`, kind 1 a list, 3 or 4 a structure. */
  function shapeOf(schema: unknown): LinkShape {
    const node: unknown = typeof schema === 'function' ? (schema as () => unknown)() : schema;
    if (!Array.isArray(node)) return typeof node === 'number' && (node & 64) !== 0 ? ['scalar'] : 'scalar';
    if (Array.isArray(node[0]) || typeof node[0] === 'function') return shapeOf(node[0]);
    if (node[0] === 0) return 'scalar';
    if (node[0] === 1) return [shapeOf(node[4])];
    expect([3, 4]).toContain(node[0]);
    return Object.fromEntries(
      (node[4] as string[]).map((name, i) => [
        name.charAt(0).toUpperCase() + name.slice(1),
        shapeOf((node[5] as unknown[])[i]),
      ])
    );
  }

  it('knows exactly the module members the SDK sends and the template can hold', () => {
    const request = shapeOf(UpdateLinkModuleFlowRequest$) as Record<string, LinkShape>;
    const [sdk] = request['Modules'] as readonly [Record<string, Record<string, LinkShape>>];
    // CloudFormation's schema has no rate limiter.
    const { RateLimiter, ...parameters } = sdk['ModuleParameters']!;
    expect(RateLimiter).toBeDefined();
    expect({ ...sdk, ModuleParameters: parameters }).toEqual(LINK_MODULE_SHAPE);
  });
});
