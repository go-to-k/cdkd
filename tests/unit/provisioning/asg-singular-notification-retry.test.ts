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
import { settleUnsettledPrevious } from '../../../src/deployment/unsettled-convergence.js';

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
  lands?: (send: number) => boolean;
}) {
  let live = args.live;
  const patches: Op[][] = [];
  ccSend.mockImplementation((command: { constructor: { name: string }; input: Bag }) => {
    switch (command.constructor.name) {
      case 'UpdateResourceCommand': {
        const ops = JSON.parse(String(command.input['PatchDocument'])) as Op[];
        patches.push(ops);
        if (args.lands?.(patches.length) !== false) live = apply(ops, live);
        return Promise.resolve({ ProgressEvent: { RequestToken: 'tok' } });
      }
      case 'GetResourceRequestStatusCommand':
        return Promise.resolve({
          ProgressEvent: { OperationStatus: 'SUCCESS', Identifier: 'asg' },
        });
      default:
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
  const start = Date.now();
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
  return { patches, live, result, marked, waited: (Date.now() - start) / 1000 };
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
  { op: 'remove', path: '/NotificationConfiguration' },
  { op: 'remove', path: '/NotificationConfigurations' },
];

describe('AutoScalingGroup NotificationConfiguration after a failed update', () => {
  it.each<[string, Bag]>([
    ['the failed update added it', {}],
    ['the failed update was removing it', { NotificationConfiguration: ONE }],
  ])('a template without it removes both spellings when %s', async (_label, recorded) => {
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
    expect(result.leftUnsettled).toEqual(['NotificationConfiguration']);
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

  it('a template that declares both spellings reads the list as it is', () => {
    const live = { [P]: [ONE, TWO] };
    const desired = { [S]: ONE, [P]: [TWO] };
    const unsettled = new Set([S, P]);
    expect(
      withAliasesRead(TYPE, live, { desired, owners: [desired], attempted: undefined, unsettled })
    ).toEqual({ live, kept: [] });
  });

  it('one configuration with two topics is confirmed on the two entries AWS shows', async () => {
    const both = { ...TWO, TopicARN: [ONE.TopicARN, TWO.TopicARN] };
    const { live } = withAliasesRead(
      TYPE,
      { [P]: [{ ...TWO, TopicARN: ONE.TopicARN }, TWO] },
      { desired: { [S]: both }, owners: [], attempted: undefined, unsettled: new Set([S]) }
    );
    expect(live).toEqual({ [S]: both });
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
  const rows = forms.flatMap((recorded) =>
    forms.flatMap((attempted) =>
      forms.flatMap((desired) =>
        [[], [ONE], [ONE, TWO]].map((live) => ({ recorded, attempted, desired, live }))
      )
    )
  );
  // Neither side names a key: nothing is unsettled.
  const reachable = rows.filter((r) => r.recorded !== 'none' || r.attempted !== 'none');

  it.each(reachable.map((row) => [`${row.recorded} / ${row.attempted} / ${row.desired} / ${row.live.length} live`, row] as const))(
    '%s',
    async (_label, { recorded, attempted, desired, live }) => {
      const keys = [bag(recorded, ONE), bag(attempted, TWO)].flatMap((b) => Object.keys(b));
      const done = await retry({
        recorded: bag(recorded, ONE),
        desired: bag(desired, ONE),
        live,
        marks: [...new Set(keys)],
        attempted: attempted === 'none' ? {} : { [Object.keys(bag(attempted, TWO))[0]!]: [TWO.TopicARN] },
      });
      const owned = new Set([
        ...(recorded !== 'none' || desired === 'singular' ? [ONE.TopicARN] : []),
        ...(attempted !== 'none' ? [TWO.TopicARN] : []),
      ]);
      const others = live.filter((entry) => !owned.has(entry.TopicARN));
      // A declared or recorded list is the stack's as a whole.
      const keeps = desired !== 'plural' && recorded !== 'plural' && others.length > 0;
      const want = desired === 'none' ? [] : [ONE];
      const expected = keeps ? [...live, ...want.filter((entry) => !live.includes(entry))] : want;
      const sorted = (list: Bag[]) => list.map(topicOf).sort();
      expect(sorted(done.live)).toEqual(sorted(expected));
      expect(warned).toHaveBeenCalledTimes(keeps ? 1 : 0);
      if (keeps) for (const entry of others) expect(warned.mock.calls[0]![0]).toContain(entry.TopicARN);
      expect(done.result.leftUnsettled).toBeUndefined();
      expect(done.patches.length).toBeLessThanOrEqual(1);
      expect(done.waited).toBe(60);
    }
  );
});
