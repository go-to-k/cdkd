import { describe, it, expect, vi } from 'vite-plus/test';
import { rollbackJournalFake } from '../_rollback-journal-fake.js';

vi.mock('../../../src/utils/logger.js', async () => {
  const fns: Record<string, unknown> = {};
  for (const name of ['setLevel', 'debug', 'info', 'warn', 'error']) fns[name] = () => undefined;
  fns['child'] = () => fns;
  return { getLogger: () => fns };
});
vi.mock('@aws-sdk/client-cloudformation', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  CloudFormationClient: vi.fn(() => ({
    send: () => Promise.reject(new Error('DescribeType unavailable in this test')),
  })),
}));

import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { splitDeferredReaders } from '../../../src/cli/commands/rollback/deferred-readers.js';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { markNonRetryable } from '../../../src/deployment/retryable-errors.js';
import type { CompletedOperation, FailedOperation } from '../../../src/deployment/rollback-executor.js';
import { handlerChanges } from '../../../src/deployment/rollback-executor/failed-after-completed.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import { noteAcceptedCall } from '../../../src/utils/accepted-writes.js';

const CR = 'Custom::Thing';
const FN = 'arn:aws:lambda:us-east-1:123456789012:function:handler';
const row = (
  resourceType: string,
  physicalId: string,
  dependencies: string[] = [],
  properties: Record<string, unknown> = {}
): ResourceState =>
  ({ physicalId, resourceType, properties, attributes: {}, dependencies, provisionedBy: 'sdk' }) as ResourceState;

const stateWith = (token: string): Record<string, ResourceState> => ({
  Cr: row(CR, 'thing', ['Fn', 'Alias', 'Topic', 'Table', 'Child'], { ServiceToken: token }),
  Fn: row('AWS::Lambda::Function', 'handler', ['Role', 'Policy']),
  Alias: row('AWS::Lambda::Alias', `${FN}:live`, ['Fn']),
  Policy: row('AWS::IAM::Policy', 'policy', ['Role']),
  // A cycle in a malformed record must not hang the walk.
  Role: row('AWS::IAM::Role', 'role', ['Fn']),
  Topic: row('AWS::SNS::Topic', 'arn:aws:sns:us-east-1:123456789012:topic'),
  Table: row('AWS::DynamoDB::Table', 'table'),
  Child: { ...row('AWS::CloudFormation::Stack', 'child'), attributes: { 'Outputs.Handler': `${FN}-nested` } },
});
const failed = (extra: Partial<FailedOperation> = {}): FailedOperation =>
  ({ changeType: 'UPDATE', logicalId: 'Cr', resourceType: CR, ...extra }) as FailedOperation;
const done = (logicalId: string, changeType = 'UPDATE'): CompletedOperation =>
  ({ changeType, logicalId, physicalId: `${logicalId}-new` }) as CompletedOperation;

describe('which completed operations a failed custom resource waits for (go-to-k/cdkd#9329)', () => {
  it.each<[string, FailedOperation, string, CompletedOperation[], string[] | undefined]>([
    ['its handler', failed(), FN, [done('Fn')], ['Fn']],
    ["its handler's policy", failed(), FN, [done('Policy'), done('Table')], ['Policy']],
    ['the function behind an alias', failed(), `${FN}:live`, [done('Fn')], ['Fn']],
    ['its topic', failed(), 'arn:aws:sns:us-east-1:123456789012:topic', [done('Topic')], ['Topic']],
    ['a token naming the function alone', failed(), 'function:handler', [done('Fn')], ['Fn']],
    ['the nested stack its handler is in', failed(), `${FN}-nested`, [done('Child')], ['Child']],
    [
      'its handler replaced under a new name, and what only the old one read',
      failed(),
      `${FN}-old`,
      [
        { ...done('Fn'), previousState: row('AWS::Lambda::Function', 'handler-old', ['Table']) },
        done('Table'),
      ],
      ['Fn', 'Table'],
    ],
    // Its revert may still have to let go of what that one's reversal deletes.
    ['not another resource it reads', failed(), FN, [done('Table')], undefined],
    ['not a created one', failed(), FN, [done('Fn', 'CREATE')], undefined],
    ['nothing for a handler outside the stack', failed(), `${FN}-elsewhere`, [done('Fn')], undefined],
    ['nothing for a failed create', failed({ changeType: 'CREATE' }), FN, [done('Fn')], undefined],
    ['nothing for another type', failed({ resourceType: 'AWS::SSM::Parameter' }), FN, [done('Fn')], undefined],
  ])('%s', (_name, op, token, completed, expected) => {
    const waits = handlerChanges([op], stateWith(token), completed).get(op);
    expect(waits === undefined ? undefined : [...waits]).toEqual(expected);
    // `cdkd rollback --revert-failed` orders it the same way.
    const split = splitDeferredReaders([op], stateWith(token), completed);
    expect(split.late).toEqual(expected === undefined ? [] : [op]);
    expect(split.now).toEqual(expected === undefined ? [op] : []);
  });
});

