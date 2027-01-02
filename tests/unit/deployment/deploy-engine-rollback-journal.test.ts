import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { getStackRecords } from '../../../src/deployment/stack-records-scope.js';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import {
  performRollback,
  settleJournalAfterCleanRollback,
  settleJournalAfterSuccess,
} from '../../../src/deployment/deploy-engine/rollback.js';
import { getLogger } from '../../../src/utils/logger.js';
import { buildProgram } from '../../../src/cli/program.js';
import {
  setPasteableRunFlags,
  setPasteableVerbFlags,
} from '../../../src/utils/pasteable-run-context.js';
import {
  withSkipPrefix,
  withStackScope,
  generateResourceName,
} from '../../../src/provisioning/resource-name.js';
import { markRefusedBeforeApplying } from '../../../src/deployment/prior-attempt-scope.js';
import { markReplayMayCollide } from '../../../src/deployment/retryable-errors.js';
import { markCreatedBeforeFailure } from '../../../src/provisioning/auxiliary-failure.js';
import {
  reportCreatedResource,
  retractCreatedResource,
} from '../../../src/provisioning/created-resource-sink.js';
import { classifyFailedOp } from '../../../src/deployment/rollback-executor.js';
import {
  forgetRevertRefusals,
  keptForRefusedReaders,
  noteKeptForRefusedReaders,
  noteRevertFailure,
  revertsRefusedAsInvalid,
} from '../../../src/deployment/rollback-executor/invalid-refusals.js';
import { markWaitAbandoned } from '../../../src/provisioning/wait-abandoned.js';
import { ProvisioningError, ResourceTimeoutError } from '../../../src/utils/error-handler.js';

// go-to-k/cdkd#6969: a template-removal DELETE that merely fails is kept and the
// deploy completes, so a case needing a JOURNALED failed DELETE fails it the way
// that still fails the deploy: its own --resource-timeout fired.
const deleteDeadline = (logicalId: string, type: string): ResourceTimeoutError =>
  new ResourceTimeoutError(logicalId, type, 'us-east-1', 1_000, 'DELETE', 1_000);
import { RESOURCE_NOT_FOUND, type CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, ResourceState, StackState } from '../../../src/types/state.js';
import type { FailedOperation } from '../../../src/deployment/rollback-executor.js';
import { parseRollbackJournal, type RollbackSegmentReason } from '../../../src/types/rollback-journal.js';
import { PREVIOUS_RUN_OUTCOME } from '../../../src/deployment/previous-run-outcome.js';
import { ccAlreadyExistsError } from '../_aws-sdk-error.js';

// No real AWS client: the create-only DescribeType prefetch reads the
// process-global client factory (see _inert-cloudformation-client.ts).
vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('./_inert-cloudformation-client.js')).withInertCloudFormationClient(importOriginal)
);

// go-to-k/cdkd#3252: the takeover needs a UNIQUE identifier, judged from the
// type's registry schema; these tests pin it (a minted `Id`).
const ccSchema = vi.hoisted(() => ({
  fields: ['Id'] as readonly string[] | undefined,
  readOnly: new Set(['Id']) as ReadonlySet<string> | undefined,
}));
vi.mock('../../../src/provisioning/cc-import-identifier.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/provisioning/cc-import-identifier.js')>()),
  getPrimaryIdentifierFields: () => Promise.resolve(ccSchema.fields),
}));
vi.mock('../../../src/provisioning/read-only-properties.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/provisioning/read-only-properties.js')>()),
  getTopLevelReadOnlyProperties: () => Promise.resolve(ccSchema.readOnly),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const l = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => l,
  };
  return { getLogger: () => l };
});

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  IntrinsicFunctionResolver: vi.fn(() => ({
    getPhysicalIdFallbackCount: vi.fn().mockReturnValue(0),
    resetPhysicalIdFallbackCount: vi.fn(),
    resolve: vi.fn().mockImplementation((props: unknown) => Promise.resolve(props)),
    resolveParameters: vi.fn().mockReturnValue({}),
    evaluateConditions: vi.fn().mockResolvedValue({}),
  })),
}));

vi.mock('../../../src/provisioning/cloud-control-provider.js', async (importOriginal) => ({
  // The error class stays real: go-to-k/cdkd#4690's `--replace` case throws one.
  CloudControlOperationFailedError: (
    await importOriginal<typeof import('../../../src/provisioning/cloud-control-provider.js')>()
  ).CloudControlOperationFailedError,
  CloudControlProvider: { isSupportedResourceType: vi.fn(() => true) },
}));

