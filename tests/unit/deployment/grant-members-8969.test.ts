import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import { installExpectedBaseline } from '../../../src/deployment/deploy-engine/observed-capture-expected.js';
import { buildReadCurrentStateContext } from '../../../src/deployment/read-current-state-context.js';
import { withRefreshedObservedBaseline } from '../../../src/deployment/rollback-executor/replay-observed-refresh.js';
import type { ResourceState } from '../../../src/types/state.js';

/**
 * go-to-k/cdkd#8969: a provider sends only its own changes to a list of grants, so a member
 * attached outside cdkd is still in the read after a write of that very list.
 */

type Bag = Record<string, any>;
type Records = Record<string, ResourceState>;
const NAME = 'r-1';
const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
beforeEach(() => void vi.clearAllMocks());
afterEach(() => void vi.unstubAllEnvs());

const record = (resourceType: string, properties: Bag, observedProperties?: Bag, physicalId = NAME): ResourceState =>
  structuredClone({
    physicalId, resourceType, properties, attributes: {}, dependencies: [],
    ...(observedProperties && { observedProperties }),
  });
const providerOf = (live: Bag) => ({ readCurrentState: vi.fn(async () => structuredClone(live)) });

interface Write {
  type: string;
  before: Bag;
  after: Bag;
  earlier: Bag | undefined;
  live: Bag;
  siblings?: Records;
}

async function deploy({ type, before, after, earlier, live, siblings = {} }: Write): Promise<Records> {
  const target = record(type, after);
  const state = { ...structuredClone(siblings), R: target };
  await installExpectedBaseline(
    { logger, providerRegistry: { getProviderFor: () => ({ provider: providerOf(live) }) } as never },
    'R', target, structuredClone(live), state, record(type, before, earlier)
  );
  return state;
}

/** Reverts a deploy that went from `after` to `before`, so both writers send the same change. */
async function rollback({ type, before, after, earlier, live, siblings = {} }: Write): Promise<Records> {
  const restored = record(type, after, earlier);
  const state: Records = { ...structuredClone(siblings), R: { ...structuredClone(restored), properties: before } };
  const next = await withRefreshedObservedBaseline(restored, {
    provider: providerOf(live) as never,
    op: { logicalId: 'R', resourceType: type, properties: before },
    desiredProps: restored.properties,
    restored,
    stateResources: state,
    secrets: new Map(),
    noEcho: { substituted: [] },
    mask: (text) => text,
    logger,
    inScope: (fn) => fn(),
    capture: true,
    publicTokens: new Set(),
  });
  return { ...state, R: next };
}

