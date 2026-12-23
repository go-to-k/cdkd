import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { ObservedCapture } from '../../../src/deployment/deploy-engine/observed-capture.js';
import { OtherStackMembers } from '../../../src/deployment/other-stack-members.js';
import { withRefreshedObservedBaseline } from '../../../src/deployment/rollback-executor/replay-observed-refresh.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

/**
 * go-to-k/cdkd#8941: consecutive updates of a resource another stack writes to. A list the resource
 * declares inline, or a grant it does not declare, keeps its earlier baseline, so a member of
 * another stack costs no read of its state.
 */

type Bag = Record<string, unknown>;
const REGION = 'us-east-1';
const ID = 'parent-1';
const SECRET = '198.51.100.7/32';
const HIDDEN = '***';

const rule = (port: number, CidrIp: string): Bag => ({ IpProtocol: 'tcp', FromPort: port, ToPort: port, CidrIp });
const policy = (PolicyName: string, Resource: string): Bag => ({
  PolicyName,
  PolicyDocument: { Version: '2012-10-17', Statement: [{ Effect: 'Allow', Action: 's3:Get*', Resource }] },
});
interface Parent {
  type: string;
  key: string;
  own: Bag;
  theirs: Bag;
  child: (value: string) => { resourceType: string; properties: Bag };
}
const GROUP: Parent = {
  type: 'AWS::EC2::SecurityGroup',
  key: 'SecurityGroupIngress',
  own: rule(22, '10.0.0.0/8'),
  theirs: rule(443, SECRET),
  child: (value) => ({
    resourceType: 'AWS::EC2::SecurityGroupIngress',
    properties: { ...rule(443, value), GroupId: ID },
  }),
};
const ROLE: Parent = {
  type: 'AWS::IAM::Role',
  key: 'Policies',
  own: policy('own', '*'),
  theirs: policy('theirs', SECRET),
  child: (value) => ({
    resourceType: 'AWS::IAM::Policy',
    properties: { ...policy('theirs', value), Roles: [ID] },
  }),
};

const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
const getState = vi.fn();
const listStacks = vi.fn();
let other: StackState;

const engine = (): OtherStackMembers =>
  new OtherStackMembers({ stateBackend: { listStacks, getState } as never, logger, stackName: 'Mine', region: REGION });

function setUp(parent: Parent, value: string, inline: boolean) {
  const child = { physicalId: 'child-1', attributes: {}, dependencies: [], ...parent.child(value) };
  other = { version: 18, stackName: 'Other', region: REGION, resources: { Child: child }, outputs: {}, lastModified: 0 } as unknown as StackState;
  const properties = { Tags: [{ Key: 'v', Value: '0' }], ...(inline && { [parent.key]: [parent.own] }) };
  const record = {
    resourceType: parent.type,
    physicalId: ID,
    properties,
    observedProperties: { ...properties, [parent.key]: inline ? [parent.own] : [] },
    attributes: {},
    dependencies: [],
  } as unknown as ResourceState;
  const live = (tags: unknown): Bag => ({
    Tags: tags,
    [parent.key]: inline ? [parent.own, parent.theirs] : [parent.theirs],
  });
  return { record, live };
}

async function update(before: ResourceState, properties: Bag, live: Bag): Promise<ResourceState> {
  const provider = { readCurrentState: async () => structuredClone(live) };
  const capture = new ObservedCapture({
    logger,
    options: { captureObservedState: true },
    resolver: {} as never,
    providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) } as never,
    printingSecretsFor: () => undefined,
    fingerprintNoEchoValues: () => undefined,
    provenanceCapture: () => ({ drainProvenanceCaptures: async () => 0 }) as never,
    otherStacks: engine(),
  });
  const { observedProperties, ...rest } = before;
  const now = { Parent: { ...rest, properties } as ResourceState };
  capture.kickOffObservedCapture(
    provider as never,
    'Parent',
    ID,
    before.resourceType,
    properties,
    { afterOwnWrite: true, previousBaseline: observedProperties } as never,
    undefined,
    undefined,
    { sent: [], inPlace: true }
  );
  await capture.drainObservedCaptures(now, { Parent: before });
  return now.Parent;
}

const rollBack = (parent: Parent, record: ResourceState, attempted: Bag, live: Bag): Promise<ResourceState> =>
  withRefreshedObservedBaseline(record, {
      provider: { readCurrentState: async () => live } as never,
      op: { logicalId: 'Parent', resourceType: parent.type, properties: attempted },
      desiredProps: record.properties,
      restored: record,
      stateResources: { Parent: { ...record, properties: attempted } },
      secrets: new Map() as never,
      noEcho: { substituted: [] },
      mask: (text) => text,
      logger,
      inScope: (fn) => fn(),
      capture: true,
      publicTokens: new Set(),
      otherStacks: engine(),
    });

beforeEach(() => {
  vi.clearAllMocks();
  listStacks.mockImplementation(async () => ['Mine', 'Other'].map((stackName) => ({ stackName, region: REGION })));
  getState.mockImplementation(async () => ({ state: structuredClone(other), etag: '"1"' }));
});

