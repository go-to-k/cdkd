/**
 * go-to-k/cdkd#9099: a resolver kept in a nested stack is lost with its field like one beside the
 * schema (#9068), and nothing else in the parent's rollback reads the nested stack's records.
 */
import fc from 'fast-check';
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  replayFailedOperations,
  replayRollback,
  resolversBeforeCompleted,
  type CompletedOperation,
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import { OtherStackMembers } from '../../../src/deployment/other-stack-members.js';
import {
  noteRegeneratedSecrets,
  noteUnrestoredSecrets,
  withRegeneratedSecrets,
} from '../../../src/deployment/rollback-executor/regenerated-scope.js';
import type { ResourceState } from '../../../src/types/state.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});
const secretsClient = vi.hoisted(() => ({
  send: async (): Promise<unknown> => ({ SecretString: 'Made-Up-Value-1', VersionId: 'v-now' }),
}));
vi.mock('../../../src/utils/aws-clients.js', () => {
  const clients = { secretsManager: secretsClient, forRegion: () => clients };
  return { getAwsClients: () => clients, setAwsClients: vi.fn(), AwsClients: vi.fn(() => clients) };
});

const SCHEMA = 'AWS::AppSync::GraphQLSchema';
const RESOLVER = 'AWS::AppSync::Resolver';
const STACK = 'AWS::CloudFormation::Stack';
const ARN = 'arn:aws:secretsmanager:us-east-1:123456789012:secret:hunt-AbCdEf';
const record = (
  resourceType: string,
  physicalId: string,
  properties: Record<string, unknown> = {}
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
const resolver = (field: string, api = 'api1', code = `code of ${field}`): ResourceState =>
  record(RESOLVER, `${api}|Query|${field}`, {
    ApiId: api,
    TypeName: 'Query',
    FieldName: field,
    Code: code,
  });
type Stacks = Record<string, Record<string, ResourceState>>;

function harness(s: { gone?: string[]; stacks?: Stacks; createError?: Error } = {}) {
  const lines: { info: string[]; warn: string[] } = { info: [], warn: [] };
  const gone = new Set(s.gone ?? ['api1|Query|old']);
  const stacks: Stacks = s.stacks ?? {
    'S~Child': { Old: resolver('old'), Get: resolver('get'), Other: resolver('old', 'api2') },
  };
  const before = structuredClone(stacks);
  const getState = vi.fn(async (name: string) =>
    stacks[name] ? { state: { version: 19, resources: stacks[name] }, etag: 'e' } : null
  );
  const create = vi.fn(async (_id: string, _type: string, props: Record<string, unknown>) => {
    if (s.createError) throw s.createError;
    const physicalId = `${String(props['ApiId'])}|Query|${String(props['FieldName'])}`;
    gone.delete(physicalId);
    return { physicalId, attributes: { ResolverArn: 'arn' } };
  });
  const update = vi.fn(async (_id: string, physicalId: string) => ({
    physicalId,
    wasReplaced: false,
  }));
  const provider = {
    create,
    update,
    delete: vi.fn(),
    readCurrentState: async (physicalId: string, _id: string, type: string) =>
      type !== RESOLVER ? undefined : gone.has(physicalId) ? RESOURCE_NOT_FOUND : {},
  };
  const logger = {
    debug: vi.fn(),
    info: vi.fn((m: string) => lines.info.push(m)),
    warn: vi.fn((m: string) => lines.warn.push(m)),
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => logger,
  } as unknown as RollbackExecutorContext['logger'];
  const recordEvent = vi.fn();
  const ctx: RollbackExecutorContext = {
    region: 'us-east-1',
    logger,
    providerRegistry: {
      getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
    } as unknown as RollbackExecutorContext['providerRegistry'],
    recordEvent,
    importedProducerRegions: [],
    otherStacks: new OtherStackMembers({
      stateBackend: { getState, listStacks: async () => [] } as never,
      logger,
      stackName: 'S',
      region: 'us-east-1',
    }),
  };
  const state: Record<string, ResourceState> = {
    Schema: schema('v2'),
    Child: record(STACK, 'arn:cdkd:S~Child'),
  };
  return { lines, create, update, ctx, state, stacks, before, getState, recordEvent };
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

type H = ReturnType<typeof harness>;
interface Opts {
  orphan?: string[];
  isInterrupted?: () => boolean;
}
const PATHS = {
  'a completed schema update': (h: H, o: Opts = {}) =>
    replayRollback([completed()], h.state, 'S', h.ctx, {
      orphanLogicalIds: new Set(o.orphan ?? []),
      ...(o.isInterrupted && { isInterrupted: o.isInterrupted }),
    }),
  'a failed schema update': (h: H, o: Opts = {}) =>
    replayFailedOperations([failed()], h.state, 'S', h.ctx, {
      // The nested stack's own update is still to be reverted.
      ...resolversBeforeCompleted(
        [{ logicalId: 'Child', changeType: 'UPDATE', resourceType: STACK }],
        h.state,
        new Set(o.orphan ?? [])
      ),
      ...(o.isInterrupted && { isInterrupted: o.isInterrupted }),
    }),
};

describe.each(Object.entries(PATHS))('%s is rolled back over nested stacks (#9099)', (_n, replay) => {
  it('re-creates only the resolver AWS deleted, and leaves the nested record as it was', async () => {
    const h = harness();
    const result = await replay(h);
    expect(h.create.mock.calls.map((c) => c.slice(0, 3))).toEqual([
      ['Old', RESOLVER, resolver('old').properties],
    ]);
    expect(h.update.mock.invocationCallOrder[0]!).toBeLessThan(
      h.create.mock.invocationCallOrder[0]!
    );
    expect(result).toMatchObject({ failures: 0, warnings: 0 });
    expect(h.stacks).toEqual(h.before);
    expect(h.state).not.toHaveProperty('Old');
    expect(h.recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: 'ROLLBACK_RESOURCE_SUCCEEDED', stackName: 'S~Child' })
    );
  });

  it('reaches a stack nested in a nested stack', async () => {
    const h = harness({
      stacks: {
        'S~Child': { Deep: record(STACK, 'arn:cdkd:S~Child~Deep') },
        'S~Child~Deep': { Old: resolver('old') },
      },
    });
    await replay(h);
    expect(h.create.mock.calls.map((c) => c[0])).toEqual(['Old']);
  });

  it('names the resolver, its nested stack and the way out when it cannot be put back', async () => {
    const h = harness({ createError: new Error('LimitExceededException') });
    const result = await replay(h);
    expect(result.failures).toBe(1);
    expect(h.lines.warn.join('\n')).toMatch(
      /resolver Old of nested stack S~Child is gone from AWS.*pass --orphan with its logical id, Child, to the rollback command/
    );
  });

  it('offers no --orphan inside the revert of a nested stack, which it cannot reach', async () => {
    const h = harness({ createError: new Error('LimitExceededException') });
    h.ctx.nestedChildRevert = true;
    await replay(h);
    const warned = h.lines.warn.join('\n');
    expect(warned).not.toContain('pass --orphan');
    expect(warned).toContain('run the rollback of the top-level stack again');
  });

  it('names the nested stack whose own rollback this is', async () => {
    const h = harness({ createError: new Error('LimitExceededException') });
    h.ctx.nestedChildStack = 'P~S';
    const result = await replay(h);
    expect(h.lines.warn.join('\n')).toMatch(
      /pass --orphan with its logical id, Child, to the rollback of the nested stack .?P~S.? itself/
    );
    if ('remainingFailedOps' in result) expect(result.remainingFailedOps).toHaveLength(1);
  });

  it('a nested state it cannot read is a failure that names the stack', async () => {
    const h = harness();
    h.getState.mockRejectedValue(new Error('SlowDown'));
    const result = await replay(h);
    expect(result.failures).toBe(1);
    expect(h.create).not.toHaveBeenCalled();
    expect(h.lines.warn.join('\n')).toContain('could not read the state of nested stack S~Child');
  });

  it('records an unreadable grandchild under the stack that holds its row', async () => {
    const h = harness({
      stacks: { 'S~Child': { Deep: record(STACK, 'arn:cdkd:S~Child~Deep') } },
    });
    const read = h.getState.getMockImplementation()!;
    h.getState.mockImplementation(async (name: string) => {
      if (name === 'S~Child~Deep') throw new Error('SlowDown');
      return read(name);
    });
    await replay(h);
    expect(h.recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({ stackName: 'S~Child', logicalId: 'Deep' })
    );
  });

  it('a nested stack with no record is passed over', async () => {
    const h = harness({ stacks: {} });
    expect(await replay(h)).toMatchObject({ failures: 0, warnings: 0 });
  });

  it('--orphan of the nested stack leaves its resolvers alone, unread', async () => {
    const h = harness();
    await replay(h, { orphan: ['Child'] });
    expect(h.getState).not.toHaveBeenCalled();
    expect(h.create).not.toHaveBeenCalled();
  });

  it('an interrupt stops it and keeps the journal', async () => {
    const h = harness();
    let stop = false;
    h.getState.mockImplementation(async () => {
      stop = true;
      return { state: { version: 19, resources: h.stacks['S~Child']! }, etag: 'e' };
    });
    expect((await replay(h, { isInterrupted: () => stop })).interrupted).toBe(true);
    expect(h.create).not.toHaveBeenCalled();
  });

  it('creates nothing whose field name is a reference, which may name another field now', async () => {
    const old = resolver('old');
    const byReference = {
      ...old,
      properties: { ...old.properties, FieldName: '{{resolve:ssm:/hunt/field}}' },
    };
    const h = harness({ stacks: { 'S~Child': { Old: byReference } } });
    expect(await replay(h)).toMatchObject({ failures: 1 });
    expect(h.create).not.toHaveBeenCalled();
  });

  it('stays quiet when the restored schema has no field for it', async () => {
    const h = harness({ createError: new Error('No field named old found on type Query') });
    expect(await replay(h)).toMatchObject({ failures: 0, warnings: 0 });
    expect(h.lines.info.join('\n')).toContain('resolver Old of nested stack S~Child stays deleted');
  });

  describe('whose resolver reads a secret', () => {
    const TOKEN = `{{resolve:secretsmanager:${ARN}:SecretString:::}}`;
    const reading = (): Stacks => ({
      'S~Child': {
        Old: {
          ...resolver('old', 'api1', `return "${TOKEN}"`),
          referenceProvenance: { [TOKEN]: { region: 'us-east-1' } },
        } as ResourceState,
      },
    });

    it('sends the value and prints none of it', async () => {
      const h = harness({ stacks: reading() });
      expect(await replay(h)).toMatchObject({ failures: 0 });
      expect(h.create.mock.calls[0]![2]['Code']).toBe('return "Made-Up-Value-1"');
      expect(JSON.stringify([h.lines, h.recordEvent.mock.calls])).not.toContain('Made-Up-Value-1');
      expect(h.stacks).toEqual(h.before);
    });

    it('says so when the create may have landed: a re-run finds the resolver there', async () => {
      const h = harness({ stacks: reading(), createError: new Error('socket hang up') });
      expect(await replay(h)).toMatchObject({ failures: 1 });
      expect(h.lines.warn.join('\n')).toContain('reads a Secrets Manager secret');
    });

    it.each([
      ['still to be regenerated', noteUnrestoredSecrets],
      ['regenerated already', noteRegeneratedSecrets],
    ])('puts it back when the secret is %s, so its own revert finds it', async (_w, note) => {
      const h = harness({ stacks: reading() });
      const result = await withRegeneratedSecrets(async () => {
        note([ARN]);
        return replay(h);
      });
      expect(h.create.mock.calls[0]![2]['Code']).toBe('return "Made-Up-Value-1"');
      expect(result).toMatchObject({ failures: 0, warnings: 0 });
      expect(h.lines.warn.join('\n')).toMatch(
        /resolver Old of nested stack S~Child reads a Secrets Manager secret\. If rolling back/
      );
    });
  });
});

