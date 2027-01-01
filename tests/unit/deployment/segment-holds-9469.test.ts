/**
 * What a segment's run holds for a record a newer deploy left that still reads it, and what it
 * still runs: the held set is closed over what a held op reads, the replay order's edges (cycle
 * edges included) and the failed ops replayed after the completed ones.
 */
import { describe, it, expect } from 'vite-plus/test';
import { segmentHolds } from '../../../src/deployment/rollback-executor/segment-holds.js';
import {
  KEYED_CHILD_TYPES,
  SLOT_ROW_TYPES,
  sharedNameNeighbours,
} from '../../../src/deployment/rollback-executor/shared-name-neighbours.js';
import {
  childStoredInParentTypes,
  parentNamingProperties,
} from '../../../src/deployment/child-of-recreated-parent.js';
import { TREE_SHARED_TYPES } from '../../../src/deployment/shared-id-types.js';
import type { ResourceState } from '../../../src/types/state.js';
import type {
  CompletedOperation,
  FailedOperation,
} from '../../../src/deployment/rollback-executor/types.js';

const TYPE = 'AWS::SNS::Topic';
const rec = (physicalId: string, dependencies: string[] = [], tag = physicalId): ResourceState => ({
  physicalId,
  resourceType: TYPE,
  properties: { DisplayName: tag },
  attributes: {},
  dependencies,
  provisionedBy: 'sdk',
});
/** An in-place update the deploy made: its revert writes `oldDeps`' old configuration. */
const update = (logicalId: string, oldDeps: string[] = []): CompletedOperation => ({
  logicalId,
  changeType: 'UPDATE',
  resourceType: TYPE,
  provisionedBy: 'sdk',
  physicalId: logicalId.toLowerCase(),
  previousState: rec(logicalId.toLowerCase(), oldDeps, 'before'),
});
const create = (logicalId: string): CompletedOperation => ({
  logicalId,
  changeType: 'CREATE',
  resourceType: TYPE,
  provisionedBy: 'sdk',
  physicalId: logicalId.toLowerCase(),
});

const holds = (
  operations: CompletedOperation[],
  stateResources: Record<string, ResourceState>,
  newer: string[],
  extra: Partial<Parameters<typeof segmentHolds>[0]> = {}
) =>
  segmentHolds({
    operations,
    failedOperations: [],
    stateResources,
    newerIds: new Set(newer),
    orphanLogicalIds: new Set(),
    moves: new Map(),
    laterFailed: [],
    ...extra,
  });

const heldOf = (h: ReturnType<typeof segmentHolds>): string[] => [...h.held].sort();

describe('segmentHolds (#9469)', () => {
  it('holds nothing where no newer record reads the segment: the run is main', () => {
    const state = { A: rec('a'), T: rec('t', ['A']) };
    expect(heldOf(holds([update('A')], state, []))).toEqual([]);
    expect(heldOf(holds([update('A')], { ...state, T: rec('t') }, ['T']))).toEqual([]);
  });

  it('holds what a newer record reads, and names it', () => {
    const h = holds([update('A'), update('B')], { A: rec('a'), B: rec('b'), T: rec('t', ['A']) }, ['T']);
    expect(heldOf(h)).toEqual(['A']);
    expect(h.hits).toEqual([{ reader: 'T', target: 'A' }]);
  });

  it('holds what a held op reads: it stays on its new copy', () => {
    const state = { A: rec('a', ['B']), B: rec('b'), C: rec('c'), T: rec('t', ['A']) };
    expect(heldOf(holds([update('A'), update('B'), update('C')], state, ['T']))).toEqual(['A', 'B']);
  });

  it('holds an op the replay order puts after a held one', () => {
    // C's revert writes its old configuration, which reads A: it runs after A's revert.
    const state = { A: rec('a'), C: rec('c'), T: rec('t', ['A']) };
    expect(heldOf(holds([update('A'), update('C', ['A'])], state, ['T']))).toEqual(['A', 'C']);
  });

  it('takes an order edge the replay drops to break a cycle', () => {
    // Each old record reads the other: the replay drops A before C, which the hold still takes.
    const state = { A: rec('a'), C: rec('c'), T: rec('t', ['A']) };
    const ops = [update('A', ['C']), update('C', ['A'])];
    expect(heldOf(holds(ops, state, ['T']))).toEqual(['A', 'C']);
  });

  it('holds the failed ops replayed after the completed ones once a completed op is held', () => {
    const state = { A: rec('a'), T: rec('t', ['A']) };
    const late = { logicalId: 'F', changeType: 'UPDATE', resourceType: TYPE, physicalId: 'f' } as FailedOperation;
    const h = holds([update('A')], state, ['T'], { failedOperations: [late], laterFailed: ['F'] });
    expect(heldOf(h)).toEqual(['A', 'F']);
    // With nothing completed held, the late op runs.
    const free = holds([update('A')], { A: rec('a'), T: rec('t') }, ['T'], {
      failedOperations: [late],
      laterFailed: ['F'],
    });
    expect(heldOf(free)).toEqual([]);
  });

  it('holds a failed op a newer record reads, not the completed ops beside it', () => {
    const failed = {
      logicalId: 'F',
      changeType: 'UPDATE',
      resourceType: TYPE,
      physicalId: 'f',
      previousState: rec('f', [], 'before'),
      attemptedProperties: { DisplayName: 'after' },
    } as FailedOperation;
    const h = holds([update('A')], { A: rec('a'), F: rec('f'), T: rec('t', ['F']) }, ['T'], {
      failedOperations: [failed],
    });
    expect(heldOf(h)).toEqual(['F']);
  });

  it('holds the ops a record a kept copy reads names, as a repoint would send it a call', () => {
    const state = { A: rec('a'), R: rec('r', ['A']), Other: rec('o') };
    const h = holds([create('A'), update('Other')], state, [], {
      leftLive: [{ logicalId: 'L', physicalId: 'l-kept', resourceType: TYPE, reads: ['R'] }],
    });
    expect(h.hits).toEqual([{ reader: 'L', target: 'R', copy: { physicalId: 'l-kept', resourceType: TYPE } }]);
    expect(heldOf(h)).toEqual(['A']);
  });
});

