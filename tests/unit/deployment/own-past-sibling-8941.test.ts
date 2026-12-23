import { describe, expect, it, vi } from 'vite-plus/test';
import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import {
  ObservedCapture,
  pruneMembersSiblingsStoppedWriting,
} from '../../../src/deployment/deploy-engine/observed-capture.js';
import { OtherStackMembers } from '../../../src/deployment/other-stack-members.js';
import { buildReadCurrentStateContext } from '../../../src/deployment/read-current-state-context.js';
import { withRefreshedObservedBaseline } from '../../../src/deployment/rollback-executor/replay-observed-refresh.js';
import { stateWithoutRedactedSiblingMembers } from '../../../src/deployment/sibling-redacted-baselines.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import { CASES, PARENT, put } from '../provisioning/_redacted-sibling-cases.js';

/**
 * go-to-k/cdkd#8941: a member the parent declares itself is in the stored baseline whatever redacted
 * record of the stack may match it, and a baseline never holds the secret of one.
 */
type Bag = Record<string, unknown>;
type Records = Record<string, ResourceState>;
const record = (resourceType: string, physicalId: string, properties: Bag, more: object = {}) =>
  ({ resourceType, physicalId, properties, attributes: {}, dependencies: [], ...more }) as ResourceState;
const stateOf = (resources: Records, more: object = {}): StackState =>
  ({ version: 18, stackName: 'Mine', region: 'us-east-1', resources, outputs: {}, lastModified: 0, ...more }) as StackState;

const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
const listStacks = vi.fn(async () => [{ stackName: 'Mine', region: 'us-east-1' }]);
const lookup = (dropped: object = {}): OtherStackMembers =>
  new OtherStackMembers({
    stateBackend: { listStacks, getState: vi.fn() } as never,
    logger,
    stackName: 'Mine',
    region: 'us-east-1',
    dropped: [dropped],
  });

/** What a deploy saves: the capture after the parent's update, the drain, the prune, the save gate. */
async function drained(before: StackState, after: StackState, live: Bag, atCapture = after) {
  const capture = new ObservedCapture({
    logger,
    options: { captureObservedState: true },
    resolver: {} as never,
    providerRegistry: { getProviderFor: () => ({ provider: {}, provisionedBy: 'sdk' }) } as never,
    printingSecretsFor: () => undefined,
    fingerprintNoEchoValues: () => undefined,
    provenanceCapture: () => ({ drainProvenanceCaptures: async () => 0 }) as never,
    otherStacks: lookup(),
  });
  const parent = after.resources['Parent']!;
  capture.kickOffObservedCapture(
    { readCurrentState: async () => structuredClone(live) } as never,
    'Parent',
    parent.physicalId,
    parent.resourceType,
    parent.properties,
    { ...buildReadCurrentStateContext(atCapture, 'Parent'), afterOwnWrite: true }
  );
  await capture.drainObservedCaptures(after.resources, before.resources, { before, now: after });
  return after.resources['Parent']!;
}

async function deploy(before: StackState, after: StackState, live: Bag, atCapture = after) {
  await drained(before, after, live, atCapture);
  pruneMembersSiblingsStoppedWriting(before.resources, after.resources, undefined, undefined, { before, now: after });
  return stateWithoutRedactedSiblingMembers(after).resources['Parent']!;
}

const drift = (after: StackState, parent: ResourceState, live: Bag) =>
  computeDriftChanges({
    resource: parent,
    logicalId: 'Parent',
    provider: {} as never,
    logger,
    comparisonBaseline: parent.observedProperties!,
    aws: live,
    resolvePrincipalUniqueId: async () => undefined,
    readContext: buildReadCurrentStateContext({ ...after, resources: { ...after.resources, Parent: parent } }, 'Parent'),
  });

