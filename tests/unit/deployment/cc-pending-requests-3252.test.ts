/**
 * `resolvePendingCloudControlRequests` (go-to-k/cdkd#3252): the next deploy,
 * destroy or rollback settles each journaled abandoned Cloud Control CREATE.
 */
import { describe, it, expect, vi } from 'vite-plus/test';

const ccSchema = vi.hoisted(() => ({
  fields: undefined as readonly string[] | undefined,
  readOnly: undefined as ReadonlySet<string> | undefined,
}));
vi.mock('../../../src/provisioning/cc-import-identifier.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/provisioning/cc-import-identifier.js')>()),
  getPrimaryIdentifierFields: () => Promise.resolve(ccSchema.fields),
}));
vi.mock('../../../src/provisioning/read-only-properties.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/provisioning/read-only-properties.js')>()),
  getTopLevelReadOnlyProperties: () => Promise.resolve(ccSchema.readOnly),
}));
import {
  ccIdentifierIsUnique,
  resolvePendingCloudControlRequests,
  type AbandonedRequestReader,
  type PendingRequestJournal,
} from '../../../src/deployment/cc-pending-requests.js';
import type { FailedOperation } from '../../../src/deployment/rollback-executor.js';
import type {
  RollbackJournal,
  RollbackJournalSegment,
} from '../../../src/types/rollback-journal.js';
import type { AbandonedRequestOutcome } from '../../../src/provisioning/cloud-control-provider.js';
import { CdkdError } from '../../../src/utils/error-handler.js';
import type { Logger } from '../../../src/types/config.js';
import { generateResourceName, withStackScope } from '../../../src/provisioning/resource-name.js';

function pendingOp(logicalId: string, token: string): FailedOperation {
  return {
    logicalId,
    changeType: 'CREATE',
    resourceType: 'AWS::Logs::LogGroup',
    provisionedBy: 'cc-api',
    deletionPolicy: 'Delete',
    attemptedProperties: { RetentionInDays: 1 },
    pendingCloudControlRequest: { requestToken: token, abandonedAt: 1 },
  };
}

function journalOf(...failedOperations: FailedOperation[]): RollbackJournal {
  return {
    journalVersion: 1,
    stackName: 'S',
    region: 'us-east-1',
    segments: [
      {
        timestamp: 1,
        reason: 'auto-rollback-clean',
        initialDeploy: false,
        operations: [],
        failedOperations,
      },
    ],
  };
}

/** An in-memory journal with the backend's rewrite semantics. */
function memoryJournal(initial: RollbackJournal | null): PendingRequestJournal & {
  current: () => RollbackJournal | null;
  writes: number;
} {
  let journal = initial === null ? null : structuredClone(initial);
  const store = {
    writes: 0,
    current: () => journal,
    loadRollbackJournal: vi.fn(() => Promise.resolve(journal === null ? null : structuredClone(journal))),
    rewriteRollbackJournalFailedOperations: vi.fn(
      (
        _s: string,
        _r: string,
        rewrite: (op: FailedOperation, seg: RollbackJournalSegment) => FailedOperation | null
      ) => {
        if (journal === null) return Promise.resolve(0);
        let changed = 0;
        for (const seg of journal.segments) {
          const next: FailedOperation[] = [];
          for (const op of seg.failedOperations ?? []) {
            const out = rewrite(op, seg);
            if (out !== op) changed++;
            if (out !== null) next.push(out);
          }
          if (next.length === 0) delete seg.failedOperations;
          else seg.failedOperations = next;
        }
        if (changed > 0) store.writes++;
        return Promise.resolve(changed);
      }
    ),
  };
  return store;
}

function readerOf(outcomes: Record<string, AbandonedRequestOutcome>): AbandonedRequestReader & {
  resumeAbandonedRequest: ReturnType<typeof vi.fn>;
} {
  return {
    resumeAbandonedRequest: vi.fn((token: string) => Promise.resolve(outcomes[token]!)),
    buildResumeCommand: (token: string) =>
      Promise.resolve(`aws cloudcontrol get-resource-request-status --request-token ${token}`),
  };
}

function logger() {
  return { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() } as never as Logger & {
    info: ReturnType<typeof vi.fn>;
    warn: ReturnType<typeof vi.fn>;
  };
}

const base = {
  stackName: 'S',
  stackInstanceId: undefined,
  region: 'us-east-1',
  command: 'deploy',
  // A unique (AWS-minted) identifier unless a case says otherwise; the
  // classifier itself is tested below.
  identifierUnique: () => Promise.resolve(true),
};

