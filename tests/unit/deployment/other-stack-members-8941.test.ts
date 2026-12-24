import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { rollbackExecutorContext } from '../../../src/deployment/deploy-engine/rollback/context.js';
import { ObservedCapture } from '../../../src/deployment/deploy-engine/observed-capture.js';
import { type DroppedRecords, OtherStackMembers } from '../../../src/deployment/other-stack-members.js';
import { withRefreshedObservedBaseline } from '../../../src/deployment/rollback-executor/replay-observed-refresh.js';
import { REDACTED_SIBLING_SPECS } from '../../../src/provisioning/sibling-owned-members/redacted-siblings.js';
import { SIBLING_WRITE_PAIRS } from '../../../src/provisioning/sibling-owned-members.js';
import { isSameGenerationBag, markSameGenerationBag } from '../../../src/deployment/secret-redaction.js';
import { keptUndeclaredKeys } from '../../../src/deployment/unsent-baseline.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import { DECLARED_MEMBERS } from '../provisioning/_declared-member-cases.js';
import { CASES, PARENT, put, withHiddenParent } from '../provisioning/_redacted-sibling-cases.js';

/**
 * go-to-k/cdkd#8941: a deploy, an automatic rollback and `cdkd rollback` store a readback. A member
 * another stack wrote with a secret must not reach that baseline, and a deploy whose readback holds
 * nothing new and unexplained must not list or read another stack.
 */

type Bag = Record<string, unknown>;
const REGION = 'us-east-1';
const REFERENCE = '{{resolve:secretsmanager:s:SecretString}}';
const SECRET = 'SECRET-VALUE';

const stack = (stackName: string, resources: Record<string, ResourceState>): StackState =>
  ({ version: 18, stackName, region: REGION, resources, outputs: {}, lastModified: 0 }) as StackState;
const record = (resourceType: string, physicalId: string, properties: Bag, more: Bag = {}) =>
  ({ resourceType, physicalId, properties, attributes: {}, dependencies: [], ...more }) as unknown as ResourceState;

let others: Record<string, StackState>;
let unreadable: boolean;
const listStacks = vi.fn();
const getState = vi.fn();
const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
let dropped: DroppedRecords;
const lookup = (): OtherStackMembers =>
  new OtherStackMembers({
    stateBackend: { listStacks, getState } as never,
    logger,
    stackName: 'Mine',
    region: REGION,
    dropped: [dropped],
  });
const warned = (): string => JSON.stringify(logger.warn.mock.calls);

beforeEach(() => {
  vi.clearAllMocks();
  others = {};
  dropped = {};
  unreadable = false;
  listStacks.mockImplementation(async () =>
    ['Mine', ...Object.keys(others)].map((stackName) => ({ stackName, region: REGION }))
  );
  getState.mockImplementation(async (name: string) => {
    if (unreadable) throw new Error('denied');
    return { state: structuredClone(others[name]), etag: '"1"' };
  });
});

function scenario(pair: string) {
  const [childType, parentType, key] = pair.split('|') as [string, string, string];
  const c = CASES[pair]!;
  const secret = c.secret ?? SECRET;
  const own = c.stranger === undefined ? [] : [c.stranger];
  const bag = (...members: unknown[]): Bag =>
    c.stranger === undefined ? (members.length > 0 ? put(key, members[0]) : {}) : put(key, [...own, ...members]);
  const parent = record(parentType, c.parentId ?? PARENT, c.parentProperties ?? {});
  others = { Other: stack('Other', { Child: record(childType, c.childId ?? 'child-1', c.child(REFERENCE)) }) };
  const beside: Record<string, ResourceState> = {};
  return { key, parent, secret, clean: bag(), live: bag(c.live(secret)), beside };
}

type Path = (
  s: Omit<ReturnType<typeof scenario>, 'beside'> & { beside?: Record<string, ResourceState> },
  previous: Bag | undefined,
  using?: OtherStackMembers
) => Promise<Bag>;

