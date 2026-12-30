/** What the deploy engine tells and believes about a property an earlier failed update left unsettled. */
import { describe, it, expect, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});
vi.mock('../../../src/utils/aws-clients.js', () => {
  const clients = (region: string): Record<string, unknown> => ({
    sts: { send: async () => ({ Account: '123456789012' }) },
    credentialConfig: {},
    config: { region: () => Promise.resolve(region) },
    withRegion: (target: string) => clients(target),
  });
  return { getAwsClients: () => clients('us-east-1') };
});
vi.mock('@aws-sdk/client-cloudformation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-cloudformation')>();
  return {
    ...actual,
    CloudFormationClient: vi.fn(() => ({
      send: () => Promise.reject(new Error('DescribeType unavailable in this test')),
    })),
  };
});
vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));

import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import type { CloudFormationTemplate, UpdateContext } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

const TYPE = 'AWS::ElasticLoadBalancingV2::TargetGroup';
const KEY = 'TargetGroupAttributes';
const entry = (Key: string, Value: string) => ({ Key, Value });

async function deploy(
  recorded: Record<string, unknown>,
  desired: Record<string, unknown>,
  result: Record<string, unknown> = {},
  cc?: {
    observed: Record<string, unknown>;
    reads: Record<string, unknown>[];
    sdk?: true;
    /** What a failed update of an earlier deploy sent. */
    type?: string;
    failedSent?: Record<string, unknown>;
    /** The record an earlier call saved, in place of one built from `recorded`. */
    record?: Partial<ResourceState> | undefined;
  }
) {
  const type = cc?.type ?? TYPE;
  const previous: Record<string, unknown>[] = [];
  const layer = cc?.sdk ? 'sdk' : 'cc-api';
  const saves: StackState[] = [];
  const contexts: UpdateContext[] = [];
  const provider = Object.assign(cc && !cc.sdk ? Object.create(CloudControlProvider.prototype) : {}, {
    create: vi.fn(),
    update: vi.fn(async (...args: unknown[]) => {
      contexts.push(args[5] as UpdateContext);
      previous.push(args[4] as Record<string, unknown>);
      return { physicalId: 'r', wasReplaced: false, ...result };
    }),
    readCurrentState: vi.fn(
      async () =>
        (cc && cc.reads.length > 1 ? cc.reads.shift() : cc?.reads[0]) ?? {
          ...desired,
          [KEY]: [entry('level', 'debug'), entry('idle', '60')],
        }
    ),
    delete: vi.fn(),
    getAttribute: vi.fn(),
  });
  const state = {
    version: 13,
    stackName: 's',
    region: 'us-east-1',
    resources: {
      R: {
        physicalId: 'r',
        resourceType: type,
        properties: recorded,
        ...(cc && { observedProperties: cc.observed }),
        attributes: {},
        dependencies: [],
        provisionedBy: layer,
        unsettledProperties: Object.keys(recorded).sort(),
        ...cc?.record,
      },
    },
    outputs: {},
    lastModified: 0,
  } as unknown as StackState;
  const journal = cc?.failedSent && {
    segments: [
      {
        operations: [],
        failedOperations: [
          {
            logicalId: 'R',
            changeType: 'UPDATE',
            resourceType: type,
            physicalId: 'r',
            previousState: state.resources['R'],
            attemptedProperties: cc.failedSent,
            acceptedWrite: true,
          },
        ],
      },
    ],
  };
  const template = {
    Resources: { R: { Type: type, Properties: desired } },
  } as CloudFormationTemplate;
  const engine = new DeployEngine(
    {
      getState: vi.fn(async () => ({ state, etag: 'e0' })),
      saveState: vi.fn(async (_s: string, _r: string, saved: StackState) => {
        saves.push(JSON.parse(JSON.stringify(saved)) as StackState);
        return 'etag';
      }),
      getStateIfExists: vi.fn(async () => ({ state, etag: 'e0' })),
      loadRollbackJournal: vi.fn().mockResolvedValue(journal ? { journal, ...journal } : null),
      purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
      rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
      warmConnections: vi.fn().mockResolvedValue(undefined),
      appendRollbackJournalSegment: vi.fn(),
      popRollbackJournalSegment: vi.fn(),
      deleteRollbackJournal: vi.fn(),
    } as never,
    { acquireLockWithRetry: vi.fn().mockResolvedValue(true), releaseLock: vi.fn() } as never,
    {
      buildGraph: vi.fn().mockReturnValue({}),
      getExecutionLevels: vi.fn().mockReturnValue([['R']]),
      getDirectDependencies: vi.fn(() => []),
    } as never,
    new DiffCalculator(),
    {
      getProvider: vi.fn().mockReturnValue(provider),
      getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: layer }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
    } as never,
    { dryRun: false, noRollback: true },
    'us-east-1'
  );
  await engine.deploy('s', template);
  return { context: contexts[0], previous: previous[0], record: saves.at(-1)?.resources['R'] };
}