/** Deploys a bucket, optionally a change of the handler or its policy, and a custom resource whose handler fails. */
async function deploy(
  changed: 'Fn' | 'Policy' | undefined,
  type = CR,
  /** What the target reaches through an unchanged resource: a target group this deploy changes too. */
  behind = false,
  /** AWS refuses the first revert of what is behind it, as in use. */
  inUseOnce = false,
  /** AWS took the failed update before it failed. */
  accepted = true
): Promise<{ calls: string[]; kept: boolean; savedBefore: unknown }> {
  const segments: Array<{ reason?: string; failedOperations?: Array<{ logicalId: string }> }> = [];
  const valueOf = (id: string): string => (changed === id ? 'new' : 'old');
  const calls: string[] = [];
  let saved: StackState | undefined;
  let savedBefore: unknown;
  const provider = {
    create: async (id: string) => {
      calls.push(`create ${id}`);
      return { physicalId: 'new-bucket', attributes: {} };
    },
    update: async (id: string, physicalId: string, _type: string, props: Record<string, unknown>) => {
      calls.push(`update ${id} ${String(props['Value'])}`);
      if (inUseOnce && id === 'Target' && props['Value'] === 'old') {
        inUseOnce = false;
        throw Object.assign(new Error('the target group is in use'), {
          name: 'ResourceInUseException',
          $metadata: { httpStatusCode: 400 },
        });
      }
      if (id === 'Cr' && props['Value'] === 'new') {
        if (accepted) noteAcceptedCall({ clientName: 'LambdaClient', commandName: 'InvokeCommand' });
        throw markNonRetryable(new Error('the handler reported FAILED'));
      }
      return { physicalId, attributes: {} };
    },
    delete: async (id: string) => {
      calls.push(`delete ${id}`);
      savedBefore = saved?.resources['Cr']?.properties?.['Value'];
    },
    getAttribute: vi.fn(),
  };
  const state = {
    version: 15,
    stackName: 's',
    region: 'us-east-1',
    resources: {
      ...(type !== CR && { Role: row('AWS::IAM::Role', 'role') }),
      Policy: row('AWS::IAM::ManagedPolicy', 'policy', [], {
        Value: 'old',
        ...(type !== CR && { Roles: ['role'] }),
      }),
      Fn: row('AWS::Lambda::Function', 'handler', type === CR ? ['Policy'] : [], { Value: 'old' }),
      ...(behind && {
        Target: row('AWS::ElasticLoadBalancingV2::TargetGroup', 'param', [], { Value: 'old' }),
        Def: row('AWS::ECS::TaskDefinition', 'def:1', ['Target'], { Of: 'param' }),
      }),
      Cr: row(type, 'thing', [...(type === CR ? ['Fn'] : ['Role']), ...(behind ? ['Def'] : [])], { ServiceToken: FN, Value: 'old' }),
    },
    outputs: {},
    lastModified: 0,
  } as unknown as StackState;
  const template = {
    Resources: {
      Bucket: { Type: 'AWS::S3::Bucket', Properties: {} },
      ...(type !== CR && { Role: { Type: 'AWS::IAM::Role', Properties: {} } }),
      Policy: {
        Type: 'AWS::IAM::ManagedPolicy',
        Properties: { Value: valueOf('Policy'), ...(type !== CR && { Roles: ['role'] }) },
      },
      Fn: { Type: 'AWS::Lambda::Function', Properties: { Value: valueOf('Fn') } },
      ...(behind && {
        Target: { Type: 'AWS::ElasticLoadBalancingV2::TargetGroup', Properties: { Value: 'new' } },
        Def: { Type: 'AWS::ECS::TaskDefinition', Properties: { Of: 'param' } },
      }),
      Cr: {
        Type: type,
        Properties: { ServiceToken: FN, Value: 'new', Bucket: { Ref: 'Bucket' } },
      },
    },
  } as unknown as CloudFormationTemplate;
  const engine = new DeployEngine(
    {
      getState: async () => ({ state, etag: 'e0' }),
      saveState: async (_s: string, _r: string, body: StackState) => {
        saved = JSON.parse(JSON.stringify(body));
        return 'etag';
      },
      getStateIfExists: async () => ({ state, etag: 'e0' }),
      ...rollbackJournalFake({
        loadRollbackJournal: async () => null,
        appendRollbackJournalSegment: async (_s, _r, segment) => {
          segments.push(JSON.parse(JSON.stringify(segment)));
        },
        popRollbackJournalSegment: async () => 0,
        deleteRollbackJournal: async () => true,
        rewriteRollbackJournalFailedOperations: async () => 0,
      }),
      purgeRollbackJournalVersions: async () => undefined,
      rollbackJournalReadAbsent: () => false,
      warmConnections: async () => undefined,
    } as never,
    { acquireLockWithRetry: async () => true, releaseLock: async () => undefined } as never,
    {
      buildGraph: () => ({}),
      getExecutionLevels: () => [
        ['Bucket', 'Policy', ...(behind ? ['Target'] : [])],
        ['Fn', ...(behind ? ['Def'] : [])],
        ['Cr'],
      ],
      getDirectDependencies: (_g: unknown, id: string) =>
        id === 'Cr'
          ? ['Bucket', 'Fn', ...(behind ? ['Def'] : [])]
          : id === 'Fn'
            ? ['Policy']
            : id === 'Def'
              ? ['Target']
              : [],
    } as never,
    new DiffCalculator(),
    {
      getProvider: () => provider,
      getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
      getRegisteredTypes: () => [],
      validateResourceTypes: () => undefined,
      validateResourceProperties: () => undefined,
    } as never,
    { dryRun: false, unsettledRevertWait: { timeoutMs: 2_000, pollMs: 5 } },
    'us-east-1'
  );
  await expect(engine.deploy('s', template)).rejects.toThrow();
  const kept = segments.some(
    (segment) =>
      segment.reason === 'auto-rollback-clean' &&
      segment.failedOperations?.some((op) => op.logicalId === 'Cr') === true
  );
  return { calls: calls.slice(calls.indexOf('update Cr new') + 1), kept, savedBefore };
}

