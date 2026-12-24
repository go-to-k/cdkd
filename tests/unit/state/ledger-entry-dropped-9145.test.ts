/**
 * go-to-k/cdkd#9145 on the real deploy, `cdkd rollback` and `cdkd destroy` (the journal harness):
 * once AWS holds nothing of the stack, a destroy removes its record, whatever the template declares
 * and with no template at all; and no live resource loses its last record on the way.
 * Property twin of specs/tla/ledger-entry/CdkdLedgerEntry.tla (NoUntracked, KeptMeansLeft).
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import fc from 'fast-check';
import { runCommand, runWorld, TYPE, World, type Cmd } from './_journal-harness.js';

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

const RES = ['A', 'B'];
type Deploy = Extract<Cmd, { kind: 'deploy' }>;
const deploy = (over: Partial<Deploy> = {}): Deploy => ({
  kind: 'deploy',
  change: [true, true],
  failOn: -1,
  crashAt: 0,
  deleteFails: false,
  ...over,
});
/** A is made and stays recorded; B fails. */
const failed = deploy({ failOn: 1, failMode: 'plain' });
const dropAll = deploy({ drop: RES });

const sentIds = (w: World): string[] =>
  Object.keys(w.json<{ sent: Record<string, unknown> }>(w.keys.ledger)?.sent ?? {}).sort();
const run = (cmds: Cmd[]): Promise<World> => runWorld(cmds, false, RES);

describe('a stack whose resources are all gone can be destroyed (#9145)', () => {
  it('the deploy that drops the file system forgets its entry', async () => {
    const w = await run([failed, dropAll]);
    expect(w.aws.size).toBe(0);
    expect(sentIds(w)).toEqual([]);
    expect(w.violations).toEqual([]);
  });

  it('so does a no-change deploy, when an earlier command deleted it', async () => {
    const w = await run([failed]);
    w.aws.clear();
    // The record empties by a drop that is killed before its settle.
    await runCommand(w, deploy({ drop: RES, killWhen: () => w.state()?.resources?.['A'] === undefined }), 1);
    expect(sentIds(w)).toEqual(['A', 'B']);
    await runCommand(w, dropAll, 2);
    expect(sentIds(w)).toEqual([]);
  });

  it.each([['the app no longer declares it', RES], ['no app', 'no-app' as const]])(
    'a destroy with entries left finishes: %s',
    async (_name, drop) => {
      const w = await run([failed]);
      w.aws.clear();
      await runCommand(w, { kind: 'destroy', crashAt: 0, drop }, 1);
      expect(w.state()).toBeUndefined();
    }
  );

  it('a killed create of a dropped logical id stays in the ledger, and in AWS', async () => {
    const w = await run([deploy({ killWhen: (step) => step.startsWith('create A') })]);
    expect(w.aws.size).toBeGreaterThan(0);
    await runCommand(w, dropAll, 1);
    expect(sentIds(w)).toContain('A');
    await runCommand(w, { kind: 'destroy', crashAt: 0, drop: 'no-app' }, 2);
    expect([...w.aws.values()].some((l) => l.logicalId === 'A')).toBe(true);
    expect(sentIds(w)).toContain('A');
    expect(w.violations).toEqual([]);
  });
});

let ids = 9_145_000;
/** As FSx: no token to look up, and another stack's file systems made after this one's. */
const runTokenless = async (
  cmds: Cmd[],
  strangers = ['fs-900'],
  base = false
): Promise<World> => {
  const w = new World(++ids, base, RES);
  w.tokenless = { strangers };
  for (const [i, cmd] of cmds.entries()) await runCommand(w, cmd, i);
  return w;
};
const rollback: Cmd = { kind: 'rollback', crashAt: 0 };
const stateDestroy: Cmd = { kind: 'destroy', crashAt: 0, drop: 'no-app' };

