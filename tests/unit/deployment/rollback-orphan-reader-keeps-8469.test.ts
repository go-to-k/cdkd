import { describe, it, expect, vi } from 'vite-plus/test';
import {
  replayRollback,
  type CompletedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import type { ResourceState } from '../../../src/types/state.js';
import { orphanReaders } from '../../../src/deployment/rollback-executor/plan.js';
import { settledReadersWhy } from '../../../src/deployment/rollback-executor/replay-scope.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';
import { awsSdkError } from '../_aws-sdk-error.js';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const KEY = 'AWS::KMS::Key';
const TABLE = 'AWS::Cassandra::Table';
const ROLE = 'AWS::IAM::Role';
const MANAGED = 'AWS::IAM::ManagedPolicy';
const KEY_ID = '1234abcd-12ab-34cd-56ef-1234567890ab';
const TABLE_ID = 'ks|tbl';
const OLD_ROLE = 'App-Role-7b29ef5fc296';
const NEW_ROLE = 'App-Role-gen2-0a1b2c3d4e5f';
const MANAGED_ARN = 'arn:aws:iam::111122223333:policy/App-Managed';
const DOC = { Version: '2012-10-17', Statement: [] };

const rec = (
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  dependencies: string[] = []
): ResourceState => ({
  physicalId,
  resourceType,
  properties,
  attributes: {},
  dependencies,
  provisionedBy: 'sdk',
});

function harness() {
  const calls: string[] = [];
  const warns: string[] = [];
  const provider = {
    create: vi.fn(async (logicalId: string) => {
      calls.push(`create ${logicalId}`);
      return { physicalId: OLD_ROLE, attributes: {} };
    }),
    update: vi.fn(async (logicalId: string, physicalId: string) => {
      calls.push(`update ${logicalId}`);
      return { physicalId, wasReplaced: false };
    }),
    delete: vi.fn(async (logicalId: string, physicalId: string) => {
      calls.push(`delete ${logicalId} ${physicalId}`);
    }),
  };
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn((m: string) => warns.push(String(m))),
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => logger,
  } as unknown as RollbackExecutorContext['logger'];
  const recordEvent = vi.fn();
  const ctx = {
    region: 'us-east-1',
    logger,
    recordEvent,
    providerRegistry: { getProvider: () => provider, getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) },
  } as unknown as RollbackExecutorContext;
  const recording = { onSuperseded: vi.fn(), onSupersededSettled: vi.fn() };
  return { calls, warns, provider, ctx, recordEvent, recording };
}

function createdKeyShape(): { ops: CompletedOperation[]; state: Record<string, ResourceState> } {
  return {
    ops: [
      { logicalId: 'Key', changeType: 'CREATE', resourceType: KEY, physicalId: KEY_ID, provisionedBy: 'sdk' },
      {
        logicalId: 'Tbl',
        changeType: 'UPDATE',
        resourceType: TABLE,
        physicalId: TABLE_ID,
        provisionedBy: 'sdk',
        previousState: rec(TABLE_ID, TABLE, { EncryptionSpecification: { EncryptionType: 'AWS_OWNED_KMS_KEY' } }),
      },
    ] as CompletedOperation[],
    state: {
      Key: rec(KEY_ID, KEY, {}),
      Tbl: rec(
        TABLE_ID,
        TABLE,
        { EncryptionSpecification: { EncryptionType: 'CUSTOMER_MANAGED_KMS_KEY', KmsKeyIdentifier: KEY_ID } },
        ['Key']
      ),
    },
  };
}