describe('segmentHolds closure edges (#9469)', () => {
  it("orders a failed update's restore by its old record too: an op reading that op waits", () => {
    // F's old record reads H; W's old record reads F. W's revert runs after H's through F.
    const failed = {
      logicalId: 'F',
      changeType: 'UPDATE',
      resourceType: TYPE,
      physicalId: 'f',
      previousState: rec('f', ['H'], 'before'),
      attemptedProperties: { DisplayName: 'after' },
    } as FailedOperation;
    const state = { H: rec('h'), F: rec('f'), W: rec('w'), T: rec('t', ['H']) };
    const h = holds([update('H'), update('W', ['F'])], state, ['T'], { failedOperations: [failed] });
    expect(h.hits).toEqual([{ reader: 'T', target: 'H' }]);
    expect(heldOf(h)).toEqual(['H', 'W']);
  });

  it('does not hold an op a held record reads when that op sends no call', () => {
    // B has no record left: its op skips, so A staying on its new copy asks nothing of B.
    const state = { A: rec('a', ['B']), T: rec('t', ['A']) };
    const h = holds([update('A'), update('B')], state, ['T']);
    expect(heldOf(h)).toEqual(['A']);
  });

  it('holds every completed op with a record that a held record reads, whatever its verdict now', () => {
    // B skips now (its record is as the segment leaves it), but a step before its own may change that.
    const state = { A: rec('a', ['B']), B: rec('b', [], 'before'), T: rec('t', ['A']) };
    const h = holds([update('A'), update('B')], state, ['T']);
    expect(heldOf(h)).toEqual(['A', 'B']);
  });
  it('does not hold an op a held record reads that takes --orphan: the orphan still applies', () => {
    const state = { A: rec('a', ['B']), B: rec('b'), T: rec('t', ['A']) };
    const h = holds([update('A'), update('B')], state, ['T'], { orphanLogicalIds: new Set(['B']) });
    expect(heldOf(h)).toEqual(['A']);
    expect([...(h.inert ?? [])]).toEqual(['B']);
  });
  it('does not hold an op a held record reads whose routing refuses: the refusal still fails the run', () => {
    // The journal names two types for B's old resource: a refusal read from the op alone.
    const routing: CompletedOperation = {
      ...update('B'),
      physicalId: 'b-new',
      previousResourceType: 'AWS::SQS::Queue',
      previousState: rec('b-old', [], 'before'),
    };
    const state = { A: rec('a', ['B']), B: rec('b-new'), T: rec('t', ['A']) };
    const h = holds([update('A'), routing], state, ['T']);
    expect(heldOf(h)).toEqual(['A']);
    expect([...(h.inert ?? [])]).toEqual(['B']);
  });
  it('holds an op a held record reads whose update refuses as stale: another record may lift it', () => {
    // B's record names a copy neither the deploy made nor replaced: a later deploy changed it.
    const state = { A: rec('a', ['B']), B: rec('b-later'), T: rec('t', ['A']) };
    const h = holds([update('A'), update('B')], state, ['T']);
    expect(heldOf(h)).toEqual(['A', 'B']);
    expect([...(h.inert ?? [])]).toEqual([]);
  });
  it('holds a failed op a held record reads only when the failed pass sends it a call', () => {
    const failed = () =>
      ({
        logicalId: 'F',
        changeType: 'UPDATE',
        resourceType: TYPE,
        physicalId: 'f',
        previousState: rec('f', [], 'before'),
        attemptedProperties: { DisplayName: 'after' },
        properties: { DisplayName: 'after' },
      }) as unknown as FailedOperation;
    const reads = { A: rec('a', ['F']), T: rec('t', ['A']) };
    const sends = holds([update('A')], { ...reads, F: rec('f', [], 'after') }, ['T'], {
      failedOperations: [failed()],
    });
    expect(heldOf(sends)).toEqual(['A', 'F']);
    // F has no record left: the failed pass skips it and sends no call.
    const idle = holds([update('A')], reads, ['T'], {
      failedOperations: [failed()],
    });
    expect(heldOf(idle)).toEqual(['A']);
  });
});

