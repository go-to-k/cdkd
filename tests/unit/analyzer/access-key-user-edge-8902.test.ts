/**
 * go-to-k/cdkd#8902: an access key naming a same-stack IAM user by a literal `UserName` is ordered
 * like a `Ref`: created after the user, deleted before it (IAM refuses to delete a user with keys).
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import { computeImplicitDeleteEdges } from '../../../src/analyzer/implicit-delete-deps.js';
import { extractAllDependencies, withTemplateDependencies } from '../../../src/deployment/deploy-engine/record-shape.js';
import { buildDeletionDependencies } from '../../../src/deployment/deploy-engine/dependencies.js';
import { buildDeleteGraph } from '../../../src/cli/commands/destroy-runner/under-lock-steps.js';
import { scheduleSupersededDeletes } from '../../../src/cli/commands/destroy-runner/superseded-schedule.js';
import { supersededDependentsFirst } from '../../../src/deployment/superseded-resources.js';
import { orderReplaySteps } from '../../../src/deployment/rollback-executor/plan/replay-order.js';
import type { CompletedOperation } from '../../../src/deployment/rollback-executor/types.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

const KEY = 'AWS::IAM::AccessKey';
const USER = 'AWS::IAM::User';

const template = (keyUser: unknown, userName: unknown = 'alice'): CloudFormationTemplate =>
  ({
    Resources: {
      User: { Type: USER, Properties: { UserName: userName } },
      Other: { Type: USER, Properties: { UserName: 'bob' } },
      Key: { Type: KEY, Properties: { UserName: keyUser } },
    },
  }) as unknown as CloudFormationTemplate;

const record = (physicalId: string, resourceType: string, properties: Record<string, unknown>): ResourceState =>
  ({ physicalId, resourceType, properties, attributes: {}, dependencies: [] }) as ResourceState;

describe('the literal UserName edge', () => {
  it('orders the create after the named user (any case), and only that user', () => {
    const builder = new DagBuilder();
    expect(builder.getDirectDependencies(builder.buildGraph(template('ALICE')), 'Key')).toEqual(['User']);
    expect(extractAllDependencies(template('ALICE'), 'Key')).toEqual(['User']);
  });

  it.each([
    ['a Ref', { Ref: 'User' }],
    ['an unmatched name', 'carol'],
  ])('adds nothing for %s', (_l, keyUser) => {
    const builder = new DagBuilder();
    const deps = builder.getDirectDependencies(builder.buildGraph(template(keyUser)), 'Key');
    expect(deps.filter((d) => d === 'Other')).toEqual([]);
    if (typeof keyUser === 'string') expect(deps).toEqual([]);
  });

  it('adds nothing when the user name is not a literal', () => {
    const builder = new DagBuilder();
    expect(builder.getDirectDependencies(builder.buildGraph(template('alice', { Ref: 'P' })), 'Key')).toEqual([]);
  });

  it('deletes a recorded key before the user its recorded UserName names (or the user physical id)', () => {
    const resources = {
      User: record('alice', USER, {}),
      Other: record('bob', USER, { UserName: 'bob' }),
      Key: record('AKIAEXAMPLE', KEY, { UserName: 'Alice' }),
    };
    expect(computeImplicitDeleteEdges(resources as never)).toContainEqual({ before: 'Key', after: 'User' });
    expect(computeImplicitDeleteEdges(resources as never)).not.toContainEqual({ before: 'Key', after: 'Other' });
  });

  it("schedules a superseded key row before its user in a destroy", () => {
    const state = {
      resources: { User: record('alice', USER, { UserName: 'alice' }) },
      supersededResources: [{ logicalId: 'Key', supersededAt: 1, state: record('AKIAEXAMPLE', KEY, { UserName: 'alice' }) }],
    } as unknown as StackState;
    const order = buildDeleteGraph(state, { info: vi.fn(), debug: vi.fn() } as never);
    const { executionLevels, slots } = scheduleSupersededDeletes(state, order, new Set());
    const keySlot = slots.findIndex((slot) => slot.some((row) => row.state.physicalId === 'AKIAEXAMPLE'));
    const userLevel = executionLevels.findIndex((level) => level.includes('User'));
    expect(keySlot).toBeGreaterThanOrEqual(0);
    expect(keySlot).toBeLessThanOrEqual(userLevel);
  });
});

describe('a UserName the template does not spell literally', () => {
  // Deploy records the resolved properties, so the delete edge reads the name a Ref or Fn::Sub gave.
  const cases = [
    ['a Ref to a parameter', { Ref: 'KeyUserName' }, 'alice'],
    ['an Fn::Sub', { 'Fn::Sub': '${AWS::StackName}-alice' }, 'Stack-alice'],
  ] as const;

  const recorded = (keyUser: unknown, resolved: string): StackState => {
    const tpl = {
      Parameters: { KeyUserName: { Type: 'String' } },
      Resources: {
        User: { Type: USER, Properties: { UserName: resolved } },
        Key: { Type: KEY, Properties: { UserName: keyUser } },
      },
    } as unknown as CloudFormationTemplate;
    const key = record('AKIAEXAMPLE', KEY, { UserName: resolved });
    const deps = extractAllDependencies(tpl, 'Key');
    return {
      resources: {
        User: record(resolved, USER, { UserName: resolved }),
        Key: deps === undefined ? key : { ...key, dependencies: deps },
      },
    } as unknown as StackState;
  };

  it.each(cases)('%s gets no create edge from the template (as CloudFormation)', (_l, keyUser, resolved) => {
    const state = recorded(keyUser, resolved);
    expect(state.resources['Key']!.dependencies).toEqual([]);
  });

  it.each(cases)('%s: destroy deletes the key before the user', (_l, keyUser, resolved) => {
    // Destroy runs the levels in reverse, so the key's level after the user's deletes it first.
    const { dagBuilder, graph, executionLevels } = buildDeleteGraph(recorded(keyUser, resolved), { info: vi.fn(), debug: vi.fn() } as never);
    expect(dagBuilder.getDirectDependencies(graph, 'Key')).toEqual(['User']);
    const level = (id: string) => executionLevels.findIndex((l) => l.includes(id));
    expect(level('User')).toBeGreaterThanOrEqual(0);
    expect(level('User')).toBeLessThan(level('Key'));
  });

  it.each(cases)('%s: a template removal deletes the key before the user', (_l, keyUser, resolved) => {
    const dependedBy = buildDeletionDependencies(new Set(['Key', 'User']), recorded(keyUser, resolved), { debug: vi.fn() });
    expect([...(dependedBy.get('User') ?? [])]).toEqual(['Key']);
    expect([...(dependedBy.get('Key') ?? [])]).toEqual([]);
  });

  it('an Fn::ImportValue naming another stack user gets no edge to an unrelated same-stack user', () => {
    const state = recorded({ 'Fn::ImportValue': 'Users-Alice' }, 'carol');
    (state.resources['Key'] as { properties: Record<string, unknown> }).properties = { UserName: 'alice' };
    const dependedBy = buildDeletionDependencies(new Set(['Key', 'User']), state, { debug: vi.fn() });
    expect([...(dependedBy.get('User') ?? [])]).toEqual([]);
  });
});

describe('an edge the creation DAG skips as a cycle is never recorded', () => {
  const cyclic = (direct: boolean): CloudFormationTemplate =>
    ({
      Resources: {
        User: { Type: USER, DependsOn: direct ? 'Key' : 'Mid', Properties: { UserName: 'alice' } },
        Mid: { Type: 'AWS::SQS::Queue', DependsOn: 'Key', Properties: {} },
        Key: { Type: KEY, Properties: { UserName: 'alice' } },
      },
    }) as unknown as CloudFormationTemplate;

  it.each([
    ['a direct DependsOn', true],
    ['a transitive DependsOn', false],
  ])('%s: a NO_CHANGE dependency refresh then a destroy builds an acyclic graph', (_l, direct) => {
    const template = cyclic(direct);
    const builder = new DagBuilder();
    expect(builder.getDirectDependencies(builder.buildGraph(template), 'Key')).toEqual([]);
    const resources = {
      User: record('alice', USER, { UserName: 'alice' }),
      Mid: record('https://sqs.example/mid', 'AWS::SQS::Queue', {}),
      Key: record('AKIAEXAMPLE', KEY, { UserName: 'alice' }),
    };
    const refreshed = withTemplateDependencies(resources, template)!;
    expect(refreshed['Key']!.dependencies ?? []).toEqual([]);
    expect(refreshed['User']!.dependencies).toEqual([direct ? 'Key' : 'Mid']);
    const state = { resources: refreshed } as unknown as StackState;
    const { executionLevels } = buildDeleteGraph(state, { info: vi.fn(), debug: vi.fn() } as never);
    const level = (id: string) => executionLevels.findIndex((l) => l.includes(id));
    // The template's own DependsOn decides the order, as in CloudFormation.
    expect(level('Key')).toBeGreaterThanOrEqual(0);
    expect(level('User')).toBeGreaterThan(level('Key'));
  });
});

describe('an old user and an old key both superseded', () => {
  it.each([
    ['user row first', true],
    ['key row first', false],
  ])('the key is deleted before the user whatever the row order (%s)', (_l, userFirst) => {
    const user = { logicalId: 'User', supersededAt: 1, state: record('alice', USER, { UserName: 'alice' }) };
    const key = { logicalId: 'Key', supersededAt: 1, state: record('AKIAOLD', KEY, { UserName: 'alice' }) };
    const rows = userFirst ? [user, key] : [key, user];
    expect(supersededDependentsFirst(rows).map((r) => r.logicalId)).toEqual(['Key', 'User']);
    const state = { resources: {}, supersededResources: rows } as unknown as StackState;
    const order = buildDeleteGraph(state, { info: vi.fn(), debug: vi.fn() } as never);
    const { slots } = scheduleSupersededDeletes(state, order, new Set());
    const flat = slots.flat().map((r) => r.logicalId);
    expect(flat).toEqual(['Key', 'User']);
  });
});

describe('old rows whose recorded dependencies order the user before the key through another row', () => {
  it.each([
    ['user row first', ['User', 'Mid', 'Key']],
    ['key row first', ['Key', 'Mid', 'User']],
  ])('keep the recorded order (%s)', (_l, rowOrder) => {
    const rec = (id: string, r: ResourceState, deps: string[]) => ({ logicalId: id, supersededAt: 1, state: { ...r, dependencies: deps } });
    const rows = {
      User: rec('User', record('alice', USER, { UserName: 'alice' }), ['Mid']),
      Mid: rec('Mid', record('https://sqs.example/mid', 'AWS::SQS::Queue', {}), ['Key']),
      Key: rec('Key', record('AKIAOLD', KEY, { UserName: 'alice' }), []),
    } as Record<string, ReturnType<typeof rec>>;
    const ordered = supersededDependentsFirst(rowOrder.map((id) => rows[id]!));
    expect(ordered.map((r) => r.logicalId)).toEqual(['User', 'Mid', 'Key']);
  });
});

describe('a rollback undoing a user replacement and a key create, no dependencies recorded', () => {
  it.each([
    ['user op first', true],
    ['key op first', false],
  ])('deletes the key before the new user (%s)', (_l, userFirst) => {
    const state: Record<string, ResourceState> = {
      User: record('alice-new', USER, { UserName: 'alice-new' }),
      Key: record('AKIANEW', KEY, { UserName: 'alice-new' }),
    };
    const userOp: CompletedOperation = {
      logicalId: 'User',
      changeType: 'UPDATE',
      resourceType: USER,
      physicalId: 'alice-new',
      previousState: record('alice-old', USER, { UserName: 'alice-old' }),
    };
    const keyOp: CompletedOperation = { logicalId: 'Key', changeType: 'CREATE', resourceType: KEY, physicalId: 'AKIANEW' };
    const steps = orderReplaySteps(userFirst ? [userOp, keyOp] : [keyOp, userOp], state, new Set(), () => false);
    expect(steps.map((s) => s.op.logicalId)).toEqual(['Key', 'User']);
  });

  it.each([
    ['user op first', true],
    ['key op first', false],
  ])('deletes the key before a delete-first reversal of its same-name user (%s)', (_l, userFirst) => {
    const state: Record<string, ResourceState> = {
      User: record('alice', USER, { UserName: 'alice', Path: '/new/' }),
      Key: record('AKIANEW', KEY, { UserName: 'alice' }),
    };
    const userOp: CompletedOperation = {
      logicalId: 'User',
      changeType: 'UPDATE',
      resourceType: USER,
      physicalId: 'alice',
      oldDeletedBeforeCreate: true,
      previousState: record('alice', USER, { UserName: 'alice', Path: '/old/' }),
    };
    const keyOp: CompletedOperation = { logicalId: 'Key', changeType: 'CREATE', resourceType: KEY, physicalId: 'AKIANEW' };
    const warn = vi.fn();
    const steps = orderReplaySteps(userFirst ? [userOp, keyOp] : [keyOp, userOp], state, new Set(), () => false, { warn });
    expect(steps.map((s) => s.op.logicalId)).toEqual(['Key', 'User']);
    expect(warn).not.toHaveBeenCalled();
  });

  // Codex r22: only the key-before-user implicit edge joins the replay order; a composite alarm's
  // implicit edge keeps main's order.
  it('adds no other implicit delete edge to the replay order', () => {
    const ALARM = 'AWS::CloudWatch::Alarm';
    const state: Record<string, ResourceState> = {
      Alarm: record('alarm-new', ALARM, { AlarmName: 'alarm-new', Threshold: 2 }),
      Composite: record('composite', 'AWS::CloudWatch::CompositeAlarm', {
        AlarmName: 'composite',
        AlarmRule: 'ALARM("alarm-new")',
      }),
    };
    const alarmOp: CompletedOperation = {
      logicalId: 'Alarm',
      changeType: 'UPDATE',
      resourceType: ALARM,
      physicalId: 'alarm-new',
      previousState: record('alarm-old', ALARM, { AlarmName: 'alarm-old', Threshold: 1 }),
    };
    const compositeOp: CompletedOperation = {
      logicalId: 'Composite',
      changeType: 'CREATE',
      resourceType: 'AWS::CloudWatch::CompositeAlarm',
      physicalId: 'composite',
    };
    const steps = orderReplaySteps([alarmOp, compositeOp], state, new Set(), () => false);
    expect(steps.map((s) => s.op.logicalId)).toEqual(['Alarm', 'Composite']);
  });

  it('orders a rotated key and a delete-first user reversal without a cycle', () => {
    const state: Record<string, ResourceState> = {
      User: record('alice', USER, { UserName: 'alice', Path: '/new/' }),
      Key: record('AKIANEW', KEY, { UserName: 'alice', Serial: 2 }),
    };
    const userOp: CompletedOperation = {
      logicalId: 'User',
      changeType: 'UPDATE',
      resourceType: USER,
      physicalId: 'alice',
      oldDeletedBeforeCreate: true,
      previousState: record('alice', USER, { UserName: 'alice', Path: '/old/' }),
    };
    const keyOp: CompletedOperation = {
      logicalId: 'Key',
      changeType: 'UPDATE',
      resourceType: KEY,
      physicalId: 'AKIANEW',
      previousState: { ...record('AKIAOLD', KEY, { UserName: 'alice', Serial: 1 }), dependencies: ['User'] },
    };
    const warn = vi.fn();
    orderReplaySteps([userOp, keyOp], state, new Set(), () => false, { warn });
    expect(warn).not.toHaveBeenCalled();
  });
});