const PLAIN = '198.51.100.20/32';
const SECRET = '198.51.100.7/32';
const DESCRIBED = 'secret-description';
const rule = (CidrIp: string, Description?: string): Bag => ({
  IpProtocol: 'tcp',
  FromPort: 443,
  ToPort: 443,
  CidrIp,
  ...(Description !== undefined && { Description }),
});
interface Pair {
  child: string;
  parent: string;
  key: string;
  parentId: string;
  childId: string;
  properties: Bag;
  live: (value: string) => unknown;
  /** The member the parent declares; `live` of a plain value unless the secret sits elsewhere. */
  declared: unknown;
  stranger?: unknown;
  /** The record names the member for certain, so the declared one replaces the secret one. */
  certain: boolean;
}
const described = (way: 'Ingress' | 'Egress'): Pair => ({
  child: `AWS::EC2::SecurityGroup${way}`,
  parent: 'AWS::EC2::SecurityGroup',
  key: `SecurityGroup${way}`,
  parentId: PARENT,
  childId: 'sgr-1',
  properties: { GroupId: PARENT, ...rule(PLAIN, '***') },
  live: () => rule(PLAIN, DESCRIBED),
  declared: rule(PLAIN),
  stranger: rule('10.0.0.0/8'),
  certain: true,
});
const PAIRS: Record<string, Pair> = {
  ...Object.fromEntries(
    Object.entries(CASES).map(([name, c]) => {
      const [child, parent, key] = name.split('|') as [string, string, string];
      return [
        name,
        {
          child,
          parent,
          key,
          parentId: c.parentId ?? PARENT,
          childId: c.childId ?? 'child-1',
          properties: c.child('***'),
          live: c.live,
          declared: c.live(PLAIN),
          ...(c.stranger !== undefined && { stranger: c.stranger }),
          certain: key === 'Policies' || c.stranger === undefined,
        },
      ];
    })
  ),
  'an ingress rule with a secret description': described('Ingress'),
  'an egress rule with a secret description': described('Egress'),
};
const HELD = ['current', 'deleted', 'replaced', 'orphans', 'supersededResources', 'cleaned up'] as const;

function setUp(pair: Pair, held: (typeof HELD)[number]) {
  const bag = (...members: unknown[]): Bag =>
    put(pair.key, pair.stranger === undefined ? members[0] : [pair.stranger, ...members]);
  const child = record(pair.child, pair.childId, pair.properties);
  const parentWas = record(pair.parent, pair.parentId, {}, { observedProperties: {} });
  const parentNow = record(pair.parent, pair.parentId, bag(pair.declared));
  const listed = { supersededResources: [{ logicalId: 'Child', state: child }] };
  const more = held === 'orphans' || held === 'supersededResources' ? { [held]: listed.supersededResources } : {};
  const inState = held === 'current' || held === 'deleted' || held === 'replaced';
  const elsewhere = Object.fromEntries(
    Object.keys(pair.properties).map((key) => [key, 'elsewhere'])
  );
  return {
    bag,
    before: stateOf({ Parent: parentWas, ...(inState && { Child: child }) }, held === 'cleaned up' ? listed : more),
    after: stateOf(
      {
        Parent: parentNow,
        ...(held === 'current' && { Child: child }),
        ...(held === 'replaced' && { Child: record(pair.child, 'child-2', elsewhere) }),
      },
      more
    ),
  };
}

describe.each(Object.entries(PAIRS))('%s', (_name, pair) => {
  it.each(HELD)('keeps the member the parent declares (record %s)', async (held) => {
    const s = setUp(pair, held);
    const live = s.bag(pair.declared);
    const atCapture = held === 'current' ? s.after : { ...s.after, resources: { ...s.before.resources, Parent: s.after.resources['Parent']! } };
    const stored = await deploy(s.before, s.after, live, atCapture);
    expect(stored.observedProperties).toMatchObject(live);
    expect(await drift(s.after, stored, live)).toEqual([]);
  });

  it.each(HELD)('stores no secret the readback still holds in its place (record %s)', async (held) => {
    const s = setUp(pair, held);
    const stored = await deploy(s.before, s.after, s.bag(pair.live(SECRET)));
    expect(JSON.stringify(stored)).not.toContain(SECRET);
    expect(JSON.stringify(stored)).not.toContain(DESCRIBED);
    const gone = held === 'deleted' || held === 'replaced' || held === 'cleaned up';
    if (!gone && pair.certain) {
      // Neither side holds the member while a record may still own it, so none is reported lost.
      expect(await drift(s.after, stored, s.bag(pair.live(SECRET)))).toEqual([]);
    }
    if (gone && pair.certain) {
      expect(stored.observedProperties).toMatchObject(s.bag(pair.declared));
      expect(await drift(s.after, stored, s.bag(pair.declared))).toEqual([]);
    }
  });

  it.each(['current', 'orphans', 'supersededResources'] as const)(
    'keeps it in a rollback (record in %s)',
    async (held) => {
      const s = setUp(pair, held);
      const live = s.bag(pair.declared);
      const { Parent, ...beside } = s.after.resources;
      const restored = { ...Parent!, observedProperties: {} };
      const next = await withRefreshedObservedBaseline(restored, {
        provider: { readCurrentState: async () => live } as never,
        op: { logicalId: 'Parent', resourceType: pair.parent, properties: {} },
        desiredProps: restored.properties,
        restored,
        stateResources: { ...beside, Parent: restored },
        secrets: new Map() as never,
        noEcho: { substituted: [] },
        mask: (text) => text,
        logger,
        inScope: (fn) => fn(),
        capture: true,
        publicTokens: new Set(),
        otherStacks: lookup(s.after),
      });
      expect(next.observedProperties).toMatchObject(live);
    }
  );
});