it('reads no nested state when no schema was put back (#9099)', async () => {
  const h = harness();
  await replayRollback(
    [{ ...completed(), logicalId: 'Topic', resourceType: 'AWS::SNS::Topic' }],
    { ...h.state, Topic: record('AWS::SNS::Topic', 'api1') },
    'S',
    h.ctx
  );
  expect(h.getState).not.toHaveBeenCalled();
});

// The property twin of specs/tla/lost-resolvers `ResolverBackOrNamed`, over where the resolver is.
it('every resolver is back or named, over kept deploys, whichever stack holds it', async () => {
  const FIELDS = ['f0', 'f1', 'f2'];
  const PLACES = ['S', 'S~Child', 'S~Child~Deep'];
  const fields = fc.uniqueArray(fc.constantFrom(...FIELDS), { minLength: 0, maxLength: 3 });
  await fc.assert(
    fc.asyncProperty(
      fc.array(fields, { minLength: 1, maxLength: 3 }),
      fc.array(fc.constantFrom(...PLACES), { minLength: 3, maxLength: 3 }),
      fc.option(fc.constantFrom(...FIELDS), { nil: undefined }),
      async (deploys, places, refused) => {
        const stacks: Stacks = {
          'S~Child': { Deep: record(STACK, 'arn:cdkd:S~Child~Deep') },
          'S~Child~Deep': {},
        };
        const h = harness({ stacks });
        FIELDS.forEach((f, i) => {
          (places[i] === 'S' ? h.state : stacks[places[i]!]!)[`R${f}`] = resolver(f);
        });
        // What AWS holds: a resolver goes with its field, and none is created without one.
        const live = { schema: FIELDS, resolvers: new Set(FIELDS) };
        const setSchema = (next: string[]): void => {
          live.schema = next;
          for (const f of [...live.resolvers]) if (!next.includes(f)) live.resolvers.delete(f);
        };
        const { provider } = h.ctx.providerRegistry.getProviderFor({ resourceType: RESOLVER });
        provider.readCurrentState = async (id, _l, type) =>
          type === RESOLVER && !live.resolvers.has(id.split('|')[2]!) ? RESOURCE_NOT_FOUND : {};
        h.create.mockImplementation(async (_id, _type, props) => {
          const f = String(props['FieldName']);
          if (!live.schema.includes(f)) throw new Error(`No field named ${f} found on type Query`);
          if (f === refused) throw new Error('LimitExceededException');
          live.resolvers.add(f);
          return { physicalId: `api1|Query|${f}`, attributes: { ResolverArn: 'arn' } };
        });
        h.update.mockImplementation((async (
          _id: string,
          physicalId: string,
          _type: string,
          props: Record<string, unknown>
        ) => {
          setSchema(JSON.parse(String(props['Definition'])) as string[]);
          return { physicalId, wasReplaced: false };
        }) as never);
        const segments = deploys.map((next) => {
          const op = { ...completed(), previousState: schema(JSON.stringify(live.schema)) };
          setSchema(next);
          h.state['Schema'] = schema(JSON.stringify(next));
          return op;
        });
        for (const op of segments.reverse()) {
          const { failures } = await replayRollback([op], h.state, 'S', h.ctx);
          if (failures > 0) break;
        }
        // A stopped rollback keeps the older deploys' journal: their fields are not back yet.
        for (const f of live.schema) {
          if (live.resolvers.has(f)) continue;
          expect(f).toBe(refused);
          expect(h.lines.warn.join('\n')).toContain(`resolver R${f}`);
        }
      }
    ),
    { numRuns: 80 }
  );
});

describe('a nested stack row a newer record holds is left as it is (#9469)', () => {
  it("re-creates no resolver of a held nested stack's after the schema revert", async () => {
    const h = harness();
    const heldChild: CompletedOperation = {
      logicalId: 'Child',
      changeType: 'UPDATE',
      resourceType: STACK,
      provisionedBy: 'sdk',
      physicalId: 'arn:cdkd:S~Child',
      previousState: record(STACK, 'arn:cdkd:S~Child'),
      properties: {},
    };
    await replayRollback([completed(), heldChild], h.state, 'S', h.ctx, {
      heldForNewer: new Set(['Child']),
    });
    expect(h.update.mock.calls.map((c) => c[0])).toEqual(['Schema']);
    expect(h.create).not.toHaveBeenCalled();
    expect(h.getState.mock.calls.map((c) => c[0])).not.toContain('S~Child');
    expect(h.stacks).toEqual(h.before);
  });
});
