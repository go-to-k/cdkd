import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import {
  buildObservedCaptureSiblings,
  ObservedCapture,
  pruneMembersSiblingsStoppedWriting,
} from '../../../src/deployment/deploy-engine/observed-capture.js';
import { siblingOwnedRevertDesired } from '../../../src/provisioning/sibling-owned-members.js';
import { customWriterRevertRefusal } from '../../../src/cli/commands/drift/revert-sibling.js';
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
const NAME = 'R-one';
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
  /** What the rollback's own list of dropped records holds. */
  dropped?: Bag;
  recreated?: true;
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
async function rollback({ type, before, after, earlier, live, siblings = {}, dropped, recreated }: Write): Promise<Records> {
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
    ...(recreated && { recreated }),
    ...(dropped && { otherStacks: { droppedRecords: () => dropped, withoutOthersSecrets: async ({ readback }: Bag) => readback } as never }),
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
  ...Object.fromEntries(
    ['Role', 'User', 'Group'].flatMap((kind) => {
      const inlined = { type: typeOf(kind), key: 'Policies', list: [inline('a'), inline('b')], one: inline('m') };
      return [
        [`an inline policy that names the ${kind} in another case`, { ...inlined, by: record('AWS::IAM::Policy', { ...inline('M'), [`${kind}s`]: [NAME.toUpperCase()] }, undefined, 'M') }],
        [`a ${kind}Policy that names it in another case`, { ...inlined, by: record(`AWS::IAM::${kind}Policy`, { ...inline('M'), [`${kind}Name`]: NAME.toUpperCase() }, undefined, 'M') }],
        [`a managed policy that names the ${kind} in another case`, { type: typeOf(kind), key: 'ManagedPolicyArns', list: [aws('a'), own('b')], one: own('m'), by: record('AWS::IAM::ManagedPolicy', { [`${kind}s`]: [NAME.toUpperCase()] }, undefined, own('m')) }],
      ];
    })
  ),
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
    const live = { SecurityGroupIngress: [rule(1), rule(2, '10.1.0.0/16', { SourceSecurityGroupOwnerId: '1' })] };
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

const upper = (arn: string): string => arn.replace(/[^/]+$/, (name) => name.toUpperCase());
describe.each(Object.entries(WRITERS))('a %s of a policy ARN the template spells in another case', (_writer, write) => {
  it.each(['Role', 'User', 'Group'])('%s', async (name) => {
    for (const make of [aws, own]) {
      const before = { ManagedPolicyArns: [upper(make('a'))] };
      const after = { ManagedPolicyArns: [upper(make('a')), upper(make('b'))] };
      const held = { ManagedPolicyArns: [make('a'), make('b')] };
      const base = { type: typeOf(name), before, after, earlier: { ManagedPolicyArns: [make('a')] } };
      const state = await write({ ...base, live: held });
      expect(state['R']!.observedProperties).toEqual(held);
      expect(await drift(state, held)).toEqual([]);
      const live = { ManagedPolicyArns: [...held.ManagedPolicyArns, make('outside')] };
      const more = await write({ ...base, live });
      expect(more['R']!.observedProperties).toEqual(held);
      expect(await drift(more, live)).toEqual(['ManagedPolicyArns']);
    }
  });
});

it('takes an inline policy AWS keeps in its first spelling for the declared one', async () => {
  const live = { Policies: [inline('a'), inline('b')] };
  const state = await deploy({ type: 'AWS::IAM::Role', before: { Policies: [inline('a')] }, after: { Policies: [inline('a'), inline('B')] }, earlier: { Policies: [inline('a')] }, live });
  expect(state['R']!.observedProperties).toEqual(live);
});

describe.each(Object.entries(WRITERS))('a %s of a managed policy that lists its principals', (_writer, write) => {
  const type = 'AWS::IAM::ManagedPolicy';
  it.each(['Roles', 'Users', 'Groups'])('%s', async (key) => {
    const PolicyDocument = { Version: '2012-10-17', Statement: [] };
    const base = { type, before: { PolicyDocument, [key]: ['a'] }, after: { PolicyDocument, [key]: ['a', 'C'] }, earlier: { PolicyDocument, [key]: ['a'] } };
    const held = { PolicyDocument, [key]: ['a', 'c'] };
    const quiet = await write({ ...base, live: held });
    expect(quiet['R']!.observedProperties).toEqual(held);
    expect(await drift(quiet, held)).toEqual([]);

    const live = { PolicyDocument, [key]: ['a', 'b', 'c'] };
    const state = await write({ ...base, live });
    expect(state['R']!.observedProperties).toEqual(held);
    expect(await drift(state, live)).toEqual([key]);

    // `b` attaches the policy itself, in this stack or another one.
    const by = record(`AWS::IAM::${key.slice(0, -1)}`, { ManagedPolicyArns: [NAME.toUpperCase()] }, undefined, 'b');
    const here = await write({ ...base, live, siblings: { S: by } });
    expect(await drift(here, live)).toEqual([]);
    expect(await drift({ ...(await write({ ...base, live })), S: by }, live)).toEqual([]);

    const undeclared = await write({ ...base, before: { PolicyDocument }, after: { PolicyDocument }, earlier: { PolicyDocument, [key]: ['a'] }, live });
    expect(undeclared['R']!.observedProperties).toEqual(live);
  });
});

describe('the rules of a security group beside', () => {
  const type = 'AWS::EC2::SecurityGroup';
  const one = { SecurityGroupIngress: [rule(1)] };
  const two = { SecurityGroupIngress: [rule(1), rule(2)] };
  const byId = { IpProtocol: 'tcp', FromPort: 3, ToPort: 3, SourceSecurityGroupId: 'sg-1' };
  it('a rule of the stack that names its peer', async () => {
    const live = { SecurityGroupIngress: [rule(1), rule(2), byId] };
    const { SourceSecurityGroupId: _id, ...rest } = byId;
    const named = record('AWS::EC2::SecurityGroupIngress', { ...rest, SourceSecurityGroupName: 'n', GroupId: NAME }, undefined, 'recorded-without-a-rule-id');
    for (const write of [deploy, rollback]) {
      const state = await write({ type, before: one, after: two, earlier: one, live, siblings: { S: named } });
      expect(state['R']!.observedProperties).toEqual(live);
    }
    const elsewhere = { ...named, properties: { ...named.properties, GroupId: 'sg-other' } };
    const state = await deploy({ type, before: one, after: two, earlier: one, live, siblings: { S: elsewhere } });
    expect(state['R']!.observedProperties).toEqual(two);
  });
  it('a rule of the stack that has its id, which the read after a write does not leave out', async () => {
    const live = { SecurityGroupIngress: [rule(1), rule(2), rule(3)] };
    const S = { ...ingress(3), physicalId: 'sgr-0123' };
    const state = await deploy({ type, before: one, after: two, earlier: one, live, siblings: { S } });
    expect(state['R']!.observedProperties).toEqual(live);
  });
  it('one for all traffic that has ports', async () => {
    const all = { IpProtocol: '-1', CidrIp: '10.2.0.0/16' };
    const held = { SecurityGroupIngress: [rule(1), all] };
    const base = { type, before: one, after: { SecurityGroupIngress: [rule(1), { ...all, FromPort: 0, ToPort: 65535 }] }, earlier: one };
    expect((await deploy({ ...base, live: held }))['R']!.observedProperties).toEqual(held);
    const live = { SecurityGroupIngress: [...held.SecurityGroupIngress, rule(9)] };
    expect((await deploy({ ...base, live }))['R']!.observedProperties).toEqual(held);
  });
});

describe('another resource leaves the template as the list beside it changes', () => {
  /** The drain of a whole deploy from `state`, whose siblings are then `siblings`. */
  async function run(state: Records, properties: Bag, live: Bag, siblings: Records, replaced?: string): Promise<Records> {
    const before = state['R']!;
    const provider = providerOf(live);
    const capture = new ObservedCapture({
      logger,
      options: { captureObservedState: true, dryRun: false },
      resolver: {} as never,
      providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) } as never,
      printingSecretsFor: () => undefined,
      fingerprintNoEchoValues: () => undefined,
      provenanceCapture: () => ({ drainProvenanceCaptures: async () => 0 }) as never,
    });
    const next: Records = { ...structuredClone(siblings), R: record(before.resourceType, properties) };
    capture.kickOffObservedCapture(
      provider as never, 'R', NAME, before.resourceType, properties,
      { afterOwnWrite: true }, undefined, undefined, { sent: [], inPlace: true }
    );
    const run = { retainedOldOnReplacement: new Set(replaced ? [replaced] : []), replacedOldMaySurvive: new Map() };
    await capture.drainObservedCaptures(next, structuredClone(state), {}, run, { Resources: {} } as never);
    return next;
  }

  it.each(Object.entries(WRITTEN))('%s', async (_name, { type, key, list, one, by }) => {
    const [a, b] = list;
    const start: Records = { S: by, R: record(type, { [key]: [a] }, { [key]: [a] }) };
    const live = { [key]: [a, b, one] };
    const kept = { ...start, S: { ...by, deletionPolicy: 'Retain' as const } };

    const first = await run(kept, { [key]: [a, b] }, live, {});
    expect(first['R']!.observedProperties).toEqual(live);
    expect(await drift(first, live)).toEqual([]);
    const fewer = { [key]: [a, one] };
    const second = await run(first, { [key]: [a] }, fewer, {});
    expect(await drift(second, fewer), 'the next deploy').toEqual([]);
    // The deploy leaves the list alone.
    const other = await run(kept, { [key]: [a], Description: 'x' }, { ...fewer, Description: 'x' }, {});
    expect(await drift(other, { ...fewer, Description: 'x' })).toEqual([]);

    const replacement = { S: { ...by, physicalId: `${by.physicalId}-new`, properties: {} } };
    const replaced = await run(start, { [key]: [a, b] }, live, replacement, 'S');
    expect(await drift(replaced, live), 'a replaced one whose old copy stays').toEqual([]);

    // One the deploy deleted explains nothing.
    const gone = await run(start, { [key]: [a, b] }, live, {});
    expect(gone['R']!.observedProperties).toEqual({ [key]: [a, b] });
  });

  it.each(Object.entries(WRITTEN))('in a rollback that keeps it in AWS: %s', async (_name, { type, key, list, one, by }) => {
    const [a, b] = list;
    const live = { [key]: [a, one] };
    const base = { type, before: { [key]: [a, b] }, after: { [key]: [a] }, earlier: { [key]: [a] }, live };
    const state = await rollback({ ...base, dropped: { orphans: [{ logicalId: 'S', orphanedAt: 1, state: by }] } });
    expect(state['R']!.observedProperties).toEqual(live);
    expect(await drift(state, live)).toEqual([]);
    expect(await drift(await rollback({ ...base, dropped: {} }), live)).toEqual([key]);
  });
});

