import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { StackState } from '../../../src/types/state.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { LockManager } from '../../../src/state/lock-manager.js';
import type { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import type { AwsClients } from '../../../src/utils/aws-clients.js';

vi.mock('../../../src/utils/logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/utils/logger.js')>();
  const quiet = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    setLevel: vi.fn(),
    child: (): unknown => quiet,
  };
  return { ...actual, getLogger: () => quiet };
});
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({ getProviderFor: vi.fn() })),
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(() => ({ destroy: vi.fn() })),
  setAwsClients: vi.fn(),
  getAwsClients: vi.fn(),
}));
vi.mock('../../../src/utils/live-renderer.js', () => {
  const renderer = {
    start: vi.fn(),
    stop: vi.fn(),
    addTask: vi.fn(),
    removeTask: vi.fn(),
    updateTaskLabel: vi.fn(),
    printAbove: (write: () => void) => write(),
  };
  return { getLiveRenderer: () => renderer };
});

import { runDestroyForStack } from '../../../src/cli/commands/destroy-runner.js';
import { STATE_RESOURCES_MALFORMED } from '../../../src/state/malformed-resources-bag.js';
import { CdkdError } from '../../../src/utils/error-handler.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';
import { getLogger } from '../../../src/utils/logger.js';

const REGION = 'us-east-1';
const STACK = 'TestStack';

const MALFORMED: Array<[string, unknown]> = [
  ['a number container', 5],
  ['a plain object container', {}],
  ['an object carrying length', { length: 1 }],
  ['a string container', 'abc'],
  ['a null container', null],
  ['an empty-string container', ''],
  ['an object carrying a zero length', { length: 0 }],
];

function stateWith(orphans: unknown, resources: Record<string, unknown> = {}): StackState {
  return {
    version: 9,
    stackName: STACK,
    region: REGION,
    resources: resources as StackState['resources'],
    outputs: {},
    orphans: orphans as StackState['orphans'],
    lastModified: 1,
  };
}

function makeCtx(recheckState?: StackState) {
  const deleteState = vi.fn().mockResolvedValue(undefined);
  const acquireLock = vi.fn().mockResolvedValue(true);
  const releaseLock = vi.fn().mockResolvedValue(undefined);
  const listStacks = vi.fn().mockResolvedValue([]);
  const getProviderFor = vi.fn();
  const getState = vi
    .fn()
    .mockResolvedValue(recheckState ? { state: recheckState, migrationPending: false } : null);
  return {
    deleteState,
    acquireLock,
    releaseLock,
    getState,
    getProviderFor,
    ctx: {
      stateBackend: {
        getState,
        loadCreateTokenLedger: vi.fn(async () => null),
        deleteState,
        saveState: vi.fn(),
        listStacks,
      } as unknown as S3StateBackend,
      lockManager: {
        acquireLock,
        releaseLock,
        getLockInfo: vi.fn().mockResolvedValue(null),
      } as unknown as LockManager,
      providerRegistry: { getProviderFor } as unknown as ProviderRegistry,
      baseAwsClients: {} as AwsClients,
      baseRegion: REGION,
      stateBucket: 'test-bucket',
      exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
      skipConfirmation: true,
    } as unknown as Parameters<typeof runDestroyForStack>[2],
  };
}

