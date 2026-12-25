/**
 * go-to-k/cdkd#8841: the exact state-bucket GETs a key-less stack costs, so the kept-key guards of
 * the record removals cannot grow them unnoticed. Deploy and destroy read what main reads (each
 * already re-reads the journal under its lock); an export reads each stack's state and journal once
 * more, since its own reads come before its locks and a concurrent cdkd may keep a key meanwhile.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import { runWorld, STACK, REGION, type Cmd } from './_journal-harness.js';
import { JournalS3, type Proc } from './_journal-s3.js';
import { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import { LockManager } from '../../../src/state/lock-manager.js';
import { removeExportedStackRecord } from '../../../src/cli/commands/export/per-stack-plan.js';
import { dropNestedChildJournals } from '../../../src/deployment/nested-child-journal.js';
import { loadJournaledOrphans } from '../../../src/deployment/rollback-executor/journaled-orphans.js';

const logger = vi.hoisted(() => {
  const l: Record<string, unknown> = {};
  Object.assign(l, {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => l,
  });
  return l;
});
vi.mock('../../../src/utils/logger.js', () => ({ getLogger: () => logger }));

vi.mock('../../../src/utils/aws-region-resolver.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/utils/aws-region-resolver.js')>()),
  resolveBucketRegion: vi.fn(async () => 'us-east-1'),
}));

vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) => {
  const inert = await (
    await import('../deployment/_inert-cloudformation-client.js')
  ).withInertCloudFormationClient(importOriginal);
  return {
    ...inert,
    // `cdkd rollback` builds a stack-region client set and installs it.
    AwsClients: vi.fn(() => ({ destroy: vi.fn() })),
    setAwsClients: vi.fn(),
    runWithStackAwsClients: (_c: unknown, fn: () => unknown) => fn(),
  };
});

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  IntrinsicFunctionResolver: vi.fn(() => ({
    getPhysicalIdFallbackCount: vi.fn(() => 0),
    resetPhysicalIdFallbackCount: vi.fn(),
    resolve: vi.fn((props: unknown) => Promise.resolve(props)),
    resolveParameters: vi.fn(() => ({})),
    evaluateConditions: vi.fn(() => Promise.resolve({})),
  })),
}));

vi.mock('../../../src/provisioning/cloud-control-provider.js', () => ({
  CloudControlProvider: { isSupportedResourceType: vi.fn(() => true) },
}));

// The running command's fake AWS provider (`cdkd rollback` builds its own
// registry) and its state setup: `_journal-hooks.ts`, set by the harness.
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));
vi.mock('../../../src/provisioning/provider-registry.js', async () => {
  const { journalHooks } = await import('./_journal-hooks.js');
  return {
  ProviderRegistry: vi.fn(() => ({
    getProviderFor: () => ({ provider: journalHooks.provider, provisionedBy: 'sdk' }),
    setCustomResourceResponseBucket: vi.fn(),
  })),
  };
});
vi.mock('../../../src/cli/commands/deployment-events-run.js', () => ({
  startRunRecorder: () => ({ record: vi.fn(), finalize: vi.fn(() => Promise.resolve()) }),
}));

vi.mock('../../../src/cli/commands/state.js', async () => {
  const actual = await vi.importActual<typeof import('../../../src/cli/commands/state.js')>(
    '../../../src/cli/commands/state.js'
  );
  const { journalHooks } = await import('./_journal-hooks.js');
  return { ...actual, setupStateBackend: () => Promise.resolve(journalHooks.setupNext) };
});


const DIR = `cdkd/${STACK}/${REGION}/`;
type Send = (proc: { id: string }, command: { input: Record<string, unknown> }) => Promise<unknown>;
const proto = JournalS3.prototype as unknown as { send: Send };
const original = proto.send;
let gets: string[] = [];

beforeEach(() => {
  gets = [];
  proto.send = function (this: JournalS3, proc, command) {
    if (command instanceof GetObjectCommand) gets.push(`${proc.id} ${String(command.input['Key'])}`);
    return original.call(this, proc, command);
  };
});
afterEach(() => {
  proto.send = original;
});

/** The GETs of process `id`: a file of this stack's directory by its name, any other by its key. */
const getsOf = (id: string) =>
  gets
    .filter((g) => g.startsWith(`${id} `))
    .map((g) => g.slice(id.length + 1))
    .map((k) => (k.startsWith(DIR) ? k.slice(DIR.length) : k))
    .sort();

const ok = (extra: Partial<Extract<Cmd, { kind: 'deploy' }>> = {}): Cmd => ({
  kind: 'deploy',
  change: [true, true],
  failOn: -1,
  crashAt: 0,
  deleteFails: false,
  ...extra,
});
const RES = ['A', 'B'];