const captureOf = (otherStacks: OtherStackMembers): ObservedCapture =>
  new ObservedCapture({
    logger,
    options: { captureObservedState: true },
    resolver: {} as never,
    providerRegistry: { getProviderFor: () => ({ provider: {}, provisionedBy: 'sdk' }) } as never,
    printingSecretsFor: () => undefined,
    fingerprintNoEchoValues: () => undefined,
    provenanceCapture: () => ({ drainProvenanceCaptures: async () => 0 }) as never,
    otherStacks,
  });

/** Each writer of a baseline that runs without the other stacks' records. */
const PATHS: Record<string, Path> = {
  'a capture after an update': async (s, previous, using = lookup()) => {
    const capture = captureOf(using);
    const now = { ...s.beside, Parent: structuredClone(s.parent) };
    const before = { ...s.beside, Parent: { ...s.parent, ...(previous && { observedProperties: previous }) } };
    capture.kickOffObservedCapture(
      { readCurrentState: async () => structuredClone(s.live) } as never,
      'Parent',
      s.parent.physicalId,
      s.parent.resourceType,
      s.parent.properties,
      { afterOwnWrite: true }
    );
    await capture.drainObservedCaptures(now, before, { now: dropped });
    return now.Parent.observedProperties!;
  },
  'a masked-baseline re-capture': async (s, previous = {}, using = lookup()) => {
    const capture = captureOf(using);
    const before = { ...s.beside, Parent: { ...s.parent, observedProperties: previous } };
    const read = structuredClone(s.live);
    capture.recapturedBaselines.set(read, previous);
    capture.observedCaptureTasks.set('Parent', Promise.resolve(read));
    await capture.drainObservedCaptures(before, before, { now: dropped });
    return before.Parent.observedProperties;
  },
  'a rollback': async (s, previous = {}, using = lookup()) => {
    const prev = { ...s.parent, observedProperties: previous };
    const next = await withRefreshedObservedBaseline(prev, {
      provider: { readCurrentState: async () => structuredClone(s.live) } as never,
      op: { logicalId: 'Parent', resourceType: s.parent.resourceType },
      desiredProps: s.parent.properties,
      restored: prev,
      stateResources: { ...s.beside, Parent: prev },
      secrets: new Map() as never,
      noEcho: { substituted: [] },
      mask: (text) => text,
      logger,
      inScope: (fn) => fn(),
      capture: true,
      publicTokens: new Set(),
      otherStacks: using,
    });
    return next.observedProperties!;
  },
};

