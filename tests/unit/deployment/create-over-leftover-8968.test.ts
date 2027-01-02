import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { rollbackJournalFake } from '../_rollback-journal-fake.js';

/**
 * go-to-k/cdkd#8968: an interrupted create's leftover can be what AWS refuses the next create for.
 * The refused create deletes it, when it is provably this logical id's own, and creates once more.
 */
vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});

import { createOverOwnLeftover, deleteDroppedCustomLeftovers, LeftoverRun } from '../../../src/deployment/deploy-engine/create-over-leftover.js';
import { isRefusedBeforeApplying } from '../../../src/deployment/prior-attempt-scope.js';
import { guardedReplacementCreate } from '../../../src/deployment/deploy-engine/create.js';
import { writeRollbackJournalSegment } from '../../../src/deployment/deploy-engine/rollback/journal-write.js';
import { ResourceDeadlineStoppedError, withResourceDeadline } from '../../../src/deployment/resource-deadline.js';
import { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import { InterruptedError, type DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { markAuxiliaryFailure, markCreatedBeforeFailure } from '../../../src/provisioning/auxiliary-failure.js';
import { markNonRetryable } from '../../../src/deployment/retryable-errors.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';
import type { RollbackJournal } from '../../../src/types/rollback-journal.js';

const TYPE = 'AWS::EC2::VPCEndpoint';
const LEFT = 'vpce-0aaaaaaaaaaaaaaaa';
const REGION = 'us-east-1';

const awsError = (name = 'InvalidParameter', status = 400): Error =>
  Object.assign(new Error('private-dns-enabled cannot be set'), {
    name,
    $fault: 'client',
    $metadata: { httpStatusCode: status },
  });
const refusal = (cause: Error = awsError()): ProvisioningError =>
  new ProvisioningError('Failed to create VPC endpoint Vpce', TYPE, 'Vpce', undefined, cause);

const failedCreate = (extra: Record<string, unknown> = {}) => ({
  logicalId: 'Vpce',
  changeType: 'CREATE',
  resourceType: TYPE,
  physicalId: LEFT,
  provisionedBy: 'sdk',
  physicalIdRecoveredFromError: true,
  attemptedProperties: {},
  ...extra,
});

const calls: string[] = [];
const del = vi.fn(async (_l: string, id: string, ..._rest: unknown[]) => {
  calls.push(`delete ${id}`);
});

function engineWith(
  opts: {
    failed?: unknown[];
    own?: Record<string, unknown>;
    other?: Record<string, unknown>;
    unreadable?: boolean;
    interrupted?: boolean;
    orphans?: unknown[];
  } = {}
) {
  const loadRollbackJournal = vi.fn(async () => {
    calls.push('journal');
    return { segments: [{ operations: [], failedOperations: opts.failed ?? [failedCreate()] }] };
  });
  const state = (resources: Record<string, unknown>) => ({ state: { resources, outputs: {} } });
  const stateBackend = {
    loadRollbackJournal,
    listStacks: vi.fn(async () => [
      { stackName: 'App', region: REGION },
      { stackName: 'Other', region: REGION },
    ]),
    getState: vi.fn(async (name: string) => {
      if (opts.unreadable) throw new Error('denied');
      return state(name === 'Other' ? (opts.other ?? {}) : {});
    }),
  };
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => logger };
  const deps = {
    logger,
    options: {},
    stackRegion: REGION,
    stateBackend,
    providerRegistry: {
      getProviderFor: () => ({ provider: { delete: del }, provisionedBy: 'sdk' }),
    },
    noEchoRun: () => undefined,
    secretsRun: () => ({ perResourceSecrets: new Map(), perResourceTemplateProps: new Map(), previousGenerationIds: new Set() }),
    recordedImports: () => [],
    recordedOutputReads: () => [],
    crossStackReadKeyNormalizer: () => undefined,
    interrupted: () => opts.interrupted === true,
    recordEvent: vi.fn(),
  };
  const engine = {
    interrupted: opts.interrupted === true,
    logger,
    leftoverRun: new LeftoverRun({
      resources: opts.own ?? {},
      outputs: {},
      orphans: opts.orphans,
    } as never),
    rollbackDeps: () => deps,
  } as unknown as DeployEngine;
  return { engine, loadRollbackJournal, logger };
}

const input = { logicalId: 'Vpce', resourceType: TYPE, stackName: 'App' };

function refusedOnce(error: unknown = refusal()) {
  let n = 0;
  return vi.fn(async () => {
    calls.push('create');
    if (n++ === 0) throw error;
    return 'made';
  });
}

beforeEach(() => {
  calls.length = 0;
  del.mockClear();
});

describe('createOverOwnLeftover (go-to-k/cdkd#8968)', () => {
  it('deletes the leftover a refused create meets, then creates once more', async () => {
    const { engine } = engineWith();
    await expect(createOverOwnLeftover(engine, input, refusedOnce())).resolves.toBe('made');
    expect(calls).toEqual(['create', 'journal', `delete ${LEFT}`, 'create']);
  });

  it('reads nothing when the create is not refused', async () => {
    const { engine } = engineWith();
    await createOverOwnLeftover(engine, input, async () => 'made');
    expect(calls).toEqual([]);
  });

  it('surfaces the second refusal and does not loop', async () => {
    const { engine } = engineWith();
    const second = refusal(awsError('Second'));
    const create = vi.fn().mockRejectedValueOnce(refusal()).mockRejectedValue(second);
    await expect(createOverOwnLeftover(engine, input, create)).rejects.toBe(second);
    expect(create).toHaveBeenCalledTimes(2);
    expect(del).toHaveBeenCalledOnce();
  });

  const tracked = { resourceType: TYPE, physicalId: LEFT, properties: {} };
  it.each<[string, Parameters<typeof engineWith>[0]]>([
    ['the journal names no leftover', { failed: [] }],
    ['the leftover is another logical id’s', { failed: [failedCreate({ logicalId: 'Twin' })] }],
    ['the id came from no proven create', { failed: [failedCreate({ physicalIdRecoveredFromError: false })] }],
    ['the leftover is kept by policy', { failed: [failedCreate({ deletionPolicy: 'Retain' })] }],
    ['a snapshot policy applies', { failed: [failedCreate({ deletionPolicy: 'Snapshot' })] }],
    ['a Cloud Control id is not proof', { failed: [failedCreate({ provisionedBy: 'cc-api' })] }],
    ['this stack records it', { own: { Adopted: tracked } }],
    ['another stack records it', { other: { Theirs: tracked } }],
    ['another stack cannot be read', { unreadable: true }],
    ['the deploy is stopping', { interrupted: true }],
  ])('deletes nothing and keeps the refusal when %s', async (_why, opts) => {
    const { engine } = engineWith(opts);
    const error = refusal();
    const create = refusedOnce(error);
    await expect(createOverOwnLeftover(engine, input, create)).rejects.toBe(error);
    expect(create).toHaveBeenCalledOnce();
    expect(del).not.toHaveBeenCalled();
  });

  it('deletes nothing when only a record this deploy wrote holds it', async () => {
    const { engine } = engineWith();
    Object.assign(engine, { deployStateResources: { Adopted: tracked } });
    await expect(createOverOwnLeftover(engine, input, refusedOnce())).rejects.toThrow('Failed to create');
    expect(del).not.toHaveBeenCalled();
  });

  it.each([
    ['at the start', 'alias/app', false],
    ['since the start', 'alias/app', true],
  ])('keeps a leftover key when a record names one by an alias %s', async (_when, physicalId, live) => {
    const type = 'AWS::KMS::Key';
    const records = { Other: { resourceType: type, physicalId, properties: {} } };
    const key = failedCreate({ resourceType: type, physicalId: '1234abcd-12ab-34cd-56ef-1234567890ab' });
    const { engine } = engineWith({ failed: [key], own: live ? {} : records });
    if (live) Object.assign(engine, { deployStateResources: records });
    const refused = new ProvisioningError('Failed to create key', type, 'Vpce', undefined, awsError());
    await expect(
      createOverOwnLeftover(engine, { ...input, resourceType: type }, refusedOnce(refused))
    ).rejects.toBe(refused);
    expect(del).not.toHaveBeenCalled();
  });

  it('deletes a leftover key when no record names one by an alias', async () => {
    const type = 'AWS::KMS::Key';
    const key = failedCreate({ resourceType: type, physicalId: '1234abcd-12ab-34cd-56ef-1234567890ab' });
    const { engine } = engineWith({ failed: [key] });
    const refused = new ProvisioningError('Failed to create key', type, 'Vpce', undefined, awsError());
    await createOverOwnLeftover(engine, { ...input, resourceType: type }, refusedOnce(refused));
    expect(del).toHaveBeenCalledOnce();
  });

  it('reports the expired deadline, not the refusal', async () => {
    const { engine } = engineWith({ failed: [] });
    let settled: unknown;
    const run = withResourceDeadline(
      async () => {
        settled = await createOverOwnLeftover(engine, input, async () => {
          await new Promise((resolve) => setTimeout(resolve, 40));
          throw refusal();
        }).catch((error: unknown) => error);
      },
      { warnAfterMs: 1, timeoutMs: 20, onTimeout: () => new Error('deadline fired') }
    );
    await run.catch(() => undefined);
    await vi.waitFor(() => expect(settled).toBeInstanceOf(ResourceDeadlineStoppedError));
  });

  it('covers the create of a replacement, leaving the resource it replaces', async () => {
    const own = { Vpce: { resourceType: TYPE, physicalId: 'vpce-0old', properties: {} } };
    const { engine } = engineWith({ own, failed: [failedCreate({ replacedPhysicalId: 'vpce-0old' })] });
    const withRun = Object.assign(engine, {
      deployStateResources: own,
      replacementRun: {
        noteAbandonedCreate: (_id: string, create: () => Promise<unknown>) => create(),
      },
    }) as unknown as DeployEngine;
    const made = await guardedReplacementCreate(
      withRun,
      { ...input, createdVia: 'sdk', resolvedProps: {} },
      refusedOnce()
    );
    expect(made).toBe('made');
    expect(calls.filter((c) => c !== 'journal')).toEqual(['create', `delete ${LEFT}`, 'create']);
  });

  it('keeps the entry a rollback re-creates the already deleted old resource from', async () => {
    const { engine } = engineWith({
      failed: [failedCreate({ replacedPhysicalId: 'vpce-0old', replacedResourceDeleted: true })],
    });
    await expect(createOverOwnLeftover(engine, input, refusedOnce())).rejects.toThrow();
    expect(del).not.toHaveBeenCalled();
  });

  it('reports the Ctrl-C, not the refusal, when it comes while the journal is read', async () => {
    const { engine, loadRollbackJournal } = engineWith({ failed: [] });
    loadRollbackJournal.mockImplementation(async () => {
      Object.assign(engine, { interrupted: true, userInterrupted: true });
      return { segments: [] };
    });
    await expect(createOverOwnLeftover(engine, input, refusedOnce())).rejects.toThrow(
      InterruptedError
    );
  });

  it('keeps a leftover whose id is a name', async () => {
    const type = 'AWS::SQS::Queue';
    const { engine } = engineWith({ failed: [failedCreate({ resourceType: type, physicalId: 'q' })] });
    const error = refusal();
    await expect(
      createOverOwnLeftover(engine, { ...input, resourceType: type }, refusedOnce(error))
    ).rejects.toBe(error);
    expect(del).not.toHaveBeenCalled();
  });

  it.each<[string, unknown]>([
    ['a server error, which may have created it', refusal(awsError('InternalError', 500))],
    ['a missing permission', refusal(awsError('AccessDenied', 403))],
    ['a throttle', refusal(awsError('ThrottlingException', 400))],
    ['an error AWS did not write', new Error('local')],
    [
      'credentials that could not be read, so nothing was sent',
      refusal(Object.assign(new Error('no credentials'), { name: 'CredentialsProviderError' })),
    ],
    ['a failed step after the create', markAuxiliaryFailure(refusal(), 'Vpce')],
    ['a failure a second send cannot pass', markNonRetryable(refusal())],
    [
      'a create that made its resource',
      markCreatedBeforeFailure(refusal(), 'Vpce', TYPE, 'vpce-0bbbbbbbbbbbbbbbb'),
    ],
  ])('does not look for a leftover after %s', async (_why, error) => {
    const { engine } = engineWith();
    await expect(createOverOwnLeftover(engine, input, refusedOnce(error))).rejects.toBe(error);
    expect(calls).toEqual(['create']);
  });

  describe('of a type with a name for its id (go-to-k/cdkd#9977)', () => {
    const DB = 'AWS::RDS::DBInstance';
    const db = { ...input, resourceType: DB };
    const left = (extra: Record<string, unknown> = {}) =>
      failedCreate({ resourceType: DB, physicalId: 'my-db', createdResourceIdentity: 'db-A', ...extra });
    const dbEngine = (failed: unknown[], live: string) => {
      const { engine } = engineWith({ failed });
      const provider = { delete: del, resourceIdentity: vi.fn(async () => live) };
      const registry = engine.rollbackDeps().providerRegistry as unknown as Record<string, unknown>;
      registry['getProviderFor'] = () => ({ provider, provisionedBy: 'sdk' });
      registry['getProvider'] = () => provider;
      return engine;
    };

    it('deletes the leftover when AWS still holds the journaled identity', async () => {
      await expect(
        createOverOwnLeftover(dbEngine([left()], 'db-A'), db, refusedOnce())
      ).resolves.toBe('made');
      expect(calls).toEqual(['create', 'journal', 'delete my-db', 'create']);
    });

    it.each<[string, unknown, string]>([
      ['the name now holds another resource', left(), 'db-B'],
      ['no identity was journaled', left({ createdResourceIdentity: undefined }), 'db-A'],
      ['a snapshot policy applies', left({ deletionPolicy: 'Snapshot' }), 'db-A'],
    ])('deletes nothing when %s', async (_why, op, live) => {
      const error = refusal();
      await expect(
        createOverOwnLeftover(dbEngine([op], live), db, refusedOnce(error))
      ).rejects.toBe(error);
      expect(calls).toEqual(['create', 'journal']);
    });
  });

  describe('of a NAT gateway, whose create AWS accepts and fails later (go-to-k/cdkd#9977)', () => {
    const NAT = 'AWS::EC2::NatGateway';
    const LEFT_NAT = 'nat-0aaaaaaaaaaaaaaaa';
    const nat = { ...input, resourceType: NAT };
    const left = failedCreate({ resourceType: NAT, physicalId: LEFT_NAT });
    const natEngine = (atStart: unknown[] | undefined, opts: Parameters<typeof engineWith>[0] = {}) => {
      const made = engineWith(opts);
      Object.assign(made.engine, {
        replacementRun: {
          customNoEchoValues: new Map(),
          oldDeletedBeforeCreate: new Set(),
          ccCreateSegments:
            atStart === undefined ? undefined : [{ operations: [], failedOperations: atStart }],
        },
      });
      return made;
    };
    const create = async (): Promise<string> => {
      calls.push('create');
      return 'made';
    };

    it('deletes the leftover before the create, without reading the journal again', async () => {
      const { engine } = natEngine([left]);
      await expect(createOverOwnLeftover(engine, nat, create)).resolves.toBe('made');
      expect(calls).toEqual([`delete ${LEFT_NAT}`, 'create']);
      expect(engine.leftoverRun.cleared).toHaveLength(1);
    });

    it('sends no create over the leftover once a sibling has failed', async () => {
      const { engine } = natEngine([left], { interrupted: true });
      engine.interruptCause = 'sibling-failure';
      const error: unknown = await createOverOwnLeftover(engine, nat, create).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(InterruptedError);
      expect((error as Error).message).toContain('another resource failed');
      // Nothing was sent, so no failed create is journaled for it.
      expect(isRefusedBeforeApplying(error, nat.logicalId)).toBe(true);
      expect(calls).toEqual([]);
    });

    it('still re-creates a resource whose old copy is already deleted', async () => {
      const { engine } = natEngine([left], { interrupted: true });
      engine.replacementRun.oldDeletedBeforeCreate.add('Vpce');
      await expect(createOverOwnLeftover(engine, nat, create)).resolves.toBe('made');
    });

    it('reads nothing when the journal was absent at the start', async () => {
      const { engine } = natEngine(undefined);
      await createOverOwnLeftover(engine, nat, create);
      expect(calls).toEqual(['create']);
    });

    it.each<[string, Record<string, unknown>, Parameters<typeof engineWith>[0]]>([
      ['a policy keeps it', { deletionPolicy: 'Retain' }, {}],
      [
        'another stack records it',
        {},
        { other: { Theirs: { resourceType: NAT, physicalId: LEFT_NAT, properties: {} } } },
      ],
      ['it is another logical id’s', { logicalId: 'Twin' }, {}],
    ])('still creates, deleting nothing, when %s', async (_why, extra, opts) => {
      const { engine } = natEngine([{ ...left, ...extra }], opts);
      await expect(createOverOwnLeftover(engine, nat, create)).resolves.toBe('made');
      expect(calls).toEqual(['create']);
    });
  });

  describe('of a custom resource, whose handler refuses nothing', () => {
    const custom = { ...input, resourceType: 'Custom::Thing' };
    const failedCustom = (extra: Record<string, unknown> = {}) =>
      failedCreate({ resourceType: 'Custom::Thing', physicalId: 'made-1', ...extra });
    const customEngine = (opts: Parameters<typeof engineWith>[0], atStart = opts?.failed) => {
      const made = engineWith(opts);
      Object.assign(made.engine, {
        replacementRun: {
          customNoEchoValues: new Map(),
          ccCreateSegments:
            atStart === undefined ? undefined : [{ operations: [], failedOperations: atStart }],
        },
      });
      return made.engine;
    };
    const create = vi.fn();
    beforeEach(() => {
      create.mockImplementation(async () => {
        calls.push('create');
        return 'made';
      });
    });

    it('sends the Delete before the Create', async () => {
      const engine = customEngine({ failed: [failedCustom()] });
      await expect(createOverOwnLeftover(engine, custom, create)).resolves.toBe('made');
      expect(calls).toEqual(['delete made-1', 'create']);
      expect(engine.leftoverRun.cleared).toHaveLength(1);
    });

    it.each<[string, unknown[] | undefined]>([
      ['no journal', undefined],
      ['no failed create', []],
      ['another logical id’s failed create', [failedCustom({ logicalId: 'Twin' })]],
      ['a failed create of another type', [failedCreate()]],
    ])('reads nothing with %s', async (_why, failed) => {
      const engine = customEngine({ failed: failed ?? [] }, failed);
      await createOverOwnLeftover(engine, custom, create);
      expect(calls).toEqual(['create']);
    });

    const record = { resourceType: 'Custom::Thing', physicalId: 'made-1', properties: {} };
    it.each<[string, Parameters<typeof engineWith>[0]]>([
      ['its own record holds the id', { own: { Vpce: record } }],
      ['the policy keeps it', { failed: [failedCustom({ deletionPolicy: 'Retain' })] }],
      ['the id is not proven', { failed: [failedCustom({ physicalIdRecoveredFromError: false })] }],
    ])('sends no Delete when %s, and still creates', async (_why, opts) => {
      const engine = customEngine({ failed: [failedCustom()], ...opts });
      await expect(createOverOwnLeftover(engine, custom, create)).resolves.toBe('made');
      expect(del).not.toHaveBeenCalled();
      expect(engine.leftoverRun.cleared).toEqual([]);
    });

    it.each<[string, Parameters<typeof engineWith>[0]]>([
      ['another resource of this stack', { own: { Other: record } }],
      ['another stack', { other: { Theirs: record } }],
      ['nobody can tell', { unreadable: true }],
    ])('sends the Delete although the id is also %s’s: only its own handler gets it', async (_who, opts) => {
      const engine = customEngine({ failed: [failedCustom()], ...opts });
      await createOverOwnLeftover(engine, custom, create);
      expect(calls).toEqual(['delete made-1', 'create']);
    });

    it('repeats what the Create carried, its NoEcho value included', async () => {
      const sent = { typedPayloadLeaves: [['On']], customResourceStackId: 'arn:stack' };
      const attemptedProperties = { ServiceToken: 'arn:fn', Token: '***' };
      const fingerprints = { maskedPropertyFingerprints: { Token: 'v1:x' } };
      const op = failedCustom({ ...sent, ...fingerprints, attemptedProperties });
      const engine = customEngine({ failed: [op] });
      const values = { leaves: [], maskSecrets: (text: string) => text };
      const find = vi.fn(async () => values);
      engine.replacementRun.customNoEchoValues.set('Vpce', find);
      await createOverOwnLeftover(engine, custom, create);
      expect(find).toHaveBeenCalledWith(
        expect.objectContaining({
          ...fingerprints,
          properties: attemptedProperties,
          noEchoLeaves: [['Token']],
        })
      );
      expect(del.mock.calls[0]?.at(4)).toMatchObject({
        recordedTypedPayloadLeaves: sent.typedPayloadLeaves,
        recordedCustomResourceStackId: sent.customResourceStackId,
        recordedNoEchoLeaves: [['Token']],
        noEchoDeleteValues: values,
      });
    });

    it('sends the Delete of one the template dropped, and only that', async () => {
      const kept = failedCustom({ logicalId: 'Kept', physicalId: 'made-2' });
      const engine = customEngine({ failed: [failedCustom(), kept, failedCreate({ logicalId: 'Gone' })] });
      await deleteDroppedCustomLeftovers(engine, 'App', { Kept: { Type: 'Custom::Thing' } });
      expect(calls).toEqual(['delete made-1']);
    });

    it('takes a logical id that is no custom resource any more as dropped', async () => {
      const engine = customEngine({ failed: [failedCustom()] });
      Object.assign(engine, {
        deployStateResources: {
          Vpce: { resourceType: 'AWS::SNS::Topic', physicalId: 'arn:topic', properties: {} },
        },
      });
      await deleteDroppedCustomLeftovers(engine, 'App', { Vpce: { Type: 'AWS::SNS::Topic' } });
      expect(calls).toEqual(['delete made-1']);
      // Else a failed Delete would advise `state orphan --resource` for the topic's record.
      expect(del.mock.calls[0]?.at(4)).toHaveProperty('recordNamesAnother', true);
    });

    it('sends the Delete before the Create of another custom type under the logical id', async () => {
      const engine = customEngine({ failed: [failedCustom()] });
      await createOverOwnLeftover(engine, { ...custom, resourceType: 'Custom::Other' }, create);
      expect(calls).toEqual(['delete made-1', 'create']);
    });

    it('asks for no NoEcho value the journal cannot prove unchanged', async () => {
      const attemptedProperties = { ServiceToken: 'arn:fn', Token: '***' };
      const engine = customEngine({ failed: [failedCustom({ attemptedProperties })] });
      const find = vi.fn();
      engine.replacementRun.customNoEchoValues.set('Vpce', find);
      await createOverOwnLeftover(engine, custom, create);
      expect(find).not.toHaveBeenCalled();
      expect(del.mock.calls[0]?.at(4)).not.toHaveProperty('noEchoDeleteValues');
    });

    it('sends the Delete although a later deploy created another of the type', async () => {
      const engine = customEngine({ failed: [failedCustom()] });
      const twin = failedCustom({ logicalId: 'Twin', physicalId: 'made-2' });
      const segments = engine.replacementRun.ccCreateSegments as unknown[];
      segments.push({ operations: [twin], failedOperations: [] });
      await createOverOwnLeftover(engine, custom, create);
      expect(calls).toEqual(['delete made-1', 'create']);
    });

    it('reads the journal again, once, when the read at the start failed', async () => {
      const engine = customEngine({ failed: [failedCustom()] });
      engine.replacementRun.ccCreateSegments = null;
      await createOverOwnLeftover(engine, custom, create);
      expect(calls).toEqual(['journal', 'delete made-1', 'create']);
    });

    it('creates when the journal cannot be read: a damaged one must not block every deploy', async () => {
      const { engine, loadRollbackJournal } = engineWith();
      Object.assign(engine, { replacementRun: { ccCreateSegments: null } });
      loadRollbackJournal.mockRejectedValue(new Error('SlowDown'));
      await expect(createOverOwnLeftover(engine, custom, create)).resolves.toBe('made');
      await deleteDroppedCustomLeftovers(engine, 'App', {});
      expect(loadRollbackJournal).toHaveBeenCalledOnce();
      expect(del).not.toHaveBeenCalled();
    });

    it('creates when the Delete fails, and leaves the entry to the settle', async () => {
      del.mockRejectedValue(new Error('handler threw'));
      const engine = customEngine({ failed: [failedCustom()] });
      await expect(createOverOwnLeftover(engine, custom, create)).resolves.toBe('made');
      expect(del).toHaveBeenCalled();
      expect(engine.leftoverRun.cleared).toEqual([]);
    });

    it('does not create after a Ctrl-C during the Delete', async () => {
      const engine = customEngine({ failed: [failedCustom()] });
      del.mockImplementation(async () => {
        Object.assign(engine, { userInterrupted: true });
      });
      await expect(createOverOwnLeftover(engine, custom, create)).rejects.toThrow(InterruptedError);
      expect(create).not.toHaveBeenCalled();
    });

    it('sends a refused create once', async () => {
      const engine = customEngine({ failed: [] });
      const error = refusal();
      create.mockRejectedValue(error);
      await expect(createOverOwnLeftover(engine, custom, create)).rejects.toBe(error);
      expect(create).toHaveBeenCalledOnce();
    });
  });

  describe('while AWS still holds the deleted leftover’s DNS name', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });
    const held = (): ProvisioningError =>
      refusal(
        Object.assign(awsError(), {
          message: 'private-dns-enabled cannot be set because there is already a conflicting DNS domain',
        })
      );

    it('sends the create again until AWS takes it', async () => {
      const { engine } = engineWith();
      const create = vi
        .fn()
        .mockRejectedValueOnce(held())
        .mockRejectedValueOnce(held())
        .mockRejectedValueOnce(held())
        .mockResolvedValue('made');
      const done = createOverOwnLeftover(engine, input, create);
      await vi.advanceTimersByTimeAsync(20_000);
      await expect(done).resolves.toBe('made');
      expect(create).toHaveBeenCalledTimes(4);
      expect(del).toHaveBeenCalledOnce();
    });

    it('gives up at the cap with AWS’s refusal', async () => {
      const { engine } = engineWith();
      const error = held();
      const done = createOverOwnLeftover(engine, input, vi.fn().mockRejectedValue(error));
      const verdict = expect(done).rejects.toBe(error);
      await vi.advanceTimersByTimeAsync(11 * 60_000);
      await verdict;
    });

    it('stops on Ctrl-C', async () => {
      const { engine } = engineWith();
      const error = held();
      const create = vi.fn().mockRejectedValue(error);
      const done = createOverOwnLeftover(engine, input, create);
      const verdict = expect(done).rejects.toBe(error);
      await vi.advanceTimersByTimeAsync(1_000);
      (engine as unknown as { interrupted: boolean }).interrupted = true;
      await vi.advanceTimersByTimeAsync(6_000);
      await verdict;
      expect(create).toHaveBeenCalledTimes(2);
    });
  });

  it('starts no delete once a stop is asked for during the holder check', async () => {
    const { engine } = engineWith();
    const deps = engine.rollbackDeps() as unknown as {
      interrupted: () => boolean;
      stateBackend: { getState: (name: string) => Promise<unknown> };
    };
    let stop = false;
    deps.interrupted = () => stop;
    const read = deps.stateBackend.getState;
    deps.stateBackend.getState = async (name) => {
      stop = true;
      return read(name);
    };
    const error = refusal();
    await expect(createOverOwnLeftover(engine, input, refusedOnce(error))).rejects.toBe(error);
    expect(stop).toBe(true);
    expect(del).not.toHaveBeenCalled();
    expect(engine.leftoverRun.cleared).toEqual([]);
  });

  it('keeps the refusal when the leftover cannot be deleted', async () => {
    del.mockRejectedValueOnce(new Error('denied'));
    const { engine } = engineWith();
    const error = refusal();
    const create = refusedOnce(error);
    await expect(createOverOwnLeftover(engine, input, create)).rejects.toBe(error);
    expect(create).toHaveBeenCalledOnce();
  });
});

