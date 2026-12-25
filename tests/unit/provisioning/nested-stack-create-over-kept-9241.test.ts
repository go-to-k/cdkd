/**
 * go-to-k/cdkd#9241: a nested CREATE whose child record already holds resources (one a Retain row
 * kept before the detach existed) refuses before the child deploys anything, unless the parent's
 * journal holds a failed CREATE of the row: a `--no-rollback` resume, or a #4583 create whose
 * outputs read failed.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { deployMock, engineBackends } = vi.hoisted(() => ({
  deployMock: vi.fn(),
  engineBackends: [] as unknown[],
}));

vi.mock('../../../src/deployment/deploy-engine.js', () => ({
  DeployEngine: vi.fn((backend: { getState(n: string, r: string): Promise<unknown> }) => {
    engineBackends.push(backend);
    return {
      // The child engine's first act is loading its own record.
      deploy: async (name: string) => {
        await backend.getState(name, 'us-east-1');
        return deployMock(name);
      },
    };
  }),
  DEFAULT_RESOURCE_WARN_AFTER_MS: 5 * 60 * 1000,
  DEFAULT_RESOURCE_TIMEOUT_MS: 30 * 60 * 1000,
}));
const { runDestroyMock } = vi.hoisted(() => ({ runDestroyMock: vi.fn() }));
vi.mock('../../../src/cli/commands/destroy-runner.js', () => ({ runDestroyForStack: runDestroyMock }));

import { NestedStackProvider } from '../../../src/provisioning/providers/nested-stack-provider.js';
import {
  withNestedStackContext,
  type NestedStackProviderContext,
} from '../../../src/provisioning/nested-stack-context.js';
import { isRefusedBeforeApplying } from '../../../src/deployment/prior-attempt-scope.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';
import type { RollbackJournal } from '../../../src/types/rollback-journal.js';
import { FakeDetachBackend, REGION, TABLE, childRecord } from './_nested-detach-backend.js';

const TYPE = 'AWS::CloudFormation::Stack';

function templatePath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cdkd-9241-nested-'));
  const file = join(dir, 'child.nested.template.json');
  writeFileSync(
    file,
    JSON.stringify({ Resources: { T: { Type: 'AWS::DynamoDB::Table', Properties: {} } } })
  );
  return file;
}

function ctxFor(b: FakeDetachBackend): NestedStackProviderContext {
  return {
    stateBackend: b as unknown as NestedStackProviderContext['stateBackend'],
    lockManager: {} as NestedStackProviderContext['lockManager'],
    providerRegistry: {} as NestedStackProviderContext['providerRegistry'],
    parentStackName: 'P',
    parentRegion: REGION,
    accountId: '123456789012',
    awsClients: {} as NestedStackProviderContext['awsClients'],
    stateBucket: 'cdkd-state-test',
    dagBuilder: {} as NestedStackProviderContext['dagBuilder'],
    diffCalculator: {} as NestedStackProviderContext['diffCalculator'],
    options: { concurrency: 1 },
    nestedTemplates: { A: templatePath() },
  };
}

const create = (b: FakeDetachBackend, replayingState = false): Promise<unknown> =>
  withNestedStackContext(ctxFor(b), () =>
    new NestedStackProvider().create(
      'A',
      TYPE,
      { TemplateURL: 'https://example.com/c.json' },
      replayingState ? { replayingState: true } : undefined
    )
  ).then(
    (r) => r,
    (e: unknown) => e
  );

function failedCreateJournal(extra: Record<string, unknown> = {}): RollbackJournal {
  return {
    journalVersion: 1,
    segments: [
      {
        timestamp: 1,
        operations: [],
        failedOperations: [{ logicalId: 'A', changeType: 'CREATE', resourceType: TYPE, ...extra }],
      },
    ],
  } as unknown as RollbackJournal;
}

describe('nested CREATE over an existing child record (go-to-k/cdkd#9241)', () => {
  let b: FakeDetachBackend;
  beforeEach(() => {
    b = new FakeDetachBackend();
    engineBackends.length = 0;
    deployMock.mockResolvedValue({ stackName: 'P~A', created: 0, updated: 0, deleted: 0 });
  });

  it('refuses a kept child before the child deploys, marked refused and non-retryable', async () => {
    b.put(childRecord('P~A', { ...TABLE }));
    const error = await create(b);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/already holds resources/);
    expect((error as Error).message).toContain("cdkd state orphan 'P~A' --stack-region");
    expect((error as Error).message).toContain("cdkd state destroy 'P~A' --stack-region");
    expect(deployMock).not.toHaveBeenCalled();
    expect(isRefusedBeforeApplying(error, 'A')).toBe(true);
    expect(isMarkedNonRetryable(error)).toBe(true);
    expect(b.read('P~A', REGION)!.resources['T']!.physicalId).toBe('kept-table');
  });

  it('creates over no record, or a record holding nothing', async () => {
    await create(b);
    expect(deployMock).toHaveBeenCalledTimes(1);
    b.put(childRecord('P~A', {}));
    b.states.get(JSON.stringify(['P~A', REGION]))!.state.outputs = {};
    await create(b);
    expect(deployMock).toHaveBeenCalledTimes(2);
  });

  it('resumes a --no-rollback failed nested CREATE of the same row', async () => {
    b.put(childRecord('P~A', { ...TABLE }));
    b.setJournal('P', REGION, failedCreateJournal({ attemptedProperties: {} }));
    await create(b);
    expect(deployMock).toHaveBeenCalledTimes(1);
  });

  it('resumes a created-before-failure CREATE (go-to-k/cdkd#4583)', async () => {
    b.put(childRecord('P~A', { ...TABLE }));
    b.setJournal(
      'P',
      REGION,
      failedCreateJournal({
        physicalId: 'arn:cdkd-local:us-east-1:123456789012:nested-stack/P/A',
        physicalIdRecoveredFromError: true,
        provisionedBy: 'sdk',
      })
    );
    await create(b);
    expect(deployMock).toHaveBeenCalledTimes(1);
  });

  it('refuses when only a failed UPDATE or DELETE of the row is journaled', async () => {
    b.put(childRecord('P~A', { ...TABLE }));
    for (const changeType of ['UPDATE', 'DELETE']) {
      const j = failedCreateJournal();
      j.segments[0]!.failedOperations![0]!.changeType = changeType as never;
      b.setJournal('P', REGION, j);
      expect((await create(b)) as Error).toBeInstanceOf(Error);
    }
    expect(deployMock).not.toHaveBeenCalled();
  });

  it("refuses when the failed CREATE is another row's, or a later operation superseded it", async () => {
    b.put(childRecord('P~A', { ...TABLE }));
    const other = failedCreateJournal();
    other.segments[0]!.failedOperations![0]!.logicalId = 'B';
    b.setJournal('P', REGION, other);
    expect((await create(b)) as Error).toBeInstanceOf(Error);
    const superseded = failedCreateJournal();
    superseded.segments.push({
      timestamp: 2,
      operations: [{ logicalId: 'A', changeType: 'DELETE', resourceType: TYPE }],
    } as never);
    b.setJournal('P', REGION, superseded);
    expect((await create(b)) as Error).toBeInstanceOf(Error);
    expect(deployMock).not.toHaveBeenCalled();
  });

  it('refuses when the journal cannot be read', async () => {
    b.put(childRecord('P~A', { ...TABLE }));
    b.failOn = (op) => op === 'loadRollbackJournal';
    const error = (await create(b)) as Error;
    expect(error.message).toMatch(/could not be read/);
    expect(deployMock).not.toHaveBeenCalled();
  });

  it('does not check a rollback replay of the row', async () => {
    b.put(childRecord('P~A', { ...TABLE }));
    await create(b, true);
    expect(deployMock).toHaveBeenCalledTimes(1);
  });

  it('checks only the child engine load: other reads and members reach the real backend', async () => {
    b.put(childRecord('P~A', {}));
    await create(b);
    const guarded = engineBackends[0] as FakeDetachBackend;
    expect(guarded).not.toBe(b);
    b.put(childRecord('P~A', { ...TABLE }));
    await expect(guarded.getState('P~A', REGION)).resolves.not.toBeNull();
    await guarded.saveState('P~A~G', REGION, childRecord('P~A~G', {}));
    expect(b.read('P~A~G', REGION)).toBeDefined();
  });
});

describe('nested delete of an inert detached copy (go-to-k/cdkd#9241)', () => {
  it('refuses while the source of the same lifetime exists, before destroying anything', async () => {
    const b = new FakeDetachBackend();
    const id = '0b9a1f4e-2c3d-4e5f-8a9b-0c1d2e3f4a5b';
    b.put(childRecord('N~G', { ...TABLE }, { stackInstanceId: id, detachedFrom: { stackName: 'P~A~G', region: REGION } } as never));
    b.put(childRecord('P~A~G', { ...TABLE }, { stackInstanceId: id }));
    const ctx = { ...ctxFor(b), parentStackName: 'N', exportIndexStore: {} } as NestedStackProviderContext;
    const del = (): Promise<unknown> =>
      withNestedStackContext(ctx, () =>
        new NestedStackProvider().delete('G', 'arn', TYPE, {})
      ).then(
        (r) => r,
        (e: unknown) => e
      );
    expect(((await del()) as Error).message).toMatch(/has not finished keeping/);
    expect(runDestroyMock).not.toHaveBeenCalled();
    await b.deleteState('P~A~G', REGION);
    expect(((await del()) as Error).message).toMatch(/that record is gone/);
    b.states.get(JSON.stringify(['N~G', REGION]))!.state = {
      ...b.read('N~G', REGION)!,
      detachedFrom: { stackName: 'P~A~G', region: REGION, complete: true },
    } as never;
    runDestroyMock.mockResolvedValue({ errorCount: 0, skippedCount: 0, blockedCount: 0, interrupted: false, stateDeleted: true, journaledOrphanSkips: 0, retrySkippedCount: 0 });
    await del();
    expect(runDestroyMock).toHaveBeenCalledTimes(1);
  });
});

describe('nested delete of a source a move marked (go-to-k/cdkd#9241)', () => {
  it('refuses before destroying anything, naming the copy', async () => {
    const b = new FakeDetachBackend();
    b.put(childRecord('P~A', { ...TABLE }, { detachingTo: 'P-A-retained-0123456789ab' } as never));
    const ctx = { ...ctxFor(b), exportIndexStore: {} } as NestedStackProviderContext;
    const error = await withNestedStackContext(ctx, () =>
      new NestedStackProvider().delete('A', 'arn', TYPE, {})
    ).then(
      () => undefined,
      (e: unknown) => e as Error
    );
    expect(error?.message).toMatch(/being kept as the stack P-A-retained-0123456789ab/);
    expect(isMarkedNonRetryable(error)).toBe(true);
    expect(runDestroyMock).not.toHaveBeenCalled();
    expect(b.read('P~A', REGION)).toBeDefined();
  });
});

describe('a nested UPDATE or CREATE over a source a move marked (go-to-k/cdkd#9241)', () => {
  beforeEach(() => {
    engineBackends.length = 0;
    deployMock.mockResolvedValue({ stackName: 'P~A', created: 0, updated: 0, deleted: 0 });
  });

  it('CONTROL: an UPDATE over an unmarked child holding resources deploys', async () => {
    const b = new FakeDetachBackend();
    b.put(childRecord('P~A', { ...TABLE }));
    await withNestedStackContext(ctxFor(b), () =>
      new NestedStackProvider().update(
        'A',
        'arn',
        TYPE,
        { TemplateURL: 'https://example.com/c.json' },
        { TemplateURL: 'https://example.com/c.json' }
      )
    ).catch(() => undefined);
    expect(deployMock).toHaveBeenCalledTimes(1);
  });

  it('refuses on the child engine load, before the child deploys and rewrites the record', async () => {
    const b = new FakeDetachBackend();
    b.put(childRecord('P~A', { ...TABLE }, { detachingTo: 'P-A-retained-0123456789ab' } as never));
    const update = await withNestedStackContext(ctxFor(b), () =>
      new NestedStackProvider().update(
        'A',
        'arn',
        TYPE,
        { TemplateURL: 'https://example.com/c.json' },
        { TemplateURL: 'https://example.com/c.json' }
      )
    ).then(
      () => undefined,
      (e: unknown) => e as Error
    );
    expect(update?.message).toMatch(/being kept as the stack/);
    expect(deployMock).not.toHaveBeenCalled();
    // A failed create of the row in the journal does not license a create over a marked source.
    b.setJournal('P', REGION, failedCreateJournal({ attemptedProperties: {} }));
    expect(((await create(b)) as Error).message).toMatch(/being kept as the stack/);
    expect(deployMock).not.toHaveBeenCalled();
    expect(detachingToOfRecord(b)).toBe('P-A-retained-0123456789ab');
  });
});

function detachingToOfRecord(b: FakeDetachBackend): unknown {
  return (b.read('P~A', REGION) as unknown as { detachingTo?: unknown }).detachingTo;
}