describe('the automatic rollback of a failed custom resource (go-to-k/cdkd#9329)', () => {
  // The handler may have put objects in the bucket, which only it empties.
  it.each([
    ['its handler', 'Fn', ['update Fn old', 'update Cr old', 'delete Bucket']],
    ["its handler's policy", 'Policy', ['update Policy old', 'update Cr old', 'delete Bucket']],
    ['nothing of its handler', undefined, ['update Cr old', 'delete Bucket']],
  ] as const)('restores %s, calls it, and only then deletes', async (_label, changed, calls) => {
    expect(await deploy(changed)).toEqual({ calls, kept: false, savedBefore: 'old' });
  });

  // go-to-k/cdkd#9947: the policy names the role, so no record leads the target to it.
  it('restores the policy of a role a failed update reaches, then the update', async () => {
    const { calls } = await deploy('Policy', 'AWS::BedrockAgentCore::GatewayTarget');
    expect(calls).toEqual(['update Policy old', 'update Cr old', 'delete Bucket']);
  });

  it.each([
    ['alone', undefined, ['update Target old']],
    ["beside its role's policy", 'Policy', ['update Policy old', 'update Target old']],
  ] as const)(
    'restores what the failed update reaches through an unchanged resource, %s (go-to-k/cdkd#10010)',
    async (_label, changed, first) => {
      const { calls } = await deploy(changed, 'AWS::BedrockAgentCore::GatewayTarget', true);
      expect(calls.slice(0, first.length).sort()).toEqual(first);
      expect(calls.slice(first.length)).toEqual(['update Cr old', 'delete Bucket']);
    }
  );

  it('sends nothing for an update AWS refused outright, and deletes after the other reverts', async () => {
    const type = 'AWS::BedrockAgentCore::GatewayTarget';
    const { calls } = await deploy(undefined, type, true, false, false);
    expect(calls).toEqual(['update Target old', 'delete Bucket']);
  });

  it('reverts what is still in use again, right after the failed update', async () => {
    const { calls } = await deploy(undefined, 'AWS::BedrockAgentCore::GatewayTarget', true, true);
    expect(calls).toEqual([
      'update Target old',
      'update Cr old',
      'update Target old',
      'delete Bucket',
    ]);
  });
});