describe('the journal after a cleared leftover', () => {
  const append = async (clear: boolean, made = failedCreate(), more: unknown[] = []) => {
    const twin = failedCreate({ logicalId: 'Twin', physicalId: 'vpce-0cccccccccccccccc' });
    const old = { timestamp: 1, runId: 'r1', operations: [], failedOperations: [made, twin, ...more] };
    const { engine } = engineWith();
    const deps = engine.rollbackDeps() as unknown as Record<string, unknown>;
    if (clear) {
      engine.leftoverRun.cleared.push({ segment: old as never, op: made as never });
    }
    let written: { segments: Array<{ failedOperations?: Array<{ logicalId: string }> }> };
    const backend = {
      journalTouches: new Map(),
      journalsReadAbsent: new Set(),
      ...rollbackJournalFake({
        loadRollbackJournal: async () => ({ segments: [structuredClone(old)] }) as unknown as RollbackJournal,
      }),
      getRollbackJournalKey: () => 'key',
      putRawObject: async (_key: string, body: string) => {
        written = JSON.parse(body);
      },
    };
    deps['stateBackend'] = {
      appendRollbackJournalSegment: S3StateBackend.prototype.appendRollbackJournalSegment.bind(
        backend as never
      ),
    };
    deps['clearedLeftovers'] = () => engine.leftoverRun.cleared;
    await writeRollbackJournalSegment(
      deps as never,
      'App',
      [],
      [failedCreate({ logicalId: 'New', physicalId: 'vpce-0dddddddddddddddd' })] as never,
      'no-rollback' as never,
      false
    );
    return written!.segments.map((s) => (s.failedOperations ?? []).map((o) => o.logicalId));
  };

  it('drops only what was cleared, in the write that adds the new segment', async () => {
    expect(await append(true)).toEqual([['Twin'], ['New']]);
  });

  it('keeps every entry when nothing was cleared', async () => {
    expect(await append(false)).toEqual([['Vpce', 'Twin'], ['New']]);
  });

  it.each([
    ['the failed UPDATE of the replacement that made it goes too', 'vpce-0old', [['Twin'], ['New']]],
    ['another failed UPDATE stays', 'vpce-0other', [['Twin', 'Vpce'], ['New']]],
  ])('%s', async (_what, updatedId, expected) => {
    const made = failedCreate({ replacedPhysicalId: 'vpce-0old' });
    const update = { logicalId: 'Vpce', changeType: 'UPDATE', resourceType: TYPE, physicalId: updatedId };
    expect(await append(true, made, [update])).toEqual(expected);
  });

  it('records what it cleared', async () => {
    const { engine } = engineWith();
    await createOverOwnLeftover(engine, input, refusedOnce());
    expect(engine.leftoverRun.cleared.map(({ op }) => op.physicalId)).toEqual([LEFT]);
  });
});