describe('runDestroyForStack refuses a malformed `orphans` container (go-to-k/cdkd#3379)', () => {
  beforeEach(() => vi.clearAllMocks());

  for (const [label, orphans] of MALFORMED) {
    it(`refuses ${label} at the entry read, deleting nothing`, async () => {
      const h = makeCtx();
      const thrown = await runDestroyForStack(STACK, stateWith(orphans), h.ctx).catch(
        (e: unknown) => e
      );
      expect(thrown).toBeInstanceOf(CdkdError);
      expect((thrown as CdkdError).code).toBe(STATE_RESOURCES_MALFORMED);
      expect((thrown as CdkdError).message).toContain("'orphans'");
      expect((thrown as CdkdError).message).toContain('DELETES state');
      expect((thrown as CdkdError).message).toContain('cdkd state orphan');
      expect(
        h.deleteState,
        'the destroy deleted the record before refusing, so its orphan evidence is gone'
      ).not.toHaveBeenCalled();
      expect(h.acquireLock).not.toHaveBeenCalled();
      expect(h.getProviderFor).not.toHaveBeenCalled();
    });
  }

  it('refuses when only the UNDER-LOCK re-read carries the damaged container', async () => {
    const h = makeCtx(stateWith('abc'));
    const thrown = await runDestroyForStack(STACK, stateWith([]), h.ctx).catch((e: unknown) => e);
    expect(thrown).toBeInstanceOf(CdkdError);
    expect((thrown as CdkdError).code).toBe(STATE_RESOURCES_MALFORMED);
    expect(
      (thrown as CdkdError).message,
      'the refusal does not name `orphans`, so this passes on some other guard and the ' +
        're-read is still unguarded'
    ).toContain("'orphans'");
    expect((thrown as CdkdError).message).toContain('DELETES state');
    expect(h.deleteState).not.toHaveBeenCalled();
    expect(h.acquireLock).toHaveBeenCalled();
    expect(h.getState).toHaveBeenCalled();
    expect(h.releaseLock, 'the lock is stranded').toHaveBeenCalled();
  });

  it.each([
    ['null', null],
    ['an empty string', ''],
    ['an object carrying a zero length', { length: 0 }],
  ])('refuses %s at the re-read, a shape that would reach deleteState', async (_label, orphans) => {
    const h = makeCtx(stateWith(orphans));
    const thrown = await runDestroyForStack(STACK, stateWith([]), h.ctx).catch((e: unknown) => e);
    expect(thrown).toBeInstanceOf(CdkdError);
    expect((thrown as CdkdError).message).toContain("'orphans'");
    expect((thrown as CdkdError).message).toContain('DELETES state');
    expect(
      h.deleteState,
      'the destroy deleted the record the re-read exists to protect'
    ).not.toHaveBeenCalled();
    expect(h.acquireLock).toHaveBeenCalled();
  });

  it('marks the refusal non-retryable — a retry cannot change a persisted record', async () => {
    const h = makeCtx();
    const thrown = await runDestroyForStack(STACK, stateWith(5), h.ctx).catch((e: unknown) => e);
    expect(isMarkedNonRetryable(thrown)).toBe(true);
  });

  it('CONTROL: a readable or absent container runs to the delete', async () => {
    const usableRow = {
      logicalId: 'A',
      orphanedAt: 1,
      state: { physicalId: 'live-a', resourceType: 'AWS::SQS::Queue', properties: {} },
    };
    for (const orphans of [[], [usableRow], undefined]) {
      vi.clearAllMocks();
      const h = makeCtx(stateWith(orphans));
      const thrown = await runDestroyForStack(STACK, stateWith(orphans), h.ctx).catch(
        (e: unknown) => e
      );
      const message = thrown instanceof CdkdError ? thrown.message : '';
      expect(message).not.toContain("'orphans'");
      // The row needs a `state`, or the row guard refuses it and this container control never
      // reaches the delete.
      expect(
        h.deleteState,
        'the control never reached the delete, so it proves nothing'
      ).toHaveBeenCalled();
    }
  });
});