describe('DeployEngine — rollback journal (issue #1183)', () => {
  const stackName = 'journal-test';

  let journal: {
    appendRollbackJournalSegment: ReturnType<typeof vi.fn>;
    deleteRollbackJournal: ReturnType<typeof vi.fn>;
    loadRollbackJournal: ReturnType<typeof vi.fn>;
    purgeRollbackJournalVersions: ReturnType<typeof vi.fn>;
    rollbackJournalReadAbsent: ReturnType<typeof vi.fn>;
    warmConnections: ReturnType<typeof vi.fn>;
    markRollbackJournalSuperseded: ReturnType<typeof vi.fn>;
    popRollbackJournalSegment: ReturnType<typeof vi.fn>;
    reduceRollbackJournalToFailedOperations: ReturnType<typeof vi.fn>;
    dropRollbackJournalFailedOperations: ReturnType<typeof vi.fn>;
    rewriteRollbackJournalFailedOperations: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  function makeChange(logicalId: string): ResourceChange {
    return {
      logicalId,
      changeType: 'CREATE',
      resourceType: 'AWS::S3::Bucket',
      desiredProperties: {},
      propertyChanges: [],
    } as unknown as ResourceChange;
  }

  function buildEngine(opts: {
    changes: Map<string, ResourceChange>;
    deps: Record<string, string[]>;
    failOn?: Set<string>;
    noRollback?: boolean;
    currentEtag?: string;
    currentResources?: Record<string, ResourceState>;
    eventRecorder?: { record: (e: unknown) => void; runId?: string };
    crossPrefixHolder?: (stackName: string) => Promise<unknown>;
    /** Extra `DeployEngine` options (go-to-k/cdkd#4690: `replace`). */
    engineOptions?: Record<string, unknown>;
    /** The error a `failOn` create rejects with (go-to-k/cdkd#7367). */
    failWith?: (logicalId: string) => Error;
  }) {
    const provider = {
      create: vi.fn().mockImplementation((logicalId: string) =>
        opts.failOn?.has(logicalId)
          ? Promise.reject(opts.failWith?.(logicalId) ?? new Error(`create failed: ${logicalId}`))
          : Promise.resolve({ physicalId: `phys-${logicalId}`, attributes: {} })
      ),
      update: vi.fn().mockResolvedValue({ physicalId: 'phys-x', wasReplaced: false }),
      delete: vi.fn().mockResolvedValue(undefined),
      resourceIdentity: vi.fn().mockResolvedValue('created-token'),
    };

    const currentState: StackState = {
      version: 8,
      stackName,
      region: 'us-east-1',
      resources: opts.currentResources ?? {},
      outputs: {},
      lastModified: Date.now(),
    };

    journal = {
      appendRollbackJournalSegment: vi.fn().mockResolvedValue(undefined),
      deleteRollbackJournal: vi.fn().mockResolvedValue(undefined),
      loadRollbackJournal: vi.fn().mockResolvedValue(null),
      purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
      rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
      warmConnections: vi.fn().mockResolvedValue(undefined),
      markRollbackJournalSuperseded: vi.fn().mockResolvedValue(undefined),
      popRollbackJournalSegment: vi.fn().mockResolvedValue(0),
      reduceRollbackJournalToFailedOperations: vi.fn().mockResolvedValue(1),
      dropRollbackJournalFailedOperations: vi.fn().mockResolvedValue(1),
      rewriteRollbackJournalFailedOperations: vi.fn().mockResolvedValue(1),
    };

    const mockStateBackend = {
      getState: vi.fn().mockResolvedValue(
        opts.currentEtag === undefined ? null : { state: currentState, etag: opts.currentEtag }
      ),
      saveState: vi.fn().mockResolvedValue('etag-1'),
      // go-to-k/cdkd#7523: a retried save finds this process's own write.
      readOwnStateWrite: vi.fn().mockResolvedValue({ kind: 'own', etag: 'etag-own' }),
      stackRef: vi.fn((stack: string, region: string) => `${stack} (${region})`),
      stackInstanceIdForFirstWrite: vi
        .fn()
        .mockResolvedValue('00000000-0000-4000-8000-000000000000'),
      // go-to-k/cdkd#4600: the bucket-wide ownership scan before an orphan delete.
      listStacks: vi.fn().mockResolvedValue([]),
      ...journal,
    };

    const mockLockManager = {
      acquireLockWithRetry: vi.fn().mockResolvedValue(true),
      listRetiringExports: vi.fn(async () => undefined),
      releaseLock: vi.fn().mockResolvedValue(undefined),
    };
    const mockDagBuilder = {
      buildGraph: vi.fn().mockReturnValue({}),
      getExecutionLevels: vi.fn().mockReturnValue([Object.keys(opts.deps)]),
      getDirectDependencies: vi.fn((_dag: unknown, id: string) => opts.deps[id] ?? []),
    };
    const mockDiffCalculator = {
      calculateDiff: vi.fn().mockResolvedValue(opts.changes),
      hasChanges: vi.fn().mockReturnValue(true),
      filterByType: vi.fn().mockImplementation((changes: Map<string, ResourceChange>, type: string) =>
        [...changes.values()].filter((c) => c.changeType === type)
      ),
    };
    const mockProviderRegistry = {
      getProvider: vi.fn().mockReturnValue(provider),
      getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      getCloudControlProvider: vi.fn(),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
    };

    return new DeployEngine(
      mockStateBackend as never,
      mockLockManager as never,
      mockDagBuilder as never,
      mockDiffCalculator as never,
      mockProviderRegistry as never,
      {
        concurrency: 4,
        noRollback: opts.noRollback ?? false,
        roleArn: 'arn:aws:iam::1:role/r',
        ...(opts.eventRecorder && { eventRecorder: opts.eventRecorder as never }),
        ...(opts.crossPrefixHolder && { crossPrefixHolder: opts.crossPrefixHolder as never }),
        ...opts.engineOptions,
      },
      'us-east-1'
    );
  }

  const template: CloudFormationTemplate = {
    Resources: { A: { Type: 'AWS::S3::Bucket', Properties: {} }, B: { Type: 'AWS::S3::Bucket', Properties: {} } },
  };

  it('writes a no-rollback-failure segment when --no-rollback deploy fails', async () => {
    const changes = new Map([
      ['A', makeChange('A')],
      ['B', makeChange('B')],
    ]);
    const engine = buildEngine({ changes, deps: { A: [], B: [] }, failOn: new Set(['B']), noRollback: true, currentEtag: 'e0' });
    await expect(engine.deploy(stackName, template)).rejects.toThrow();
    expect(journal.appendRollbackJournalSegment).toHaveBeenCalledOnce();
    const seg = journal.appendRollbackJournalSegment.mock.calls[0]![2];
    expect(seg.reason).toBe('no-rollback-failure');
    expect(seg.initialDeploy).toBe(false);
    expect(seg.roleArn).toBe('arn:aws:iam::1:role/r');
    // Only the successfully-created A is in the segment.
    expect(seg.operations.map((o: { logicalId: string }) => o.logicalId)).toEqual(['A']);
  });

  it('journals no secret an older cdkd stored from a redacted sibling (go-to-k/cdkd#8931)', async () => {
    const rule = { IpProtocol: 'tcp', FromPort: 443, ToPort: 443 };
    const group = {
      physicalId: 'sg-1',
      resourceType: 'AWS::EC2::SecurityGroup',
      properties: { GroupDescription: 'a' },
      observedProperties: {
        GroupDescription: 'a',
        SecurityGroupIngress: [{ ...rule, CidrIp: '198.51.100.7/32' }],
      },
    } as unknown as ResourceState;
    const sibling = {
      physicalId: 'sg-1|tcp|443|443',
      resourceType: 'AWS::EC2::SecurityGroupIngress',
      properties: { ...rule, GroupId: 'sg-1', CidrIp: '***' },
    } as unknown as ResourceState;
    const update = {
      logicalId: 'A',
      changeType: 'UPDATE',
      resourceType: 'AWS::EC2::SecurityGroup',
      currentProperties: { GroupDescription: 'a' },
      desiredProperties: { GroupDescription: 'a', Tags: [{ Key: 'k', Value: 'v' }] },
      propertyChanges: [{ path: 'Tags', requiresReplacement: false }],
    } as unknown as ResourceChange;
    const engine = buildEngine({
      changes: new Map([
        ['A', update],
        ['B', makeChange('B')],
      ]),
      deps: { A: [], B: ['A'] },
      failOn: new Set(['B']),
      noRollback: true,
      currentEtag: 'e0',
      currentResources: { A: group, Sibling: sibling },
    });
    await expect(
      engine.deploy(stackName, {
        Resources: {
          A: { Type: 'AWS::EC2::SecurityGroup', Properties: {} },
          B: { Type: 'AWS::S3::Bucket', Properties: {} },
        },
      })
    ).rejects.toThrow();
    const text = JSON.stringify(journal.appendRollbackJournalSegment.mock.calls);
    expect(text).toContain('"physicalId":"sg-1"');
    expect(text).not.toContain('198.51.100.7');
  });

  // Issue #4018: `cdkd rollback` replays the segment under the prefix flag the
  // deploy's providers derived names with, so the segment must carry the flag
  // of the deploy's OWN scope -- both values, since either default would pass
  // one of them.
  it.each([true, false])(
    'records the deploy scope skip-prefix flag (%s) on the segment',
    async (skip) => {
      const changes = new Map([
        ['A', makeChange('A')],
        ['B', makeChange('B')],
      ]);
      const engine = buildEngine({ changes, deps: { A: [], B: [] }, failOn: new Set(['B']), noRollback: true, currentEtag: 'e0' });
      await expect(withSkipPrefix(skip, () => engine.deploy(stackName, template))).rejects.toThrow();
      expect(journal.appendRollbackJournalSegment).toHaveBeenCalledOnce();
      expect(journal.appendRollbackJournalSegment.mock.calls[0]![2].skipPrefix).toBe(skip);
    }
  );

  it('marks initialDeploy true when the failed deploy was the first deploy', async () => {
    const changes = new Map([
      ['A', makeChange('A')],
      ['B', makeChange('B')],
    ]);
    const engine = buildEngine({ changes, deps: { A: [], B: [] }, failOn: new Set(['B']), noRollback: true, currentEtag: undefined });
    await expect(engine.deploy(stackName, template)).rejects.toThrow();
    const seg = journal.appendRollbackJournalSegment.mock.calls[0]![2];
    expect(seg.initialDeploy).toBe(true);
  });

  // Note: the `interrupted` (SIGINT) journal-write reason is exercised
  // end-to-end by the `rollback-command` integ fixture and shares the exact
  // `writeRollbackJournalSegment` helper the `no-rollback-failure` /
  // `auto-rollback-started` paths above use (only the reason literal +
  // initialDeploy differ). A unit test that emits a real `process.emit('SIGINT')`
  // races the test runner's own SIGINT listeners, so it is deliberately not
  // added here.

  it('a NO-CHANGE successful deploy also deletes a pre-existing journal (issue #1208)', async () => {
    // The typical fix-forward for a retained failed-only journal is removing
    // the failed resource from the template — which diffs as NO changes.
    // Without the no-change-path delete, the journal (and its note) would
    // linger indefinitely.
    const changes = new Map<string, ResourceChange>();
    const engine = buildEngine({ changes, deps: {}, currentEtag: 'e0' });
    (
      engine as unknown as {
        diffCalculator: { hasChanges: ReturnType<typeof vi.fn> };
      }
    ).diffCalculator.hasChanges.mockReturnValue(false);
    await engine.deploy(stackName, template);
    expect(journal.deleteRollbackJournal).toHaveBeenCalledWith(stackName, 'us-east-1');
  });

  it('a successful deploy deletes a pre-existing journal (fix-forward succeeded)', async () => {
    const changes = new Map([
      ['A', makeChange('A')],
      ['B', makeChange('B')],
    ]);
    const engine = buildEngine({ changes, deps: { A: [], B: [] }, currentEtag: 'e0' });
    await engine.deploy(stackName, template); // no failOn → succeeds
    expect(journal.deleteRollbackJournal).toHaveBeenCalledWith(stackName, 'us-east-1');
    expect(journal.appendRollbackJournalSegment).not.toHaveBeenCalled();
  });

  // go-to-k/cdkd#4402: the success delete is a segment removal too; when it
  // fails, this run's completed ops must still supersede older failed attempts.
  it('a successful deploy whose journal DELETE fails carries its completed ids onto the journal', async () => {
    const changes = new Map([
      ['A', makeChange('A')],
      ['B', makeChange('B')],
    ]);
    const engine = buildEngine({ changes, deps: { A: [], B: [] }, currentEtag: 'e0' });
    // The real backend REPORTS a failed DeleteObject (it never throws).
    journal.deleteRollbackJournal.mockResolvedValue(false);

    await engine.deploy(stackName, template);

    expect(journal.markRollbackJournalSuperseded).toHaveBeenCalledTimes(1);
    const [stack, region, ids] = journal.markRollbackJournalSuperseded.mock.calls[0]!;
    expect([stack, region]).toEqual([stackName, 'us-east-1']);
    expect([...(ids as string[])].sort()).toEqual(['A', 'B']);
  });

  it('a journal delete that THROWS (client setup) also marks', async () => {
    const engine = buildEngine({ changes: new Map([['A', makeChange('A')]]), deps: { A: [] }, currentEtag: 'e0' });
    journal.deleteRollbackJournal.mockRejectedValue(new Error('no client'));

    await engine.deploy(stackName, template);

    expect(journal.markRollbackJournalSuperseded).toHaveBeenCalledWith(stackName, 'us-east-1', ['A']);
  });

  it('a successful deploy whose journal delete succeeds writes no marker', async () => {
    const engine = buildEngine({ changes: new Map([['A', makeChange('A')]]), deps: { A: [] }, currentEtag: 'e0' });
    journal.deleteRollbackJournal.mockResolvedValue(true);

    await engine.deploy(stackName, template);

    expect(journal.markRollbackJournalSuperseded).not.toHaveBeenCalled();
  });

  it('a journal-write failure warns but does not mask the original deploy error', async () => {
    const changes = new Map([
      ['A', makeChange('A')],
      ['B', makeChange('B')],
    ]);
    const engine = buildEngine({ changes, deps: { A: [], B: [] }, failOn: new Set(['B']), noRollback: true, currentEtag: 'e0' });
    journal.appendRollbackJournalSegment.mockRejectedValueOnce(new Error('S3 down'));
    // The original create-failure still propagates (not the journal error).
    await expect(engine.deploy(stackName, template)).rejects.toThrow(/FailingQueue|create failed|Failed to create resource B|B/);
  });

  it('clean auto-rollback keeps a failed-only segment for --revert-failed (issue #1208)', async () => {
    const changes = new Map([
      ['A', makeChange('A')],
      ['B', makeChange('B')],
    ]);
    const engine = buildEngine({ changes, deps: { A: [], B: [] }, failOn: new Set(['B']), noRollback: false, currentEtag: 'e0' });
    await expect(engine.deploy(stackName, template)).rejects.toThrow();
    // First append: the pre-rollback auto-rollback-started segment.
    expect(journal.appendRollbackJournalSegment.mock.calls[0]![2].reason).toBe('auto-rollback-started');
    // Clean rollback (A deletes fine) + the deploy failed on B's op → the
    // segment is POPPED and re-recorded failed-only instead of deleted, so
    // `cdkd rollback --revert-failed` still works in the default flow.
    expect(journal.popRollbackJournalSegment).toHaveBeenCalledWith(stackName, 'us-east-1');
    expect(journal.deleteRollbackJournal).not.toHaveBeenCalled();
    expect(journal.appendRollbackJournalSegment).toHaveBeenCalledTimes(2);
    const retained = journal.appendRollbackJournalSegment.mock.calls[1]![2];
    expect(retained.reason).toBe('auto-rollback-clean');
    expect(retained.operations).toEqual([]);
    expect(retained.failedOperations.map((o: { logicalId: string }) => o.logicalId)).toEqual(['B']);
    // go-to-k/cdkd#6204: B's failed CREATE recorded no physical id, which the
    // revert can only skip, so no `--revert-failed` command is printed; the
    // revert's own manual check is named instead.
    const infos = (getLogger().info as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]));
    const warns = (getLogger().warn as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]));
    expect(infos.some((m) => m.includes('pre-failure record was kept'))).toBe(false);
    expect([...infos, ...warns].some((m) => m.includes('Revert it with:'))).toBe(false);
    expect(warns).toContain(
      "B (AWS::S3::Bucket): the failed CREATE recorded no physical id, so 'cdkd rollback --revert-failed' " +
        'cannot address it — if it was partially created in AWS, delete it manually.'
    );
  });

  it("the clean rollback's pop names the updates it put back, for the older segment (#9601)", async () => {
    const before = {
      physicalId: 'phys-A',
      resourceType: 'AWS::S3::Bucket',
      properties: { Note: 'before' },
      attributes: {},
      dependencies: [],
    };
    const update = {
      logicalId: 'A',
      changeType: 'UPDATE',
      resourceType: 'AWS::S3::Bucket',
      currentProperties: { Note: 'before' },
      desiredProperties: { Note: 'after' },
      propertyChanges: [
        { path: 'Note', oldValue: 'before', newValue: 'after', requiresReplacement: false },
      ],
    } as unknown as ResourceChange;
    const engine = buildEngine({
      changes: new Map([
        ['A', update],
        ['B', makeChange('B')],
      ]),
      deps: { A: [], B: ['A'] },
      failOn: new Set(['B']),
      currentEtag: 'e0',
      currentResources: { A: before as unknown as ResourceState },
    });
    await expect(engine.deploy(stackName, template)).rejects.toThrow();
    expect(journal.popRollbackJournalSegment).toHaveBeenCalledTimes(1);
    expect(journal.popRollbackJournalSegment.mock.calls[0]!.at(-1)).toEqual({ A: expect.any(String) });
  });

  // go-to-k/cdkd#8470: the refused-revert record is advice for THIS rollback,
  // so an automatic rollback forgets an earlier one's records in the process
  // (its nested children's too) before it replays, and no other stack's.
  it("an automatic rollback starts from no earlier rollback's refused reverts", async () => {
    noteRevertFailure(stackName, 'us-east-1', 'Stale', true);
    noteKeptForRefusedReaders(stackName, 'us-east-1', 'StaleKey');
    noteRevertFailure(`${stackName}~Child`, 'us-east-1', 'StaleNested', true);
    noteRevertFailure(stackName, 'us-west-2', 'OtherRegion', true);
    noteRevertFailure('other-stack', 'us-east-1', 'OtherStack', true);
    const changes = new Map([
      ['A', makeChange('A')],
      ['B', makeChange('B')],
    ]);
    const engine = buildEngine({ changes, deps: { A: [], B: [] }, failOn: new Set(['B']), currentEtag: 'e0' });
    try {
      await expect(engine.deploy(stackName, template)).rejects.toThrow();
      expect(journal.appendRollbackJournalSegment.mock.calls[0]![2].reason).toBe('auto-rollback-started');
      expect(revertsRefusedAsInvalid(stackName, 'us-east-1')).toEqual([]);
      expect(keptForRefusedReaders(stackName, 'us-east-1')).toEqual([]);
      expect(revertsRefusedAsInvalid(`${stackName}~Child`, 'us-east-1')).toEqual([]);
      expect(revertsRefusedAsInvalid(stackName, 'us-west-2')).toEqual(['OtherRegion']);
      expect(revertsRefusedAsInvalid('other-stack', 'us-east-1')).toEqual(['OtherStack']);
    } finally {
      for (const [s, r] of [[stackName, 'us-east-1'], [stackName, 'us-west-2'], ['other-stack', 'us-east-1']] as const) {
        forgetRevertRefusals(s, r);
      }
    }
  });

  // go-to-k/cdkd#7367: a construct rename keeps an explicit name under a new
  // logical id, and DynamoDB refuses the create natively. Nothing was created,
  // so the journaled op records that verdict and the holder, and the settle
  // says so instead of advising a manual delete of the stack's own table.
  const renamedTableExpectedAdvice =
    'TableB (AWS::DynamoDB::Table): AWS refused its create because another resource already holds its name, ' +
    'so nothing was created and there is nothing of it to revert or delete. ' +
    "This stack's TableA holds that name — a construct moved or renamed keeps its explicit name under a new " +
    "logical id. Do not delete or import that resource: it is already this stack's. Keep the construct's " +
    'old logical id, or give the new resource another name.';

  // go-to-k/cdkd#7367 review (N6), through the engine's own wiring: a sibling
  // holder this deploy left an unsettled mark on (seeded while the deploy
  // runs, as a failed update of it would) is no holder. The case below,
  // without the mark, is the control.
  it('a create refused for a name a sibling with an unsettled mark holds journals no nameHeldBy', async () => {
    const tableChange = {
      logicalId: 'TableB',
      changeType: 'CREATE',
      resourceType: 'AWS::DynamoDB::Table',
      desiredProperties: { TableName: 'my-named-table' },
      propertyChanges: [],
    } as unknown as ResourceChange;
    let engineRef: { unsettledMarks: Map<string, Set<string>> } | undefined;
    const engine = buildEngine({
      changes: new Map([['TableB', tableChange]]),
      deps: { TableB: [] },
      failOn: new Set(['TableB']),
      failWith: (logicalId) => {
        engineRef!.unsettledMarks.set('TableA', new Set(['TableName']));
        return new ProvisioningError(
          `Failed to create DynamoDB table ${logicalId}: ResourceInUseException. AWS reports that it already exists.`,
          'AWS::DynamoDB::Table',
          logicalId,
          undefined,
          Object.assign(new Error('Table already exists: my-named-table'), {
            name: 'ResourceInUseException',
            $metadata: { httpStatusCode: 400 },
          })
        );
      },
      currentEtag: 'e0',
      currentResources: {
        TableA: {
          physicalId: 'my-named-table',
          resourceType: 'AWS::DynamoDB::Table',
          properties: { TableName: 'my-named-table' },
          attributes: {},
          dependencies: [],
        } as ResourceState,
      },
    });
    engineRef = engine as unknown as { unsettledMarks: Map<string, Set<string>> };
    await expect(engine.deploy(stackName, template)).rejects.toThrow();
    const failed = journal.appendRollbackJournalSegment.mock.calls
      .map((c) => c[2])
      .flatMap((seg: { failedOperations: FailedOperation[] }) => seg.failedOperations)
      .filter((op: FailedOperation) => op.logicalId === 'TableB');
    expect(failed.length).toBeGreaterThan(0);
    for (const op of failed) {
      expect(op.nameTakenAtCreate).toBe(true);
      expect(op).not.toHaveProperty('nameHeldBy');
    }
  });

  // go-to-k/cdkd#7367 review (N6), the in-flight and started-unsettled arms:
  // the name holder TableA has an UPDATE of its own in this deploy, still
  // running (a) or already failed (b) when TableB's create is refused. Its
  // record may no longer say what AWS holds, so it is no holder.
  function siblingUpdateEngine(update: () => Promise<unknown>, createDelayMs: number) {
    const tableB = {
      logicalId: 'TableB',
      changeType: 'CREATE',
      resourceType: 'AWS::DynamoDB::Table',
      desiredProperties: { TableName: 'my-named-table' },
      propertyChanges: [],
    } as unknown as ResourceChange;
    const tableA = {
      logicalId: 'TableA',
      changeType: 'UPDATE',
      resourceType: 'AWS::DynamoDB::Table',
      desiredProperties: { TableName: 'my-named-table', BillingMode: 'PAY_PER_REQUEST' },
      currentProperties: { TableName: 'my-named-table' },
      propertyChanges: [{ path: 'BillingMode', requiresReplacement: false }],
    } as unknown as ResourceChange;
    const engine = buildEngine({
      changes: new Map([
        ['TableA', tableA],
        ['TableB', tableB],
      ]),
      deps: { TableA: [], TableB: [] },
      noRollback: true,
      currentEtag: 'e0',
      currentResources: {
        TableA: {
          physicalId: 'my-named-table',
          resourceType: 'AWS::DynamoDB::Table',
          properties: { TableName: 'my-named-table' },
          attributes: {},
          dependencies: [],
        } as ResourceState,
      },
    });
    const provider = (
      engine as unknown as {
        providerRegistry: {
          getProviderFor: () => { provider: { create: ReturnType<typeof vi.fn>; update: ReturnType<typeof vi.fn> } };
        };
      }
    ).providerRegistry.getProviderFor().provider;
    provider.update.mockImplementation(update);
    provider.create.mockImplementation(
      (logicalId: string) =>
        new Promise((_resolve, reject) =>
          setTimeout(
            () =>
              reject(
                new ProvisioningError(
                  `Failed to create DynamoDB table ${logicalId}: ResourceInUseException. AWS reports that it already exists.`,
                  'AWS::DynamoDB::Table',
                  logicalId,
                  undefined,
                  Object.assign(new Error('Table already exists: my-named-table'), {
                    name: 'ResourceInUseException',
                    $metadata: { httpStatusCode: 400 },
                  })
                )
              ),
            createDelayMs
          )
        )
    );
    return engine;
  }

  async function journaledTableB(engine: DeployEngine): Promise<FailedOperation[]> {
    await expect(engine.deploy(stackName, template)).rejects.toThrow();
    return journal.appendRollbackJournalSegment.mock.calls
      .map((c) => c[2])
      .flatMap((seg: { failedOperations: FailedOperation[] }) => seg.failedOperations)
      .filter((op: FailedOperation) => op.logicalId === 'TableB');
  }

  it("(a) a holder whose own UPDATE is still in flight when the create is refused is no holder", async () => {
    const engine = siblingUpdateEngine(
      () => new Promise((resolve) => setTimeout(() => resolve({ physicalId: 'my-named-table', wasReplaced: false }), 200)),
      0
    );
    const failed = await journaledTableB(engine);
    expect(failed.length).toBeGreaterThan(0);
    for (const op of failed) {
      expect(op.nameTakenAtCreate).toBe(true);
      expect(op).not.toHaveProperty('nameHeldBy');
    }
  });

  it('(b) a holder whose own UPDATE started and failed before the refusal is no holder', async () => {
    const engine = siblingUpdateEngine(() => Promise.reject(new Error('update failed: TableA')), 100);
    const failed = await journaledTableB(engine);
    expect(failed.length).toBeGreaterThan(0);
    for (const op of failed) {
      expect(op.nameTakenAtCreate).toBe(true);
      expect(op).not.toHaveProperty('nameHeldBy');
    }
  });

  it('a create AWS refused for a name the stack\'s own record holds journals the verdict and names the holder', async () => {
    const tableChange = {
      logicalId: 'TableB',
      changeType: 'CREATE',
      resourceType: 'AWS::DynamoDB::Table',
      desiredProperties: { TableName: 'my-named-table' },
      propertyChanges: [],
    } as unknown as ResourceChange;
    const collision = (logicalId: string): Error => {
      const aws = Object.assign(new Error('Table already exists: my-named-table'), {
        name: 'ResourceInUseException',
        $metadata: { httpStatusCode: 400 },
      });
      return new ProvisioningError(
        `Failed to create DynamoDB table ${logicalId}: ResourceInUseException. AWS reports that it already exists.`,
        'AWS::DynamoDB::Table',
        logicalId,
        undefined,
        aws
      );
    };
    const engine = buildEngine({
      changes: new Map([['TableB', tableChange]]),
      deps: { TableB: [] },
      failOn: new Set(['TableB']),
      failWith: collision,
      currentEtag: 'e0',
      currentResources: {
        TableA: {
          physicalId: 'my-named-table',
          resourceType: 'AWS::DynamoDB::Table',
          properties: { TableName: 'my-named-table' },
          attributes: {},
          dependencies: [],
        } as ResourceState,
      },
    });
    await expect(engine.deploy(stackName, template)).rejects.toThrow();
    const segments = journal.appendRollbackJournalSegment.mock.calls.map((c) => c[2]);
    const failed = segments.flatMap((seg: { failedOperations: FailedOperation[] }) => seg.failedOperations);
    expect(failed.length).toBeGreaterThan(0);
    for (const op of failed) {
      expect(op).toMatchObject({ logicalId: 'TableB', nameTakenAtCreate: true, nameHeldBy: 'TableA' });
    }
    const warns = (getLogger().warn as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]));
    const advice = warns.filter((m) => m.startsWith('TableB (AWS::DynamoDB::Table):'));
    expect(advice).toEqual([
      'TableB (AWS::DynamoDB::Table): AWS refused its create because another resource already holds its name, ' +
        'so nothing was created and there is nothing of it to revert or delete. ' +
        "This stack's TableA holds that name — a construct moved or renamed keeps its explicit name under a new " +
        "logical id. Do not delete or import that resource: it is already this stack's. Keep the construct's " +
        'old logical id, or give the new resource another name.',
    ]);
    expect(warns.join('\n')).not.toContain('partially created');
  });

  // go-to-k/cdkd#6106: an UPDATE that failed because its resource was deleted
  // outside cdkd is no `--revert-failed` target: the revert's update fails the
  // same way and the journal asks for a re-run forever.
  describe('a failed UPDATE of a resource deleted outside cdkd (go-to-k/cdkd#6106)', () => {
    const updateChange = (logicalId: string): ResourceChange =>
      ({
        logicalId,
        changeType: 'UPDATE',
        resourceType: 'AWS::SQS::Queue',
        desiredProperties: { p: 'new' },
        currentProperties: { p: 'old' },
        propertyChanges: [{ path: 'p', requiresReplacement: false }],
      }) as unknown as ResourceChange;
    const record = (logicalId: string): ResourceState => ({
      physicalId: `phys-${logicalId}-old`,
      resourceType: 'AWS::SQS::Queue',
      properties: { p: 'old' },
      attributes: {},
      dependencies: [],
    });
    type Read = (physicalId: string) => Promise<unknown>;
    function failingUpdateEngine(read: Read | undefined, failing: string[] = ['B']) {
      const changes = new Map<string, ResourceChange>([['A', makeChange('A')]]);
      const currentResources: Record<string, ResourceState> = {};
      for (const id of failing) {
        changes.set(id, updateChange(id));
        currentResources[id] = record(id);
      }
      const engine = buildEngine({
        changes,
        deps: Object.fromEntries([...changes.keys()].map((id) => [id, []])),
        noRollback: false,
        currentEtag: 'e0',
        currentResources,
      });
      const provider = (
        engine as unknown as {
          providerRegistry: {
            getProviderFor: () => {
              provider: { update: ReturnType<typeof vi.fn>; readCurrentState?: unknown };
            };
          };
        }
      ).providerRegistry.getProviderFor().provider;
      provider.update.mockRejectedValue(new Error('QueueDoesNotExist'));
      if (read !== undefined) provider.readCurrentState = vi.fn(read);
      return { engine, provider };
    }
    const gone: Read = (id) =>
      Promise.resolve(id.endsWith('-old') ? RESOURCE_NOT_FOUND : { p: 'old' });
    const logged = (level: 'info' | 'warn') =>
      (getLogger()[level] as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]));

    // go-to-k/cdkd#6118: a refused UPDATE (a stateful-replacement pre-flight
    // refusal) is still journaled, but nothing was applied, so no
    // `--revert-failed` remedy is printed for it.
    it('a refused UPDATE keeps its journal record but prints no --revert-failed remedy (#6118)', async () => {
      const { engine, provider } = failingUpdateEngine(undefined);
      provider.update.mockRejectedValue(
        markRefusedBeforeApplying(new Error('B requires replacement but it is stateful'))
      );
      await expect(engine.deploy(stackName, template)).rejects.toThrow();

      expect(journal.appendRollbackJournalSegment).toHaveBeenCalledTimes(2);
      const retained = journal.appendRollbackJournalSegment.mock.calls[1]![2];
      expect(retained.failedOperations.map((o: { logicalId: string }) => o.logicalId)).toEqual(['B']);
      expect(logged('info').some((m) => m.includes('--revert-failed'))).toBe(false);
    });

    it('a refused UPDATE beside a non-refused one still prints the remedy (mixed set)', async () => {
      const { engine, provider } = failingUpdateEngine(undefined, ['B', 'C']);
      provider.update.mockImplementation((id: string) =>
        Promise.reject(
          id === 'B' ? markRefusedBeforeApplying(new Error('B refused')) : new Error('C failed')
        )
      );
      await expect(engine.deploy(stackName, template)).rejects.toThrow();
      expect(logged('info').some((m) => m.includes('--revert-failed'))).toBe(true);
    });

    // go-to-k/cdkd#6204: the revert plans a failed DELETE as
    // `skip-failed-noop`, so a DELETE-only kept set prints no command.
    it('a removal whose delete times out is kept after success: no journal, no remedy (go-to-k/cdkd#7209)', async () => {
      const engine = buildEngine({
        changes: new Map<string, ResourceChange>([
          ['A', makeChange('A')],
          ['B', { logicalId: 'B', changeType: 'DELETE', resourceType: 'AWS::SQS::Queue' } as ResourceChange],
        ]),
        deps: { A: [], B: [] },
        noRollback: false,
        currentEtag: 'e0',
        currentResources: { B: record('B') },
      });
      const provider = (
        engine as unknown as {
          providerRegistry: { getProviderFor: () => { provider: { delete: ReturnType<typeof vi.fn> } } };
        }
      ).providerRegistry.getProviderFor().provider;
      provider.delete.mockImplementation((logicalId: string) =>
        logicalId === 'B' ? Promise.reject(deleteDeadline('B', 'AWS::SQS::Queue')) : Promise.resolve(undefined)
      );
      const result = await engine.deploy(stackName, template);

      expect(result.deleteSkipped).toBe(1);
      expect(journal.appendRollbackJournalSegment).not.toHaveBeenCalled();
      expect([...logged('info'), ...logged('warn')].some((m) => m.includes('--revert-failed'))).toBe(false);
    });

    // go-to-k/cdkd#6204: a skip-only failed CREATE beside an UPDATE the revert
    // can act on still gets the command (the revert warns about the CREATE).
    it('a failed no-id CREATE beside a failed UPDATE still prints the remedy (mixed set, #6204)', async () => {
      const engine = buildEngine({
        changes: new Map<string, ResourceChange>([
          ['A', makeChange('A')],
          ['B', makeChange('B')],
          ['C', updateChange('C')],
        ]),
        deps: { A: [], B: [], C: [] },
        failOn: new Set(['B']),
        noRollback: false,
        currentEtag: 'e0',
        currentResources: { C: record('C') },
      });
      const provider = (
        engine as unknown as {
          providerRegistry: { getProviderFor: () => { provider: { update: ReturnType<typeof vi.fn> } } };
        }
      ).providerRegistry.getProviderFor().provider;
      provider.update.mockRejectedValue(new Error('C failed'));
      await expect(engine.deploy(stackName, template)).rejects.toThrow();

      const retained = journal.appendRollbackJournalSegment.mock.calls.at(-1)![2];
      const failed = retained.failedOperations as Array<{ logicalId: string; attemptedProperties?: unknown }>;
      expect(failed.map((o) => o.logicalId).sort()).toEqual(['B', 'C']);
      expect(failed.find((o) => o.logicalId === 'C')!.attemptedProperties).toBeDefined();
      expect(logged('info').some((m) => m.includes(`Revert it with: cdkd rollback ${stackName} --revert-failed`))).toBe(true);
      expect(logged('warn').some((m) => m.includes('recorded no physical id'))).toBe(false);
    });

    it('control: a non-refused failed UPDATE still prints the --revert-failed remedy', async () => {
      const { engine } = failingUpdateEngine(undefined);
      await expect(engine.deploy(stackName, template)).rejects.toThrow();
      expect(logged('info').some((m) => m.includes('--revert-failed'))).toBe(true);
    });

    it('names the resource as deleted outside cdkd and keeps no failed-only segment', async () => {
      const { engine, provider } = failingUpdateEngine(gone);
      await expect(engine.deploy(stackName, template)).rejects.toThrow();

      expect(provider.readCurrentState).toHaveBeenCalledWith(
        'phys-B-old',
        'B',
        'AWS::SQS::Queue',
        { p: 'old' }
      );
      expect(journal.popRollbackJournalSegment).toHaveBeenCalledWith(stackName, 'us-east-1');
      // Only the auto-rollback-started segment: nothing is re-recorded.
      expect(journal.appendRollbackJournalSegment).toHaveBeenCalledOnce();
      const warns = logged('warn');
      const note = warns.find((m) => m.includes('deleted outside cdkd'));
      expect(note).toContain('B (AWS::SQS::Queue): AWS reports this resource no longer exists');
      expect(note).toContain('no rollback record is kept for it');
      expect(note).toContain('remove it from the CDK app and deploy');
      expect([...logged('info'), ...warns].some((m) => m.includes('--revert-failed'))).toBe(false);
    });

    it('re-records only the ops whose resource still exists', async () => {
      const { engine } = failingUpdateEngine(
        (id) => Promise.resolve(id === 'phys-B-old' ? RESOURCE_NOT_FOUND : { p: 'old' }),
        ['B', 'C']
      );
      await expect(engine.deploy(stackName, template)).rejects.toThrow();

      expect(journal.appendRollbackJournalSegment).toHaveBeenCalledTimes(2);
      const retained = journal.appendRollbackJournalSegment.mock.calls[1]![2];
      expect(retained.failedOperations.map((o: { logicalId: string }) => o.logicalId)).toEqual(['C']);
      expect(logged('warn').filter((m) => m.includes('deleted outside cdkd'))).toHaveLength(1);
      expect(logged('info').some((m) => m.includes('--revert-failed'))).toBe(true);
    });

    // Only AWS's own not-found answer counts: every other outcome keeps the
    // record, as before the fix.
    it.each([
      ['the read returns properties', () => Promise.resolve({ p: 'old' })],
      ['the read throws', () => Promise.reject(new Error('AccessDenied'))],
      ['the read answers nothing', () => Promise.resolve(undefined)],
    ] as const)('keeps the failed-only segment when %s', async (_label, read) => {
      const { engine } = failingUpdateEngine(read);
      await expect(engine.deploy(stackName, template)).rejects.toThrow();

      expect(journal.appendRollbackJournalSegment).toHaveBeenCalledTimes(2);
      const retained = journal.appendRollbackJournalSegment.mock.calls[1]![2];
      expect(retained.failedOperations.map((o: { logicalId: string }) => o.logicalId)).toEqual(['B']);
      expect(logged('warn').some((m) => m.includes('deleted outside cdkd'))).toBe(false);
      expect(logged('info').some((m) => m.includes('--revert-failed'))).toBe(true);
    });

    // A rollback that SKIPPED an op keeps the full segment; the gone op is
    // named there too, and the `--revert-failed` line is not printed for it.
    it.each([
      ['only the gone op remains', true, false],
      ['an op whose resource exists remains too', false, true],
    ] as const)(
      'a partial rollback where %s',
      async (_label, onlyGone, expectHint) => {
        const aChange = {
          logicalId: 'A',
          changeType: 'UPDATE',
          resourceType: 'AWS::S3::Bucket',
          desiredProperties: { p: 'new' },
          currentProperties: {},
          propertyChanges: [{ path: 'p', requiresReplacement: false }],
        } as unknown as ResourceChange;
        const changes = new Map<string, ResourceChange>([
          ['A', aChange],
          ['B', updateChange('B')],
          ['C', updateChange('C')],
        ]);
        const engine = buildEngine({
          changes,
          // A completes before B and C fail.
          deps: { A: [], B: ['A'], C: ['A'] },
          noRollback: false,
          currentEtag: 'e0',
          currentResources: {
            A: { ...record('A'), resourceType: 'AWS::S3::Bucket', properties: {} },
            B: record('B'),
            C: record('C'),
          },
        });
        // A's revert is skipped (no `properties` bag, issue #3203).
        (engine as unknown as { options: Record<string, unknown> }).options['onCurrentStateLoaded'] =
          async (_stack: string, state: StackState | undefined) => {
            delete (state!.resources['A'] as { properties?: unknown }).properties;
          };
        const provider = (
          engine as unknown as {
            providerRegistry: {
              getProviderFor: () => {
                provider: { update: ReturnType<typeof vi.fn>; readCurrentState?: unknown };
              };
            };
          }
        ).providerRegistry.getProviderFor().provider;
        provider.update.mockImplementation((logicalId: string) =>
          logicalId === 'A'
            ? Promise.resolve({ physicalId: 'phys-A-old', wasReplaced: false })
            : Promise.reject(new Error('QueueDoesNotExist'))
        );
        provider.readCurrentState = vi.fn((id: string) =>
          Promise.resolve(id === 'phys-B-old' || (onlyGone && id === 'phys-C-old') ? RESOURCE_NOT_FOUND : {})
        );

        await expect(engine.deploy(stackName, template)).rejects.toThrow();

        expect(journal.popRollbackJournalSegment).not.toHaveBeenCalled();
        const warns = logged('warn');
        expect(warns.some((m) => m.includes('could not revert 1 operation(s)'))).toBe(true);
        const notes = warns.filter((m) => m.includes('deleted outside cdkd'));
        expect(notes.map((m) => m.split(' ')[0])).toEqual(onlyGone ? ['B', 'C'] : ['B']);
        expect(notes[0]).toContain("'cdkd rollback --revert-failed' drops its record.");
        expect(warns.some((m) => m.includes('Revert it with:'))).toBe(expectHint);
      }
    );

    // go-to-k/cdkd#6118: the partial-rollback warning names `--revert-failed`
    // only when a kept op may have applied something.
    it.each([
      ['every failed op was refused before applying', true, false],
      ['one failed op was not refused', false, true],
    ] as const)(
      'a partial rollback where %s (#6118)',
      async (_label, allRefused, expectHint) => {
        const changes = new Map<string, ResourceChange>([
          [
            'A',
            {
              logicalId: 'A',
              changeType: 'UPDATE',
              resourceType: 'AWS::S3::Bucket',
              desiredProperties: { p: 'new' },
              currentProperties: {},
              propertyChanges: [{ path: 'p', requiresReplacement: false }],
            } as unknown as ResourceChange,
          ],
          ['B', updateChange('B')],
          ['C', updateChange('C')],
        ]);
        const engine = buildEngine({
          changes,
          deps: { A: [], B: ['A'], C: ['A'] },
          noRollback: false,
          currentEtag: 'e0',
          currentResources: {
            A: { ...record('A'), resourceType: 'AWS::S3::Bucket', properties: {} },
            B: record('B'),
            C: record('C'),
          },
        });
        // A's revert is skipped (no `properties` bag, issue #3203).
        (engine as unknown as { options: Record<string, unknown> }).options['onCurrentStateLoaded'] =
          async (_stack: string, state: StackState | undefined) => {
            delete (state!.resources['A'] as { properties?: unknown }).properties;
          };
        const provider = (
          engine as unknown as {
            providerRegistry: {
              getProviderFor: () => {
                provider: { update: ReturnType<typeof vi.fn>; readCurrentState?: unknown };
              };
            };
          }
        ).providerRegistry.getProviderFor().provider;
        provider.update.mockImplementation((logicalId: string) =>
          logicalId === 'A'
            ? Promise.resolve({ physicalId: 'phys-A-old', wasReplaced: false })
            : Promise.reject(
                allRefused || logicalId === 'B'
                  ? markRefusedBeforeApplying(new Error(`${logicalId} refused`))
                  : new Error(`${logicalId} failed`)
              )
        );
        provider.readCurrentState = vi.fn(() => Promise.resolve({}));

        await expect(engine.deploy(stackName, template)).rejects.toThrow();

        const warns = logged('warn');
        expect(warns.some((m) => m.includes('could not revert 1 operation(s)'))).toBe(true);
        expect(warns.some((m) => m.includes('Revert it with:'))).toBe(expectHint);
      }
    );

    it('keeps the failed-only segment when the provider has no read path', async () => {
      const { engine } = failingUpdateEngine(undefined);
      await expect(engine.deploy(stackName, template)).rejects.toThrow();

      expect(journal.appendRollbackJournalSegment).toHaveBeenCalledTimes(2);
      expect(logged('info').some((m) => m.includes('--revert-failed'))).toBe(true);
    });
  });

  it('clean auto-rollback whose failed-only re-write FAILS claims no kept record', async () => {
    const changes = new Map([
      ['A', makeChange('A')],
      ['B', makeChange('B')],
    ]);
    const engine = buildEngine({ changes, deps: { A: [], B: [] }, failOn: new Set(['B']), noRollback: false, currentEtag: 'e0' });
    // The auto-rollback-started write lands; the failed-only re-write after the pop does not.
    journal.appendRollbackJournalSegment
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('S3 down'));
    await expect(engine.deploy(stackName, template)).rejects.toThrow();
    expect(journal.popRollbackJournalSegment).toHaveBeenCalledWith(stackName, 'us-east-1');
    expect(journal.appendRollbackJournalSegment).toHaveBeenCalledTimes(2);
    const infos = (getLogger().info as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]));
    expect(infos.some((m) => m.includes('pre-failure record was kept'))).toBe(false);
    expect(infos.some((m) => m.includes('--revert-failed'))).toBe(false);
  });

  describe('the proof that a first deploy was rolled back (#8951)', () => {
    const failing = (opts: { currentEtag?: string; noRollback?: boolean; reads?: boolean; created?: boolean; refusedAlone?: boolean; nested?: boolean; outputReads?: boolean }) => {
      const engine: DeployEngine = buildEngine({
        changes: new Map([
          ...(opts.refusedAlone ? [] : [['A', makeChange('A')] as const]),
          ['B', { ...makeChange('B'), ...(opts.nested && { resourceType: 'AWS::CloudFormation::Stack' }) }],
        ]),
        deps: opts.refusedAlone ? { B: [] } : { A: [], B: ['A'] },
        failOn: new Set(['B']),
        noRollback: opts.noRollback ?? false,
        ...(opts.currentEtag !== undefined && { currentEtag: opts.currentEtag }),
        failWith: () => {
          if (opts.reads !== false) {
            engine.recordedImports.push({ exportName: 'E', sourceStack: 'P', sourceRegion: 'us-east-1' });
          }
          if (opts.outputReads) {
            engine.recordedOutputReads.push({ outputName: 'O', sourceStack: 'P', sourceRegion: 'us-east-1' });
          }
          const error = new Error('did not stabilize');
          if (opts.refusedAlone) return markRefusedBeforeApplying(error);
          // The rollback deletes what the failed create made, so no failed operation is left.
          return opts.created === false ? error : markCreatedBeforeFailure(error, 'B', 'AWS::S3::Bucket', 'phys-B');
        },
      });
      return engine;
    };
    const written = () =>
      journal.appendRollbackJournalSegment.mock.calls.map((c) => {
        const { reason, initialDeploy, operations, failedOperations } = c[2] as Record<string, unknown>;
        return { reason, initialDeploy, operations, failedOperations };
      });
    const PROOF = {
      reason: 'auto-rollback-clean',
      initialDeploy: true,
      operations: [],
      failedOperations: undefined,
    };

    it('is written when a clean rollback leaves the journal empty', async () => {
      await expect(failing({}).deploy(stackName, template)).rejects.toThrow();
      expect(journal.popRollbackJournalSegment).toHaveBeenCalledTimes(1);
      expect(written()).toHaveLength(2);
      expect(written()[1]).toEqual(PROOF);
      expect(journal.appendRollbackJournalSegment.mock.invocationCallOrder[1]).toBeGreaterThan(
        journal.popRollbackJournalSegment.mock.invocationCallOrder[0]!
      );
    });

    it('is written when the only create was refused before it was sent', async () => {
      await expect(failing({ refusedAlone: true }).deploy(stackName, template)).rejects.toThrow();
      expect(written()).toEqual([PROOF]);
    });

    it('is written for a stack without reads whose nested stack may have them', async () => {
      const engine = failing({ refusedAlone: true, reads: false, nested: true });
      await expect(engine.deploy(stackName, template)).rejects.toThrow();
      expect(written()).toEqual([PROOF]);
    });

    it('is written for a stack that only reads outputs', async () => {
      const engine = failing({ refusedAlone: true, reads: false, outputReads: true });
      await expect(engine.deploy(stackName, template)).rejects.toThrow();
      expect(written()).toEqual([PROOF]);
    });

    it.each([
      ['the stack reads no other stack', { reads: false }],
      ['the stack was deployed before', { currentEtag: 'e0' }],
      ['--no-rollback kept the resources', { noRollback: true }],
      ['--no-rollback was used and nothing was sent', { noRollback: true, refusedAlone: true }],
    ])('is not written when %s', async (_name, opts) => {
      await expect(failing(opts).deploy(stackName, template)).rejects.toThrow();
      expect(written()).not.toContainEqual(PROOF);
    });

    it('is not written when the failed operation could not be journaled', async () => {
      const engine = failing({ created: false });
      journal.appendRollbackJournalSegment
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error('S3 down'));
      await expect(engine.deploy(stackName, template)).rejects.toThrow();
      expect(written()).not.toContainEqual(PROOF);
    });

    it('is not written over a journal that is left', async () => {
      const engine = failing({ refusedAlone: true });
      journal.loadRollbackJournal.mockResolvedValue({ segments: [{ ...PROOF, timestamp: 1 }] });
      await expect(engine.deploy(stackName, template)).rejects.toThrow();
      expect(written()).toEqual([]);
    });

    it('is not written when the rollback could not delete a resource', async () => {
      const engine = failing({});
      const { providerRegistry } = engine as unknown as {
        providerRegistry: { getProviderFor: () => { provider: { delete: ReturnType<typeof vi.fn> } } };
      };
      providerRegistry.getProviderFor().provider.delete.mockImplementation(async (id: string) => {
        if (id === 'A') throw new Error('AccessDenied');
      });
      await expect(engine.deploy(stackName, template)).rejects.toThrow();
      expect(written()).not.toContainEqual(PROOF);
    });

    it('does not turn a journal failure into another one', async () => {
      const engine = failing({});
      journal.appendRollbackJournalSegment
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error('S3 down'));
      await expect(engine.deploy(stackName, template)).rejects.toThrow(/Failed to create resource B/);
    });

    it('asks for no revert at the next deploy', async () => {
      const engine = failing({ currentEtag: 'e0' });
      journal.loadRollbackJournal.mockResolvedValue({ segments: [{ ...PROOF, timestamp: 1 }] });
      await expect(engine.deploy(stackName, template)).rejects.toThrow();
      const infos = (getLogger().info as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]));
      expect(infos.join('\n')).not.toMatch(/A previous deploy of/);
    });
  });

  it('clean auto-rollback with NO failed ops pops only THIS segment, preserving older ones (issue #1215)', async () => {
    const changes = new Map([['A', makeChange('A')]]);
    const engine = buildEngine({ changes, deps: { A: [] }, currentEtag: 'e0' });
    // Reach the settle helper directly: a deploy that fails WITHOUT a
    // journaled failed op (e.g. a non-resource error mid-DAG) is hard to
    // simulate through the public API deterministically.
    await settleJournalAfterCleanRollback(engine.rollbackDeps(), stackName, [], false);
    // The clean rollback reverted only THIS attempt's ops — older segments
    // from prior un-reverted attempts keep their revert records. Pop deletes
    // the object itself when the last segment goes, so the common
    // single-segment case still ends journal-free.
    expect(journal.popRollbackJournalSegment).toHaveBeenCalledWith(stackName, 'us-east-1');
    expect(journal.deleteRollbackJournal).not.toHaveBeenCalled();
    expect(journal.appendRollbackJournalSegment).not.toHaveBeenCalled();
  });

  // go-to-k/cdkd#3338: a SKIPPED rollback op was never reverted, so the
  // segment recording it must survive the automatic rollback, as a failed one
  // does. D1 is deleted (a completed DELETE, which no rollback can undo), then
  // D2's delete fails.
  /**
   * A's UPDATE completes over a record with no `properties` bag, so its
   * revert is skipped (issue #3203); B's CREATE fails. go-to-k/cdkd#7209: a
   * removal's DELETE never precedes a failure any more, so it is no vehicle.
   */
  function skippedRevertEngine(
    extra: Map<string, ResourceChange> = new Map(),
    failWith?: (logicalId: string) => Error
  ): DeployEngine {
    const aChange = {
      logicalId: 'A',
      changeType: 'UPDATE',
      resourceType: 'AWS::S3::Bucket',
      desiredProperties: { p: 'new' },
      currentProperties: {},
      propertyChanges: [{ path: 'p', requiresReplacement: false }],
    } as unknown as ResourceChange;
    const prevA = {
      physicalId: 'phys-A',
      resourceType: 'AWS::S3::Bucket',
      properties: {},
      attributes: {},
      dependencies: [],
    } as unknown as ResourceState;
    const engine = buildEngine({
      changes: new Map([['A', aChange], ['B', makeChange('B')], ...extra]),
      deps: { A: [], B: ['A', ...extra.keys()] },
      failOn: new Set(['B']),
      ...(failWith !== undefined && { failWith }),
      noRollback: false,
      currentEtag: 'e0',
      currentResources: { A: prevA },
    });
    (engine as unknown as { options: Record<string, unknown> }).options['onCurrentStateLoaded'] =
      async (_stack: string, state: StackState | undefined) => {
        delete (state!.resources['A'] as { properties?: unknown }).properties;
      };
    const provider = (
      engine as unknown as {
        providerRegistry: { getProviderFor: () => { provider: { update: ReturnType<typeof vi.fn> } } };
      }
    ).providerRegistry.getProviderFor().provider;
    provider.update.mockResolvedValue({ physicalId: 'phys-A', wasReplaced: false });
    return engine;
  }

  it('auto-rollback that SKIPS an op keeps the full segment and says so', async () => {
    const engine = skippedRevertEngine();

    await expect(engine.deploy(stackName, template)).rejects.toThrow();

    const started = journal.appendRollbackJournalSegment.mock.calls[0]![2];
    expect(started.reason).toBe('auto-rollback-started');
    expect(started.operations.map((o: { logicalId: string }) => o.logicalId)).toEqual(['A']);
    // Not settled: no pop, no failed-only re-record.
    expect(journal.popRollbackJournalSegment).not.toHaveBeenCalled();
    expect(journal.appendRollbackJournalSegment).toHaveBeenCalledOnce();
    expect(journal.deleteRollbackJournal).not.toHaveBeenCalled();
    const warns = (getLogger().warn as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]));
    expect(warns.some((m) => m.includes('could not revert 1 operation(s)'))).toBe(true);
    expect(warns.some((m) => m.includes('The rollback journal keeps them.'))).toBe(true);
  });

  // go-to-k/cdkd#7367: the note printed AFTER a rollback that skipped a
  // completed op (`rollback-after-failure.ts`) reads the same rule: a create
  // AWS refused for a taken name with no holder of the stack's own asks to
  // confirm the holder, never "if it was partially created".
  it('a partial auto-rollback names a name-taken failed CREATE with the name-taken advice', async () => {
    const engine = skippedRevertEngine(new Map(), (logicalId) =>
      new ProvisioningError(
        `Failed to create ${logicalId}: AWS reports that it already exists.`,
        'AWS::S3::Bucket',
        logicalId,
        undefined,
        Object.assign(new Error('Bucket already exists'), {
          name: 'ResourceConflictException',
          $metadata: { httpStatusCode: 409 },
        })
      )
    );
    await expect(engine.deploy(stackName, template)).rejects.toThrow();
    const warns = (getLogger().warn as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]));
    expect(warns.some((m) => m.includes('could not revert 1 operation(s)'))).toBe(true);
    expect(warns.filter((m) => m.startsWith('B (AWS::S3::Bucket):'))).toEqual([
      'B (AWS::S3::Bucket): AWS refused its create because another resource already holds its name, and cdkd ' +
        'recorded no resource for it; the holder may still be one an earlier attempt of this create made ' +
        'before its response was lost, so confirm who holds the name before deleting it.',
    ]);
    expect(warns.join('\n')).not.toContain('partially created');
  });

  it('auto-rollback that both FAILS and SKIPS an op keeps the segment without the skip warning', async () => {
    // The failure already keeps the segment and has its own lines; the skip
    // warning is for the case the failure count no longer covers. C is
    // created before B fails, and the rollback's delete of C fails.
    const engine = skippedRevertEngine(new Map([['C', makeChange('C')]]));
    const provider = (
      engine as unknown as {
        providerRegistry: { getProviderFor: () => { provider: { delete: ReturnType<typeof vi.fn> } } };
      }
    ).providerRegistry.getProviderFor().provider;
    provider.delete.mockImplementation((logicalId: string) =>
      logicalId === 'C' ? Promise.reject(new Error(`delete failed: ${logicalId}`)) : Promise.resolve(undefined)
    );

    await expect(engine.deploy(stackName, template)).rejects.toThrow();

    const started = journal.appendRollbackJournalSegment.mock.calls[0]![2];
    expect(started.operations.map((o: { logicalId: string }) => o.logicalId).sort()).toEqual(['A', 'C']);
    expect(journal.popRollbackJournalSegment).not.toHaveBeenCalled();
    const warns = (getLogger().warn as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]));
    // The run reached both outcomes: C's rollback failed and A was skipped.
    expect(warns.some((m) => m.includes('Rollback failed for C'))).toBe(true);
    expect(warns.some((m) => m.includes('Cannot restore A — its recorded previous state has no `properties` bag'))).toBe(true);
    expect(warns.some((m) => m.includes('could not revert'))).toBe(false);
  });

  it.each([
    ['a top-level stack names it', false],
    ['a nested child names no command (go-to-k/cdkd#3864)', true],
  ] as const)('auto-rollback that SKIPS an op with a failed CREATE / UPDATE: %s', async (_label, nested) => {
    // A's UPDATE completes over a record with no `properties` bag, so its
    // revert is skipped (issue #3203); B's CREATE fails, and its record is in
    // the kept segment, which the next deploy's generic note no longer names.
    const aChange = {
      logicalId: 'A',
      changeType: 'UPDATE',
      resourceType: 'AWS::S3::Bucket',
      desiredProperties: { p: 'new' },
      currentProperties: {},
      propertyChanges: [{ path: 'p', requiresReplacement: false }],
    } as unknown as ResourceChange;
    const prevA = {
      physicalId: 'phys-A',
      resourceType: 'AWS::S3::Bucket',
      properties: {},
      attributes: {},
      dependencies: [],
    } as unknown as ResourceState;
    const engine = buildEngine({
      changes: new Map([
        ['A', aChange],
        ['B', makeChange('B')],
      ]),
      deps: { A: [], B: ['A'] },
      failOn: new Set(['B']),
      noRollback: false,
      currentEtag: 'e0',
      currentResources: { A: prevA },
    });
    // The deploy refuses a record with no `properties` bag at its load
    // (go-to-k/cdkd#3211), so the bag is removed after it: what this case
    // needs is a completed op whose recorded previous state has none.
    (engine as unknown as { options: Record<string, unknown> }).options['onCurrentStateLoaded'] =
      async (_stack: string, state: StackState | undefined) => {
        delete (state!.resources['A'] as { properties?: unknown }).properties;
      };
    const provider = (
      engine as unknown as {
        providerRegistry: { getProviderFor: () => { provider: { update: ReturnType<typeof vi.fn> } } };
      }
    ).providerRegistry.getProviderFor().provider;
    provider.update.mockResolvedValue({ physicalId: 'phys-A', wasReplaced: false });
    if (nested) {
      // A nested child's stack-less `cdkd rollback` resolves to the top-level
      // stack, so the hint must not name one.
      (engine as unknown as { options: Record<string, unknown> }).options['parentStackInfo'] = {
        parentStack: 'Parent',
        parentLogicalId: 'Child',
        parentRegion: 'us-east-1',
      };
    }

    await expect(engine.deploy(stackName, template)).rejects.toThrow();

    expect(journal.popRollbackJournalSegment).not.toHaveBeenCalled();
    const warns = (getLogger().warn as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]));
    expect(warns.some((m) => m.includes('could not revert 1 operation(s)'))).toBe(true);
    const hint = warns.find((m) => m.includes('--revert-failed'));
    if (nested) {
      expect(hint).toBeUndefined();
    } else {
      // go-to-k/cdkd#6204: B's CREATE recorded no physical id, so the revert
      // could only skip it; the manual check is named, not the command.
      expect(warns.some((m) => m.includes('Revert it with:'))).toBe(false);
      expect(hint).toContain('B (AWS::S3::Bucket): the failed CREATE recorded no physical id');
    }
  });

  it('auto-rollback that SKIPS an op after its segment write FAILED claims no kept record', async () => {
    // Same shape as the hint case: A's UPDATE revert is skipped, B's CREATE
    // fails. The `auto-rollback-started` write is rejected, so nothing of this
    // attempt is in the journal.
    const aChange = {
      logicalId: 'A',
      changeType: 'UPDATE',
      resourceType: 'AWS::S3::Bucket',
      desiredProperties: { p: 'new' },
      currentProperties: {},
      propertyChanges: [{ path: 'p', requiresReplacement: false }],
    } as unknown as ResourceChange;
    const prevA = {
      physicalId: 'phys-A',
      resourceType: 'AWS::S3::Bucket',
      properties: {},
      attributes: {},
      dependencies: [],
    } as unknown as ResourceState;
    const engine = buildEngine({
      changes: new Map([
        ['A', aChange],
        ['B', makeChange('B')],
      ]),
      deps: { A: [], B: ['A'] },
      failOn: new Set(['B']),
      noRollback: false,
      currentEtag: 'e0',
      currentResources: { A: prevA },
    });
    // The deploy refuses a record with no `properties` bag at its load
    // (go-to-k/cdkd#3211), so the bag is removed after it: what this case
    // needs is a completed op whose recorded previous state has none.
    (engine as unknown as { options: Record<string, unknown> }).options['onCurrentStateLoaded'] =
      async (_stack: string, state: StackState | undefined) => {
        delete (state!.resources['A'] as { properties?: unknown }).properties;
      };
    const provider = (
      engine as unknown as {
        providerRegistry: { getProviderFor: () => { provider: { update: ReturnType<typeof vi.fn> } } };
      }
    ).providerRegistry.getProviderFor().provider;
    provider.update.mockResolvedValue({ physicalId: 'phys-A', wasReplaced: false });
    journal.appendRollbackJournalSegment.mockRejectedValueOnce(new Error('S3 down'));

    await expect(engine.deploy(stackName, template)).rejects.toThrow();

    expect(journal.popRollbackJournalSegment).not.toHaveBeenCalled();
    const warns = (getLogger().warn as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]));
    // It reached the skip warning, which then claims nothing was kept.
    expect(warns.some((m) => m.includes('could not revert 1 operation(s)'))).toBe(true);
    expect(warns.some((m) => m.includes('The rollback journal keeps them.'))).toBe(false);
    expect(warns.some((m) => m.includes('--revert-failed'))).toBe(false);
  });

  it('a pop failure during journal settling leaves the full segment in place (best-effort)', async () => {
    const changes = new Map([
      ['A', makeChange('A')],
      ['B', makeChange('B')],
    ]);
    const engine = buildEngine({ changes, deps: { A: [], B: [] }, failOn: new Set(['B']), noRollback: false, currentEtag: 'e0' });
    journal.popRollbackJournalSegment.mockRejectedValueOnce(new Error('S3 down'));
    await expect(engine.deploy(stackName, template)).rejects.toThrow();
    // The auto-rollback-started append happened; the failed-only re-record
    // did NOT (pop failed), and the journal was not deleted either — the
    // full segment stays for an idempotent `cdkd rollback` later.
    expect(journal.appendRollbackJournalSegment).toHaveBeenCalledOnce();
    expect(journal.deleteRollbackJournal).not.toHaveBeenCalled();
  });

  // go-to-k/cdkd#6204: a failed CREATE that recorded no physical id is only
  // skipped by `--revert-failed`, so the next deploy names no revert for it.
  it.each<[string, Record<string, unknown>, boolean]>([
    ['a failed CREATE that recorded a physical id (issue #1208)', { physicalId: 'phys-B' }, true],
    ['a failed CREATE that recorded no physical id (#6204)', {}, false],
    ['a failed CREATE with a name generation but no physical id (#6204)', { nameGeneration: 1 }, false],
    ['a failed DELETE (#6204)', { changeType: 'DELETE', physicalId: 'phys-B' }, false],
  ])('next deploy after a failed-only journal of %s', async (_label, extra, expectNote) => {
    const changes = new Map([['A', makeChange('A')]]);
    const engine = buildEngine({ changes, deps: { A: [] }, currentEtag: 'e0' });
    journal.loadRollbackJournal.mockResolvedValue({
      journalVersion: 1,
      stackName,
      region: 'us-east-1',
      segments: [
        {
          timestamp: 1,
          reason: 'auto-rollback-clean',
          initialDeploy: false,
          operations: [],
          failedOperations: [
            { logicalId: 'B', changeType: 'CREATE', resourceType: 'AWS::S3::Bucket', ...extra },
          ],
        },
      ],
    });
    await engine.deploy(stackName, template);
    const infoCalls = vi.mocked(getLogger().info).mock.calls.map((c) => String(c[0]));
    expect(infoCalls.some((m) => m.includes('--revert-failed'))).toBe(expectNote);
    expect(infoCalls.some((m) => m.includes('automatically rolled back'))).toBe(expectNote);
  });

  it('next deploy prints no revert note for a failed-only journal of refused UPDATEs (#6118)', async () => {
    const changes = new Map([['A', makeChange('A')]]);
    const engine = buildEngine({ changes, deps: { A: [] }, currentEtag: 'e0' });
    journal.loadRollbackJournal.mockResolvedValue({
      journalVersion: 1,
      stackName,
      region: 'us-east-1',
      segments: [
        {
          timestamp: 1,
          reason: 'auto-rollback-clean',
          initialDeploy: false,
          operations: [],
          failedOperations: [{ logicalId: 'B', changeType: 'UPDATE', resourceType: 'AWS::S3::Bucket' }],
        },
      ],
    });
    await engine.deploy(stackName, template);
    const infoCalls = vi.mocked(getLogger().info).mock.calls.map((c) => String(c[0]));
    expect(infoCalls.some((m) => m.includes('--revert-failed'))).toBe(false);
    expect(infoCalls.some((m) => m.includes('automatically rolled back'))).toBe(false);
  });

  // go-to-k/cdkd#8143: the note's outcome is the segment's recorded reason,
  // for each shape the note takes. A `--no-rollback` run whose every op failed
  // leaves the failed-only shape a clean automatic rollback leaves, and was
  // never rolled back.
  describe('the note names the outcome the journal records (go-to-k/cdkd#8143)', () => {
    const reasons = (Object.keys(PREVIOUS_RUN_OUTCOME) as RollbackSegmentReason[]).filter(
      // The deploy reads a child's pending-parent segments as no failure.
      (r) => r !== 'nested-pending-parent'
    );
    const shapes = {
      'failed-only': { operations: [] },
      'with completed ops': {
        operations: [{ logicalId: 'A', changeType: 'CREATE', resourceType: 'AWS::S3::Bucket', physicalId: 'p' }],
      },
    } as const;
    it.each(
      reasons.flatMap((reason) =>
        (Object.keys(shapes) as (keyof typeof shapes)[]).map((shape) => [reason, shape] as const)
      )
    )('reason %s, %s journal', async (reason, shape) => {
      const changes = new Map([['A', makeChange('A')]]);
      const engine = buildEngine({ changes, deps: { A: [] }, currentEtag: 'e0' });
      journal.loadRollbackJournal.mockResolvedValue({
        journalVersion: 1,
        stackName,
        region: 'us-east-1',
        segments: [
          {
            timestamp: 1,
            reason,
            initialDeploy: false,
            ...shapes[shape],
            failedOperations: [
              { logicalId: 'B', changeType: 'CREATE', resourceType: 'AWS::S3::Bucket', physicalId: 'phys-B' },
            ],
          },
        ],
      });
      await engine.deploy(stackName, template);
      const note = vi
        .mocked(getLogger().info)
        .mock.calls.map((c) => String(c[0]))
        .find((m) => m.includes('A previous deploy of'));
      expect(note).toContain(`A previous deploy of ${stackName} ${PREVIOUS_RUN_OUTCOME[reason]}.`);
      expect(note?.includes('automatically rolled back')).toBe(reason === 'auto-rollback-clean');
    });
  });

  // go-to-k/cdkd#3252: the next deploy settles a journaled abandoned Cloud
  // Control CREATE before it plans anything.
  describe('a journaled abandoned Cloud Control CREATE (go-to-k/cdkd#3252)', () => {
    const pendingJournal = () => ({
      journalVersion: 1,
      stackName,
      region: 'us-east-1',
      segments: [
        {
          timestamp: 1,
          reason: 'auto-rollback-clean',
          initialDeploy: false,
          operations: [],
          failedOperations: [
            {
              logicalId: 'B',
              changeType: 'CREATE',
              resourceType: 'AWS::S3::Bucket',
              provisionedBy: 'cc-api',
              attemptedProperties: {},
              pendingCloudControlRequest: { requestToken: 'tok-3252', abandonedAt: 1 },
            },
          ],
        },
      ],
    });

    function engineWithReader(outcome: unknown) {
      const changes = new Map([['A', makeChange('A')]]);
      const engine = buildEngine({ changes, deps: { A: [] }, currentEtag: 'e0' });
      const reader = {
        resumeAbandonedRequest: vi.fn().mockResolvedValue(outcome),
        buildResumeCommand: vi.fn().mockResolvedValue('aws cloudcontrol get-resource-request-status'),
      };
      (
        engine as unknown as { providerRegistry: { getCloudControlProvider: ReturnType<typeof vi.fn> } }
      ).providerRegistry.getCloudControlProvider.mockReturnValue(reader);
      journal.loadRollbackJournal.mockResolvedValue(pendingJournal());
      const provider = (
        engine as unknown as {
          providerRegistry: { getProviderFor: () => { provider: { create: ReturnType<typeof vi.fn> } } };
        }
      ).providerRegistry.getProviderFor().provider;
      return { engine, reader, provider };
    }

    it('re-polls the token and rewrites the op into a proven orphan before deploying', async () => {
      const { engine, reader, provider } = engineWithReader({
        status: 'succeeded',
        identifier: 'bucket-made',
      });
      // B has left the template, so nothing will take it over.
      await engine.deploy(stackName, { Resources: { A: { Type: 'AWS::S3::Bucket', Properties: {} } } });
      expect(reader.resumeAbandonedRequest).toHaveBeenCalledWith('tok-3252', 'B', 'AWS::S3::Bucket');
      const rewrite = journal.rewriteRollbackJournalFailedOperations.mock.calls[0]![2] as (
        op: unknown
      ) => unknown;
      expect(rewrite(pendingJournal().segments[0]!.failedOperations[0])).toEqual({
        logicalId: 'B',
        changeType: 'CREATE',
        resourceType: 'AWS::S3::Bucket',
        provisionedBy: 'cc-api',
        attemptedProperties: {},
        physicalId: 'bucket-made',
        physicalIdRecoveredFromError: true,
        // A minted `Id` (the pinned schema): deletable without an identity.
        createdIdentifierUnique: true,
      });
      // Settled BEFORE the first create.
      expect(journal.rewriteRollbackJournalFailedOperations.mock.invocationCallOrder[0]!).toBeLessThan(
        provider.create.mock.invocationCallOrder[0]!
      );
    });

    it('refuses the deploy, creating nothing, while the request is still unknown', async () => {
      const { engine, provider } = engineWithReader({
        status: 'unresolved',
        error: new Error('IN_PROGRESS'),
      });
      await expect(engine.deploy(stackName, template)).rejects.toThrow(/cdkd deploy of .* refused/);
      expect(provider.create).not.toHaveBeenCalled();
      expect(journal.rewriteRollbackJournalFailedOperations).not.toHaveBeenCalled();
    });

    it('a --dry-run deploy reads and writes nothing for it', async () => {
      const changes = new Map([['A', makeChange('A')]]);
      const engine = buildEngine({
        changes,
        deps: { A: [] },
        currentEtag: 'e0',
        engineOptions: { dryRun: true },
      });
      journal.loadRollbackJournal.mockResolvedValue(pendingJournal());
      const registry = (
        engine as unknown as { providerRegistry: { getCloudControlProvider: ReturnType<typeof vi.fn> } }
      ).providerRegistry;
      await engine.deploy(stackName, template);
      expect(registry.getCloudControlProvider).not.toHaveBeenCalled();
      expect(journal.rewriteRollbackJournalFailedOperations).not.toHaveBeenCalled();
    });

    it("a first deploy's state gate refuses before the request is polled or the journal written", async () => {
      const changes = new Map([['A', makeChange('A')]]);
      const gateError = new Error('prefix gate refused');
      const engine = buildEngine({
        changes,
        deps: { A: [] },
        engineOptions: { onCurrentStateLoaded: () => Promise.reject(gateError) },
      });
      const reader = {
        resumeAbandonedRequest: vi.fn(),
        buildResumeCommand: vi.fn(),
      };
      (
        engine as unknown as { providerRegistry: { getCloudControlProvider: ReturnType<typeof vi.fn> } }
      ).providerRegistry.getCloudControlProvider.mockReturnValue(reader);
      journal.loadRollbackJournal.mockResolvedValue(pendingJournal());
      await expect(engine.deploy(stackName, template)).rejects.toThrow('prefix gate refused');
      expect(reader.resumeAbandonedRequest).not.toHaveBeenCalled();
      expect(journal.rewriteRollbackJournalFailedOperations).not.toHaveBeenCalled();
    });

    it('a stack with nothing pending reads the journal once and builds no Cloud Control reader', async () => {
      const changes = new Map([['A', makeChange('A')]]);
      const engine = buildEngine({ changes, deps: { A: [] }, currentEtag: 'e0' });
      const registry = (
        engine as unknown as { providerRegistry: { getCloudControlProvider: ReturnType<typeof vi.fn> } }
      ).providerRegistry;
      const provider = (
        engine as unknown as {
          providerRegistry: { getProviderFor: () => { provider: { create: ReturnType<typeof vi.fn> } } };
        }
      ).providerRegistry.getProviderFor().provider;
      await engine.deploy(stackName, template);
      expect(registry.getCloudControlProvider).not.toHaveBeenCalled();
      // One read before the first create: the deploy-start read is the peek.
      const firstCreate = provider.create.mock.invocationCallOrder[0]!;
      expect(
        journal.loadRollbackJournal.mock.invocationCallOrder.filter((n) => n < firstCreate)
      ).toHaveLength(1);
    });

    // The resume: the deploy's CREATE of the logical id takes the resource the
    // abandoned CREATE made instead of making another.
    function resumingEngine(
      attemptedProperties: Record<string, unknown>,
      identifier = 'bucket-made',
      currentResources?: Record<string, ResourceState>
    ) {
      const changes = new Map([['B', makeChange('B')]]);
      const engine = buildEngine({
        changes,
        deps: { B: [] },
        currentEtag: 'e0',
        ...(currentResources && { currentResources }),
      });
      const registry = (
        engine as unknown as {
          providerRegistry: {
            getCloudControlProvider: ReturnType<typeof vi.fn>;
            getProviderFor: ReturnType<typeof vi.fn<() => { provider: unknown; provisionedBy?: string }>>;
          };
        }
      ).providerRegistry;
      const provider = registry.getProviderFor().provider as {
        create: ReturnType<typeof vi.fn>;
        resumeCreatedResource?: ReturnType<typeof vi.fn>;
      };
      provider.resumeCreatedResource = vi
        .fn()
        .mockResolvedValue({ physicalId: identifier, attributes: { Arn: 'arn:b' } });
      registry.getProviderFor.mockReturnValue({ provider, provisionedBy: 'cc-api' });
      registry.getCloudControlProvider.mockReturnValue({
        resumeAbandonedRequest: vi
          .fn()
          .mockResolvedValue({ status: 'succeeded', identifier }),
        buildResumeCommand: vi.fn(),
      });
      const j = pendingJournal();
      Object.assign(j.segments[0]!.failedOperations[0]!, { attemptedProperties });
      journal.loadRollbackJournal.mockResolvedValue(j);
      const saveState = (
        engine as unknown as { stateBackend: { saveState: ReturnType<typeof vi.fn> } }
      ).stateBackend.saveState;
      return { engine, provider, saveState };
    }

    const rewrites = (): Array<(op: unknown) => unknown> =>
      journal.rewriteRollbackJournalFailedOperations.mock.calls.map(
        (c) => c[2] as (op: unknown) => unknown
      );

    it.each([
      ['is still the create’s', true],
      ['has changed hands since the deploy started', false],
    ])('takes a named resource over only when it %s', async (_when, taken) => {
      ccSchema.fields = ['Name'];
      try {
        const { engine, provider } = resumingEngine({});
        if (!taken) {
          provider.resumeCreatedResource!.mockRejectedValue(
            Object.assign(new Error('unproven'), { resumedResourceUnproven: true })
          );
        }
        const registry = (
          engine as unknown as {
            providerRegistry: { getCloudControlProvider: () => Record<string, unknown> };
          }
        ).providerRegistry;
        Object.assign(registry.getCloudControlProvider(), {
          resumeAbandonedRequest: vi
            .fn()
            .mockResolvedValue({ status: 'succeeded', identifier: 'bucket-made', completedAt: 2 }),
          createdByRequest: vi.fn().mockResolvedValue(true),
        });
        const j = pendingJournal();
        Object.assign(j.segments[0]!.failedOperations[0]!.pendingCloudControlRequest, {
          acceptedAt: 1,
        });
        journal.loadRollbackJournal.mockResolvedValue(j);
        await engine.deploy(stackName, template);
        expect(provider.resumeCreatedResource!.mock.calls.map((c) => c[5] as unknown)).toEqual([
          { acceptedAt: 1, completedAt: 2 },
        ]);
        const op = j.segments[0]!.failedOperations[0]!;
        const settled = rewrites()
          .map((r) => r(op))
          .find((r) => r !== op) as Record<string, unknown> | undefined;
        // Someone else's resource must not stay journaled as this stack's.
        expect(JSON.stringify(settled ?? {})).not.toMatch(/bucket-made|pendingCloudControlRequest/);
        expect(settled !== undefined).toBe(true);
        expect(provider.create).toHaveBeenCalledTimes(taken ? 0 : 1);
      } finally {
        ccSchema.fields = ['Id'];
      }
    });

    it.each([true, false])('a changed template’s untaken resume is unique only by its id (unique: %s)', async (unique) => {
      if (!unique) ccSchema.fields = ['Name'];
      try {
        const { engine, provider } = resumingEngine({ Name: 'before' });
        const registry = (
          engine as unknown as {
            providerRegistry: { getCloudControlProvider: () => Record<string, unknown> };
          }
        ).providerRegistry;
        Object.assign(registry.getCloudControlProvider(), {
          resumeAbandonedRequest: vi
            .fn()
            .mockResolvedValue({ status: 'succeeded', identifier: 'bucket-made', completedAt: 2 }),
          createdByRequest: vi.fn().mockResolvedValue(true),
        });
        const j = pendingJournal();
        const op = j.segments[0]!.failedOperations[0]!;
        Object.assign(op, { attemptedProperties: { Name: 'before' } });
        Object.assign(op.pendingCloudControlRequest, { acceptedAt: 1 });
        journal.loadRollbackJournal.mockResolvedValue(j);
        await engine.deploy(stackName, template);
        expect(provider.create).toHaveBeenCalled();
        const settled = rewrites().at(-1)!(op) as Record<string, unknown>;
        expect(settled).toMatchObject({
          physicalId: 'bucket-made',
          physicalIdRecoveredFromError: true,
        });
        expect(settled['createdIdentifierUnique']).toBe(unique ? true : undefined);
        const warned = vi.mocked(getLogger().warn).mock.calls.map(String).join('\n');
        expect(warned.includes('fails because the name is taken')).toBe(!unique);
      } finally {
        ccSchema.fields = ['Id'];
      }
    });

    it('takes over the resource the abandoned CREATE made, recording it, and drops the token', async () => {
      const { engine, provider, saveState } = resumingEngine({});
      await engine.deploy(stackName, template);
      expect(provider.create).not.toHaveBeenCalled();
      expect(provider.resumeCreatedResource).toHaveBeenCalledWith(
        'B',
        'AWS::S3::Bucket',
        'bucket-made',
        expect.anything(),
        expect.objectContaining({ maskSecrets: expect.any(Function) }),
        undefined
      );
      const saved = saveState.mock.calls.at(-1)![2] as StackState;
      expect(saved.resources['B']).toMatchObject({
        physicalId: 'bucket-made',
        provisionedBy: 'cc-api',
        attributes: { Arn: 'arn:b' },
      });
      // The token is dropped, leaving a plain failed CREATE.
      const op = pendingJournal().segments[0]!.failedOperations[0]!;
      const dropped = rewrites()
        .map((r) => r(op))
        .find((r) => r !== op) as Record<string, unknown>;
      expect(dropped).toBeDefined();
      expect(dropped).not.toHaveProperty('pendingCloudControlRequest');
      expect(dropped).not.toHaveProperty('physicalIdRecoveredFromError');
    });

    it('a CREATE that would send another bag creates as usual; the made resource becomes an orphan', async () => {
      const { engine, provider } = resumingEngine({ p: 'what-the-earlier-create-sent' });
      await engine.deploy(stackName, template);
      expect(provider.resumeCreatedResource).not.toHaveBeenCalled();
      expect(provider.create).toHaveBeenCalled();
      const op = pendingJournal().segments[0]!.failedOperations[0]!;
      const orphaned = rewrites()
        .map((r) => r(op))
        .find((r) => r !== op);
      expect(orphaned).toMatchObject({
        physicalId: 'bucket-made',
        physicalIdRecoveredFromError: true,
        provisionedBy: 'cc-api',
        // Offered only because its id was proven unique: deletable.
        createdIdentifierUnique: true,
      });
    });

    it('a journaled bag holding the mask is never resumed, even where the CREATE would send the same text (#7061)', async () => {
      // The mask stands for a secret the earlier CREATE sent; the bag cannot say
      // which, so it is compared with nothing and the made resource is orphaned.
      // Two guards answer this: the resume callback's own mask test
      // (journal-at-start) and, before it, the identifier-uniqueness proof's
      // refusal of a secret-bearing bag (cc-pending-requests). This pins the
      // outcome; neither guard alone is discriminated here.
      const { engine, provider } = resumingEngine({ p: '***' });
      const changes = new Map([
        ['B', { ...makeChange('B'), desiredProperties: { p: '***' } } as ResourceChange],
      ]);
      (
        engine as unknown as { diffCalculator: { calculateDiff: ReturnType<typeof vi.fn> } }
      ).diffCalculator.calculateDiff.mockResolvedValue(changes);
      await engine
        .deploy(stackName, { Resources: { B: { Type: 'AWS::S3::Bucket', Properties: { p: '***' } } } })
        .catch(() => undefined);
      expect(provider.resumeCreatedResource).not.toHaveBeenCalled();
      expect(provider.create).toHaveBeenCalled();
    });

    it('a resource that is gone is created as usual, and its request is dropped, not orphaned', async () => {
      // e.g. a takeover a failed deploy's rollback then deleted: nothing is left in AWS.
      const { engine, provider } = resumingEngine({});
      provider.resumeCreatedResource!.mockRejectedValue(
        Object.assign(new Error('gone'), { resumedResourceGone: true })
      );
      await engine.deploy(stackName, template);
      expect(provider.create).toHaveBeenCalled();
      const op = pendingJournal().segments[0]!.failedOperations[0]!;
      const settled = rewrites()
        .map((r) => r(op))
        .find((r) => r !== op) as Record<string, unknown>;
      expect(settled).not.toHaveProperty('pendingCloudControlRequest');
      expect(settled).not.toHaveProperty('physicalIdRecoveredFromError');
      const warned = vi.mocked(getLogger().warn).mock.calls.map(String).join('\n');
      expect(warned).not.toContain('left in AWS');
    });

    it('a read that fails for any other reason fails the CREATE, creating nothing beside it', async () => {
      const { engine, provider } = resumingEngine({});
      // A non-retryable failure (a throttle would be retried first).
      provider.resumeCreatedResource!.mockRejectedValue(
        Object.assign(new Error('Malformed identifier'), { name: 'ValidationException' })
      );
      await expect(engine.deploy(stackName, template)).rejects.toThrow();
      expect(provider.create).not.toHaveBeenCalled();
    });

    it('an identifier that is a name the CREATE sends is not taken over (the name refusals decide)', async () => {
      const { engine, provider } = resumingEngine({ BucketName: 'bucket-made' });
      const changes = new Map([
        ['B', { ...makeChange('B'), desiredProperties: { BucketName: 'bucket-made' } } as ResourceChange],
      ]);
      (
        engine as unknown as { diffCalculator: { calculateDiff: ReturnType<typeof vi.fn> } }
      ).diffCalculator.calculateDiff.mockResolvedValue(changes);
      await engine
        .deploy(stackName, {
          Resources: { B: { Type: 'AWS::S3::Bucket', Properties: { BucketName: 'bucket-made' } } },
        })
        .catch(() => undefined);
      expect(provider.resumeCreatedResource).not.toHaveBeenCalled();
      expect(provider.create).toHaveBeenCalled();
    });

    it('a declined name takeover says what to do, and the CREATE that collides fails without looping on the request', async () => {
      const { engine, provider } = resumingEngine({}, `${stackName}-B`);
      provider.create.mockRejectedValue(
        ccAlreadyExistsError(`CREATE failed for B: ${stackName}-B already exists`, 'AWS::S3::Bucket')
      );
      await expect(engine.deploy(stackName, template)).rejects.toThrow();
      const warned = vi.mocked(getLogger().warn).mock.calls.map(String).join('\n');
      expect(warned).toContain('cdkd cannot prove its id is unique (it may be a name');
      expect(warned).toContain('Adopt it with cdkd import');
      // The request is settled now (a proven orphan), so the next run does
      // not re-poll it and repeat this.
      const op = pendingJournal().segments[0]!.failedOperations[0]!;
      const settled = rewrites()
        .map((r) => r(op))
        .find((r) => r !== op) as Record<string, unknown>;
      expect(settled).toMatchObject({ physicalId: `${stackName}-B`, physicalIdRecoveredFromError: true });
      expect(settled).not.toHaveProperty('pendingCloudControlRequest');
      expect(settled).not.toHaveProperty('createdIdentifierUnique');
    });

    it('an identifier that is the name cdkd generates for the resource is not taken over', async () => {
      // `{stackName}-{logicalId}`: what cdkd generates for an unnamed resource,
      // and what Cloud Control returns as a name-keyed type's identifier.
      const { engine, provider } = resumingEngine({}, `${stackName}-B`);
      await engine.deploy(stackName, template);
      expect(provider.resumeCreatedResource).not.toHaveBeenCalled();
      expect(provider.create).toHaveBeenCalled();
      const op = pendingJournal().segments[0]!.failedOperations[0]!;
      expect(rewrites().map((r) => r(op)).find((r) => r !== op)).toMatchObject({
        physicalId: `${stackName}-B`,
        physicalIdRecoveredFromError: true,
      });
    });

    // go-to-k/cdkd#5064: the deploy derives the planned name in the RECORD's
    // own stack instance scope (`deploy-flow.ts`'s `nameScope()`), and must
    // forward that SAME id to `resolvePendingCloudControlRequests` so the
    // identifier-uniqueness check recognises a v13-suffixed name as cdkd's
    // own, exactly as it recognises the legacy `{stackName}-{logicalId}` form
    // above.
    it("an identifier that is the v13 record's own suffixed name is not taken over", async () => {
      const STACK_INSTANCE_ID = '3f2c1d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f';
      const suffixedIdentifier = withStackScope(
        { stackName, stackInstanceId: STACK_INSTANCE_ID, nameGenerations: new Map() },
        () => generateResourceName('B', { maxLength: 63, lowercase: true })
      );
      const { engine, provider } = resumingEngine({}, suffixedIdentifier);
      (
        engine as unknown as { stateBackend: { getState: ReturnType<typeof vi.fn> } }
      ).stateBackend.getState.mockResolvedValue({
        state: {
          version: 13,
          stackName,
          region: 'us-east-1',
          resources: {},
          outputs: {},
          lastModified: Date.now(),
          stackInstanceId: STACK_INSTANCE_ID,
        },
        etag: 'e0',
      });
      await engine.deploy(stackName, template);
      expect(provider.resumeCreatedResource).not.toHaveBeenCalled();
      expect(provider.create).toHaveBeenCalled();
    });

    // go-to-k/cdkd#5064: a first deploy re-run after a crash has no record;
    // its id is only in the write-ahead sibling, read WITHOUT minting, so the
    // earlier attempt's suffixed name still reads as a name.
    it('with no record yet, the write-ahead id makes a suffixed name read as generated', async () => {
      const STACK_INSTANCE_ID = '3f2c1d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f';
      const suffixedIdentifier = withStackScope(
        { stackName, stackInstanceId: STACK_INSTANCE_ID, nameGenerations: new Map() },
        () => generateResourceName('B', { maxLength: 63, lowercase: true })
      );
      const { engine, provider } = resumingEngine({}, suffixedIdentifier);
      const backend = (
        engine as unknown as {
          stateBackend: {
            getState: ReturnType<typeof vi.fn>;
            readStackInstanceSibling?: ReturnType<typeof vi.fn>;
            stackInstanceIdForFirstWrite: ReturnType<typeof vi.fn>;
          };
        }
      ).stateBackend;
      backend.getState.mockResolvedValue(null);
      backend.readStackInstanceSibling = vi.fn().mockResolvedValue(STACK_INSTANCE_ID);
      backend.stackInstanceIdForFirstWrite.mockResolvedValue(STACK_INSTANCE_ID);
      await engine.deploy(stackName, template).catch(() => undefined);
      expect(backend.readStackInstanceSibling).toHaveBeenCalledTimes(1);
      expect(provider.resumeCreatedResource).not.toHaveBeenCalled();
      const op = pendingJournal().segments[0]!.failedOperations[0]!;
      const settled = rewrites()
        .map((r) => r(op))
        .find((r) => r !== op) as Record<string, unknown>;
      expect(settled).toMatchObject({ physicalId: suffixedIdentifier });
      expect(settled).not.toHaveProperty('createdIdentifierUnique');
    });

    it('a deploy with a record never reads the write-ahead sibling', async () => {
      const { engine } = resumingEngine({});
      const backend = (
        engine as unknown as { stateBackend: { readStackInstanceSibling?: ReturnType<typeof vi.fn> } }
      ).stateBackend;
      backend.readStackInstanceSibling = vi.fn().mockResolvedValue(undefined);
      await engine.deploy(stackName, template).catch(() => undefined);
      expect(backend.readStackInstanceSibling).not.toHaveBeenCalled();
    });

    it.each([
      ['an ARN embedding it', 'arn:aws:s3:::my-bucket'],
      ['a composite embedding it', 'parent-id|my-bucket'],
    ])('an identifier that is %s, of a name the CREATE sends, is not taken over', async (_n, id) => {
      const { engine, provider } = resumingEngine({ BucketName: 'my-bucket' }, id);
      const changes = new Map([
        ['B', { ...makeChange('B'), desiredProperties: { BucketName: 'my-bucket' } } as ResourceChange],
      ]);
      (
        engine as unknown as { diffCalculator: { calculateDiff: ReturnType<typeof vi.fn> } }
      ).diffCalculator.calculateDiff.mockResolvedValue(changes);
      await engine.deploy(stackName, {
        Resources: { B: { Type: 'AWS::S3::Bucket', Properties: { BucketName: 'my-bucket' } } },
      });
      expect(provider.resumeCreatedResource).not.toHaveBeenCalled();
      expect(provider.create).toHaveBeenCalled();
    });

    it('an ARN of AWS-minted parts is still taken over (the split declines only names)', async () => {
      const { engine, provider } = resumingEngine(
        {},
        'arn:aws:ec2:us-east-1:123456789012:prefix-list/pl-0abc1234def567890'
      );
      await engine.deploy(stackName, template);
      expect(provider.resumeCreatedResource).toHaveBeenCalled();
      expect(provider.create).not.toHaveBeenCalled();
    });

    it('a held identifier is neither taken over nor turned into a deletable orphan (#8310)', async () => {
      const { engine, provider } = resumingEngine({}, 'bucket-made', {
        Other: {
          physicalId: 'bucket-made',
          resourceType: 'AWS::S3::Bucket',
          properties: {},
          attributes: {},
        } as ResourceState,
      });
      await engine.deploy(stackName, template);
      expect(provider.resumeCreatedResource).not.toHaveBeenCalled();
      const op = pendingJournal().segments[0]!.failedOperations[0]!;
      const dropped = rewrites().map((r) => r(op)).find((r) => r !== op);
      expect(dropped).toBeDefined();
      expect(dropped).not.toHaveProperty('pendingCloudControlRequest');
      expect(dropped).not.toHaveProperty('physicalIdRecoveredFromError');
      expect(dropped).not.toHaveProperty('physicalId');
    });

    it.each([true, false])('rechecks a held identifier after offering a resume, same bag=%s (#8310)', async (sameBag) => {
      const { engine, provider } = resumingEngine({}, 'bucket-made', {
        Other: { physicalId: 'bucket-made', resourceType: 'AWS::S3::Bucket', properties: {} },
      });
      // Seed an offer made before Other took this key, bypassing the
      // settlement guard above. Both takeover and final cleanup re-check it.
      journal.loadRollbackJournal.mockImplementationOnce(async () => {
        engine.resumedCreates.set('B', {
          requestToken: 'tok-3252',
          identifier: 'bucket-made',
          resourceType: 'AWS::S3::Bucket',
          attemptedProperties: sameBag ? {} : { p: 'changed' },
        });
        return null;
      }).mockResolvedValue(null);
      if (sameBag) {
        await expect(engine.deploy(stackName, template)).rejects.toMatchObject({
          cause: expect.objectContaining({ message: expect.stringContaining('Other holds the same identifier') }),
        });
        expect(provider.create).not.toHaveBeenCalled();
      } else {
        await engine.deploy(stackName, template);
        expect(provider.create).toHaveBeenCalled();
        const op = pendingJournal().segments[0]!.failedOperations[0]!;
        const dropped = rewrites().map((r) => r(op)).find((r) => r !== op);
        expect(dropped).toBeDefined();
        expect(dropped).not.toHaveProperty('pendingCloudControlRequest');
        expect(dropped).not.toHaveProperty('physicalIdRecoveredFromError');
      }
      expect(provider.resumeCreatedResource).not.toHaveBeenCalled();
    });

    it('a logical id whose type changed is not offered for takeover', async () => {
      const { engine, provider } = resumingEngine({});
      await engine.deploy(stackName, {
        Resources: { B: { Type: 'AWS::SQS::Queue', Properties: {} } },
      });
      expect(provider.resumeCreatedResource).not.toHaveBeenCalled();
    });

    // go-to-k/cdkd#3252 x secrets: the comparison at create.ts must be made
    // against the REDACTED bag (what the journal actually holds), not the
    // resolver's raw plaintext -- else a resource whose create carried a
    // secret never matches its own journal entry and is wrongly re-created.
    //
    // The settle-time uniqueness check (`ccIdentifierIsUnique`,
    // `cc-pending-requests.ts`) is a SEPARATE, deliberately conservative gate:
    // ANY secret-bearing bag answers "not unique" there and is orphaned
    // before create.ts's own redacted-bag comparison is ever reached, so
    // `resumedCreates` is seeded directly here (bypassing `settlePending`) to
    // isolate the ONE thing this case targets. `loadRollbackJournal`
    // returning no pending request means `settlePending` finds nothing to
    // settle and leaves the seeded entry alone.
    it('resumes a take over whose resolved properties carry a secret the journal holds redacted', async () => {
      const secretValue = 'super-secret-value';
      const secretExpr = '{{resolve:secretsmanager:s:SecretString:n::}}';
      const { engine, provider } = resumingEngine({ p: secretExpr });
      journal.loadRollbackJournal.mockImplementation(async () => {
        (
          engine as unknown as {
            resumedCreates: Map<
              string,
              {
                requestToken: string;
                identifier: string;
                resourceType: string;
                attemptedProperties: Record<string, unknown>;
              }
            >;
          }
        ).resumedCreates.set('B', {
          requestToken: 'tok-secret',
          identifier: 'bucket-made',
          resourceType: 'AWS::S3::Bucket',
          attemptedProperties: { p: secretExpr },
        });
        return null;
      });
      const resolver = (engine as unknown as { resolver: { resolve: ReturnType<typeof vi.fn> } })
        .resolver;
      resolver.resolve.mockImplementation(
        (value: unknown, ctx?: { recordedSecretValues?: Map<string, string> }) => {
          ctx?.recordedSecretValues?.set(secretValue, secretExpr);
          return Promise.resolve({ ...(value as object), p: secretValue });
        }
      );
      await engine.deploy(stackName, template);
      expect(provider.create).not.toHaveBeenCalled();
      expect(provider.resumeCreatedResource).toHaveBeenCalled();
    });

    it("a failed settle of the deploy's resumes is warned about, and the deploy still succeeds", async () => {
      const { engine } = resumingEngine({ p: 'changed' });
      journal.rewriteRollbackJournalFailedOperations.mockRejectedValue(new Error('S3 down'));
      await expect(engine.deploy(stackName, template)).resolves.toBeDefined();
      const warned = vi.mocked(getLogger().warn).mock.calls.map(String).join('\n');
      expect(warned).toContain('Could not settle the resumed Cloud Control requests');
    });

    it('a journal re-read that fails after the settle is advisory, as the first read is', async () => {
      const { engine } = resumingEngine({});
      const j = pendingJournal();
      journal.loadRollbackJournal
        .mockResolvedValueOnce(j)
        .mockRejectedValueOnce(new Error('S3 down'))
        .mockResolvedValue(null);
      // The orphan settle (a cancelled request) rewrites, so 1b re-reads.
      (
        engine as unknown as { providerRegistry: { getCloudControlProvider: ReturnType<typeof vi.fn> } }
      ).providerRegistry.getCloudControlProvider.mockReturnValue({
        resumeAbandonedRequest: vi.fn().mockResolvedValue({ status: 'cancelled' }),
        buildResumeCommand: vi.fn(),
      });
      await expect(engine.deploy(stackName, template)).resolves.toBeDefined();
    });

    it('an unreadable initial journal fails closed only for keys that need an ownership check (#8310)', async () => {
      const { engine, provider } = resumingEngine({});
      journal.loadRollbackJournal.mockRejectedValueOnce(new Error('S3 down')).mockResolvedValue(null);
      const check = vi.fn(() => getStackRecords()!.ccCreateKeys!.holder('AWS::S3::Bucket', 'missing', 'B'));
      provider.create.mockImplementation(async () => {
        expect(getStackRecords()!.ccCreateKeys!.holder('AWS::Test::Skipped', 'other', 'B')).toBeUndefined();
        expect(check).toThrow(/rollback journal could not be read/);
        return { physicalId: 'fresh', attributes: {} };
      });
      await engine.deploy(stackName, template);
      expect(check).toHaveBeenCalledOnce();
    });

    it('an untaken resume cannot become a deletable orphan of a replacement this deploy retained (#8310)', async () => {
      const { engine } = resumingEngine({});
      const resourceType = 'AWS::S3::Bucket';
      engine.resumedCreates.set('B', {
        requestToken: 'tok-3252', identifier: 'old', resourceType, attemptedProperties: {},
      });
      const previous = { resourceType, physicalId: 'old', attributes: {}, properties: {} };
      const prev: StackState = { version: 8, stackName, region: 'us-east-1', resources: { A: previous }, outputs: {}, lastModified: 1 };
      journal.loadRollbackJournal.mockResolvedValue(null);
      await settleJournalAfterSuccess(engine.rollbackDeps(), stackName, [
        { logicalId: 'A', changeType: 'UPDATE', resourceType, previousState: previous, oldResourceRetained: true, physicalId: 'new' },
      ], prev, { A: { ...previous, physicalId: 'new' } }, false);
      const op = pendingJournal().segments[0]!.failedOperations[0]!;
      const dropped = rewrites().map(r => r(op)).find(r => r !== op);
      expect(dropped).toBeDefined();
      expect(dropped).not.toHaveProperty('physicalIdRecoveredFromError');
      expect(dropped).not.toHaveProperty('pendingCloudControlRequest');
    });

    it('a failed re-read keeps both earlier and newly settled orphan keys (#8310)', async () => {
      const { engine, provider } = resumingEngine({});
      const j = pendingJournal();
      Object.assign(j.segments[0]!.failedOperations[0]!, { logicalId: 'Abandoned' });
      journal.rewriteRollbackJournalFailedOperations.mockImplementationOnce(async (_stack, _region, rewrite) => {
        for (const op of j.segments[0]!.failedOperations) rewrite(op);
      });
      Object.assign(j.segments[0]!, { failedOperations: [
        ...j.segments[0]!.failedOperations,
        { logicalId: 'Earlier', resourceType: 'AWS::S3::Bucket', changeType: 'CREATE',
          physicalIdRecoveredFromError: true, physicalId: 'earlier' },
      ] });
      journal.loadRollbackJournal.mockResolvedValueOnce(j).mockRejectedValueOnce(new Error('S3 down')).mockResolvedValue(null);
      (
        engine as unknown as { providerRegistry: { getCloudControlProvider: ReturnType<typeof vi.fn> } }
      ).providerRegistry.getCloudControlProvider.mockReturnValue({
        resumeAbandonedRequest: vi.fn().mockResolvedValue({ status: 'failed', remnant: 'settled' }),
        buildResumeCommand: vi.fn(),
      });
      const holders: Array<string | undefined> = [];
      provider.create.mockImplementation(async () => {
        const keys = getStackRecords()!.ccCreateKeys!;
        for (const id of ['earlier', 'settled', 'fresh']) holders.push(keys.holder('AWS::S3::Bucket', id, 'B'));
        return { physicalId: 'fresh', attributes: {} };
      });
      await engine.deploy(stackName, template);
      expect(holders).toEqual([expect.stringContaining('Earlier'), expect.stringContaining('Abandoned'), undefined]);
    });

    it('a journaled bag carrying a secret mask is never offered for takeover', async () => {
      const { engine, provider } = resumingEngine({ Secret: '****' });
      const { SECRET_MASK } = await import('../../../src/deployment/secret-redaction.js');
      const j = pendingJournal();
      Object.assign(j.segments[0]!.failedOperations[0]!, { attemptedProperties: { Secret: SECRET_MASK } });
      journal.loadRollbackJournal.mockResolvedValue(j);
      await engine.deploy(stackName, template);
      expect(provider.resumeCreatedResource).not.toHaveBeenCalled();
      const op = j.segments[0]!.failedOperations[0]!;
      expect(rewrites().map((r) => r(op)).find((r) => r !== op)).toMatchObject({
        physicalId: 'bucket-made',
        physicalIdRecoveredFromError: true,
      });
    });

    it('a CREATE that goes through an SDK provider now is not taken over', async () => {
      const { engine, provider } = resumingEngine({});
      (
        engine as unknown as { providerRegistry: { getProviderFor: ReturnType<typeof vi.fn> } }
      ).providerRegistry.getProviderFor.mockReturnValue({ provider, provisionedBy: 'sdk' });
      await engine.deploy(stackName, template);
      expect(provider.resumeCreatedResource).not.toHaveBeenCalled();
      expect(provider.create).toHaveBeenCalled();
    });
  });

  it('next deploy keeps the generic note for a journal that still has completed ops', async () => {
    const changes = new Map([['A', makeChange('A')]]);
    const engine = buildEngine({ changes, deps: { A: [] }, currentEtag: 'e0' });
    journal.loadRollbackJournal.mockResolvedValue({
      journalVersion: 1,
      stackName,
      region: 'us-east-1',
      segments: [
        {
          timestamp: 1,
          reason: 'no-rollback-failure',
          initialDeploy: false,
          operations: [{ logicalId: 'A', changeType: 'CREATE', resourceType: 'AWS::S3::Bucket', physicalId: 'p' }],
          failedOperations: [{ logicalId: 'B', changeType: 'CREATE', resourceType: 'AWS::S3::Bucket' }],
        },
      ],
    });
    await engine.deploy(stackName, template);
    const infoCalls = vi.mocked(getLogger().info).mock.calls.map((c) => String(c[0]));
    expect(infoCalls.some((m) => m.includes('failed and was not rolled back'))).toBe(true);
    expect(infoCalls.some((m) => m.includes('automatically rolled back'))).toBe(false);
  });

  it('records the failed op with previousState + attemptedProperties (#1198)', async () => {
    const changes = new Map([
      ['A', makeChange('A')],
      ['B', makeChange('B')],
    ]);
    // B is an UPDATE whose provider call fails — its pre-op state and the
    // attempted (resolved) desired properties must land on the segment.
    const bChange = {
      logicalId: 'B',
      changeType: 'UPDATE',
      resourceType: 'AWS::S3::Bucket',
      desiredProperties: { p: 'new' },
      currentProperties: { p: 'old' },
      propertyChanges: [{ path: 'p', requiresReplacement: false }],
    } as unknown as ResourceChange;
    changes.set('B', bChange);
    const prevB: ResourceState = {
      physicalId: 'phys-B-old',
      resourceType: 'AWS::S3::Bucket',
      properties: { p: 'old' },
      attributes: {},
      dependencies: [],
    };
    const engine = buildEngine({
      changes,
      deps: { A: [], B: [] },
      noRollback: true,
      currentEtag: 'e0',
      currentResources: { B: prevB },
    });
    const provider = (
      engine as unknown as {
        providerRegistry: {
          getProviderFor: () => { provider: { update: ReturnType<typeof vi.fn> } };
        };
      }
    ).providerRegistry.getProviderFor().provider;
    provider.update.mockRejectedValue(new Error('update failed: B'));
    await expect(engine.deploy(stackName, template)).rejects.toThrow();
    const seg = journal.appendRollbackJournalSegment.mock.calls[0]![2];
    expect(seg.failedOperations).toHaveLength(1);
    const failed = seg.failedOperations[0];
    expect(failed.logicalId).toBe('B');
    expect(failed.changeType).toBe('UPDATE');
    expect(failed.previousState).toMatchObject({ physicalId: 'phys-B-old', properties: { p: 'old' } });
    expect(failed.physicalId).toBe('phys-B-old');
    expect(failed.attemptedProperties).toEqual({ p: 'new' });
  });

  it.each([['UPDATE', 'update']] as const)(
    'journals a %s refused as belonging to someone else WITHOUT its attempted bag (go-to-k/cdkd#4355)',
    async (changeType, method) => {
      // The bag is what the next deploy reads as "this stack attempted that
      // resource", and what `--revert-failed` reverts an UPDATE from: kept, it
      // would make the next deploy adopt the resource the refusal declined.
      const change = {
        logicalId: 'B',
        changeType,
        resourceType: 'AWS::S3::Bucket',
        desiredProperties: { p: 'new' },
        currentProperties: { p: 'old' },
        propertyChanges: [{ path: 'p', requiresReplacement: false }],
      } as unknown as ResourceChange;
      const prevB: ResourceState = {
        physicalId: 'phys-B-old',
        resourceType: 'AWS::S3::Bucket',
        properties: { p: 'old' },
        attributes: {},
        dependencies: [],
      };
      const engine = buildEngine({
        changes: new Map([['B', change]]),
        deps: { B: [] },
        noRollback: true,
        currentEtag: 'e0',
        ...(changeType === 'UPDATE' && { currentResources: { B: prevB } }),
      });
      const provider = (
        engine as unknown as {
          providerRegistry: {
            getProviderFor: () => {
              provider: Record<'create' | 'update', ReturnType<typeof vi.fn>>;
            };
          };
        }
      ).providerRegistry.getProviderFor().provider;
      provider[method].mockRejectedValue(
        markRefusedBeforeApplying(new Error('B already exists and is not ours'))
      );

      await expect(engine.deploy(stackName, template)).rejects.toThrow();

      const seg = journal.appendRollbackJournalSegment.mock.calls[0]![2];
      expect(seg.failedOperations).toHaveLength(1);
      expect(seg.failedOperations[0].logicalId).toBe('B');
      expect(seg.failedOperations[0].changeType).toBe(changeType);
      expect(seg.failedOperations[0]).not.toHaveProperty('attemptedProperties');
    }
  );

  // go-to-k/cdkd#4356: a CREATE refused before anything was applied, with no
  // physical id, left nothing of this stack's to revert. Journaled, its only
  // effect was `--revert-failed` advising to delete the resource that refused
  // it -- another owner's -- and the clean auto-rollback keeping a failed-only
  // segment whose note says the failed resource "may be partially applied".
  describe('a CREATE refused before anything was applied (go-to-k/cdkd#4356)', () => {
    function refusedCreateEngine(noRollback: boolean, failure: Error) {
      const changes = new Map([
        ['A', makeChange('A')],
        ['B', { ...makeChange('B'), desiredProperties: { p: 'new' } } as ResourceChange],
      ]);
      // B waits for A so A's create COMPLETES first: the segment then has a
      // completed op, and the auto-rollback a clean replay to settle.
      const engine = buildEngine({ changes, deps: { A: [], B: ['A'] }, noRollback, currentEtag: 'e0' });
      const provider = (
        engine as unknown as {
          providerRegistry: { getProviderFor: () => { provider: { create: ReturnType<typeof vi.fn> } } };
        }
      ).providerRegistry.getProviderFor().provider;
      provider.create.mockImplementation((logicalId: string) =>
        logicalId === 'B'
          ? Promise.reject(failure)
          : Promise.resolve({ physicalId: `phys-${logicalId}`, attributes: {} })
      );
      return engine;
    }

    it('is not journaled as a failed op (--no-rollback)', async () => {
      const engine = refusedCreateEngine(true, markRefusedBeforeApplying(new Error('B is not ours')));
      await expect(engine.deploy(stackName, template)).rejects.toThrow();
      expect(journal.appendRollbackJournalSegment).toHaveBeenCalledOnce();
      const seg = journal.appendRollbackJournalSegment.mock.calls[0]![2];
      expect(seg.operations.map((o: { logicalId: string }) => o.logicalId)).toEqual(['A']);
      expect(seg).not.toHaveProperty('failedOperations');
    });

    it('leaves a clean auto-rollback with no failed-only segment to keep', async () => {
      const engine = refusedCreateEngine(false, markRefusedBeforeApplying(new Error('B is not ours')));
      await expect(engine.deploy(stackName, template)).rejects.toThrow();
      // Only the pre-rollback segment; the settle pops it and re-records none.
      expect(journal.appendRollbackJournalSegment).toHaveBeenCalledOnce();
      expect(journal.appendRollbackJournalSegment.mock.calls[0]![2]).not.toHaveProperty('failedOperations');
      expect(journal.popRollbackJournalSegment).toHaveBeenCalledWith(stackName, 'us-east-1');
    });

    // B1 of the #4522 review: an attempt whose only failure is a refused
    // CREATE, with nothing completed, writes NO segment. Its clean
    // auto-rollback must not then settle (pop) the newest segment, which is
    // an OLDER attempt's revert record.
    it('an attempt that wrote no segment leaves an older journal untouched', async () => {
      const changes = new Map([['B', makeChange('B')]]);
      const engine = buildEngine({ changes, deps: { B: [] }, noRollback: false, currentEtag: 'e0' });
      const provider = (
        engine as unknown as {
          providerRegistry: { getProviderFor: () => { provider: { create: ReturnType<typeof vi.fn> } } };
        }
      ).providerRegistry.getProviderFor().provider;
      provider.create.mockRejectedValue(markRefusedBeforeApplying(new Error('B is not ours')));

      await expect(engine.deploy(stackName, template)).rejects.toThrow();

      expect(journal.appendRollbackJournalSegment).not.toHaveBeenCalled();
      expect(journal.popRollbackJournalSegment).not.toHaveBeenCalled();
      expect(journal.deleteRollbackJournal).not.toHaveBeenCalled();
    });

    it('an attempt whose segment write FAILED does not pop an older segment either', async () => {
      const engine = refusedCreateEngine(false, new Error('B failed mid-create'));
      journal.appendRollbackJournalSegment.mockRejectedValueOnce(new Error('S3 down'));

      await expect(engine.deploy(stackName, template)).rejects.toThrow();

      expect(journal.popRollbackJournalSegment).not.toHaveBeenCalled();
      expect(journal.deleteRollbackJournal).not.toHaveBeenCalled();
    });

    it('control: a refused UPDATE is still journaled, even over a record with no physical id', async () => {
      // Only a CREATE has nothing of this stack's behind it. An UPDATE's
      // previous record is this stack's, whatever its id says.
      const change = {
        logicalId: 'B',
        changeType: 'UPDATE',
        resourceType: 'AWS::S3::Bucket',
        desiredProperties: { p: 'new' },
        currentProperties: { p: 'old' },
        propertyChanges: [{ path: 'p', requiresReplacement: false }],
      } as unknown as ResourceChange;
      const prevB = {
        resourceType: 'AWS::S3::Bucket',
        properties: { p: 'old' },
        attributes: {},
        dependencies: [],
      } as unknown as ResourceState;
      const engine = buildEngine({
        changes: new Map([['B', change]]),
        deps: { B: [] },
        noRollback: true,
        currentEtag: 'e0',
        currentResources: { B: prevB },
      });
      const provider = (
        engine as unknown as {
          providerRegistry: { getProviderFor: () => { provider: { update: ReturnType<typeof vi.fn> } } };
        }
      ).providerRegistry.getProviderFor().provider;
      provider.update.mockRejectedValue(markRefusedBeforeApplying(new Error('B is not ours')));
      await expect(engine.deploy(stackName, template)).rejects.toThrow();
      const seg = journal.appendRollbackJournalSegment.mock.calls[0]![2];
      expect(seg.failedOperations.map((o: { logicalId: string }) => o.logicalId)).toEqual(['B']);
      expect(seg.failedOperations[0].physicalId).toBeUndefined();
    });

    // go-to-k/cdkd#3211, through `deploy()`: the UPDATE of a record with no
    // usable physical id is refused before anything is sent, so it fails the
    // deploy and journals no attempted bag.
    it('an UPDATE over a record with a blank physical id fails the deploy with no attempted bag (go-to-k/cdkd#3211)', async () => {
      const change = {
        logicalId: 'B',
        changeType: 'UPDATE',
        resourceType: 'AWS::S3::Bucket',
        desiredProperties: { p: 'new' },
        currentProperties: { p: 'old' },
        propertyChanges: [{ path: 'p', requiresReplacement: false }],
      } as unknown as ResourceChange;
      const prevB = {
        physicalId: '  ',
        resourceType: 'AWS::S3::Bucket',
        properties: { p: 'old' },
        attributes: {},
        dependencies: [],
      } as unknown as ResourceState;
      const engine = buildEngine({
        changes: new Map([['B', change]]),
        deps: { B: [] },
        noRollback: true,
        currentEtag: 'e0',
        currentResources: { B: prevB },
      });
      const provider = (
        engine as unknown as {
          providerRegistry: { getProviderFor: () => { provider: { update: ReturnType<typeof vi.fn> } } };
        }
      ).providerRegistry.getProviderFor().provider;
      const error = await engine.deploy(stackName, template).then(
        () => undefined,
        (e: unknown) => e
      );
      let chain = '';
      for (let e: unknown = error; e instanceof Error; e = (e as { cause?: unknown }).cause) {
        chain += `${e.message} | `;
      }
      expect(chain).toContain('did not try to update it');
      expect(provider.update).not.toHaveBeenCalled();
      const seg = journal.appendRollbackJournalSegment.mock.calls[0]![2];
      expect(seg.failedOperations.map((o: { logicalId: string }) => o.logicalId)).toEqual(['B']);
      expect(seg.failedOperations[0]).not.toHaveProperty('attemptedProperties');
    });

    it('a template-removal DELETE over a blank physical id reports deleteSkipped (go-to-k/cdkd#3211)', async () => {
      const change = {
        logicalId: 'D',
        changeType: 'DELETE',
        resourceType: 'AWS::S3::Bucket',
        currentProperties: {},
      } as unknown as ResourceChange;
      const prevD = {
        physicalId: '',
        resourceType: 'AWS::S3::Bucket',
        properties: {},
        attributes: {},
        dependencies: [],
      } as unknown as ResourceState;
      const engine = buildEngine({
        changes: new Map([['D', change]]),
        deps: { D: [] },
        currentEtag: 'e0',
        currentResources: { D: prevD },
      });
      const provider = (
        engine as unknown as {
          providerRegistry: { getProviderFor: () => { provider: { delete: ReturnType<typeof vi.fn> } } };
        }
      ).providerRegistry.getProviderFor().provider;
      const result = await engine.deploy(stackName, template);
      expect(provider.delete).not.toHaveBeenCalled();
      // The count the CLI turns into exit 2 (`--allow-unaddressed`).
      expect(result.deleteSkipped).toBe(1);
      expect(result.deleted).toBe(0);
    });

    it('control: a refused CREATE that carries a physical id is still journaled', async () => {
      // A CREATE over a record state already holds (a re-create under the
      // same id) names a resource; dropping its record could lose it.
      const prevB: ResourceState = {
        physicalId: 'phys-B-old',
        resourceType: 'AWS::S3::Bucket',
        properties: { p: 'old' },
        attributes: {},
        dependencies: [],
      };
      const engine = buildEngine({
        changes: new Map([['B', { ...makeChange('B'), desiredProperties: { p: 'new' } } as ResourceChange]]),
        deps: { B: [] },
        noRollback: true,
        currentEtag: 'e0',
        currentResources: { B: prevB },
      });
      const provider = (
        engine as unknown as {
          providerRegistry: { getProviderFor: () => { provider: { create: ReturnType<typeof vi.fn> } } };
        }
      ).providerRegistry.getProviderFor().provider;
      provider.create.mockRejectedValue(markRefusedBeforeApplying(new Error('B is not ours')));
      await expect(engine.deploy(stackName, template)).rejects.toThrow();
      const seg = journal.appendRollbackJournalSegment.mock.calls[0]![2];
      expect(seg.failedOperations.map((o: { logicalId: string }) => o.logicalId)).toEqual(['B']);
      expect(seg.failedOperations[0].physicalId).toBe('phys-B-old');
      expect(seg.failedOperations[0]).not.toHaveProperty('attemptedProperties');
    });

    it('control: an UNMARKED failed CREATE is still journaled', async () => {
      const engine = refusedCreateEngine(true, new Error('B failed mid-create'));
      await expect(engine.deploy(stackName, template)).rejects.toThrow();
      const seg = journal.appendRollbackJournalSegment.mock.calls[0]![2];
      expect(seg.failedOperations.map((o: { logicalId: string }) => o.logicalId)).toEqual(['B']);
      expect(seg.failedOperations[0].attemptedProperties).toEqual({ p: 'new' });
    });
  });

  // go-to-k/cdkd#1710: a CREATE whose provider proved its create call returned
  // before the failure journals that resource, which no state record holds.
  describe('a CREATE that made its resource and then failed (go-to-k/cdkd#1710)', () => {
    function failingCreateEngine(failure: Error, tmpl: CloudFormationTemplate = template) {
      const changes = new Map([['B', { ...makeChange('B'), desiredProperties: { p: 'new' } } as ResourceChange]]);
      const engine = buildEngine({ changes, deps: { B: [] }, noRollback: true, currentEtag: 'e0' });
      const provider = (
        engine as unknown as {
          providerRegistry: { getProviderFor: () => { provider: { create: ReturnType<typeof vi.fn> } } };
        }
      ).providerRegistry.getProviderFor().provider;
      provider.create.mockRejectedValue(failure);
      return { engine, tmpl };
    }

    async function journaledB(failure: Error, tmpl?: CloudFormationTemplate) {
      const { engine, tmpl: t } = failingCreateEngine(failure, tmpl);
      await expect(engine.deploy(stackName, t)).rejects.toThrow();
      const seg = journal.appendRollbackJournalSegment.mock.calls[0]![2];
      return seg.failedOperations.find((o: { logicalId: string }) => o.logicalId === 'B');
    }

    it('journals the marked id with its provenance, the sdk route and the DeletionPolicy', async () => {
      const op = await journaledB(
        markCreatedBeforeFailure(new ProvisioningError('retention rejected', 'AWS::S3::Bucket', 'B', 'b-1'), 'B', 'AWS::S3::Bucket', 'b-1'),
        { Resources: { B: { Type: 'AWS::S3::Bucket', Properties: {}, DeletionPolicy: 'Retain' } } }
      );
      expect(op.physicalId).toBe('b-1');
      expect(op.physicalIdRecoveredFromError).toBe(true);
      expect(op.provisionedBy).toBe('sdk');
      expect(op.deletionPolicy).toBe('Retain');
      expect(op.attemptedProperties).toEqual({ p: 'new' });
    });

    // go-to-k/cdkd#3252: an abandoned Cloud Control CREATE may still make its
    // resource; its token is journaled for the next run to re-poll.
    it('journals the request token of an abandoned Cloud Control CREATE, on the cc-api route', async () => {
      const op = await journaledB(
        // The marker `CloudControlWaitAbandonedError`'s constructor stamps
        // (the provider module is mocked in this file).
        markWaitAbandoned(
          new ProvisioningError('CREATE of B: cdkd stopped waiting', 'AWS::S3::Bucket', 'B', 'b-maybe'),
          { requestToken: 'tok-3252', operation: 'CREATE' }
        ),
        { Resources: { B: { Type: 'AWS::S3::Bucket', Properties: {}, DeletionPolicy: 'Retain' } } }
      );
      expect(op.pendingCloudControlRequest).toEqual({
        requestToken: 'tok-3252',
        abandonedAt: expect.any(Number),
      });
      expect(op.provisionedBy).toBe('cc-api');
      expect(op.deletionPolicy).toBe('Retain');
      // The last-seen identifier (the error's physicalId) is message-only:
      // nothing is recorded as made.
      expect(op.physicalId).toBeUndefined();
      expect(op.physicalIdRecoveredFromError).toBeUndefined();
    });

    it('an abandoned CREATE the provider also proved made its resource journals the proof, no token', async () => {
      const op = await journaledB(
        markCreatedBeforeFailure(
          markWaitAbandoned(new ProvisioningError('x', 'AWS::S3::Bucket', 'B'), {
            requestToken: 'tok-3252',
            operation: 'CREATE',
          }),
          'B',
          'AWS::S3::Bucket',
          'b-1'
        )
      );
      expect(op.physicalIdRecoveredFromError).toBe(true);
      expect(op.pendingCloudControlRequest).toBeUndefined();
    });

    // go-to-k/cdkd#7367: "name taken, nothing created" rides only on a CREATE
    // that recorded no resource. A collision whose provider also proved a
    // created id, or whose Cloud Control wait was abandoned, journals none.
    const collisionOf = (logicalId: string): ProvisioningError =>
      new ProvisioningError(
        `Failed to create ${logicalId}: AWS reports that it already exists.`,
        'AWS::S3::Bucket',
        logicalId,
        undefined,
        Object.assign(new Error('Bucket already exists'), {
          name: 'ResourceConflictException',
          $metadata: { httpStatusCode: 409 },
        })
      );

    it('a name collision journals nameTakenAtCreate, and the engine-written op round-trips the journal parser (go-to-k/cdkd#7367)', async () => {
      const op = await journaledB(collisionOf('B'));
      expect(op.nameTakenAtCreate).toBe(true);
      const body = JSON.stringify({
        journalVersion: 1,
        stackName,
        region: 'us-east-1',
        segments: [{ timestamp: 1, reason: 'deploy-failed', initialDeploy: false, operations: [], failedOperations: [op] }],
      });
      expect(parseRollbackJournal(body, stackName).segments[0]!.failedOperations![0]).toMatchObject({
        logicalId: 'B',
        nameTakenAtCreate: true,
      });
    });

    it('a name collision that also proved a created id, or abandoned its Cloud Control wait, journals no nameTakenAtCreate (go-to-k/cdkd#7367)', async () => {
      const created = await journaledB(markCreatedBeforeFailure(collisionOf('B'), 'B', 'AWS::S3::Bucket', 'b-1'));
      expect(created.physicalIdRecoveredFromError).toBe(true);
      expect(created).not.toHaveProperty('nameTakenAtCreate');
      const pending = await journaledB(
        markWaitAbandoned(collisionOf('B'), { requestToken: 'tok-7367', operation: 'CREATE' })
      );
      expect(pending.pendingCloudControlRequest?.requestToken).toBe('tok-7367');
      expect(pending).not.toHaveProperty('nameTakenAtCreate');
    });

    it('a template with no DeletionPolicy journals none beside the token, and an odd token is not journaled', async () => {
      const op = await journaledB(
        markWaitAbandoned(new ProvisioningError('x', 'AWS::S3::Bucket', 'B'), {
          requestToken: 'tok-3252',
          operation: 'CREATE',
        })
      );
      expect(op.pendingCloudControlRequest?.requestToken).toBe('tok-3252');
      expect(op.deletionPolicy).toBeUndefined();
      const odd = await journaledB(
        markWaitAbandoned(new ProvisioningError('x', 'AWS::S3::Bucket', 'B'), {
          requestToken: 'not a token',
          operation: 'CREATE',
        })
      );
      expect(odd.pendingCloudControlRequest).toBeUndefined();
    });

    it('a CREATE of a logical id state already records journals no token: a resource names it', async () => {
      const changes = new Map([['B', { ...makeChange('B'), desiredProperties: { p: 'new' } } as ResourceChange]]);
      const engine = buildEngine({
        changes,
        deps: { B: [] },
        noRollback: true,
        currentEtag: 'e0',
        currentResources: {
          B: { physicalId: 'phys-B-old', resourceType: 'AWS::S3::Bucket', properties: {} } as ResourceState,
        },
      });
      const provider = (
        engine as unknown as {
          providerRegistry: { getProviderFor: () => { provider: { create: ReturnType<typeof vi.fn> } } };
        }
      ).providerRegistry.getProviderFor().provider;
      provider.create.mockRejectedValue(
        markWaitAbandoned(new ProvisioningError('x', 'AWS::S3::Bucket', 'B'), {
          requestToken: 'tok-3252',
          operation: 'CREATE',
        })
      );
      await expect(engine.deploy(stackName, template)).rejects.toThrow();
      const seg = journal.appendRollbackJournalSegment.mock.calls[0]![2];
      const op = seg.failedOperations.find((o: { logicalId: string }) => o.logicalId === 'B');
      expect(op.physicalId).toBe('phys-B-old');
      expect(op).not.toHaveProperty('pendingCloudControlRequest');
    });

    it('control: an abandoned DELETE-shaped wait carries no CREATE token', async () => {
      const op = await journaledB(
        markWaitAbandoned(new ProvisioningError('x', 'AWS::S3::Bucket', 'B'), {
          requestToken: 'tok-del',
          operation: 'DELETE',
        })
      );
      expect(op.pendingCloudControlRequest).toBeUndefined();
    });

    // go-to-k/cdkd#4757: B's first attempt made its bucket and failed
    // retryably; A's failure aborts the deploy while B's retry waits. The
    // abort replaces B's error, and the journal must still name the bucket.
    it('journals the marked id when a sibling failure aborts the create during its retry wait', async () => {
      const changes = new Map([
        ['A', makeChange('A')],
        ['B', makeChange('B')],
      ]);
      const engine = buildEngine({ changes, deps: { A: [], B: [] }, noRollback: true, currentEtag: 'e0' });
      const provider = (
        engine as unknown as {
          providerRegistry: { getProviderFor: () => { provider: { create: ReturnType<typeof vi.fn> } } };
        }
      ).providerRegistry.getProviderFor().provider;
      provider.create.mockImplementation((logicalId: string) =>
        logicalId === 'A'
          ? Promise.reject(new Error('create failed: A'))
          : (async () => {
              // B fails only once A's failure has interrupted the engine, so
              // its retry wait meets the interrupt whatever the scheduling.
              const engineState = engine as unknown as { interrupted: boolean };
              while (!engineState.interrupted) await new Promise((r) => setTimeout(r, 1));
              throw markCreatedBeforeFailure(
                new ProvisioningError(
                  'User: arn:aws:sts::1:assumed-role/r/s is not authorized to perform: s3:PutBucketTagging',
                  'AWS::S3::Bucket',
                  'B',
                  'b-1'
                ),
                'B',
                'AWS::S3::Bucket',
                'b-1'
              );
            })()
      );

      await expect(engine.deploy(stackName, template)).rejects.toThrow();

      // Premise: B was attempted once and aborted, not retried.
      expect(provider.create.mock.calls.filter((c) => c[0] === 'B')).toHaveLength(1);
      const seg = journal.appendRollbackJournalSegment.mock.calls[0]![2];
      const op = seg.failedOperations.find((o: { logicalId: string }) => o.logicalId === 'B');
      expect(op.physicalId).toBe('b-1');
      expect(op.physicalIdRecoveredFromError).toBe(true);
    });

    // go-to-k/cdkd#4655: the provider's identity token, read once after the
    // failure, so a later settle can tell the resource from a name reuse.
    describe('the created resource identity (go-to-k/cdkd#4655)', () => {
      const marked = () =>
        markCreatedBeforeFailure(
          new ProvisioningError('retention rejected', 'AWS::S3::Bucket', 'B', 'b-1'),
          'B',
          'AWS::S3::Bucket',
          'b-1'
        );
      async function journaledWith(identity: (() => Promise<unknown>) | undefined) {
        const { engine, tmpl } = failingCreateEngine(marked());
        const internals = engine as unknown as {
          providerRegistry: {
            getProviderFor: ReturnType<typeof vi.fn> & (() => { provider: Record<string, unknown> });
          };
        };
        const provider = internals.providerRegistry.getProviderFor().provider;
        const read = vi.fn(identity ?? (async () => undefined));
        if (identity === undefined) delete provider['resourceIdentity'];
        else provider['resourceIdentity'] = read;
        internals.providerRegistry.getProviderFor.mockClear();
        await expect(engine.deploy(stackName, tmpl)).rejects.toThrow();
        const seg = journal.appendRollbackJournalSegment.mock.calls[0]![2];
        const op = seg.failedOperations.find((o: { logicalId: string }) => o.logicalId === 'B');
        return { op, read, getProviderFor: internals.providerRegistry.getProviderFor };
      }

      it('journals the token beside the proven id, read once through the sdk route', async () => {
        const { op, read, getProviderFor } = await journaledWith(async () => 'arn:x@1700000000000');
        expect(op.physicalIdRecoveredFromError).toBe(true);
        expect(op.createdResourceIdentity).toBe('arn:x@1700000000000');
        expect(read).toHaveBeenCalledTimes(1);
        expect(read).toHaveBeenCalledWith('b-1', 'AWS::S3::Bucket', { expectedRegion: 'us-east-1' });
        expect(getProviderFor).toHaveBeenCalledWith({ resourceType: 'AWS::S3::Bucket', provisionedBy: 'sdk' });
      });

      it.each([
        ['a read that throws', async (): Promise<unknown> => {
          throw new Error('AccessDenied');
        }],
        ['a resource AWS reports gone', async (): Promise<unknown> => RESOURCE_NOT_FOUND],
        ['no token', async (): Promise<unknown> => undefined],
        ['an empty token', async (): Promise<unknown> => ''],
      ] as const)('journals no token for %s, and still journals the proven id', async (_label, identity) => {
        const { op } = await journaledWith(identity);
        expect(op.physicalId).toBe('b-1');
        expect(op.physicalIdRecoveredFromError).toBe(true);
        expect(op).not.toHaveProperty('createdResourceIdentity');
      });

      async function journaledFor(
        type: string,
        id: string,
        opts: {
          policy?: 'Retain';
          interruptByUser?: boolean;
          read?: () => Promise<unknown>;
          markedIdentity?: string;
        } = {}
      ) {
        const failure = markCreatedBeforeFailure(
          new ProvisioningError('rejected', type, 'B', id),
          'B',
          type,
          id,
          opts.markedIdentity
        );
        const tmpl: CloudFormationTemplate = {
          Resources: { B: { Type: type, Properties: {}, ...(opts.policy && { DeletionPolicy: opts.policy }) } },
        };
        const changes = new Map([
          ['B', { ...makeChange('B'), resourceType: type, desiredProperties: { p: 'new' } } as ResourceChange],
        ]);
        const engine = buildEngine({ changes, deps: { B: [] }, noRollback: true, currentEtag: 'e0' });
        const provider = (
          engine as unknown as { providerRegistry: { getProviderFor: () => { provider: Record<string, unknown> } } }
        ).providerRegistry.getProviderFor().provider;
        const read = vi.fn(opts.read ?? (async (): Promise<unknown> => 'tok'));
        provider['resourceIdentity'] = read;
        (provider['create'] as ReturnType<typeof vi.fn>).mockImplementation(async () => {
          // A Ctrl-C that lands while the create is in flight.
          if (opts.interruptByUser) (engine as unknown as { interruptCause: string }).interruptCause = 'user';
          throw failure;
        });
        await expect(engine.deploy(stackName, tmpl)).rejects.toThrow();
        const seg = journal.appendRollbackJournalSegment.mock.calls[0]![2];
        const op = seg.failedOperations.find((o: { logicalId: string }) => o.logicalId === 'B');
        return { op, read };
      }

      it('reads no token for a type that needs none, or a Retain orphan; reads one for a name-keyed Delete orphan', async () => {
        for (const [type, id, policy] of [
          ['AWS::EC2::VPC', 'vpc-0123456789abcdef0', undefined],
          ['AWS::SQS::QueuePolicy', 'https://sqs.us-east-1.amazonaws.com/1/q', undefined],
          ['AWS::S3::Bucket', 'b-1', 'Retain'],
        ] as const) {
          journal.appendRollbackJournalSegment.mockClear();
          const { op, read } = await journaledFor(type, id, policy ? { policy } : {});
          expect(op.physicalIdRecoveredFromError).toBe(true);
          expect(read).not.toHaveBeenCalled();
          expect(op).not.toHaveProperty('createdResourceIdentity');
        }
        journal.appendRollbackJournalSegment.mockClear();
        const named = await journaledFor('AWS::S3::Bucket', 'b-1');
        expect(named.read).toHaveBeenCalledTimes(1);
        expect(named.op.createdResourceIdentity).toBe('tok');
      });

      it('reads no token once the user has interrupted the deploy, and still journals the proven id', async () => {
        const { op, read } = await journaledFor('AWS::S3::Bucket', 'b-1', { interruptByUser: true });
        expect(op.physicalIdRecoveredFromError).toBe(true);
        expect(op.physicalId).toBe('b-1');
        expect(read).not.toHaveBeenCalled();
        expect(op).not.toHaveProperty('createdResourceIdentity');
      });

      it('gives up on a read that never answers, journaling the proven id without a token', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        try {
          const pending = journaledFor('AWS::S3::Bucket', 'b-1', { read: () => new Promise<never>(() => {}) });
          // Advance past the read's bound; the deploy then journals and throws.
          for (let i = 0; i < 40 && journal.appendRollbackJournalSegment.mock.calls.length === 0; i++) {
            await vi.advanceTimersByTimeAsync(1_000);
          }
          const { op, read } = await pending;
          expect(read).toHaveBeenCalledTimes(1);
          expect(op.physicalIdRecoveredFromError).toBe(true);
          expect(op).not.toHaveProperty('createdResourceIdentity');
        } finally {
          vi.useRealTimers();
        }
      });

      // A provider that took the token from its create response carries it
      // on the mark: journaled with no live read, which the failure being
      // journaled (a describe that cannot run) often fails too.
      it('journals the mark-carried token without a read, even once the user interrupted', async () => {
        for (const interruptByUser of [false, true]) {
          journal.appendRollbackJournalSegment.mockClear();
          const { op, read } = await journaledFor('AWS::RDS::DBInstance', 'orphan-db', {
            markedIdentity: 'db-CREATED',
            read: async () => 'db-LIVE',
            interruptByUser,
          });
          expect(op.physicalIdRecoveredFromError).toBe(true);
          expect(op.createdResourceIdentity).toBe('db-CREATED');
          expect(read).not.toHaveBeenCalled();
        }
      });

      it('journals no mark-carried token for a Retain orphan or a type that needs none', async () => {
        for (const [type, id, policy] of [
          ['AWS::RDS::DBInstance', 'orphan-db', 'Retain'],
          ['AWS::EC2::VPC', 'vpc-0123456789abcdef0', undefined],
        ] as const) {
          journal.appendRollbackJournalSegment.mockClear();
          const { op, read } = await journaledFor(type, id, {
            markedIdentity: 'tok',
            ...(policy && { policy }),
          });
          expect(op.physicalIdRecoveredFromError).toBe(true);
          expect(op).not.toHaveProperty('createdResourceIdentity');
          expect(read).not.toHaveBeenCalled();
        }
      });

      it('falls back to the bounded live read when the mark carries no token', async () => {
        const { op, read } = await journaledFor('AWS::RDS::DBInstance', 'orphan-db', {
          read: async () => 'db-LIVE',
        });
        expect(read).toHaveBeenCalledTimes(1);
        expect(op.createdResourceIdentity).toBe('db-LIVE');
      });

      it('journals no token for a provider without resourceIdentity', async () => {
        const { op } = await journaledWith(undefined);
        expect(op.physicalIdRecoveredFromError).toBe(true);
        expect(op).not.toHaveProperty('createdResourceIdentity');
      });

      it('reads nothing for a failed CREATE no provider proved', async () => {
        const { op, read } = await journaledWith(async () => 'tok');
        expect(op.createdResourceIdentity).toBe('tok');
        read.mockClear();
        journal.appendRollbackJournalSegment.mockClear();
        const { engine, tmpl } = failingCreateEngine(new Error('plain failure'));
        const provider = (
          engine as unknown as { providerRegistry: { getProviderFor: () => { provider: Record<string, unknown> } } }
        ).providerRegistry.getProviderFor().provider;
        const plainRead = vi.fn(async () => 'tok');
        provider['resourceIdentity'] = plainRead;
        await expect(engine.deploy(stackName, tmpl)).rejects.toThrow();
        const plain = journal.appendRollbackJournalSegment.mock.calls[0]![2].failedOperations.find(
          (o: { logicalId: string }) => o.logicalId === 'B'
        );
        expect(plain).not.toHaveProperty('createdResourceIdentity');
        expect(plainRead).not.toHaveBeenCalled();
      });
    });

    // go-to-k/cdkd#3869 review: the error is MASKED before it reaches the
    // journal (`printingSecretsFor`, now with the derived-name registry), and
    // the mark's id spells the secret-derived name. It must survive exact, or
    // `--revert-failed` gets `***` and cannot delete what the create made.
    it.each([
      ['a name equal to the resolved secret', 'AWS::S3::Bucket', 'BucketName', 'team-secret-bucket', 'team-secret-bucket'],
      ['a name its provider rewrote', 'AWS::IAM::Role', 'RoleName', 'alice@example.com', 'alice-example-com'],
    ] as const)('journals the marked id EXACT for %s', async (_label, type, nameKey, secret, id) => {
      const changes = new Map([
        ['B', { ...makeChange('B'), resourceType: type, desiredProperties: { p: 'new' } } as ResourceChange],
      ]);
      const engine = buildEngine({ changes, deps: { B: [] }, noRollback: true, currentEtag: 'e0' });
      (
        engine as unknown as {
          providerRegistry: { getProviderFor: () => { provider: { create: ReturnType<typeof vi.fn> } } };
        }
      ).providerRegistry
        .getProviderFor()
        .provider.create.mockRejectedValue(
          markCreatedBeforeFailure(
            new ProvisioningError(`failed after creating ${id}`, type, 'B', id),
            'B',
            type,
            id
          )
        );
      const tmpl: CloudFormationTemplate = {
        Resources: { B: { Type: type, Properties: { [nameKey]: 'ref' } } },
      };
      const resolver = (engine as unknown as { resolver: { resolve: ReturnType<typeof vi.fn> } }).resolver;
      resolver.resolve.mockImplementation(
        (value: unknown, ctx?: { recordedSecretValues?: Map<string, string> }) => {
          if (value && typeof value === 'object' && 'p' in (value as object)) {
            ctx?.recordedSecretValues?.set(secret, '{{resolve:secretsmanager:s:SecretString:n::}}');
            return Promise.resolve({ ...(value as object), [nameKey]: secret });
          }
          return Promise.resolve(value);
        }
      );
      const caught = await engine.deploy(stackName, tmpl).then(
        () => undefined,
        (e: unknown) => e
      );
      const op = journal.appendRollbackJournalSegment.mock.calls[0]![2].failedOperations.find(
        (o: { logicalId: string }) => o.logicalId === 'B'
      );
      expect(op.physicalId).toBe(id);
      expect(op.physicalIdRecoveredFromError).toBe(true);
      // Non-vacuity: the printed error text WAS masked.
      const chain: string[] = [];
      for (let e: unknown = caught; e instanceof Error; e = (e as { cause?: unknown }).cause) {
        chain.push(e.message);
      }
      expect(chain.join('\n')).toContain('failed after creating');
      expect(chain.join('\n')).not.toContain(id);
    });

    // The hazard the mark exists for: a provider names the resource it was
    // GOING to create on every failure, including a collision with another
    // owner's. That id must never reach a `--revert-failed` delete.
    it('ignores an UNMARKED ProvisioningError.physicalId', async () => {
      const op = await journaledB(
        new ProvisioningError('ResourceInUseException', 'AWS::S3::Bucket', 'B', 'someone-elses')
      );
      expect(op.physicalId).toBeUndefined();
      expect(op).not.toHaveProperty('physicalIdRecoveredFromError');
    });

    it("ignores a mark naming another logical id (a nested child's error)", async () => {
      const op = await journaledB(
        markCreatedBeforeFailure(new ProvisioningError('child', 'AWS::S3::Bucket', 'B', undefined), 'Child', 'AWS::S3::Bucket', 'c-1')
      );
      expect(op.physicalId).toBeUndefined();
    });

    // A nested child can share its parent row's logical id; the row's own
    // type is what tells the child's mark from the row's.
    it("ignores a same-id mark of another resource type (a nested child's)", async () => {
      const op = await journaledB(
        markCreatedBeforeFailure(new Error('child'), 'B', 'AWS::Kinesis::Stream', 'c-1')
      );
      expect(op.physicalId).toBeUndefined();
    });

    it.each([['Delete'], ['Snapshot'], ['RetainExceptOnCreate'], [undefined]] as const)(
      'journals a DeletionPolicy of %s as written',
      async (policy) => {
        const op = await journaledB(
          markCreatedBeforeFailure(new Error('x'), 'B', 'AWS::S3::Bucket', 'b-1'),
          {
            Resources: {
              B: (policy === undefined
                ? { Type: 'AWS::S3::Bucket', Properties: {} }
                : { Type: 'AWS::S3::Bucket', Properties: {}, DeletionPolicy: policy as 'Delete' }),
            },
          }
        );
        expect(op.physicalIdRecoveredFromError).toBe(true);
        expect(op.deletionPolicy).toBe(policy);
      }
    );

    // go-to-k/cdkd#4584: the default flow deletes the proven orphan the way
    // CloudFormation's rollback deletes a failed CREATE — per its journaled
    // DeletionPolicy, before the completed CREATEs it may depend on.
    function autoRollbackEngine(
      policy: 'Delete' | 'Retain' | undefined,
      opts: { deleteFails?: boolean; previousOrphans?: StackState['orphans'] } = {}
    ) {
      const changes = new Map([
        ['A', makeChange('A')],
        ['B', { ...makeChange('B'), desiredProperties: { p: 'new' } } as ResourceChange],
      ]);
      const engine = buildEngine({ changes, deps: { A: [], B: ['A'] }, noRollback: false, currentEtag: 'e0' });
      const registry = (
        engine as unknown as {
          stateBackend: { getState: ReturnType<typeof vi.fn> };
          providerRegistry: {
            getProviderFor: () => {
              provider: { create: ReturnType<typeof vi.fn>; delete: ReturnType<typeof vi.fn> };
            };
          };
        }
      );
      if (opts.previousOrphans) {
        registry.stateBackend.getState.mockResolvedValue({
          state: {
            version: 8,
            stackName,
            region: 'us-east-1',
            resources: {},
            outputs: {},
            orphans: opts.previousOrphans,
            lastModified: 1,
          },
          etag: 'e0',
        });
      }
      const provider = registry.providerRegistry.getProviderFor().provider;
      provider.create.mockImplementation((logicalId: string) =>
        logicalId === 'B'
          ? Promise.reject(markCreatedBeforeFailure(new Error('x'), 'B', 'AWS::S3::Bucket', 'b-1'))
          : Promise.resolve({ physicalId: `phys-${logicalId}`, attributes: {} })
      );
      if (opts.deleteFails) {
        provider.delete.mockImplementation((logicalId: string) =>
          logicalId === 'B' ? Promise.reject(new Error('AccessDenied')) : Promise.resolve(undefined)
        );
      }
      const tmpl: CloudFormationTemplate = {
        Resources: {
          A: { Type: 'AWS::S3::Bucket', Properties: {} },
          B: {
            Type: 'AWS::S3::Bucket',
            Properties: {},
            ...(policy !== undefined && { DeletionPolicy: policy }),
          },
        },
      };
      return { engine, provider, tmpl };
    }

    it('deletes the orphan BEFORE the completed CREATE, and settles with no failed-only segment', async () => {
      const { engine, provider, tmpl } = autoRollbackEngine(undefined);
      await expect(engine.deploy(stackName, tmpl)).rejects.toThrow();
      expect(provider.delete.mock.calls.map((c: unknown[]) => [c[0], c[1]])).toEqual([
        ['B', 'b-1'],
        ['A', 'phys-A'],
      ]);
      // Only the auto-rollback-started segment: the handled orphan leaves
      // nothing for `--revert-failed`, so no failed-only one is re-recorded.
      expect(journal.appendRollbackJournalSegment.mock.calls.map((c) => c[2].reason)).toEqual([
        'auto-rollback-started',
      ]);
      expect(journal.popRollbackJournalSegment).toHaveBeenCalledOnce();
    });

    it('keeps the orphan in AWS under DeletionPolicy Retain, and drops its entry', async () => {
      const { engine, provider, tmpl } = autoRollbackEngine('Retain');
      await expect(engine.deploy(stackName, tmpl)).rejects.toThrow();
      expect(provider.delete.mock.calls.map((c: unknown[]) => c[0])).toEqual(['A']);
      expect(journal.appendRollbackJournalSegment.mock.calls.map((c) => c[2].reason)).toEqual([
        'auto-rollback-started',
      ]);
      expect(journal.popRollbackJournalSegment).toHaveBeenCalledOnce();
    });

    it('keeps the full segment, the orphan entry intact, when its delete fails', async () => {
      const { engine, provider, tmpl } = autoRollbackEngine(undefined, { deleteFails: true });
      await expect(engine.deploy(stackName, tmpl)).rejects.toThrow();
      expect(provider.delete.mock.calls.map((c: unknown[]) => c[0])).toEqual(['B', 'A']);
      expect(journal.popRollbackJournalSegment).not.toHaveBeenCalled();
      const segs = journal.appendRollbackJournalSegment.mock.calls.map((c) => c[2]);
      expect(segs.map((seg) => seg.reason)).toEqual(['auto-rollback-started']);
      expect(segs[0].failedOperations[0]).toMatchObject({
        logicalId: 'B',
        physicalId: 'b-1',
        physicalIdRecoveredFromError: true,
      });
    });

    // A rollback-orphan record holding its physical id may own the resource:
    // warned and skipped, never deleted — and the journaled flag is the
    // provider's proof, not the supersede pass's verdict.
    it('skips a superseded orphan and journals it unchanged', async () => {
      const { engine, provider, tmpl } = autoRollbackEngine(undefined, {
        previousOrphans: [
          {
            logicalId: 'Other',
            orphanedAt: 1,
            state: { physicalId: 'b-1', resourceType: 'AWS::S3::Bucket', properties: {} },
          } as never,
        ],
      });
      await expect(engine.deploy(stackName, tmpl)).rejects.toThrow();
      expect(provider.delete.mock.calls.map((c: unknown[]) => c[0])).toEqual(['A']);
      expect(journal.popRollbackJournalSegment).not.toHaveBeenCalled();
      const seg = journal.appendRollbackJournalSegment.mock.calls[0]![2];
      expect(seg.failedOperations[0].physicalIdRecoveredFromError).toBe(true);
      expect(vi.mocked(getLogger().warn).mock.calls.flat().join('\n')).toContain(
        'a later deploy or rollback may own a resource under that id now'
      );
    });

    // A failed-only attempt: `replayRollback` emits no envelope over zero
    // completed ops, so the orphan replay owns it — exactly one pair.
    it('frames a failed-only attempt with one ROLLBACK_STARTED / ROLLBACK_FINISHED pair', async () => {
      const events: Array<{ eventType: string }> = [];
      const engine = buildEngine({
        changes: new Map([['B', { ...makeChange('B'), desiredProperties: { p: 'new' } } as ResourceChange]]),
        deps: { B: [] },
        noRollback: false,
        currentEtag: 'e0',
        eventRecorder: { record: (e) => events.push(e as { eventType: string }), runId: 'r1' },
      });
      const provider = (
        engine as unknown as {
          providerRegistry: { getProviderFor: () => { provider: { create: ReturnType<typeof vi.fn>; delete: ReturnType<typeof vi.fn> } } };
        }
      ).providerRegistry.getProviderFor().provider;
      provider.create.mockRejectedValue(markCreatedBeforeFailure(new Error('x'), 'B', 'AWS::S3::Bucket', 'b-1'));
      await expect(engine.deploy(stackName, template)).rejects.toThrow();
      expect(provider.delete.mock.calls.map((c: unknown[]) => c[1])).toEqual(['b-1']);
      const types = events.map((e) => e.eventType).filter((t) => t === 'ROLLBACK_STARTED' || t === 'ROLLBACK_FINISHED');
      expect(types).toEqual(['ROLLBACK_STARTED', 'ROLLBACK_FINISHED']);
    });

    // The post-rollback save's ETag-retry arm settles the journal too, and must
    // settle with the same remaining failed ops.
    it('settles through the save-retry arm with the handled orphan dropped', async () => {
      const { engine, provider, tmpl } = autoRollbackEngine(undefined);
      const backend = (
        engine as unknown as {
          stateBackend: { saveState: ReturnType<typeof vi.fn>; getState: ReturnType<typeof vi.fn> };
        }
      ).stateBackend;
      let failedOnce = false;
      backend.saveState.mockImplementation(async (_n: string, _r: string, st: StackState) => {
        if (!failedOnce && Object.keys(st.resources).length === 0) {
          failedOnce = true;
          throw new Error('PreconditionFailed');
        }
        return 'etag-x';
      });
      await expect(engine.deploy(stackName, tmpl)).rejects.toThrow();
      expect(failedOnce).toBe(true);
      expect(provider.delete.mock.calls.map((c: unknown[]) => c[0])).toEqual(['B', 'A']);
      expect(journal.appendRollbackJournalSegment.mock.calls.map((c) => c[2].reason)).toEqual([
        'auto-rollback-started',
      ]);
      expect(journal.popRollbackJournalSegment).toHaveBeenCalledOnce();
    });

    // Direct call: the index mapping keeps an ordinary failed op (still owed to
    // `--revert-failed`) and drops only the handled orphan; the counts sum the
    // orphan replay with the completed-op replay.
    it('returns the ordinary failed ops as remaining and sums the two replays', async () => {
      const engine = buildEngine({ changes: new Map(), deps: {}, noRollback: false, currentEtag: 'e0' });
      const provider = (
        engine as unknown as {
          providerRegistry: { getProviderFor: () => { provider: { delete: ReturnType<typeof vi.fn> } } };
        }
      ).providerRegistry.getProviderFor().provider;
      const ordinary = { logicalId: 'U', changeType: 'UPDATE' as const, resourceType: 'AWS::S3::Bucket', physicalId: 'u-1' };
      const proven = {
        logicalId: 'P',
        changeType: 'CREATE' as const,
        resourceType: 'AWS::S3::Bucket',
        physicalId: 'p-1',
        provisionedBy: 'sdk' as const,
        physicalIdRecoveredFromError: true,
      };
      const superseded = { ...proven, logicalId: 'S', physicalId: 's-1' };
      // Its delete fails: it stays owed, so it must stay in the remaining list.
      const failing = { ...proven, logicalId: 'F', physicalId: 'f-1' };
      provider.delete.mockImplementation((logicalId: string) =>
        logicalId === 'F' ? Promise.reject(new Error('AccessDenied')) : Promise.resolve(undefined)
      );
      const prev: StackState = { version: 8, stackName, region: 'us-east-1', resources: {}, outputs: {}, lastModified: 1 };
      const out = await performRollback(engine.rollbackDeps(), [], {}, stackName, prev, [ordinary, proven, superseded, failing], [
        { logicalId: 'Other', orphanedAt: 1, state: { physicalId: 's-1', resourceType: 'AWS::S3::Bucket', properties: {} } },
      ]);
      expect(provider.delete.mock.calls.map((c: unknown[]) => c[1]).sort()).toEqual(['f-1', 'p-1']);
      expect(out.remainingFailedOps).toEqual([ordinary, failing]);
      expect(out.failures).toBe(1);
      expect(out.skipped).toBe(1);
      expect(out.warnings).toBe(1);
    });

    it('deletes nothing under --no-rollback', async () => {
      const { engine } = failingCreateEngine(
        markCreatedBeforeFailure(new Error('x'), 'B', 'AWS::S3::Bucket', 'b-1')
      );
      const provider = (
        engine as unknown as {
          providerRegistry: { getProviderFor: () => { provider: { delete: ReturnType<typeof vi.fn> } } };
        }
      ).providerRegistry.getProviderFor().provider;
      await expect(engine.deploy(stackName, template)).rejects.toThrow();
      expect(provider.delete).not.toHaveBeenCalled();
      const seg = journal.appendRollbackJournalSegment.mock.calls[0]![2];
      expect(seg.reason).toBe('no-rollback-failure');
      expect(seg.failedOperations[0].physicalIdRecoveredFromError).toBe(true);
    });

    it('journals an unknown DeletionPolicy as Retain, never a plain delete', async () => {
      const op = await journaledB(
        markCreatedBeforeFailure(new Error('x'), 'B', 'AWS::S3::Bucket', 'b-1'),
        { Resources: { B: { Type: 'AWS::S3::Bucket', Properties: {}, DeletionPolicy: 'retain' as never } } }
      );
      expect(op.deletionPolicy).toBe('Retain');
    });

    // A CREATE over a record state already holds names THAT resource; the
    // mark never overrides it.
    it('keeps a state-sourced physical id over a mark', async () => {
      const prevB: ResourceState = {
        physicalId: 'phys-B-old',
        resourceType: 'AWS::S3::Bucket',
        properties: {},
        attributes: {},
        dependencies: [],
      };
      const engine = buildEngine({
        changes: new Map([['B', { ...makeChange('B'), desiredProperties: { p: 'new' } } as ResourceChange]]),
        deps: { B: [] },
        noRollback: true,
        currentEtag: 'e0',
        currentResources: { B: prevB },
      });
      const provider = (
        engine as unknown as {
          providerRegistry: { getProviderFor: () => { provider: { create: ReturnType<typeof vi.fn> } } };
        }
      ).providerRegistry.getProviderFor().provider;
      provider.create.mockRejectedValue(
        markCreatedBeforeFailure(new Error('x'), 'B', 'AWS::S3::Bucket', 'b-new')
      );
      await expect(engine.deploy(stackName, template)).rejects.toThrow();
      const op = journal.appendRollbackJournalSegment.mock.calls[0]![2].failedOperations[0];
      expect(op.physicalId).toBe('phys-B-old');
      expect(op).not.toHaveProperty('physicalIdRecoveredFromError');
      expect(op).not.toHaveProperty('deletionPolicy');
    });

    it('ignores the mark on a refusal', async () => {
      const failure = markRefusedBeforeApplying(markCreatedBeforeFailure(new Error('refused'), 'B', 'AWS::S3::Bucket', 'b-1'));
      const { engine, tmpl } = failingCreateEngine(failure);
      await expect(engine.deploy(stackName, tmpl)).rejects.toThrow();
      expect(journal.appendRollbackJournalSegment).not.toHaveBeenCalled();
    });
  });

  // go-to-k/cdkd#5511: the per-resource deadline rejects while the provider
  // keeps running and drops the marked error it throws later, so the proof
  // must already be on the engine's sink when the deadline fires.
  describe('a CREATE that outlives its resource deadline (go-to-k/cdkd#5511)', () => {
    const tmpl: CloudFormationTemplate = { Resources: { B: { Type: 'AWS::S3::Bucket', Properties: {} } } };

    /**
     * `create` runs `beforeWait`, then waits until the test releases it, then
     * throws `markCreatedBeforeFailure` of `b-1` (the error the deadline drops).
     */
    function racingCreateEngine(beforeWait: () => void) {
      const changes = new Map([['B', { ...makeChange('B'), desiredProperties: { p: 'new' } } as ResourceChange]]);
      const engine = buildEngine({
        changes,
        deps: { B: [] },
        noRollback: true,
        currentEtag: 'e0',
        engineOptions: { resourceWarnAfterMs: 10, resourceTimeoutMs: 60 },
      });
      const provider = (
        engine as unknown as {
          providerRegistry: {
            getProviderFor: () => {
              provider: { create: ReturnType<typeof vi.fn>; resourceIdentity: ReturnType<typeof vi.fn> };
            };
          };
        }
      ).providerRegistry.getProviderFor().provider;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const lateThrow = vi.fn();
      provider.create.mockImplementation(async () => {
        beforeWait();
        await gate;
        lateThrow();
        throw markCreatedBeforeFailure(new Error('wait failed'), 'B', 'AWS::S3::Bucket', 'b-1');
      });
      return { engine, provider, release, lateThrow };
    }

    async function journaledAfterDeadline(beforeWait: () => void) {
      const { engine, provider, release, lateThrow } = racingCreateEngine(beforeWait);
      try {
        await expect(engine.deploy(stackName, tmpl)).rejects.toThrow();
      } finally {
        release();
      }
      // The deadline won: the provider's marked error had not been thrown.
      expect(lateThrow).not.toHaveBeenCalled();
      const seg = journal.appendRollbackJournalSegment.mock.calls[0]![2];
      return { op: seg.failedOperations.find((o: { logicalId: string }) => o.logicalId === 'B'), provider };
    }

    it('journals the id the provider reported when its create call returned', async () => {
      const { op } = await journaledAfterDeadline(() =>
        reportCreatedResource('B', 'AWS::S3::Bucket', 'b-1')
      );
      expect(op.physicalId).toBe('b-1');
      expect(op.physicalIdRecoveredFromError).toBe(true);
      expect(op.provisionedBy).toBe('sdk');
      // `cdkd rollback --revert-failed` deletes it.
      expect(classifyFailedOp(op, {})).toBe('delete-failed-create');
    });

    it("journals the report's identity token without a live read", async () => {
      const { op, provider } = await journaledAfterDeadline(() =>
        reportCreatedResource('B', 'AWS::S3::Bucket', 'b-1', 'reported-token')
      );
      expect(op.createdResourceIdentity).toBe('reported-token');
      expect(provider.resourceIdentity).not.toHaveBeenCalled();
    });

    it('journals no id when the create call itself had not returned', async () => {
      const { op } = await journaledAfterDeadline(() => {});
      expect(op).toBeDefined();
      expect(op.physicalId).toBeUndefined();
      expect(op).not.toHaveProperty('physicalIdRecoveredFromError');
      expect(classifyFailedOp(op, {})).not.toBe('delete-failed-create');
    });

    it('journals no id for a withdrawn report (the provider deleted its own resource)', async () => {
      const { op } = await journaledAfterDeadline(() => {
        reportCreatedResource('B', 'AWS::S3::Bucket', 'b-1');
        retractCreatedResource('B', 'AWS::S3::Bucket', 'b-1');
      });
      expect(op.physicalId).toBeUndefined();
    });

    it.each([
      ['another logical id', 'Other', 'AWS::S3::Bucket'],
      ['another type (a nested child sharing the row id)', 'B', 'AWS::Kinesis::Stream'],
    ])('ignores a report naming %s', async (_label, logicalId, resourceType) => {
      const { op } = await journaledAfterDeadline(() =>
        reportCreatedResource(logicalId, resourceType, 'b-1')
      );
      expect(op.physicalId).toBeUndefined();
    });

    // The error's mark wins, and the resource is journaled once.
    it('journals one entry under the mark when both the mark and a report reach the engine', async () => {
      const changes = new Map([['B', { ...makeChange('B'), desiredProperties: { p: 'new' } } as ResourceChange]]);
      const engine = buildEngine({ changes, deps: { B: [] }, noRollback: true, currentEtag: 'e0' });
      const provider = (
        engine as unknown as {
          providerRegistry: { getProviderFor: () => { provider: { create: ReturnType<typeof vi.fn> } } };
        }
      ).providerRegistry.getProviderFor().provider;
      provider.create.mockImplementation(() => {
        reportCreatedResource('B', 'AWS::S3::Bucket', 'b-reported');
        return Promise.reject(markCreatedBeforeFailure(new Error('x'), 'B', 'AWS::S3::Bucket', 'b-marked'));
      });
      await expect(engine.deploy(stackName, tmpl)).rejects.toThrow();
      const ops = journal.appendRollbackJournalSegment.mock.calls[0]![2].failedOperations;
      expect(ops).toHaveLength(1);
      expect(ops[0].physicalId).toBe('b-marked');
    });

    // Only the deadline drops the provider's error: any other error is the
    // provider's own, and its lack of a mark is deliberate (a catch that
    // deleted its resource), so a report it left standing is not journaled.
    it('journals no id from a report when the provider itself threw unmarked', async () => {
      const changes = new Map([['B', { ...makeChange('B'), desiredProperties: { p: 'new' } } as ResourceChange]]);
      const engine = buildEngine({ changes, deps: { B: [] }, noRollback: true, currentEtag: 'e0' });
      const provider = (
        engine as unknown as {
          providerRegistry: { getProviderFor: () => { provider: { create: ReturnType<typeof vi.fn> } } };
        }
      ).providerRegistry.getProviderFor().provider;
      provider.create.mockImplementation(() => {
        reportCreatedResource('B', 'AWS::S3::Bucket', 'b-1');
        return Promise.reject(new Error('cleaned up after the wait failed'));
      });
      await expect(engine.deploy(stackName, tmpl)).rejects.toThrow();
      const op = journal.appendRollbackJournalSegment.mock.calls[0]![2].failedOperations[0];
      expect(op.physicalId).toBeUndefined();
      expect(op).not.toHaveProperty('physicalIdRecoveredFromError');
    });

    describe('read when the failure is saved, not when the deadline fired', () => {
      const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
      const BUCKET = 'AWS::S3::Bucket';
      const QUEUE = 'AWS::SQS::Queue';

      /**
       * `B` (and any other bucket) times out at 60ms. `C`, a queue with the
       * default budget, keeps the deploy running for 400ms, so the failure is
       * saved after whatever `B`'s abandoned call does at ~100ms.
       */
      function deadlineEngine(
        ids: string[],
        create: (logicalId: string) => Promise<unknown>,
        opts: {
          slowSibling?: boolean;
          bucketTimeoutMs?: number;
          /** `B` is an in-place UPDATE of `b-old` whose `update()` runs this. */
          updateB?: () => Promise<unknown>;
        } = {}
      ) {
        const changes = new Map<string, ResourceChange>(
          ids.map((id) => [id, { ...makeChange(id), desiredProperties: { p: 'new' } } as ResourceChange])
        );
        if (opts.updateB !== undefined) {
          changes.set('B', {
            ...makeChange('B'),
            changeType: 'UPDATE',
            desiredProperties: { p: 'new' },
            propertyChanges: [{ path: 'p', oldValue: 'old', newValue: 'new', requiresReplacement: false }],
          } as unknown as ResourceChange);
        }
        if (opts.slowSibling === true) {
          changes.set('C', { ...makeChange('C'), resourceType: QUEUE } as ResourceChange);
        }
        const deps = Object.fromEntries([...changes.keys()].map((id) => [id, [] as string[]]));
        const engine = buildEngine({
          changes,
          deps,
          noRollback: true,
          currentEtag: 'e0',
          ...(opts.updateB !== undefined && {
            currentResources: {
              B: {
                physicalId: 'b-old',
                resourceType: BUCKET,
                properties: { p: 'old' },
                attributes: {},
                dependencies: [],
              },
            },
          }),
          engineOptions: {
            resourceWarnAfterMs: 10,
            resourceTimeoutByType: { [BUCKET]: opts.bucketTimeoutMs ?? 60 },
          },
        });
        const provider = (
          engine as unknown as {
            providerRegistry: {
              getProviderFor: () => {
                provider: { create: ReturnType<typeof vi.fn>; update: ReturnType<typeof vi.fn> };
              };
            };
          }
        ).providerRegistry.getProviderFor().provider;
        if (opts.updateB !== undefined) provider.update.mockImplementation(opts.updateB);
        provider.create.mockImplementation(async (logicalId: string) => {
          if (logicalId === 'C') {
            await sleep(400);
            return { physicalId: 'phys-C', attributes: {} };
          }
          return create(logicalId);
        });
        const resources = Object.fromEntries(
          [...changes.entries()].map(([id, c]) => [id, { Type: c.resourceType, Properties: {} }])
        );
        return { engine, tmpl: { Resources: resources } as CloudFormationTemplate };
      }

      let release: () => void = () => {};
      const hang = () =>
        new Promise<never>((_resolve, reject) => {
          release = () => reject(new Error('released'));
        });

      async function failedOps(engine: DeployEngine, t: CloudFormationTemplate) {
        try {
          await expect(engine.deploy(stackName, t)).rejects.toThrow();
        } finally {
          release();
        }
        return journal.appendRollbackJournalSegment.mock.calls[0]![2].failedOperations as Array<
          Record<string, unknown>
        >;
      }

      it('journals a create that returned only after the deadline fired', async () => {
        const { engine, tmpl: t } = deadlineEngine(
          ['B'],
          async () => {
            await sleep(100);
            reportCreatedResource('B', BUCKET, 'b-late');
            return hang();
          },
          { slowSibling: true }
        );
        const ops = await failedOps(engine, t);
        expect(ops.find((o) => o.logicalId === 'B')).toMatchObject({
          physicalId: 'b-late',
          physicalIdRecoveredFromError: true,
        });
      });

      // The abandoned call goes on to write the resource to state before the
      // failure is saved: state holds it, so the journal must not as well.
      it('journals no id for a create the engine recorded before the failure was saved', async () => {
        const { engine, tmpl: t } = deadlineEngine(
          ['B'],
          async () => {
            await sleep(100);
            reportCreatedResource('B', BUCKET, 'b-late');
            return { physicalId: 'b-late', attributes: {} };
          },
          { slowSibling: true }
        );
        const ops = await failedOps(engine, t);
        const op = ops.find((o) => o.logicalId === 'B')!;
        expect(op.physicalId).toBeUndefined();
        expect(op).not.toHaveProperty('physicalIdRecoveredFromError');
      });

      // An in-place `update()` that replaces internally (`this.create()`)
      // reports its new resource like any create.
      describe('an in-place update that re-creates internally', () => {
        it('journals no orphan once the engine recorded the update result', async () => {
          const { engine, tmpl: t } = deadlineEngine([], async () => ({}), {
            slowSibling: true,
            updateB: async () => {
              reportCreatedResource('B', BUCKET, 'b-new');
              await sleep(100);
              return { physicalId: 'b-new', wasReplaced: true };
            },
          });
          const ops = await failedOps(engine, t);
          expect(ops.filter((o) => o.logicalId === 'B').map((o) => o.changeType)).toEqual(['UPDATE']);
        });

        it('journals the new resource while the update is still running', async () => {
          const { engine, tmpl: t } = deadlineEngine([], async () => ({}), {
            slowSibling: true,
            updateB: async () => {
              reportCreatedResource('B', BUCKET, 'b-new');
              return hang();
            },
          });
          const ops = await failedOps(engine, t);
          expect(ops.filter((o) => o.logicalId === 'B').map((o) => [o.changeType, o.physicalId])).toEqual([
            ['UPDATE', 'b-old'],
            ['CREATE', 'b-new'],
          ]);
        });
      });

      it('journals no id for a resource the abandoned call deleted after the deadline', async () => {
        const { engine, tmpl: t } = deadlineEngine(
          ['B'],
          async () => {
            reportCreatedResource('B', BUCKET, 'b-1');
            await sleep(100);
            retractCreatedResource('B', BUCKET, 'b-1');
            return hang();
          },
          { slowSibling: true }
        );
        const ops = await failedOps(engine, t);
        const op = ops.find((o) => o.logicalId === 'B')!;
        expect(op.physicalId).toBeUndefined();
        expect(op).not.toHaveProperty('physicalIdRecoveredFromError');
      });

      it('a retraction falls back to the earlier report', async () => {
        const { engine, tmpl: t } = deadlineEngine(['B'], async () => {
          reportCreatedResource('B', BUCKET, 'b-x');
          reportCreatedResource('B', BUCKET, 'b-y');
          retractCreatedResource('B', BUCKET, 'b-y');
          return hang();
        });
        const ops = await failedOps(engine, t);
        expect(ops.find((o) => o.logicalId === 'B')!.physicalId).toBe('b-x');
      });

      it('two resources timing out together each journal their own id', async () => {
        const releases: Array<() => void> = [];
        const { engine, tmpl: t } = deadlineEngine(['B', 'D'], (logicalId) => {
          reportCreatedResource(logicalId, BUCKET, `${logicalId}-made`);
          return new Promise<never>((_resolve, reject) => {
            releases.push(() => reject(new Error('released')));
          });
        });
        let ops: Array<Record<string, unknown>>;
        try {
          ops = await failedOps(engine, t);
        } finally {
          for (const r of releases) r();
        }
        expect(ops.map((o) => [o.logicalId, o.physicalId]).sort()).toEqual([
          ['B', 'B-made'],
          ['D', 'D-made'],
        ]);
      });

      describe('across a retried create', () => {
        it('journals no id when the first attempt deleted its resource and the second never returned', async () => {
          let attempt = 0;
          const { engine, tmpl: t } = deadlineEngine(
            ['B'],
            async () => {
              attempt++;
              if (attempt === 1) {
                reportCreatedResource('B', BUCKET, 'b-a1');
                retractCreatedResource('B', BUCKET, 'b-a1');
                throw new Error('Rate exceeded');
              }
              return hang();
            },
            { bucketTimeoutMs: 4000 }
          );
          const ops = await failedOps(engine, t);
          expect(attempt).toBe(2);
          expect(ops.find((o) => o.logicalId === 'B')!.physicalId).toBeUndefined();
        }, 15_000);

        it("journals the first attempt's resource when the second never returned", async () => {
          let attempt = 0;
          const { engine, tmpl: t } = deadlineEngine(
            ['B'],
            async () => {
              attempt++;
              if (attempt === 1) {
                reportCreatedResource('B', BUCKET, 'b-a1');
                throw new Error('Rate exceeded');
              }
              return hang();
            },
            { bucketTimeoutMs: 4000 }
          );
          const ops = await failedOps(engine, t);
          expect(attempt).toBe(2);
          expect(ops.find((o) => o.logicalId === 'B')!.physicalId).toBe('b-a1');
        }, 15_000);
      });
    });

    it('control: a report outside any deploy operation is a no-op', () => {
      expect(() => reportCreatedResource('B', 'AWS::S3::Bucket', 'b-1')).not.toThrow();
    });
  });

  // go-to-k/cdkd#4604: a replacement runs the same `create()`, journaled as an
  // UPDATE naming the OLD resource; the new one its create made is journaled
  // beside it as a proven orphan of the same logical id.
  describe('a replacement whose new resource was made and then failed (go-to-k/cdkd#4604)', () => {
    const prevB = (type = 'AWS::SQS::Queue'): ResourceState => ({
      physicalId: 'b-old',
      resourceType: type,
      properties: { p: 'old' },
      attributes: {},
      dependencies: [],
    });
    const replaceTemplate = (type = 'AWS::SQS::Queue', policy?: 'Retain'): CloudFormationTemplate => ({
      Resources: { B: { Type: type, Properties: { p: 'new' }, ...(policy && { DeletionPolicy: policy }) } },
    });

    function replacingEngine(
      failure: Error,
      opts: {
        noRollback?: boolean;
        type?: string;
        inPlace?: boolean;
        prevType?: string;
        prevPhysicalId?: string;
        prevAttributes?: Record<string, unknown>;
        engineOptions?: Record<string, unknown>;
      } = {}
    ) {
      const type = opts.type ?? 'AWS::SQS::Queue';
      const change = {
        logicalId: 'B',
        changeType: 'UPDATE',
        resourceType: type,
        desiredProperties: { p: 'new' },
        propertyChanges: [
          { path: 'p', oldValue: 'old', newValue: 'new', requiresReplacement: opts.inPlace !== true },
        ],
      } as unknown as ResourceChange;
      const engine = buildEngine({
        changes: new Map([['B', change]]),
        deps: { B: [] },
        noRollback: opts.noRollback ?? true,
        currentEtag: 'e0',
        currentResources: {
          B: {
            ...prevB(opts.prevType ?? type),
            ...(opts.prevPhysicalId !== undefined && { physicalId: opts.prevPhysicalId }),
            ...(opts.prevAttributes !== undefined && { attributes: opts.prevAttributes }),
          },
        },
        ...(opts.engineOptions && { engineOptions: opts.engineOptions }),
      });
      const internals = engine as unknown as {
        stateBackend: { saveState: ReturnType<typeof vi.fn> };
        providerRegistry: {
          getProviderFor: () => {
            provider: { create: ReturnType<typeof vi.fn>; delete: ReturnType<typeof vi.fn> };
          };
        };
      };
      const provider = internals.providerRegistry.getProviderFor().provider;
      provider.create.mockRejectedValue(failure);
      return { engine, provider, saveState: internals.stateBackend.saveState };
    }

    async function failedOpsOf(failure: Error, opts: { type?: string; policy?: 'Retain' } = {}) {
      const { engine } = replacingEngine(failure, opts);
      await expect(engine.deploy(stackName, replaceTemplate(opts.type, opts.policy))).rejects.toThrow();
      return journal.appendRollbackJournalSegment.mock.calls[0]![2].failedOperations as Array<
        Record<string, unknown>
      >;
    }

    // go-to-k/cdkd#8770: a replacement's Cloud Control CREATE whose wait was
    // abandoned journals its token beside the UPDATE, naming the old record.
    it('journals an abandoned replacement CREATE as a pending request naming the replaced record', async () => {
      const ops = await failedOpsOf(
        markWaitAbandoned(
          new ProvisioningError('CREATE of B: cdkd stopped waiting', 'AWS::SQS::Queue', 'B'),
          { requestToken: 'tok-8770', operation: 'CREATE' }
        )
      );
      const pending = ops.find((o) => o['pendingCloudControlRequest'] !== undefined);
      expect(pending).toMatchObject({
        logicalId: 'B',
        changeType: 'CREATE',
        provisionedBy: 'cc-api',
        pendingCloudControlRequest: { requestToken: 'tok-8770', abandonedAt: expect.any(Number) },
        pendingReplacementOf: { physicalId: 'b-old', resourceType: 'AWS::SQS::Queue' },
        attemptedProperties: { p: 'new' },
      });
      // Create-first: the old copy is live, so `deleted` is absent.
      expect(pending!['pendingReplacementOf']).toEqual({
        physicalId: 'b-old',
        resourceType: 'AWS::SQS::Queue',
      });
      expect(pending).not.toHaveProperty('physicalId');
      // The UPDATE still names the old record; the journal parses.
      expect(ops.find((o) => o['changeType'] === 'UPDATE')).toMatchObject({ physicalId: 'b-old' });
      const body = JSON.stringify({
        journalVersion: 1,
        stackName,
        region: 'us-east-1',
        segments: [
          { timestamp: 1, reason: 'deploy-failed', initialDeploy: false, operations: [], failedOperations: ops },
        ],
      });
      expect(
        parseRollbackJournal(body, stackName).segments[0]!.failedOperations!.find(
          (o) => o.pendingReplacementOf !== undefined
        )
      ).toBeDefined();
    });

    it("the failed deploy's rollback follows an abandoned replacement CREATE and deletes the new copy, not the old", async () => {
      const { engine, provider } = replacingEngine(
        markWaitAbandoned(
          new ProvisioningError('CREATE of B: cdkd stopped waiting', 'AWS::SQS::Queue', 'B'),
          { requestToken: 'tok-8770', operation: 'CREATE' }
        ),
        { noRollback: false }
      );
      const reader = {
        resumeAbandonedRequest: vi.fn().mockResolvedValue({ status: 'succeeded', identifier: 'minted-new' }),
        buildResumeCommand: vi.fn().mockResolvedValue('aws cloudcontrol get-resource-request-status'),
      };
      (
        engine as unknown as { providerRegistry: { getCloudControlProvider: ReturnType<typeof vi.fn> } }
      ).providerRegistry.getCloudControlProvider.mockReturnValue(reader);
      journal.loadRollbackJournal.mockImplementation(() => {
        const segments = journal.appendRollbackJournalSegment.mock.calls.map((c) => c[2]);
        return Promise.resolve(segments.length === 0 ? null : { version: 1, segments });
      });
      journal.rewriteRollbackJournalFailedOperations.mockImplementation(
        (_s: string, _r: string, rewrite: (op: FailedOperation) => FailedOperation | null) => {
          for (const c of journal.appendRollbackJournalSegment.mock.calls) {
            for (const op of c[2].failedOperations ?? []) rewrite(op);
          }
          return Promise.resolve(1);
        }
      );
      await expect(engine.deploy(stackName, replaceTemplate())).rejects.toThrow();
      expect(reader.resumeAbandonedRequest).toHaveBeenCalledWith('tok-8770', 'B', 'AWS::SQS::Queue');
      const deleted = provider.delete.mock.calls.map((c) => c[1]);
      expect(deleted).toContain('minted-new');
      expect(deleted).not.toContain('b-old');
    });

    it('journals an abandoned replacement CREATE under the template DeletionPolicy', async () => {
      const ops = await failedOpsOf(
        markWaitAbandoned(
          new ProvisioningError('CREATE of B: cdkd stopped waiting', 'AWS::SQS::Queue', 'B'),
          { requestToken: 'tok-8770', operation: 'CREATE' }
        ),
        { policy: 'Retain' }
      );
      const pending = ops.find((o) => o['pendingCloudControlRequest'] !== undefined);
      expect(pending).toMatchObject({ deletionPolicy: 'Retain' });
    });

    it('journals no pending replacement for an UPDATE whose failure was not an abandoned CREATE', async () => {
      const ops = await failedOpsOf(new Error('boom'));
      expect(ops.some((o) => o['pendingCloudControlRequest'] !== undefined)).toBe(false);
    });

    // go-to-k/cdkd#5511: a replacement create that reported its new resource
    // and then outlived the deadline journals the orphan from the sink.
    it('journals the replacement orphan from a report when the deadline dropped the marked error', async () => {
      const { engine, provider } = replacingEngine(new Error('unused'), {
        engineOptions: { resourceWarnAfterMs: 10, resourceTimeoutMs: 60 },
      });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      provider.create.mockImplementation(async () => {
        reportCreatedResource('B', 'AWS::SQS::Queue', 'b-new');
        await gate;
        throw markCreatedBeforeFailure(new Error('wait failed'), 'B', 'AWS::SQS::Queue', 'b-new');
      });
      try {
        await expect(engine.deploy(stackName, replaceTemplate())).rejects.toThrow();
      } finally {
        release();
      }
      const ops = journal.appendRollbackJournalSegment.mock.calls[0]![2].failedOperations as Array<
        Record<string, unknown>
      >;
      expect(ops.map((o) => [o.changeType, o.physicalId])).toEqual([
        ['UPDATE', 'b-old'],
        ['CREATE', 'b-new'],
      ]);
      expect(ops[1]).toMatchObject({ physicalIdRecoveredFromError: true, replacedPhysicalId: 'b-old' });
    });

    // go-to-k/cdkd#5511: the replacement's create RETURNED, and the old
    // resource's delete is what outlives the deadline. The new resource is in
    // no state record yet, so it is journaled; once the engine records it, it
    // is not.
    describe('a replacement whose old-resource delete outlives the deadline (go-to-k/cdkd#5511)', () => {
      const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
      // An IAM inline policy type: `canRecordSuperseded` refuses it, so the old
      // delete stays INLINE, under the row's deadline, rather than waiting for
      // the cleanup phase (go-to-k/cdkd#6374).
      const TYPE = 'AWS::IAM::Policy';

      function replacementPastDeadline(oldDelete: () => Promise<void>) {
        const change = {
          logicalId: 'B',
          changeType: 'UPDATE',
          resourceType: TYPE,
          desiredProperties: { p: 'new' },
          propertyChanges: [{ path: 'p', oldValue: 'old', newValue: 'new', requiresReplacement: true }],
        } as unknown as ResourceChange;
        // `C` (a bucket, default budget) keeps the deploy running for 400ms.
        const changes = new Map([
          ['B', change],
          ['C', makeChange('C')],
        ]);
        const engine = buildEngine({
          changes,
          deps: { B: [], C: [] },
          noRollback: true,
          currentEtag: 'e0',
          currentResources: { B: prevB(TYPE) },
          engineOptions: {
            resourceWarnAfterMs: 10,
            resourceTimeoutByType: { [TYPE]: 60 },
          },
        });
        const provider = (
          engine as unknown as {
            providerRegistry: {
              getProviderFor: () => {
                provider: { create: ReturnType<typeof vi.fn>; delete: ReturnType<typeof vi.fn> };
              };
            };
          }
        ).providerRegistry.getProviderFor().provider;
        provider.create.mockImplementation(async (logicalId: string) => {
          if (logicalId === 'C') {
            await sleep(400);
            return { physicalId: 'phys-C', attributes: {} };
          }
          reportCreatedResource('B', TYPE, 'b-new');
          return { physicalId: 'b-new', attributes: {} };
        });
        provider.delete.mockImplementation(oldDelete);
        const tmpl: CloudFormationTemplate = {
          Resources: {
            B: { Type: TYPE, Properties: { p: 'new' } },
            C: { Type: 'AWS::S3::Bucket', Properties: {} },
          },
        };
        return { engine, tmpl, provider };
      }

      it('journals the new resource while the old delete is still running', async () => {
        let release: () => void = () => {};
        const { engine, tmpl, provider } = replacementPastDeadline(
          () =>
            new Promise<void>((_resolve, reject) => {
              release = () => reject(new Error('released'));
            })
        );
        try {
          await expect(engine.deploy(stackName, tmpl)).rejects.toThrow();
        } finally {
          release();
        }
        expect(provider.delete).toHaveBeenCalled();
        const ops = journal.appendRollbackJournalSegment.mock.calls[0]![2].failedOperations as Array<
          Record<string, unknown>
        >;
        expect(ops.filter((o) => o.logicalId === 'B').map((o) => [o.changeType, o.physicalId])).toEqual([
          ['UPDATE', 'b-old'],
          ['CREATE', 'b-new'],
        ]);
        expect(ops.find((o) => o.changeType === 'CREATE' && o.logicalId === 'B')).toMatchObject({
          physicalIdRecoveredFromError: true,
          replacedPhysicalId: 'b-old',
        });
        expect(ops.find((o) => o.changeType === 'UPDATE')).toMatchObject({
          replacementOrphaned: 'create-first',
        });
      });

      it('journals no orphan once the engine has recorded the new resource', async () => {
        // The delete finishes at ~100ms, past the 60ms deadline: the abandoned
        // call goes on to record `b-new` before the failure is saved.
        const { engine, tmpl, provider } = replacementPastDeadline(() => sleep(100));
        await expect(engine.deploy(stackName, tmpl)).rejects.toThrow();
        expect(provider.delete).toHaveBeenCalled();
        const ops = journal.appendRollbackJournalSegment.mock.calls[0]![2].failedOperations as Array<
          Record<string, unknown>
        >;
        expect(ops.filter((o) => o.logicalId === 'B').map((o) => o.changeType)).toEqual(['UPDATE']);
      });
    });

    // go-to-k/cdkd#4655: the replacement's new resource carries its token too;
    // the UPDATE naming the replaced record does not.
    it('journals the identity token on the replacement orphan only', async () => {
      const { engine, provider } = replacingEngine(
        markCreatedBeforeFailure(new Error('follow-up rejected'), 'B', 'AWS::SQS::Queue', 'b-new')
      );
      const read = vi.fn(async () => 'queue-token');
      (provider as unknown as Record<string, unknown>)['resourceIdentity'] = read;
      await expect(engine.deploy(stackName, replaceTemplate())).rejects.toThrow();
      const ops = journal.appendRollbackJournalSegment.mock.calls[0]![2].failedOperations as Array<
        Record<string, unknown>
      >;
      const orphan = ops.find((o) => o['changeType'] === 'CREATE')!;
      const update = ops.find((o) => o['changeType'] === 'UPDATE')!;
      expect(orphan['createdResourceIdentity']).toBe('queue-token');
      expect(update).not.toHaveProperty('createdResourceIdentity');
      expect(read).toHaveBeenCalledTimes(1);
      expect(read).toHaveBeenCalledWith('b-new', 'AWS::SQS::Queue', { expectedRegion: 'us-east-1' });
    });

    it('journals the new resource beside the UPDATE, naming the replaced record', async () => {
      const ops = await failedOpsOf(
        markCreatedBeforeFailure(new Error('follow-up rejected'), 'B', 'AWS::SQS::Queue', 'b-new'),
        { policy: 'Retain' }
      );
      expect(ops).toHaveLength(2);
      const update = ops.find((o) => o['changeType'] === 'UPDATE')!;
      expect(update['physicalId']).toBe('b-old');
      // Self-contained: it never reads as a revert, even without the orphan.
      expect(update['replacementOrphaned']).toBe('create-first');
      expect(update).not.toHaveProperty('replacedPhysicalId');
      const orphan = ops.find((o) => o['changeType'] === 'CREATE')!;
      expect(orphan).toMatchObject({
        logicalId: 'B',
        resourceType: 'AWS::SQS::Queue',
        provisionedBy: 'sdk',
        physicalId: 'b-new',
        physicalIdRecoveredFromError: true,
        deletionPolicy: 'Retain',
        replacedPhysicalId: 'b-old',
        replacedResourceType: 'AWS::SQS::Queue',
      });
      expect(orphan).not.toHaveProperty('previousState');
      // What the replay's delete hands the provider for its guard opt-ins.
      expect(orphan['attemptedProperties']).toEqual({ p: 'new' });
    });

    // A Type change: the replaced record is the OLD type, which the classifier
    // compares against the record still under the id.
    it('names the replaced record by its own type across a Type change', async () => {
      const { engine } = replacingEngine(
        markCreatedBeforeFailure(new Error('x'), 'B', 'AWS::SQS::Queue', 'b-new'),
        { prevType: 'AWS::SNS::Topic', engineOptions: { forceStatefulRecreation: true } }
      );
      await expect(engine.deploy(stackName, replaceTemplate())).rejects.toThrow();
      const ops = journal.appendRollbackJournalSegment.mock.calls[0]![2].failedOperations as Array<
        Record<string, unknown>
      >;
      expect(ops.find((o) => o['changeType'] === 'CREATE')).toMatchObject({
        resourceType: 'AWS::SQS::Queue',
        replacedPhysicalId: 'b-old',
        replacedResourceType: 'AWS::SNS::Topic',
      });
    });

    it('control: an unmarked replacement failure journals the UPDATE alone', async () => {
      const ops = await failedOpsOf(
        new ProvisioningError('rejected', 'AWS::SQS::Queue', 'B', 'someone-elses')
      );
      expect(ops.map((o) => o['changeType'])).toEqual(['UPDATE']);
    });

    // An equal id names the resource state already records; deleting it from
    // a journal entry would destroy what the record tracks.
    it('journals nothing beside the UPDATE for a mark naming the replaced id', async () => {
      const ops = await failedOpsOf(
        markCreatedBeforeFailure(new Error('x'), 'B', 'AWS::SQS::Queue', 'b-old')
      );
      expect(ops.map((o) => o['changeType'])).toEqual(['UPDATE']);
    });

    // Delete-first (the update-unsupported fallback): the replacement deleted
    // the old resource before its create, which the orphan says.
    it('marks the orphan when the replacement deleted the old resource first', async () => {
      const { engine, provider } = replacingEngine(
        markCreatedBeforeFailure(new Error('x'), 'B', 'AWS::SQS::Queue', 'b-new'),
        { inPlace: true }
      );
      // Cloud Control's `UnsupportedActionException`: the auto-fallback that
      // deletes the old resource and then creates (no name change).
      (provider as unknown as { update: ReturnType<typeof vi.fn> }).update.mockRejectedValue(
        Object.assign(new Error('update not supported'), { name: 'UnsupportedActionException' })
      );
      await expect(engine.deploy(stackName, replaceTemplate())).rejects.toThrow();
      expect(provider.delete.mock.calls.map((c: unknown[]) => c[1])).toEqual(['b-old']);
      const ops = journal.appendRollbackJournalSegment.mock.calls[0]![2].failedOperations as Array<
        Record<string, unknown>
      >;
      expect(ops.find((o) => o['changeType'] === 'CREATE')).toMatchObject({
        physicalId: 'b-new',
        replacedPhysicalId: 'b-old',
        replacedResourceDeleted: true,
      });
      expect(ops.find((o) => o['changeType'] === 'UPDATE')).toMatchObject({
        replacementOrphaned: 'delete-first',
        // go-to-k/cdkd#4690: the delete-first guard reads it.
        oldDeletedBeforeCreate: true,
      });
    });

    // go-to-k/cdkd#8770: the delete-first fallback's abandoned CREATE names the
    // deleted record, so its settle says the replacement deleted it first.
    it('journals a delete-first abandoned CREATE with the replaced record marked deleted', async () => {
      const { engine, provider } = replacingEngine(
        markWaitAbandoned(
          new ProvisioningError('CREATE of B: cdkd stopped waiting', 'AWS::SQS::Queue', 'B'),
          { requestToken: 'tok-8770-df', operation: 'CREATE' }
        ),
        { inPlace: true }
      );
      (provider as unknown as { update: ReturnType<typeof vi.fn> }).update.mockRejectedValue(
        Object.assign(new Error('update not supported'), { name: 'UnsupportedActionException' })
      );
      await expect(engine.deploy(stackName, replaceTemplate())).rejects.toThrow();
      const ops = journal.appendRollbackJournalSegment.mock.calls[0]![2].failedOperations as Array<
        Record<string, unknown>
      >;
      expect(ops.find((o) => o['pendingCloudControlRequest'] !== undefined)).toMatchObject({
        pendingCloudControlRequest: { requestToken: 'tok-8770-df' },
        pendingReplacementOf: { physicalId: 'b-old', resourceType: 'AWS::SQS::Queue', deleted: true },
      });
    });

    // go-to-k/cdkd#4690: a delete-first replacement whose create made nothing
    // still deleted the old resource, which only this flag records.
    it('stamps a delete-first UPDATE whose create made nothing', async () => {
      const { engine, provider } = replacingEngine(new Error('create rejected'), { inPlace: true });
      (provider as unknown as { update: ReturnType<typeof vi.fn> }).update.mockRejectedValue(
        Object.assign(new Error('update not supported'), { name: 'UnsupportedActionException' })
      );
      await expect(engine.deploy(stackName, replaceTemplate())).rejects.toThrow();
      expect(provider.delete.mock.calls.map((c: unknown[]) => c[1])).toEqual(['b-old']);
      const ops = journal.appendRollbackJournalSegment.mock.calls[0]![2].failedOperations as Array<
        Record<string, unknown>
      >;
      expect(ops).toHaveLength(1);
      expect(ops[0]).toMatchObject({ changeType: 'UPDATE', oldDeletedBeforeCreate: true });
      expect(ops[0]).not.toHaveProperty('replacementOrphaned');
      // go-to-k/cdkd#9548: the journal says no copy is left under the old id.
      expect(ops[0]!['forwardCopyLeft']).toBe(false);
    });

    // go-to-k/cdkd#6655: the delete-first deleted the resource the record
    // names, so its AWS-minted id is dead. Kept, it would refuse the delete
    // of the same-name resource the failed create made (destroy, or the
    // revert's record): the saved record drops it, keeping the rest.
    it('a failed delete-first replacement saves the record without the dead identity id', async () => {
      const ROLE = 'AWS::IAM::Role';
      const { engine, provider, saveState } = replacingEngine(
        markCreatedBeforeFailure(new Error('x'), 'B', ROLE, 'b-old'),
        { inPlace: true, type: ROLE, prevAttributes: { Arn: 'arn-old', RoleId: 'role-id-old' } }
      );
      (provider as unknown as { update: ReturnType<typeof vi.fn> }).update.mockRejectedValue(
        Object.assign(new Error('update not supported'), { name: 'UnsupportedActionException' })
      );
      await expect(engine.deploy(stackName, replaceTemplate(ROLE))).rejects.toThrow();
      expect(provider.delete.mock.calls.map((c: unknown[]) => c[1])).toEqual(['b-old']);
      const saved = saveState.mock.calls.at(-1)![2] as { resources: Record<string, ResourceState> };
      expect(saved.resources['B']!.physicalId).toBe('b-old');
      expect(saved.resources['B']!.attributes).toEqual({ Arn: 'arn-old' });
    });

    it('a failed delete-first replacement records the id its create reported for the same-name resource', async () => {
      const ROLE = 'AWS::IAM::Role';
      const { engine, provider, saveState } = replacingEngine(
        markCreatedBeforeFailure(new Error('x'), 'B', ROLE, 'b-old', 'role-id-made'),
        { inPlace: true, type: ROLE, prevAttributes: { Arn: 'arn-old', RoleId: 'role-id-old' } }
      );
      (provider as unknown as { update: ReturnType<typeof vi.fn> }).update.mockRejectedValue(
        Object.assign(new Error('update not supported'), { name: 'UnsupportedActionException' })
      );
      await expect(engine.deploy(stackName, replaceTemplate(ROLE))).rejects.toThrow();
      const saved = saveState.mock.calls.at(-1)![2] as { resources: Record<string, ResourceState> };
      expect(saved.resources['B']!.attributes).toEqual({ Arn: 'arn-old', RoleId: 'role-id-made' });
      // go-to-k/cdkd#9548: a rollback must not read that RoleId as its own re-create's.
      const ops = journal.appendRollbackJournalSegment.mock.calls[0]![2].failedOperations as Array<
        Record<string, unknown>
      >;
      expect(ops.find((o) => o['changeType'] === 'UPDATE')!['forwardCopyLeft']).toBe(true);
    });

    it('a failed delete-first replacement whose create may have made a copy journals no forward-copy fact (#9548)', async () => {
      const ROLE = 'AWS::IAM::Role';
      const { engine, provider } = replacingEngine(
        // What withRetry stamps once an attempt failed with an ambiguous outcome.
        markReplayMayCollide(new Error('create failed after an ambiguous attempt')),
        { inPlace: true, type: ROLE, prevAttributes: { Arn: 'arn-old', RoleId: 'role-id-old' } }
      );
      (provider as unknown as { update: ReturnType<typeof vi.fn> }).update.mockRejectedValue(
        Object.assign(new Error('update not supported'), { name: 'UnsupportedActionException' })
      );
      await expect(engine.deploy(stackName, replaceTemplate(ROLE))).rejects.toThrow();
      const ops = journal.appendRollbackJournalSegment.mock.calls[0]![2].failedOperations as Array<
        Record<string, unknown>
      >;
      expect(ops.find((o) => o['changeType'] === 'UPDATE')).not.toHaveProperty('forwardCopyLeft');
    });

    it('a failed delete-first replacement whose same-id copy reported no identity journals it left (#9548)', async () => {
      const ROLE = 'AWS::IAM::Role';
      const { engine, provider } = replacingEngine(
        markCreatedBeforeFailure(new Error('x'), 'B', ROLE, 'b-old'),
        { inPlace: true, type: ROLE, prevAttributes: { Arn: 'arn-old', RoleId: 'role-id-old' } }
      );
      (provider as unknown as { update: ReturnType<typeof vi.fn> }).update.mockRejectedValue(
        Object.assign(new Error('update not supported'), { name: 'UnsupportedActionException' })
      );
      await expect(engine.deploy(stackName, replaceTemplate(ROLE))).rejects.toThrow();
      const ops = journal.appendRollbackJournalSegment.mock.calls[0]![2].failedOperations as Array<
        Record<string, unknown>
      >;
      expect(ops.find((o) => o['changeType'] === 'UPDATE')!['forwardCopyLeft']).toBe(true);
    });

    // go-to-k/cdkd#6655: the adopt / ambiguous paths. A create that adopted a
    // prior attempt's role (`iam-replay-adopt`) or timed out reports nothing,
    // so no mark names the same-name resource: the dead id is dropped, and
    // the record falls back to main's by-name delete rather than refusing it.
    it('a failed delete-first replacement whose create left no mark drops the dead id', async () => {
      const ROLE = 'AWS::IAM::Role';
      const { engine, provider, saveState } = replacingEngine(new Error('create failed after adopting'), {
        inPlace: true,
        type: ROLE,
        prevAttributes: { Arn: 'arn-old', RoleId: 'role-id-old' },
      });
      (provider as unknown as { update: ReturnType<typeof vi.fn> }).update.mockRejectedValue(
        Object.assign(new Error('update not supported'), { name: 'UnsupportedActionException' })
      );
      await expect(engine.deploy(stackName, replaceTemplate(ROLE))).rejects.toThrow();
      expect(provider.delete.mock.calls.map((c: unknown[]) => c[1])).toEqual(['b-old']);
      const saved = saveState.mock.calls.at(-1)![2] as { resources: Record<string, ResourceState> };
      expect(saved.resources['B']!.attributes).toEqual({ Arn: 'arn-old' });
    });

    it('a failed create-first replacement keeps the record identity id (its resource is alive)', async () => {
      const ROLE = 'AWS::IAM::Role';
      const { engine, saveState } = replacingEngine(new Error('create rejected'), {
        type: ROLE,
        prevAttributes: { Arn: 'arn-old', RoleId: 'role-id-old' },
      });
      await expect(engine.deploy(stackName, replaceTemplate(ROLE))).rejects.toThrow();
      const saved = saveState.mock.calls.at(-1)![2] as { resources: Record<string, ResourceState> };
      expect(saved.resources['B']!.attributes).toEqual({ Arn: 'arn-old', RoleId: 'role-id-old' });
    });

    it('stamps no failed create-first UPDATE', async () => {
      const ops = await failedOpsOf(new Error('create rejected'));
      expect(ops.find((o) => o['changeType'] === 'UPDATE')).not.toHaveProperty('oldDeletedBeforeCreate');
    });

    // The automatic rollback re-creates the old resource the delete-first
    // UPDATE deleted (go-to-k/cdkd#7340) and settles it with its orphan: no
    // `--revert-failed` hint, which would only repeat that attempt.
    it('names no --revert-failed after re-creating a delete-first replacement', async () => {
      const { engine, provider } = replacingEngine(
        markCreatedBeforeFailure(new Error('x'), 'B', 'AWS::SQS::Queue', 'b-new'),
        { inPlace: true, noRollback: false }
      );
      (provider as unknown as { update: ReturnType<typeof vi.fn> }).update.mockRejectedValue(
        Object.assign(new Error('update not supported'), { name: 'UnsupportedActionException' })
      );
      const warn = vi.mocked(getLogger().warn);
      const info = vi.mocked(getLogger().info);
      warn.mockClear();
      info.mockClear();
      await expect(engine.deploy(stackName, replaceTemplate())).rejects.toThrow();
      const infoLines = info.mock.calls.map((c) => String(c[0]));
      expect(infoLines.some((l) => l.includes('re-creating') && l.includes('its replacement deleted'))).toBe(true);
      const lines = warn.mock.calls.map((c) => String(c[0]));
      expect(lines.some((l) => l.includes('--revert-failed'))).toBe(false);
    });

    // go-to-k/cdkd#3338 / #7310: the replay skips the delete-first UPDATE
    // (`skip-failed-replaced-deleted`: the old resource is gone), so the
    // automatic rollback keeps the segment naming it, as for a failure. This
    // is the skip the template's own deploy can reach; a removal's completed
    // DELETE no longer precedes a failure (go-to-k/cdkd#7209).
    it('keeps the auto-rollback-started segment after skipping a delete-first replacement', async () => {
      const { engine, provider } = replacingEngine(
        markCreatedBeforeFailure(new Error('x'), 'B', 'AWS::SQS::Queue', 'b-new'),
        { inPlace: true, noRollback: false }
      );
      (provider as unknown as { update: ReturnType<typeof vi.fn> }).update.mockRejectedValue(
        Object.assign(new Error('update not supported'), { name: 'UnsupportedActionException' })
      );
      await expect(engine.deploy(stackName, replaceTemplate())).rejects.toThrow();
      // The orphan's delete ran (the new copy is gone) ...
      expect(provider.delete.mock.calls.map((c: unknown[]) => c[1])).toEqual(['b-old', 'b-new']);
      // ... and the segment naming the skipped UPDATE was kept, not settled.
      expect(journal.appendRollbackJournalSegment).toHaveBeenCalledOnce();
      const started = journal.appendRollbackJournalSegment.mock.calls[0]![2];
      expect(started.reason).toBe('auto-rollback-started');
      expect(
        (started.failedOperations as Array<Record<string, unknown>>).find((o) => o['changeType'] === 'UPDATE')
      ).toMatchObject({ logicalId: 'B', replacementOrphaned: 'delete-first' });
      expect(journal.popRollbackJournalSegment).not.toHaveBeenCalled();
      expect(journal.deleteRollbackJournal).not.toHaveBeenCalled();
    });

    // A reused engine: the previous deploy's delete-first must not mark this
    // deploy's create-first orphan.
    it("does not carry a previous deploy's delete-first onto a reused engine", async () => {
      const { engine, provider } = replacingEngine(
        markCreatedBeforeFailure(new Error('x'), 'B', 'AWS::SQS::Queue', 'b-new'),
        { inPlace: true }
      );
      (provider as unknown as { update: ReturnType<typeof vi.fn> }).update.mockRejectedValue(
        Object.assign(new Error('update not supported'), { name: 'UnsupportedActionException' })
      );
      await expect(engine.deploy(stackName, replaceTemplate())).rejects.toThrow();
      const internals = engine as unknown as {
        diffCalculator: { calculateDiff: () => Promise<Map<string, ResourceChange>> };
        stateBackend: { getState: () => Promise<{ state: StackState }> };
      };
      // go-to-k/cdkd#9227 marks B's deleted old copy, so the next deploy would re-create it; this
      // case drives the reused engine through a replacement of a live B instead.
      const loaded = (await internals.stateBackend.getState()).state;
      expect(loaded.destroyUnsettled).toMatchObject({ inFlight: ['B'], by: 'deploy' });
      delete loaded.destroyUnsettled;
      const change = [...(await internals.diffCalculator.calculateDiff()).values()][0]!;
      (change.propertyChanges as Array<{ requiresReplacement: boolean }>)[0]!.requiresReplacement = true;
      await expect(engine.deploy(stackName, replaceTemplate())).rejects.toThrow();
      const ops = journal.appendRollbackJournalSegment.mock.calls.at(-1)![2].failedOperations as Array<
        Record<string, unknown>
      >;
      expect(ops.find((o) => o['changeType'] === 'CREATE')).not.toHaveProperty('replacedResourceDeleted');
      expect(ops.find((o) => o['changeType'] === 'UPDATE')).toMatchObject({
        replacementOrphaned: 'create-first',
      });
    });

    it('control: a create-first replacement does not mark it', async () => {
      const ops = await failedOpsOf(
        markCreatedBeforeFailure(new Error('x'), 'B', 'AWS::SQS::Queue', 'b-new')
      );
      expect(ops.find((o) => o['changeType'] === 'CREATE')).not.toHaveProperty(
        'replacedResourceDeleted'
      );
    });

    // A policy attachment's id is its comma-joined targets, which a new id
    // can share with the replaced record's.
    it('journals nothing beside a QueuePolicy or TopicPolicy replacement', async () => {
      for (const type of ['AWS::SQS::QueuePolicy', 'AWS::SNS::TopicPolicy']) {
        const ops = await failedOpsOf(markCreatedBeforeFailure(new Error('x'), 'B', type, 'q2'), { type });
        expect(ops.map((o) => o['changeType']), type).toEqual(['UPDATE']);
      }
    });

    // A record with an empty id names no resource; a replacedPhysicalId of ''
    // would also make the journal unreadable.
    it('journals nothing beside a replaced record with an empty physical id', async () => {
      const { engine } = replacingEngine(
        markCreatedBeforeFailure(new Error('x'), 'B', 'AWS::SQS::Queue', 'b-new'),
        { prevPhysicalId: '' }
      );
      await expect(engine.deploy(stackName, replaceTemplate())).rejects.toThrow();
      const ops = (journal.appendRollbackJournalSegment.mock.calls[0]?.[2].failedOperations ?? []) as Array<
        Record<string, unknown>
      >;
      expect(ops.some((o) => o['changeType'] === 'CREATE')).toBe(false);
    });

    // A grandchild stack can share a nested-stack row's logical id and type;
    // its mark rides the child deploy's failure out of the row's `update()`,
    // and is its own journal's, never this row's.
    it('journals nothing beside a nested-stack row', async () => {
      const type = 'AWS::CloudFormation::Stack';
      const failure = markCreatedBeforeFailure(new Error('x'), 'B', type, 'grandchild-arn');
      const { engine, provider } = replacingEngine(failure, { type, inPlace: true });
      (provider as unknown as { update: ReturnType<typeof vi.fn> }).update.mockRejectedValue(failure);
      await expect(engine.deploy(stackName, replaceTemplate(type))).rejects.toThrow();
      const segment = journal.appendRollbackJournalSegment.mock.calls[0]?.[2];
      const ops = (segment?.failedOperations ?? []) as Array<Record<string, unknown>>;
      expect(ops.some((o) => o['physicalId'] === 'grandchild-arn')).toBe(false);
    });

    // The automatic rollback deletes the new resource and leaves the replaced
    // record, which still names the live old resource, in state.
    it('the automatic rollback deletes the new resource and keeps the old record', async () => {
      const { engine, provider, saveState } = replacingEngine(
        markCreatedBeforeFailure(new Error('x'), 'B', 'AWS::SQS::Queue', 'b-new'),
        { noRollback: false }
      );
      await expect(engine.deploy(stackName, replaceTemplate())).rejects.toThrow();
      const deleted = provider.delete.mock.calls.map((c: unknown[]) => c[1]);
      expect(deleted).toEqual(['b-new']);
      const saved = saveState.mock.calls.at(-1)![2] as StackState;
      expect(saved.resources['B']?.physicalId).toBe('b-old');
      // The failed UPDATE settles with its orphan: no failed-only segment is
      // kept for a later `--revert-failed` to force-revert the old resource.
      expect(journal.appendRollbackJournalSegment.mock.calls.map((c) => c[2].reason)).toEqual([
        'auto-rollback-started',
      ]);
      expect(journal.popRollbackJournalSegment).toHaveBeenCalled();
    });
  });

  // go-to-k/cdkd#4690: the rollback reverses a delete-first replacement by
  // deleting the new resource first, so the completed UPDATE says which order
  // the forward ran in.
  describe('journals oldDeletedBeforeCreate on a completed UPDATE (go-to-k/cdkd#4690)', () => {
    async function completedB(
      shape: 'delete-first' | 'create-first' | 'in-place' | 'provider-delete-first' | 'provider-replaced',
      reuse = false
    ) {
      const changeB = {
        logicalId: 'B',
        changeType: 'UPDATE',
        resourceType: 'AWS::SQS::Queue',
        desiredProperties: { p: 'new' },
        propertyChanges: [
          { path: 'p', oldValue: 'old', newValue: 'new', requiresReplacement: shape === 'create-first' },
        ],
      } as unknown as ResourceChange;
      const engine = buildEngine({
        changes: new Map([
          ['B', changeB],
          ['F', makeChange('F')],
        ]),
        deps: { B: [], F: ['B'] },
        failOn: new Set(['F']),
        noRollback: true,
        currentEtag: 'e0',
        currentResources: {
          B: {
            physicalId: 'b-old',
            resourceType: 'AWS::SQS::Queue',
            properties: { p: 'old' },
            attributes: {},
            dependencies: [],
          },
        },
      });
      const provider = (
        engine as unknown as {
          providerRegistry: {
            getProviderFor: () => {
              provider: { update: ReturnType<typeof vi.fn>; delete: ReturnType<typeof vi.fn> };
            };
          };
        }
      ).providerRegistry.getProviderFor().provider;
      // Cloud Control's `UnsupportedActionException`: the auto-fallback that
      // deletes the old resource and then creates the new one.
      const unsupported = (): void => {
        provider.update.mockRejectedValue(
          Object.assign(new Error('update not supported'), { name: 'UnsupportedActionException' })
        );
      };
      const tmpl: CloudFormationTemplate = {
        Resources: {
          B: { Type: 'AWS::SQS::Queue', Properties: { p: 'new' } },
          F: { Type: 'AWS::S3::Bucket', Properties: {} },
        },
      };
      let firstDeleted: unknown[] = [];
      if (reuse) {
        unsupported();
        provider.delete.mockClear();
        await expect(engine.deploy(stackName, tmpl)).rejects.toThrow();
        firstDeleted = provider.delete.mock.calls.map((c: unknown[]) => c[1]);
        provider.update.mockResolvedValue({ physicalId: 'b-old', wasReplaced: false });
      } else if (shape === 'delete-first') {
        unsupported();
      } else if (shape === 'provider-delete-first' || shape === 'provider-replaced') {
        // go-to-k/cdkd#8001: the provider replaced the resource inside its own
        // update() (an SNS subscription's filter policy and scope together).
        provider.update.mockResolvedValue({
          physicalId: 'phys-B',
          wasReplaced: true,
          ...(shape === 'provider-delete-first' && { oldDeletedBeforeCreate: true }),
        });
      }
      provider.delete.mockClear();
      await expect(engine.deploy(stackName, tmpl)).rejects.toThrow();
      const seg = journal.appendRollbackJournalSegment.mock.calls.at(-1)![2];
      return {
        op: seg.operations.find((o: { logicalId: string }) => o.logicalId === 'B'),
        deleted: provider.delete.mock.calls.map((c: unknown[]) => c[1]),
        firstDeleted,
      };
    }

    it('records true for a replacement that deleted the old resource before its create', async () => {
      const { op, deleted } = await completedB('delete-first');
      // The premise: the fallback deleted `b-old` and the UPDATE completed.
      expect(deleted).toEqual(['b-old']);
      expect(op.physicalId).toBe('phys-B');
      expect(op.oldDeletedBeforeCreate).toBe(true);
    });

    it('records false for a create-first replacement', async () => {
      const { op } = await completedB('create-first');
      expect(op.physicalId).toBe('phys-B');
      // Present and false: absent means an older binary's journal.
      expect(op).toHaveProperty('oldDeletedBeforeCreate', false);
    });

    it('records false for an in-place update', async () => {
      expect((await completedB('in-place')).op).toHaveProperty('oldDeletedBeforeCreate', false);
    });

    it('records true for a replacement the provider ran delete-first inside update() (go-to-k/cdkd#8001)', async () => {
      const { op, deleted } = await completedB('provider-delete-first');
      // The engine deleted nothing itself: the provider did, inside update().
      expect(deleted).toEqual([]);
      expect(op.physicalId).toBe('phys-B');
      expect(op.oldDeletedBeforeCreate).toBe(true);
    });

    it('records false for a replacement the provider ran without reporting delete-first', async () => {
      const { op } = await completedB('provider-replaced');
      expect(op.physicalId).toBe('phys-B');
      expect(op).toHaveProperty('oldDeletedBeforeCreate', false);
    });

    // `--replace`'s delete-first fallback: the create-first attempt collides
    // with the name the old resolver holds, so the engine deletes it first.
    it("records true for --replace's delete-first fallback", async () => {
      const TYPE = 'AWS::AppSync::Resolver';
      const identity = { ApiId: 'api1', TypeName: 'Query', FieldName: 'field' };
      const changeB = {
        logicalId: 'B',
        changeType: 'UPDATE',
        resourceType: TYPE,
        currentProperties: { ...identity, Mode: 'a' },
        desiredProperties: { ...identity, Mode: 'b' },
        propertyChanges: [{ path: 'Mode', oldValue: 'a', newValue: 'b', requiresReplacement: true }],
      } as unknown as ResourceChange;
      const engine = buildEngine({
        changes: new Map([
          ['B', changeB],
          ['F', makeChange('F')],
        ]),
        deps: { B: [], F: ['B'] },
        failOn: new Set(['F']),
        noRollback: true,
        currentEtag: 'e0',
        engineOptions: { replace: true },
        currentResources: {
          B: {
            physicalId: 'api1|Query|field',
            resourceType: TYPE,
            properties: { ...identity, Mode: 'a' },
            attributes: {},
            dependencies: [],
          },
        },
      });
      const provider = (
        engine as unknown as {
          providerRegistry: {
            getProviderFor: () => {
              provider: { create: ReturnType<typeof vi.fn>; delete: ReturnType<typeof vi.fn> };
            };
          };
        }
      ).providerRegistry.getProviderFor().provider;
      provider.create.mockRejectedValueOnce(
        ccAlreadyExistsError(
          `CREATE failed for B: Resource of type '${TYPE}' with identifier 'api1|Query|field' already exists.`,
          TYPE
        )
      );
      provider.delete.mockClear();
      await expect(
        engine.deploy(stackName, {
          Resources: {
            B: { Type: TYPE, Properties: { ...identity, Mode: 'b' } },
            F: { Type: 'AWS::S3::Bucket', Properties: {} },
          },
        })
      ).rejects.toThrow();
      expect(provider.delete.mock.calls.map((c: unknown[]) => c[1])).toEqual(['api1|Query|field']);
      const seg = journal.appendRollbackJournalSegment.mock.calls.at(-1)![2];
      const op = seg.operations.find((o: { logicalId: string }) => o.logicalId === 'B');
      expect(op).toMatchObject({ physicalId: 'phys-B', oldDeletedBeforeCreate: true });
    });

    it("does not carry a previous deploy's delete-first onto a reused engine", async () => {
      const { op, firstDeleted } = await completedB('in-place', true);
      // The premise: the first deploy on this engine really went delete-first.
      expect(firstDeleted).toEqual(['b-old']);
      expect(op).toHaveProperty('oldDeletedBeforeCreate', false);
    });
  });

  // go-to-k/cdkd#4690: the automatic rollback hands the deploy's FAILED ops to
  // the delete-first guard, so a failed delete-first replacement of B blocks
  // the delete-first reversal of A, whose old properties name B's old id.
  describe('the automatic rollback blocks a delete-first reversal on a failed sibling (go-to-k/cdkd#4690)', () => {
    it('re-creates A first instead of deleting its new copy first', async () => {
      const change = (id: string, oldValue: string, newValue: string): ResourceChange =>
        ({
          logicalId: id,
          changeType: 'UPDATE',
          resourceType: 'AWS::SQS::Queue',
          desiredProperties: { ref: newValue },
          propertyChanges: [{ path: 'ref', oldValue, newValue, requiresReplacement: false }],
        }) as unknown as ResourceChange;
      const engine = buildEngine({
        changes: new Map([
          ['A', change('A', 'b-old', 'b-next')],
          ['B', change('B', 'x', 'y')],
        ]),
        deps: { A: [], B: ['A'] },
        failOn: new Set(['B']),
        noRollback: false,
        currentEtag: 'e0',
        currentResources: {
          A: { physicalId: 'a-old', resourceType: 'AWS::SQS::Queue', properties: { ref: 'b-old' }, attributes: {}, dependencies: [] },
          B: { physicalId: 'b-old', resourceType: 'AWS::SQS::Queue', properties: { ref: 'x' }, attributes: {}, dependencies: [] },
        },
      });
      const provider = (
        engine as unknown as {
          providerRegistry: {
            getProviderFor: () => {
              provider: {
                create: ReturnType<typeof vi.fn>;
                update: ReturnType<typeof vi.fn>;
                delete: ReturnType<typeof vi.fn>;
              };
            };
          };
        }
      ).providerRegistry.getProviderFor().provider;
      // Cloud Control's `UnsupportedActionException`: both replace delete-first.
      provider.update.mockRejectedValue(
        Object.assign(new Error('update not supported'), { name: 'UnsupportedActionException' })
      );
      const calls: string[] = [];
      let aCreates = 0;
      provider.create.mockImplementation((logicalId: string) => {
        calls.push(`create ${logicalId}`);
        if (logicalId === 'B') return Promise.reject(new Error('create failed: B'));
        aCreates++;
        return Promise.resolve({ physicalId: aCreates === 1 ? 'a-new' : 'a-old-2', attributes: {} });
      });
      provider.delete.mockImplementation((logicalId: string, physicalId: string) => {
        calls.push(`delete ${logicalId} ${physicalId}`);
        return Promise.resolve(undefined);
      });
      await expect(
        engine.deploy(stackName, {
          Resources: {
            A: { Type: 'AWS::SQS::Queue', Properties: { ref: 'b-next' } },
            B: { Type: 'AWS::SQS::Queue', Properties: { ref: 'y' } },
          },
        })
      ).rejects.toThrow();
      // The premise: both went delete-first forward, B's create failed.
      expect(calls.slice(0, 2)).toEqual(['delete A a-old', 'create A']);
      expect(calls).toContain('delete B b-old');
      // The rollback's first call on A: unblocked it would delete `a-new` first.
      const rollbackCalls = calls.slice(calls.indexOf('create B') + 1).filter((c) => / A( |$)/.test(c));
      expect(rollbackCalls[0]).toBe('create A');
    });

    // The reviewers' question: does a FAILED automatic rollback keep B's failed
    // UPDATE in the journal for the user's `cdkd rollback` re-run? It does: the
    // `auto-rollback-started` segment is written BEFORE the replay with every
    // failed op (`execute.ts`), and only a CLEAN replay settles it.
    it('a failed automatic rollback keeps the failed delete-first UPDATE journaled', async () => {
      const change = (id: string, oldValue: string, newValue: string): ResourceChange =>
        ({
          logicalId: id,
          changeType: 'UPDATE',
          resourceType: 'AWS::SQS::Queue',
          desiredProperties: { ref: newValue },
          propertyChanges: [{ path: 'ref', oldValue, newValue, requiresReplacement: false }],
        }) as unknown as ResourceChange;
      const engine = buildEngine({
        changes: new Map([
          ['A', change('A', 'b-old', 'b-next')],
          ['B', change('B', 'x', 'y')],
        ]),
        deps: { A: [], B: ['A'] },
        failOn: new Set(['B']),
        noRollback: false,
        currentEtag: 'e0',
        currentResources: {
          A: { physicalId: 'a-old', resourceType: 'AWS::SQS::Queue', properties: { ref: 'b-old' }, attributes: {}, dependencies: [] },
          B: { physicalId: 'b-old', resourceType: 'AWS::SQS::Queue', properties: { ref: 'x' }, attributes: {}, dependencies: [] },
        },
      });
      const provider = (
        engine as unknown as {
          providerRegistry: {
            getProviderFor: () => {
              provider: { create: ReturnType<typeof vi.fn>; update: ReturnType<typeof vi.fn> };
            };
          };
        }
      ).providerRegistry.getProviderFor().provider;
      provider.update.mockRejectedValue(
        Object.assign(new Error('update not supported'), { name: 'UnsupportedActionException' })
      );
      let aCreates = 0;
      provider.create.mockImplementation((logicalId: string) => {
        if (logicalId === 'B') return Promise.reject(new Error('create failed: B'));
        aCreates++;
        // The rollback's re-create of the old A fails: the auto-rollback fails.
        return aCreates === 1
          ? Promise.resolve({ physicalId: 'a-new', attributes: {} })
          : Promise.reject(new Error('re-create of A rejected'));
      });
      await expect(
        engine.deploy(stackName, {
          Resources: {
            A: { Type: 'AWS::SQS::Queue', Properties: { ref: 'b-next' } },
            B: { Type: 'AWS::SQS::Queue', Properties: { ref: 'y' } },
          },
        })
      ).rejects.toThrow();
      const seg = journal.appendRollbackJournalSegment.mock.calls.at(-1)![2];
      expect(seg.reason).toBe('auto-rollback-started');
      expect(
        (seg.failedOperations as Array<Record<string, unknown>>).find((o) => o['logicalId'] === 'B')
      ).toMatchObject({ changeType: 'UPDATE', oldDeletedBeforeCreate: true });
      // Not settled: the segment stays whole for the re-run.
      expect(journal.reduceRollbackJournalToFailedOperations).not.toHaveBeenCalled();
      expect(journal.dropRollbackJournalFailedOperations).not.toHaveBeenCalled();
      expect(journal.popRollbackJournalSegment).not.toHaveBeenCalled();
      expect(journal.deleteRollbackJournal).not.toHaveBeenCalled();
    });
  });

  // go-to-k/cdkd#4615: the rollback reverts an in-place update in place even
  // when it changed the physical id, so the provider's answer is journaled.
  describe("journals the provider's wasReplaced on a completed UPDATE (go-to-k/cdkd#4615)", () => {
    async function completedA(opts: {
      wasReplaced?: boolean;
      replacement?: boolean;
      /** Deploy in place first on the SAME engine, then the given shape. */
      reuse?: boolean;
    }) {
      const changeA = {
        logicalId: 'A',
        changeType: 'UPDATE',
        resourceType: 'AWS::SQS::QueuePolicy',
        desiredProperties: { Queues: ['q2', 'q3'] },
        propertyChanges: [
          { path: 'Queues', oldValue: ['q1'], newValue: ['q2', 'q3'], requiresReplacement: opts.replacement === true },
        ],
      } as unknown as ResourceChange;
      const engine = buildEngine({
        changes: new Map([
          ['A', changeA],
          ['B', makeChange('B')],
        ]),
        deps: { A: [], B: ['A'] },
        failOn: new Set(['B']),
        noRollback: true,
        currentEtag: 'e0',
        currentResources: {
          A: {
            physicalId: 'q1',
            resourceType: 'AWS::SQS::QueuePolicy',
            properties: { Queues: ['q1', 'q2', 'q3'] },
            attributes: {},
            dependencies: [],
          },
        },
      });
      const provider = (
        engine as unknown as {
          providerRegistry: { getProviderFor: () => { provider: { update: ReturnType<typeof vi.fn> } } };
        }
      ).providerRegistry.getProviderFor().provider;
      provider.update.mockResolvedValue({
        physicalId: 'q2',
        ...(opts.wasReplaced !== undefined && { wasReplaced: opts.wasReplaced }),
      });
      const tmpl: CloudFormationTemplate = {
        Resources: {
          A: { Type: 'AWS::SQS::QueuePolicy', Properties: { Queues: ['q2', 'q3'] } },
          B: { Type: 'AWS::S3::Bucket', Properties: {} },
        },
      };
      if (opts.reuse) {
        const requested = opts.replacement === true;
        (changeA.propertyChanges as Array<{ requiresReplacement: boolean }>)[0]!.requiresReplacement = false;
        await expect(engine.deploy(stackName, tmpl)).rejects.toThrow();
        (changeA.propertyChanges as Array<{ requiresReplacement: boolean }>)[0]!.requiresReplacement = requested;
      }
      await expect(engine.deploy(stackName, tmpl)).rejects.toThrow();
      const seg = journal.appendRollbackJournalSegment.mock.calls.at(-1)![2];
      return seg.operations.find((o: { logicalId: string }) => o.logicalId === 'A');
    }

    it('records false for an in-place update that moved the physical id', async () => {
      const op = await completedA({ wasReplaced: false });
      expect(op.physicalId).toBe('q2');
      expect(op.wasReplaced).toBe(false);
    });

    it('records false when the provider left the answer out', async () => {
      expect((await completedA({})).wasReplaced).toBe(false);
    });

    it('records true when the provider replaced', async () => {
      expect((await completedA({ wasReplaced: true })).wasReplaced).toBe(true);
    });

    it('records nothing for the replacement arm, where the id change speaks', async () => {
      expect(await completedA({ replacement: true })).not.toHaveProperty('wasReplaced');
    });

    // A reused engine: the previous deploy's in-place answer must not ride
    // onto this deploy's replacement, which would then be reverted in place.
    it("does not carry a previous deploy's answer onto a reused engine's replacement", async () => {
      expect(
        await completedA({ wasReplaced: false, replacement: true, reuse: true })
      ).not.toHaveProperty('wasReplaced');
    });
  });

  it("keeps a nested-stack row's attempted bag when only a CHILD resource's error is marked (go-to-k/cdkd#4355)", async () => {
    // The parent AWS::CloudFormation::Stack row fails because a child resource
    // refused; the child's mark must not strip the parent row's evidence.
    const change = {
      logicalId: 'B',
      changeType: 'CREATE',
      resourceType: 'AWS::S3::Bucket',
      desiredProperties: { p: 'new' },
      propertyChanges: [],
    } as unknown as ResourceChange;
    const engine = buildEngine({ changes: new Map([['B', change]]), deps: { B: [] }, noRollback: true, currentEtag: 'e0' });
    const provider = (
      engine as unknown as {
        providerRegistry: { getProviderFor: () => { provider: { create: ReturnType<typeof vi.fn> } } };
      }
    ).providerRegistry.getProviderFor().provider;
    const child = Object.assign(markRefusedBeforeApplying(new Error('child refused')), { logicalId: 'ChildRule' });
    provider.create.mockRejectedValue(Object.assign(new Error('nested deploy failed', { cause: child }), { logicalId: 'ChildRule' }));

    await expect(engine.deploy(stackName, template)).rejects.toThrow();

    const seg = journal.appendRollbackJournalSegment.mock.calls[0]![2];
    expect(seg.failedOperations[0].logicalId).toBe('B');
    expect(seg.failedOperations[0].attemptedProperties).toEqual({ p: 'new' });
  });

  it('a removal whose delete fails is no failed op: it is kept after success, unjournaled (go-to-k/cdkd#7209)', async () => {
    const changes = new Map<string, ResourceChange>();
    changes.set('A', makeChange('A'));
    changes.set('D', {
      logicalId: 'D',
      changeType: 'DELETE',
      resourceType: 'AWS::S3::Bucket',
      propertyChanges: [],
    } as unknown as ResourceChange);
    const prevD: ResourceState = {
      physicalId: 'phys-D',
      resourceType: 'AWS::S3::Bucket',
      properties: { p: 'v' },
      attributes: {},
      dependencies: [],
    };
    const engine = buildEngine({
      changes,
      deps: { A: [], D: [] },
      noRollback: true,
      currentEtag: 'e0',
      currentResources: { D: prevD },
    });
    const provider = (
      engine as unknown as {
        providerRegistry: {
          getProviderFor: () => { provider: { delete: ReturnType<typeof vi.fn> } };
        };
      }
    ).providerRegistry.getProviderFor().provider;
    provider.delete.mockRejectedValue(deleteDeadline('D', 'AWS::S3::Bucket'));
    const result = await engine.deploy(stackName, template);
    expect(result.deleteSkipped).toBe(1);
    expect(journal.appendRollbackJournalSegment).not.toHaveBeenCalled();
  });

  it('journals a failed-only segment when the very first op fails (#1198)', async () => {
    const changes = new Map([['A', makeChange('A')]]);
    const engine = buildEngine({
      changes,
      deps: { A: [] },
      failOn: new Set(['A']),
      noRollback: true,
      currentEtag: 'e0',
    });
    await expect(engine.deploy(stackName, template)).rejects.toThrow();
    // Zero completed ops, but the failed op alone is worth journaling.
    expect(journal.appendRollbackJournalSegment).toHaveBeenCalledOnce();
    const seg = journal.appendRollbackJournalSegment.mock.calls[0]![2];
    expect(seg.operations).toEqual([]);
    expect(seg.failedOperations.map((o: { logicalId: string }) => o.logicalId)).toEqual(['A']);
    // A failed CREATE records no physical id (the provider threw).
    expect(seg.failedOperations[0].physicalId).toBeUndefined();
  });

  it('writes a no-rollback-failure segment when provisioning succeeds but output resolution fails', async () => {
    // Every resource op succeeds; resolveOutputs then throws (only reachable
    // under --strict-getatt). The engine persists state then journals a
    // `no-rollback-failure` segment so `cdkd rollback` can revert.
    const changes = new Map([
      ['A', makeChange('A')],
      ['B', makeChange('B')],
    ]);
    const engine = buildEngine({ changes, deps: { A: [], B: [] }, currentEtag: 'e0' });
    // Turn on strict-getatt + make the Output value resolution throw.
    (engine as unknown as { options: { strictGetAtt: boolean } }).options.strictGetAtt = true;
    const outputSentinel = { 'Fn::GetAtt': ['Missing', 'Arn'] };
    const resolver = (engine as unknown as { resolver: { resolve: ReturnType<typeof vi.fn> } }).resolver;
    resolver.resolve.mockImplementation((value: unknown) => {
      if (value === outputSentinel) return Promise.reject(new Error('unresolvable output'));
      return Promise.resolve(value);
    });
    const templateWithOutput: CloudFormationTemplate = {
      Resources: template.Resources,
      Outputs: { Bad: { Value: outputSentinel } },
    };
    await expect(engine.deploy(stackName, templateWithOutput)).rejects.toThrow(/unresolvable output|Missing/);
    expect(journal.appendRollbackJournalSegment).toHaveBeenCalledOnce();
    const seg = journal.appendRollbackJournalSegment.mock.calls[0]![2];
    expect(seg.reason).toBe('no-rollback-failure');
    // Both A and B completed before the output failure → both are journaled.
    expect(seg.operations.map((o: { logicalId: string }) => o.logicalId).sort()).toEqual(['A', 'B']);
  });

  describe('the replacement retain verdict the deploy ACTED ON (issue #2603)', () => {
    // `classifyRollbackOp` used to re-derive this from
    // `previousState.updateReplacePolicy` — a different source than the
    // TEMPLATE read every engine replacement path decides from. These two
    // cases pin the WRITE half: what the engine stamps onto the journal, in
    // the two configurations where the sources disagree. The READ half
    // (which arm each stamp selects) is
    // `rollback-executor-retain-verdict-source.test.ts`.
    //
    // A type with no data to lose, so the property-driven path's stateful
    // guard never fires on the non-Retain arm (the Retain arm skips that guard
    // by construction).
    const REPLACED_TYPE = 'AWS::Glue::SecurityConfiguration';

    function replacementScenario(updateReplacePolicy?: 'Retain'): {
      changes: Map<string, ResourceChange>;
      deps: Record<string, string[]>;
      currentResources: Record<string, ResourceState>;
      template: CloudFormationTemplate;
    } {
      // R is a property-driven replacement (an immutable property changed);
      // F is a CREATE that fails AFTER it, which is what makes the deploy
      // journal R as a completed op in the first place.
      const rChange = {
        logicalId: 'R',
        changeType: 'UPDATE',
        resourceType: REPLACED_TYPE,
        currentProperties: { Mode: 'a' },
        desiredProperties: { Mode: 'b' },
        propertyChanges: [
          { path: 'Mode', oldValue: 'a', newValue: 'b', requiresReplacement: true },
        ],
      } as unknown as ResourceChange;
      return {
        changes: new Map([
          ['R', rChange],
          ['F', makeChange('F')],
        ]),
        deps: { R: [], F: ['R'] },
        currentResources: {
          R: {
            physicalId: 'phys-R-old',
            resourceType: REPLACED_TYPE,
            properties: { Mode: 'a' },
            attributes: {},
            dependencies: [],
            // What the LAST deploy recorded — deliberately the OPPOSITE of the
            // template below in both cases, so a classifier still reading this
            // record answers wrongly and the stamp is the only thing that can
            // be right.
            ...(updateReplacePolicy === 'Retain'
              ? {}
              : { updateReplacePolicy: 'Retain' as const }),
          },
        },
        template: {
          Resources: {
            R: {
              Type: REPLACED_TYPE,
              Properties: { Mode: 'b' },
              ...(updateReplacePolicy && { UpdateReplacePolicy: updateReplacePolicy }),
            },
            F: { Type: 'AWS::S3::Bucket', Properties: {} },
          },
        },
      };
    }

    it('ADD direction: template newly declares Retain → the op records the old resource as retained', async () => {
      const scenario = replacementScenario('Retain');
      const engine = buildEngine({
        changes: scenario.changes,
        deps: scenario.deps,
        failOn: new Set(['F']),
        noRollback: true,
        currentEtag: 'e0',
        currentResources: scenario.currentResources,
      });
      await expect(engine.deploy(stackName, scenario.template)).rejects.toThrow();

      const seg = journal.appendRollbackJournalSegment.mock.calls[0]![2];
      const r = seg.operations.find((o: { logicalId: string }) => o.logicalId === 'R');
      expect(r).toBeDefined();
      expect(r.oldResourceRetained).toBe(true);
      // The disagreement is real in the fixture, not just asserted: the
      // previous record carries NO policy, so the pre-#2603 read would have
      // answered "not retained" for a resource that is still alive.
      expect(r.previousState.updateReplacePolicy).toBeUndefined();
    });

    it('DROP direction: template no longer declares Retain → the op records the old resource as deleted', async () => {
      const scenario = replacementScenario();
      const engine = buildEngine({
        changes: scenario.changes,
        deps: scenario.deps,
        failOn: new Set(['F']),
        noRollback: true,
        currentEtag: 'e0',
        currentResources: scenario.currentResources,
      });
      await expect(engine.deploy(stackName, scenario.template)).rejects.toThrow();

      const seg = journal.appendRollbackJournalSegment.mock.calls[0]![2];
      const r = seg.operations.find((o: { logicalId: string }) => o.logicalId === 'R');
      expect(r).toBeDefined();
      // Present and FALSE, not absent: an absent field is what a pre-#2603
      // journal looks like, and the classifier falls back to the stale record
      // for those — which is precisely the direction that leaves state naming
      // a deleted resource.
      expect(r.oldResourceRetained).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(r, 'oldResourceRetained')).toBe(true);
      expect(r.previousState.updateReplacePolicy).toBe('Retain');
    });

    it('a CREATE op carries NO verdict, so absent keeps meaning "older binary"', async () => {
      // The `change.changeType === 'UPDATE'` scoping on the stamp. Unfenced
      // until review: dropping the guard (stamping every op shape) was green.
      // It matters because the field's whole contract is that ABSENT means "a
      // binary that predates issue #2603 wrote this" -- stamping a CREATE
      // would put a meaningless `false` on ops the classifier never reads,
      // and a later reader could take the field's presence as a signal.
      const scenario = replacementScenario('Retain');
      // A CREATE that SUCCEEDS, so the segment actually contains a non-UPDATE
      // completed op -- `F` fails and therefore never reaches
      // `completedOperations` at all, which would make the negative half of
      // this case vacuous.
      scenario.changes.set('C', makeChange('C'));
      scenario.deps['C'] = [];
      scenario.deps['F'] = ['R', 'C'];
      scenario.template.Resources!['C'] = { Type: 'AWS::S3::Bucket', Properties: {} };
      const engine = buildEngine({
        changes: scenario.changes,
        deps: scenario.deps,
        failOn: new Set(['F']),
        noRollback: true,
        currentEtag: 'e0',
        currentResources: scenario.currentResources,
      });
      await expect(engine.deploy(stackName, scenario.template)).rejects.toThrow();

      const seg = journal.appendRollbackJournalSegment.mock.calls[0]![2];
      const r = seg.operations.find((o: { logicalId: string }) => o.logicalId === 'R');
      // Guard first: `hasOwnProperty.call(undefined, ...)` throws a TypeError
      // rather than failing this assertion cleanly.
      expect(r).toBeDefined();
      // The UPDATE carries it...
      expect(Object.prototype.hasOwnProperty.call(r, 'oldResourceRetained')).toBe(true);
      // ...and every non-UPDATE op in the same segment does not.
      const nonUpdates = seg.operations.filter(
        (o: { changeType: string }) => o.changeType !== 'UPDATE'
      );
      expect(nonUpdates.length).toBeGreaterThan(0);
      for (const o of nonUpdates) {
        expect(Object.prototype.hasOwnProperty.call(o, 'oldResourceRetained')).toBe(false);
        // go-to-k/cdkd#4690's stamp shares the UPDATE gate.
        expect(Object.prototype.hasOwnProperty.call(o, 'oldDeletedBeforeCreate')).toBe(false);
      }
    });

    it('the verdict does NOT survive into a second deploy on the same engine', async () => {
      // The per-run `retainedOldOnReplacement` reset. An engine instance is
      // reusable, and a stale `true` would tell the NEXT run's rollback to
      // re-adopt a physical id THIS run deleted — the ADD direction's failure
      // mode, arriving from a completely different deploy. Nothing pinned the
      // reset until the test reviewer removed it and the suite stayed green.
      const retainScenario = replacementScenario('Retain');
      const engine = buildEngine({
        changes: retainScenario.changes,
        deps: retainScenario.deps,
        failOn: new Set(['F']),
        noRollback: true,
        currentEtag: 'e0',
        currentResources: retainScenario.currentResources,
      });
      await expect(engine.deploy(stackName, retainScenario.template)).rejects.toThrow();
      const first = journal.appendRollbackJournalSegment.mock.calls[0]![2];
      expect(
        first.operations.find((o: { logicalId: string }) => o.logicalId === 'R')
          .oldResourceRetained
      ).toBe(true);

      // Same ENGINE, second deploy, template no longer declaring Retain.
      const dropScenario = replacementScenario();
      journal.appendRollbackJournalSegment.mockClear();
      const backend = (
        engine as unknown as { stateBackend: { getState: ReturnType<typeof vi.fn> } }
      ).stateBackend;
      backend.getState.mockResolvedValue({
        state: {
          version: 8,
          stackName,
          region: 'us-east-1',
          resources: dropScenario.currentResources,
          outputs: {},
          lastModified: Date.now(),
        },
        etag: 'e1',
      });
      await expect(engine.deploy(stackName, dropScenario.template)).rejects.toThrow();
      const second = journal.appendRollbackJournalSegment.mock.calls[0]![2];
      expect(
        second.operations.find((o: { logicalId: string }) => o.logicalId === 'R')
          .oldResourceRetained
      ).toBe(false);
    });
  });

  // go-to-k/cdkd#4600: a proven failed-CREATE orphan lives only in the
  // journal, so a SUCCESSFUL deploy acts on it (CloudFormation parity, per its
  // journaled DeletionPolicy) before dropping the journal, and keeps the
  // journal, reduced to it, when the delete fails.
  describe('a successful deploy and a journaled proven orphan (go-to-k/cdkd#4600)', () => {
    const orphanOp = (extra: Record<string, unknown> = {}) => ({
      logicalId: 'Orphan',
      changeType: 'CREATE',
      resourceType: 'AWS::Kinesis::Stream',
      physicalId: 'orphan-stream',
      provisionedBy: 'sdk',
      physicalIdRecoveredFromError: true,
      // go-to-k/cdkd#4655: the provider's live read answers the same token.
      createdResourceIdentity: 'created-token',
      attemptedProperties: {},
      ...extra,
    });
    const journalWith = (op: Record<string, unknown>) => ({
      journalVersion: 1,
      stackName,
      region: 'us-east-1',
      segments: [
        { timestamp: 1, reason: 'no-rollback-failure', initialDeploy: false, operations: [], failedOperations: [op] },
      ],
    });
    function providerOf(engine: DeployEngine) {
      return (
        engine as unknown as {
          providerRegistry: {
            getProviderFor: () => { provider: { delete: ReturnType<typeof vi.fn> } };
          };
        }
      ).providerRegistry.getProviderFor().provider;
    }
    function noChangeEngine(currentResources: Record<string, ResourceState> = {}) {
      const engine = buildEngine({ changes: new Map(), deps: {}, currentEtag: 'e0', currentResources });
      (
        engine as unknown as { diffCalculator: { hasChanges: ReturnType<typeof vi.fn> } }
      ).diffCalculator.hasChanges.mockReturnValue(false);
      return engine;
    }
    const orphanDeletes = (engine: DeployEngine) =>
      providerOf(engine).delete.mock.calls.filter((c: unknown[]) => c[1] === 'orphan-stream');

    it('a no-change deploy deletes the orphan, then the journal', async () => {
      const engine = noChangeEngine();
      journal.loadRollbackJournal.mockResolvedValue(journalWith(orphanOp()));

      const result = await engine.deploy(stackName, template);

      expect(orphanDeletes(engine)).toHaveLength(1);
      expect(orphanDeletes(engine)[0]![0]).toBe('Orphan');
      expect(journal.deleteRollbackJournal).toHaveBeenCalledWith(stackName, 'us-east-1');
      expect(journal.reduceRollbackJournalToFailedOperations).not.toHaveBeenCalled();
      expect(result.deleteSkipped).toBe(0);
    });

    // go-to-k/cdkd#4705: a CREATE/UPDATE-only deploy still deletes journaled
    // orphans in the settle, so the bucket's OTHER state prefixes are asked
    // first: a record of the stack there may hold the resource.
    it('keeps the orphan when another state prefix records the stack (go-to-k/cdkd#4705)', async () => {
      const crossPrefixHolder = vi.fn(async () => ({
        kind: 'unreadable',
        what: 'bucket b also records this stack under another state prefix (team-b), whose record may hold it',
      }));
      const engine = buildEngine({
        changes: new Map([['A', makeChange('A')]]),
        deps: { A: [] },
        currentEtag: 'e0',
        crossPrefixHolder,
      });
      journal.loadRollbackJournal.mockResolvedValue(journalWith(orphanOp()));

      const result = await engine.deploy(stackName, template);

      expect(crossPrefixHolder).toHaveBeenCalledWith(stackName);
      expect(orphanDeletes(engine)).toHaveLength(0);
      expect(journal.deleteRollbackJournal).not.toHaveBeenCalled();
      expect(result.deleteSkipped).toBe(1);
      const warned = vi.mocked(getLogger().warn).mock.calls.map((c) => String(c[0]));
      expect(warned.join('\n')).toContain('under another state prefix (team-b), whose record may hold it');
    });

    it('asks the cross-prefix holder ONCE per stack, for two orphans (go-to-k/cdkd#4705)', async () => {
      const crossPrefixHolder = vi.fn(async () => undefined);
      const engine = buildEngine({
        changes: new Map([['A', makeChange('A')]]),
        deps: { A: [] },
        currentEtag: 'e0',
        crossPrefixHolder,
      });
      journal.loadRollbackJournal.mockResolvedValue({
        journalVersion: 1,
        stackName,
        region: 'us-east-1',
        segments: [
          {
            timestamp: 1,
            reason: 'no-rollback-failure',
            initialDeploy: false,
            operations: [],
            failedOperations: [
              orphanOp(),
              orphanOp({ logicalId: 'Orphan2', physicalId: 'orphan-stream-2' }),
            ],
          },
        ],
      });

      await engine.deploy(stackName, template);

      expect(crossPrefixHolder).toHaveBeenCalledTimes(1);
    });

    it('asks the same-prefix scan FIRST: a holder there never reaches the cross-prefix check (go-to-k/cdkd#4705)', async () => {
      const crossPrefixHolder = vi.fn(async () => undefined);
      const engine = buildEngine({
        changes: new Map([['A', makeChange('A')]]),
        deps: { A: [] },
        currentEtag: 'e0',
        crossPrefixHolder,
      });
      const backend = (
        engine as unknown as {
          stateBackend: { getState: ReturnType<typeof vi.fn>; listStacks: ReturnType<typeof vi.fn> };
        }
      ).stateBackend;
      backend.listStacks.mockResolvedValue([{ stackName: 'OtherStack', region: 'us-east-1' }]);
      const own = backend.getState.getMockImplementation()! as (...a: unknown[]) => Promise<unknown>;
      backend.getState.mockImplementation((name: string, region: string) =>
        name === 'OtherStack'
          ? Promise.resolve({
              state: {
                resources: { R: { physicalId: 'orphan-stream', resourceType: 'AWS::Kinesis::Stream' } },
              },
            })
          : own(name, region)
      );
      journal.loadRollbackJournal.mockResolvedValue(journalWith(orphanOp()));

      await engine.deploy(stackName, template);

      expect(crossPrefixHolder).not.toHaveBeenCalled();
      expect(orphanDeletes(engine)).toHaveLength(0);
    });

    it('deletes the orphan when no other state prefix records the stack (go-to-k/cdkd#4705)', async () => {
      const crossPrefixHolder = vi.fn(async () => undefined);
      const engine = buildEngine({
        changes: new Map([['A', makeChange('A')]]),
        deps: { A: [] },
        currentEtag: 'e0',
        crossPrefixHolder,
      });
      journal.loadRollbackJournal.mockResolvedValue(journalWith(orphanOp()));

      await engine.deploy(stackName, template);

      expect(crossPrefixHolder).toHaveBeenCalledTimes(1);
      expect(orphanDeletes(engine)).toHaveLength(1);
    });

    it('a deploy with changes deletes the orphan, then the journal', async () => {
      const engine = buildEngine({ changes: new Map([['A', makeChange('A')]]), deps: { A: [] }, currentEtag: 'e0' });
      journal.loadRollbackJournal.mockResolvedValue(journalWith(orphanOp()));

      const result = await engine.deploy(stackName, template);

      expect(orphanDeletes(engine)).toHaveLength(1);
      expect(journal.deleteRollbackJournal).toHaveBeenCalledWith(stackName, 'us-east-1');
      expect(result.deleteSkipped).toBe(0);
    });

    it('a failed orphan delete keeps the journal, reduced to it, and counts it as unaddressed', async () => {
      const engine = buildEngine({ changes: new Map([['A', makeChange('A')]]), deps: { A: [] }, currentEtag: 'e0' });
      journal.loadRollbackJournal.mockResolvedValue(journalWith(orphanOp()));
      providerOf(engine).delete.mockImplementation((_id: string, physicalId: string) =>
        physicalId === 'orphan-stream' ? Promise.reject(new Error('AccessDenied')) : Promise.resolve(undefined)
      );

      const result = await engine.deploy(stackName, template);

      expect(orphanDeletes(engine).length).toBeGreaterThan(0);
      expect(journal.deleteRollbackJournal).not.toHaveBeenCalled();
      expect(journal.reduceRollbackJournalToFailedOperations).toHaveBeenCalledTimes(1);
      const [stack, region, keep, superseded] = journal.reduceRollbackJournalToFailedOperations.mock.calls[0]!;
      expect([stack, region]).toEqual([stackName, 'us-east-1']);
      const seg = journalWith(orphanOp()).segments[0]!;
      expect(keep(orphanOp(), seg)).toBe(true);
      expect(keep({ ...orphanOp(), logicalId: 'Other' }, seg)).toBe(false);
      expect(superseded).toEqual(['A']);
      expect(result.deleteSkipped).toBe(1);
      const warned = vi.mocked(getLogger().warn).mock.calls.map((c) => String(c[0]));
      const kept = warned.find((w) => w.includes('were not deleted'));
      expect(kept).toContain('is kept with just them; the next successful deploy retries.');
      // A plain rollback has none of the deploy's ownership evidence.
      // go-to-k/cdkd#4633: only the journal-only `--drop-failed` is named.
      expect(warned.filter((w) => w.includes('cdkd rollback'))).toEqual([
        expect.stringMatching(/^Drop with: cdkd rollback \S+ --stack-region us-east-1 --drop-failed Orphan\b/),
      ]);
    });

    it('a journal rewrite that fails keeps the whole journal, marks the deploy ids superseded, and names no rollback', async () => {
      const engine = buildEngine({ changes: new Map([['A', makeChange('A')]]), deps: { A: [] }, currentEtag: 'e0' });
      journal.loadRollbackJournal.mockResolvedValue(journalWith(orphanOp()));
      journal.reduceRollbackJournalToFailedOperations.mockRejectedValue(new Error('PutObject denied'));
      providerOf(engine).delete.mockImplementation((_id: string, physicalId: string) =>
        physicalId === 'orphan-stream' ? Promise.reject(new Error('AccessDenied')) : Promise.resolve(undefined)
      );

      const result = await engine.deploy(stackName, template);

      expect(journal.deleteRollbackJournal).not.toHaveBeenCalled();
      // Retried once before falling back.
      expect(journal.reduceRollbackJournalToFailedOperations).toHaveBeenCalledTimes(2);
      expect(journal.markRollbackJournalSuperseded).toHaveBeenCalledWith(stackName, 'us-east-1', ['A']);
      expect(result.deleteSkipped).toBe(1);
      const warned = vi.mocked(getLogger().warn).mock.calls.map((c) => String(c[0]));
      const kept = warned.find((w) => w.includes('were not deleted'));
      expect(kept).toContain('is kept; the next successful deploy retries.');
      expect(kept).not.toContain('with just them');
      // go-to-k/cdkd#4633: only the journal-only `--drop-failed` is named.
      expect(warned.filter((w) => w.includes('cdkd rollback'))).toEqual([
        expect.stringMatching(/^Drop with: cdkd rollback \S+ --stack-region us-east-1 --drop-failed Orphan\b/),
      ]);
    });

    it('an unexpected failure acting on the journal keeps it and counts one entry', async () => {
      const engine = noChangeEngine();
      // Parsed but not walkable: the supersede pass throws.
      journal.loadRollbackJournal.mockResolvedValue({ journalVersion: 1, segments: 'x' });

      const result = await engine.deploy(stackName, template);

      expect(journal.deleteRollbackJournal).not.toHaveBeenCalled();
      expect(result.deleteSkipped).toBe(1);
    });

    it('that unexpected failure also marks the deploy ids superseded', async () => {
      const engine = buildEngine({ changes: new Map([['A', makeChange('A')]]), deps: { A: [] }, currentEtag: 'e0' });
      journal.loadRollbackJournal.mockResolvedValue({ journalVersion: 1, segments: 'x' });

      await engine.deploy(stackName, template);

      expect(journal.deleteRollbackJournal).not.toHaveBeenCalled();
      expect(journal.markRollbackJournalSuperseded).toHaveBeenCalledWith(stackName, 'us-east-1', ['A']);
    });

    it('a DeletionPolicy: Retain orphan is kept in AWS and the journal is still removed', async () => {
      const engine = noChangeEngine();
      journal.loadRollbackJournal.mockResolvedValue(journalWith(orphanOp({ deletionPolicy: 'Retain' })));

      const result = await engine.deploy(stackName, template);

      expect(orphanDeletes(engine)).toHaveLength(0);
      expect(journal.deleteRollbackJournal).toHaveBeenCalledWith(stackName, 'us-east-1');
      expect(result.deleteSkipped).toBe(0);
    });

    // Review C1: the deploy's own CREATEs are in the saved record, which the
    // classifier compares by physical id; the type rule is for journal entries.
    it("this deploy's CREATE of another resource of the type does not stop the delete", async () => {
      const kinesisA = { ...makeChange('A'), resourceType: 'AWS::Kinesis::Stream' } as ResourceChange;
      const engine = buildEngine({ changes: new Map([['A', kinesisA]]), deps: { A: [] }, currentEtag: 'e0' });
      journal.loadRollbackJournal.mockResolvedValue(journalWith(orphanOp()));

      const result = await engine.deploy(stackName, template);

      expect(orphanDeletes(engine)).toHaveLength(1);
      expect(journal.deleteRollbackJournal).toHaveBeenCalledWith(stackName, 'us-east-1');
      expect(result.deleteSkipped).toBe(0);
    });

    // The rule's (a)/(c) arms: a record under its logical id, or this deploy's
    // op under it, may own the resource. Warned with its physical id, cleared
    // with the journal, counted (exit 2) -- the fix-forward lands here.
    it('a fix-forward re-creating the same logical id under another name: warned, named, not deleted, cleared', async () => {
      const fixForward = { ...makeChange('Orphan'), resourceType: 'AWS::Kinesis::Stream' } as ResourceChange;
      const engine = buildEngine({ changes: new Map([['Orphan', fixForward]]), deps: { Orphan: [] }, currentEtag: 'e0' });
      journal.loadRollbackJournal.mockResolvedValue(journalWith(orphanOp()));

      const result = await engine.deploy(stackName, template);

      expect(orphanDeletes(engine)).toHaveLength(0);
      expect(providerOf(engine).delete).not.toHaveBeenCalled();
      expect(journal.deleteRollbackJournal).toHaveBeenCalledWith(stackName, 'us-east-1');
      expect(journal.reduceRollbackJournalToFailedOperations).not.toHaveBeenCalled();
      expect(result.deleteSkipped).toBe(1);
      const warned = vi.mocked(getLogger().warn).mock.calls.map((c) => String(c[0]));
      const skip = warned.find((w) => w.includes('Skipping failed CREATE of Orphan'));
      expect(skip).toContain('orphan-stream');
      expect(skip).toContain('delete it manually');
      expect(warned.some((w) => w.includes('--revert-failed') || w.includes('cdkd rollback'))).toBe(false);
    });

    // Review CODE-M1: the record tracks this very resource (an idempotent
    // create, an adoption) -- settled silently, never "delete it manually".
    it('a state record under its logical id holding the SAME resource: not deleted, silent, exit 0', async () => {
      const engine = noChangeEngine({
        Orphan: { physicalId: 'orphan-stream', resourceType: 'AWS::Kinesis::Stream', properties: {}, attributes: {}, dependencies: [] },
      });
      journal.loadRollbackJournal.mockResolvedValue(journalWith(orphanOp()));

      const result = await engine.deploy(stackName, template);

      expect(orphanDeletes(engine)).toHaveLength(0);
      expect(journal.deleteRollbackJournal).toHaveBeenCalledWith(stackName, 'us-east-1');
      expect(result.deleteSkipped).toBe(0);
      const warned = vi.mocked(getLogger().warn).mock.calls.map((c) => String(c[0]));
      expect(warned.some((w) => w.includes('delete it manually'))).toBe(false);
    });

    it("this deploy's completed DELETE under its logical id (no record left): not deleted, counted", async () => {
      const del = {
        ...makeChange('Orphan'),
        changeType: 'DELETE',
        resourceType: 'AWS::Kinesis::Stream',
      } as unknown as ResourceChange;
      const engine = buildEngine({
        changes: new Map([['Orphan', del]]),
        deps: { Orphan: [] },
        currentEtag: 'e0',
        currentResources: {
          Orphan: { physicalId: 'other-stream', resourceType: 'AWS::Kinesis::Stream', properties: {}, attributes: {}, dependencies: [] },
        },
      });
      journal.loadRollbackJournal.mockResolvedValue(journalWith(orphanOp()));

      const result = await engine.deploy(stackName, template);

      expect(orphanDeletes(engine)).toHaveLength(0);
      expect(providerOf(engine).delete.mock.calls.map((c: unknown[]) => c[1])).toEqual(['other-stream']);
      expect(result.deleteSkipped).toBe(1);
    });

    it('a NEWER journal segment completing a CREATE of the type still supersedes it: warned, not deleted, counted', async () => {
      const engine = noChangeEngine();
      const j = journalWith(orphanOp());
      (j.segments as unknown[]).push({
        timestamp: 2,
        reason: 'no-rollback-failure',
        initialDeploy: false,
        operations: [{ logicalId: 'Other', changeType: 'CREATE', resourceType: 'AWS::Kinesis::Stream', physicalId: 'x' }],
      });
      journal.loadRollbackJournal.mockResolvedValue(j);

      const result = await engine.deploy(stackName, template);

      expect(orphanDeletes(engine)).toHaveLength(0);
      expect(journal.deleteRollbackJournal).toHaveBeenCalledWith(stackName, 'us-east-1');
      expect(result.deleteSkipped).toBe(1);
    });

    it('a rollback-orphan record holding its logical id owns it: not deleted', async () => {
      const engine = buildEngine({ changes: new Map(), deps: {}, currentEtag: 'e0' });
      (
        engine as unknown as { diffCalculator: { hasChanges: ReturnType<typeof vi.fn> } }
      ).diffCalculator.hasChanges.mockReturnValue(false);
      const backend = (engine as unknown as { stateBackend: { getState: ReturnType<typeof vi.fn> } }).stateBackend;
      backend.getState.mockResolvedValue({
        state: {
          version: 8,
          stackName,
          region: 'us-east-1',
          resources: {},
          outputs: {},
          orphans: [
            {
              logicalId: 'Orphan',
              orphanedAt: 1,
              state: { physicalId: 'kept-elsewhere', resourceType: 'AWS::Kinesis::Stream', properties: {} },
            },
          ],
          lastModified: 0,
        },
        etag: 'e0',
      });
      journal.loadRollbackJournal.mockResolvedValue(journalWith(orphanOp()));

      await engine.deploy(stackName, template);

      expect(orphanDeletes(engine)).toHaveLength(0);
    });

    it('another stack record holding the same type and physical id: not deleted, warned, cleared, counted', async () => {
      const engine = noChangeEngine();
      const backend = (
        engine as unknown as {
          stateBackend: { getState: ReturnType<typeof vi.fn>; listStacks: ReturnType<typeof vi.fn> };
        }
      ).stateBackend;
      backend.listStacks.mockResolvedValue([
        { stackName, region: 'us-east-1' },
        { stackName: 'OtherStack', region: 'eu-west-1' },
      ]);
      const own = backend.getState.getMockImplementation() as ((...a: unknown[]) => Promise<unknown>) | undefined;
      backend.getState.mockImplementation((name: string, region: string) =>
        name === 'OtherStack'
          ? Promise.resolve({
              state: {
                resources: {
                  Recreated: { physicalId: 'orphan-stream', resourceType: 'AWS::Kinesis::Stream', properties: {} },
                },
              },
            })
          : own
            ? own(name, region)
            : Promise.resolve(null)
      );
      journal.loadRollbackJournal.mockResolvedValue(journalWith(orphanOp()));

      const result = await engine.deploy(stackName, template);

      expect(orphanDeletes(engine)).toHaveLength(0);
      // Demoted and cleared, never kept deletable.
      expect(journal.deleteRollbackJournal).toHaveBeenCalledWith(stackName, 'us-east-1');
      expect(journal.reduceRollbackJournalToFailedOperations).not.toHaveBeenCalled();
      expect(result.deleteSkipped).toBe(1);
      const warned = vi.mocked(getLogger().warn).mock.calls.map((c) => String(c[0]));
      expect(warned.some((w) => w.includes('is not deleted') && w.includes('OtherStack'))).toBe(true);
      expect(warned.some((w) => w.includes('Skipping failed CREATE of Orphan'))).toBe(true);
    });

    // Review SPEC-m4: a cleared entry's demotion lives in memory; a journal
    // that survives must not keep it as proven for a scan-less rollback.
    function foreignHeld(engine: DeployEngine) {
      const backend = (
        engine as unknown as {
          stateBackend: { getState: ReturnType<typeof vi.fn>; listStacks: ReturnType<typeof vi.fn> };
        }
      ).stateBackend;
      backend.listStacks.mockResolvedValue([{ stackName: 'OtherStack', region: 'us-east-1' }]);
      const own = backend.getState.getMockImplementation()! as (...a: unknown[]) => Promise<unknown>;
      backend.getState.mockImplementation((name: string, region: string) =>
        name === 'OtherStack'
          ? Promise.resolve({
              state: { resources: { R: { physicalId: 'orphan-stream', resourceType: 'AWS::Kinesis::Stream' } } },
            })
          : own(name, region)
      );
    }

    it('a journal delete that fails strips the cleared (demoted) entry from the surviving journal', async () => {
      const engine = noChangeEngine();
      foreignHeld(engine);
      journal.loadRollbackJournal.mockResolvedValue(journalWith(orphanOp()));
      journal.deleteRollbackJournal.mockResolvedValue(false);

      await engine.deploy(stackName, template);

      expect(orphanDeletes(engine)).toHaveLength(0);
      expect(journal.dropRollbackJournalFailedOperations).toHaveBeenCalledTimes(1);
      const [stack, region, drop] = journal.dropRollbackJournalFailedOperations.mock.calls[0]!;
      expect([stack, region]).toEqual([stackName, 'us-east-1']);
      const seg = journalWith(orphanOp()).segments[0]!;
      expect(drop(orphanOp(), seg)).toBe(true);
      expect(drop({ ...orphanOp(), logicalId: 'Other' }, seg)).toBe(false);
    });

    it('a strip that also fails names the remedy: a successful deploy before any rollback or destroy', async () => {
      const engine = noChangeEngine();
      foreignHeld(engine);
      journal.loadRollbackJournal.mockResolvedValue(journalWith(orphanOp()));
      journal.deleteRollbackJournal.mockResolvedValue(false);
      journal.dropRollbackJournalFailedOperations.mockRejectedValue(new Error('PutObject denied'));

      // The deploy itself still succeeds: the strip is best-effort.
      const result = await engine.deploy(stackName, template);

      expect(result.deleteSkipped).toBe(1);
      expect(journal.dropRollbackJournalFailedOperations).toHaveBeenCalledTimes(1);
      const warned = vi.mocked(getLogger().warn).mock.calls.map((c) => String(c[0]));
      const strip = warned.find((w) => w.includes('Failed to remove the settled entries'));
      expect(strip).toContain('run a successful cdkd deploy of the stack first');
    });

    it("go-to-k/cdkd#6262: the failed-strip remedy carries the run's --aws-emulator", async () => {
      buildProgram();
      const run = async (): Promise<string> => {
        const engine = noChangeEngine();
        foreignHeld(engine);
        journal.loadRollbackJournal.mockResolvedValue(journalWith(orphanOp()));
        journal.deleteRollbackJournal.mockResolvedValue(false);
        journal.dropRollbackJournalFailedOperations.mockRejectedValue(new Error('PutObject denied'));
        vi.mocked(getLogger().warn).mockClear();
        await engine.deploy(stackName, template);
        const warned = vi.mocked(getLogger().warn).mock.calls.map((c) => String(c[0]));
        return warned.find((w) => w.includes('Failed to remove the settled entries'))!;
      };
      try {
        setPasteableRunFlags({});
        const plain = await run();
        setPasteableRunFlags({ awsEmulator: 'https://127.0.0.1:4599' });
        const emulated = await run();
        expect(plain).toContain('run a successful cdkd deploy of the stack first');
        expect(emulated).toContain(
          'run a successful cdkd deploy --aws-emulator=https://127.0.0.1:4599 of the stack first'
        );
      } finally {
        setPasteableRunFlags({});
        setPasteableVerbFlags(undefined);
      }
    });

    // Review CODE-M1's type check: a record of ANOTHER type holding the same id
    // string is a different resource, so it neither tracks nor saves the orphan.
    it('a record of another type holding the same id string does not track it: the foreign holder still demotes', async () => {
      const engine = noChangeEngine({
        Queue: { physicalId: 'orphan-stream', resourceType: 'AWS::SQS::Queue', properties: {}, attributes: {}, dependencies: [] },
      });
      foreignHeld(engine);
      journal.loadRollbackJournal.mockResolvedValue(journalWith(orphanOp()));

      const result = await engine.deploy(stackName, template);

      expect(orphanDeletes(engine)).toHaveLength(0);
      expect(result.deleteSkipped).toBe(1);
      const warned = vi.mocked(getLogger().warn).mock.calls.map((c) => String(c[0]));
      expect(warned.some((w) => w.includes('Skipping failed CREATE of Orphan'))).toBe(true);
    });

    // Review CODE-N1: a record holding the orphan's very resource tracks it,
    // even when the record under its logical id holds another one.
    it('tracked under another logical id while its own id holds another resource: settled silently', async () => {
      const engine = noChangeEngine({
        Orphan: { physicalId: 'new-stream', resourceType: 'AWS::Kinesis::Stream', properties: {}, attributes: {}, dependencies: [] },
        Adopted: { physicalId: 'orphan-stream', resourceType: 'AWS::Kinesis::Stream', properties: {}, attributes: {}, dependencies: [] },
      });
      journal.loadRollbackJournal.mockResolvedValue(journalWith(orphanOp()));

      const result = await engine.deploy(stackName, template);

      expect(orphanDeletes(engine)).toHaveLength(0);
      expect(result.deleteSkipped).toBe(0);
      const warned = vi.mocked(getLogger().warn).mock.calls.map((c) => String(c[0]));
      expect(warned.some((w) => w.includes('manual attention') || w.includes('delete it manually'))).toBe(false);
      expect(journal.deleteRollbackJournal).toHaveBeenCalledWith(stackName, 'us-east-1');
    });

    it('a journal delete that succeeds strips nothing', async () => {
      const engine = noChangeEngine();
      foreignHeld(engine);
      journal.loadRollbackJournal.mockResolvedValue(journalWith(orphanOp()));
      journal.deleteRollbackJournal.mockResolvedValue(true);

      await engine.deploy(stackName, template);

      expect(journal.dropRollbackJournalFailedOperations).not.toHaveBeenCalled();
    });

    it('a reduce that fails twice strips the cleared entries from the whole journal it keeps', async () => {
      const engine = noChangeEngine();
      foreignHeld(engine);
      const j = journalWith(orphanOp());
      // A second entry whose delete fails, so the journal is kept.
      j.segments[0]!.failedOperations.push(
        orphanOp({ logicalId: 'Failing', physicalId: 'failing-stream' }) as never
      );
      journal.loadRollbackJournal.mockResolvedValue(j);
      journal.reduceRollbackJournalToFailedOperations.mockRejectedValue(new Error('PutObject denied'));
      providerOf(engine).delete.mockImplementation((_id: string, physicalId: string) =>
        physicalId === 'failing-stream' ? Promise.reject(new Error('AccessDenied')) : Promise.resolve(undefined)
      );

      const result = await engine.deploy(stackName, template);

      expect(journal.deleteRollbackJournal).not.toHaveBeenCalled();
      expect(journal.dropRollbackJournalFailedOperations).toHaveBeenCalledTimes(1);
      const drop = journal.dropRollbackJournalFailedOperations.mock.calls[0]![2];
      const seg = j.segments[0]!;
      expect(drop(orphanOp(), seg)).toBe(true);
      expect(drop(orphanOp({ logicalId: 'Failing', physicalId: 'failing-stream' }), seg)).toBe(false);
      expect(result.deleteSkipped).toBe(2);
    });

    it("the stack's own record in the listing is not another holder: the orphan is deleted", async () => {
      const engine = noChangeEngine();
      const backend = (
        engine as unknown as {
          stateBackend: { getState: ReturnType<typeof vi.fn>; listStacks: ReturnType<typeof vi.fn> };
        }
      ).stateBackend;
      backend.listStacks.mockResolvedValue([{ stackName, region: 'us-east-1' }]);
      const own = backend.getState.getMockImplementation()! as (...a: unknown[]) => Promise<unknown>;
      // A stale copy of this stack's own record naming the orphan's id: the
      // classifier judges this stack, the scan only the others.
      backend.getState.mockImplementation(async (name: string, region: string) => {
        const got = (await own(name, region)) as { state: Record<string, unknown> } | null;
        return got && backend.listStacks.mock.calls.length > 0
          ? {
              ...got,
              state: {
                ...got.state,
                resources: { Stale: { physicalId: 'orphan-stream', resourceType: 'AWS::Kinesis::Stream' } },
              },
            }
          : got;
      });
      journal.loadRollbackJournal.mockResolvedValue(journalWith(orphanOp()));

      const result = await engine.deploy(stackName, template);

      expect(backend.listStacks).toHaveBeenCalled();
      expect(orphanDeletes(engine)).toHaveLength(1);
      expect(result.deleteSkipped).toBe(0);
    });

    it('a state record the scan cannot read keeps the entry (fail closed)', async () => {
      const engine = noChangeEngine();
      const backend = (
        engine as unknown as {
          stateBackend: { getState: ReturnType<typeof vi.fn>; listStacks: ReturnType<typeof vi.fn> };
        }
      ).stateBackend;
      backend.listStacks.mockResolvedValue([{ stackName: 'Broken', region: 'us-east-1' }]);
      const own = backend.getState.getMockImplementation()! as (...a: unknown[]) => Promise<unknown>;
      backend.getState.mockImplementation((name: string, region: string) =>
        name === 'Broken' ? Promise.reject(new Error('parse error')) : own(name, region)
      );
      journal.loadRollbackJournal.mockResolvedValue(journalWith(orphanOp()));

      const result = await engine.deploy(stackName, template);

      expect(orphanDeletes(engine)).toHaveLength(0);
      expect(journal.deleteRollbackJournal).not.toHaveBeenCalled();
      expect(journal.reduceRollbackJournalToFailedOperations).toHaveBeenCalledTimes(1);
      expect(result.deleteSkipped).toBe(1);
    });

    it('a journal with no orphan never scans the bucket', async () => {
      const engine = noChangeEngine();
      journal.loadRollbackJournal.mockResolvedValue(journalWith({ ...orphanOp(), physicalIdRecoveredFromError: undefined }));

      await engine.deploy(stackName, template);

      const backend = (engine as unknown as { stateBackend: { listStacks: ReturnType<typeof vi.fn> } }).stateBackend;
      expect(backend.listStacks).not.toHaveBeenCalled();
    });

    it('DeletionPolicy: Snapshot on a type with no final snapshot is refused: kept and counted', async () => {
      const engine = noChangeEngine();
      journal.loadRollbackJournal.mockResolvedValue(journalWith(orphanOp({ deletionPolicy: 'Snapshot' })));

      const result = await engine.deploy(stackName, template);

      expect(orphanDeletes(engine)).toHaveLength(0);
      expect(journal.deleteRollbackJournal).not.toHaveBeenCalled();
      expect(result.deleteSkipped).toBe(1);
    });

    it('a state record holding the orphan id under another logical id owns it: not deleted, exit 0', async () => {
      const engine = noChangeEngine({
        Adopted: {
          physicalId: 'orphan-stream',
          resourceType: 'AWS::Kinesis::Stream',
          properties: {},
          attributes: {},
          dependencies: [],
        },
      });
      journal.loadRollbackJournal.mockResolvedValue(journalWith(orphanOp()));

      const result = await engine.deploy(stackName, template);
      expect(result.deleteSkipped).toBe(0);

      expect(orphanDeletes(engine)).toHaveLength(0);
      expect(journal.deleteRollbackJournal).toHaveBeenCalledWith(stackName, 'us-east-1');
    });

    it('an unreadable journal is still removed, with a warning', async () => {
      const engine = noChangeEngine();
      journal.loadRollbackJournal.mockRejectedValue(new Error('bad journalVersion'));

      const result = await engine.deploy(stackName, template);

      expect(journal.deleteRollbackJournal).toHaveBeenCalledWith(stackName, 'us-east-1');
      expect(result.deleteSkipped).toBe(0);
      const warned = vi.mocked(getLogger().warn).mock.calls.map((c) => String(c[0]));
      expect(warned.some((w) => w.includes('the successful deploy removes the journal'))).toBe(true);
    });
  });

  // go-to-k/cdkd#8728: the failed deploy's own rollback follows a Cloud Control
  // CREATE it stopped waiting for to its end and deletes what it made FIRST,
  // before the completed CREATEs it depends on (whose deletes it blocked).
  describe('the automatic rollback and an abandoned Cloud Control CREATE (#8728)', () => {
    function abandonedEngine(outcome: unknown) {
      const changes = new Map([
        ['A', makeChange('A')],
        ['B', { ...makeChange('B'), desiredProperties: { p: 'new' } } as ResourceChange],
      ]);
      const engine = buildEngine({
        changes,
        deps: { A: [], B: [] },
        failOn: new Set(['B']),
        failWith: () =>
          markWaitAbandoned(
            new ProvisioningError('CREATE of B: cdkd stopped waiting', 'AWS::S3::Bucket', 'B'),
            { requestToken: 'tok-8728', operation: 'CREATE' }
          ),
        currentEtag: 'e0',
      });
      const order: string[] = [];
      const reader = {
        resumeAbandonedRequest: vi.fn().mockImplementation(() => {
          order.push('settle');
          return Promise.resolve(outcome);
        }),
        buildResumeCommand: vi.fn().mockResolvedValue('aws cloudcontrol get-resource-request-status'),
      };
      const registry = (
        engine as unknown as {
          providerRegistry: {
            getCloudControlProvider: ReturnType<typeof vi.fn>;
            getProviderFor: () => { provider: { delete: ReturnType<typeof vi.fn> } };
          };
        }
      ).providerRegistry;
      registry.getCloudControlProvider.mockReturnValue(reader);
      const provider = registry.getProviderFor().provider;
      provider.delete.mockImplementation((logicalId: string, physicalId: string) => {
        order.push(`delete ${logicalId} ${physicalId}`);
        return Promise.resolve(undefined);
      });
      // The rewrite runs its callback over the ops, as the S3 backend does.
      journal.rewriteRollbackJournalFailedOperations.mockImplementation(
        (_s: string, _r: string, rewrite: (op: FailedOperation) => FailedOperation | null) => {
          for (const c of journal.appendRollbackJournalSegment.mock.calls) {
            for (const op of c[2].failedOperations ?? []) rewrite(op);
          }
          return Promise.resolve(1);
        }
      );
      // The deploy starts with no journal; the rollback reads back what it wrote.
      journal.loadRollbackJournal.mockImplementation(() => {
        const segments = journal.appendRollbackJournalSegment.mock.calls.map((c) => c[2]);
        return Promise.resolve(segments.length === 0 ? null : { version: 1, segments });
      });
      return { engine, reader, order };
    }

    it('deletes the resource the create made before the completed CREATEs', async () => {
      const { engine, reader, order } = abandonedEngine({
        status: 'succeeded',
        identifier: 'minted-8728',
      });
      await expect(engine.deploy(stackName, template)).rejects.toThrow();
      expect(reader.resumeAbandonedRequest).toHaveBeenCalledWith('tok-8728', 'B', 'AWS::S3::Bucket');
      expect(order).toEqual(['settle', 'delete B minted-8728', 'delete A phys-A']);
      // The partially-created resource's delete reports its outcome, as the
      // completed CREATE's does.
      const infos = vi.mocked(getLogger().info).mock.calls.map(String);
      expect(infos.some((l) => l.includes('Rollback: deleting partially-created B'))).toBe(true);
      expect(infos.some((l) => l.includes('Rollback: B deleted successfully'))).toBe(true);
      // The journal records the settled orphan too.
      const rewrite = journal.rewriteRollbackJournalFailedOperations.mock.calls[0]![2] as (
        op: FailedOperation
      ) => FailedOperation;
      const op = journal.appendRollbackJournalSegment.mock.calls[0]![2].failedOperations[0];
      expect(rewrite(op)).toMatchObject({
        physicalId: 'minted-8728',
        physicalIdRecoveredFromError: true,
        createdIdentifierUnique: true,
      });
    });

    it("settles only this deploy's own request, never one an earlier run left", async () => {
      const { engine, reader } = abandonedEngine({ status: 'succeeded', identifier: 'minted-8728' });
      const earlier = {
        reason: 'auto-rollback-started',
        timestamp: 1,
        initialDeploy: false,
        operations: [],
        failedOperations: [
          {
            logicalId: 'C',
            changeType: 'CREATE',
            resourceType: 'AWS::S3::Bucket',
            provisionedBy: 'cc-api',
            attemptedProperties: {},
            pendingCloudControlRequest: { requestToken: 'tok-earlier', abandonedAt: 1 },
          },
        ],
      };
      journal.loadRollbackJournal.mockImplementation(() => {
        const segments = journal.appendRollbackJournalSegment.mock.calls.map((c) => c[2]);
        return Promise.resolve(segments.length === 0 ? null : { version: 1, segments: [earlier, ...segments] });
      });
      await expect(engine.deploy(stackName, template)).rejects.toThrow();
      expect(reader.resumeAbandonedRequest.mock.calls.map((c) => c[0])).toEqual(['tok-8728']);
    });

    it('still unknown: warns, keeps the request journaled and rolls the rest back', async () => {
      const { engine, order } = abandonedEngine({
        status: 'unresolved',
        error: new Error('still running'),
      });
      await expect(engine.deploy(stackName, template)).rejects.toThrow(/Failed to create resource B|B/);
      expect(order).toEqual(['settle', 'delete A phys-A']);
      expect(journal.rewriteRollbackJournalFailedOperations).not.toHaveBeenCalled();
      const warned = vi.mocked(getLogger().warn).mock.calls.map(String).join('\n');
      expect(warned).toContain('cdkd still cannot tell whether a Cloud Control CREATE this deploy');
      expect(warned).not.toContain('Could not check how a Cloud Control CREATE');
    });

    it('made nothing: drops the request, and the rollback deletes only the completed CREATE', async () => {
      const { engine, order } = abandonedEngine({ status: 'failed' });
      await expect(engine.deploy(stackName, template)).rejects.toThrow();
      expect(order).toEqual(['settle', 'delete A phys-A']);
      const rewrite = journal.rewriteRollbackJournalFailedOperations.mock.calls[0]![2] as (
        op: FailedOperation
      ) => FailedOperation;
      const op = journal.appendRollbackJournalSegment.mock.calls[0]![2].failedOperations[0];
      expect(rewrite(op)).not.toHaveProperty('pendingCloudControlRequest');
      const warned = vi.mocked(getLogger().warn).mock.calls.map(String).join('\n');
      expect(warned).not.toContain('Could not check how a Cloud Control CREATE');
    });
  });

});
