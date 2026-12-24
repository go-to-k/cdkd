/**
 * Cloud Control reads an Auto Scaling group's `NotificationConfiguration` back as
 * `NotificationConfigurations`, so the deploy after a failed update has to look there.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const { ccSend, cfnSend, warned } = vi.hoisted(() => ({
  ccSend: vi.fn(),
  cfnSend: vi.fn(),
  warned: vi.fn(),
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: ccSend, config: { region: () => Promise.resolve('us-east-1') } },
    cloudFormation: { send: cfnSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));
vi.mock('../../../src/utils/logger.js', () => {
  const child = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: warned,
    error: vi.fn(),
    child: () => child,
  };
  return { getLogger: () => child };
});

import {
  markAttemptedAliasEntries,
  withAliasesRead,
  withCcReadModelAliasOps,
} from '../../../src/provisioning/cc-read-model-aliases.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import {
  settleUnsettledPrevious,
  unsettledAfterUpdate,
} from '../../../src/deployment/unsettled-convergence.js';

type Bag = Record<string, unknown>;
type Op = { op: string; path: string; value?: unknown };
const TYPE = 'AWS::AutoScaling::AutoScalingGroup';
const ONE = { TopicARN: 'arn:aws:sns:us-east-1:123456789012:one', NotificationTypes: ['a', 'b'] };
const TWO = { TopicARN: 'arn:aws:sns:us-east-1:123456789012:two', NotificationTypes: ['a'] };
const BASE = { MinSize: '0', MaxSize: '1' };

const S = 'NotificationConfiguration';
const P = 'NotificationConfigurations';
const topicOf = (entry: Bag) => String(entry['TopicARN']);

/** What AWS holds after `ops`: a sent singular joins the list, a sent plural replaces it. */
function apply(ops: Op[], live: Bag[]): Bag[] {
  let list = live;
  for (const op of ops) {
    if (op.path === `/${P}`) list = op.op === 'remove' ? [] : (op.value as Bag[]);
    else if (op.path.startsWith(`/${P}/`)) throw new Error(`unexpected op ${op.path}`);
  }
  for (const op of ops) {
    if (op.path.startsWith(`/${S}/`)) throw new Error(`no parent for ${op.path}`);
    if (op.path !== `/${S}` || op.op === 'remove') continue;
    const sent = op.value as Bag;
    list = [...list.filter((entry) => topicOf(entry) !== topicOf(sent)), sent];
  }
  return list;
}

/** The deploy after a failed update that left `marks` unsettled. */
async function retry(args: {
  recorded: Bag;
  desired: Bag;
  live: Bag[];
  marks?: string[];
  attempted?: Record<string, string[]>;
  lands?: (send: number, seconds: number) => boolean;
  /** Added by someone else once the update is being confirmed. */
  later?: Bag;
}) {
  let live = args.live;
  let later = args.later;
  let start = Number.POSITIVE_INFINITY;
  const patches: Op[][] = [];
  ccSend.mockImplementation((command: { constructor: { name: string }; input: Bag }) => {
    switch (command.constructor.name) {
      case 'UpdateResourceCommand': {
        const ops = JSON.parse(String(command.input['PatchDocument'])) as Op[];
        patches.push(ops);
        if (args.lands?.(patches.length, (Date.now() - start) / 1000) !== false) live = apply(ops, live);
        return Promise.resolve({ ProgressEvent: { RequestToken: 'tok' } });
      }
      case 'GetResourceRequestStatusCommand':
        return Promise.resolve({
          ProgressEvent: { OperationStatus: 'SUCCESS', Identifier: 'asg' },
        });
      default:
        if (later !== undefined && Date.now() >= start + 20_000) {
          live = [...live, later];
          later = undefined;
        }
        return Promise.resolve({
          ResourceDescription: {
            Identifier: 'asg',
            Properties: JSON.stringify({ ...BASE, ...(live.length > 0 && { [P]: live }) }),
          },
        });
    }
  });
  const provider = new CloudControlProvider();
  provider.sleep = (ms: number) => {
    vi.setSystemTime(Date.now() + ms);
    return Promise.resolve();
  };
  const names = new Set(args.marks ?? [S]);
  const items = new Map(
    Object.entries(args.attempted ?? {}).map(([key, topics]) => [key, new Set(topics)] as const)
  );
  const recorded = { ...BASE, ...args.recorded };
  const desired = { ...BASE, ...args.desired };
  const previous = await settleUnsettledPrevious({
    provider,
    logicalId: 'Asg',
    physicalId: 'asg',
    resourceType: TYPE,
    recordedProperties: recorded,
    names,
    previous: recorded,
    desired,
    attemptedItems: items,
  });
  start = Date.now();
  const marked: Record<string, readonly string[]> = {};
  const result = await provider.update('Asg', 'asg', TYPE, desired, previous, {
    unsettledProperties: names,
    unsettledItems: items,
    unsettledRecordedValues: Object.fromEntries(
      Object.entries(recorded).filter(([key]) => names.has(key))
    ),
    markAttempted: (path, sent) => {
      marked[path] = sent;
    },
  });
  const waited = (Date.now() - start) / 1000;
  const kept = await unsettledAfterUpdate({
    provider,
    logicalId: 'Asg',
    physicalId: 'asg',
    resourceType: TYPE,
    recordedProperties: recorded,
    names,
    desired,
    attemptedItems: items,
  });
  return { patches, live, result, marked, waited, kept };
}