describe("another stack's file system never holds an entry whose own is known (#9145)", () => {
  it('a failed deploy writes what its creates returned', async () => {
    const w = await runTokenless([failed]);
    const sent = w.json<{ sent: Record<string, { createdId?: string }> }>(w.keys.ledger)!.sent;
    expect(sent['A']!.createdId).toBe(w.state()!.resources['A']!.physicalId);
  });

  it('also when nothing was sent after the create', async () => {
    const w = await runTokenless(
      [deploy({ bootstrap: true }), deploy({ failOn: 1, failMode: 'partial' })],
      [],
      true
    );
    const sent = w.json<{ sent: Record<string, { createdId?: string }> }>(w.keys.ledger)!.sent;
    expect(sent['B']!.createdId).toBe([...w.aws].find(([, l]) => l.logicalId === 'B')![0]);
  });

  it.each([
    ['rolled back', [failed, rollback]],
    ['dropped, then destroyed', [failed, deploy(), dropAll, stateDestroy]],
    ['dropped straight away, then destroyed', [failed, dropAll, stateDestroy]],
    ['destroyed twice (the first keeps the ledger for B)', [failed, stateDestroy, stateDestroy]],
  ])('%s', async (_name, cmds) => {
    const w = await runTokenless(cmds);
    expect(w.aws.size).toBe(0);
    // B was refused before AWS made it, so nothing says what its token made.
    expect(sentIds(w).filter((id) => id !== 'B')).toEqual([]);
    expect(w.violations).toEqual([]);
  });

  it.each([
    ['destroyed', 'typed', stateDestroy],
    ['destroyed', 'untyped', stateDestroy],
    ['rolled back', 'typed', rollback],
    ['rolled back', 'untyped', rollback],
  ] as const)('%s when its id was never written (%s entry)', async (_name, kind, cmd) => {
    const w = await runTokenless([failed]);
    const stored = w.s3.objects.get(w.keys.ledger)!;
    const doc = JSON.parse(stored.body);
    delete doc.sent.B;
    delete doc.sent.A.createdId;
    if (kind === 'untyped') delete doc.sent.A.resourceType;
    stored.body = JSON.stringify(doc);
    await runCommand(w, cmd, 1);
    expect(w.aws.size).toBe(0);
    expect(sentIds(w)).toEqual([]);
    expect(w.state()).toBeUndefined();
  });

  it('a create killed before its id was written keeps the entry, whoever made the young ones', async () => {
    const w = await runTokenless([
      deploy({ killWhen: (step) => step.startsWith('create A') }),
      stateDestroy,
    ]);
    expect(sentIds(w)).toContain('A');
    expect(w.violations).toEqual([]);
  });
});

it.each(['resources', 'orphans', 'supersededResources'])('a rollback lets go of an entry whose resource %s of the record name under another id (#9145)', async (where) => {
  const w = await run([failed]);
  const token = w.json<{ sent: Record<string, { token: string }> }>(w.keys.ledger)!.sent['A']!.token;
  w.aws.set('fs-moved', { logicalId: 'Moved', token, gen: 1 });
  const stored = w.s3.objects.get(w.keys.state)!;
  const state = JSON.parse(stored.body);
  const moved = { ...state.resources.A, physicalId: 'fs-moved', resourceType: TYPE };
  if (where === 'resources') state.resources.Moved = moved;
  else if (where === 'supersededResources') state.supersededResources = [{ logicalId: 'Moved', state: moved, supersededAt: 1 }];
  else state.orphans = [{ logicalId: 'Moved', state: moved, orphanedAt: 1 }];
  stored.body = JSON.stringify(state);
  await runCommand(w, rollback, 1);
  expect(Object.keys(w.state()!.resources)).toEqual(where === 'resources' ? ['Moved'] : []);
  expect(sentIds(w)).not.toContain('A');
});

const crash = fc.oneof(
  { weight: 2, arbitrary: fc.constant(0) },
  { weight: 1, arbitrary: fc.integer({ min: 1, max: 14 }) }
);
const subset = fc.subarray(RES, { minLength: 1 });
const cmd: fc.Arbitrary<Cmd> = fc.oneof(
  fc.record({ failOn: fc.integer({ min: -1, max: 1 }), crashAt: crash }).map((o) => deploy(o)),
  fc.record({ drop: fc.constant(RES), crashAt: crash }).map((o) => deploy(o)),
  fc.record({ kind: fc.constant('rollback' as const), crashAt: crash }),
  fc.record({
    kind: fc.constant('destroy' as const),
    crashAt: crash,
    drop: fc.oneof(subset, fc.constant('no-app' as const)),
  })
);

describe('any history of creates, drops, rollbacks, destroys and kills (#9145)', () => {
  it('keeps every live resource named, and leaves no record a destroy cannot remove', async () => {
    let emptied = 0;
    await fc.assert(
      fc.asyncProperty(fc.array(cmd, { minLength: 1, maxLength: 5 }), async (cmds) => {
        const w = await run(cmds);
        expect(w.violations).toEqual([]);
        if (w.aws.size > 0 || w.state() === undefined) return;
        emptied++;
        await runCommand(w, { kind: 'destroy', crashAt: 0, drop: 'no-app' }, cmds.length);
        expect(w.state()).toBeUndefined();
      }),
      { seed: 9145, numRuns: 400 }
    );
    expect(emptied).toBeGreaterThan(10);
  }, 60_000);

  it('loses no live resource where AWS reports no token either', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(cmd, { minLength: 1, maxLength: 5 }),
        fc.boolean(),
        async (cmds, stranger) => {
          const w = await runTokenless(cmds, stranger ? ['fs-900'] : []);
          expect(w.violations).toEqual([]);
          if (stranger || w.aws.size > 0 || w.state() === undefined) return;
          await runCommand(w, stateDestroy, cmds.length);
          expect(w.state()).toBeUndefined();
        }
      ),
      { seed: 9145, numRuns: 300 }
    );
  }, 60_000);
});