describe('runDestroyForStack refuses an unusable orphan ROW (go-to-k/cdkd#3500)', () => {
  beforeEach(() => vi.clearAllMocks());

  const healthy = {
    logicalId: 'Keep',
    orphanedAt: 1,
    state: { physicalId: 'live-keep', resourceType: 'AWS::SQS::Queue', properties: {} },
  };

  const UNUSABLE: Array<[string, unknown]> = [
    ['a null row', null],
    ['a number row', 5],
    ['a row with no `state`', { logicalId: 'Gone', orphanedAt: 1 }],
    ['a row whose `logicalId` is not a string', { logicalId: 5, orphanedAt: 1, state: healthy.state }],
    [
      'a row whose `state.properties` is not an object',
      {
        logicalId: 'Gone',
        orphanedAt: 1,
        state: { physicalId: 'p', resourceType: 'AWS::SQS::Queue', properties: 'abcdef' },
      },
    ],
    ['an empty-object row', {}],
    [
      "a row whose `state.physicalId` is the EMPTY string",
      {
        logicalId: 'Gone',
        orphanedAt: 1,
        state: { physicalId: '', resourceType: 'AWS::SQS::Queue', properties: {} },
      },
    ],
    [
      'a row whose `state.attributes` is not an object',
      {
        logicalId: 'Gone',
        orphanedAt: 1,
        state: {
          physicalId: 'p',
          resourceType: 'AWS::SQS::Queue',
          properties: {},
          attributes: 'abcdef',
        },
      },
    ],
  ];

  for (const [label, row] of UNUSABLE) {
    it(`refuses ${label} at the entry read, deleting nothing`, async () => {
      const h = makeCtx();
      const thrown = await runDestroyForStack(
        STACK,
        stateWith([healthy, row], { A: { physicalId: 'a', resourceType: 'AWS::SQS::Queue', properties: {} } }),
        h.ctx
      ).catch((e: unknown) => e);
      expect(thrown).toBeInstanceOf(CdkdError);
      expect((thrown as CdkdError).code).toBe(STATE_RESOURCES_MALFORMED);
      expect((thrown as CdkdError).message).toContain('rollback-orphan record(s)');
      expect((thrown as CdkdError).message).toContain('DELETES state');
      expect((thrown as CdkdError).message).not.toContain("has no readable 'orphans' list");
      expect(
        h.deleteState,
        'the destroy removed the record it could not fully read'
      ).not.toHaveBeenCalled();
    });
  }

  it('refuses when only the UNDER-LOCK re-read carries the unusable row', async () => {
    const h = makeCtx(stateWith([healthy, 5]));
    const thrown = await runDestroyForStack(STACK, stateWith([]), h.ctx).catch((e: unknown) => e);
    expect(thrown, 're-read rows are unguarded').toBeInstanceOf(CdkdError);
    expect((thrown as CdkdError).message).toContain('rollback-orphan record(s)');
    expect(h.deleteState).not.toHaveBeenCalled();
    expect(h.acquireLock).toHaveBeenCalled();
    expect(h.getState).toHaveBeenCalled();
    expect(h.releaseLock, 'the lock is stranded').toHaveBeenCalled();
  });

  const twin = (physicalId: string) => ({
    logicalId: 'Twin',
    orphanedAt: 1,
    state: { physicalId, resourceType: 'AWS::SQS::Queue', properties: {} },
  });

  it('refuses two healthy rows sharing a `logicalId` at the entry read, naming both', async () => {
    const h = makeCtx();
    const thrown = await runDestroyForStack(
      STACK,
      stateWith([healthy, twin('live-1'), twin('live-2')], {
        A: { physicalId: 'a', resourceType: 'AWS::SQS::Queue', properties: {} },
      }),
      h.ctx
    ).catch((e: unknown) => e);
    expect(thrown).toBeInstanceOf(CdkdError);
    expect((thrown as CdkdError).code).toBe(STATE_RESOURCES_MALFORMED);
    const message = (thrown as CdkdError).message;
    expect(message).toContain('DELETES state');
    expect(message).toContain('2 rollback-orphan record(s)');
    expect(message).toContain('Twin, Twin');
    expect(message).toContain('rows sharing one');
    expect(h.deleteState).not.toHaveBeenCalled();
    expect(h.acquireLock).not.toHaveBeenCalled();
  });

  it('refuses two rows sharing a `logicalId` when only the UNDER-LOCK re-read carries them', async () => {
    const h = makeCtx(stateWith([twin('live-1'), twin('live-2')]));
    const thrown = await runDestroyForStack(STACK, stateWith([]), h.ctx).catch((e: unknown) => e);
    expect(thrown, 're-read rows sharing an id are unguarded').toBeInstanceOf(CdkdError);
    expect((thrown as CdkdError).message).toContain('Twin, Twin');
    expect(h.deleteState).not.toHaveBeenCalled();
    expect(h.acquireLock).toHaveBeenCalled();
    expect(h.getState).toHaveBeenCalled();
    expect(h.releaseLock, 'the lock is stranded').toHaveBeenCalled();
  });

  it('CONTROL: the same two rows under DISTINCT ids run to the delete', async () => {
    const distinct = [twin('live-1'), { ...twin('live-2'), logicalId: 'Other' }];
    const h = makeCtx(stateWith(distinct));
    const outcome = await runDestroyForStack(STACK, stateWith(distinct), h.ctx).catch(
      (e: unknown) => e as Error
    );
    expect(outcome, `refused distinct ids: ${String(outcome)}`).not.toBeInstanceOf(Error);
    expect(h.deleteState, 'the control never deleted, so it proves nothing').toHaveBeenCalled();
  });

  it('CONTROL: a list whose every row is usable runs to the delete', async () => {
    const h = makeCtx(stateWith([]));
    const outcome = await runDestroyForStack(STACK, stateWith([]), h.ctx).catch(
      (e: unknown) => e as Error
    );
    expect(outcome, `refused a usable list: ${String(outcome)}`).not.toBeInstanceOf(Error);
    expect(h.deleteState, 'the control never deleted, so it proves nothing').toHaveBeenCalled();

    vi.clearAllMocks();
    const populated = makeCtx(stateWith([healthy]));
    const second = await runDestroyForStack(STACK, stateWith([healthy]), populated.ctx).catch(
      (e: unknown) => e as Error
    );
    expect(second, `refused a usable populated list: ${String(second)}`).not.toBeInstanceOf(Error);
  });

  it('REFUSES a row with no `physicalId` rather than listing a blank field', async () => {
    const noPhysicalId = {
      logicalId: 'A',
      orphanedAt: 1,
      state: { resourceType: 'AWS::SQS::Queue', properties: {} },
    };
    const h = makeCtx();
    const thrown = await runDestroyForStack(
      STACK,
      stateWith([noPhysicalId], { Db: { physicalId: 'p', resourceType: 'AWS::RDS::DBInstance', properties: {} } }),
      h.ctx
    ).catch((e: unknown) => e);
    expect(thrown, 'the row was accepted, so the listing prints a blank field').toBeInstanceOf(
      CdkdError
    );
    expect((thrown as CdkdError).message).toContain('rollback-orphan record(s)');
    expect((thrown as CdkdError).message).toContain("'physicalId'");
    expect(h.deleteState).not.toHaveBeenCalled();
  });

  it('SANITIZES the RESOURCES half of the same banner, where the rows really are deleted', async () => {
    const forged =
      'Real\n  - DeleteMe (AWS::S3::Bucket)\n\n5 resource(s) are still in AWS from an earlier failed deploy.';
    const h = makeCtx();
    await runDestroyForStack(
      STACK,
      stateWith([], {
        [forged]: {
          physicalId: 'p',
          resourceType: `AWS::SQS::Queue${String.fromCharCode(0x1b)}[2K`,
          properties: {},
        },
      }),
      h.ctx
    ).catch(() => undefined);
    const rows = (getLogger().info as unknown as { mock: { calls: unknown[][] } }).mock.calls
      .map((args) => String(args[0]))
      .filter((line) => line.startsWith('  - '));
    expect(rows, 'the resource row was never listed, or listed more than once').toHaveLength(1);
    expect(rows[0], 'the forged newline survived, so the row can still BREAK').not.toContain('\n');
    expect(rows[0], 'the escape run reached the terminal').not.toContain(String.fromCharCode(0x1b));
    expect(rows[0]).toContain('Real');
  });

  it('SANITIZES all THREE listing fields, and cuts none of an identifier', async () => {
    const esc = String.fromCharCode(0x1b);
    // Keep the id long AND non-ASCII: `displayIdent` cuts both, and an all-ASCII id would not
    // catch `asciiOnly`.
    const longId = `/app/\u6771\u4eac/${'p'.repeat(1003)}`;
    expect(longId).toHaveLength(1011);
    const hostile = {
      logicalId: `Keep-\u6771\u4eac\nBOGUS ID ROW${esc}[2K`,
      orphanedAt: 1,
      state: {
        resourceType: `AWS::SQS::Queue\nBOGUS TYPE ROW${esc}[2K`,
        physicalId: `${longId}\nBOGUS PID ROW${esc}[2K`,
        properties: {},
      },
    };
    const h = makeCtx(stateWith([hostile]));
    await runDestroyForStack(STACK, stateWith([hostile]), h.ctx);
    const printed = (getLogger().info as unknown as { mock: { calls: unknown[][] } }).mock.calls
      .map((args) => String(args[0]))
      .join('\n');
    expect(printed, 'the row was never listed, or its id was cut').toContain('Keep-\u6771\u4eac');
    expect(printed, 'a legitimate long physicalId was cut out of the only notice').toContain(
      longId
    );
    expect(printed).not.toContain('[cut:');
    // Filter log calls, not lines of the joined output: a line filter drops the continuation a
    // surviving newline produces.
    const rows = (getLogger().info as unknown as { mock: { calls: unknown[][] } }).mock.calls
      .map((args) => String(args[0]))
      .filter((line) => line.startsWith('  - '));
    expect(rows, 'the row was listed more than once, or not at all').toHaveLength(1);
    expect(rows[0], 'the injected newline survived, so the row can still BREAK').not.toContain('\n');
    expect(rows[0], 'the sanitized row lost the resource type').toContain('AWS::SQS::Queue');
    // Check only the row for ESC: cdkd's success line is legitimately coloured.
    expect(rows[0], 'the escape run reached the terminal').not.toContain(
      String.fromCharCode(0x1b)
    );
  });
});