describe.each(Object.entries(PATHS))('%s', (label, run) => {
  // A rollback keeps a declared list, and a grant, it left alone as the snapshot has it.
  const looksUp = (pair: string): boolean => {
    const [, type, key] = pair.split('|') as [string, string, string];
    // A snapshot takes no added archive rule.
    const grant = keptUndeclaredKeys(type, {}).includes(key) || key === 'ArchiveRules';
    const kept = CASES[pair]!.parentProperties !== undefined || grant;
    return label !== 'a rollback' || !kept;
  };

  it.each(Object.keys(CASES))('stores no secret of another stack: %s', async (pair) => {
    const s = scenario(pair);
    const stored = await run(s, s.clean);
    expect(JSON.stringify(stored)).not.toContain(s.secret);
    expect(stored).toMatchObject(s.clean);
    expect(listStacks).toHaveBeenCalledTimes(looksUp(pair) ? 1 : 0);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it.each(Object.keys(CASES))('leaves it out while that stack is unreadable: %s', async (pair) => {
    const s = scenario(pair);
    unreadable = true;
    const stored = await run(s, s.clean);
    expect(JSON.stringify(stored)).not.toContain(s.secret);
    expect(stored).toMatchObject(s.clean);
    if (!looksUp(pair)) return expect(logger.warn).not.toHaveBeenCalled();
    expect(warned()).toContain('(Other)');
    expect(warned()).toContain('cdkd state refresh-observed Mine');
    expect(warned()).not.toContain(s.secret);
  });

  it.each(Object.keys(CASES))('does not take it for a record that may name another parent: %s', async (pair) => {
    for (unreadable of [false, true]) {
      const s = scenario(pair);
      s.beside['Hidden'] = withHiddenParent(pair) as unknown as ResourceState;
      expect(JSON.stringify(await run(s, s.clean))).not.toContain(s.secret);
    }
    // Drift does not compare a member the hidden record may own by its name, so the rollback asks.
    // A new bus statement is not stored at all, so there is nothing to ask about.
    const mayOwn = /AutoScalingGroup|EMR|ArchiveRules/.test(pair);
    expect(listStacks).toHaveBeenCalledTimes(looksUp(pair) || mayOwn ? 2 : 0);
  });

  it.each(Object.keys(CASES))('asks nothing about the member of a redacted record of this stack: %s', async (pair) => {
    const s = scenario(pair);
    s.beside['Child'] = others['Other']!.resources['Child']!;
    await run(s, s.clean);
    expect(listStacks).not.toHaveBeenCalled();
    expect(getState).not.toHaveBeenCalled();
  });

  it.each(
    (['orphans', 'supersededResources'] as const).flatMap((list) =>
      Object.keys(CASES).map((pair) => [list, pair] as const)
    )
  )('asks nothing about the member of a redacted record of this stack kept in %s: %s', async (list, pair) => {
    const s = scenario(pair);
    dropped = { [list]: [{ logicalId: 'Child', state: others['Other']!.resources['Child']! }] };
    await run(s, s.clean);
    expect(listStacks).not.toHaveBeenCalled();
    expect(getState).not.toHaveBeenCalled();
  });

  it.each(
    (['live', 'orphans', 'supersededResources'] as const).flatMap((held) =>
      (['Ingress', 'Egress'] as const).map((way) => [way, held] as const)
    )
  )('stores no secret of an own %s rule moved to another port (%s)', async (way, held) => {
    const s = scenario(`AWS::EC2::SecurityGroup${way}|AWS::EC2::SecurityGroup|SecurityGroup${way}`);
    const child = others['Other']!.resources['Child']!;
    if (held === 'live') s.beside['Child'] = child;
    else dropped = { [held]: [{ logicalId: 'Child', state: child }] };
    const rules = s.live[s.key] as Bag[];
    s.live = put(s.key, [...rules.slice(0, -1), { ...rules.at(-1)!, FromPort: 8443, ToPort: 8443 }]);
    const stored = await run(s, s.clean);
    expect(JSON.stringify(stored)).not.toContain(s.secret);
    expect(stored).toMatchObject(s.clean);
    expect(listStacks).not.toHaveBeenCalled();
  });

  it.each(Object.keys(CASES))('does not ask again about a recorded member: %s', async (pair) => {
    const s = scenario(pair);
    expect(await run(s, s.live)).toMatchObject(s.live);
    expect(listStacks).not.toHaveBeenCalled();
  });
});

describe('what a deploy looks up', () => {
  const run = PATHS['a capture after an update']!;
  const TOPIC = 'AWS::SNS::Subscription|AWS::SNS::Topic|Subscription';

  it('is nothing for a resource this run created', async () => {
    const s = scenario(TOPIC);
    const capture = captureOf(lookup());
    const replaced: Record<string, ResourceState> = {
      Parent: { ...s.parent, physicalId: 'the replaced one' },
    };
    for (const previous of [{}, replaced]) {
      const now = { Parent: structuredClone(s.parent) };
      capture.observedCaptureTasks.set('Parent', Promise.resolve(structuredClone(s.live)));
      await capture.drainObservedCaptures(now, previous);
      expect(now.Parent.observedProperties).toEqual(s.live);
    }
    expect(listStacks).not.toHaveBeenCalled();
  });

  it('is one listing and one read a stack, however many resources ask', async () => {
    const s = scenario(TOPIC);
    const shared = lookup();
    await run(s, undefined, shared);
    await run(s, s.clean, shared);
    expect(listStacks).toHaveBeenCalledTimes(1);
    expect(getState).toHaveBeenCalledTimes(1);
  });

  it('is stored when every stack is readable and none wrote it, then not asked about', async () => {
    const s = scenario(TOPIC);
    others = { Other: stack('Other', {}) };
    const stored = await run(s, s.clean);
    expect(stored).toMatchObject(s.live);
    await run(s, stored);
    expect(listStacks).toHaveBeenCalledTimes(1);
  });

  it('counts the old copy of a sibling this deploy replaced', async () => {
    const s = scenario(TOPIC);
    const old = others['Other']!.resources['Child']!;
    const capture = captureOf(lookup());
    const now = {
      Parent: structuredClone(s.parent),
      Child: { ...old, physicalId: 'new', properties: { ...old.properties, TopicArn: 'another' } },
    };
    capture.observedCaptureTasks.set('Parent', Promise.resolve(structuredClone(s.live)));
    await capture.drainObservedCaptures(now, {
      Parent: { ...s.parent, observedProperties: s.clean },
      Child: old,
    });
    expect(JSON.stringify(now.Parent)).not.toContain(s.secret);
    expect(listStacks).not.toHaveBeenCalled();
  });

  it('is the same object without a redacted sibling, and keeps its marks without the member', async () => {
    const s = scenario(TOPIC);
    const child = others['Other']!.resources['Child']!;
    const ask = (readback: Bag, siblings: object) =>
      lookup().withoutOthersSecrets({
        logicalId: 'Parent',
        record: s.parent,
        readback,
        previous: s.clean,
        siblings: () => siblings as never,
        mask: (text) => text,
      });
    expect(await ask(s.clean, {})).toBe(s.clean);
    expect(await ask(s.clean, { Child: child })).toBe(s.clean);
    const marked = markSameGenerationBag({ ...s.live });
    const kept = await ask(marked, { Child: child });
    expect(kept).not.toBe(marked);
    expect(JSON.stringify(kept)).not.toContain(s.secret);
    expect(isSameGenerationBag(kept)).toBe(true);
    expect(listStacks).not.toHaveBeenCalled();
  });

  it('is not asked about when a record of this stack wrote it', async () => {
    const s = scenario(TOPIC);
    const own = others['Other']!.resources['Child']!;
    own.properties['Endpoint'] = SECRET;
    const readback = put(s.key, [CASES[TOPIC]!.live(SECRET)]);
    const kept = await lookup().withoutOthersSecrets({
      logicalId: 'Parent',
      record: s.parent,
      readback,
      previous: undefined,
      siblings: () => ({ Child: own }) as never,
      mask: (text) => text,
    });
    expect(kept).toBe(readback);
    expect(listStacks).not.toHaveBeenCalled();
  });

  it('keeps the baseline, and names the failure, when the stacks cannot be listed', async () => {
    const s = scenario(TOPIC);
    listStacks.mockRejectedValue(new Error('no listing'));
    expect(await run(s, s.clean)).toEqual(s.clean);
    expect(warned()).toContain('no listing');
  });

  it('does not take a changed value of a recorded member for the recorded one', async () => {
    const s = scenario('AWS::SNS::Subscription|AWS::SNS::Topic|Subscription');
    unreadable = true;
    const old = JSON.parse(JSON.stringify(s.live).replace(s.secret, 'https://old.example.com')) as Bag;
    expect(JSON.stringify(await run(s, old))).not.toContain(s.secret);
  });

  it.each([false, true])('leaves out one statement of a declared policy (as JSON text: %s)', async (text) => {
    const own = { Sid: 'own', Effect: 'Allow' };
    const theirs = { Sid: 'theirs', Principal: SECRET };
    const policy = (...Statement: Bag[]): unknown =>
      text ? JSON.stringify({ Statement }) : { Statement };
    unreadable = true;
    others = { Other: stack('Other', {}) };
    const s = {
      key: 'Policy',
      parent: record('AWS::Events::EventBus', 'bus', { Policy: { Statement: [own] } }),
      secret: SECRET,
      clean: {},
      live: { Policy: policy(own, theirs) },
    };
    expect(await run(s, { Policy: policy(own) })).toEqual({ Policy: policy(own) });
    // Another statement changed, so the policy as a whole is not the recorded one.
    listStacks.mockClear();
    const recorded = { Policy: policy({ ...own, Effect: 'Deny' }, theirs) };
    expect(await run(s, recorded)).toEqual(s.live);
    expect(listStacks).not.toHaveBeenCalled();
  });

  it('counts a declaration with a secret for one member only', async () => {
    const rule = (CidrIp: string): Bag => ({ IpProtocol: 'tcp', FromPort: 443, ToPort: 443, CidrIp });
    const parent = record('AWS::EC2::SecurityGroup', 'sg-1', { SecurityGroupIngress: [rule(REFERENCE)] });
    const ask = (...members: Bag[]) =>
      lookup().withoutOthersSecrets({
        logicalId: 'Parent',
        record: parent,
        readback: { SecurityGroupIngress: members },
        previous: {},
        siblings: () => ({}),
        mask: (text) => text,
      });
    unreadable = true;
    others = { Other: stack('Other', {}) };
    await ask(rule('198.51.100.7/32'));
    expect(listStacks).not.toHaveBeenCalled();
    const kept = await ask(rule('198.51.100.7/32'), rule('198.51.100.8/32'));
    expect(kept).toEqual({ SecurityGroupIngress: [] });
  });
});

const ALL_OUT = { IpProtocol: '-1', CidrIp: '0.0.0.0/0', Description: 'Allow all outbound traffic by default' };
/** What the readers report of a resource with nothing beside it: declared, and read back. */
const DEFAULTS: Record<string, { properties?: Bag; readback: Bag }> = {
  'AWS::ECS::Cluster': { readback: { CapacityProviders: [], DefaultCapacityProviderStrategy: [], Tags: [] } },
  'AWS::SNS::Topic': { readback: { TopicName: 't', Subscription: [], FifoTopic: false } },
  'AWS::AutoScaling::AutoScalingGroup': {
    readback: { LifecycleHookSpecificationList: [], MinSize: '1', MaxSize: '1', DesiredCapacity: '1' },
  },
  'AWS::EMR::Cluster': {
    readback: { Instances: { CoreInstanceGroup: { InstanceCount: 1 }, TaskInstanceGroups: [], TaskInstanceFleets: [] } },
  },
  'AWS::EC2::Instance': {
    readback: { BlockDeviceMappings: [{ DeviceName: '/dev/xvda', Ebs: { VolumeSize: 8 } }], Tenancy: 'default' },
  },
  'AWS::EC2::EIP': { properties: { Domain: 'vpc' }, readback: { Domain: 'vpc', InstanceId: '' } },
  'AWS::Route53::HostedZone': { readback: { Name: 'z.example.com.', QueryLoggingConfig: {}, VPCs: [] } },
  'AWS::AccessAnalyzer::Analyzer': { readback: { Type: 'ACCOUNT', ArchiveRules: [] } },
  'AWS::IAM::Role': { readback: { Path: '/', Policies: [], ManagedPolicyArns: [] } },
  'AWS::IAM::User': { readback: { Path: '/', Policies: [], Groups: [], ManagedPolicyArns: [] } },
  'AWS::IAM::Group': { readback: { Path: '/', Policies: [], ManagedPolicyArns: [] } },
  'AWS::S3::Bucket': {
    readback: {
      NotificationConfiguration: {
        EventBridgeConfiguration: { EventBridgeEnabled: false },
        LambdaConfigurations: [],
        QueueConfigurations: [],
        TopicConfigurations: [],
      },
    },
  },
  'AWS::Events::EventBus': { readback: { Name: 'b' } },
  'AWS::EC2::Subnet': { readback: { CidrBlock: '10.0.0.0/24', AssignIpv6AddressOnCreation: false } },
  'AWS::EC2::VPC': { readback: { CidrBlock: '10.0.0.0/16', InstanceTenancy: 'default' } },
  'AWS::EC2::SecurityGroup': {
    properties: { SecurityGroupEgress: [ALL_OUT] },
    readback: { SecurityGroupIngress: [], SecurityGroupEgress: [ALL_OUT] },
  },
};

describe('a default readback', () => {
  const parents = [...new Set(SIBLING_WRITE_PAIRS.filter((p) => p.verdict !== 'none').map((p) => p.parent))];
  const keysOf = (type: string): string[] =>
    SIBLING_WRITE_PAIRS.filter((p) => p.parent === type && p.verdict !== 'none').map((p) => p.key);

  it('is known for every parent another record can hide a member of', () => {
    expect(Object.keys(DEFAULTS).sort()).toEqual([...new Set(REDACTED_SIBLING_SPECS.map((s) => s.parent))].sort());
  });

  it.each(parents)('reads no other stack: %s', async (type) => {
    others = { Other: stack('Other', {}) };
    // A type no record can hide a member of is never looked up, whatever its keys hold.
    const filled = Object.assign({}, ...keysOf(type).map((key) => put(key.split(' / ')[0]!, ['a-value']))) as Bag;
    const { properties = {}, readback } = DEFAULTS[type] ?? { readback: filled };
    for (const previous of [undefined, {}, readback]) {
      const s = { key: '', parent: record(type, 'id-1', properties), secret: '', clean: {}, live: readback };
      for (const run of Object.values(PATHS)) await run(s, previous);
    }
    expect(listStacks).not.toHaveBeenCalled();
    expect(getState).not.toHaveBeenCalled();
  });

  // The record names the pool, and AWS chooses the block.
  it.each([{ Ipv6IpamPoolId: 'ipam-pool-1' }, { Ipv6IpamPoolId: 'ipam-pool-1', Ipv6NetmaskLength: 64 }])(
    'is the block of a subnet that declares %j',
    async (properties) => {
      const live = { ...properties, Ipv6CidrBlock: '2001:db8::/64' };
      const s = { key: '', parent: record('AWS::EC2::Subnet', 'subnet-1', properties), secret: '', clean: {}, live };
      for (const run of Object.values(PATHS)) await run(s, undefined);
      expect(listStacks).not.toHaveBeenCalled();
      await PATHS['a rollback']!({ ...s, parent: record('AWS::EC2::Subnet', 'subnet-1', {}) }, undefined);
      expect(listStacks).toHaveBeenCalledTimes(1);
    }
  );

  const V6 = { IpProtocol: '-1', CidrIpv6: '::/0' };
  it.each([
    ['a group that declares none', {}, [{ IpProtocol: '-1', CidrIp: '0.0.0.0/0' }, V6]],
    ['a CDK group once its VPC gains an IPv6 block', { SecurityGroupEgress: [ALL_OUT] }, [ALL_OUT, V6]],
  ])('is AWS adding its own egress rules to %s', async (_label, properties, egress) => {
    const s = {
      key: '',
      parent: record('AWS::EC2::SecurityGroup', 'sg-1', properties),
      secret: '',
      clean: {},
      live: { SecurityGroupIngress: [], SecurityGroupEgress: egress },
    };
    for (const run of Object.values(PATHS)) await run(s, undefined);
    expect(listStacks).not.toHaveBeenCalled();
  });
});

describe('wiring', () => {
  const SRC = join(import.meta.dirname, '..', '..', '..', 'src');
  const sources = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
    .filter((f) => f.endsWith('.ts'))
    .map((f) => ({ f, text: readFileSync(join(SRC, f), 'utf8') }));

  it('gives every rollback refresh and every rollback context the other stacks', () => {
    const calls = sources.filter(({ f, text }) => /await withRefreshedObservedBaseline\(/.test(text) && !f.endsWith('refresh.ts'));
    expect(calls).toHaveLength(4);
    for (const { f, text } of calls) expect(text, f).toContain('otherStacks: ctx.otherStacks');
    const contexts = sources.filter(
      ({ f, text }) =>
        /(: RollbackExecutorContext = \{|\): RollbackExecutorContext \{)/.test(text) &&
        // Captures no baseline, so it has nothing to compare with other stacks.
        !(f.endsWith('replay-lost-resolvers.ts') && text.includes('captureObservedState: false'))
    );
    expect(contexts).toHaveLength(3);
    for (const { f, text } of contexts) {
      expect(text, f).toContain("otherStacks: new OtherStackMembers(");
    }
  });

  it('sees a record this run drops after the lookup was built', () => {
    const minted: NonNullable<DroppedRecords['orphans']> = [];
    const host: DroppedRecords = {};
    const others = new OtherStackMembers({
      stateBackend: {} as never,
      logger,
      stackName: 'Mine',
      region: REGION,
      dropped: [host, { orphans: minted }],
    });
    expect(others.droppedRecords()).toEqual({ orphans: [], supersededResources: [] });
    minted.push({ logicalId: 'Late' } as never);
    host.supersededResources = [{ logicalId: 'Old' } as never];
    expect(others.droppedRecords()).toEqual({
      orphans: [{ logicalId: 'Late' }],
      supersededResources: [{ logicalId: 'Old' }],
    });
  });

  it('gives a deploy its automatic rollback the other stacks', () => {
    const deps = {
      logger,
      stateBackend: { listStacks, getState },
      stackRegion: REGION,
      options: {},
      recordedImports: () => [],
      recordedOutputReads: () => [],
      crossStackReadKeyNormalizer: () => (key: string) => key,
    };
    const context = rollbackExecutorContext(deps as never, stack('Mine', {}), 'Mine');
    expect(context.otherStacks).toBeInstanceOf(OtherStackMembers);
  });
});

describe.each(Object.entries(DECLARED_MEMBERS))('a member the resource declares: %s', (_name, x) => {
  const specs = REDACTED_SIBLING_SPECS.filter((s) => s.parent === x.type && x.key.startsWith(s.key));
  const recordOf = (declared: unknown) => record(x.type, 'parent-1', put(x.key, [declared]));
  const ask = (declared: unknown, live: unknown, previous: unknown[] = []) =>
    lookup().withoutOthersSecrets({
      logicalId: 'Parent',
      record: recordOf(declared),
      readback: put(x.key, [live, x.beside]),
      previous: put(x.key, [x.beside, ...previous]),
      siblings: () => ({}),
      mask: (text) => text,
    });

  it('reads no other stack for the value AWS returns for it', async () => {
    others = { Other: stack('Other', {}) };
    for (const live of [x.declared, x.aws]) await ask(x.declared, live);
    if (x.secret) await ask(x.secret('***'), x.secret(SECRET));
    if (x.changed) await ask(x.declared, x.changed, [x.changed]);
    expect(listStacks).not.toHaveBeenCalled();
  });

  // The endpoint of a subscription is its identity: another one is not the declared member.
  it.runIf(x.secret && x.key !== 'Subscription').each([true, false])(
    'does not take the secret another stack wrote to it for its own (stack readable: %s)',
    async (readable) => {
      const member = x.secret!('***') as Bag;
      for (const spec of specs) {
        const child = spec.statementId
          ? { [spec.statementId]: member['Sid'], Statement: '***' }
          : { ...member, InstanceRole: 'TASK', InstanceFleetType: 'TASK' };
        const parents = spec.parentFields.map((field) => [field, /s$/.test(field) ? ['parent-1'] : 'parent-1']);
        others = {
          Other: stack('Other', { Child: record(spec.child, 'child-1', { ...child, ...Object.fromEntries(parents) }) }),
        };
        unreadable = !readable;
        const kept = await ask(x.declared, x.secret!(SECRET));
        expect(kept).toEqual(put(x.key, [x.beside]));
        expect(listStacks).toHaveBeenCalled();
        listStacks.mockClear();
      }
    }
  );
});