describe('a copy an --orphan-ed reader still uses is kept (#8469)', () => {
  it('CREATE delete: an orphaned UPDATE reader keeps the created resource, recorded and warned, no failure', async () => {
    const h = harness();
    const { ops, state } = createdKeyShape();
    const result = await replayRollback(ops, state, 'S', h.ctx, { orphanLogicalIds: new Set(['Tbl']) });
    expect(h.calls).toEqual([]);
    expect(state['Key']?.physicalId).toBe(KEY_ID);
    expect(state['Tbl']?.properties['EncryptionSpecification']).toMatchObject({ KmsKeyIdentifier: KEY_ID });
    expect(result.failures).toBe(0);
    expect(result.warnings).toBeGreaterThanOrEqual(1);
    const warned = h.warns.join('\n');
    expect(warned).toMatch(/keeping created Key .*Tbl, left at the failed deploy's configuration by --orphan, still uses it/);
    expect(warned).not.toMatch(/re-running/);
    expect(h.recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        logicalId: 'Key',
        eventType: 'ROLLBACK_RESOURCE_SUCCEEDED',
        reason: expect.stringMatching(/left at the failed deploy's configuration by --orphan still uses it/),
      })
    );
  });

  it('control: without --orphan the reader reverts and the created resource is deleted', async () => {
    const h = harness();
    const { ops, state } = createdKeyShape();
    const result = await replayRollback(ops, state, 'S', h.ctx, {});
    expect(h.calls).toEqual(['update Tbl', `delete Key ${KEY_ID}`]);
    expect(state['Key']).toBeUndefined();
    expect(result.failures).toBe(0);
    expect(result.warnings).toBe(0);
  });

  it('control: an orphaned reader whose record names nothing created leaves the delete alone', async () => {
    const h = harness();
    const { ops, state } = createdKeyShape();
    state['Tbl'] = { ...state['Tbl']!, dependencies: [] };
    const result = await replayRollback(ops, state, 'S', h.ctx, { orphanLogicalIds: new Set(['Tbl']) });
    expect(h.calls).toEqual([`delete Key ${KEY_ID}`]);
    expect(state['Key']).toBeUndefined();
    expect(result.warnings).toBe(0);
  });

  it('CREATE delete: an orphaned CREATE reader (left in AWS, dropped from state) keeps the resource it uses', async () => {
    const h = harness();
    const ops = [
      { logicalId: 'Key', changeType: 'CREATE', resourceType: KEY, physicalId: KEY_ID, provisionedBy: 'sdk' },
      { logicalId: 'Tbl2', changeType: 'CREATE', resourceType: TABLE, physicalId: 'ks|tbl2', provisionedBy: 'sdk' },
    ] as CompletedOperation[];
    const state = {
      Key: rec(KEY_ID, KEY, {}),
      Tbl2: rec('ks|tbl2', TABLE, { KmsKeyIdentifier: KEY_ID }, ['Key']),
    };
    const result = await replayRollback(ops, state, 'S', h.ctx, { orphanLogicalIds: new Set(['Tbl2']) });
    expect(h.calls).toEqual([]);
    expect(state['Tbl2' as keyof typeof state]).toBeUndefined();
    expect(state['Key']?.physicalId).toBe(KEY_ID);
    expect(result.failures).toBe(0);
    expect(result.warnings).toBeGreaterThanOrEqual(1);
    expect(h.warns.join('\n')).toMatch(/keeping created Key .*Tbl2, left at the failed deploy's configuration by --orphan/);
  });

  function roleShape(retained: boolean): { ops: CompletedOperation[]; state: Record<string, ResourceState> } {
    return {
      ops: [
        {
          logicalId: 'Role',
          changeType: 'UPDATE',
          resourceType: ROLE,
          provisionedBy: 'sdk',
          physicalId: NEW_ROLE,
          previousState: rec(OLD_ROLE, ROLE, { AssumeRolePolicyDocument: DOC }),
          oldResourceRetained: retained,
        },
        {
          logicalId: 'Managed',
          changeType: 'UPDATE',
          resourceType: MANAGED,
          provisionedBy: 'sdk',
          physicalId: MANAGED_ARN,
          previousState: rec(MANAGED_ARN, MANAGED, { PolicyDocument: DOC, Roles: [OLD_ROLE] }, ['Role']),
        },
      ] as CompletedOperation[],
      state: {
        Role: rec(NEW_ROLE, ROLE, { AssumeRolePolicyDocument: DOC }),
        Managed: rec(MANAGED_ARN, MANAGED, { PolicyDocument: DOC, Roles: [NEW_ROLE] }, ['Role']),
      },
    };
  }

  it('a renamed reversal whose only reader is orphaned (run as one step) keeps the new copy, as superseded', async () => {
    const h = harness();
    const { ops, state } = roleShape(false);
    const result = await replayRollback(ops, state, 'S', h.ctx, {
      orphanLogicalIds: new Set(['Managed']),
      ...h.recording,
    });
    expect(h.calls).toEqual(['create Role']);
    expect(state['Role']?.physicalId).toBe(OLD_ROLE);
    expect(h.recording.onSuperseded).toHaveBeenCalledWith(
      expect.objectContaining({ logicalId: 'Role', state: expect.objectContaining({ physicalId: NEW_ROLE }) })
    );
    expect(h.recording.onSupersededSettled).not.toHaveBeenCalled();
    expect(result.failures).toBe(0);
    expect(result.warnings).toBeGreaterThanOrEqual(1);
  });

  it('control: the same reversal without --orphan reverts the reader and deletes the new copy', async () => {
    const h = harness();
    const { ops, state } = roleShape(false);
    const result = await replayRollback(ops, state, 'S', h.ctx, h.recording);
    expect(h.calls).toEqual(['create Role', 'update Managed', `delete Role ${NEW_ROLE}`]);
    expect(result.failures).toBe(0);
    expect(result.warnings).toBe(0);
  });

  it("a split reversal's deferred delete keeps the new copy an orphaned reader uses, as superseded", async () => {
    const h = harness();
    const { ops, state } = roleShape(false);
    // The second, reverting reader pulls the re-create ahead, deferring the new copy's delete to
    // `delete-new`.
    ops.push({
      logicalId: 'Managed2',
      changeType: 'UPDATE',
      resourceType: MANAGED,
      provisionedBy: 'sdk',
      physicalId: `${MANAGED_ARN}2`,
      previousState: rec(`${MANAGED_ARN}2`, MANAGED, { PolicyDocument: DOC, Roles: [OLD_ROLE] }, ['Role']),
    } as CompletedOperation);
    state['Managed2'] = rec(`${MANAGED_ARN}2`, MANAGED, { PolicyDocument: DOC, Roles: [NEW_ROLE] }, ['Role']);
    const result = await replayRollback(ops, state, 'S', h.ctx, {
      orphanLogicalIds: new Set(['Managed']),
      ...h.recording,
    });
    expect(h.calls).toEqual(['create Role', 'update Managed2']);
    expect(h.recording.onSuperseded).toHaveBeenCalledWith(
      expect.objectContaining({ logicalId: 'Role', state: expect.objectContaining({ physicalId: NEW_ROLE }) })
    );
    expect(h.recording.onSupersededSettled).not.toHaveBeenCalled();
    expect(result.failures).toBe(0);
    expect(h.warns.join('\n')).toMatch(/was not deleted: Managed, left at the failed deploy's configuration by --orphan, still uses it/);
  });

  it('re-adopt of a retained old copy keeps the new copy an orphaned reader uses, as superseded', async () => {
    const h = harness();
    const { ops, state } = roleShape(true);
    const result = await replayRollback(ops, state, 'S', h.ctx, {
      orphanLogicalIds: new Set(['Managed']),
      ...h.recording,
    });
    expect(h.calls.filter((c) => c.startsWith('delete'))).toEqual([]);
    expect(state['Role']?.physicalId).toBe(OLD_ROLE);
    expect(h.recording.onSuperseded).toHaveBeenCalledWith(
      expect.objectContaining({ logicalId: 'Role', state: expect.objectContaining({ physicalId: NEW_ROLE }) })
    );
    expect(result.failures).toBe(0);
    expect(h.warns.join('\n')).toMatch(/keeping its new resource .*Managed, left at the failed deploy's configuration by --orphan/);
  });

  for (const [route, retained, split] of [
    ['one-step', false, false],
    ['split', false, true],
    ['re-adopt', true, false],
  ] as const) {
    for (const readable of [true, false]) {
      it(`${route}: a kept bucket is ${readable ? 'recorded with its generation' : 'left to the user when its generation is unreadable'}`, async () => {
        const h = harness();
        const BUCKET = 'AWS::S3::Bucket';
        Object.assign(h.provider, {
          replacedSurvivorIdentity: async (id: string) =>
            id === NEW_ROLE && !readable ? { kind: 'unknown' } : { kind: 'owned', identity: `gen-${id}` },
        });
        const shape = roleShape(retained);
        if (split) {
          const id = `${MANAGED_ARN}2`;
          shape.ops.push({
            ...shape.ops.find((op) => op.logicalId === 'Managed')!,
            logicalId: 'Managed2',
            physicalId: id,
            previousState: rec(id, MANAGED, { PolicyDocument: DOC, Roles: [OLD_ROLE] }, ['Role']),
          });
          shape.state['Managed2'] = rec(id, MANAGED, { PolicyDocument: DOC, Roles: [NEW_ROLE] }, ['Role']);
        }
        const { ops, state } = JSON.parse(JSON.stringify(shape).replaceAll(`"${ROLE}"`, `"${BUCKET}"`)) as typeof shape;
        const result = await replayRollback(ops, state, 'S', h.ctx, {
          orphanLogicalIds: new Set(['Managed']),
          ...h.recording,
        });
        expect(h.calls.filter((c) => c.startsWith('delete'))).toEqual([]);
        expect(state['Role']?.physicalId).toBe(OLD_ROLE);
        expect(result.failures).toBe(0);
        expect(
          h.recording.onSuperseded.mock.calls.map(([e]) => [e.state.physicalId, e.identity])
        ).toEqual(expect.arrayContaining(readable ? [[NEW_ROLE, `gen-${NEW_ROLE}`]] : []));
        if (!readable) expect(h.recording.onSuperseded).not.toHaveBeenCalled();
        const manual = /state does not track it: delete it manually once nothing uses it/;
        if (readable) expect(h.warns.join('\n')).not.toMatch(manual);
        else {
          expect(h.warns.join('\n')).toMatch(manual);
          expect(h.recordEvent).toHaveBeenCalledWith(
            expect.objectContaining({
              logicalId: 'Role',
              physicalId: NEW_ROLE,
              reason: expect.stringMatching(manual),
            })
          );
        }
      });
    }
  }

  it('re-adopt with no superseded writer refuses, naming the flags rather than a re-run that reverts', async () => {
    const h = harness();
    const { ops, state } = roleShape(true);
    const result = await replayRollback(ops, state, 'S', h.ctx, { orphanLogicalIds: new Set(['Managed']) });
    expect(h.calls.filter((c) => c.startsWith('delete'))).toEqual([]);
    expect(state['Role']?.physicalId).toBe(NEW_ROLE);
    expect(result.failures).toBe(1);
    const warned = h.warns.join('\n');
    expect(warned).toMatch(/Managed was left in place by --orphan, which a re-run keeps doing/);
    expect(warned).toMatch(/re-run with --orphan for Role too/);
    expect(warned).not.toMatch(/without --orphan/);
    expect(warned).not.toMatch(/reverts it first/);
  });

  it('control: the re-adopt without --orphan reverts the reader and deletes the new copy', async () => {
    const h = harness();
    const { ops, state } = roleShape(true);
    const result = await replayRollback(ops, state, 'S', h.ctx, h.recording);
    expect(h.calls).toContain(`delete Role ${NEW_ROLE}`);
    expect(h.calls).toContain('update Managed');
    expect(result.failures).toBe(0);
  });

  it('a new copy holding a NoEcho mask is kept as superseded, as state holds it', async () => {
    const h = harness();
    const { ops, state } = roleShape(false);
    state['Role'] = { ...state['Role']!, noEchoLeaves: [['Secret']] } as ResourceState;
    const loaded = structuredClone(state['Role']);
    const result = await replayRollback(ops, state, 'S', h.ctx, {
      orphanLogicalIds: new Set(['Managed']),
      ...h.recording,
    });
    expect(h.calls).toEqual(['create Role']);
    expect(h.recording.onSuperseded).toHaveBeenCalledWith(
      expect.objectContaining({ logicalId: 'Role', state: loaded })
    );
    expect(result.failures).toBe(0);
  });

  for (const [name, mutate] of [
    ['a delete-first reversal', (_st: Record<string, ResourceState>, ops: CompletedOperation[]) => {
      ops[0] = { ...ops[0]!, oldDeletedBeforeCreate: true } as CompletedOperation;
    }],
  ] as const) {
    it(`${name}: the reversal refuses instead of deleting the copy an orphaned reader uses`, async () => {
      const h = harness();
      const { ops, state } = roleShape(false);
      (mutate as (st: Record<string, ResourceState>, ops: CompletedOperation[]) => void)(state, ops);
      const result = await replayRollback(ops, state, 'S', h.ctx, {
        orphanLogicalIds: new Set(['Managed']),
        ...h.recording,
      });
      expect(h.calls.filter((c) => c.startsWith('delete') || c.startsWith('create'))).toEqual([]);
      expect(state['Role']?.physicalId).toBe(NEW_ROLE);
      expect(result.failures).toBe(1);
      expect(h.warns.join('\n')).toMatch(/Not reversing the replacement of Role: Managed, left at the failed deploy's configuration by --orphan/);
      expect(h.warns.join('\n')).toMatch(/re-run with --orphan for Role too to keep its new resource/);
      expect(h.warns.join('\n')).not.toMatch(/without --orphan/);
    });
  }

  it('control: a delete-first reversal without --orphan deletes the new copy first', async () => {
    const h = harness();
    const { ops, state } = roleShape(false);
    ops[0] = { ...ops[0]!, oldDeletedBeforeCreate: true } as CompletedOperation;
    await replayRollback(ops, state, 'S', h.ctx, h.recording);
    expect(h.calls[0]).toBe(`delete Role ${NEW_ROLE}`);
  });

  it('a reader orphaned in a newer journal segment keeps the copy an older segment created', async () => {
    const h = harness();
    const { ops, state } = createdKeyShape();
    const [keyCreate, tblUpdate] = ops as [CompletedOperation, CompletedOperation];
    // Must be read before the newer segment's replay.
    const orphanedReaders = orphanReaders(
      [{ operations: [keyCreate] }, { operations: [tblUpdate] }],
      state,
      new Set(['Tbl'])
    );
    const orphanLogicalIds = new Set(['Tbl']);
    await replayRollback([tblUpdate], state, 'S', h.ctx, { orphanLogicalIds, orphanedReaders });
    const older = await replayRollback([keyCreate], state, 'S', h.ctx, { orphanLogicalIds, orphanedReaders });
    expect(h.calls).toEqual([]);
    expect(state['Key']?.physicalId).toBe(KEY_ID);
    expect(older.warnings).toBe(1);
  });

  it('a failed update left out by --orphan keeps the copy its attempt names (#9068)', () => {
    const { ops, state } = createdKeyShape();
    const [keyCreate, tblUpdate] = ops as [CompletedOperation, CompletedOperation];
    state['Tbl'] = tblUpdate.previousState!;
    const { properties: _forward, ...update } = tblUpdate;
    const failed = { ...update, attemptedProperties: { V: 2, KmsKeyIdentifier: KEY_ID } };
    const segments = [{ operations: [keyCreate], failedOperations: [failed] }];
    expect(orphanReaders(segments, state, new Set(['Tbl'])).get('Tbl')).toEqual(new Set(['Key']));
    expect(orphanReaders(segments, state, new Set()).size).toBe(0);

    // Named by another of its ids: an ARN where the physical id is a URL, say.
    const arn = 'arn:aws:kms:us-east-1:123456789012:key/other-spelling';
    const byArn = { ...failed, attemptedProperties: { V: 2, KmsKeyIdentifier: arn } };
    const named = (resources: typeof state): unknown =>
      orphanReaders([{ operations: [keyCreate], failedOperations: [byArn] }], resources, new Set(['Tbl'])).get('Tbl');
    const withArn = { ...state, Key: { ...state['Key']!, attributes: { Arn: arn, Enabled: 'V' } } };
    expect(named(withArn)).toEqual(new Set(['Key']));
    expect(named(state)).toEqual(new Set());
    const byName = { ...failed, attemptedProperties: { Queue: 'Orders', Vpc: 'vpc-1' } };
    const attributes = { QueueName: 'Orders', VpcId: 'vpc-1' };
    const vpc = { ...state['Tbl']!, physicalId: 'vpc-1' };
    const readers = (props: Record<string, unknown>): unknown =>
      orphanReaders(
        [{ operations: [keyCreate], failedOperations: [{ ...byName, attemptedProperties: props }] }],
        { ...state, Key: { ...state['Key']!, attributes }, Vpc: vpc },
        new Set(['Tbl'])
      ).get('Tbl');
    expect(readers({ Queue: 'Orders' })).toEqual(new Set(['Key']));
    // A bare name another resource shares still counts.
    expect(
      orphanReaders(
        [{ operations: [keyCreate], failedOperations: [{ ...byName, attemptedProperties: { Queue: 'Orders' } }] }],
        { ...state, Key: { ...state['Key']!, attributes }, Fn: { ...vpc, physicalId: 'Orders' } },
        new Set(['Tbl'])
      ).get('Tbl')
    ).toEqual(new Set(['Key']));
    // The reader's own name, which it had before the deploy.
    const ownName = {
      ...byName,
      previousState: { ...byName.previousState!, properties: { TableName: 'Orders' } },
      attemptedProperties: { TableName: 'Orders' },
    };
    expect(
      orphanReaders(
        [{ operations: [keyCreate], failedOperations: [ownName] }],
        { ...state, Key: { ...state['Key']!, attributes } },
        new Set(['Tbl'])
      ).get('Tbl')
    ).toEqual(new Set());
    // Another resource's id, which this one only sits in.
    expect(readers({ Vpc: 'vpc-1' })).toEqual(new Set());
  });

  it('a reader whose revert failed beside an orphaned one: the refusal names the next deploy, not a re-run that deletes', async () => {
    const h = harness();
    const { ops, state } = createdKeyShape();
    ops.push({
      logicalId: 'Tbl3',
      changeType: 'UPDATE',
      resourceType: TABLE,
      physicalId: 'ks|tbl3',
      provisionedBy: 'sdk',
      previousState: rec('ks|tbl3', TABLE, { V: 1 }),
    } as CompletedOperation);
    state['Tbl3'] = rec('ks|tbl3', TABLE, { V: 2, KmsKeyIdentifier: KEY_ID }, ['Key']);
    h.provider.update.mockImplementation(async (logicalId: string, physicalId: string) => {
      throw new ProvisioningError(`Failed to update ${logicalId}`, TABLE, logicalId, physicalId, Object.assign(new Error('Rate exceeded'), { name: 'LimitExceededException' }));
    });
    const result = await replayRollback(ops, state, 'S', h.ctx, { orphanLogicalIds: new Set(['Tbl']) });
    expect(h.calls.filter((c) => c.startsWith('delete'))).toEqual([]);
    expect(result.failures).toBe(2);
    const warned = h.warns.join('\n');
    expect(warned).toMatch(/Not deleting created Key yet: Tbl3 did not revert.*reverts that resource first, but Tbl, left at the failed deploy's configuration by --orphan, still uses it: the next .cdkd deploy. decides/);
    expect(warned).not.toMatch(/then deletes it/);
  });

  it('the settled clause names every kind of settled reader, and never a re-run', () => {
    const why = (settled: string[], orphaned: string[], lost: string[]) =>
      settledReadersWhy({ blocking: [], settled, settledOrphaned: orphaned, settledLost: lost });
    expect(why(['A'], ['A'], [])).toBe("left at the failed deploy's configuration by --orphan");
    expect(why(['A', 'B'], ['A'], [])).toBe("left in place by --orphan or left as a later attempt's");
    expect(why(['A', 'B', 'C'], ['A'], ['C'])).toBe(
      "left in place by --orphan or left as a later attempt's or naming a copy lost before this deploy"
    );
    expect(why(['B'], [], [])).toBe("left as a later attempt's");
  });

  it('the name-collision route never deletes the new copy first under an orphaned reader', async () => {
    const h = harness();
    h.provider.create.mockRejectedValue(awsSdkError("Resource of type 'AWS::S3::Bucket' already exists."));
    const bucket = (id: string, props: Record<string, unknown>, deps: string[] = []) =>
      rec(id, 'AWS::S3::Bucket', { BucketName: 'b', ...props }, deps);
    const ops = [
      { logicalId: 'B', changeType: 'UPDATE', resourceType: 'AWS::S3::Bucket', physicalId: 'new-b', provisionedBy: 'sdk', previousState: bucket('old-b', { a: 1 }) },
      { logicalId: 'Reader', changeType: 'UPDATE', resourceType: MANAGED, physicalId: MANAGED_ARN, provisionedBy: 'sdk', previousState: rec(MANAGED_ARN, MANAGED, { V: 1 }) },
    ] as CompletedOperation[];
    const state = {
      B: bucket('new-b', {}),
      Reader: rec(MANAGED_ARN, MANAGED, { V: 2 }, ['B']),
    };
    const result = await replayRollback(ops, state, 'S', h.ctx, {
      orphanLogicalIds: new Set(['Reader']),
      ...h.recording,
    });
    expect(h.provider.create).toHaveBeenCalled();
    expect(h.provider.delete).not.toHaveBeenCalled();
    expect(state['B'].physicalId).toBe('new-b');
    expect(result.failures).toBe(1);
    expect(h.warns.join('\n')).toMatch(/Not reversing the replacement of B: Reader, left at the failed deploy's configuration by --orphan/);
  });

  it('a re-adopt held by a failed reader and an orphaned one names the re-run for the failed one only', async () => {
    const h = harness();
    const { ops, state } = roleShape(true);
    ops.push({
      logicalId: 'Managed2',
      changeType: 'UPDATE',
      resourceType: MANAGED,
      provisionedBy: 'sdk',
      physicalId: `${MANAGED_ARN}2`,
      previousState: rec(`${MANAGED_ARN}2`, MANAGED, { PolicyDocument: DOC, Roles: [OLD_ROLE] }, ['Role']),
    } as CompletedOperation);
    state['Managed2'] = rec(`${MANAGED_ARN}2`, MANAGED, { PolicyDocument: DOC, Roles: [NEW_ROLE] }, ['Role']);
    h.provider.update.mockImplementation(async (logicalId: string, physicalId: string) => {
      throw new ProvisioningError(`Failed to update ${logicalId}`, MANAGED, logicalId, physicalId, Object.assign(new Error('Rate exceeded'), { name: 'LimitExceededException' }));
    });
    await replayRollback(ops, state, 'S', h.ctx, { orphanLogicalIds: new Set(['Managed']) });
    expect(h.calls.filter((c) => c.startsWith('delete'))).toEqual([]);
    expect(h.warns.join('\n')).toMatch(/reverts Managed2 first, but Managed was left in place by --orphan/);
  });

  it('the one-step keep is saved right after it is recorded as superseded', async () => {
    const h = harness();
    const { ops, state } = roleShape(false);
    const afterOp = vi.fn(async (_logicalId: string) => undefined);
    await replayRollback(ops, state, 'S', h.ctx, { orphanLogicalIds: new Set(['Managed']), afterOp, ...h.recording });
    const recorded = h.recording.onSuperseded.mock.invocationCallOrder[0]!;
    const savedAfter = afterOp.mock.calls
      .map((c, i) => [c[0], afterOp.mock.invocationCallOrder[i]!] as const)
      .filter(([id, order]) => id === 'Role' && order > recorded);
    expect(savedAfter.length).toBeGreaterThanOrEqual(1);
  });
});
