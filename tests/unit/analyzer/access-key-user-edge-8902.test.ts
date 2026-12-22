/**
 * go-to-k/cdkd#8902: an access key naming a same-stack IAM user by a literal `UserName` is ordered
 * like a `Ref`: created after the user, deleted before it (IAM refuses to delete a user with keys).
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import { computeImplicitDeleteEdges } from '../../../src/analyzer/implicit-delete-deps.js';
import { extractAllDependencies } from '../../../src/deployment/deploy-engine/record-shape.js';
import { buildDeletionDependencies } from '../../../src/deployment/deploy-engine/dependencies.js';
import { buildDeleteGraph } from '../../../src/cli/commands/destroy-runner/under-lock-steps.js';
import { scheduleSupersededDeletes } from '../../../src/cli/commands/destroy-runner/superseded-schedule.js';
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