beforeEach(() => {
  warned.mockClear();
  vi.useFakeTimers({ toFake: ['Date'] });
  cfnSend.mockResolvedValue({ Schema: JSON.stringify({ properties: {} }) });
});
afterEach(() => {
  vi.useRealTimers();
});

const REMOVAL = [
  { op: 'remove', path: '/NotificationConfigurations' },
];

describe('AutoScalingGroup NotificationConfiguration after a failed update', () => {
  it.each<[string, Bag]>([
    ['the failed update added it', {}],
    ['the failed update was removing it', { NotificationConfiguration: ONE }],
  ])('a template without it clears the list when %s', async (_label, recorded) => {
    const { patches, live, result } = await retry({
      recorded,
      desired: {},
      live: [ONE],
      attempted: { [S]: [ONE.TopicARN] },
    });
    expect(patches).toEqual([REMOVAL]);
    expect(live).toEqual([]);
    expect(result.leftUnsettled).toBeUndefined();
  });

  it.each([
    ['had landed', [{ ...TWO, TopicARN: [TWO.TopicARN] }]],
    ['had not landed', [ONE]],
  ])('a change that %s is confirmed on the value AWS shows', async (_label, live) => {
    const done = await retry({
      recorded: { NotificationConfiguration: ONE },
      desired: { NotificationConfiguration: TWO },
      live,
      attempted: { [S]: [TWO.TopicARN] },
    });
    expect(done.live).toEqual([TWO]);
    expect(done.waited).toBe(60);
    expect(done.result.leftUnsettled).toBeUndefined();
    expect(warned).not.toHaveBeenCalled();
  });

  it('a change AWS never applies stays unsettled, with a warning', async () => {
    const { result } = await retry({
      recorded: { NotificationConfiguration: ONE },
      desired: { NotificationConfiguration: TWO },
      live: [ONE],
      lands: () => false,
    });
    expect(result.leftUnsettled).toEqual([S, P]);
    expect(warned).toHaveBeenCalledTimes(1);
  });

  it('an addition that did not land at first is sent again', async () => {
    const done = await retry({
      recorded: {},
      desired: { [S]: ONE },
      live: [],
      attempted: { [S]: [ONE.TopicARN] },
      lands: (send) => send > 1,
    });
    expect(done.patches).toHaveLength(2);
    expect(done.live).toEqual([ONE]);
    expect(done.result.leftUnsettled).toBeUndefined();
  });

  it('an entry that lands late beside a changed one is cleared', async () => {
    const done = await retry({
      recorded: {},
      desired: { [S]: ONE },
      live: [TWO],
      attempted: { [S]: [TWO.TopicARN] },
    });
    expect(done.live).toEqual([ONE]);
    expect(done.patches).toHaveLength(1);
  });

  it('a changed value leaves an entry of another writer in place, on a re-send too', async () => {
    const other = { ...ONE, TopicARN: 'arn:aws:sns:us-east-1:123456789012:other' };
    const done = await retry({
      recorded: { [S]: ONE },
      desired: { [S]: { ...ONE, NotificationTypes: ['b'] } },
      live: [ONE, other],
      lands: (send) => send > 1,
    });
    expect(done.patches).toHaveLength(2);
    expect(done.live).toContainEqual(other);
    expect(done.live).toHaveLength(2);
    expect(done.result.leftUnsettled).toBeUndefined();
    expect(warned).toHaveBeenCalledTimes(1);
  });

  it.each([[{ ...BASE }], [{ ...BASE, [P]: [] }]])('%j holds no notification', (model) => {
    const desired = { [S]: ONE };
    const sides = { desired, owners: [desired], attempted: undefined, unsettled: new Set([S]) };
    expect(withAliasesRead(TYPE, model, sides).live).toEqual({ ...BASE, [S]: null });
    expect(withAliasesRead(TYPE, {}, sides).live).toEqual({});
  });

  it('a template that declares both spellings has each compared', async () => {
    const both = { [S]: ONE, [P]: [TWO] };
    const settled = await retry({ recorded: both, desired: both, live: [ONE, TWO], marks: [S, P] });
    expect(settled.live).toHaveLength(2);
    expect(settled.result.leftUnsettled).toBeUndefined();
    expect(settled.kept).toEqual([]);
    const lost = await retry({
      recorded: both,
      desired: both,
      live: [ONE],
      marks: [S],
      lands: (send) => send > 1,
    });
    expect(lost.live).toHaveLength(2);
    expect(lost.result.leftUnsettled).toBeUndefined();
    expect(lost.kept).toEqual([]);
  });

  it('a topic name too long for the record is still known as sent', async () => {
    const long = { ...ONE, TopicARN: `arn:aws:sns:us-east-1:123456789012:${'x'.repeat(256)}` };
    const { marked } = await retry({ recorded: {}, desired: { [S]: long }, live: [] });
    const key = marked[S]![0]!;
    expect(key).toMatch(/^sha256:[0-9a-f]{64}$/);
    const done = await retry({
      recorded: {},
      desired: {},
      live: [long],
      attempted: { [S]: [key] },
    });
    expect(done.live).toEqual([]);
    expect(warned).not.toHaveBeenCalled();
  });

  it('one configuration with two topics is confirmed on the two entries AWS shows', async () => {
    const both = { ...TWO, TopicARN: [ONE.TopicARN, TWO.TopicARN] };
    const { live } = withAliasesRead(
      TYPE,
      { [P]: [{ ...TWO, TopicARN: ONE.TopicARN }, TWO] },
      { desired: { [S]: both }, owners: [], attempted: undefined, unsettled: new Set([S]) }
    );
    expect(live).toEqual({ [S]: both });
    const unequal = [ONE, TWO];
    expect(
      withAliasesRead(
        TYPE,
        { [P]: unequal },
        { desired: { [S]: both }, owners: [], attempted: undefined, unsettled: new Set([S]) }
      ).live
    ).toEqual({ [S]: unequal });
  });

  it('the update names the topics it sends, never a masked one', async () => {
    const { marked } = await retry({ recorded: {}, desired: { [S]: TWO }, live: [] });
    expect(marked).toEqual({ [S]: [TWO.TopicARN] });
    const sink = vi.fn();
    const ops = [{ op: 'add' as const, path: `/${P}`, value: [ONE, TWO] }];
    markAttemptedAliasEntries(TYPE, ops, { [P]: [ONE, TWO] }, {
      markAttempted: sink,
      maskSecrets: (text: string) => (text === ONE.TopicARN ? '***' : text),
    } as never);
    expect(sink.mock.calls).toEqual([[P, [TWO.TopicARN]]]);
  });

  it('sends the singular whole when both spellings are unsettled', () => {
    const member = { op: 'add' as const, path: `/${S}/TopicARN`, value: TWO.TopicARN };
    const list = { op: 'remove' as const, path: `/${P}` };
    expect(withCcReadModelAliasOps(TYPE, [member, list], { [S]: ONE }, { [S]: TWO })).toEqual([
      list,
      { op: 'add', path: `/${S}`, value: TWO },
    ]);
  });
});