describe('a property an earlier failed update left unsettled (go-to-k/cdkd#8873)', () => {
  const recorded = { Name: 'n', [KEY]: [entry('level', 'info')] };
  const desired = { Name: 'n', [KEY]: [entry('level', 'debug')] };

  it('is settled when the provider confirmed the list AWS reads back with its defaults', async () => {
    const { record } = await deploy(recorded, desired, { confirmedLists: [KEY] });
    expect(record?.unsettledProperties).toBeUndefined();
  });

  it('stays unsettled without that confirmation', async () => {
    const { record } = await deploy(recorded, desired);
    expect(record?.unsettledProperties).toEqual([KEY]);
  });

  it.each([
    ['settles', ['Protocol'], undefined],
    ['keeps', undefined, ['Protocol']],
  ])('%s a Cloud Control value back at its own spelling, held=%s', async (_w, heldNames, kept) => {
    const spelled = { Protocol: 'AWS spells it so' };
    const { record } = await deploy(
      { Protocol: 'HTTP' },
      { Protocol: 'HTTP' },
      heldNames ? { heldNames } : {},
      { observed: spelled, reads: [{ Protocol: 'attempted' }, spelled] }
    );
    expect(record?.unsettledProperties).toEqual(kept);
  });

  it('keeps a Cloud Control value the update never moved from the old spelling (#9794)', async () => {
    const spelled = { Protocol: 'AWS spells it so' };
    const { record } = await deploy(
      { Protocol: 'HTTP' },
      { Protocol: 'HTTP' },
      { heldNames: ['Protocol'] },
      { observed: spelled, reads: [spelled] }
    );
    expect(record?.unsettledProperties).toEqual(['Protocol']);
  });
});