it('stores what a role the rollback created again holds', async () => {
  const live = { ManagedPolicyArns: [aws('a'), aws('outside')] };
  const list = { ManagedPolicyArns: [aws('a')] };
  const state = await rollback({ type: 'AWS::IAM::Role', before: list, after: list, earlier: list, live, recreated: true });
  expect(state['R']!.observedProperties).toEqual(live);
});

it('leaves a policy of the stack out of a role it does not list', async () => {
  const list = [aws('a'), aws('b')];
  const live = { ManagedPolicyArns: [...list, own('m')] };
  const siblings = { S: managed(['another']) };
  const state = await deploy({ type: 'AWS::IAM::Role', before: { ManagedPolicyArns: [aws('a')] }, after: { ManagedPolicyArns: list }, earlier: { ManagedPolicyArns: [aws('a')] }, live, siblings });
  expect(state['R']!.observedProperties).toEqual({ ManagedPolicyArns: list });
});

describe('a member the template and another resource both write, each in its own case', () => {
  const KINDS = ['Role', 'User', 'Group'];
  /** The resource, what it declares, what AWS holds, and the other writer. */
  const BOTH: Array<[string, string, string, unknown, unknown, ResourceState]> = KINDS.flatMap((kind): Array<[string, string, string, unknown, unknown, ResourceState]> => [
    [`ManagedPolicyArns of a ${kind}`, typeOf(kind), 'ManagedPolicyArns', own('reaD'), own('Read'), record('AWS::IAM::ManagedPolicy', { [`${kind}s`]: [NAME.toUpperCase()] }, undefined, own('Read'))],
    [`Policies of a ${kind}`, typeOf(kind), 'Policies', inline('reaD'), inline('Read'), record('AWS::IAM::Policy', { ...inline('READ'), [`${kind}s`]: [NAME.toUpperCase()] }, undefined, 'READ')],
    [`${kind}s of a managed policy`, 'AWS::IAM::ManagedPolicy', `${kind}s`, 'workeR', 'Worker', record(typeOf(kind), { ManagedPolicyArns: [NAME.toUpperCase()] }, undefined, 'Worker')],
  ]);

  it.each(BOTH)('%s: stays compared after a deploy and a rollback', async (_name, type, key, declared, held, S) => {
    const more = key === 'ManagedPolicyArns' ? aws('z') : key === 'Policies' ? inline('z') : 'z';
    const live = { [key]: [held, more] };
    const base = { type, before: { [key]: [declared] }, after: { [key]: [declared, more] }, earlier: { [key]: [held] }, live, siblings: { S } };
    for (const write of [deploy, rollback]) {
      const state = await write(base);
      expect(state['R']!.observedProperties).toEqual(live);
      expect(await drift(state, live)).toEqual([]);
      expect(await drift(state, { [key]: [more] }), 'detached outside').toEqual([key]);
    }
  });

  it.each(BOTH)('%s: stays in the baseline when the other writer goes', (_name, type, key, declared, held, S) => {
    const before: Records = { S, R: record(type, { [key]: [declared] }, { [key]: [held] }) };
    const next: Records = { R: before['R']! };
    pruneMembersSiblingsStoppedWriting(before, next);
    expect(next['R']!.observedProperties).toEqual({ [key]: [held] });

    // Without a declaration of its own, the member leaves with its writer, unless a third keeps it.
    const plain = { ...before, R: record(type, {}, { [key]: [held] }) };
    const pruned: Records = { R: plain.R };
    pruneMembersSiblingsStoppedWriting(plain, pruned);
    expect(pruned['R']!.observedProperties).toEqual({ [key]: [] });
    const lower = JSON.parse(JSON.stringify(S).replaceAll(NAME.toUpperCase(), NAME).replace(/read|worker/gi, (name) => name.toLowerCase())) as ResourceState;
    const kept: Records = { R: plain.R, T: lower };
    pruneMembersSiblingsStoppedWriting(plain, kept);
    expect(kept['R']!.observedProperties).toEqual({ [key]: [held] });
  });

  it.each(BOTH)('%s: a revert sends the one the other writer attaches once', (_name, type, key, declared, held, S) => {
    const context = { siblings: { S } } as never;
    const revert = (desired: unknown[], properties: Bag) =>
      siblingOwnedRevertDesired(type, NAME, { [key]: desired }, { [key]: [held] }, properties, context)[key];
    expect(revert([], {})).toEqual([held]);
    expect(revert([held], {})).toEqual([held]);
    expect(revert([declared], { [key]: [declared] })).toEqual([declared]);
  });

  it.each(KINDS)('finds the policies that name a captured %s', async (kind) => {
    const template = {
      Resources: {
        P: { Type: 'AWS::IAM::Policy', Properties: { PolicyName: 'p', [`${kind}s`]: [NAME.toUpperCase()] } },
        M: { Type: 'AWS::IAM::ManagedPolicy', Properties: { [`${kind}s`]: [NAME.toUpperCase()] } },
      },
    };
    const attached = { [`${kind}s`]: [NAME.toUpperCase()] };
    const state = { M: record('AWS::IAM::ManagedPolicy', {}, undefined, own('m')), Old: record('AWS::IAM::ManagedPolicy', attached, undefined, own('old')) };
    const deps = { options: { captureObservedState: true } } as never;
    const found = await buildObservedCaptureSiblings(deps, typeOf(kind), 'R', NAME, template as never, state, 'S');
    expect(Object.keys(found?.siblings ?? {}).sort()).toEqual(['M', 'Old', 'P']);
  });
});

