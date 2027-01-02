/**
 * go-to-k/cdkd#9068: AppSync deletes the resolver of a field with the field, so a rollback that
 * puts the old schema back must put that resolver back too, on every path that reverts a schema.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  replayFailedOperations,
  replayRollback,
  resolversBeforeCompleted,
  type CompletedOperation,
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import { failedOpsToReplay } from '../../../src/cli/commands/rollback/render.js';
import { readsRegeneratingSecret } from '../../../src/deployment/rollback-executor/regenerated-secrets.js';
import {
  regeneratedSecretsSoFar,
  withRegeneratedSecrets,
} from '../../../src/deployment/rollback-executor/regenerated-scope.js';
import type { ResourceState } from '../../../src/types/state.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';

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
const record = (
  resourceType: string,
  physicalId: string,
  properties: Record<string, unknown>
): ResourceState => ({
  resourceType,
  physicalId,
  properties,
  attributes: {},
  dependencies: [],
  provisionedBy: 'sdk',
});
const schema = (definition: string): ResourceState =>
  record(SCHEMA, 'api1', { ApiId: 'api1', Definition: definition });
const resolver = (field: string, api = 'api1'): ResourceState =>
  record(RESOLVER, `${api}|Query|${field}`, {
    ApiId: api,
    TypeName: 'Query',
    FieldName: field,
    Code: `code of ${field}`,
  });

interface Setup {
  gone?: string[];
  createError?: Error;
  readError?: Error;
  schemaRevertFails?: boolean;
  extra?: Record<string, ResourceState>;
}

function harness(s: Setup = {}) {
  const lines: { info: string[]; warn: string[] } = { info: [], warn: [] };
  const gone = new Set(s.gone ?? ['api1|Query|old']);
  const readCurrentState = vi.fn(async (physicalId: string, _id: string, type: string) => {
    if (type !== RESOLVER) return undefined;
    if (s.readError) throw s.readError;
    return gone.has(physicalId) ? RESOURCE_NOT_FOUND : { FieldName: physicalId.split('|')[2] };
  });
  const create = vi.fn(async (_id: string, _type: string, props: Record<string, unknown>) => {
    if (s.createError) throw s.createError;
    const physicalId = `${String(props['ApiId'])}|Query|${String(props['FieldName'])}`;
    gone.delete(physicalId);
    return { physicalId, attributes: { ResolverArn: 'arn' } };
  });
  const update = vi.fn(async (_id: string, physicalId: string) => {
    if (s.schemaRevertFails) throw new Error('AccessDeniedException');
    return { physicalId, wasReplaced: false };
  });
  const logger = {
    debug: vi.fn(),
    info: vi.fn((m: string) => lines.info.push(m)),
    warn: vi.fn((m: string) => lines.warn.push(m)),
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => logger,
  } as unknown as RollbackExecutorContext['logger'];
  const ctx: RollbackExecutorContext = {
    region: 'us-east-1',
    logger,
    providerRegistry: {
      getProviderFor: () => ({
        provider: { create, update, readCurrentState, delete: vi.fn() },
        provisionedBy: 'sdk',
      }),
    } as unknown as RollbackExecutorContext['providerRegistry'],
    recordEvent: vi.fn(),
  };
  const state: Record<string, ResourceState> = {
    Schema: schema('v2'),
    Get: resolver('get'),
    Old: resolver('old'),
    OtherApi: resolver('old', 'api2'),
    ...s.extra,
  };
  const reads = (): string[] =>
    readCurrentState.mock.calls.filter((c) => c[2] === RESOLVER).map((c) => c[1]);
  return { lines, create, update, ctx, state, reads };
}

const completed = (): CompletedOperation => ({
  logicalId: 'Schema',
  changeType: 'UPDATE',
  resourceType: SCHEMA,
  physicalId: 'api1',
  previousState: schema('v1'),
  properties: { ApiId: 'api1', Definition: 'v2' },
});
const failed = (): FailedOperation => ({
  logicalId: 'Schema',
  changeType: 'UPDATE',
  resourceType: SCHEMA,
  provisionedBy: 'sdk',
  physicalId: 'api1',
  previousState: schema('v1'),
  attemptedProperties: { ApiId: 'api1', Definition: 'v2' },
});

type Options = Parameters<typeof replayRollback>[4];
const PATHS = {
  'a completed schema update': (h: ReturnType<typeof harness>, o: Options = {}) =>
    replayRollback([completed()], h.state, 'S', h.ctx, o),
  'a failed schema update': (h: ReturnType<typeof harness>, o: Options = {}) =>
    replayFailedOperations([failed()], h.state, 'S', h.ctx, o as never),
};

describe.each(Object.entries(PATHS))('%s is rolled back (#9068)', (_name, replay) => {
  it('re-creates only the resolver AWS deleted, after the schema is back', async () => {
    const h = harness();
    const result = await replay(h);
    expect(h.create).toHaveBeenCalledTimes(1);
    expect(h.create.mock.calls[0]!.slice(0, 3)).toEqual([
      'Old',
      RESOLVER,
      { ApiId: 'api1', TypeName: 'Query', FieldName: 'old', Code: 'code of old' },
    ]);
    expect(h.update.mock.invocationCallOrder[0]!).toBeLessThan(h.create.mock.invocationCallOrder[0]!);
    expect(h.reads().slice(0, 2).sort()).toEqual(['Get', 'Old']);
    expect(h.reads()).not.toContain('OtherApi');
    expect(result).toMatchObject({ failures: 0, warnings: 0 });
    expect(h.state['Old']).toMatchObject({
      physicalId: 'api1|Query|old',
      attributes: { ResolverArn: 'arn' },
    });
    expect(h.lines.info.join('\n')).toContain('it is gone from AWS');
  });

  it('names a resolver it could not put back, and counts it', async () => {
    const h = harness({ createError: new Error('LimitExceededException') });
    const result = await replay(h);
    expect(result.failures).toBe(1);
    expect(h.lines.warn.join('\n')).toMatch(/resolver Old is gone from AWS, and cdkd could not put it back/);
    expect(h.lines.warn.join('\n')).toContain('Rollback failed for');
    if ('remainingFailedOps' in result) {
      expect(result.remainingFailedOps).toEqual([expect.objectContaining({ logicalId: 'Schema' })]);
    }
    // The kept journal's re-run reverts the schema again and checks again.
    h.create.mockImplementationOnce(async () => ({
      physicalId: 'api1|Query|old',
      attributes: { ResolverArn: 'arn' },
    }));
    expect((await replay(h)).failures).toBe(0);
    expect(h.create).toHaveBeenCalledTimes(2);
  });

  it('an interrupt during the check is one, so the journal is kept', async () => {
    const reads = harness();
    let stop = false;
    reads.update.mockImplementation(async (_id: string, physicalId: string) => {
      stop = true;
      return { physicalId, wasReplaced: false };
    });
    expect((await replay(reads, { isInterrupted: () => stop })).interrupted).toBe(true);
    expect(reads.create).not.toHaveBeenCalled();

    const creates = harness();
    let stopped = false;
    creates.create.mockImplementation(async () => {
      stopped = true;
      throw new Error('interrupted');
    });
    const result = await replay(creates, { isInterrupted: () => stopped });
    expect(result).toMatchObject({ interrupted: true, failures: 0 });
    if ('remainingFailedOps' in result) expect(result.remainingFailedOps).toHaveLength(1);
  });

  it('re-creates one recorded on Cloud Control, whose id is its ARN', async () => {
    const arn = 'arn:aws:appsync:us-east-1:123456789012:apis/api1/types/Query/resolvers/old';
    const other = arn.replace('api1', 'api2');
    const h = harness({
      gone: [arn, other],
      extra: {
        Old: { ...resolver('old'), physicalId: arn, provisionedBy: 'cc-api' },
        OtherArn: { ...resolver('old', 'api2'), physicalId: other, provisionedBy: 'cc-api' },
      },
    });
    await replay(h);
    expect(h.create.mock.calls.map((c) => c[0])).toEqual(['Old']);
  });

  it('leaves one whose field an earlier deploy removed, without a warning', async () => {
    const cause = new Error('No field named old found on type Query');
    const h = harness({ createError: new Error('Failed to create', { cause }) });
    const result = await replay(h);
    expect(result).toMatchObject({ failures: 0, warnings: 0 });
    expect(h.lines.info.join('\n')).toContain('resolver Old stays deleted');
  });

  it('creates nothing when it cannot tell whether the resolver is there', async () => {
    const h = harness({ readError: new Error('ThrottlingException') });
    const result = await replay(h);
    expect(h.create).not.toHaveBeenCalled();
    expect(result.failures).toBe(2);
    expect(h.lines.warn.join('\n')).toContain('could not check');
  });

  it('checks nothing when the schema itself was not put back', async () => {
    const h = harness({ schemaRevertFails: true });
    const result = await replay(h);
    expect(result.failures).toBe(1);
    expect(h.reads()).toEqual([]);
  });
});

describe('a resolver with more to it (#9068)', () => {
  it('one updated in place, whose own revert AWS refuses as deleted, comes back as it was', async () => {
    const h = harness({ extra: { Old: resolver('old') } });
    h.state['Old']!.properties = { ...resolver('old').properties, Code: 'new code' };
    h.update.mockImplementation(async (id: string, physicalId: string) => {
      if (id === 'Old') throw new Error('No resolver found');
      return { physicalId, wasReplaced: false };
    });
    const ops: CompletedOperation[] = [
      {
        logicalId: 'Old',
        changeType: 'UPDATE',
        resourceType: RESOLVER,
        physicalId: 'api1|Query|old',
        previousState: resolver('old'),
        properties: { ...resolver('old').properties, Code: 'new code' },
      },
      completed(),
    ];
    const result = await replayRollback(ops, h.state, 'S', h.ctx);
    expect(result.failures).toBe(1);
    expect(h.create.mock.calls.map((c) => c[2]['Code'])).toEqual(['code of old']);
    expect(h.state['Old']!.properties['Code']).toBe('code of old');
  });

  const inPlace = { ...resolver('old').properties, Code: 'new code' };
  const resolverUpdate = (): CompletedOperation => ({
    logicalId: 'Old',
    changeType: 'UPDATE',
    resourceType: RESOLVER,
    physicalId: 'api1|Query|old',
    previousState: resolver('old'),
    properties: inPlace,
  });

  it('a failed schema puts back one a completed op updated in place, as it was', async () => {
    const h = harness({ extra: { Old: { ...resolver('old'), properties: inPlace } } });
    const options = resolversBeforeCompleted([resolverUpdate()], {});
    expect(options.leaveResolvers.size).toBe(0);
    const result = await replayFailedOperations([failed()], h.state, 'S', h.ctx, options);
    expect(result.failures).toBe(0);
    expect(h.create.mock.calls.map((c) => c[2]['Code'])).toEqual(['code of old']);
    const orphaned = resolversBeforeCompleted([resolverUpdate()], {}, new Set(['Old']));
    expect([...orphaned.leaveResolvers]).toEqual(['Old']);
    expect(orphaned.resolverRecords.size).toBe(0);
  });

  it('a failed schema puts back one whose own update failed too', async () => {
    const h = harness();
    const { properties: _p, ...op } = resolverUpdate();
    const ops: FailedOperation[] = [
      failed(),
      { ...op, provisionedBy: 'sdk', attemptedProperties: inPlace },
    ];
    await replayFailedOperations(ops, h.state, 'S', h.ctx, {});
    expect(h.create.mock.calls.map((c) => c[2]['Code'])).toEqual(['code of old']);
  });

  it('one that reads a secret whose restore failed waits for it', async () => {
    const secret = record('AWS::SecretsManager::Secret', 'arn:aws:secretsmanager:us-east-1:123456789012:secret:s-abcdef', {
      Name: 's',
      GenerateSecretString: { PasswordLength: 20 },
    });
    const old = resolver('old');
    old.properties = { ...old.properties, Code: '{{resolve:secretsmanager:s}}' };
    const forward = { Name: 's', GenerateSecretString: { PasswordLength: 30 } };
    const h = harness({ extra: { Old: old, Secret: { ...secret, properties: forward } } });
    h.update.mockImplementation(async (id: string, physicalId: string) => {
      if (id === 'Secret') throw new Error('AccessDeniedException');
      return { physicalId, wasReplaced: false };
    });
    const secretOp: CompletedOperation = {
      logicalId: 'Secret',
      changeType: 'UPDATE',
      resourceType: 'AWS::SecretsManager::Secret',
      physicalId: secret.physicalId,
      previousState: secret,
      properties: { Name: 's', GenerateSecretString: { PasswordLength: 30 } },
    };
    const result = await replayRollback([completed(), secretOp], h.state, 'S', h.ctx);
    expect(h.create).not.toHaveBeenCalled();
    expect(result.failures).toBe(2);
    expect(h.lines.warn.join('\n')).toContain('until the secret it reads is restored');
    expect([...(result.unrestoredSecrets ?? [])]).toContain('s');
  });

  it('one whose create may have landed no longer names the version from before the restore', async () => {
    const token = '{{resolve:secretsmanager:s}}';
    const old = resolver('old');
    old.properties = { ...old.properties, Code: token };
    old.referenceProvenance = {
      [token]: { region: 'us-east-1', versions: ['a1b2c3d4-0000-1111-2222-000000000001'] },
    };
    const h = harness({ createError: new Error('socket hang up'), extra: { Old: old } });
    const saved: unknown[] = [];
    const afterOp = async (id: string): Promise<void> => {
      if (id === 'Old') saved.push(h.state['Old']!.referenceProvenance?.[token]?.versions);
    };
    await withRegeneratedSecrets(
      () => PATHS['a completed schema update'](h, { afterOp } as Options),
      ['s']
    );
    expect(saved).toEqual([undefined]);
    expect(h.state['Old']!.referenceProvenance?.[token]?.versions).toBeUndefined();
    const untouched = harness({ createError: new Error('socket hang up'), extra: { Old: old } });
    await PATHS['a completed schema update'](untouched);
    expect(untouched.state['Old']!.referenceProvenance?.[token]?.versions).toHaveLength(1);
  });

  it('one that reads a secret a completed op still has to restore waits for it', () => {
    const secret = record('AWS::SecretsManager::Secret', 'arn:s', {
      GenerateSecretString: { PasswordLength: 20 },
    });
    const op: CompletedOperation = {
      logicalId: 'Secret',
      changeType: 'UPDATE',
      resourceType: secret.resourceType,
      physicalId: 'arn:s',
      previousState: secret,
      properties: { GenerateSecretString: { PasswordLength: 30 } },
    };
    const forward = { ...secret, properties: op.properties! };
    const unrestored = (state: Record<string, ResourceState>, orphans?: Set<string>): string[] => [
      ...resolversBeforeCompleted([op], state, orphans).unrestoredSecrets,
    ];
    expect(unrestored({ Secret: forward })).toEqual(['arn:s']);
    expect(unrestored({ Secret: secret })).toEqual([]);
    // A re-run: restored already, so its readers must not use a pin from before that.
    withRegeneratedSecrets(() => {
      unrestored({ Secret: secret });
      expect([...regeneratedSecretsSoFar()]).toEqual(['arn:s']);
    });
    expect(unrestored({})).toEqual([]);
    expect(unrestored({ Secret: forward }, new Set(['Secret']))).toEqual([]);
  });

  it('a schema waits for a secret one of its resolvers reads to be regenerated', () => {
    const secret = record('AWS::SecretsManager::Secret', 'arn:aws:secretsmanager:us-east-1:123456789012:secret:s-abcdef', {
      Name: 's',
      GenerateSecretString: { PasswordLength: 20 },
    });
    const op: CompletedOperation = {
      logicalId: 'Secret',
      changeType: 'UPDATE',
      resourceType: 'AWS::SecretsManager::Secret',
      physicalId: secret.physicalId,
      previousState: secret,
      properties: { Name: 's', GenerateSecretString: { PasswordLength: 30 } },
    };
    const reading = (api: string): Record<string, ResourceState> => {
      const r = resolver('old', api);
      r.properties = { ...r.properties, Code: '{{resolve:secretsmanager:s}}' };
      return { Schema: schema('v2'), Secret: secret, Old: r };
    };
    expect(readsRegeneratingSecret('Schema', reading('api1'), [op])).toBe(true);
    expect(readsRegeneratingSecret('Schema', reading('api2'), [op])).toBe(false);
  });

  it('--orphan leaves a failed op out of --revert-failed', () => {
    const other = { ...failed(), logicalId: 'Other' };
    expect(failedOpsToReplay([failed(), other], true, new Set(['Schema']))).toEqual([other]);
  });
});

describe('what the resolver check leaves alone (#9068)', () => {
  it('no resolver is read when no schema was rolled back', async () => {
    const h = harness();
    await replayRollback(
      [
        {
          logicalId: 'Get',
          changeType: 'UPDATE',
          resourceType: RESOLVER,
          physicalId: 'api1|Query|get',
          previousState: resolver('get'),
          properties: { ...resolver('get').properties, Code: 'new' },
        },
      ],
      h.state,
      'S',
      h.ctx
    );
    expect(h.create).not.toHaveBeenCalled();
    expect(h.reads()).not.toContain('Old');
  });

  it('an orphaned resolver', async () => {
    const h = harness();
    await replayRollback([completed()], h.state, 'S', h.ctx, {
      orphanLogicalIds: new Set(['Old']),
    });
    expect(h.create).not.toHaveBeenCalled();
  });

  it('every resolver, when the schema itself is orphaned', async () => {
    const h = harness();
    await replayRollback([completed()], h.state, 'S', h.ctx, {
      orphanLogicalIds: new Set(['Schema']),
    });
    expect(h.create).not.toHaveBeenCalled();
  });

  it('one the caller names for a failed schema update', async () => {
    const h = harness();
    await replayFailedOperations([failed()], h.state, 'S', h.ctx, {
      leaveResolvers: new Set(['Old']),
    });
    expect(h.create).not.toHaveBeenCalled();
    expect(h.reads()).not.toContain('Old');
  });

  it('a destroy, which drops the records', async () => {
    const h = harness();
    await replayFailedOperations([failed()], h.state, 'S', h.ctx, { forDestroy: true });
    expect(h.create).not.toHaveBeenCalled();
  });

  it('reads at most five resolvers at once', async () => {
    const extra = Object.fromEntries(
      Array.from({ length: 12 }, (_, i) => [`R${i}`, resolver(`f${i}`)])
    );
    const h = harness({ extra });
    let running = 0;
    let most = 0;
    const { provider } = h.ctx.providerRegistry.getProviderFor({ resourceType: RESOLVER });
    const read = provider.readCurrentState!.bind(provider);
    provider.readCurrentState = async (...args) => {
      most = Math.max(most, ++running);
      await Promise.resolve();
      const live = await read(...args);
      running--;
      return live;
    };
    h.ctx.providerRegistry.getProviderFor = () => ({ provider, provisionedBy: 'sdk' });
    await PATHS['a completed schema update'](h);
    expect(most).toBe(5);
    expect(h.create).toHaveBeenCalledTimes(1);
  });
});

describe('a resolver a newer record holds is left as it is (#9469)', () => {
  it('re-creates no held resolver after the schema revert, and reads none', async () => {
    const h = harness();
    const heldOld: CompletedOperation = {
      logicalId: 'Old',
      changeType: 'UPDATE',
      resourceType: RESOLVER,
      provisionedBy: 'sdk',
      physicalId: 'api1|Query|old',
      previousState: { ...resolver('old'), properties: { ...resolver('old').properties, Code: 'before' } },
      properties: resolver('old').properties,
    };
    const result = await replayRollback([completed(), heldOld], h.state, 'S', h.ctx, {
      heldForNewer: new Set(['Old']),
    });
    expect(h.update.mock.calls.map((c) => c[0])).toEqual(['Schema']);
    expect(h.create).not.toHaveBeenCalled();
    expect(h.reads()).not.toContain('Old');
    expect(h.reads()).toContain('Get');
    expect(result.heldForNewer).toEqual(new Set(['Old']));
  });
});
