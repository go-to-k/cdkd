/**
 * go-to-k/cdkd#9423 class closure: every writer that masks a record of an earlier template
 * generation at this deploy's NoEcho positions (the rollback journal's completed and failed
 * baselines, a save's live, orphan and superseded rows, the carried-row check) keeps an old public
 * name for every type with an explicit name property, and masks every value holding the NoEcho
 * value.
 */
import { describe, expect, it, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { redactOperationsForJournal } from '../../../src/deployment/deploy-engine/rollback.js';
import { settleParameters } from '../../../src/deployment/deploy-engine/deploy-flow/parameters.js';
import { carriedRecordsHoldNoEchoPlaintext } from '../../../src/deployment/deploy-engine/carried-noecho.js';
import type {
  CompletedOperation,
  FailedOperation,
} from '../../../src/deployment/rollback-executor.js';
import {
  explicitNamePropertyFor,
  fallbackNameRuleTypes,
} from '../../../src/provisioning/resource-name.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

const SECRET = 'tok9423classvalue';
const PREFIX = 'cdkd-c-';
const PUBLIC = `${PREFIX}a`;
const HOLDING = [`${PREFIX}${SECRET}`, SECRET, `x-${SECRET}-y`, SECRET.slice(3, 13)];

const TYPES = fallbackNameRuleTypes()
  .map((type) => ({ type, key: explicitNamePropertyFor(type) }))
  .filter((row): row is { type: string; key: string } =>
    typeof row.key === 'string' && /^[A-Za-z]+$/.test(row.key)
  );

function engineFor(type: string, key: string): DeployEngine {
  const engine = new DeployEngine(
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { dryRun: false },
    'us-east-1'
  );
  const desired = { [key]: { 'Fn::Sub': `${PREFIX}\${Tok}` } };
  const template = {
    Parameters: { Tok: { Type: 'String', NoEcho: true } },
    Resources: { R: { Type: type, Properties: desired } },
  } as never;
  engine.noEchoRun.constructPathTemplate = template;
  settleParameters(engine, template, { Tok: SECRET });
  engine.secretsRun.perResourceSecrets.set('R', new Map());
  engine.secretsRun.perResourceResolvedType.set('R', type);
  engine.secretsRun.perResourceTemplateProps.set('R', desired);
  engine.attemptedResolvedProps.set('R', { [key]: `${PREFIX}${SECRET}` });
  return engine;
}

const recordOf = (type: string, key: string, value: string): ResourceState => ({
  physicalId: 'old-copy',
  resourceType: type,
  properties: { [key]: value },
  attributes: {},
  dependencies: [],
  noEchoLeaves: [],
});

const stateOf = (extra: Partial<StackState>): StackState =>
  ({
    version: 19,
    stackName: 'S',
    region: 'us-east-1',
    resources: {},
    outputs: {},
    lastModified: 0,
    ...extra,
  }) as StackState;

type Writer = (engine: DeployEngine, record: ResourceState) => ResourceState;

const WRITERS: Record<string, Writer> = {
  'journal completed baseline': (engine, record) =>
    (
      redactOperationsForJournal(engine.rollbackDeps(), [
        {
          logicalId: 'R',
          changeType: 'UPDATE',
          resourceType: record.resourceType,
          physicalId: 'new-copy',
          previousState: record,
          oldResourceRetained: true,
        } as unknown as CompletedOperation,
      ])[0] as CompletedOperation
    ).previousState!,
  'journal failed baseline': (engine, record) =>
    (
      redactOperationsForJournal(engine.rollbackDeps(), [
        {
          logicalId: 'R',
          changeType: 'UPDATE',
          resourceType: record.resourceType,
          physicalId: 'old-copy',
          previousState: record,
        } as unknown as FailedOperation,
      ])[0] as FailedOperation
    ).previousState!,
  'save of a kept live record': (engine, record) =>
    engine.redactStateForPersist(stateOf({ resources: { R: record } })).resources['R']!,
  'save of an orphan row': (engine, record) =>
    engine.redactStateForPersist(
      stateOf({ orphans: [{ logicalId: 'R', orphanedAt: 1, state: record }] })
    ).orphans![0]!.state,
  'save of a superseded row': (engine, record) =>
    engine.redactStateForPersist(
      stateOf({ supersededResources: [{ logicalId: 'R', supersededAt: 1, state: record }] })
    ).supersededResources![0]!.state,
};

describe('an earlier-generation record keeps its public name (go-to-k/cdkd#9423)', () => {
  it('covers a population of name-keyed types', () => {
    expect(TYPES.length).toBeGreaterThan(40);
    expect(TYPES).toContainEqual({ type: 'AWS::SNS::Topic', key: 'TopicName' });
    expect(TYPES).toContainEqual({ type: 'AWS::SQS::Queue', key: 'QueueName' });
  });

  for (const [writer, write] of Object.entries(WRITERS)) {
    it(`${writer}: keeps a public name and masks a NoEcho-holding one, every type`, () => {
      const wrong: string[] = [];
      for (const { type, key } of TYPES) {
        const kept = write(engineFor(type, key), recordOf(type, key, PUBLIC));
        if (kept.properties?.[key] !== PUBLIC) wrong.push(`${type} public -> ${String(kept.properties?.[key])}`);
        for (const value of HOLDING) {
          const masked = write(engineFor(type, key), recordOf(type, key, value));
          if (JSON.stringify(masked).includes(value)) wrong.push(`${type} leaks ${value}`);
        }
      }
      expect(wrong).toEqual([]);
    });
  }

  it('the carried-row check asks for a save only for a NoEcho-holding row, every type', () => {
    const wrong: string[] = [];
    for (const { type, key } of TYPES) {
      const pending = (value: string): boolean => {
        const engine = engineFor(type, key);
        const row = { logicalId: 'R', orphanedAt: 1, state: recordOf(type, key, value) };
        return carriedRecordsHoldNoEchoPlaintext(engine, {}, [row], []);
      };
      if (pending(PUBLIC)) wrong.push(`${type} public`);
      for (const value of HOLDING) if (!pending(value)) wrong.push(`${type} ${value}`);
    }
    expect(wrong).toEqual([]);
  });
});