describe('the state-file GETs a key-less stack costs', () => {
  it('a deploy over no journal', async () => {
    const world = await runWorld([ok(), ok()], false, RES);
    expect(world.violations).toEqual([]);
    expect(getsOf('d1')).toEqual(['state.json', 'rollback-journal.json', 'create-tokens.json', 'cdkd/_refactor/pending.json'].sort());
  });

  it('a deploy that settles a failed deploy\'s journal', async () => {
    const world = await runWorld([ok({ failOn: 1, failMode: 'plain' }), ok()], false, RES);
    expect(world.violations).toEqual([]);
    expect(getsOf('d1')).toEqual([...['state.json', 'rollback-journal.json', 'create-tokens.json', 'cdkd/_refactor/pending.json'], 'rollback-journal.json'].sort());
  });

  it('a destroy', async () => {
    const world = await runWorld([ok(), { kind: 'destroy', crashAt: 0 }], false, RES);
    expect(world.violations).toEqual([]);
    expect(getsOf('d1')).toEqual(['state.json', 'state.json', `cdkd/${STACK}/state.json`, 'rollback-journal.json', 'rollback-journal.json', 'create-tokens.json', 'cdkd/_refactor/pending.json'].sort());
  });

  it('a destroy over a failed deploy\'s journal', async () => {
    const world = await runWorld([ok({ failOn: 1, failMode: 'plain' }), { kind: 'destroy', crashAt: 0 }], false, RES);
    expect(world.violations).toEqual([]);
    expect(getsOf('d1')).toEqual(['state.json', 'state.json', `cdkd/${STACK}/state.json`, 'rollback-journal.json', 'rollback-journal.json', 'create-tokens.json', 'cdkd/_refactor/pending.json'].sort());
  });

  const ROOT = 'Root';
  const CHILD = 'Root~Child';
  const rec = (stackName: string, resources: Record<string, unknown> = {}) =>
    JSON.stringify({ version: 18, stackName, region: REGION, resources, outputs: {}, lastModified: 1 });
  const nested = { Child: { physicalId: 'arn:child', resourceType: 'AWS::CloudFormation::Stack', properties: {} } };
  const tree = () => {
    const s3 = new JournalS3(() => undefined);
    const proc: Proc = { id: 'x', dead: false, deletesFailed: 0 };
    const config = { bucket: `cost-${Math.random().toString(36).slice(2)}`, prefix: 'cdkd' };
    const client = s3.clientFor(proc);
    const seed = (key: string, body: string) => s3.objects.set(key, { body, etag: 900, lastModified: 1 });
    seed(`cdkd/${ROOT}/${REGION}/state.json`, rec(ROOT, nested));
    seed(`cdkd/${ROOT}/${REGION}/rollback-journal.json`, JSON.stringify({ journalVersion: 1, segments: [] }));
    seed(`cdkd/${CHILD}/${REGION}/state.json`, rec(CHILD));
    return { backend: new S3StateBackend(client, config), locks: new LockManager(client, config) };
  };
  const byFile = () =>
    gets
      .filter((g) => g.startsWith('x '))
      .map((g) => g.slice(2).replace(`/${REGION}/`, ' '))
      .sort();
  const quiet = { warn: vi.fn(), debug: vi.fn() };

  it('an export of a root and one nested child', async () => {
    const { backend, locks } = tree();
    await backend.getState(ROOT, REGION);
    await backend.loadRollbackJournal(ROOT, REGION);
    await backend.getState(CHILD, REGION);
    gets = [];
    expect(await locks.acquireLock(ROOT, REGION)).toBe(true);
    await locks.acquireLockWithRetry(CHILD, REGION);
    await removeExportedStackRecord(backend, { removeStack: async () => ({ ok: true, heldIn: [] }) }, CHILD, REGION, undefined, quiet);
    await removeExportedStackRecord(backend, { removeStack: async () => ({ ok: true, heldIn: [] }) }, ROOT, REGION, undefined, quiet);
    await locks.releaseLock(CHILD, REGION);
    await locks.releaseLock(ROOT, REGION);
    // main reads only the legacy-layout probes and the registry marker.
    expect(byFile()).toEqual(
      [
        'cdkd/Root state.json',
        'cdkd/Root rollback-journal.json',
        'cdkd/Root/state.json',
        'cdkd/Root~Child state.json',
        'cdkd/Root~Child rollback-journal.json',
        'cdkd/Root~Child/state.json',
        '_cdkd-registry Root.json',
      ].sort()
    );
  });

  it('a destroy of a stack in the legacy layout', async () => {
    const s3 = new JournalS3(() => undefined);
    const proc: Proc = { id: 'x', dead: false, deletesFailed: 0 };
    const config = { bucket: `cost-${Math.random().toString(36).slice(2)}`, prefix: 'cdkd' };
    const client = s3.clientFor(proc);
    s3.objects.set('cdkd/Legacy/state.json', {
      body: JSON.stringify({ version: 1, stackName: 'Legacy', resources: {}, outputs: {}, lastModified: 1 }),
      etag: 900,
      lastModified: 1,
    });
    const backend = new S3StateBackend(client, config);
    const locks = new LockManager(client, config);
    expect(await locks.acquireLock('Legacy', REGION)).toBe(true);
    expect((await backend.getState('Legacy', REGION))?.migrationPending).toBe(true);
    await backend.loadRollbackJournal('Legacy', REGION);
    gets = [];
    await backend.deleteState('Legacy', REGION);
    await locks.releaseLock('Legacy', REGION);
    // The region-scoped state's absence was read under the lock, so it is not read again.
    expect(byFile()).toEqual(['cdkd/Legacy/state.json']);
  });

  it("a deploy's success clearing a nested child's journal", async () => {
    const { backend, locks } = tree();
    await dropNestedChildJournals({
      stateBackend: backend,
      lockManager: locks,
      parentStackName: ROOT,
      region: REGION,
      resources: nested as never,
      logger: quiet,
      beforeDelete: async (child) => {
        await loadJournaledOrphans(backend, child, REGION, [], quiet);
        return true;
      },
    });
    expect(byFile()).toEqual(
      ['cdkd/Root~Child state.json', 'cdkd/Root~Child state.json', 'cdkd/Root~Child rollback-journal.json'].sort()
    );
  });
});
