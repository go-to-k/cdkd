/**
 * go-to-k/cdkd#9401 with #9068's resolver put-back: AppSync deletes a field's resolver with the
 * field, and the rollback that puts the old schema back re-creates such a resolver from its old
 * record. A resolver held behind a replacement the rollback did not restore is not re-created
 * from that record either, on the completed path and the failed-op path.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  replayFailedOperations,
  replayRollback,
  type CompletedOperation,
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import type { ResourceState } from '../../../src/types/state.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import { markNonRetryable } from '../../../src/deployment/retryable-errors.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ tag: 'process-global' }),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const SCHEMA = 'AWS::AppSync::GraphQLSchema';
const RESOLVER = 'AWS::AppSync::Resolver';
const SOURCE = 'AWS::AppSync::DataSource';
const record = (
  resourceType: string,
  physicalId: string,
  properties: Record<string, unknown>,
  dependencies: string[] = []
): ResourceState => ({
  resourceType,
  physicalId,
  properties,
  attributes: {},
  dependencies,
  provisionedBy: 'sdk',
});
const schema = (definition: string): ResourceState =>
  record(SCHEMA, 'api1', { ApiId: 'api1', Definition: definition });
/** Its old record names data source T's old copy. */
const oldResolver = (): ResourceState =>
  record(
    RESOLVER,
    'api1|Query|old',
    { ApiId: 'api1', TypeName: 'Query', FieldName: 'old', DataSourceName: 't-old', Code: 'old' },
    ['T']
  );
const inPlace = { ...oldResolver().properties, DataSourceName: 't-new', Code: 'new' };

function harness() {
  const created: string[] = [];
  const gone = new Set(['api1|Query|old']);
  const provider = {
    create: vi.fn(async (logicalId: string, _type: string, props: Record<string, unknown>) => {
      created.push(logicalId);
      if (logicalId === 'T') {
        throw markNonRetryable(new ProvisioningError('BadRequest: no', SOURCE, logicalId));
      }
      const physicalId = `${String(props['ApiId'])}|Query|${String(props['FieldName'])}`;
      gone.delete(physicalId);
      return { physicalId, attributes: { ResolverArn: 'arn' } };
    }),
    update: vi.fn(async (logicalId: string, physicalId: string) => {
      if (logicalId === 'Old') throw new Error('No resolver found');
      return { physicalId, wasReplaced: false };
    }),
    readCurrentState: vi.fn(async (physicalId: string, _id: string, type: string) => {
      if (type !== RESOLVER) return undefined;
      return gone.has(physicalId) ? RESOURCE_NOT_FOUND : { FieldName: 'old' };
    }),
    delete: vi.fn(async () => undefined),
  };
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => logger,
  } as unknown as RollbackExecutorContext['logger'];
  const ctx: RollbackExecutorContext = {
    region: 'us-east-1',
    logger,
    providerRegistry: {
      getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
    } as unknown as RollbackExecutorContext['providerRegistry'],
    recordEvent: vi.fn(),
  };
  const state: Record<string, ResourceState> = {
    Schema: schema('v2'),
    T: record(SOURCE, 't-new', { Name: 't-new' }),
    Old: { ...oldResolver(), properties: inPlace },
  };
  return { created, ctx, state };
}

const schemaUpdate: CompletedOperation = {
  logicalId: 'Schema',
  changeType: 'UPDATE',
  resourceType: SCHEMA,
  physicalId: 'api1',
  previousState: schema('v1'),
  properties: { ApiId: 'api1', Definition: 'v2' },
};
// T, the data source, was replaced deleting its old copy first; its re-create fails.
const sourceReplacement: CompletedOperation = {
  logicalId: 'T',
  changeType: 'UPDATE',
  resourceType: SOURCE,
  physicalId: 't-new',
  previousState: record(SOURCE, 't-old', { Name: 't-old' }),
  oldDeletedBeforeCreate: true,
};

describe('a resolver held behind a replacement not restored is not put back (#9401)', () => {
  it('a completed resolver update, held, is not re-created from its old record', async () => {
    const h = harness();
    const resolverUpdate: CompletedOperation = {
      logicalId: 'Old',
      changeType: 'UPDATE',
      resourceType: RESOLVER,
      physicalId: 'api1|Query|old',
      previousState: oldResolver(),
      properties: inPlace,
    };
    await replayRollback([sourceReplacement, resolverUpdate, schemaUpdate], h.state, 'S', h.ctx);
    expect(h.created).toEqual(['T']);
  });

  it('a failed resolver update, held, is not re-created from its old record', async () => {
    const h = harness();
    const failedSchema: FailedOperation = {
      ...schemaUpdate,
      provisionedBy: 'sdk',
      attemptedProperties: schemaUpdate.properties,
    };
    const { properties: _p, ...resolverOp } = {
      logicalId: 'Old',
      changeType: 'UPDATE' as const,
      resourceType: RESOLVER,
      physicalId: 'api1|Query|old',
      previousState: oldResolver(),
      properties: inPlace,
    };
    const result = await replayFailedOperations(
      [failedSchema, { ...resolverOp, provisionedBy: 'sdk', attemptedProperties: inPlace }],
      h.state,
      'S',
      h.ctx,
      { unrestoredReplacements: new Map([['T', 'failed']]) }
    );
    expect(h.created).toEqual([]);
    expect(result.heldOps?.map((op) => op.logicalId)).toEqual(['Old']);
  });
});