describe('resolvePendingCloudControlRequests (#3252)', () => {
  it.each(['superseded', 'orphan', 'journal'] as const)('keeps a pending result off a %s holder (#8310)', async (kind) => {
    const op = pendingOp('Same', 'token');
    const state = { resourceType: op.resourceType, physicalId: 'occupied', properties: {} };
    const holder = { logicalId: 'Same', state };
    const journal = memoryJournal(journalOf(op, ...(kind === 'journal' ? [{
      logicalId: 'Prior',
      changeType: 'CREATE' as const,
      resourceType: op.resourceType,
      physicalId: state.physicalId,
      physicalIdRecoveredFromError: true,
    }] : [])));
    const resume = vi.fn(() => true);
    const identifierUnique = vi.fn(() => Promise.resolve(true));
    await resolvePendingCloudControlRequests({
      ...base, journal, loaded: journal.current(), logger: logger(),
      reader: () => readerOf({ token: { status: 'succeeded', identifier: state.physicalId } }),
      otherCopies: {
        supersededResources: kind === 'superseded' ? [{ ...holder, supersededAt: 1, heldForConsumers: true }] : [],
        orphans: kind === 'orphan' ? [{ ...holder, orphanedAt: 1 }] : [],
      },
      identifierUnique, resume,
    });
    expect(identifierUnique).not.toHaveBeenCalled();
    expect(resume).not.toHaveBeenCalled();
    const first = journal.current()!.segments[0]!.failedOperations![0]!;
    expect(first.pendingCloudControlRequest).toBeUndefined();
    expect(first.physicalIdRecoveredFromError).toBeUndefined();
    expect(first.physicalId).toBeUndefined();
  });

  it.each([
    { status: 'succeeded', identifier: 'held-id' },
    { status: 'failed', remnant: 'held-id' },
    { status: 'cancelled', remnant: 'held-id' },
  ] as const)('a $status request cannot resume or orphan a sibling’s held key (#8310)', async (outcome) => {
    const journal = memoryJournal(journalOf(pendingOp('Logs', 't1')));
    const log = logger();
    const resume = vi.fn(() => true);
    const identifierUnique = vi.fn(() => Promise.resolve(true));
    await resolvePendingCloudControlRequests({
      ...base,
      journal,
      loaded: structuredClone(journal.current()),
      reader: () => readerOf({ t1: outcome }),
      logger: log,
      stateResources: { Original: { resourceType: 'AWS::Logs::LogGroup', physicalId: 'held-id' } },
      identifierUnique,
      resume,
    });
    expect(identifierUnique).not.toHaveBeenCalled();
    expect(resume).not.toHaveBeenCalled();
    const [op] = journal.current()!.segments[0]!.failedOperations!;
    expect(op!.pendingCloudControlRequest).toBeUndefined();
    expect(op!.physicalId).toBeUndefined();
    expect(op!.physicalIdRecoveredFromError).toBeUndefined();
    expect(log.warn.mock.calls.join(' ')).toContain('held by Original');
    expect(log.warn.mock.calls.join(' ')).not.toContain('held-id');
  });

  it('turns a create that made its resource into a proven orphan and drops the token', async () => {
    const journal = memoryJournal(journalOf(pendingOp('Logs', 't1')));
    const log = logger();
    await resolvePendingCloudControlRequests({
      ...base,
      journal,
      loaded: structuredClone(journal.current()),
      reader: () => readerOf({ t1: { status: 'succeeded', identifier: 'my-group' } }),
      logger: log,
    });
    const [op] = journal.current()!.segments[0]!.failedOperations!;
    expect(op).toEqual({
      logicalId: 'Logs',
      changeType: 'CREATE',
      resourceType: 'AWS::Logs::LogGroup',
      provisionedBy: 'cc-api',
      deletionPolicy: 'Delete',
      attemptedProperties: { RetentionInDays: 1 },
      physicalId: 'my-group',
      physicalIdRecoveredFromError: true,
      createdIdentifierUnique: true,
    });
    expect(log.warn.mock.calls.join('\n')).toContain('my-group');
  });

  // go-to-k/cdkd#8770: a replacement's pending CREATE settles into the
  // replacement orphan shape, naming the record it replaced.
  it('turns a replacement’s pending CREATE into a replacement orphan naming the replaced record', async () => {
    const op: FailedOperation = {
      ...pendingOp('Logs', 't1'),
      pendingReplacementOf: { physicalId: 'old-group', resourceType: 'AWS::Logs::LogGroup', deleted: true },
    };
    const journal = memoryJournal(journalOf(op));
    const settled = new Map<string, (o: FailedOperation) => FailedOperation>();
    await resolvePendingCloudControlRequests({
      ...base,
      journal,
      loaded: structuredClone(journal.current()),
      reader: () => readerOf({ t1: { status: 'succeeded', identifier: 'new-group' } }),
      logger: logger(),
      stateResources: { Logs: { resourceType: 'AWS::Logs::LogGroup', physicalId: 'old-group' } },
      onSettled: (token, settle) => settled.set(token, settle),
    });
    const [written] = journal.current()!.segments[0]!.failedOperations!;
    expect(written).toMatchObject({
      physicalId: 'new-group',
      physicalIdRecoveredFromError: true,
      replacedPhysicalId: 'old-group',
      replacedResourceType: 'AWS::Logs::LogGroup',
      replacedResourceDeleted: true,
    });
    expect(written).not.toHaveProperty('pendingReplacementOf');
    expect(written).not.toHaveProperty('pendingCloudControlRequest');
    // The caller's own copy settles the same way.
    expect(settled.get('t1')!(op)).toMatchObject({
      physicalId: 'new-group',
      replacedPhysicalId: 'old-group',
      replacedResourceDeleted: true,
    });
  });

  it('a replacement’s pending CREATE that made nothing drops both the token and the replaced record', async () => {
    const op: FailedOperation = {
      ...pendingOp('Logs', 't1'),
      pendingReplacementOf: { physicalId: 'old-group', resourceType: 'AWS::Logs::LogGroup' },
    };
    const journal = memoryJournal(journalOf(op));
    await resolvePendingCloudControlRequests({
      ...base,
      journal,
      loaded: structuredClone(journal.current()),
      reader: () => readerOf({ t1: { status: 'failed' } }),
      logger: logger(),
    });
    const [written] = journal.current()!.segments[0]!.failedOperations!;
    expect(written).not.toHaveProperty('pendingReplacementOf');
    expect(written).not.toHaveProperty('replacedPhysicalId');
    expect(written).not.toHaveProperty('pendingCloudControlRequest');
  });

  // go-to-k/cdkd#8770: a new copy under the replaced copy's own id (state
  // unread, as `cdkd rollback` without a record) is left in place rather
  // than journaled as an orphan the parser refuses.
  it('drops a replacement’s pending CREATE that made the id of the copy it replaced', async () => {
    const op: FailedOperation = {
      ...pendingOp('Logs', 't1'),
      pendingReplacementOf: { physicalId: 'my-group', resourceType: 'AWS::Logs::LogGroup', deleted: true },
    };
    const journal = memoryJournal(journalOf(op));
    const log = logger();
    await resolvePendingCloudControlRequests({
      ...base,
      journal,
      loaded: structuredClone(journal.current()),
      reader: () => readerOf({ t1: { status: 'succeeded', identifier: 'my-group' } }),
      logger: log,
    });
    const [written] = journal.current()!.segments[0]!.failedOperations!;
    expect(written).not.toHaveProperty('physicalId');
    expect(written).not.toHaveProperty('replacedPhysicalId');
    expect(written).not.toHaveProperty('pendingCloudControlRequest');
    expect(log.warn.mock.calls.join('\n')).toContain('the id of the resource it was replacing');
  });

  it('never tells a user to import a replacement’s non-unique new copy over the record', async () => {
    const op: FailedOperation = {
      ...pendingOp('Logs', 't1'),
      pendingReplacementOf: { physicalId: 'old-group', resourceType: 'AWS::Logs::LogGroup' },
    };
    const journal = memoryJournal(journalOf(op));
    const log = logger();
    await resolvePendingCloudControlRequests({
      ...base,
      identifierUnique: () => Promise.resolve(false),
      journal,
      loaded: structuredClone(journal.current()),
      stateResources: { Logs: { resourceType: 'AWS::Logs::LogGroup', physicalId: 'old-group' } },
      resume: () => true,
      reader: () => readerOf({ t1: { status: 'succeeded', identifier: 'new-group' } }),
      logger: log,
    });
    const warned = log.warn.mock.calls.join('\n');
    expect(warned).toContain('Do not import it as Logs');
    expect(warned).not.toContain('Adopt it with');
    expect(journal.current()!.segments[0]!.failedOperations![0]).toMatchObject({
      physicalId: 'new-group',
      replacedPhysicalId: 'old-group',
    });
  });

  it('never tells a user to import an expired replacement request’s copy', async () => {
    const op: FailedOperation = {
      ...pendingOp('Logs', 't1'),
      pendingReplacementOf: { physicalId: 'old-group', resourceType: 'AWS::Logs::LogGroup' },
    };
    const journal = memoryJournal(journalOf(op));
    const log = logger();
    await resolvePendingCloudControlRequests({
      ...base,
      journal,
      loaded: structuredClone(journal.current()),
      reader: () => readerOf({ t1: { status: 'not-found' } }),
      logger: log,
    });
    const warned = log.warn.mock.calls.join('\n');
    expect(warned).toContain('it was the new copy of a replacement');
    expect(warned).not.toContain('cdkd import');
  });

  it('a FAILED create that left a remnant is a proven orphan too', async () => {
    const journal = memoryJournal(journalOf(pendingOp('Logs', 't1')));
    await resolvePendingCloudControlRequests({
      ...base,
      journal,
      loaded: structuredClone(journal.current()),
      reader: () => readerOf({ t1: { status: 'failed', remnant: 'half-made' } }),
      logger: logger(),
    });
    const [op] = journal.current()!.segments[0]!.failedOperations!;
    expect(op!.physicalId).toBe('half-made');
    expect(op!.physicalIdRecoveredFromError).toBe(true);
    expect(op!.pendingCloudControlRequest).toBeUndefined();
  });

  it.each([
    ['failed without a remnant', { status: 'failed' } as AbandonedRequestOutcome],
    ['cancelled', { status: 'cancelled' } as AbandonedRequestOutcome],
    ['no longer retained', { status: 'not-found' } as AbandonedRequestOutcome],
  ])('a create that %s keeps the op as a plain failed op, with no token', async (_n, outcome) => {
    const journal = memoryJournal(journalOf(pendingOp('Logs', 't1')));
    await resolvePendingCloudControlRequests({
      ...base,
      journal,
      loaded: structuredClone(journal.current()),
      reader: () => readerOf({ t1: outcome }),
      logger: logger(),
    });
    const [op] = journal.current()!.segments[0]!.failedOperations!;
    expect(op!.pendingCloudControlRequest).toBeUndefined();
    expect(op!.physicalId).toBeUndefined();
    expect(op!.physicalIdRecoveredFromError).toBeUndefined();
    expect(op!.logicalId).toBe('Logs');
  });

  it('warns that an expired request may have left a resource to import or delete by hand', async () => {
    const journal = memoryJournal(journalOf(pendingOp('Logs', 't1')));
    const log = logger();
    await resolvePendingCloudControlRequests({
      ...base,
      journal,
      loaded: structuredClone(journal.current()),
      reader: () => readerOf({ t1: { status: 'not-found' } }),
      logger: log,
    });
    const warned = log.warn.mock.calls.join('\n');
    expect(warned).toContain('seven days');
    expect(warned).toContain('cdkd import');
  });

  it('refuses while a request is still unknown, after persisting the ones that settled', async () => {
    const journal = memoryJournal(journalOf(pendingOp('Done', 't1'), pendingOp('Running', 't2')));
    let thrown: unknown;
    try {
      await resolvePendingCloudControlRequests({
        ...base,
        journal,
        loaded: structuredClone(journal.current()),
        reader: () =>
          readerOf({
            t1: { status: 'succeeded', identifier: 'done-id' },
            t2: { status: 'unresolved', error: new Error('still IN_PROGRESS') },
          }),
        logger: logger(),
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(CdkdError);
    expect((thrown as CdkdError).code).toBe('CC_PENDING_REQUEST_UNRESOLVED');
    const message = (thrown as Error).message;
    expect(message).toContain('cdkd deploy of');
    expect(message).toContain('--request-token t2');
    expect(message).toContain('--drop-failed Running');
    expect(message).not.toContain('--drop-failed Done');
    const ops = journal.current()!.segments[0]!.failedOperations!;
    expect(ops.find((o) => o.logicalId === 'Done')!.physicalId).toBe('done-id');
    expect(ops.find((o) => o.logicalId === 'Running')!.pendingCloudControlRequest).toEqual({
      requestToken: 't2',
      abandonedAt: 1,
    });
  });

  it('a journal with no pending request reads nothing from AWS, writes nothing and takes no lock', async () => {
    const plain: FailedOperation = {
      logicalId: 'Other',
      changeType: 'UPDATE',
      resourceType: 'AWS::SNS::Topic',
    };
    const journal = memoryJournal(journalOf(plain));
    const reader = readerOf({});
    const underLock = vi.fn((settle: () => Promise<boolean>) => settle());
    const factory = vi.fn(() => reader);
    await resolvePendingCloudControlRequests({
      ...base,
      journal,
      loaded: structuredClone(journal.current()),
      reader: factory,
      logger: logger(),
      underLock,
    });
    // Nothing constructed, nothing read: the caller's own read was the peek.
    expect(factory).not.toHaveBeenCalled();
    expect(journal.loadRollbackJournal).not.toHaveBeenCalled();
    expect(reader.resumeAbandonedRequest).not.toHaveBeenCalled();
    expect(underLock).not.toHaveBeenCalled();
    expect(journal.writes).toBe(0);
    await resolvePendingCloudControlRequests({
      ...base,
      journal: memoryJournal(null),
      loaded: null,
      reader: () => reader,
      logger: logger(),
    });
    expect(reader.resumeAbandonedRequest).not.toHaveBeenCalled();
  });

  it('a journal that cannot be re-read under the lock REFUSES rather than let the caller sweep it', async () => {
    const reader = readerOf({});
    const rewrite = vi.fn();
    const error = await resolvePendingCloudControlRequests({
      ...base,
      command: 'destroy',
      journal: {
        loadRollbackJournal: () => Promise.reject(new Error('corrupt')),
        rewriteRollbackJournalFailedOperations: rewrite,
      },
      loaded: journalOf(pendingOp('Logs', 't1')),
      reader: () => reader,
      logger: logger(),
      underLock: (settle) => settle(),
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CdkdError);
    expect((error as CdkdError).code).toBe('CC_PENDING_REQUEST_UNREADABLE');
    expect((error as Error).message).toContain('cdkd destroy of');
    expect(reader.resumeAbandonedRequest).not.toHaveBeenCalled();
    expect(rewrite).not.toHaveBeenCalled();
  });

  it('under the lock the caller is told to re-read even when nothing was left to settle', async () => {
    const journal = memoryJournal(journalOf(pendingOp('Logs', 't1')));
    const loaded = structuredClone(journal.current());
    // Another process settled it before the lock.
    await journal.rewriteRollbackJournalFailedOperations('S', 'us-east-1', (op) => {
      const { pendingCloudControlRequest: _p, ...rest } = op;
      return rest;
    });
    await expect(
      resolvePendingCloudControlRequests({
        ...base,
        journal,
        loaded,
        reader: () => readerOf({}),
        logger: logger(),
        underLock: (settle) => settle(),
      })
    ).resolves.toBe(true);
  });

  it.each([
    ['MyPg', undefined, 'mypg'],
    ['MyPg', 'MyPg', undefined],
    ['MyPg', 'mypg', undefined],
  ])('a database name reported as %s beside a record of %s orphans %s (#9987)', async (reported, held, orphaned) => {
    const op = { ...pendingOp('Pg', 't1'), resourceType: 'AWS::RDS::DBParameterGroup' };
    const journal = memoryJournal(journalOf(op));
    await resolvePendingCloudControlRequests({
      ...base,
      journal,
      loaded: structuredClone(journal.current()),
      reader: () => readerOf({ t1: { status: 'succeeded', identifier: reported } }),
      logger: logger(),
      ...(held !== undefined && {
        stateResources: { Pg: { resourceType: op.resourceType, physicalId: held } },
      }),
    });
    const [settled] = journal.current()!.segments[0]!.failedOperations!;
    expect(settled?.pendingCloudControlRequest).toBeUndefined();
    expect(settled?.physicalId).toBe(orphaned);
  });

  it.each([
    ['the recorded row', { stateResources: { R: { resourceType: 'AWS::Logs::LogGroup', physicalId: 's-MyRole' } } }, {}],
    [
      'the copy it was replacing',
      {},
      { pendingReplacementOf: { resourceType: 'AWS::Logs::LogGroup', physicalId: 's-MyRole' } },
    ],
  ])('a role is orphaned though %s is a log group of that name in another case (#9987)', async (_, row, field) => {
    const op = { ...pendingOp('R', 't1'), resourceType: 'AWS::IAM::Role', ...field } as FailedOperation;
    const journal = memoryJournal(journalOf(op));
    await resolvePendingCloudControlRequests({
      ...base,
      ...row,
      journal,
      loaded: structuredClone(journal.current()),
      reader: () => readerOf({ t1: { status: 'succeeded', identifier: 's-myrole' } }),
      logger: logger(),
    });
    const ops = journal.current()!.segments[0]!.failedOperations!;
    expect(ops.map(({ physicalId }) => physicalId)).toContain('s-myrole');
  });

  it('a request whose resource state already records is dropped, never orphaned', async () => {
    const journal = memoryJournal(journalOf(pendingOp('Logs', 't1')));
    await resolvePendingCloudControlRequests({
      ...base,
      journal,
      loaded: structuredClone(journal.current()),
      stateResources: { Logs: { physicalId: 'my-group' } },
      reader: () => readerOf({ t1: { status: 'succeeded', identifier: 'my-group' } }),
      logger: logger(),
    });
    const [op] = journal.current()!.segments[0]!.failedOperations!;
    expect(op!.pendingCloudControlRequest).toBeUndefined();
    expect(op!.physicalId).toBeUndefined();
    expect(op!.physicalIdRecoveredFromError).toBeUndefined();
  });

  it('a completed create the deploy resumes keeps its token; one it declines becomes an orphan', async () => {
    const journal = memoryJournal(journalOf(pendingOp('Taken', 't1'), pendingOp('Declined', 't2')));
    const resume = vi.fn((op: FailedOperation) => op.logicalId === 'Taken');
    await resolvePendingCloudControlRequests({
      ...base,
      journal,
      loaded: structuredClone(journal.current()),
      stateResources: {},
      resume,
      reader: () =>
        readerOf({
          t1: { status: 'succeeded', identifier: 'taken-id' },
          t2: { status: 'succeeded', identifier: 'declined-id' },
        }),
      logger: logger(),
    });
    expect(resume).toHaveBeenCalledWith(expect.objectContaining({ logicalId: 'Taken' }), 'taken-id', undefined);
    const ops = journal.current()!.segments[0]!.failedOperations!;
    expect(ops.find((o) => o.logicalId === 'Taken')!.pendingCloudControlRequest).toEqual({
      requestToken: 't1',
      abandonedAt: 1,
    });
    expect(ops.find((o) => o.logicalId === 'Declined')!.physicalId).toBe('declined-id');
  });

  it('a FAILED create that left a remnant is never offered for resuming', async () => {
    const journal = memoryJournal(journalOf(pendingOp('Logs', 't1')));
    const resume = vi.fn(() => true);
    await resolvePendingCloudControlRequests({
      ...base,
      journal,
      loaded: structuredClone(journal.current()),
      stateResources: {},
      resume,
      reader: () => readerOf({ t1: { status: 'failed', remnant: 'half' } }),
      logger: logger(),
    });
    expect(resume).not.toHaveBeenCalled();
    expect(journal.current()!.segments[0]!.failedOperations![0]!.physicalId).toBe('half');
  });

  it('a drop command that withholds a logical id says where to read it', async () => {
    const journal = memoryJournal(journalOf(pendingOp('not a plain id!', 't1')));
    const error = await resolvePendingCloudControlRequests({
      ...base,
      journal,
      loaded: structuredClone(journal.current()),
      reader: () => readerOf({ t1: { status: 'unresolved', error: new Error('x') } }),
      logger: logger(),
    }).catch((e: unknown) => e);
    expect((error as Error).message).toContain('is shown as a <hole>');
    expect((error as Error).message).not.toContain('not a plain id!');
  });

  it('every request still unknown: nothing is written, the refusal names each with its region', async () => {
    const journal = memoryJournal(journalOf(pendingOp('A', 't1'), pendingOp('B', 't2')));
    const error = await resolvePendingCloudControlRequests({
      ...base,
      journal,
      loaded: structuredClone(journal.current()),
      reader: () =>
        readerOf({
          t1: { status: 'unresolved', error: new Error('') },
          t2: { status: 'unresolved', error: new Error('IN_PROGRESS') },
        }),
      logger: logger(),
    }).catch((e: unknown) => e);
    expect(journal.writes).toBe(0);
    const message = (error as Error).message;
    expect(message).toContain('--stack-region us-east-1 --drop-failed A');
    expect(message).toContain('--drop-failed B');
    // An empty reason prints no empty parentheses.
    expect(message).toContain('  - A (AWS::Logs::LogGroup)\n');
  });

  it('settling forces the cc-api route onto the orphan, whatever the op recorded', async () => {
    const journal = memoryJournal(
      journalOf({ ...pendingOp('Logs', 't1'), provisionedBy: undefined })
    );
    await resolvePendingCloudControlRequests({
      ...base,
      journal,
      loaded: structuredClone(journal.current()),
      reader: () => readerOf({ t1: { status: 'succeeded', identifier: 'id' } }),
      logger: logger(),
    });
    expect(journal.current()!.segments[0]!.failedOperations![0]!.provisionedBy).toBe('cc-api');
  });

  it('a caller already holding the lock settles from its own read, with no second read', async () => {
    const journal = memoryJournal(journalOf(pendingOp('Logs', 't1')));
    await expect(
      resolvePendingCloudControlRequests({
        ...base,
        journal,
        loaded: structuredClone(journal.current()),
        reader: () => readerOf({ t1: { status: 'cancelled' } }),
        logger: logger(),
      })
    ).resolves.toBe(true);
    expect(journal.loadRollbackJournal).not.toHaveBeenCalled();
    expect(journal.writes).toBe(1);
  });

  it('settles under the lock and after the gate, re-reading the journal there', async () => {
    const journal = memoryJournal(journalOf(pendingOp('Logs', 't1')));
    const order: string[] = [];
    const reader = readerOf({ t1: { status: 'succeeded', identifier: 'id' } });
    reader.resumeAbandonedRequest.mockImplementation(() => {
      order.push('poll');
      return Promise.resolve({ status: 'succeeded', identifier: 'id' });
    });
    await resolvePendingCloudControlRequests({
      ...base,
      journal,
      loaded: structuredClone(journal.current()),
      reader: () => reader,
      logger: logger(),
      beforeSettle: () => {
        order.push('gate');
        return Promise.resolve();
      },
      underLock: async (settle) => {
        order.push('lock');
        const settled = await settle();
        order.push('unlock');
        return settled;
      },
    });
    expect(order).toEqual(['lock', 'gate', 'poll', 'unlock']);
    // The caller's read is the peek; the one read here is under the lock.
    expect(journal.loadRollbackJournal).toHaveBeenCalledTimes(1);
  });

  it('a request settled by another process before the lock is not polled again', async () => {
    const journal = memoryJournal(journalOf(pendingOp('Logs', 't1')));
    const reader = readerOf({});
    await resolvePendingCloudControlRequests({
      ...base,
      journal,
      loaded: structuredClone(journal.current()),
      reader: () => reader,
      logger: logger(),
      underLock: async (settle) => {
        // Another process settles it between the peek and the lock.
        await journal.rewriteRollbackJournalFailedOperations('S', 'us-east-1', (op) => {
          const { pendingCloudControlRequest: _p, ...rest } = op;
          return rest;
        });
        return settle();
      },
    });
    expect(reader.resumeAbandonedRequest).not.toHaveBeenCalled();
  });

  // go-to-k/cdkd#5064: `params.stackInstanceId` must reach `identifierUnique`
  // (and, in production, `ccIdentifierIsUnique`'s own naming check) — never a
  // bare `undefined`, which would always ask the LEGACY (pre-v13) question.
  it('#5064: forwards the record stack instance id to identifierUnique', async () => {
    const STACK_INSTANCE_ID = '3f2c1d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f';
    const journal = memoryJournal(journalOf(pendingOp('Logs', 't1')));
    const identifierUnique = vi.fn().mockResolvedValue(true);

    await resolvePendingCloudControlRequests({
      ...base,
      stackInstanceId: STACK_INSTANCE_ID,
      identifierUnique,
      journal,
      loaded: structuredClone(journal.current()),
      reader: () => readerOf({ t1: { status: 'succeeded', identifier: 'my-group' } }),
      logger: logger(),
    });

    expect(identifierUnique).toHaveBeenCalledWith(
      expect.objectContaining({ stackInstanceId: STACK_INSTANCE_ID })
    );
  });

  // go-to-k/cdkd#5064: with no record yet, the id comes from a source the
  // settle calls ONCE and only when it compares an identifier.
  it('#5064: reads a lazy stack instance id once, only when an identifier is compared', async () => {
    const STACK_INSTANCE_ID = '3f2c1d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f';
    const journal = memoryJournal(
      journalOf(pendingOp('Logs', 't1'), pendingOp('Bus', 't2'), pendingOp('Gone', 't3'))
    );
    const identifierUnique = vi.fn().mockResolvedValue(true);
    const source = vi.fn(() => Promise.resolve<string | undefined>(STACK_INSTANCE_ID));
    await resolvePendingCloudControlRequests({
      ...base,
      stackInstanceId: source,
      identifierUnique,
      journal,
      loaded: structuredClone(journal.current()),
      reader: () =>
        readerOf({
          t1: { status: 'succeeded', identifier: 'a' },
          t2: { status: 'succeeded', identifier: 'b' },
          t3: { status: 'failed' },
        }),
      logger: logger(),
    });
    expect(source).toHaveBeenCalledTimes(1);
    expect(identifierUnique).toHaveBeenCalledTimes(2);
    for (const call of identifierUnique.mock.calls) {
      expect(call[0]).toMatchObject({ stackInstanceId: STACK_INSTANCE_ID });
    }

    // Nothing made: no comparison, no read.
    const quiet = memoryJournal(journalOf(pendingOp('Gone', 't3')));
    const unread = vi.fn(() => Promise.resolve<string | undefined>(STACK_INSTANCE_ID));
    await resolvePendingCloudControlRequests({
      ...base,
      stackInstanceId: unread,
      journal: quiet,
      loaded: structuredClone(quiet.current()),
      reader: () => readerOf({ t3: { status: 'failed' } }),
      logger: logger(),
    });
    expect(unread).not.toHaveBeenCalled();
  });

  it('#5064: a lazy source that refuses stops the settle before the journal is rewritten', async () => {
    const journal = memoryJournal(journalOf(pendingOp('Logs', 't1')));
    await expect(
      resolvePendingCloudControlRequests({
        ...base,
        stackInstanceId: () => Promise.reject(new Error('sibling unreadable')),
        journal,
        loaded: structuredClone(journal.current()),
        reader: () => readerOf({ t1: { status: 'succeeded', identifier: 'a' } }),
        logger: logger(),
      })
    ).rejects.toThrow('sibling unreadable');
    expect(journal.writes).toBe(0);
  });

  // go-to-k/cdkd#5064 phase 2: the bound is one past the higher of the op's
  // generation and the record's high-water mark.
  it('#5064 phase 2: forwards one past the highest generation the op or the record names', async () => {
    const STACK_INSTANCE_ID = '3f2c1d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f';
    for (const [opGeneration, record, through] of [
      [undefined, undefined, 1],
      [4, undefined, 5],
      [1, { physicalId: 'other', nameGeneration: 2, nameGenerationHigh: 6 }, 7],
    ] as const) {
      const journal = memoryJournal(
        journalOf({
          ...pendingOp('Logs', 't1'),
          ...(opGeneration !== undefined && { nameGeneration: opGeneration }),
        })
      );
      const identifierUnique = vi.fn().mockResolvedValue(true);
      await resolvePendingCloudControlRequests({
        ...base,
        stackInstanceId: STACK_INSTANCE_ID,
        identifierUnique,
        journal,
        loaded: structuredClone(journal.current()),
        reader: () => readerOf({ t1: { status: 'succeeded', identifier: 'my-group' } }),
        logger: logger(),
        ...(record !== undefined && { stateResources: { Logs: record } }),
      });
      expect(identifierUnique).toHaveBeenCalledWith(
        expect.objectContaining({ nameGenerationsThrough: through })
      );
    }
  });
});

describe('ccIdentifierIsUnique: may a delete or takeover trust the identifier? (#3252)', () => {
  const ask = (
    fields: readonly string[] | undefined,
    readOnly: readonly string[] | undefined,
    identifier: string,
    attemptedProperties: Record<string, unknown> | undefined = {},
    resourceType = 'AWS::Test::Thing'
  ) => {
    ccSchema.fields = fields;
    ccSchema.readOnly = readOnly && new Set(readOnly);
    return ccIdentifierIsUnique({
      resourceType,
      identifier,
      attemptedProperties,
      logicalId: 'Thing',
      stackName: 'MyStack',
      stackInstanceId: undefined,
    });
  };

  it.each([
    ['an id AWS mints (PrefixListId)', ['PrefixListId'], ['PrefixListId', 'Arn'], 'pl-0abc', { PrefixListName: 'n' }],
    ['a minted child under a sent parent (ResourceId|RestApiId)', ['ResourceId', 'RestApiId'], ['ResourceId'], 'r1a2b3|api123', { RestApiId: 'api123', PathPart: 'x' }],
    ['an ARN of minted parts', ['Arn'], ['Arn'], 'arn:aws:ec2:us-east-1:123456789012:prefix-list/pl-0abc', {}],
    ['a minted ARN beside a sent role ARN of the same account', ['Arn'], ['Arn'], 'arn:aws:acm:us-east-1:123456789012:certificate/0f1e2d3c-aaaa-bbbb-cccc-1234567890ab', { RoleArn: 'arn:aws:iam::123456789012:role/Deployer', DomainName: 'example.com' }],
  ])('UNIQUE: %s', async (_n, fields, readOnly, id, bag) => {
    expect(await ask(fields, readOnly, id, bag)).toBe(true);
  });

  it.each([
    ['a name the CREATE sent (LogGroupName, writable)', ['LogGroupName'], ['Arn'], 'my-group', { LogGroupName: 'my-group' }],
    ['a read-only ARN that embeds the sent name (SNS TopicArn)', ['TopicArn'], ['TopicArn'], 'arn:aws:sns:us-east-1:1:my-topic', { TopicName: 'my-topic' }],
    ['a TopicArn beside a sent ARN of the same account', ['TopicArn'], ['TopicArn'], 'arn:aws:sns:us-east-1:1:my-topic', { TopicName: 'my-topic', KmsMasterKeyId: 'arn:aws:kms:us-east-1:1:key/k1' }],
    ['a read-only URL that embeds the sent name (SQS QueueUrl)', ['QueueUrl'], ['QueueUrl', 'Arn'], 'https://sqs.us-east-1.amazonaws.com/1/my-queue', { QueueName: 'my-queue' }],
    ['a name that differs only in case (RDS lowercases ids)', ['DBInstanceIdentifier'], ['DBInstanceIdentifier'], 'mydb', { DBInstanceIdentifier: 'MyDB' }],
    ['a name nested in the bag', ['Id'], ['Id'], 'inner-name', { Config: { Name: 'inner-name' } }],
    ['the name cdkd generates', ['Id'], ['Id'], 'MyStack-Thing', {}],
    ['a read-only ARN embedding a sent name that holds a slash', ['Arn'], ['Arn'], 'arn:aws:x:us-east-1:1:thing/team/svc', { Name: 'team/svc' }],
    ['a composite of names (MetricFilter LogGroupName|FilterName)', ['LogGroupName', 'FilterName'], [], 'g|f', { LogGroupName: 'g', FilterName: 'f' }],
    ['an identifier of another arity', ['Id'], ['Id'], 'a|b', {}],
  ])('NOT unique: %s', async (_n, fields, readOnly, id, bag) => {
    expect(await ask(fields, readOnly, id, bag)).toBe(false);
  });

  it('fails CLOSED when the schema cannot be read, or the bag carries a secret', async () => {
    expect(await ask(undefined, ['Id'], 'x-123')).toBe(false);
    expect(await ask(['Id'], undefined, 'x-123')).toBe(false);
    expect(await ask(['Id'], ['Id'], 'x-123', { Name: '{{resolve:secretsmanager:s}}' })).toBe(false);
    expect(await ask(['Id'], ['Id'], 'x-123', { Name: '***' })).toBe(false);
    // No bag at all: nothing to tell a name by.
    ccSchema.fields = ['Id'];
    ccSchema.readOnly = new Set(['Id']);
    expect(
      await ccIdentifierIsUnique({
        resourceType: 'AWS::Test::Thing',
        identifier: 'x-123',
        attemptedProperties: undefined,
        logicalId: 'Thing',
        stackName: 'MyStack',
        stackInstanceId: undefined,
      })
    ).toBe(false);
  });

  // go-to-k/cdkd#5064: a v13 stack's un-named resource is minted
  // `{stack}-{logicalId}-{12 hex}` (`generateResourceName` under
  // `withStackScope`), which `looksLikeCdkdGeneratedName` only recognizes
  // given the SAME `stackInstanceId` — so `ccIdentifierIsUnique` must forward
  // it rather than always asking the legacy (undefined-id) question.
  it('#5064: a suffixed generated name is recognized only with the record id in hand', async () => {
    const STACK_INSTANCE_ID = '3f2c1d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f';
    const suffixedName = withStackScope(
      { stackName: 'MyStack', stackInstanceId: STACK_INSTANCE_ID, nameGenerations: new Map() },
      () => generateResourceName('Thing', { maxLength: 64 })
    );
    ccSchema.fields = ['Id'];
    ccSchema.readOnly = new Set(['Id']);

    // The id is not in the sent bag at all — only `looksLikeCdkdGeneratedName`
    // can recognize it, and only when it is handed the SAME instance id.
    expect(
      await ccIdentifierIsUnique({
        resourceType: 'AWS::Test::Thing',
        identifier: suffixedName,
        attemptedProperties: {},
        logicalId: 'Thing',
        stackName: 'MyStack',
        stackInstanceId: STACK_INSTANCE_ID,
      })
    ).toBe(false);
    expect(
      await ccIdentifierIsUnique({
        resourceType: 'AWS::Test::Thing',
        identifier: suffixedName,
        attemptedProperties: {},
        logicalId: 'Thing',
        stackName: 'MyStack',
        stackInstanceId: undefined,
      })
    ).toBe(true);
  });

  // go-to-k/cdkd#5064 phase 2: a re-added logical id's create derives a later
  // generation; the journaled op names it, and every generation up to one past
  // it reads as generated -- NOT unique, the safe answer (the resource is kept).
  it('#5064 phase 2: a later generation reads as generated up to the bound, unique past it', async () => {
    const STACK_INSTANCE_ID = '3f2c1d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f';
    const gen3 = withStackScope(
      {
        stackName: 'MyStack',
        stackInstanceId: STACK_INSTANCE_ID,
        nameGenerations: new Map([['Thing', 3]]),
      },
      () => generateResourceName('Thing', { maxLength: 64 })
    );
    ccSchema.fields = ['Id'];
    ccSchema.readOnly = new Set(['Id']);
    const ask = (nameGenerationsThrough: number | undefined) =>
      ccIdentifierIsUnique({
        resourceType: 'AWS::Test::Thing',
        identifier: gen3,
        attemptedProperties: {},
        logicalId: 'Thing',
        stackName: 'MyStack',
        stackInstanceId: STACK_INSTANCE_ID,
        nameGenerationsThrough,
      });
    expect(await ask(3)).toBe(false);
    expect(await ask(4)).toBe(false);
    expect(await ask(2)).toBe(true);
  });
});

describe('resolvePendingCloudControlRequests: what it prints and settles (#3252)', () => {
  it('never prints a value a {{resolve:}} reference put into the identifier', async () => {
    const op = {
      ...pendingOp('Filter', 't1'),
      resourceType: 'AWS::Logs::MetricFilter',
      attemptedProperties: { LogGroupName: '{{resolve:secretsmanager:grp}}', FilterName: 'f' },
    };
    for (const outcome of [
      { status: 'succeeded', identifier: 'TopSecretGroup|f' },
      { status: 'unresolved', error: new Error('CREATE of Filter ... named the resource TopSecretGroup|f') },
    ] as AbandonedRequestOutcome[]) {
      const journal = memoryJournal(journalOf(op));
      const log = logger();
      await resolvePendingCloudControlRequests({
        ...base,
        identifierUnique: () => Promise.resolve(false),
        journal,
        loaded: structuredClone(journal.current()),
        reader: () => readerOf({ t1: outcome }),
        logger: log,
      }).catch((e: unknown) => log.warn(String((e as Error).message)));
      const printed = [...log.info.mock.calls, ...log.warn.mock.calls].map(String).join('\n');
      expect(printed).not.toContain('TopSecretGroup');
    }
  });

  it('a cancelled CREATE that left its resource becomes an orphan, named', async () => {
    const journal = memoryJournal(journalOf(pendingOp('Logs', 't1')));
    const log = logger();
    await resolvePendingCloudControlRequests({
      ...base,
      journal,
      loaded: structuredClone(journal.current()),
      reader: () => readerOf({ t1: { status: 'cancelled', remnant: 'half' } }),
      logger: log,
    });
    expect(journal.current()!.segments[0]!.failedOperations![0]!.physicalId).toBe('half');
    expect(log.warn.mock.calls.join('\n')).toContain('was cancelled');
  });

  it('state holding the logical id under ANOTHER physical id: the made resource is an orphan', async () => {
    const journal = memoryJournal(journalOf(pendingOp('Logs', 't1')));
    const resume = vi.fn(() => true);
    await resolvePendingCloudControlRequests({
      ...base,
      journal,
      loaded: structuredClone(journal.current()),
      stateResources: { Logs: { physicalId: 'imported-other' } },
      resume,
      reader: () => readerOf({ t1: { status: 'succeeded', identifier: 'made' } }),
      logger: logger(),
    });
    expect(resume).not.toHaveBeenCalled();
    expect(journal.current()!.segments[0]!.failedOperations![0]!.physicalId).toBe('made');
  });

  it('a non-unique completed CREATE is never offered to a deploy, and says what to do', async () => {
    const journal = memoryJournal(journalOf(pendingOp('Logs', 't1')));
    const resume = vi.fn(() => true);
    const log = logger();
    await resolvePendingCloudControlRequests({
      ...base,
      identifierUnique: () => Promise.resolve(false),
      journal,
      loaded: structuredClone(journal.current()),
      stateResources: {},
      resume,
      reader: () => readerOf({ t1: { status: 'succeeded', identifier: 'my-group' } }),
      logger: log,
    });
    expect(resume).not.toHaveBeenCalled();
    expect(log.warn.mock.calls.join('\n')).toContain('Adopt it with cdkd import');
    const [op] = journal.current()!.segments[0]!.failedOperations!;
    expect(op!.physicalId).toBe('my-group');
    expect(op!.createdIdentifierUnique).toBeUndefined();
  });

  const named = async (
    answer: boolean | 'unanswered',
    over: { acceptedAt?: number; completedAt?: number; secret?: boolean } = {}
  ) => {
    const { acceptedAt = 100, completedAt = 200, secret = false } = over;
    const op = pendingOp('Logs', 't1');
    op.pendingCloudControlRequest = {
      requestToken: 't1',
      abandonedAt: 1,
      ...(acceptedAt > 0 && { acceptedAt }),
    };
    if (secret) op.attemptedProperties = { Name: '{{resolve:secretsmanager:s}}' };
    const journal = memoryJournal(journalOf(op));
    const resume = vi.fn(() => true);
    const createdByRequest = vi.fn(async () => answer);
    const error = await resolvePendingCloudControlRequests({
      ...base,
      identifierUnique: () => Promise.resolve(false),
      journal,
      loaded: structuredClone(journal.current()),
      stateResources: {},
      resume,
      reader: () => ({
        ...readerOf({
          t1: {
            status: 'succeeded',
            identifier: 'my-group',
            ...(completedAt > 0 && { completedAt }),
          },
        }),
        createdByRequest,
      }),
      logger: logger(),
    }).then(
      () => undefined,
      (e: unknown) => e as Error
    );
    return { resume, createdByRequest, error, journal };
  };

  it('resumes a named create whose creation time proves it is the request’s (#9977)', async () => {
    const { resume, createdByRequest } = await named(true);
    expect(createdByRequest).toHaveBeenCalledExactlyOnceWith('AWS::Logs::LogGroup', 'my-group', 100, 200);
    expect(resume).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'my-group', {
      acceptedAt: 100,
      completedAt: 200,
    });
  });

  it('keeps the request and refuses when AWS does not answer the read of a named create (#9977)', async () => {
    const { resume, error, journal } = await named('unanswered');
    expect(resume).not.toHaveBeenCalled();
    expect(error).toMatchObject({ code: 'CC_PENDING_REQUEST_UNRESOLVED' });
    expect(journal.writes).toBe(0);
    expect(
      journal.current()!.segments[0]!.failedOperations![0]!.pendingCloudControlRequest
    ).toMatchObject({ requestToken: 't1', acceptedAt: 100 });
  });

  it('never resumes a named create without that proof (#9977)', async () => {
    expect((await named(false)).resume).not.toHaveBeenCalled();
    for (const over of [{ acceptedAt: 0 }, { completedAt: 0 }, { secret: true }]) {
      const { resume, createdByRequest } = await named(true, over);
      expect(createdByRequest).not.toHaveBeenCalled();
      expect(resume).not.toHaveBeenCalled();
    }
  });
});