describe('what AWS holds beside the template, through a deploy (go-to-k/cdkd#9794)', () => {
  const bag = (Mode: string, more: Record<string, unknown> = {}, item: Record<string, unknown> = {}) => ({
    Config: { Mode, List: [{ Id: '1', ...item }], ...more },
  });
  const filled = (Mode: string, more: Record<string, unknown> = {}) =>
    bag(Mode, { Filled: 'aws', ...more }, { Kept: 'k' });
  const kept = { keptMembers: [{ path: ['Config', 'List', 0, 'Kept'], value: 'k' }] };

  it('the re-send is not told of a member only AWS filled in, and a kept one settles', async () => {
    const { previous, record } = await deploy(bag('a'), bag('b'), kept, {
      sdk: true,
      observed: filled('a'),
      reads: [filled('a'), filled('b')],
    });
    expect(previous).toEqual(bag('a'));
    expect(record?.unsettledProperties).toBeUndefined();
  });

  it('a value AWS shows in its own spelling before and after does not settle on that alone', async () => {
    const { record } = await deploy(bag('a'), bag('a'), kept, {
      sdk: true,
      observed: filled('A'),
      reads: [filled('A')],
    });
    expect(record?.unsettledProperties).toEqual(['Config']);
  });

  it('a member only an earlier failed update sent is recorded as dropped while it stays', async () => {
    const { previous, record } = await deploy(bag('a'), bag('b'), kept, {
      sdk: true,
      observed: filled('a'),
      reads: [filled('a', { Added: 'x' })],
      failedSent: bag('c', { Added: 'x' }),
    });
    expect(previous).toMatchObject({ Config: { Added: 'x' } });
    expect(record?.unsettledProperties).toEqual(['Config']);
    expect(record?.unsettledItems).toEqual({ 'Config.dropped': ['/Added'] });
  });

  it('a mark that outlives a late read leaves the baseline at what AWS shows', async () => {
    // No member names the entry, so a baseline that misses the kept one would lose the whole entry.
    const list = (Mode: string, item: Record<string, unknown> = {}) => ({
      Config: { Mode, List: [{ Event: 'request', ...item }, { Event: 'response' }] },
    });
    const held = (Mode: string) => list(Mode, { Kept: 'k' });
    const { record } = await deploy(list('a'), list('b'), kept, {
      sdk: true,
      observed: held('a'),
      reads: [held('a'), held('a'), held('b')],
    });
    expect(record?.unsettledProperties).toEqual(['Config']);
    expect(record?.observedProperties).toEqual(held('b'));
    expect(record?.sentUnshownKeys).toBeUndefined();
  });

  describe('a value only a failed update set, where the provider keeps what AWS holds', () => {
    const E = (Key: string, Value: string) => ({ Key, Value });
    const cases = [
      {
        name: 'a list the template declares as []',
        key: 'Groups',
        report: { path: ['Groups'] },
        desired: [] as unknown[],
        own: ['a', 'b'] as unknown[],
        failed: ['open'] as unknown[],
      },
      {
        name: 'an entry the template does not list',
        key: KEY,
        report: { path: [KEY], entries: true },
        desired: [E('c', '2')],
        own: [E('a', '1'), E('c', '2')],
        failed: [E('a', '9'), E('c', '2')],
      },
      {
        name: 'a member the template does not declare',
        key: 'Auth',
        report: { path: ['Auth', 0, 'Description'] },
        desired: [{ SecretArn: 's' }],
        own: [{ SecretArn: 's' }],
        failed: [{ SecretArn: 's', Description: 'd' }],
      },
    ];
    type Case = Omit<(typeof cases)[number], 'own'> & { own: unknown[] };
    const step = (c: Case, reads: unknown[], from: { record?: Partial<ResourceState> | undefined; failedSent?: Record<string, unknown> }) =>
      deploy(
        { [c.key]: c.desired },
        { [c.key]: c.desired },
        { keptMembers: [c.report] },
        { sdk: true, observed: { [c.key]: c.own }, reads: reads.map((read) => ({ [c.key]: read })), ...from }
      );

    it.each(cases)('$name: stays unsettled over saved records until AWS shows the template', async (c) => {
      let { record } = await step(c, [c.failed], { failedSent: { [c.key]: c.failed } });
      for (let deploys = 0; deploys < 3; deploys++) {
        expect(record?.unsettledProperties).toEqual([c.key]);
        expect(record?.unsettledItems?.[`${c.key}.dropped`]).toContain('/-');
        ({ record } = await step(c, [c.failed], { record }));
      }
      ({ record } = await step(c, [c.desired], { record }));
      expect(record?.unsettledProperties).toBeUndefined();
      expect(record?.unsettledItems).toBeUndefined();
    });

    it.each(cases)('$name: one AWS shows only at the final read is unsettled too', async (c) => {
      const { record } = await step(c, [c.own, c.own, c.failed], { failedSent: { [c.key]: c.failed } });
      expect(record?.unsettledProperties).toEqual([c.key]);
      expect(record?.unsettledItems?.[`${c.key}.dropped`]).toContain('/-');
    });

    it.each(cases)('$name: settles at once where AWS shows the value before, or the template', async (c) => {
      for (const shown of [c.own, [...c.own].reverse(), c.desired]) {
        const { record } = await step(c, [shown], { failedSent: { [c.key]: c.failed } });
        expect(record?.unsettledProperties).toBeUndefined();
        expect(record?.unsettledItems).toBeUndefined();
        expect(record?.observedProperties).toEqual({ [c.key]: shown });
      }
    });

    it.each(cases)('$name: with no earlier value known, the value AWS shows is not accepted', async (c) => {
      for (const observed of [undefined, { [c.key]: '***' }]) {
        const from = observed === undefined ? { observedProperties: undefined } : { observedProperties: observed };
        let { record } = await step(c, [c.failed], { failedSent: { [c.key]: c.failed }, record: from });
        for (let deploys = 0; deploys < 2; deploys++) {
          expect(record?.unsettledProperties).toEqual([c.key]);
          ({ record } = await step(c, [c.failed], { record }));
        }
      }
    });

    it('one AWS may still apply is remembered while another member is late', async () => {
      const c: Case = { ...cases[1]!, desired: [E('c', '3')] };
      let { record } = await step(c, [c.own], { failedSent: { [c.key]: c.failed } });
      expect(record?.unsettledProperties).toEqual([c.key]);
      // The late member and the failed value arrive together.
      const shown = [E('a', '9'), E('c', '3')];
      ({ record } = await step(c, [shown], { record }));
      expect(record?.unsettledProperties).toEqual([c.key]);
      ({ record } = await step(c, [c.desired], { record }));
      expect(record?.unsettledProperties).toBeUndefined();
    });

    it.each([
      ['', '2'],
      [', in its own spelling', 'two'],
    ])('one AWS may still apply is remembered where only the final read shows another member late%s', async (_n, old) => {
      const list = (a: string, c: string) => ({ [KEY]: [E('a', a), E('c', c)] });
      const { record } = await deploy(
        { [KEY]: [E('c', '2')] },
        { [KEY]: [E('c', '3')] },
        { keptMembers: [{ path: [KEY], entries: true }] },
        {
          sdk: true,
          observed: list('1', old),
          reads: [list('1', old), list('1', '3'), list('1', old)],
          failedSent: list('9', '2'),
        }
      );
      expect(record?.unsettledProperties).toEqual([KEY]);
      expect(record?.unsettledItems?.[`${KEY}.dropped`]).toContain('/-');
    });

    it('one the journal has on an entry it spells otherwise is a failed one too', async () => {
      const auth = (SecretArn: string, more: Record<string, unknown> = {}) => ({ Auth: [{ SecretArn, ...more }] });
      const sent = auth('{{resolve:ssm:/arn}}', { Description: 'd' });
      const run = (Description: string) =>
        deploy(
          auth('s'),
          auth('s'),
          { keptMembers: [{ path: ['Auth', 0, 'Description'] }] },
          { sdk: true, observed: auth('s', { Description: 'before' }), reads: [auth('s', { Description })], failedSent: sent }
        );
      expect((await run('d')).record?.unsettledItems?.['Auth.dropped']).toContain('/-');
      expect((await run('before')).record?.unsettledProperties).toBeUndefined();
    });

    it.each([
      ['a declared entry only, beside one set by hand', KEY, { path: [KEY], entries: true }, [E('c', '2')], [E('c', '3')], [E('a', '5'), E('c', '2')], [E('a', '1'), E('c', '2')]],
      ['a declared entry only, with no baseline', KEY, { path: [KEY], entries: true }, [E('c', '2')], [E('c', '3')], [E('a', '1'), E('c', '2')], undefined],
      ['the same [], with no baseline', 'Groups', { path: ['Groups'] }, [], [], ['own'], undefined],
    ])('a failed update that set %s left nothing there', async (_n, key, report, own, failed, shown, before) => {
      const { record } = await deploy({ [key]: own }, { [key]: own }, { keptMembers: [report] }, {
        sdk: true,
        observed: { [key]: before },
        record: before === undefined ? { observedProperties: undefined } : undefined,
        reads: [{ [key]: shown }],
        failedSent: { [key]: failed },
      });
      expect(record?.unsettledProperties).toBeUndefined();
    });

    it.each(['***', '{{resolve:secretsmanager:n:SecretString:k}}'])('an equal %s in the journal and the baseline proves no equal value', async (Description) => {
      const auth = (more: Record<string, unknown> = {}) => ({ Auth: [{ SecretArn: 's', ...more }] });
      const { record } = await deploy(auth(), auth(), { keptMembers: [{ path: ['Auth', 0, 'Description'] }] }, {
        sdk: true,
        observed: auth({ Description }),
        reads: [auth({ Description: 'd' })],
        failedSent: auth({ Description }),
      });
      expect(record?.unsettledProperties).toEqual(['Auth']);
    });

    it.each(cases)('$name: a masked entry on record still says so', async (c) => {
      const { record } = await step(c, [c.failed], {
        record: { unsettledItems: { [`${c.key}.dropped`]: ['***'] } },
      });
      expect(record?.unsettledProperties).toEqual([c.key]);
    });

    it('AWS back at what it showed before, in its own spelling, settles', async () => {
      const at = (Mode: string, more: Record<string, unknown> = {}) => ({ Auth: [{ SecretArn: 's', Mode, ...more }] });
      const { record } = await deploy(
        at('own'),
        at('own'),
        { keptMembers: [{ path: ['Auth', 0, 'Description'] }] },
        {
          sdk: true,
          observed: at('AWS spells it so', { Description: 'before' }),
          reads: [at('failed', { Description: 'before' }), at('AWS spells it so', { Description: 'before' })],
          failedSent: at('failed', { Description: 'd' }),
        }
      );
      expect(record?.unsettledProperties).toBeUndefined();
      expect(record?.unsettledItems).toBeUndefined();
    });

    it('a list Cloud Control confirmed settles, whatever a failed update sent', async () => {
      const { record } = await deploy(
        { [KEY]: [E('c', '2')] },
        { [KEY]: [E('c', '2')] },
        { confirmedLists: [KEY] },
        {
          type: 'AWS::ElasticLoadBalancingV2::TargetGroup',
          observed: { [KEY]: [E('a', '1'), E('c', '2')] },
          reads: [{ [KEY]: [E('a', '3'), E('c', '2')] }],
          failedSent: { [KEY]: [E('a', '9'), E('c', '2')] },
        }
      );
      expect(record?.unsettledProperties).toBeUndefined();
    });

    it('an AWS default a failed update spelled out settles, over the saved records too', async () => {
      const key = 'LifecycleHookSpecificationList';
      const hook = { LifecycleHookName: 'h', LifecycleTransition: 'autoscaling:EC2_INSTANCE_TERMINATING' };
      const shown = [{ ...hook, DefaultResult: 'ABANDON', HeartbeatTimeout: 3600 }];
      const { record } = await deploy(
        { [key]: [hook] },
        { [key]: [hook] },
        {
          keptMembers: ['DefaultResult', 'HeartbeatTimeout'].map((name) => ({ path: [key, 0, name] })),
        },
        {
          sdk: true,
          type: 'AWS::AutoScaling::AutoScalingGroup',
          observed: { [key]: [] },
          reads: [{ [key]: shown }],
          failedSent: { [key]: shown },
        }
      );
      expect(record?.unsettledProperties).toBeUndefined();
      expect(record?.unsettledItems).toBeUndefined();
    });

    it('what the failed update added stays on record where the check after the update cannot read it', async () => {
      const run = (from: Parameters<typeof step>[2]) =>
        deploy(
          { Groups: [] },
          { Groups: [] },
          { keptMembers: [{ path: ['Groups'] }] },
          // Route 53 leaves the VPCs of an empty list out of every read but the last.
          {
            sdk: true,
            observed: { Groups: ['a'] },
            reads: [{ Other: 1 }, { Other: 1 }, { Groups: ['a', 'b'] }],
            ...from,
          }
        );
      let { record } = await run({
        failedSent: { Groups: ['a', 'b'] },
        record: { unsettledItems: { Groups: ['b'] } },
      });
      for (let deploys = 0; deploys < 2; deploys++) {
        expect(record?.unsettledProperties).toEqual(['Groups']);
        expect(record?.unsettledItems).toEqual({ Groups: ['b'], 'Groups.dropped': ['/-'] });
        ({ record } = await run({ record }));
      }
    });
  });

  it('a Cloud Control re-send still sees the whole read', async () => {
    const { previous } = await deploy(bag('a'), bag('b'), kept, {
      observed: filled('a'),
      reads: [filled('a')],
    });
    expect(previous).toMatchObject({ Config: { Filled: 'aws' } });
  });
});