const policy = (PolicyName: string, Resource: string): Bag => ({
  PolicyName,
  PolicyDocument: { Statement: [{ Effect: 'Allow', Action: 's3:Get*', Resource }] },
});
const second = { ...rule('10.9.0.0/16'), FromPort: 80, ToPort: 80 };
const MOVES = {
  role: {
    type: 'AWS::IAM::Role',
    key: 'Policies',
    first: policy('P', '*'),
    second: policy('Q', 'q'),
    other: policy('R', 'r'),
    hidden: policy('P', '***'),
    child: 'AWS::IAM::RolePolicy',
    removed: { ...policy('P', '***'), RoleName: PARENT },
    added: { ...policy('Q', 'q'), RoleName: PARENT },
  },
  group: {
    type: 'AWS::EC2::SecurityGroup',
    key: 'SecurityGroupIngress',
    first: rule(PLAIN),
    second,
    other: { ...second, FromPort: 81, ToPort: 81 },
    hidden: rule(PLAIN, '***'),
    child: 'AWS::EC2::SecurityGroupIngress',
    removed: { ...rule(PLAIN, '***'), GroupId: PARENT },
    added: { ...second, GroupId: PARENT },
  },
};

describe.each(Object.entries(MOVES))('a member of a %s moved inline beside a new one', (_name, move) => {
  it.each(['deleted', 'replaced'])('is stored and not drift (old record %s)', async (how) => {
    const first = record(move.child, 'old-1', move.removed);
    const own = { [move.key]: [move.first] };
    const before = stateOf({
      Parent: record(move.type, PARENT, {}, { observedProperties: { [move.key]: [] } }),
      Child: first,
    });
    const added = record(move.child, 'new-1', move.added);
    const after = stateOf({
      Parent: record(move.type, PARENT, own),
      ...(how === 'deleted' ? { Second: added } : { Child: added }),
    });
    const live = { [move.key]: [move.first, move.second] };
    const stored = await deploy(before, after, live);
    expect(stored.observedProperties![move.key]).toContainEqual(move.first);
    expect(await drift(after, stored, live)).toEqual([]);
    expect(listStacks).not.toHaveBeenCalled();
  });

  it('is stored by the drain alone when the read still held the secret one', async () => {
    const secret = move.key === 'Policies' ? policy('P', SECRET) : rule(PLAIN, DESCRIBED);
    const before = stateOf({
      Parent: record(move.type, PARENT, {}, { observedProperties: { [move.key]: [] } }),
      Child: record(move.child, 'old-1', move.removed),
    });
    const live = { [move.key]: [secret, move.second, move.other] };
    for (const [declared, stored] of [
      [move.first, [move.second, move.other, move.first]],
      // Its own secret is not known here, so no `***` stands in for it.
      [move.hidden, [move.second, move.other]],
    ]) {
      const after = stateOf({ Parent: record(move.type, PARENT, { [move.key]: [declared] }) });
      const parent = await drained(before, after, live);
      expect(parent.observedProperties![move.key]).toEqual(stored);
    }
  });
});

it('leaves the member out while the new copy of a replaced record still writes it', async () => {
  const move = MOVES.role;
  const child = (id: string) => record(move.child, id, move.removed);
  const before = stateOf({
    Parent: record(move.type, PARENT, {}, { observedProperties: {} }),
    Child: child('old-1'),
  });
  const after = stateOf({
    Parent: record(move.type, PARENT, { Policies: [move.first] }),
    Child: child('new-1'),
  });
  const live = { Policies: [policy('P', SECRET)] };
  const stored = await deploy(before, after, live);
  expect(stored.observedProperties).toEqual({ Policies: [] });
  expect(await drift(after, stored, live)).toEqual([]);
});

it('tells the statements of an event bus policy apart', async () => {
  const mine = { Sid: 's', Principal: 'mine' };
  const secret = { Sid: 's', Principal: SECRET };
  const added = { Sid: 'added', Principal: 'x' };
  const child = record('AWS::Events::EventBusPolicy', 'p', { EventBusName: PARENT, StatementId: 's', Statement: '***' });
  const run = async (current: boolean, ...Statement: Bag[]) => {
    const before = stateOf({ Parent: record('AWS::Events::EventBus', PARENT, {}, { observedProperties: {} }), Child: child });
    const after = stateOf({
      Parent: record('AWS::Events::EventBus', PARENT, { Policy: { Statement: [mine] } }),
      ...(current && { Child: child }),
    });
    return (await deploy(before, after, { Policy: { Statement } })).observedProperties;
  };
  for (const current of [true, false]) {
    expect(await run(current, mine, added)).toEqual({ Policy: { Statement: [mine, added] } });
  }
  expect(await run(true, secret, added)).toEqual({ Policy: { Statement: [added] } });
  expect(await run(false, secret, added)).toEqual({ Policy: { Statement: [added, mine] } });
});
