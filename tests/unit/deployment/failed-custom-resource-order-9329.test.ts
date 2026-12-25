import { describe, it, expect, vi } from 'vite-plus/test';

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
  Cr: row(CR, 'thing', ['Fn', 'Alias', 'Topic', 'Table'], { ServiceToken: token }),
  Fn: row('AWS::Lambda::Function', 'handler', ['Role', 'Policy']),
  Alias: row('AWS::Lambda::Alias', `${FN}:live`, ['Fn']),
  Policy: row('AWS::IAM::Policy', 'policy', ['Role']),
  // A cycle in a malformed record must not hang the walk.
  Role: row('AWS::IAM::Role', 'role', ['Fn']),
  Topic: row('AWS::SNS::Topic', 'arn:aws:sns:us-east-1:123456789012:topic'),
  Table: row('AWS::DynamoDB::Table', 'table'),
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

/** Deploys a bucket, optionally a handler change, and a custom resource whose handler fails. */
async function deploy(handlerChanged: boolean): Promise<string[]> {
  const calls: string[] = [];
  const provider = {
    create: async (id: string) => {
      calls.push(`create ${id}`);
      return { physicalId: 'new-bucket', attributes: {} };
    },
    update: async (id: string, physicalId: string, _type: string, props: Record<string, unknown>) => {
      calls.push(`update ${id} ${String(props['Value'])}`);
      if (id === 'Cr' && props['Value'] === 'new') {
        noteAcceptedCall({ clientName: 'LambdaClient', commandName: 'InvokeCommand' });
        throw markNonRetryable(new Error('the handler reported FAILED'));
      }
      return { physicalId, attributes: {} };
    },
    delete: async (id: string) => {
      calls.push(`delete ${id}`);
    },
    getAttribute: vi.fn(),
  };
  const state = {
    version: 15,
    stackName: 's',
    region: 'us-east-1',
    resources: {
      Fn: row('AWS::Lambda::Function', 'handler', [], { Value: 'old' }),
      Cr: row(CR, 'thing', ['Fn'], { ServiceToken: FN, Value: 'old' }),
    },
    outputs: {},
    lastModified: 0,
  } as unknown as StackState;
  const template = {
    Resources: {
      Bucket: { Type: 'AWS::S3::Bucket', Properties: {} },
      Fn: { Type: 'AWS::Lambda::Function', Properties: { Value: handlerChanged ? 'new' : 'old' } },
      Cr: {
        Type: CR,
        Properties: { ServiceToken: FN, Value: 'new', Bucket: { Ref: 'Bucket' } },
      },
    },
  } as unknown as CloudFormationTemplate;
  const engine = new DeployEngine(
    {
      getState: async () => ({ state, etag: 'e0' }),
      saveState: async () => 'etag',
      getStateIfExists: async () => ({ state, etag: 'e0' }),
      loadRollbackJournal: async () => null,
      purgeRollbackJournalVersions: async () => undefined,
      rollbackJournalReadAbsent: () => false,
      warmConnections: async () => undefined,
      appendRollbackJournalSegment: async () => undefined,
      popRollbackJournalSegment: async () => 0,
      deleteRollbackJournal: async () => undefined,
      rewriteRollbackJournalFailedOperations: async () => undefined,
    } as never,
    { acquireLockWithRetry: async () => true, releaseLock: async () => undefined } as never,
    {
      buildGraph: () => ({}),
      getExecutionLevels: () => [['Bucket', 'Fn'], ['Cr']],
      getDirectDependencies: (_g: unknown, id: string) => (id === 'Cr' ? ['Bucket', 'Fn'] : []),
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
  return calls.slice(calls.indexOf('update Cr new') + 1);
}

describe('the automatic rollback of a failed custom resource (go-to-k/cdkd#9329)', () => {
  // The handler may have put objects in the bucket, which only it empties.
  it('puts its handler back, calls it, and only then deletes what the attempt used', async () => {
    expect(await deploy(true)).toEqual(['update Fn old', 'update Cr old', 'delete Bucket']);
  });

  it('calls an unchanged handler before it deletes what the attempt used', async () => {
    expect(await deploy(false)).toEqual(['update Cr old', 'delete Bucket']);
  });
});
