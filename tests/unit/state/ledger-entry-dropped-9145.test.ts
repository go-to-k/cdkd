/**
 * go-to-k/cdkd#9145 on the real deploy, `cdkd rollback` and `cdkd destroy` (the journal harness):
 * once AWS holds nothing of the stack, a destroy removes its record, whatever the template declares
 * and with no template at all; and no live resource loses its last record on the way.
 * Property twin of specs/tla/ledger-entry/CdkdLedgerEntry.tla (NoUntracked, KeptMeansLeft).
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import fc from 'fast-check';
import { runCommand, runWorld, type Cmd, type World } from './_journal-harness.js';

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
});