async function drift(state: Records, live: Bag): Promise<string[]> {
  const resource = state['R']!;
  const changes = await computeDriftChanges({
    resource, logicalId: 'R', provider: providerOf(live) as never,
    comparisonBaseline: resource.observedProperties ?? resource.properties,
    aws: structuredClone(live),
    resolvePrincipalUniqueId: async () => undefined,
    readContext: buildReadCurrentStateContext({ resources: state } as never, 'R'),
  });
  return changes.map((change) => change.path.split(/[.[]/)[0]!);
}

const WRITERS = { deploy, rollback };
const inline = (PolicyName: string, Resource = '*'): Bag => ({
  PolicyName,
  PolicyDocument: { Version: '2012-10-17', Statement: [{ Effect: 'Allow', Action: 's3:*', Resource }] },
});
const aws = (name: string): string => `arn:aws:iam::aws:policy/${name}`;
const own = (name: string): string => `arn:aws:iam::123456789012:policy/${name}`;
const rule = (port: number, CidrIp = '10.0.0.0/8', more: Bag = {}): Bag => ({ IpProtocol: 'tcp', FromPort: port, ToPort: port, CidrIp, ...more });

/** Members `a`, `b`, `c` of the template, and one attached outside, as each list spells them. */
const LISTS: Record<string, { types: string[]; member: (name: string) => unknown }> = {
  ManagedPolicyArns: { types: ['Role', 'User', 'Group'], member: (name) => (name === 'b' ? own(name) : aws(name)) },
  Policies: { types: ['Role', 'User', 'Group'], member: (name) => inline(name) },
  Groups: { types: ['User'], member: (name) => name },
  SecurityGroupIngress: { types: ['SecurityGroup'], member: (name) => rule(name.charCodeAt(0)) },
  SecurityGroupEgress: { types: ['SecurityGroup'], member: (name) => rule(name.charCodeAt(0)) },
};
const typeOf = (type: string): string => `AWS::${type === 'SecurityGroup' ? 'EC2' : 'IAM'}::${type}`;
const CHANGES: Record<string, [string[], string[]]> = {
  reorder: [['a', 'b'], ['b', 'a']],
  add: [['a'], ['a', 'b']],
  'add first': [['a'], ['b', 'a']],
  remove: [['a', 'b'], ['a']],
  swap: [['a', 'b'], ['a', 'c']],
  'swap all': [['a'], ['b', 'c']],
  none: [['a', 'b'], ['a', 'b']],
};
const ROWS = Object.entries(LISTS).flatMap(([key, { types, member }]) =>
  types.flatMap((type) =>
    Object.entries(CHANGES).map(([name, [from, to]]) => ({
      name, key, type: typeOf(type), member,
      before: { [key]: from.map(member) },
      after: { [key]: to.map(member) },
    }))
  )
);

describe.each(Object.entries(WRITERS))('a %s that sends a list of grants', (_writer, write) => {
  it.each(ROWS)('$name: $key of $type', async ({ name, type, key, member, before, after }) => {
    const base = { type, before, after, earlier: before };
    const clean = { [key]: [...after[key]!].reverse() };
    const quiet = await write({ ...base, live: clean });
    expect(quiet['R']!.observedProperties).toEqual(clean);
    expect(await drift(quiet, clean)).toEqual([]);

    const live = { [key]: [member('outside'), ...after[key]!] };
    const state = await write({ ...base, live });
    expect(state['R']!.observedProperties).toEqual({ [key]: after[key] });
    expect(await drift(state, live)).toEqual([key]);
    // Once the revert removes it.
    expect(await drift(state, { [key]: after[key] })).toEqual([]);

    const again = await write({ type, before: after, after: before, earlier: state['R']!.observedProperties, live: { [key]: [...before[key]!, member('outside')] } });
    expect(again['R']!.observedProperties).toEqual({ [key]: before[key] });

    // An unsent key takes the template's value there.
    if (name === 'none') return;
    const unknown = await deploy({ ...base, earlier: undefined, live });
    expect(unknown['R']!.observedProperties, 'no earlier baseline').toEqual(live);
  });

  it.each(ROWS.filter((row) => row.name === 'add'))('accepted earlier: $key of $type', async ({ type, key, member, before, after }) => {
    const live = { [key]: [...after[key]!, member('outside')] };
    const state = await write({ type, before, after, earlier: { [key]: [...before[key]!, member('outside')] }, live });
    expect(state['R']!.observedProperties).toEqual(live);
    expect(await drift(state, live)).toEqual([]);
  });

  it.each(['Role', 'User', 'Group'])('leaves out one attached as the template drops the whole list: %s', async (name) => {
    const live = { ManagedPolicyArns: [aws('outside')], Policies: [inline('outside')] };
    const state = await write({
      type: typeOf(name),
      before: { ManagedPolicyArns: [aws('a')], Policies: [inline('a')] },
      after: {},
      earlier: { ManagedPolicyArns: [aws('a')], Policies: [inline('a')] },
      live,
    });
    expect((await drift(state, live)).sort()).toEqual(['ManagedPolicyArns', 'Policies']);
    expect(await drift(state, {})).toEqual([]);
  });

  it('leaves out one beside a policy whose document the state masks', async () => {
    const live = { Policies: [inline('a', 'hunter2'), inline('b'), inline('outside')] };
    const state = await write({
      type: 'AWS::IAM::Role',
      before: { Policies: [inline('a', '{{resolve:secretsmanager:s}}')] },
      after: { Policies: [inline('a', '{{resolve:secretsmanager:s}}'), inline('b')] },
      earlier: { Policies: [inline('a', '{{resolve:secretsmanager:s}}')] },
      live,
    });
    const names = (state['R']!.observedProperties!['Policies'] as Bag[]).map((policy) => policy['PolicyName']);
    expect(names).toEqual(['a', 'b']);
  });
});

const policy = (name: string, Roles = [NAME]): ResourceState => record('AWS::IAM::Policy', { ...inline(name), Roles }, undefined, name);
const managed = (Roles = [NAME]): ResourceState => record('AWS::IAM::ManagedPolicy', { Roles }, undefined, own('m'));
const membership = (GroupName: string): ResourceState => record('AWS::IAM::UserToGroupAddition', { GroupName, Users: [NAME] }, undefined, GroupName);
const ingress = (port: number): ResourceState => record('AWS::EC2::SecurityGroupIngress', { ...rule(port), GroupId: NAME }, undefined, 'recorded-without-a-rule-id');

/** What another resource writes beside a list this update sends, in this stack or another one. */
const WRITTEN: Record<string, { type: string; key: string; list: unknown[]; one: unknown; by: ResourceState }> = {
  'an inline policy': { type: 'AWS::IAM::Role', key: 'Policies', list: [inline('a'), inline('b')], one: inline('m'), by: policy('m') },
  'a managed policy': { type: 'AWS::IAM::Role', key: 'ManagedPolicyArns', list: [aws('a'), own('b')], one: own('m'), by: managed() },
  'a membership': { type: 'AWS::IAM::User', key: 'Groups', list: ['a', 'b'], one: 'M', by: membership('m') },
  'a rule': { type: 'AWS::EC2::SecurityGroup', key: 'SecurityGroupIngress', list: [rule(1), rule(2)], one: rule(3), by: ingress(3) },
};

describe.each(Object.entries(WRITERS))('a %s beside another resource that writes', (_writer, write) => {
  it.each(Object.entries(WRITTEN))('%s', async (_name, { type, key, list, one, by }) => {
    const [a, b] = list;
    const both = { [key]: [a, b, one] };
    const base = { type, before: { [key]: [a] }, after: { [key]: list }, earlier: { [key]: [a] } };

    const here = await write({ ...base, live: both, siblings: { S: by } });
    expect(here['R']!.observedProperties, 'this stack').toEqual(both);
    expect(await drift(here, both)).toEqual([]);

    // Only `cdkd drift` loads another stack's records.
    const there = await write({ ...base, live: both });
    expect(await drift({ ...there, S: by }, both), 'another stack').toEqual([]);

    const out = await write({ ...base, before: { [key]: [a, one] }, after: { [key]: [a] }, earlier: { [key]: [a, one] }, live: { [key]: [a, one] }, siblings: { S: by } });
    expect(await drift(out, { [key]: [a, one] }), 'moved to it').toEqual([]);

    const back = await write({ ...base, before: { [key]: [a] }, after: { [key]: [a, one] }, earlier: { [key]: [a] }, live: { [key]: [a, one] } });
    expect(await drift(back, { [key]: [a, one] }), 'moved from it').toEqual([]);
  });
});

it('compares a group name ignoring case, and AWS-managed and own policies apart', async () => {
  const groups = { type: 'AWS::IAM::User', before: { Groups: ['Admins'] }, after: { Groups: ['Admins', 'Devs'] }, earlier: { Groups: ['Admins'] } };
  const same = await deploy({ ...groups, live: { Groups: ['admins', 'devs'] } });
  expect(same['R']!.observedProperties).toEqual({ Groups: ['admins', 'devs'] });
  const arns = { type: 'AWS::IAM::Role', before: { ManagedPolicyArns: [own('x')] }, after: { ManagedPolicyArns: [own('x'), aws('y')] }, earlier: { ManagedPolicyArns: [own('x')] } };
  const other = await deploy({ ...arns, live: { ManagedPolicyArns: [own('x'), aws('y'), aws('x')] } });
  expect(other['R']!.observedProperties).toEqual({ ManagedPolicyArns: [own('x'), aws('y')] });
});

it('leaves out a policy attached before a rollback under --no-wait', async () => {
  vi.stubEnv('CDKD_NO_WAIT', 'true');
  const list = { ManagedPolicyArns: [aws('a')] };
  const live = { ManagedPolicyArns: [aws('a'), aws('outside')] };
  const state = await rollback({ type: 'AWS::IAM::Role', before: { ManagedPolicyArns: [aws('a'), aws('b')] }, after: list, earlier: list, live });
  expect(state['R']!.observedProperties).toEqual(list);
});

it('makes no claim about a list with a name it cannot tell', async () => {
  const live = { ManagedPolicyArns: [aws('a'), aws('b')] };
  for (const hidden of ['***', { Ref: 'P' }, '{{resolve:ssm:p}}']) {
    const state = await deploy({ type: 'AWS::IAM::Role', before: { ManagedPolicyArns: [aws('a')] }, after: { ManagedPolicyArns: [aws('a'), hidden] }, earlier: { ManagedPolicyArns: [aws('a')] }, live });
    expect(state['R']!.observedProperties).toEqual(live);
  }
});

describe('the rules of a security group', () => {
  const type = 'AWS::EC2::SecurityGroup';
  const own1 = { SecurityGroupIngress: [rule(1)] };
  it('are the same in any spelling AWS gives them', async () => {
    const live = { SecurityGroupIngress: [rule(1, '10.0.0.0/8', { Description: 'x' }), rule(2, '10.1.0.0/16', { SourceSecurityGroupOwnerId: '1' })] };
    const state = await deploy({ type, before: own1, after: { SecurityGroupIngress: [rule(1), { ...rule(2, '10.1.2.3/16'), IpProtocol: 6, FromPort: '2' }] }, earlier: own1, live });
    expect(state['R']!.observedProperties).toEqual(live);
  });
  it('are not judged where AWS does not hold a declared one as written', async () => {
    const live = { SecurityGroupIngress: [rule(1), { IpProtocol: 'tcp', FromPort: 2, ToPort: 2, SourceSecurityGroupId: 'sg-1' }] };
    const state = await deploy({ type, before: own1, after: { SecurityGroupIngress: [rule(1), { IpProtocol: 'tcp', FromPort: 2, ToPort: 2, SourceSecurityGroupName: 'n' }] }, earlier: own1, live });
    expect(state['R']!.observedProperties).toEqual(live);
  });
  it('keep the egress rules AWS adds by itself', async () => {
    const all = { IpProtocol: '-1', CidrIp: '0.0.0.0/0' };
    const six = { IpProtocol: '-1', CidrIpv6: '::/0' };
    for (const [before, after] of [[[{ ...all, Description: 'x' }], [all]], [[rule(1)], [all]], [undefined, [all]]]) {
      const live = { SecurityGroupEgress: [all, six] };
      const state = await deploy({ type, before: before ? { SecurityGroupEgress: before } : {}, after: { SecurityGroupEgress: after }, earlier: { SecurityGroupEgress: before ?? [all] }, live });
      expect(await drift(state, live)).toEqual([]);
    }
    const gone = await deploy({ type, before: { SecurityGroupEgress: [rule(1)] }, after: {}, earlier: { SecurityGroupEgress: [rule(1)] }, live: { SecurityGroupEgress: [all] } });
    expect(await drift(gone, { SecurityGroupEgress: [all] })).toEqual([]);
  });
});