/** ONE is what a successful deploy recorded and the template declares; TWO what the update sent. */
describe('recorded x attempted x desired x live after a failed update', () => {
  type Form = 'none' | 'singular' | 'plural';
  const forms: Form[] = ['none', 'singular', 'plural'];
  const bag = (form: Form, value: Bag): Bag =>
    form === 'none' ? {} : form === 'singular' ? { [S]: value } : { [P]: [value] };
  const OTHER = { ...ONE, TopicARN: 'arn:aws:sns:us-east-1:123456789012:other' };
  const lives: Record<string, Bag[]> = {
    none: [],
    one: [ONE],
    'one with other types': [{ ...ONE, NotificationTypes: ['z'] }],
    two: [ONE, TWO],
    'two, one with other types': [{ ...ONE, NotificationTypes: ['z'] }, TWO],
  };
  const rows = forms.flatMap((recorded) =>
    forms.flatMap((attempted) =>
      forms.flatMap((desired) =>
        Object.keys(lives).flatMap((shown) =>
          [true, false].flatMap((lands) =>
            [false, true].map((later) => ({ recorded, attempted, desired, shown, lands, later }))
          )
        )
      )
    )
  );
  // Neither side names a key: nothing is unsettled.
  const reachable = rows.filter((r) => r.recorded !== 'none' || r.attempted !== 'none');
  const name = (r: (typeof rows)[number]) =>
    `${r.recorded} / ${r.attempted} / ${r.desired} / ${r.shown}` +
    `${r.lands ? '' : ', first send lost'}${r.later ? ', another writer adds one' : ''}`;

  it.each(reachable.map((row) => [name(row), row] as const))('%s', async (_label, row) => {
    const { recorded, attempted, desired, lands, later } = row;
    const live = lives[row.shown]!;
    const keys = [bag(recorded, ONE), bag(attempted, TWO)].flatMap((b) => Object.keys(b));
    const sentKey = Object.keys(bag(attempted, TWO))[0];
    const done = await retry({
      recorded: bag(recorded, ONE),
      desired: bag(desired, ONE),
      live,
      marks: [...new Set(keys)],
      attempted: sentKey === undefined ? {} : { [sentKey]: [TWO.TopicARN] },
      lands: (_send, seconds) => lands || seconds > 0,
      ...(later && { later: OTHER }),
    });
    const owned = new Set([
      ...(recorded !== 'none' || desired === 'singular' ? [ONE.TopicARN] : []),
      ...(attempted !== 'none' ? [TWO.TopicARN] : []),
    ]);
    const want = desired === 'none' ? [] : [ONE];
    const foreign = live.filter((entry) => !owned.has(topicOf(entry)));
    const same = (list: Bag[]) => list.map((entry) => JSON.stringify(entry)).sort();
    const beside = (list: Bag[]) => [
      ...list.filter((entry) => !want.some((own) => topicOf(own) === topicOf(entry))),
      ...want,
    ];
    let expected: Bag[] = want;
    if (desired !== 'plural') {
      if (foreign.length > 0) expected = beside([...live, ...(later ? [OTHER] : [])]);
      // Cleared before the other writer came, or not at all.
      else if (later) expected = beside([...(lands ? [] : live), OTHER]);
    }
    expect(same(done.live)).toEqual(same(expected));
    expect(done.result.leftUnsettled).toBeUndefined();
    expect(done.kept).toEqual([]);
    const others = expected.filter((entry) => !want.some((own) => own === entry));
    const kept = warned.mock.calls.filter(([text]) => String(text).includes('AWS also holds'));
    expect(kept).toHaveLength(others.length > 0 ? 1 : 0);
    // The first warning names what AWS held then.
    if (others.length > 0 && !(foreign.length > 0 && later)) {
      for (const entry of others) expect(kept[0]![0]).toContain(topicOf(entry));
    }
    const settledLive = lands ? 1 : 2;
    expect(done.patches.length).toBeLessThanOrEqual(settledLive + (later ? 1 : 0));
  });
});