it('finds the custom resource of another stack that names a role in another case, and no such bucket', () => {
  const changes = [{ path: 'ManagedPolicyArns' }];
  const refusal = (type: string) =>
    customWriterRevertRefusal({ logicalId: 'R', changes } as never, {
      state: { resources: { R: record(type, {}, {}) } },
      crossStackWriters: { siblings: { C: record('Custom::Attach', { Target: NAME.toUpperCase() }) } },
    } as never);
  expect(refusal('AWS::IAM::Role')).toContain('Custom::Attach');
  expect(refusal('AWS::S3::Bucket')).toBeUndefined();
});

describe('a grant another resource writes, changed by the same deploy (go-to-k/cdkd#9714)', () => {
  it('on an event bus', async () => {
    const said = (Sid: string, Action: string): Bag => ({
      Sid, Effect: 'Allow', Principal: { AWS: 'arn:aws:iam::123456789012:root' }, Action,
      Resource: 'arn:aws:events:us-east-1:123456789012:event-bus/R-one',
    });
    const bus = (...Statement: Bag[]): Bag => ({ Name: NAME, Policy: { Version: '2012-10-17', Statement } });
    const S = record('AWS::Events::EventBusPolicy', {
      EventBusName: NAME, StatementId: 'sib', Statement: said('sib', 'events:DescribeRule'),
    }, undefined, `${NAME}|sib`);
    const live = bus(said('own', 'events:PutRule'), said('sib', 'events:DescribeRule'));
    const state = await deploy({
      type: 'AWS::Events::EventBus', before: bus(said('own', 'events:PutEvents')), after: bus(said('own', 'events:PutRule')),
      earlier: bus(said('own', 'events:PutEvents'), said('sib', 'events:PutEvents')), live, siblings: { S },
    });
    expect(JSON.stringify(state['R']!.observedProperties)).not.toContain('sib","Effect":"Allow","Principal":{"AWS":"arn:aws:iam::123456789012:root"},"Action":"events:PutEvents');
    expect(await drift(state, live)).toEqual([]);
  });

  it('on a role', async () => {
    const S = record('AWS::IAM::Policy', { PolicyName: 'sib', Roles: [NAME], PolicyDocument: inline('sib', 'new')['PolicyDocument'] }, undefined, 'sib');
    const live = { Policies: [inline('own', 'new'), inline('sib', 'new')] };
    const state = await deploy({
      type: 'AWS::IAM::Role', before: { Policies: [inline('own', 'old')] }, after: { Policies: [inline('own', 'new')] },
      earlier: { Policies: [inline('own', 'old'), inline('sib', 'old')] }, live, siblings: { S },
    });
    expect(await drift(state, live)).toEqual([]);
    // One no other resource writes, accepted and edited again.
    const alone = await deploy({
      type: 'AWS::IAM::Role', before: { Policies: [inline('own', 'old')] }, after: { Policies: [inline('own', 'new')] },
      earlier: { Policies: [inline('own', 'old'), inline('sib', 'old')] }, live,
    });
    expect(await drift(alone, live)).toEqual(['Policies']);
  });
});