describe('segmentHolds shared names (#9469)', () => {
  const POLICY = 'AWS::IAM::Policy';
  const doc = { Version: '2012-10-17', Statement: [] };
  const policy = (name: string, roles: unknown, physicalId = name): ResourceState => ({
    physicalId,
    resourceType: POLICY,
    properties: { PolicyName: name, ...(roles === undefined ? {} : { Roles: roles }), PolicyDocument: doc },
    attributes: {},
    dependencies: [],
    provisionedBy: 'sdk',
  });
  const created = (logicalId: string, resourceType: string, physicalId: string): CompletedOperation => ({
    logicalId,
    changeType: 'CREATE',
    resourceType,
    provisionedBy: 'sdk',
    physicalId,
  });
  const record = (resourceType: string, properties: Record<string, unknown>, physicalId: string): ResourceState => ({
    physicalId,
    resourceType,
    properties,
    attributes: {},
    dependencies: [],
    provisionedBy: 'sdk',
  });
  /** W, held through T, and X, whose record and op the case builds. */
  const heldWith = (
    w: ResourceState,
    x: ResourceState | undefined,
    xOp: CompletedOperation,
    extra: Partial<Parameters<typeof segmentHolds>[0]> = {}
  ) =>
    heldOf(
      holds(
        [created('W', w.resourceType, w.physicalId), xOp],
        { W: w, ...(x ? { X: x } : {}), T: rec('t', ['W']) },
        ['T'],
        extra
      )
    );

  it('holds a created policy naming the held policy’s name on its role: its delete removes it', () => {
    expect(heldWith(policy('P', ['r']), policy('P', ['r']), created('X', POLICY, 'P'))).toEqual(['W', 'X']);
  });

  it('runs a policy naming another name, or the same name on another role', () => {
    expect(heldWith(policy('P', ['r']), policy('Q', ['r']), created('X', POLICY, 'Q'))).toEqual(['W']);
    expect(heldWith(policy('P', ['r']), policy('P', ['s']), created('X', POLICY, 'P'))).toEqual(['W']);
  });

  it('holds a failed update whose attempt named the held policy’s name on its role', () => {
    // X's record lists s only; its attempt also wrote r/P, which --revert-failed would remove.
    const failed = {
      logicalId: 'X',
      changeType: 'UPDATE',
      resourceType: POLICY,
      physicalId: 'P',
      previousState: policy('P', ['s']),
      attemptedProperties: { PolicyName: 'P', Roles: ['s', 'r'], PolicyDocument: doc },
    } as FailedOperation;
    const state = { W: policy('P', ['r']), X: policy('P', ['s']), T: rec('t', ['W']) };
    const h = holds([created('W', POLICY, 'P')], state, ['T'], { failedOperations: [failed] });
    expect(heldOf(h)).toEqual(['W', 'X']);
  });

  it('holds a failed create with no record whose attempt named the held policy’s name', () => {
    const failed = {
      logicalId: 'X',
      changeType: 'CREATE',
      resourceType: POLICY,
      physicalId: 'P',
      attemptedProperties: { PolicyName: 'P', Roles: ['r'], PolicyDocument: doc },
    } as FailedOperation;
    const state = { W: policy('P', ['r']), T: rec('t', ['W']) };
    const h = holds([created('W', POLICY, 'P')], state, ['T'], { failedOperations: [failed] });
    expect(heldOf(h)).toEqual(['W', 'X']);
  });

  it('keys a listless policy by the role its older id names', () => {
    expect(heldWith(policy('P', ['r']), policy('P', undefined, 'P:r'), created('X', POLICY, 'P:r'))).toEqual([
      'W',
      'X',
    ]);
  });

  it('holds a role whose delete would take the held policy on it, and counts an unreadable principal as any', () => {
    const role = record('AWS::IAM::Role', { RoleName: 'r' }, 'r');
    expect(heldWith(policy('P', ['r']), role, created('X', 'AWS::IAM::Role', 'r'))).toEqual(['W', 'X']);
    const arn = policy('P', ['arn:aws:iam::000000000000:role/q']);
    expect(heldWith(arn, policy('P', ['s']), created('X', POLICY, 'P'))).toEqual(['W', 'X']);
  });

  it('does not hold an op the held op shares a name with when that op takes --orphan', () => {
    expect(
      heldWith(policy('P', ['r']), policy('P', ['r']), created('X', POLICY, 'P'), {
        orphanLogicalIds: new Set(['X']),
      })
    ).toEqual(['W']);
  });

  it('holds an op naming the held record set in its zone, not another type, set or zone', () => {
    const rs = (name: string, more: Record<string, unknown> = {}, zone = 'Z1'): ResourceState =>
      record('AWS::Route53::RecordSet', { HostedZoneId: zone, Name: name, Type: 'A', TTL: '60', ...more }, name);
    const w = rs('a.example.com');
    const x = (r: ResourceState) => heldWith(w, r, created('X', r.resourceType, r.physicalId));
    expect(x(rs('A.example.com.'))).toEqual(['W', 'X']);
    expect(x(rs('b.example.com'))).toEqual(['W']);
    expect(x(rs('a.example.com', { Type: 'AAAA' }))).toEqual(['W']);
    expect(heldWith(rs('a.example.com', { SetIdentifier: 'one' }), rs('a.example.com', { SetIdentifier: 'two' }), created('X', 'AWS::Route53::RecordSet', 'a2'))).toEqual(['W']);
    expect(x(rs('a.example.com', {}, 'Z2'))).toEqual(['W']);
    expect(x(rs('a.example.com', {}, '/hostedzone/Z1'))).toEqual(['W', 'X']);
    const group = record('AWS::Route53::RecordSetGroup', { HostedZoneId: 'Z1', RecordSets: [{ Name: 'a.example.com', Type: 'A' }] }, 'g');
    expect(x(group)).toEqual(['W', 'X']);
    const unreadable = record('AWS::Route53::RecordSetGroup', { HostedZoneId: 'Z1', RecordSets: '***' }, 'g');
    expect(x(unreadable)).toEqual(['W', 'X']);
  });

  it('holds an op writing the held policy’s queue, or the held association’s subnet', () => {
    const qp = (queues: string[], id: string) => record('AWS::SQS::QueuePolicy', { Queues: queues, PolicyDocument: doc }, id);
    expect(heldWith(qp(['u1', 'u2'], 'w'), qp(['u2'], 'x'), created('X', 'AWS::SQS::QueuePolicy', 'x'))).toEqual(['W', 'X']);
    expect(heldWith(qp(['u1'], 'w'), qp(['u2'], 'x'), created('X', 'AWS::SQS::QueuePolicy', 'x'))).toEqual(['W']);
    const assoc = (subnet: string, id: string) =>
      record('AWS::EC2::SubnetNetworkAclAssociation', { SubnetId: subnet, NetworkAclId: 'acl' }, id);
    expect(heldWith(assoc('s1', 'a1'), assoc('s1', 'a2'), created('X', 'AWS::EC2::SubnetNetworkAclAssociation', 'a2'))).toEqual(['W', 'X']);
    expect(heldWith(assoc('s1', 'a1'), assoc('s2', 'a2'), created('X', 'AWS::EC2::SubnetNetworkAclAssociation', 'a2'))).toEqual(['W']);
  });

  it('does not hold a role CREATE whose record is gone: its replay sends nothing', () => {
    const h = holds(
      [created('W', POLICY, 'P'), created('B', 'AWS::IAM::Role', 'b')],
      { W: policy('P', ['b']), T: rec('t', ['W']) },
      ['T']
    );
    expect(heldOf(h)).toEqual(['W']);
    // With a record, its delete takes the policy on it: it is held.
    const live = holds(
      [created('W', POLICY, 'P'), created('B', 'AWS::IAM::Role', 'b')],
      { W: policy('P', ['b']), B: record('AWS::IAM::Role', { RoleName: 'b' }, 'b'), T: rec('t', ['W']) },
      ['T']
    );
    expect(heldOf(live)).toEqual(['B', 'W']);
  });

  it('holds a queue inline policy writing the held queue policy’s queue, named by its id too', () => {
    const qp = record('AWS::SQS::QueuePolicy', { Queues: ['u1'], PolicyDocument: doc }, 'u1');
    const inline = record('AWS::SQS::QueueInlinePolicy', { Queue: 'u1', PolicyDocument: doc }, 'u1');
    expect(heldWith(qp, inline, created('X', 'AWS::SQS::QueueInlinePolicy', 'u1'))).toEqual(['W', 'X']);
    const byId = record('AWS::SQS::QueuePolicy', { Queues: ['u9'], PolicyDocument: doc }, 'u1,u9');
    expect(heldWith(qp, byId, created('X', 'AWS::SQS::QueuePolicy', 'u1,u9'))).toEqual(['W', 'X']);
  });

  it('holds a failed op sharing a name under an id whose completed op takes --orphan', () => {
    const failed = {
      logicalId: 'X',
      changeType: 'CREATE',
      resourceType: POLICY,
      physicalId: 'P',
      attemptedProperties: { PolicyName: 'P', Roles: ['r'], PolicyDocument: doc },
    } as FailedOperation;
    const state = { W: policy('P', ['r']), X: policy('P', ['r']), T: rec('t', ['W']) };
    const h = holds([created('W', POLICY, 'P'), created('X', POLICY, 'P')], state, ['T'], {
      failedOperations: [failed],
      orphanLogicalIds: new Set(['X']),
    });
    expect(heldOf(h)).toEqual(['W', 'X']);
  });

  it('keys a failed role CREATE with no id by the name it asked for', () => {
    const failed = (name: string) =>
      ({
        logicalId: 'B',
        changeType: 'CREATE',
        resourceType: 'AWS::IAM::Role',
        attemptedProperties: { RoleName: name },
      }) as FailedOperation;
    const run = (name: string) =>
      heldOf(
        holds([created('W', POLICY, 'P')], { W: policy('P', ['a']), T: rec('t', ['W']) }, ['T'], {
          failedOperations: [failed(name)],
        })
      );
    expect(run('a')).toEqual(['B', 'W']);
    expect(run('c')).toEqual(['W']);
  });

  it('holds a role replaced under its own name, which deletes the policies on it', () => {
    // A masked role list keys any principal for the inline policy, and names nothing literally.
    const w = record(POLICY, { PolicyName: 'P', Roles: ['***'], PolicyDocument: doc }, 'P');
    const roleRec = record('AWS::IAM::Role', { RoleName: 'a', Path: '/x/' }, 'a');
    const replaced = (deleteFirst: boolean): CompletedOperation => ({
      logicalId: 'X',
      changeType: 'UPDATE',
      resourceType: 'AWS::IAM::Role',
      physicalId: 'a',
      previousState: record('AWS::IAM::Role', { RoleName: 'a', Path: '/' }, 'a'),
      ...(deleteFirst && { oldDeletedBeforeCreate: true }),
    });
    expect(heldWith(w, roleRec, replaced(true))).toEqual(['W', 'X']);
    // In place too: the masked list may name this role, whose revert may rewrite what it holds.
    expect(heldWith(w, roleRec, replaced(false))).toEqual(['W', 'X']);
  });

  it('holds the CREATE of the queue, topic or bucket a held policy names, whose delete takes it', () => {
    const cases = [
      ['AWS::SQS::QueuePolicy', { Queues: ['u1'] }, 'AWS::SQS::Queue', 'u1', 'u2'],
      ['AWS::SNS::TopicPolicy', { Topics: ['t1'] }, 'AWS::SNS::Topic', 't1', 't2'],
      ['AWS::S3::BucketPolicy', { Bucket: 'b1' }, 'AWS::S3::Bucket', 'b1', 'b2'],
    ] as const;
    for (const [policyType, props, parentType, same, other] of cases) {
      const w = record(policyType, { ...props, PolicyDocument: doc }, 'pid');
      const parent = (id: string) => record(parentType, {}, id);
      expect(heldWith(w, parent(same), created('X', parentType, same))).toEqual(['W', 'X']);
      expect(heldWith(w, parent(other), created('X', parentType, other))).toEqual(['W']);
    }
  });

  it('holds an op rewriting the managed policy attachment a held managed policy writes', () => {
    const arn = 'arn:aws:iam::123456789012:policy/m';
    const w = record('AWS::IAM::ManagedPolicy', { Roles: ['a'], PolicyDocument: doc }, arn);
    const roleOp = (id: string): CompletedOperation => ({
      logicalId: 'X',
      changeType: 'UPDATE',
      resourceType: 'AWS::IAM::Role',
      physicalId: id,
      previousState: record('AWS::IAM::Role', { ManagedPolicyArns: [] }, id),
    });
    const role = (id: string) => record('AWS::IAM::Role', { ManagedPolicyArns: [arn] }, id);
    expect(heldWith(w, role('a'), roleOp('a'))).toEqual(['W', 'X']);
    const elsewhere = record('AWS::IAM::Role', { ManagedPolicyArns: [`${arn}2`] }, 'b');
    expect(heldWith(w, elsewhere, roleOp('b'))).toEqual(['W']);
    // A role attaching the policy by its ARN, which the policy does not list, is held by the literal.
    const attaching = record('AWS::IAM::Role', { ManagedPolicyArns: [arn] }, 'b');
    expect(heldWith(record('AWS::IAM::ManagedPolicy', { PolicyDocument: doc }, arn), attaching, roleOp('b'))).toEqual(['W', 'X']);
    const other = record('AWS::IAM::Role', { ManagedPolicyArns: [`${arn}2`] }, 'b');
    expect(heldWith(record('AWS::IAM::ManagedPolicy', { PolicyDocument: doc }, arn), other, roleOp('b'))).toEqual(['W']);
  });

  it('holds an op whose resource a held record names by a literal id, both ways', () => {
    const topicArn = 'arn:aws:sns:us-east-1:123456789012:t';
    const sub = record('AWS::SNS::Subscription', { TopicArn: topicArn, Protocol: 'sqs' }, 'sub-1');
    const topic = record('AWS::SNS::Topic', {}, topicArn);
    expect(heldWith(sub, topic, created('X', 'AWS::SNS::Topic', topicArn))).toEqual(['W', 'X']);
    const member = record('AWS::IAM::UserToGroupAddition', { GroupName: 'g', Users: ['u1'] }, 'm');
    const user = (id: string) => record('AWS::IAM::User', {}, id);
    expect(heldWith(member, user('u1'), created('X', 'AWS::IAM::User', 'u1'))).toEqual(['W', 'X']);
    expect(heldWith(member, user('u2'), created('X', 'AWS::IAM::User', 'u2'))).toEqual(['W']);
    // A masked value may name any topic: the topic's delete would take the subscription.
    const masked = record('AWS::SNS::Subscription', { TopicArn: '***', Protocol: 'sqs' }, 'sub-1');
    expect(heldWith(masked, record('AWS::SNS::Topic', {}, topicArn), created('X', 'AWS::SNS::Topic', topicArn))).toEqual(['W', 'X']);
  });

  it('links a literal naming a resource of another type under its own id, in any case', () => {
    const member = record('AWS::IAM::UserToGroupAddition', { GroupName: 'g', Users: ['ALICE'] }, 'Alice');
    const user = record('AWS::IAM::User', {}, 'Alice');
    expect(heldWith(member, user, created('X', 'AWS::IAM::User', 'Alice'))).toEqual(['W', 'X']);
    const other = record('AWS::IAM::UserToGroupAddition', { GroupName: 'g', Users: ['bob'] }, 'Alice');
    expect(heldWith(other, user, created('X', 'AWS::IAM::User', 'Alice'))).toEqual(['W']);
  });

  it('links a queue to its dead-letter queue named only by case apart', () => {
    const arn = (name: string) => `arn:aws:sqs:us-east-1:123456789012:${name}`;
    const queue = (name: string, props: Record<string, unknown>) => ({
      ...record('AWS::SQS::Queue', { QueueName: name, ...props }, `https://sqs.example/${name}`),
      attributes: { Arn: arn(name) },
    });
    const w = queue('Orders', { RedrivePolicy: { deadLetterTargetArn: arn('orders') } });
    const dlqOp: CompletedOperation = {
      logicalId: 'X',
      changeType: 'UPDATE',
      resourceType: 'AWS::SQS::Queue',
      physicalId: 'https://sqs.example/orders',
      previousState: queue('orders', { MessageRetentionPeriod: 60 }),
    };
    expect(heldWith(w, queue('orders', {}), dlqOp)).toEqual(['W', 'X']);
  });

  it('links a literal whose only recorded dependency is in the old record', () => {
    const roleArn = 'arn:aws:iam::123456789012:role/r';
    const fnNow = record('AWS::Lambda::Function', { Role: roleArn }, 'f');
    const fnOp: CompletedOperation = {
      logicalId: 'W',
      changeType: 'UPDATE',
      resourceType: 'AWS::Lambda::Function',
      physicalId: 'f',
      previousState: { ...record('AWS::Lambda::Function', { Role: roleArn, Timeout: 3 }, 'f'), dependencies: ['X'] },
    };
    const role = { ...record('AWS::IAM::Role', {}, 'r'), attributes: { Arn: roleArn } };
    const roleOp: CompletedOperation = {
      logicalId: 'X',
      changeType: 'UPDATE',
      resourceType: 'AWS::IAM::Role',
      physicalId: 'r',
      previousState: { ...record('AWS::IAM::Role', { Path: '/' }, 'r'), attributes: { Arn: roleArn } },
    };
    const h = holds([fnOp, roleOp], { W: fnNow, X: role, T: rec('t', ['W']) }, ['T']);
    expect(heldOf(h)).toEqual(['W', 'X']);
  });

  it('links a literal naming any ARN a record holds, such as a table stream', () => {
    const stream = 'arn:aws:dynamodb:us-east-1:123456789012:table/t/stream/2027-01-01T00:00:00.000';
    const esm = record('AWS::Lambda::EventSourceMapping', { EventSourceArn: stream, FunctionName: 'f' }, 'uuid-1');
    const table = (status: string) => ({
      ...record('AWS::DynamoDB::Table', { TableName: 't' }, 't'),
      attributes: { Arn: 'arn:aws:dynamodb:us-east-1:123456789012:table/t', StreamArn: stream, Status: status },
    });
    const tableOp: CompletedOperation = {
      logicalId: 'X',
      changeType: 'UPDATE',
      resourceType: 'AWS::DynamoDB::Table',
      physicalId: 't',
      previousState: table('ACTIVE'),
    };
    expect(heldWith(esm, table('ACTIVE'), tableOp)).toEqual(['W', 'X']);
    const elsewhere = record('AWS::Lambda::EventSourceMapping', { EventSourceArn: `${stream}x`, FunctionName: 'f' }, 'uuid-1');
    expect(heldWith(elsewhere, table('ACTIVE'), tableOp)).toEqual(['W']);
  });

  it('links a literal naming any string attribute a record holds, such as a queue name', () => {
    const alarm = record('AWS::CloudWatch::Alarm', { Dimensions: [{ Name: 'QueueName', Value: 'jobs' }] }, 'a1');
    const queue = (name: string) => ({
      ...record('AWS::SQS::Queue', {}, `https://sqs.example/${name}`),
      attributes: { QueueName: name, WebsiteURL: `http://${name}.example` },
    });
    expect(heldWith(alarm, queue('jobs'), created('X', 'AWS::SQS::Queue', 'https://sqs.example/jobs'))).toEqual(['W', 'X']);
    expect(heldWith(alarm, queue('other'), created('X', 'AWS::SQS::Queue', 'https://sqs.example/other'))).toEqual(['W']);
    const numbered = record('AWS::CloudWatch::Alarm', { Dimensions: [{ Name: 'QueueName', Value: '123' }] }, 'a1');
    expect(heldWith(numbered, queue('123'), created('X', 'AWS::SQS::Queue', 'https://sqs.example/123'))).toEqual(['W', 'X']);
  });
  it('holds a record of a shared type beside any other of its type, unless its row keys the object', () => {
    const rows: Record<string, { w: Record<string, unknown>; same: Record<string, unknown>; other: Record<string, unknown> }> = {
      'AWS::IAM::Policy': {
        w: { PolicyName: 'P', Roles: ['r'], PolicyDocument: doc },
        same: { PolicyName: 'P', Roles: ['r'], PolicyDocument: doc },
        other: { PolicyName: 'Q', Roles: ['r'], PolicyDocument: doc },
      },
      'AWS::Route53::RecordSet': {
        w: { HostedZoneId: 'Z1', Name: 'a.example.com', Type: 'A' },
        same: { HostedZoneId: 'Z1', Name: 'a.example.com', Type: 'A' },
        other: { HostedZoneId: 'Z1', Name: 'b.example.com', Type: 'A' },
      },
      'AWS::Route53::RecordSetGroup': {
        w: { HostedZoneId: 'Z1', RecordSets: [{ Name: 'a.example.com', Type: 'A' }] },
        same: { HostedZoneId: 'Z1', RecordSets: [{ Name: 'a.example.com', Type: 'A' }] },
        other: { HostedZoneId: 'Z1', RecordSets: [{ Name: 'b.example.com', Type: 'A' }] },
      },
      'AWS::SQS::QueuePolicy': {
        w: { Queues: ['https://sqs.example/a'] },
        same: { Queues: ['https://sqs.example/a'] },
        other: { Queues: ['https://sqs.example/b'] },
      },
      'AWS::SNS::TopicPolicy': {
        w: { Topics: ['arn:aws:sns:us-east-1:123456789012:a'] },
        same: { Topics: ['arn:aws:sns:us-east-1:123456789012:a'] },
        other: { Topics: ['arn:aws:sns:us-east-1:123456789012:b'] },
      },
      'AWS::EC2::SubnetNetworkAclAssociation': {
        w: { SubnetId: 'subnet-1', NetworkAclId: 'acl-1' },
        same: { SubnetId: 'subnet-1', NetworkAclId: 'acl-2' },
        other: { SubnetId: 'subnet-2', NetworkAclId: 'acl-1' },
      },
      'AWS::EC2::SubnetRouteTableAssociation': {
        w: { SubnetId: 'subnet-1', RouteTableId: 'rtb-1' },
        same: { SubnetId: 'subnet-1', RouteTableId: 'rtb-2' },
        other: { SubnetId: 'subnet-2', RouteTableId: 'rtb-1' },
      },
      'AWS::IAM::UserToGroupAddition': {
        w: { GroupName: 'g', Users: ['alice'] },
        same: { GroupName: 'G', Users: ['bob', 'Alice'] },
        other: { GroupName: 'h', Users: ['alice'] },
      },
    };
    expect([...SLOT_ROW_TYPES].sort()).toEqual(Object.keys(rows).sort());
    for (const type of SLOT_ROW_TYPES) expect(TREE_SHARED_TYPES.has(type), type).toBe(true);
    const idOf = (type: string, props: Record<string, unknown>, fallback: string) =>
      type === 'AWS::IAM::Policy' ? (props['PolicyName'] as string) : fallback;
    let defaulted = 0;
    for (const type of TREE_SHARED_TYPES) {
      const row = rows[type];
      if (row === undefined) {
        defaulted++;
        const x = record(type, { Other: 'x-only' }, 'x-id');
        expect(heldWith(record(type, { Mine: 'w-only' }, 'w-id'), x, created('X', type, 'x-id')), type).toEqual(['W', 'X']);
        continue;
      }
      const w = record(type, row.w, idOf(type, row.w, 'w-id'));
      for (const [props, want] of [[row.same, ['W', 'X']], [row.other, ['W']]] as const) {
        const id = idOf(type, props, 'x-id');
        expect(heldWith(w, record(type, props, id), created('X', type, id)), type).toEqual(want);
      }
    }
    expect(defaulted).toBeGreaterThan(10);
    // A type outside the set, under another id, is not held for its type.
    const logs = (id: string) => record('AWS::Logs::LogGroup', {}, id);
    expect(heldWith(logs('w-id'), logs('x-id'), created('X', 'AWS::Logs::LogGroup', 'x-id'))).toEqual(['W']);
  });

  it('holds a record of the same type and id: two records write one object', () => {
    const account = (role: string) => record('AWS::ApiGateway::Account', { CloudWatchRoleArn: `arn:aws:iam::123456789012:role/${role}` }, 'ApiGatewayAccount');
    const acctA: CompletedOperation = {
      logicalId: 'X',
      changeType: 'UPDATE',
      resourceType: 'AWS::ApiGateway::Account',
      provisionedBy: 'sdk',
      physicalId: 'ApiGatewayAccount',
      previousState: account('old'),
    };
    expect(heldWith(account('b'), account('a'), acctA)).toEqual(['W', 'X']);
    const subArn = 'arn:aws:sns:us-east-1:123456789012:t:5f1c';
    const sub = (endpoint: string) => record('AWS::SNS::Subscription', { Endpoint: endpoint, Protocol: 'sqs' }, subArn);
    expect(heldWith(sub('q1'), sub('q2'), created('X', 'AWS::SNS::Subscription', subArn))).toEqual(['W', 'X']);
    const logs = (id: string, days: number) => record('AWS::Logs::LogGroup', { RetentionInDays: days }, id);
    expect(heldWith(logs('g', 1), logs('g', 7), created('X', 'AWS::Logs::LogGroup', 'g'))).toEqual(['W', 'X']);
    expect(heldWith(logs('g', 1), logs('G', 7), created('X', 'AWS::Logs::LogGroup', 'G'))).toEqual(['W']);
    // The Account and subscription pairs are held by their shared type too; the log groups pin twins,
    // and a replacement that changed type keeps its old id under its old type.
    const retyped: CompletedOperation = {
      logicalId: 'X',
      changeType: 'UPDATE',
      resourceType: 'AWS::Logs::Destination',
      provisionedBy: 'sdk',
      physicalId: 'd',
      previousState: logs('g', 7),
    };
    expect(heldWith(logs('g', 1), record('AWS::Logs::Destination', {}, 'd'), retyped)).toEqual(['W', 'X']);
  });

  it('holds every acting op when a held record holds an unreadable value', () => {
    const fn = (value: unknown) => record('AWS::Lambda::Function', { Environment: { Variables: { TARGET: value } } }, 'f');
    const queue = record('AWS::SQS::Queue', {}, 'https://sqs.example/q');
    const role = record('AWS::IAM::Role', {}, 'r');
    const group = record('AWS::Logs::LogGroup', { RetentionInDays: 1 }, 'lg');
    const logUpdate: CompletedOperation = {
      logicalId: 'X',
      changeType: 'UPDATE',
      resourceType: 'AWS::Logs::LogGroup',
      provisionedBy: 'sdk',
      physicalId: 'lg',
      previousState: { ...group, properties: { RetentionInDays: 7 } },
    };
    for (const value of ['***', '{{resolve:ssm:/target}}']) {
      expect(heldWith(fn(value), queue, created('X', 'AWS::SQS::Queue', queue.physicalId)), value).toEqual(['W', 'X']);
      expect(heldWith(fn(value), role, created('X', 'AWS::IAM::Role', 'r')), value).toEqual(['W', 'X']);
      // It may name the log group too: an in-place revert of it is held as well.
      expect(heldWith(fn(value), group, logUpdate), value).toEqual(['W', 'X']);
    }
    expect(heldWith(fn('https://sqs.example/other'), queue, created('X', 'AWS::SQS::Queue', queue.physicalId))).toEqual(['W']);
    // A bare `*` is a wildcard, not a hidden id.
    const wildcard = record('AWS::IAM::ManagedPolicy', { PolicyDocument: { Statement: [{ Effect: 'Allow', Action: 's3:*', Resource: '*' }] } }, 'arn:aws:iam::123456789012:policy/p');
    expect(heldWith(wildcard, record('AWS::S3::Bucket', {}, 'b'), created('X', 'AWS::S3::Bucket', 'b'))).toEqual(['W']);
    expect(heldWith(fn('***'), record('AWS::Logs::LogGroup', {}, 'lg'), created('X', 'AWS::Logs::LogGroup', 'lg'))).toEqual(['W', 'X']);
    let deep: unknown = 'https://sqs.example/other';
    for (let i = 0; i < 40; i++) deep = { v: deep };
    expect(heldWith(fn(deep), queue, created('X', 'AWS::SQS::Queue', queue.physicalId))).toEqual(['W', 'X']);
  });
  it('holds the delete of every parent the measured child table says takes a held child, by type', () => {
    const permission = (fnName: unknown) => record('AWS::Lambda::Permission', { FunctionName: fnName, Action: 'lambda:InvokeFunction', Principal: 's3.amazonaws.com' }, 'perm-1');
    const worker = record('AWS::Lambda::Function', {}, 'worker');
    const create = created('X', 'AWS::Lambda::Function', 'worker');
    expect(heldWith(permission('123456789012:function:worker'), worker, create)).toEqual(['W', 'X']);
    expect(heldWith(permission('123456789012:function:other'), worker, create)).toEqual(['W', 'X']);
    // A scaling policy may name its target by ResourceId and dimension, which no id spells.
    const policy = record('AWS::ApplicationAutoScaling::ScalingPolicy', { PolicyName: 'p', ResourceId: 'service/c/s', ScalableDimension: 'ecs:service:DesiredCount', ServiceNamespace: 'ecs' }, 'arn:aws:autoscaling:policy/p');
    const target = record('AWS::ApplicationAutoScaling::ScalableTarget', {}, 'service/c/s|ecs:service:DesiredCount|ecs');
    expect(heldWith(policy, target, created('X', target.resourceType, target.physicalId))).toEqual(['W', 'X']);
    // A failed parent CREATE with no id still takes the child.
    const failedTarget: CompletedOperation = { logicalId: 'X', changeType: 'CREATE', resourceType: target.resourceType, provisionedBy: 'sdk', attemptedProperties: { MinCapacity: 1 } } as never;
    expect(heldWith(policy, undefined, failedTarget)).toEqual(['W', 'X']);
    // A failed child CREATE with no record is a child by the type it attempted.
    const failedPolicy: CompletedOperation = { logicalId: 'X', changeType: 'CREATE', resourceType: policy.resourceType, provisionedBy: 'sdk', attemptedProperties: { PolicyName: 'p' } } as never;
    expect(heldWith(target, undefined, failedPolicy)).toEqual(['W', 'X']);
    // A parent of another type, or an in-place update of the parent, takes nothing.
    expect(heldWith(policy, worker, create)).toEqual(['W']);
    const targetUpdate: CompletedOperation = { logicalId: 'X', changeType: 'UPDATE', resourceType: target.resourceType, provisionedBy: 'sdk', physicalId: target.physicalId, previousState: { ...target, properties: { MinCapacity: 2 } } };
    expect(heldWith(policy, target, targetUpdate)).toEqual(['W']);
  });

  it('holds every table child with a delete of each parent type it lists; by type or a keyed name', () => {
    let pairs = 0;
    for (const childType of childStoredInParentTypes()) {
      for (const { property, parentTypes } of parentNamingProperties(childType)) {
        for (const parentType of parentTypes) {
          pairs++;
          const parent = record(parentType, {}, 'parent-id');
          const create = created('X', parentType, 'parent-id');
          const list = ['Roles', 'Users', 'Groups', 'Queues', 'Topics'].includes(property);
          const naming = (id: string) => ({ PolicyName: 'p', PolicyDocument: doc, [property]: list ? [id] : id });
          const label = `${childType}.${property} -> ${parentType}`;
          if (KEYED_CHILD_TYPES.has(childType)) {
            // A keyed child is held by the name it gives, not by its type.
            expect(heldWith(record(childType, naming('parent-id'), 'child-id'), parent, create), label).toEqual(['W', 'X']);
            expect(heldWith(record(childType, naming('other-id'), 'child-id'), parent, create), label).toEqual(['W']);
          } else {
            expect(heldWith(record(childType, { [property]: 'other-parent' }, 'child-id'), parent, create), label).toEqual(['W', 'X']);
          }
        }
      }
    }
    expect(pairs).toBeGreaterThan(15);
    for (const type of KEYED_CHILD_TYPES) expect(parentNamingProperties(type).length, type).toBeGreaterThan(0);
    // A child that survives its parent's delete is not held by type.
    const profile = record('AWS::IAM::InstanceProfile', { Unrelated: 'c-only' }, 'profile-id');
    expect(parentNamingProperties('AWS::IAM::InstanceProfile')).toEqual([]);
    expect(heldWith(profile, record('AWS::IAM::Role', {}, 'parent-id'), created('X', 'AWS::IAM::Role', 'parent-id'))).toEqual(['W']);
  });

  it("holds a Lambda function's, alias's or version's op when a held record names the function", () => {
    const config = (fn: string) => record('AWS::Lambda::EventInvokeConfig', { FunctionName: fn, Qualifier: 'live', MaximumRetryAttempts: 0 }, `${fn}|live`);
    const aliasArn = 'arn:aws:lambda:us-east-1:123456789012:function:worker:live';
    const alias = record('AWS::Lambda::Alias', { FunctionName: 'worker', Name: 'live' }, aliasArn);
    expect(heldWith(config('worker'), alias, created('X', 'AWS::Lambda::Alias', aliasArn))).toEqual(['W', 'X']);
    expect(heldWith(config('other'), alias, created('X', 'AWS::Lambda::Alias', aliasArn))).toEqual(['W']);
    // An alias revert repoints what a held mapping naming `worker:live` invokes.
    const mapping2 = record('AWS::Lambda::EventSourceMapping', { FunctionName: 'worker:live', EventSourceArn: 'arn:aws:sqs:us-east-1:123456789012:q' }, 'uuid-2');
    const aliasRevert: CompletedOperation = {
      logicalId: 'X',
      changeType: 'UPDATE',
      resourceType: 'AWS::Lambda::Alias',
      provisionedBy: 'sdk',
      physicalId: aliasArn,
      previousState: { ...alias, properties: { FunctionName: 'worker', Name: 'live', FunctionVersion: '1' } },
    };
    expect(heldWith(mapping2, { ...alias, properties: { FunctionName: 'worker', Name: 'live', FunctionVersion: '2' } }, aliasRevert)).toEqual(['W', 'X']);
    const other = record('AWS::Lambda::EventSourceMapping', { FunctionName: 'other:live', EventSourceArn: 'arn:aws:sqs:us-east-1:123456789012:q' }, 'uuid-3');
    expect(heldWith(other, { ...alias, properties: { FunctionName: 'worker', Name: 'live', FunctionVersion: '2' } }, aliasRevert)).toEqual(['W']);
    // An unreadable function name may be this alias: its revert is held.
    const hidden = record('AWS::Lambda::EventSourceMapping', { FunctionName: '{{resolve:ssm:/target}}', EventSourceArn: 'arn:aws:sqs:us-east-1:123456789012:q' }, 'uuid-4');
    expect(heldWith(hidden, { ...alias, properties: { FunctionName: 'worker', Name: 'live', FunctionVersion: '2' } }, aliasRevert)).toEqual(['W', 'X']);
    // A failed function CREATE with no id answers to the name it asked for.
    const failedFn: CompletedOperation = { logicalId: 'X', changeType: 'CREATE', resourceType: 'AWS::Lambda::Function', provisionedBy: 'sdk', attemptedProperties: { FunctionName: 'worker', Runtime: 'nodejs22.x' } } as never;
    expect(heldWith(config('worker'), undefined, failedFn)).toEqual(['W', 'X']);
    expect(heldWith(config('other'), undefined, failedFn)).toEqual(['W']);
    const fnArn = 'arn:aws:lambda:us-east-1:123456789012:function:worker';
    const mapping = record('AWS::Lambda::EventSourceMapping', { FunctionName: fnArn, EventSourceArn: 'arn:aws:sqs:us-east-1:123456789012:q' }, 'uuid-1');
    expect(heldWith(mapping, record('AWS::Lambda::Function', {}, 'worker'), created('X', 'AWS::Lambda::Function', 'worker'))).toEqual(['W', 'X']);
  });

  it("holds a user's revert that writes a membership a held group addition may name", () => {
    const addition = (users: unknown) => record('AWS::IAM::UserToGroupAddition', { GroupName: 'G', Users: users }, 'add-1');
    const user = (groups: string[]) => record('AWS::IAM::User', { Groups: groups }, 'alice');
    const revert = (): CompletedOperation => ({
      logicalId: 'X',
      changeType: 'UPDATE',
      resourceType: 'AWS::IAM::User',
      provisionedBy: 'sdk',
      physicalId: 'alice',
      previousState: user([]),
    });
    expect(heldWith(addition(['{{resolve:ssm:/member}}']), user(['g']), revert())).toEqual(['W', 'X']);
    expect(heldWith(addition(['Alice']), user(['G']), revert())).toEqual(['W', 'X']);
    expect(heldWith(addition(['bob']), user(['G']), revert())).toEqual(['W']);
    // An unreadable user may be this one whatever the group: any acting op is held with it.
    expect(heldWith(addition(['{{resolve:ssm:/member}}']), user(['H']), revert())).toEqual(['W', 'X']);
  });
  it('holds a group addition that depends on a held user whose Groups name the same membership', () => {
    const user = record('AWS::IAM::User', { Groups: ['g'] }, 'alice');
    const addition = (group: string, users: unknown) => ({
      ...record('AWS::IAM::UserToGroupAddition', { GroupName: group, Users: users }, 'add-x'),
      dependencies: ['W'],
    });
    const x = created('X', 'AWS::IAM::UserToGroupAddition', 'add-x');
    expect(heldWith(user, addition('G', ['Alice']), x)).toEqual(['W', 'X']);
    expect(heldWith(user, addition('g', '{{resolve:ssm:/members}}'), x)).toEqual(['W', 'X']);
    expect(heldWith(user, addition('h', ['alice']), x)).toEqual(['W']);
    expect(heldWith(user, addition('g', ['bob']), x)).toEqual(['W']);
    // A value that is not a list may be any member or group, whatever its text reads.
    expect(heldWith(user, addition('g', 'bob'), x)).toEqual(['W', 'X']);
    const listless = record('AWS::IAM::User', { Groups: 'h' }, 'alice');
    expect(heldWith(listless, addition('g', ['alice']), x)).toEqual(['W', 'X']);
  });
  it('does not hold a completed create whose record is gone for a held unreadable value', () => {
    const role = record('AWS::IAM::Role', { Description: '***' }, 'r');
    expect(heldWith(role, undefined, created('X', 'AWS::SNS::Topic', 'arn:aws:sns:us-east-1:123456789012:t'))).toEqual(['W']);
    const topic = record('AWS::SNS::Topic', {}, 'arn:aws:sns:us-east-1:123456789012:t');
    expect(heldWith(role, topic, created('X', 'AWS::SNS::Topic', 'arn:aws:sns:us-east-1:123456789012:t'))).toEqual(['W', 'X']);
  });
  it('holds a parent delete for a held child unless the child names another recorded parent by a whole id', () => {
    const arn = (name: string) => `arn:aws:sns:us-east-1:123456789012:${name}`;
    const topic = (name: string) => record('AWS::SNS::Topic', { TopicName: name }, arn(name));
    const sub = (topicArn: unknown) => record('AWS::SNS::Subscription', { TopicArn: topicArn, Protocol: 'sqs', Endpoint: 'arn:aws:sqs:us-east-1:123456789012:q' }, 'sub-1');
    const renamed: CompletedOperation = { logicalId: 'X', changeType: 'UPDATE', resourceType: 'AWS::SNS::Topic', provisionedBy: 'sdk', physicalId: arn('t-b'), previousState: topic('t-a') };
    const run = (w: ResourceState, op: CompletedOperation = renamed, others: Record<string, ResourceState> = { Hub: topic('hub') }, x: ResourceState | undefined = topic('t-b')) =>
      holds([created('W', w.resourceType, w.physicalId), op], { W: w, ...(x ? { X: x } : {}), T: rec('t', ['W']), ...others }, ['T']);
    expect(heldOf(run(sub(arn('hub'))))).toEqual(['W']);
    // Only an exact physical id or Arn proves the other parent: a case apart names another topic.
    expect(heldOf(run(sub(arn('HUB'))))).toEqual(['W', 'X']);
    const hubByName = { ...topic('hub'), attributes: { TopicName: arn('hub') } };
    expect(heldOf(run(sub(arn('hub')), renamed, { Hub: { ...hubByName, physicalId: 'hub-id' } }))).toEqual(['W', 'X']);
    expect(heldOf(run(sub(arn('hub')), renamed, { Hub: { ...hubByName, physicalId: 'hub-id', attributes: { Arn: arn('hub') } } }))).toEqual(['W']);
    // It names the renamed topic's new or old copy, an id no record holds, or a value none can read.
    expect(heldOf(run(sub(arn('t-b'))))).toEqual(['W', 'X']);
    expect(heldOf(run(sub(arn('t-a'))))).toEqual(['W', 'X']);
    expect(heldOf(run(sub(arn('elsewhere'))))).toEqual(['W', 'X']);
    expect(heldOf(run(sub('***')))).toEqual(['W', 'X']);
    expect(heldOf(run(sub(undefined)))).toEqual(['W', 'X']);
    // The other parent must be recorded, and of the parent type.
    expect(heldOf(run(sub(arn('hub')), renamed, {}))).toEqual(['W', 'X']);
    // A parent recorded under another id that one of the renamed topic's copies also holds is that copy.
    expect(heldOf(run(sub(arn('t-a')), renamed, { Dup: topic('t-a') }))).toEqual(['W', 'X']);
    expect(heldOf(run(sub(arn('hub')), renamed, { Hub: { ...topic('hub'), resourceType: 'AWS::SQS::Queue' } }))).toEqual(['W', 'X']);
    // Every record of the child counts: an old one naming the renamed topic holds it.
    const subUpdate: CompletedOperation = { logicalId: 'W', changeType: 'UPDATE', resourceType: 'AWS::SNS::Subscription', provisionedBy: 'sdk', physicalId: 'sub-1', previousState: sub(arn('t-a')) };
    const w = sub(arn('hub'));
    const viaOld = holds([subUpdate, renamed], { W: w, X: topic('t-b'), Hub: topic('hub'), T: rec('t', ['W']) }, ['T']);
    expect(heldOf(viaOld)).toEqual(['W', 'X']);
    // A parent CREATE with no id may have been given the recorded parent's id.
    const unnamed: CompletedOperation = { logicalId: 'X', changeType: 'CREATE', resourceType: 'AWS::SNS::Topic', provisionedBy: 'sdk', attemptedProperties: { TopicName: 'hub' } } as never;
    expect(heldOf(run(sub(arn('hub')), unnamed, { Hub: topic('hub') }, undefined))).toEqual(['W', 'X']);
    expect(run(sub(arn('elsewhere'))).why?.get('X')).toEqual({ kind: 'parent', from: 'W' });
    // With the literal rule off (a recorded dependency), the child rule alone links a child naming
    // a copy of the renamed topic that another record also holds.
    const dependent = { ...sub(arn('t-a')), dependencies: ['X'] };
    const links = sharedNameNeighbours([created('W', dependent.resourceType, dependent.physicalId), renamed], { W: dependent, X: topic('t-b'), Dup: topic('t-a') });
    expect(links.get('W')?.get('X')).toBe('parent');
  });

  it('records the rule that held each op the closure added, for the HELD line', () => {
    const order = holds([update('A'), update('C', ['A'])], { A: rec('a'), C: rec('c'), T: rec('t', ['A']) }, ['T']);
    expect(order.why?.get('C')).toEqual({ kind: 'after', from: 'A' });
    expect(order.why?.has('A')).toBe(false);
    const reads = holds([update('A'), update('B')], { A: rec('a', ['B']), B: rec('b'), T: rec('t', ['A']) }, ['T']);
    expect(reads.why?.get('B')).toEqual({ kind: 'reads', from: 'A' });
    const late = { logicalId: 'F', changeType: 'UPDATE', resourceType: TYPE, physicalId: 'f' } as FailedOperation;
    const failed = holds([update('A')], { A: rec('a'), T: rec('t', ['A']) }, ['T'], { failedOperations: [late], laterFailed: ['F'] });
    expect(failed.why?.get('F')).toEqual({ kind: 'failed', from: '' });
    const why = (w: ResourceState, x: ResourceState | undefined, op: CompletedOperation) =>
      holds([created('W', w.resourceType, w.physicalId), op], { W: w, ...(x ? { X: x } : {}), T: rec('t', ['W']) }, ['T']).why?.get('X');
    expect(why(policy('P', ['r']), policy('P', ['r']), created('X', POLICY, 'P'))).toEqual({ kind: 'slot', from: 'W' });
    const account = (id: string) => record('AWS::ApiGateway::Account', { CloudWatchRoleArn: id }, 'acct');
    expect(why(account('r1'), account('r2'), created('X', 'AWS::ApiGateway::Account', 'acct'))).toEqual({ kind: 'slot', from: 'W' });
    const topicArn = 'arn:aws:sns:us-east-1:123456789012:t';
    expect(why(record('AWS::SSM::Parameter', { Value: topicArn }, 'p'), record('AWS::SNS::Topic', {}, topicArn), created('X', 'AWS::SNS::Topic', topicArn))).toEqual({ kind: 'named', from: 'W' });
    expect(why(record('AWS::SNS::Topic', {}, topicArn), record('AWS::SSM::Parameter', { Value: topicArn }, 'p'), created('X', 'AWS::SSM::Parameter', 'p'))).toEqual({ kind: 'names', from: 'W' });
    expect(why(record('AWS::SSM::Parameter', { Value: '***' }, 'p'), record('AWS::SNS::Topic', {}, topicArn), created('X', 'AWS::SNS::Topic', topicArn))).toEqual({ kind: 'may-name', from: 'W' });
    expect(why(record('AWS::SNS::Topic', {}, topicArn), record('AWS::SSM::Parameter', { Value: '***' }, 'p'), created('X', 'AWS::SSM::Parameter', 'p'))).toEqual({ kind: 'unreadable', from: 'W' });
    expect(why(record('AWS::SNS::Subscription', { TopicArn: 'arn:x' }, 's'), record('AWS::SNS::Topic', {}, topicArn), created('X', 'AWS::SNS::Topic', topicArn))).toEqual({ kind: 'parent', from: 'W' });
    expect(why(record('AWS::SNS::Topic', {}, topicArn), record('AWS::SNS::Subscription', { TopicArn: 'arn:x' }, 's'), created('X', 'AWS::SNS::Subscription', 's'))).toEqual({ kind: 'child', from: 'W' });
    const config = record('AWS::Lambda::EventInvokeConfig', { FunctionName: 'worker', Qualifier: '$LATEST' }, 'cfg');
    expect(why(config, record('AWS::Lambda::Function', {}, 'worker'), created('X', 'AWS::Lambda::Function', 'worker'))).toEqual({ kind: 'function', from: 'W' });
    expect(why(record('AWS::Lambda::Function', {}, 'worker'), config, created('X', 'AWS::Lambda::EventInvokeConfig', 'cfg'))).toEqual({ kind: 'names-function', from: 'W' });
    const twin = record('AWS::Logs::LogGroup', { RetentionInDays: 1 }, 'g');
    expect(why(twin, { ...twin, properties: { RetentionInDays: 3 } }, created('X', 'AWS::Logs::LogGroup', 'g'))).toEqual({ kind: 'twin', from: 'W' });
  });

  it("holds a managed policy's revert when a held role names a policy by an unreadable value", () => {
    const role = record('AWS::IAM::Role', { ManagedPolicyArns: ['{{resolve:ssm:/policy-arn}}'] }, 'r');
    const arn = 'arn:aws:iam::123456789012:policy/p';
    const policy = (v: string) => record('AWS::IAM::ManagedPolicy', { PolicyDocument: { Version: v, Statement: [] } }, arn);
    const revert: CompletedOperation = { logicalId: 'X', changeType: 'UPDATE', resourceType: 'AWS::IAM::ManagedPolicy', provisionedBy: 'sdk', physicalId: arn, previousState: policy('2008-10-17') };
    expect(heldWith(role, policy('2012-10-17'), revert)).toEqual(['W', 'X']);
    const plain = record('AWS::IAM::Role', { ManagedPolicyArns: ['arn:aws:iam::123456789012:policy/other'] }, 'r');
    expect(heldWith(plain, policy('2012-10-17'), revert)).toEqual(['W']);
  });
});