describe.each([
  ['a group', GROUP],
  ['a role', ROLE],
])('three updates of %s, a new engine each', (_label, parent) => {
  it.each([
    // Listed as [readable, declares the list inline, reads of the other stack].
    ['a readable member', SECRET, true, [0, 0, 0]],
    ['a redacted member', HIDDEN, true, [0, 0, 0]],
    ['a readable member', SECRET, false, parent === ROLE ? [0, 0, 0] : [1, 0, 0]],
    // Drift does not compare a group's empty list, so what AWS holds is stored, or asked again.
    ['a redacted member', HIDDEN, false, parent === ROLE ? [0, 0, 0] : [1, 1, 1]],
  ])('beside %s (%s), declared inline: %s', async (_member, value, inline, expected) => {
    const { record, live } = setUp(parent, value, inline);
    let now = record;
    const reads: number[] = [];
    for (const version of ['1', '2', '3']) {
      getState.mockClear();
      listStacks.mockClear();
      const tags = [{ Key: 'v', Value: version }];
      now = await update(now, { ...now.properties, Tags: tags }, live(tags));
      reads.push(getState.mock.calls.length);
      expect(listStacks).toHaveBeenCalledTimes(getState.mock.calls.length);
      const theirs = parent === GROUP && value === SECRET && !inline ? [parent.theirs] : [];
      expect(now.observedProperties![parent.key]).toEqual([...(inline ? [parent.own] : []), ...theirs]);
    }
    expect(reads).toEqual(expected);
  });

  it('asks nothing in a rollback that restores the inline list', async () => {
    const { record, live } = setUp(parent, HIDDEN, true);
    const added = { ...parent.own, ...(parent === GROUP ? { FromPort: 23, ToPort: 23 } : { PolicyName: 'added' }) };
    const attempted = { ...record.properties, [parent.key]: [added] };
    const next = await rollBack(parent, record, attempted, live(record.properties['Tags']));
    expect(next.observedProperties![parent.key]).toEqual([parent.own]);
    expect(listStacks).not.toHaveBeenCalled();
  });

  it('asks nothing in three rollbacks that leave the inline list alone', async () => {
    const { record, live } = setUp(parent, HIDDEN, true);
    let now = record;
    for (const version of ['1', '2', '3']) {
      const tags = record.properties['Tags'];
      const attempted = { ...record.properties, Tags: [{ Key: 'v', Value: version }] };
      now = await rollBack(parent, now, attempted, live(tags));
      expect(now.observedProperties![parent.key]).toEqual([parent.own]);
    }
    expect(listStacks).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('does not take a list the rollback changed without waiting for one it left alone', async () => {
    vi.stubEnv('CDKD_NO_WAIT', 'true');
    try {
      const { record } = setUp(parent, HIDDEN, true);
      const added = { ...parent.own, ...(parent === GROUP ? { FromPort: 23, ToPort: 23 } : { PolicyName: 'added' }) };
      const attempted = { ...record.properties, [parent.key]: [added] };
      const stillThere = { ...attempted, [parent.key]: [added, parent.theirs] };
      const next = await rollBack(parent, record, attempted, stillThere);
      // The other record's rule may be on any port, so the group's added one is left out too.
      expect(next.observedProperties![parent.key]).toEqual([]);
      // No template, snapshot or sibling accounts for the role's two, so there is nothing to ask.
      expect(listStacks).toHaveBeenCalledTimes(parent === GROUP ? 1 : 0);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('names no key as written by another resource when its member was left out', async () => {
    const { record, live } = setUp(parent, HIDDEN, false);
    getState.mockRejectedValue(new Error('denied'));
    const properties = { ...record.properties, Tags: [] };
    const updated = await update(record, properties, live([]));
    const restored = await rollBack(parent, record, properties, live(record.properties['Tags']));
    for (const stored of [updated, restored]) {
      expect(stored.observedProperties![parent.key]).toEqual([]);
      expect(stored).not.toHaveProperty('undeclaredWrittenKeys');
    }
  });
});

it('leaves out a hidden member of a list the rollback sent, beside a value it keeps', async () => {
  vi.stubEnv('CDKD_NO_WAIT', 'true');
  try {
    const { record } = setUp(ROLE, HIDDEN, true);
    const properties = { ...record.properties, Description: 'd' };
    const described = { ...record, properties, observedProperties: { ...record.observedProperties, Description: 'd' } };
    const attempted = { ...properties, Policies: [policy('added', 'b')] };
    const live = { ...properties, Description: 'outside', Policies: [ROLE.own, ROLE.theirs] };
    const next = await rollBack(ROLE, described, attempted, live);
    expect(next.observedProperties).toMatchObject({ Description: 'd', Policies: [ROLE.own] });
    expect(listStacks).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
  }
});

it('asks nothing in tag-only rollbacks whose accepted snapshot differs from the template', async () => {
  const accepted = policy('accepted', 'a');
  const { record } = setUp(ROLE, HIDDEN, true);
  let now: ResourceState = { ...record, observedProperties: { ...record.observedProperties, Policies: [ROLE.own, accepted] } };
  const tags = record.properties['Tags'];
  for (const version of ['1', '2', '3']) {
    const attempted = { ...record.properties, Tags: [{ Key: 'v', Value: version }] };
    now = await rollBack(ROLE, now, attempted, { Tags: tags, Policies: [ROLE.own, accepted, ROLE.theirs] });
    expect(now.observedProperties!['Policies']).toEqual([ROLE.own, accepted]);
  }
  expect(listStacks).not.toHaveBeenCalled();
});

it('asks nothing in tag-only updates whose accepted snapshot differs from the template', async () => {
  const accepted = policy('accepted', 'a');
  const { record } = setUp(ROLE, HIDDEN, true);
  const snapshot = { ...record.observedProperties, Policies: [ROLE.own, accepted] };
  let now: ResourceState = { ...record, observedProperties: snapshot };
  for (const version of ['1', '2', '3']) {
    const tags = [{ Key: 'v', Value: version }];
    const live = { Tags: tags, Policies: [ROLE.own, accepted, ROLE.theirs] };
    now = await update(now, { ...now.properties, Tags: tags }, live);
    expect(now.observedProperties!['Policies']).toEqual([ROLE.own, accepted]);
  }
  expect(listStacks).not.toHaveBeenCalled();
});
