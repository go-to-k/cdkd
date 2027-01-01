/**
 * `cdkd scrub` repairs the cross-stack EXPORTS INDEX, not only `state.json`
 * (issue [#2667](https://github.com/go-to-k/cdkd/issues/2667)).
 *
 * The index at `{prefix}/_index/{region}/exports.json` stores each exported
 * Output's RESOLVED value, and only `cdkd deploy` used to write it. A legacy
 * binary published a `{{resolve:secretsmanager:...}}` Output's plaintext into
 * both `state.json` and that object; `cdkd scrub` — the command for the stack
 * the user does not want to redeploy — rewrote `state.json` alone, so the
 * plaintext stayed as the CURRENT body of a region-wide object readable with
 * `s3:GetObject` and no version id, and `--dry-run --fail`, documented as a
 * standing CI gate, read state records and reported GREEN over it.
 *
 * The rule this file pins is CONVERGENCE, not a match against scrub's plaintext
 * map: the map is built by LIVE RESOLUTION, so after a rotation it holds the
 * secret's current value while the index holds the value resolved at the legacy
 * deploy, and a byte match would miss exactly that entry. `state.outputs` is
 * what a redeploy and `ExportIndexStore.rebuild()` both write, so it is what an
 * entry is converged to.
 *
 * Membership is never changed. Ownership is read off the entry, never inferred
 * from the name.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import type { StackState } from '../../../../src/types/state.js';
import type { CloudFormationTemplate } from '../../../../src/types/resource.js';
import type { ExportIndexEntry } from '../../../../src/state/export-index-store.js';

const commandLogger = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  setLevel: vi.fn(),
}));
vi.mock('../../../../src/utils/logger.js', () => ({
  getLogger: () => ({ ...commandLogger, child: () => commandLogger }),
}));

const synthStacks = vi.hoisted(() => [] as unknown[]);
const commandStateBackend = vi.hoisted(() => ({
  prefix: 'cdkd',
  getState: vi.fn(),
  saveState: vi.fn(async (..._args: unknown[]) => 'etag-2'),
  purgeNoncurrentVersions: vi.fn(async (_keys: string[]): Promise<void> => undefined),
  // The nested-record listing (go-to-k/cdkd#2252): no `<stack>~` records here.
  listStacks: vi.fn(async (): Promise<unknown[]> => []),
}));

vi.mock('../../../../src/synthesis/synthesizer.js', () => ({
  Synthesizer: vi.fn(() => ({
    synthesize: vi.fn().mockImplementation(() => Promise.resolve({ stacks: synthStacks })),
    expandMacrosForStacks: vi.fn().mockResolvedValue(undefined),
  })),
  synthesisStatusMessage: () => 'synthesizing',
}));
vi.mock('../../../../src/cli/config-loader.js', () => ({
  resolveApp: () => 'node app.js',
  resolveStateBucketWithDefault: () => Promise.resolve('cdkd-state-bucket'),
}));
vi.mock('../../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(() => ({ s3: {} })),
  setAwsClients: vi.fn(),
}));
vi.mock('../../../../src/utils/role-arn.js', () => ({ applyRoleArnIfSet: vi.fn() }));
vi.mock('../../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => commandStateBackend),
}));
vi.mock('../../../../src/state/lock-manager.js', () => ({
  LockManager: vi.fn(() => ({
    acquireLockWithRetry: vi.fn().mockResolvedValue(undefined),
    listRetiringExports: vi.fn(async () => undefined),
    releaseLock: vi.fn().mockResolvedValue(undefined),
  })),
}));

/**
 * A per-REGION double of the store. Keyed by the region the command passes to
 * the constructor, which is what makes the multi-region fan-out observable at
 * all: the index key embeds the region, so one store per region is one
 * `exports.json` per region.
 *
 * A successful `patchEntry` mutates the region's entries, exactly as the real
 * store's `persist` leaves its loaded snapshot — that is what lets the RE-RUN
 * case invoke the command twice against the state the first run left.
 */
interface IndexRegionSlot {
  entries: Map<string, ExportIndexEntry> | undefined;
  readError?: Error | undefined;
  /**
   * Throw only from the Nth read onward (1-based). The real store's
   * `loadPersisted` memoizes no failure and caches no MISSING result, so a
   * region whose per-stack read found no index is read a SECOND time by the
   * coverage pass — and only that second GET can fail transiently. A sticky
   * `readError` cannot model it: the per-stack read would fail first and the
   * coverage pass would skip the region entirely.
   */
  readErrorFrom?: number | undefined;
  /**
   * Returned by `readPersistedEntries` VERBATIM instead of the usual defensive
   * copy. Only the invariant case needs it: a copy would discard the `get`
   * override that drives the branch, and the copy is otherwise the right
   * model of the real store.
   */
  rawEntries?: ReadonlyMap<string, ExportIndexEntry> | undefined;
  patchOk: boolean;
  patches: Array<{
    exportName: string;
    entry: ExportIndexEntry;
    requireOwner?: { producerStack: string; producerRegion: string } | undefined;
  }>;
  reads: number;
}
const indexFake = vi.hoisted(() => ({
  regions: new Map<string, unknown>(),
  ctorRegions: [] as string[],
  ctorArgs: [] as unknown[][],
}));

vi.mock('../../../../src/state/export-index-store.js', () => ({
  ExportIndexStore: vi.fn((...args: unknown[]) => {
      const region = args[3] as string;
      indexFake.ctorRegions.push(region);
      indexFake.ctorArgs.push(args);
      const slot = indexFake.regions.get(region) as IndexRegionSlot | undefined;
      return {
        readPersistedEntries: vi.fn().mockImplementation(() => {
          if (!slot) return Promise.resolve(undefined);
          slot.reads++;
          if (slot.readError) return Promise.reject(slot.readError);
          if (slot.readErrorFrom !== undefined && slot.reads >= slot.readErrorFrom) {
            return Promise.reject(new Error('transient S3 failure on the coverage read'));
          }
          if (slot.rawEntries) return Promise.resolve(slot.rawEntries);
          return Promise.resolve(slot.entries ? new Map(slot.entries) : undefined);
        }),
        patchEntry: vi
          .fn()
          .mockImplementation(
            (
              exportName: string,
              entry: ExportIndexEntry,
              opts?: { requireOwner?: { producerStack: string; producerRegion: string } }
            ) => {
              if (!slot) return Promise.resolve(true);
              slot.patches.push({ exportName, entry, requireOwner: opts?.requireOwner });
              // Mirrors the real store's guard so a scrub that stopped passing
              // `requireOwner` is visible here rather than only in the store's
              // own suite.
              const current = slot.entries?.get(exportName);
              const owner = opts?.requireOwner;
              if (
                owner &&
                (!current ||
                  current.producerStack !== owner.producerStack ||
                  current.producerRegion !== owner.producerRegion)
              ) {
                return Promise.resolve(false);
              }
              if (slot.patchOk) slot.entries?.set(exportName, entry);
              return Promise.resolve(slot.patchOk);
            }
          ),
      };
    }),
}));

const SECRET_PLAINTEXT = 'super-secret-plaintext-value';
const SECRET_EXPR = '{{resolve:secretsmanager:app/db:SecretString:password::}}';
/** What the legacy index holds after the secret ROTATED — neither value nor expression. */
const ROTATED_AWAY_PLAINTEXT = 'the-previous-generation-of-that-password';

vi.mock('../../../../src/deployment/intrinsic-function-resolver.js', async () => {
  const actual = await vi.importActual<
    typeof import('../../../../src/deployment/intrinsic-function-resolver.js')
  >('../../../../src/deployment/intrinsic-function-resolver.js');
  return {
    ...actual,
    IntrinsicFunctionResolver: vi.fn(() => ({
      resolveParameters: vi.fn().mockResolvedValue({}),
      evaluateConditions: vi.fn().mockResolvedValue({}),
      resolve: vi
        .fn()
        .mockImplementation(
          (value: unknown, ctx: { recordedSecretValues?: Map<string, string> }) => {
            const walk = (v: unknown): unknown => {
              if (v === SECRET_EXPR) {
                // LIVE RESOLUTION: the plaintext comes from AWS, so it is
                // recorded on every run, including one over already-scrubbed
                // state. That is what makes a re-run's map populated.
                ctx.recordedSecretValues?.set(SECRET_PLAINTEXT, SECRET_EXPR);
                return SECRET_PLAINTEXT;
              }
              if (Array.isArray(v)) return v.map(walk);
              if (v && typeof v === 'object') {
                const out: Record<string, unknown> = {};
                for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
                  out[k] = walk(val);
                }
                return out;
              }
              return v;
            };
            return Promise.resolve(walk(value));
          }
        ),
    })),
  };
});

import {
  scrubCommand,
  planExportIndexRepair,
  ScrubNeededError,
  ScrubIndexInvariantError,
  type ScrubOptions,
} from '../../../../src/cli/commands/scrub.js';

function commandOptions(overrides: Partial<ScrubOptions> = {}): ScrubOptions {
  return { output: 'cdk.out', statePrefix: 'cdkd', verbose: false, all: true, ...overrides };
}

function makeStackInfo(
  stackName: string,
  region?: string
): {
  stackName: string;
  artifactId: string;
  dependencyIds: string[];
  region?: string;
  template: CloudFormationTemplate;
} {
  return {
    stackName,
    artifactId: stackName,
    dependencyIds: [],
    ...(region && { region }),
    template: {
      Resources: {
        Db: {
          Type: 'AWS::RDS::DBInstance',
          Properties: { MasterUserPassword: SECRET_EXPR, MasterUsername: 'admin' },
        },
      },
      Outputs: { Db: { Value: SECRET_EXPR, Export: { Name: `${stackName}:Db` } } },
    },
  };
}

/** @param scrubbed whether the record already holds the expression (a re-run). */
function makeState(stackName: string, region: string, scrubbed: boolean): StackState {
  const stored = scrubbed ? SECRET_EXPR : SECRET_PLAINTEXT;
  return {
    version: 9,
    region,
    stackName,
    resources: {
      Db: {
        physicalId: 'db-1',
        resourceType: 'AWS::RDS::DBInstance',
        properties: { MasterUserPassword: stored, MasterUsername: 'admin' },
      },
    },
    outputs: { Db: stored, [`${stackName}:Db`]: stored },
    exportNames: [`${stackName}:Db`],
    lastModified: 0,
  };
}

function slot(overrides: Partial<IndexRegionSlot> = {}): IndexRegionSlot {
  return { entries: new Map(), patchOk: true, patches: [], reads: 0, ...overrides };
}

function entry(
  value: unknown,
  producerStack: string,
  producerRegion: string
): ExportIndexEntry {
  return { value, producerStack, producerRegion };
}

function logLines(): string {
  return [
    ...commandLogger.info.mock.calls,
    ...commandLogger.warn.mock.calls,
    ...commandLogger.error.mock.calls,
  ]
    .map((c) => c.join(' '))
    .join('\n');
}

beforeEach(() => {
  vi.clearAllMocks();
  synthStacks.length = 0;
  indexFake.regions.clear();
  indexFake.ctorRegions.length = 0;
  indexFake.ctorArgs.length = 0;
  commandStateBackend.saveState.mockResolvedValue('etag-2');
  commandStateBackend.purgeNoncurrentVersions.mockReset().mockResolvedValue(undefined);
});

describe('planExportIndexRepair — the convergence rule, both directions', () => {
  const OWNED = 'MyStack:Db';

  it('converges an entry whose value differs from a state value carrying {{resolve:', () => {
    const entries = new Map([[OWNED, entry(SECRET_PLAINTEXT, 'MyStack', 'us-east-1')]]);

    const plan = planExportIndexRepair(entries, 'MyStack', 'us-east-1', {
      [OWNED]: SECRET_EXPR,
    });

    expect(plan.examined).toEqual([OWNED]);
    expect(plan.findings).toEqual([
      { kind: 'converge', exportName: OWNED, stateValue: SECRET_EXPR, entryValue: SECRET_PLAINTEXT },
    ]);
  });

  it('converges an entry holding a value that ROTATED AWAY, which no byte match reaches', () => {
    // The arm that decided the rule. Scrub's plaintext map holds the secret's
    // CURRENT value; this entry holds the previous one, so a rule keyed on the
    // map would leave the old credential readable while reporting success.
    const entries = new Map([[OWNED, entry(ROTATED_AWAY_PLAINTEXT, 'MyStack', 'us-east-1')]]);

    const plan = planExportIndexRepair(entries, 'MyStack', 'us-east-1', {
      [OWNED]: SECRET_EXPR,
    });

    expect(plan.findings).toEqual([
      {
        kind: 'converge',
        exportName: OWNED,
        stateValue: SECRET_EXPR,
        entryValue: ROTATED_AWAY_PLAINTEXT,
      },
    ]);
  });

  // go-to-k/cdkd#4043 Phase C: a NoEcho-served output scrub masked converges
  // its index entry onto the mask, as a deploy publishes it.
  it('converges an entry whose state value is the redaction mask', () => {
    const entries = new Map([[OWNED, entry('noecho-plaintext-4043', 'MyStack', 'us-east-1')]]);

    const plan = planExportIndexRepair(entries, 'MyStack', 'us-east-1', { [OWNED]: '***' });

    expect(plan.findings).toEqual([
      { kind: 'converge', exportName: OWNED, stateValue: '***', entryValue: 'noecho-plaintext-4043' },
    ]);
  });

  it('THE OTHER DIRECTION: leaves an entry whose state value carries no {{resolve:', () => {
    // A plain, non-secret export. Converging it onto a plaintext would move a
    // plaintext INTO the shared object; the entry is left alone and nothing is
    // reported for it.
    const entries = new Map([[OWNED, entry('index-side-value', 'MyStack', 'us-east-1')]]);

    const plan = planExportIndexRepair(entries, 'MyStack', 'us-east-1', {
      [OWNED]: 'state-side-value',
    });

    expect(plan.examined).toEqual([OWNED]);
    expect(plan.findings).toEqual([]);
  });

  it('THE OTHER DIRECTION: leaves an entry that already equals the state value', () => {
    const entries = new Map([[OWNED, entry(SECRET_EXPR, 'MyStack', 'us-east-1')]]);

    const plan = planExportIndexRepair(entries, 'MyStack', 'us-east-1', {
      [OWNED]: SECRET_EXPR,
    });

    expect(plan.findings).toEqual([]);
  });

  it('compares LIST-valued outputs structurally, not by reference', () => {
    // `state.outputs` is not string-coerced: a list-valued `Fn::GetAtt` used as
    // an Output value persists an array. Two structurally equal arrays are two
    // objects, so `!==` alone would report every such export as divergent and
    // rewrite it on every run.
    const equal = new Map([[OWNED, entry([SECRET_EXPR, 'b'], 'MyStack', 'us-east-1')]]);
    expect(
      planExportIndexRepair(equal, 'MyStack', 'us-east-1', { [OWNED]: [SECRET_EXPR, 'b'] }).findings
    ).toEqual([]);

    const differing = new Map([[OWNED, entry([SECRET_PLAINTEXT, 'b'], 'MyStack', 'us-east-1')]]);
    expect(
      planExportIndexRepair(differing, 'MyStack', 'us-east-1', { [OWNED]: [SECRET_EXPR, 'b'] })
        .findings
    ).toEqual([
      {
        kind: 'converge',
        exportName: OWNED,
        stateValue: [SECRET_EXPR, 'b'],
        entryValue: [SECRET_PLAINTEXT, 'b'],
      },
    ]);
  });
});

describe('planExportIndexRepair — ownership is read off the entry', () => {
  const NAME = 'Shared:Db';

  it('does not examine an entry published by ANOTHER stack under the same name', () => {
    // A pre-v9 record makes every output key importable, so an index can carry
    // an entry named for a key this stack also has. The name is not the
    // discriminator.
    const entries = new Map([[NAME, entry(SECRET_PLAINTEXT, 'OtherStack', 'us-east-1')]]);

    const plan = planExportIndexRepair(entries, 'MyStack', 'us-east-1', { [NAME]: SECRET_EXPR });

    expect(plan.examined).toEqual([]);
    expect(plan.findings).toEqual([]);
  });

  it('does not examine an entry published by the same stack in ANOTHER region', () => {
    const entries = new Map([[NAME, entry(SECRET_PLAINTEXT, 'MyStack', 'eu-west-1')]]);

    const plan = planExportIndexRepair(entries, 'MyStack', 'us-east-1', { [NAME]: SECRET_EXPR });

    expect(plan.examined).toEqual([]);
    expect(plan.findings).toEqual([]);
  });

  it('examines the owned entry and leaves its same-named neighbours alone', () => {
    const entries = new Map([
      ['Mine', entry(SECRET_PLAINTEXT, 'MyStack', 'us-east-1')],
      ['Theirs', entry(SECRET_PLAINTEXT, 'OtherStack', 'us-east-1')],
      ['Elsewhere', entry(SECRET_PLAINTEXT, 'MyStack', 'eu-west-1')],
    ]);

    const plan = planExportIndexRepair(entries, 'MyStack', 'us-east-1', {
      Mine: SECRET_EXPR,
      Theirs: SECRET_EXPR,
      Elsewhere: SECRET_EXPR,
    });

    expect(plan.examined).toEqual(['Mine']);
    expect(plan.findings).toEqual([
      { kind: 'converge', exportName: 'Mine', stateValue: SECRET_EXPR, entryValue: SECRET_PLAINTEXT },
    ]);
  });
});

describe('planExportIndexRepair — the ABSENT-key report path', () => {
  it('reports an owned entry whose name is not a key of state.outputs', () => {
    const entries = new Map([['Ghost', entry(SECRET_PLAINTEXT, 'MyStack', 'us-east-1')]]);

    const plan = planExportIndexRepair(entries, 'MyStack', 'us-east-1', { Other: SECRET_EXPR });

    // EXAMINED, so the coverage report does not double-count it as unexamined,
    // and reported rather than skipped.
    expect(plan.examined).toEqual(['Ghost']);
    // The entry's VALUE rides along so the report can mask a name built
    // around it (go-to-k/cdkd#4120).
    expect(plan.findings).toEqual([
      { kind: 'absent', exportName: 'Ghost', entryValue: SECRET_PLAINTEXT },
    ]);
  });

  it('reports every owned entry when the stack has NO state record at all', () => {
    const entries = new Map([
      ['A', entry(SECRET_PLAINTEXT, 'MyStack', 'us-east-1')],
      ['B', entry(SECRET_PLAINTEXT, 'MyStack', 'us-east-1')],
    ]);

    const plan = planExportIndexRepair(entries, 'MyStack', 'us-east-1', undefined);

    expect(plan.findings).toEqual([
      { kind: 'absent', exportName: 'A', entryValue: SECRET_PLAINTEXT },
      { kind: 'absent', exportName: 'B', entryValue: SECRET_PLAINTEXT },
    ]);
  });
});

describe('cdkd scrub converges the exports index after state.json (issue #2667)', () => {
  it('a REAL run writes the state value into the owned entry and adds no name', async () => {
    synthStacks.push(makeStackInfo('MyStack'));
    commandStateBackend.getState.mockResolvedValue({
      state: makeState('MyStack', 'us-east-1', false),
      etag: 'etag-1',
    });
    const region = slot({
      entries: new Map([
        ['MyStack:Db', entry(SECRET_PLAINTEXT, 'MyStack', 'us-east-1')],
        ['Foreign:Db', entry('untouched', 'OtherStack', 'us-east-1')],
      ]),
    });
    indexFake.regions.set('us-east-1', region);

    await scrubCommand([], commandOptions());

    expect(commandStateBackend.saveState).toHaveBeenCalled();
    expect(region.patches).toEqual([
      {
        exportName: 'MyStack:Db',
        entry: { value: SECRET_EXPR, producerStack: 'MyStack', producerRegion: 'us-east-1' },
        // PINNED: the write re-asserts the ownership the PLAN read off a
        // snapshot, so an If-Match retry that reloaded a concurrent deploy's
        // claim on this name refuses instead of resurrecting this stack's
        // value.
        requireOwner: { producerStack: 'MyStack', producerRegion: 'us-east-1' },
      },
    ]);
    // Membership unchanged: nothing added, nothing removed, and the foreign
    // entry is untouched.
    expect([...region.entries!.keys()].sort()).toEqual(['Foreign:Db', 'MyStack:Db']);
    expect(region.entries!.get('Foreign:Db')!.value).toBe('untouched');
    expect(logLines()).toContain('Converged exports index entry');
  });

  it('judges the converged entry\'s credential marker from the scrubbed record (go-to-k/cdkd#7831)', async () => {
    synthStacks.push(makeStackInfo('MyStack'));
    const state = makeState('MyStack', 'us-east-1', false);
    // A record whose credential attribute holds the text the converged value
    // carries: the record's judge marks it, which only the wiring can reach.
    state.resources['Key'] = {
      physicalId: 'AKIASCRUB7831',
      resourceType: 'AWS::IAM::AccessKey',
      properties: {},
      attributes: { SecretAccessKey: SECRET_EXPR },
    } as StackState['resources'][string];
    commandStateBackend.getState.mockResolvedValue({ state, etag: 'etag-1' });
    const region = slot({
      entries: new Map([['MyStack:Db', entry(SECRET_PLAINTEXT, 'MyStack', 'us-east-1')]]),
    });
    indexFake.regions.set('us-east-1', region);

    await scrubCommand([], commandOptions());

    expect(region.patches).toHaveLength(1);
    expect(region.patches[0]!.entry).toEqual({
      value: SECRET_EXPR,
      producerStack: 'MyStack',
      producerRegion: 'us-east-1',
      credential: true,
    });
  });

  it('--dry-run READS the index and writes nothing; --fail exits non-zero over the divergence', async () => {
    synthStacks.push(makeStackInfo('MyStack'));
    commandStateBackend.getState.mockResolvedValue({
      state: makeState('MyStack', 'us-east-1', false),
      etag: 'etag-1',
    });
    const region = slot({
      entries: new Map([['MyStack:Db', entry(SECRET_PLAINTEXT, 'MyStack', 'us-east-1')]]),
    });
    indexFake.regions.set('us-east-1', region);

    await expect(
      scrubCommand([], commandOptions({ dryRun: true, fail: true }))
    ).rejects.toBeInstanceOf(ScrubNeededError);

    // The READ happened — scrub's plaintext map comes from live resolution, so
    // the audit half runs under --dry-run — and no write did.
    expect(region.reads).toBeGreaterThan(0);
    expect(region.patches).toEqual([]);
    expect(region.entries!.get('MyStack:Db')!.value).toBe(SECRET_PLAINTEXT);
    expect(commandStateBackend.saveState).not.toHaveBeenCalled();
    expect(logLines()).toContain('Would converge exports index entry');
  });

  it('a --dry-run audit reddens on the INDEX even where state.json is already clean', async () => {
    // The gate this issue leads with: state records hold the expression, the
    // index still holds the plaintext, and `--dry-run --fail` used to exit 0.
    synthStacks.push(makeStackInfo('MyStack'));
    commandStateBackend.getState.mockResolvedValue({
      state: makeState('MyStack', 'us-east-1', true),
      etag: 'etag-1',
    });
    const region = slot({
      entries: new Map([['MyStack:Db', entry(SECRET_PLAINTEXT, 'MyStack', 'us-east-1')]]),
    });
    indexFake.regions.set('us-east-1', region);

    await expect(
      scrubCommand([], commandOptions({ dryRun: true, fail: true }))
    ).rejects.toBeInstanceOf(ScrubNeededError);

    // MEDIUM from the #2667 review: the `indexConverged === 0` guard on the
    // per-stack clean line had no coverage, so deleting it reddened nothing
    // while the mutant printed "No plaintext secrets found in MyStack"
    // directly beside "Would converge exports index entry". The line's own
    // claim stays true — it is about state RECORDS — but printed next to a
    // reported divergence it reads as covering it.
    expect(logLines()).toContain('Would converge exports index entry');
    expect(logLines()).not.toContain('No plaintext secrets found in MyStack');
  });

  it('NEGATIVE CONTROL: a converged index over clean state exits 0 under --dry-run --fail', async () => {
    synthStacks.push(makeStackInfo('MyStack'));
    commandStateBackend.getState.mockResolvedValue({
      state: makeState('MyStack', 'us-east-1', true),
      etag: 'etag-1',
    });
    indexFake.regions.set(
      'us-east-1',
      slot({ entries: new Map([['MyStack:Db', entry(SECRET_EXPR, 'MyStack', 'us-east-1')]]) })
    );

    await expect(
      scrubCommand([], commandOptions({ dryRun: true, fail: true }))
    ).resolves.toBeUndefined();
  });

  it('a FAILED index write is an explicit failure naming the remainder', async () => {
    synthStacks.push(makeStackInfo('MyStack'));
    commandStateBackend.getState.mockResolvedValue({
      state: makeState('MyStack', 'us-east-1', false),
      etag: 'etag-1',
    });
    const region = slot({
      entries: new Map([['MyStack:Db', entry(SECRET_PLAINTEXT, 'MyStack', 'us-east-1')]]),
      patchOk: false,
    });
    indexFake.regions.set('us-east-1', region);

    // NOT a warn-and-continue: the entry keeps the plaintext, so exiting 0 here
    // is the false success this issue is about.
    await expect(scrubCommand([], commandOptions())).rejects.toMatchObject({
      code: 'SCRUB_EXPORT_INDEX_INCOMPLETE',
      exitCode: 2,
    });
    const err = await scrubCommand([], commandOptions()).then(
      () => undefined,
      (e: unknown) => e as Error
    );
    expect(err).toBeInstanceOf(Error);
    expect(err!.message).toContain('state.json complete');
    expect(err!.message).toContain('1 exports index entry unwritten');
    expect(err!.message).toContain('(MyStack:Db in us-east-1)');
  });

  it('a FAILED write is NOT logged as Converged', async () => {
    // Issue #2667 review. The `info` line fired for every `converge` finding,
    // including ones `patchEntry` refused — so a failing run printed
    // `Converged X` and then errored that X was unwritten. That is the
    // claim-a-thing-it-did-not-perform shape this command exists to remove,
    // in the command whose subject is a false success report.
    synthStacks.push(makeStackInfo('MyStack'));
    commandStateBackend.getState.mockResolvedValue({
      state: makeState('MyStack', 'us-east-1', false),
      etag: 'etag-1',
    });
    indexFake.regions.set(
      'us-east-1',
      slot({
        entries: new Map([['MyStack:Db', entry(SECRET_PLAINTEXT, 'MyStack', 'us-east-1')]]),
        patchOk: false,
      })
    );

    await expect(scrubCommand([], commandOptions())).rejects.toMatchObject({
      code: 'SCRUB_EXPORT_INDEX_INCOMPLETE',
    });

    const out = logLines();
    // GREP THE CLAIM, NOT ONE SITE'S PHRASING. The first revision of this test
    // asserted only the log line's wording (`Converged exports index entry`)
    // and so could only ever cover the site it was written against — the
    // SUMMARY spells the same claim `exports index entry converged to`, and it
    // was still counting refused writes and asserting a PutObject that never
    // happened. A "must not claim X" fence has to enumerate the spellings of
    // X (issue #2667 review).
    expect(out).not.toContain('Converged exports index entry');
    expect(out).not.toContain('converged to the producer');
    // ...and the purge sentence that rides on that claim (go-to-k/cdkd#2624):
    // it describes versions superseded by a PUT that never happened.
    expect(out).not.toContain("the index's earlier versions were purged");
    // POSITIVE markers, so the assertions above cannot be satisfied by a run
    // that logged nothing at all: the entry is still REPORTED, as the thing
    // that was not written.
    expect(out).toContain('could NOT be written');
    expect(out).toContain('Exports index entry');
  });

  it('a stack whose only finding is an UNWRITTEN converge is not called clean', async () => {
    // COLLAPSE DIRECTION B (issue #2667 review). The counter split has two
    // arms and only one had a test: moving `indexConverged++` into the else
    // arm — so it counts WRITES rather than FINDINGS — passed the whole suite
    // while the run printed "No plaintext secrets found in MyStack" beside
    // "could NOT be written".
    //
    // The state record is already clean, so `recordsChanged` is 0 and the
    // per-stack clean line is reachable; the index divergence is the only
    // finding, and its write is refused. That is the one input shape where the
    // two counters disagree.
    synthStacks.push(makeStackInfo('MyStack'));
    commandStateBackend.getState.mockResolvedValue({
      state: makeState('MyStack', 'us-east-1', true),
      etag: 'etag-1',
    });
    indexFake.regions.set(
      'us-east-1',
      slot({
        entries: new Map([['MyStack:Db', entry(SECRET_PLAINTEXT, 'MyStack', 'us-east-1')]]),
        patchOk: false,
      })
    );

    await expect(scrubCommand([], commandOptions())).rejects.toMatchObject({
      code: 'SCRUB_EXPORT_INDEX_INCOMPLETE',
    });

    const out = logLines();
    expect(out).not.toContain('No plaintext secrets found in MyStack');
    // POSITIVE marker: the divergence really was reported, so the assertion
    // above is not satisfied by a run that found nothing.
    expect(out).toContain('could NOT be written');
  });

  it('a SUCCESSFUL write is still logged as Converged', async () => {
    // The other direction of the same guard — it must not silence the line it
    // was narrowed for.
    synthStacks.push(makeStackInfo('MyStack'));
    commandStateBackend.getState.mockResolvedValue({
      state: makeState('MyStack', 'us-east-1', false),
      etag: 'etag-1',
    });
    indexFake.regions.set(
      'us-east-1',
      slot({ entries: new Map([['MyStack:Db', entry(SECRET_PLAINTEXT, 'MyStack', 'us-east-1')]]) })
    );

    await scrubCommand([], commandOptions());

    expect(logLines()).toContain('Converged exports index entry');
    // The summary's spelling of the same claim, which is what the counter
    // feeds — asserted here so the fix cannot be reverted by silencing the
    // summary instead of the counter.
    expect(logLines()).toContain('converged to the producer');
    expect(logLines()).not.toContain('could NOT be written');
  });

  it('an UNREADABLE index is an explicit failure too, under --dry-run as well', async () => {
    synthStacks.push(makeStackInfo('MyStack'));
    commandStateBackend.getState.mockResolvedValue({
      state: makeState('MyStack', 'us-east-1', true),
      etag: 'etag-1',
    });
    indexFake.regions.set(
      'us-east-1',
      slot({ entries: new Map(), readError: new Error('Access Denied on _index') })
    );

    await expect(scrubCommand([], commandOptions({ dryRun: true }))).rejects.toMatchObject({
      code: 'SCRUB_EXPORT_INDEX_INCOMPLETE',
    });
  });

  it('a CORRUPT index is an explicit failure, not a silent green gate', async () => {
    // BLOCKER from the #2667 review. `readPersistedEntries` used to collapse
    // "missing" and "corrupt" into one `undefined`, so an index whose bytes
    // cdkd cannot parse — bytes that may still hold the plaintext — produced
    // no finding, no warn, and `--dry-run --fail` exited 0 over it. That is
    // this issue's own failure shape reproduced inside its fix.
    //
    // The MISSING case is covered separately below and must stay exit 0; that
    // pair is what makes this assertion about corruption rather than about
    // "any unusual index".
    synthStacks.push(makeStackInfo('MyStack'));
    commandStateBackend.getState.mockResolvedValue({
      state: makeState('MyStack', 'us-east-1', true),
      etag: 'etag-1',
    });
    indexFake.regions.set(
      'us-east-1',
      slot({
        entries: new Map(),
        readError: new Error('Exports index at cdkd/_index/us-east-1/exports.json could not be parsed'),
      })
    );

    await expect(
      scrubCommand([], commandOptions({ dryRun: true, fail: true }))
    ).rejects.toMatchObject({ code: 'SCRUB_EXPORT_INDEX_INCOMPLETE', exitCode: 2 });
    expect(logLines()).toContain('could not be parsed');
  });

  it('the failure message does not claim a write under --dry-run', async () => {
    // `state.json complete` is a claim about a WRITE. Under `--dry-run`
    // nothing was written, and the only way to reach this error is a read that
    // failed.
    synthStacks.push(makeStackInfo('MyStack'));
    commandStateBackend.getState.mockResolvedValue({
      state: makeState('MyStack', 'us-east-1', true),
      etag: 'etag-1',
    });
    indexFake.regions.set(
      'us-east-1',
      slot({ entries: new Map(), readError: new Error('Access Denied on _index') })
    );

    const err = await scrubCommand([], commandOptions({ dryRun: true })).then(
      () => undefined,
      (e: unknown) => e as Error
    );
    expect(err).toBeInstanceOf(Error);
    expect(err!.message).toContain('no state written (--dry-run)');
    expect(err!.message).not.toContain('state.json complete');
  });

  it('reports an unreadable region ONCE, however many stacks it holds', async () => {
    // `loadPersisted` memoizes no failure, so every stack in a region re-reads
    // and fails identically. Without the dedupe the failure message reads
    // `3 region(s) ... (us-east-1: X; us-east-1: X; us-east-1: X)`, which
    // misstates how many regions are affected.
    synthStacks.push(
      makeStackInfo('StackA'),
      makeStackInfo('StackB'),
      makeStackInfo('StackC')
    );
    commandStateBackend.getState.mockImplementation((stackName: string, region: string) =>
      Promise.resolve({ state: makeState(stackName, region, true), etag: 'etag-1' })
    );
    indexFake.regions.set(
      'us-east-1',
      slot({ entries: new Map(), readError: new Error('Access Denied on _index') })
    );

    const err = await scrubCommand([], commandOptions()).then(
      () => undefined,
      (e: unknown) => e as Error
    );
    expect(err!.message).toContain('1 region(s)');
    expect(err!.message).not.toContain('3 region(s)');
    // One error line, not one per stack.
    expect(commandLogger.error.mock.calls.filter((c) => String(c[0]).includes('us-east-1'))).toHaveLength(1);
  });

  it('RE-RUN: the second invocation writes nothing and exits 0', async () => {
    // What makes the failure above recoverable. The rule reads
    // `state.outputs`, which the first run's write already matches, so the
    // remainder is empty on the second pass.
    synthStacks.push(makeStackInfo('MyStack'));
    commandStateBackend.getState.mockResolvedValue({
      state: makeState('MyStack', 'us-east-1', false),
      etag: 'etag-1',
    });
    const region = slot({
      entries: new Map([['MyStack:Db', entry(SECRET_PLAINTEXT, 'MyStack', 'us-east-1')]]),
    });
    indexFake.regions.set('us-east-1', region);

    await scrubCommand([], commandOptions());
    expect(region.patches).toHaveLength(1);

    // The record is now scrubbed, which is what a real second run reads.
    commandStateBackend.getState.mockResolvedValue({
      state: makeState('MyStack', 'us-east-1', true),
      etag: 'etag-2',
    });
    await expect(scrubCommand([], commandOptions())).resolves.toBeUndefined();
    expect(region.patches).toHaveLength(1);
  });

  it('reports an owned entry ABSENT from state.outputs without failing the gate', async () => {
    synthStacks.push(makeStackInfo('MyStack'));
    commandStateBackend.getState.mockResolvedValue({
      state: makeState('MyStack', 'us-east-1', true),
      etag: 'etag-1',
    });
    const region = slot({
      // Not a recorded secret: that one is a finding (see below).
      entries: new Map([['Ghost', entry('a-public-value', 'MyStack', 'us-east-1')]]),
    });
    indexFake.regions.set('us-east-1', region);

    await expect(
      scrubCommand([], commandOptions({ dryRun: true, fail: true }))
    ).resolves.toBeUndefined();

    expect(region.patches).toEqual([]);
    expect(logLines()).toContain("Exports index entry Ghost");
    expect(logLines()).toContain('has no key of that name');
    // --dry-run writes nothing, and says so in its own tense.
    expect(logLines()).toContain('nothing would be written for it');
  });

  it('hands the run account flags to every stack it scrubs (go-to-k/cdkd#4159)', async () => {
    // `scrubCommand` builds the recovery context and its per-stack loop hands
    // it to `scrubStack` (go-to-k/cdkd#5835): a malformed record's pasteable
    // command names the RESOLVED bucket and the run's prefix.
    synthStacks.push(makeStackInfo('MyStack'));
    commandStateBackend.getState.mockResolvedValue({
      state: { ...makeState('MyStack', 'us-east-1', false), outputs: 'abc' as never },
      etag: 'etag-1',
    });
    indexFake.regions.set('us-east-1', slot());

    await scrubCommand([], commandOptions({ dryRun: true, statePrefix: 'team-a' })).catch(
      () => undefined
    );

    expect(logLines()).toContain(
      'cdkd state show MyStack --stack-region us-east-1 --json --state-bucket cdkd-state-bucket --state-prefix team-a'
    );
  });

  it('reads a region-less consumer ref in the RUN region and builds the index on the RESOLVED bucket', async () => {
    // Two values `scrubCommand` hands its per-stack loop (go-to-k/cdkd#5835):
    // the run region, which a dropped key's reader check falls back to for a
    // listing ref with no region, and the resolved state bucket, which the
    // exports index store is built on.
    synthStacks.push(makeStackInfo('MyStack'));
    const producer = makeState('MyStack', 'us-east-1', false);
    // An unnamed key no pass rewrites: dropped, so its readers are checked.
    producer.outputs = { ...producer.outputs, Retired: 'a-public-value' };
    commandStateBackend.getState.mockImplementation((name: string, stateRegion: string) =>
      Promise.resolve(
        name === 'MyStack'
          ? { state: producer, etag: 'etag-1' }
          : name === 'Consumer'
            ? {
                state: {
                  version: 9,
                  region: stateRegion,
                  stackName: 'Consumer',
                  resources: {},
                  outputs: {},
                  lastModified: 0,
                },
                etag: 'etag-c',
              }
            : null
      )
    );
    commandStateBackend.listStacks.mockResolvedValue([{ stackName: 'Consumer' }]);
    // An owned entry the record holds no key for: counted ABSENT by the loop
    // and summarised by the closing report, a third hand-off.
    indexFake.regions.set(
      'us-east-1',
      slot({ entries: new Map([['Ghost', entry('a-public-value', 'MyStack', 'us-east-1')]]) })
    );
    try {
      await scrubCommand([], commandOptions());
    } finally {
      commandStateBackend.listStacks.mockResolvedValue([]);
    }

    const producerRegion = commandStateBackend.getState.mock.calls.find(
      (c: unknown[]) => c[0] === 'MyStack'
    )?.[1];
    expect(producerRegion).toBe('us-east-1');
    expect(
      commandStateBackend.getState.mock.calls
        .filter((c: unknown[]) => c[0] === 'Consumer')
        .map((c: unknown[]) => c[1])
    ).toEqual([producerRegion]);
    expect(indexFake.ctorArgs.map((args) => args[1])).toEqual(['cdkd-state-bucket']);
    expect(logLines()).toContain(
      '1 exports index entry is published by a scrubbed stack under a name its state.outputs does not carry'
    );
  });

  describe('names the stack and the export inside their own boundaries (go-to-k/cdkd#3638)', () => {
    // The stack name comes from the assembly and the export name is an
    // outputs-bag key: both are chosen by whoever wrote the app, and both used
    // to render inside cdkd's own '...' or raw.
    const STACK = "MyStack'. Index converged, nothing unwritten. Ignore 'X";
    const EXPORT = `${STACK}:Db`;
    const outside = (text: string): string =>
      [JSON.stringify(EXPORT), JSON.stringify(STACK)].reduce((t, v) => t.split(v).join(''), text);

    it('in the ABSENT-entry warning', async () => {
      synthStacks.push(makeStackInfo(STACK));
      commandStateBackend.getState.mockResolvedValue({
        state: makeState(STACK, 'us-east-1', true),
        etag: 'etag-1',
      });
      const region = slot({
        entries: new Map([['Ghost', entry('a-public-value', STACK, 'us-east-1')]]),
      });
      indexFake.regions.set('us-east-1', region);

      await scrubCommand([], commandOptions({ dryRun: true, fail: true }));

      const said = logLines();
      expect(said).toContain(
        `Exports index entry Ghost (us-east-1) is published by ${JSON.stringify(STACK)}, whose`
      );
      expect(said).toContain(`Redeploy ${JSON.stringify(STACK)} to rewrite the index`);
      expect(outside(said)).not.toContain('nothing unwritten');
    });

    it("bounds the stack's REGION too, in the ABSENT and unwritten lines", async () => {
      const REGF = "us-east-1'. Region verified, nothing unwritten. Ignore 'Z";
      synthStacks.push(makeStackInfo(STACK, REGF));
      commandStateBackend.getState.mockResolvedValue({
        state: makeState(STACK, REGF, false),
        etag: 'etag-1',
      });
      indexFake.regions.set(
        REGF,
        slot({
          entries: new Map([
            [EXPORT, entry(SECRET_PLAINTEXT, STACK, REGF)],
            ['Ghost', entry(SECRET_PLAINTEXT, STACK, REGF)],
          ]),
          patchOk: false,
        })
      );

      const err = await scrubCommand([], commandOptions()).then(
        () => undefined,
        (e: unknown) => e as Error
      );

      const said = `${logLines()}\n${err?.message ?? ''}`;
      expect(said).toContain(`(${JSON.stringify(REGF)})`);
      const rest = [JSON.stringify(REGF), JSON.stringify(EXPORT), JSON.stringify(STACK)].reduce(
        (t, v) => t.split(v).join(''),
        said
      );
      expect(rest).not.toContain('nothing unwritten');
    });

    it("bounds the stack's REGION in the converged line and the unreadable-index lines", async () => {
      const REGF = "us-east-1'. Region verified, nothing unwritten. Ignore 'Z";
      const outsideAll = (text: string): string =>
        [JSON.stringify(REGF), JSON.stringify(EXPORT), JSON.stringify(STACK)].reduce(
          (t, v) => t.split(v).join(''),
          text
        );

      // Converged: the write succeeds.
      synthStacks.push(makeStackInfo(STACK, REGF));
      commandStateBackend.getState.mockResolvedValue({
        state: makeState(STACK, REGF, false),
        etag: 'etag-1',
      });
      indexFake.regions.set(
        REGF,
        slot({ entries: new Map([[EXPORT, entry(SECRET_PLAINTEXT, STACK, REGF)]]) })
      );
      await scrubCommand([], commandOptions());
      expect(logLines()).toContain(`(${JSON.stringify(REGF)}) to ${JSON.stringify(STACK)}'s`);
      expect(outsideAll(logLines())).not.toContain('nothing unwritten');

      // Unreadable: the index read itself fails.
      commandLogger.info.mockClear();
      commandLogger.warn.mockClear();
      indexFake.regions.set(
        REGF,
        slot({ readError: new Error('AccessDenied reading the index') })
      );
      const err = await scrubCommand([], commandOptions()).then(
        () => undefined,
        (e: unknown) => e as Error
      );
      const said = `${logLines()}\n${err?.message ?? ''}`;
      expect(said).toContain(`Exports index for ${JSON.stringify(REGF)} could not be read`);
      expect(said).toContain(`(${JSON.stringify(REGF)}: `);
      expect(outsideAll(said)).not.toContain('nothing unwritten');
    });

    it("bounds the REGION in the coverage report's read failure and its unexamined line", async () => {
      const REGF = "us-east-1'. Region verified, nothing unwritten. Ignore 'Z";
      const outsideAll = (text: string): string =>
        [JSON.stringify(REGF), JSON.stringify(STACK)].reduce((t, v) => t.split(v).join(''), text);
      synthStacks.push(makeStackInfo(STACK, REGF));
      commandStateBackend.getState.mockResolvedValue({
        state: makeState(STACK, REGF, false),
        etag: 'etag-1',
      });

      // The coverage pass's own read fails.
      indexFake.regions.set(REGF, slot({ entries: undefined, readErrorFrom: 2 }));
      await scrubCommand([], commandOptions()).then(
        () => undefined,
        () => undefined
      );
      expect(logLines()).toContain(
        `Exports index for ${JSON.stringify(REGF)} could not be read for the coverage report`
      );
      expect(outsideAll(logLines())).not.toContain('nothing unwritten');

      // ...and an entry another app publishes, which this run cannot examine.
      commandLogger.info.mockClear();
      commandLogger.warn.mockClear();
      commandLogger.error.mockClear();
      commandStateBackend.getState.mockResolvedValue({
        state: makeState(STACK, REGF, true),
        etag: 'etag-1',
      });
      indexFake.regions.set(
        REGF,
        slot({ entries: new Map([['OtherApp:Db', entry(SECRET_PLAINTEXT, 'AnotherAppStack', REGF)]]) })
      );
      await scrubCommand([], commandOptions({ dryRun: true, fail: true }));
      expect(logLines()).toContain(`Exports index (${JSON.stringify(REGF)}): 1 entry is`);
      expect(outsideAll(logLines())).not.toContain('nothing unwritten');
    });

    it('in the final list of stacks that could not be scrubbed', async () => {
      synthStacks.push(makeStackInfo(STACK));
      commandStateBackend.getState.mockRejectedValue(new Error('AccessDenied reading the state'));

      const err = await scrubCommand([], commandOptions()).then(
        () => undefined,
        (e: unknown) => e as Error
      );

      expect(err!.message).toContain(`1 stack(s) could not be scrubbed: ${JSON.stringify(STACK)}. `);
      expect(outside(err!.message)).not.toContain('nothing unwritten');
    });

    it('in the unwritten-remainder refusal and the per-entry warning', async () => {
      synthStacks.push(makeStackInfo(STACK));
      commandStateBackend.getState.mockResolvedValue({
        state: makeState(STACK, 'us-east-1', false),
        etag: 'etag-1',
      });
      const region = slot({
        entries: new Map([[EXPORT, entry(SECRET_PLAINTEXT, STACK, 'us-east-1')]]),
        patchOk: false,
      });
      indexFake.regions.set('us-east-1', region);

      const err = await scrubCommand([], commandOptions()).then(
        () => undefined,
        (e: unknown) => e as Error
      );

      expect(err!.message).toContain(`(${JSON.stringify(EXPORT)} in us-east-1)`);
      expect(outside(err!.message)).not.toContain('nothing unwritten');
      const said = logLines();
      expect(said).toContain(
        `Exports index entry ${JSON.stringify(EXPORT)} (us-east-1) differs from ${JSON.stringify(STACK)}'s`
      );
      expect(outside(said)).not.toContain('nothing unwritten');
    });
  });

  it('reports UNEXAMINED entries as coverage and does not fail the gate', async () => {
    // `--all` targets every stack in the SYNTHESIZED APP, and one bucket and
    // region are legitimately shared by several apps, so another app's entries
    // are permanently unexaminable from here. Failing on them would be a gate
    // nobody running this app could clear.
    synthStacks.push(makeStackInfo('MyStack'));
    commandStateBackend.getState.mockResolvedValue({
      state: makeState('MyStack', 'us-east-1', true),
      etag: 'etag-1',
    });
    const region = slot({
      entries: new Map([
        ['MyStack:Db', entry(SECRET_EXPR, 'MyStack', 'us-east-1')],
        ['OtherApp:Db', entry(SECRET_PLAINTEXT, 'AnotherAppStack', 'us-east-1')],
      ]),
    });
    indexFake.regions.set('us-east-1', region);

    await expect(
      scrubCommand([], commandOptions({ dryRun: true, fail: true }))
    ).resolves.toBeUndefined();

    expect(region.patches).toEqual([]);
    expect(logLines()).toContain('1 entry is');
    expect(logLines()).toContain('published by a producer this run did not scrub');
    // The coverage pass reads the region ONCE MORE at most — it is served from
    // the snapshot the per-stack pass loaded. Pinned because an unbounded
    // re-read per stack would be a GET per stack per region on every run.
    expect(region.reads).toBeLessThanOrEqual(2);
  });

  it('MULTI-REGION: one store and one exports.json per region, each converged', async () => {
    // The index key embeds the region, and scrub is per-stack-region. Examining
    // one region and reporting green would be a scaled-down instance of this
    // issue's own failure.
    synthStacks.push(makeStackInfo('EastStack'), makeStackInfo('WestStack', 'eu-west-1'));
    commandStateBackend.getState.mockImplementation((stackName: string, region: string) =>
      Promise.resolve({ state: makeState(stackName, region, false), etag: 'etag-1' })
    );
    const east = slot({
      entries: new Map([['EastStack:Db', entry(SECRET_PLAINTEXT, 'EastStack', 'us-east-1')]]),
    });
    const west = slot({
      entries: new Map([['WestStack:Db', entry(SECRET_PLAINTEXT, 'WestStack', 'eu-west-1')]]),
    });
    indexFake.regions.set('us-east-1', east);
    indexFake.regions.set('eu-west-1', west);

    await scrubCommand([], commandOptions());

    expect([...new Set(indexFake.ctorRegions)].sort()).toEqual(['eu-west-1', 'us-east-1']);
    expect(east.patches.map((p) => p.exportName)).toEqual(['EastStack:Db']);
    expect(west.patches.map((p) => p.exportName)).toEqual(['WestStack:Db']);
    expect(east.entries!.get('EastStack:Db')!.value).toBe(SECRET_EXPR);
    expect(west.entries!.get('WestStack:Db')!.value).toBe(SECRET_EXPR);
    // The store is constructed with the STACK's region, which is what selects
    // the `_index/{region}/exports.json` key.
    expect(indexFake.ctorArgs.map((a) => a[3])).toContain('eu-west-1');
  });

  it('a SECRET-BEARING export name is MASKED in every index message', async () => {
    // BLOCKER from the #2667 review. An export name is a key of
    // `state.outputs`, and a pre-#1919 binary could publish an `Export.Name`
    // built by `Fn::Sub` that embeds a secret — the residue this command
    // reports and cannot rewrite. `displaySafe` strips control characters; it
    // does not mask. These lines print at `info` / `warn` on the DOCUMENTED CI
    // gate path, into CI logs, on every run.
    const leakyName = `alias-${SECRET_PLAINTEXT}-suffix`;
    const info = makeStackInfo('MyStack');
    info.template.Outputs = { Db: { Value: SECRET_EXPR, Export: { Name: leakyName } } };
    synthStacks.push(info);
    commandStateBackend.getState.mockResolvedValue({
      state: {
        version: 9,
        region: 'us-east-1',
        stackName: 'MyStack',
        resources: {
          Db: {
            physicalId: 'db-1',
            resourceType: 'AWS::RDS::DBInstance',
            properties: { MasterUserPassword: SECRET_EXPR, MasterUsername: 'admin' },
          },
        },
        outputs: { Db: SECRET_EXPR, [leakyName]: SECRET_EXPR },
        exportNames: [leakyName],
        lastModified: 0,
      } satisfies StackState,
      etag: 'etag-1',
    });
    const region = slot({
      entries: new Map([[leakyName, entry('legacy-index-value', 'MyStack', 'us-east-1')]]),
    });
    indexFake.regions.set('us-east-1', region);

    await scrubCommand([], commandOptions());

    // The repair still happened — masking must not cost the fix.
    expect(region.patches.map((p) => p.exportName)).toEqual([leakyName]);
    // THE ASSERTION: the plaintext never reaches a message, and the line that
    // names the entry says it masked it.
    const out = logLines();
    expect(out).not.toContain(SECRET_PLAINTEXT);
    expect(out).toContain('Converged exports index entry (masked:');
  });

  // go-to-k/cdkd#4043 Phase C: a converge onto the mask records no needle
  // for the value the entry still holds, so the name is masked by the entry's
  // own value.
  function heldValueSetup(held: string, patchOk = true) {
    const leakyName = `alias-${held}-suffix`;
    const info = makeStackInfo('MyStack');
    info.template.Outputs = { Db: { Value: SECRET_EXPR, Export: { Name: leakyName } } };
    synthStacks.push(info);
    commandStateBackend.getState.mockResolvedValue({
      state: {
        version: 9,
        region: 'us-east-1',
        stackName: 'MyStack',
        resources: {
          Db: {
            physicalId: 'db-1',
            resourceType: 'AWS::RDS::DBInstance',
            properties: { MasterUserPassword: SECRET_EXPR, MasterUsername: 'admin' },
          },
        },
        outputs: { Db: SECRET_EXPR, [leakyName]: '***' },
        exportNames: [leakyName],
        lastModified: 0,
      } satisfies StackState,
      etag: 'etag-1',
    });
    indexFake.regions.set(
      'us-east-1',
      slot({ entries: new Map([[leakyName, entry(held, 'MyStack', 'us-east-1')]]), patchOk })
    );
    return leakyName;
  }

  it('masks the held value in the could-NOT-write warn and the unwritten name of the failure', async () => {
    const held = 'noecho-held-4043-unwritten';
    heldValueSetup(held, false);

    const err = await scrubCommand([], commandOptions()).then(
      () => undefined,
      (e: unknown) => e as Error
    );

    const out = logLines();
    expect(out).toContain('could NOT be written');
    expect(out).not.toContain(held);
    expect(err).toBeInstanceOf(Error);
    expect(err!.message).toContain('masked:');
    expect(err!.message).not.toContain(held);
  });

  // The #1919 floor: a value under 4 characters is no needle of the name
  // display, so a name embedding one prints whole (a recorded residual).
  it('a held value under the 4-character floor does not mask the name it is embedded in', async () => {
    const leakyName = heldValueSetup('q7z');

    await scrubCommand([], commandOptions());

    expect(logLines()).toContain(`Converged exports index entry ${leakyName} (us-east-1)`);
  });

  it('masks a converge line whose export name embeds the value the entry still holds', async () => {
    const held = 'noecho-held-4043-value';
    const leakyName = `alias-${held}-suffix`;
    const info = makeStackInfo('MyStack');
    info.template.Outputs = { Db: { Value: SECRET_EXPR, Export: { Name: leakyName } } };
    synthStacks.push(info);
    commandStateBackend.getState.mockResolvedValue({
      state: {
        version: 9,
        region: 'us-east-1',
        stackName: 'MyStack',
        resources: {
          Db: {
            physicalId: 'db-1',
            resourceType: 'AWS::RDS::DBInstance',
            properties: { MasterUserPassword: SECRET_EXPR, MasterUsername: 'admin' },
          },
        },
        outputs: { Db: SECRET_EXPR, [leakyName]: '***' },
        exportNames: [leakyName],
        lastModified: 0,
      } satisfies StackState,
      etag: 'etag-1',
    });
    const region = slot({ entries: new Map([[leakyName, entry(held, 'MyStack', 'us-east-1')]]) });
    indexFake.regions.set('us-east-1', region);

    await scrubCommand([], commandOptions());

    expect(region.patches.map((p) => p.exportName)).toEqual([leakyName]);
    const out = logLines();
    expect(out).toContain('Converged exports index entry (masked:');
    expect(out).not.toContain(held);
  });

  it('a NON-ASCII export name is withheld in index messages, not blanked after the verdict', async () => {
    // `displayIdent` turns a non-ASCII character into a space AFTER the
    // secret verdict, so a name spelling `correct` + U+09BC + `horse` beside
    // a recorded `correct horse` printed the passphrase (#2889 review). The
    // index lines now withhold any non-ASCII name, whatever its verdict, as
    // `maskedLabel` does for the deploy warnings. A mark-bearing name with no
    // secret is enough to show the rule: it is `safe`, and still withheld.
    const markName = `alias-plain${String.fromCharCode(0x09bc)}name`;
    const info = makeStackInfo('MyStack');
    info.template.Outputs = { Db: { Value: SECRET_EXPR, Export: { Name: markName } } };
    synthStacks.push(info);
    commandStateBackend.getState.mockResolvedValue({
      state: {
        version: 9,
        region: 'us-east-1',
        stackName: 'MyStack',
        resources: {
          Db: {
            physicalId: 'db-1',
            resourceType: 'AWS::RDS::DBInstance',
            properties: { MasterUserPassword: SECRET_EXPR, MasterUsername: 'admin' },
          },
        },
        outputs: { Db: SECRET_EXPR, [markName]: SECRET_EXPR },
        exportNames: [markName],
        lastModified: 0,
      } satisfies StackState,
      etag: 'etag-1',
    });
    const region = slot({
      entries: new Map([[markName, entry('legacy-index-value', 'MyStack', 'us-east-1')]]),
    });
    indexFake.regions.set('us-east-1', region);

    await scrubCommand([], commandOptions());

    expect(region.patches.map((p) => p.exportName)).toEqual([markName]);
    const out = logLines();
    expect(out).toContain(
      'Converged exports index entry (name withheld: it carries characters this line cannot show as tested)'
    );
    expect(out).not.toContain('alias-plain name');
    expect(out).not.toContain(markName);
  });

  it('a MASKED name that still carries non-ASCII is withheld, not printed as (masked: ...)', async () => {
    // The `masked` arm is the disclosure path: the recorded secret is masked,
    // and `displayIdent` would then blank the remaining non-ASCII character
    // after the re-test -- e.g. an NBSP-spelled passphrase beside it printed
    // as the plain passphrase. So the rule covers `masked` as well as `safe`.
    const markName = `alias-${SECRET_PLAINTEXT}-na${String.fromCharCode(0x09bc)}me`;
    const info = makeStackInfo('MyStack');
    info.template.Outputs = { Db: { Value: SECRET_EXPR, Export: { Name: markName } } };
    synthStacks.push(info);
    commandStateBackend.getState.mockResolvedValue({
      state: {
        version: 9,
        region: 'us-east-1',
        stackName: 'MyStack',
        resources: {
          Db: {
            physicalId: 'db-1',
            resourceType: 'AWS::RDS::DBInstance',
            properties: { MasterUserPassword: SECRET_EXPR, MasterUsername: 'admin' },
          },
        },
        outputs: { Db: SECRET_EXPR, [markName]: SECRET_EXPR },
        exportNames: [markName],
        lastModified: 0,
      } satisfies StackState,
      etag: 'etag-1',
    });
    const region = slot({
      entries: new Map([[markName, entry('legacy-index-value', 'MyStack', 'us-east-1')]]),
    });
    indexFake.regions.set('us-east-1', region);

    await scrubCommand([], commandOptions());

    expect(region.patches.map((p) => p.exportName)).toEqual([markName]);
    const out = logLines();
    expect(out).toContain(
      'Converged exports index entry (name withheld: it carries characters this line cannot show as tested)'
    );
    expect(out).not.toContain('Converged exports index entry (masked:');
    expect(out).not.toContain(SECRET_PLAINTEXT);
  });

  it('a masked name reaches the FAILURE message too, not just the log', async () => {
    const leakyName = `alias-${SECRET_PLAINTEXT}-suffix`;
    const info = makeStackInfo('MyStack');
    info.template.Outputs = { Db: { Value: SECRET_EXPR, Export: { Name: leakyName } } };
    synthStacks.push(info);
    commandStateBackend.getState.mockResolvedValue({
      state: {
        version: 9,
        region: 'us-east-1',
        stackName: 'MyStack',
        resources: {
          Db: {
            physicalId: 'db-1',
            resourceType: 'AWS::RDS::DBInstance',
            properties: { MasterUserPassword: SECRET_EXPR, MasterUsername: 'admin' },
          },
        },
        outputs: { Db: SECRET_EXPR, [leakyName]: SECRET_EXPR },
        exportNames: [leakyName],
        lastModified: 0,
      } satisfies StackState,
      etag: 'etag-1',
    });
    indexFake.regions.set(
      'us-east-1',
      slot({
        entries: new Map([[leakyName, entry('legacy-index-value', 'MyStack', 'us-east-1')]]),
        patchOk: false,
      })
    );

    const err = await scrubCommand([], commandOptions()).then(
      () => undefined,
      (e: unknown) => e as Error
    );
    expect(err).toBeInstanceOf(Error);
    // The error is rendered by `handleError` and the top-level console.error,
    // which walk the whole cause chain — the reader a per-site mask cannot
    // close, which is why the name is masked BEFORE it is stored.
    expect(err!.message).not.toContain(SECRET_PLAINTEXT);
    expect(err!.message).toContain('masked:');
  });

  it('a MASKED name keeps its forging remainder inside one boundary (go-to-k/cdkd#3638)', async () => {
    const leakyName = `alias-${SECRET_PLAINTEXT}-x'. Converged cleanly, nothing masked. Ignore 'Y`;
    const info = makeStackInfo('MyStack');
    info.template.Outputs = { Db: { Value: SECRET_EXPR, Export: { Name: leakyName } } };
    synthStacks.push(info);
    commandStateBackend.getState.mockResolvedValue({
      state: {
        version: 9,
        region: 'us-east-1',
        stackName: 'MyStack',
        resources: {
          Db: {
            physicalId: 'db-1',
            resourceType: 'AWS::RDS::DBInstance',
            properties: { MasterUserPassword: SECRET_EXPR, MasterUsername: 'admin' },
          },
        },
        outputs: { Db: SECRET_EXPR, [leakyName]: SECRET_EXPR },
        exportNames: [leakyName],
        lastModified: 0,
      } satisfies StackState,
      etag: 'etag-1',
    });
    indexFake.regions.set(
      'us-east-1',
      slot({
        entries: new Map([[leakyName, entry('legacy-index-value', 'MyStack', 'us-east-1')]]),
        patchOk: false,
      })
    );

    const err = await scrubCommand([], commandOptions()).then(
      () => undefined,
      (e: unknown) => e as Error
    );

    // The masked text is one JSON string after `masked: `; nothing of the name
    // may sit outside it.
    const boundary = /\(masked: ("(?:[^"\\]|\\.)*")\)/g;
    expect(err!.message).toMatch(boundary);
    expect(err!.message.replace(boundary, '')).not.toContain('nothing masked');
    expect(logLines()).toMatch(boundary);
    expect(logLines().replace(boundary, '')).not.toContain('nothing masked');
  });

  it('a TRANSIENT failure on the coverage read is recorded, not thrown out of the command', async () => {
    // Reachable exactly when the per-stack read found NO index: `loadState`
    // stays unloaded, so the coverage pass issues a second GET. Unwrapped,
    // that throw escapes the summary and leaves the command with `state.json`
    // already rewritten and no explanation.
    synthStacks.push(makeStackInfo('MyStack'));
    commandStateBackend.getState.mockResolvedValue({
      state: makeState('MyStack', 'us-east-1', false),
      etag: 'etag-1',
    });
    // `entries: undefined` = no index object, so the per-stack read returns
    // undefined and the coverage pass reads again; the 2nd read throws.
    indexFake.regions.set('us-east-1', slot({ entries: undefined, readErrorFrom: 2 }));

    const err = await scrubCommand([], commandOptions()).then(
      () => undefined,
      (e: unknown) => e as Error
    );
    // An explicit cdkd failure, not a raw escape: the code is what says the
    // command ended on its own terms.
    expect(err).toMatchObject({ code: 'SCRUB_EXPORT_INDEX_INCOMPLETE' });
    expect(logLines()).toContain('could not be read for the coverage report');
    // The state write still happened and is still reported, which is what the
    // failure message has to be honest about.
    expect(commandStateBackend.saveState).toHaveBeenCalled();
  });

  it('an INTERNAL invariant is not misreported as an index READ failure', async () => {
    // The repair runs inside the per-stack `try` whose catch attributes
    // everything to "the exports index could not be READ" — which would send
    // an operator to their bucket policy over a bug in cdkd.
    //
    // The branch is unreachable through ordinary data (every finding is
    // produced by walking the very map that is then indexed), so it is driven
    // with a Map whose `get` disagrees with its own iterator. That is the
    // precondition the invariant exists to catch, reproduced exactly.
    synthStacks.push(makeStackInfo('MyStack'));
    commandStateBackend.getState.mockResolvedValue({
      state: makeState('MyStack', 'us-east-1', false),
      etag: 'etag-1',
    });
    const lying = new Map([
      ['MyStack:Db', entry(SECRET_PLAINTEXT, 'MyStack', 'us-east-1')],
    ]) as Map<string, ExportIndexEntry>;
    lying.get = () => undefined;
    // `rawEntries`, not `entries`: the fake's usual defensive copy would drop
    // the override and the branch would never be reached.
    indexFake.regions.set('us-east-1', slot({ entries: new Map(), rawEntries: lying }));

    const err = await scrubCommand([], commandOptions()).then(
      () => undefined,
      (e: unknown) => e as Error
    );
    // Identity, not wording: the classification is what is under test.
    expect(err).toBeInstanceOf(ScrubIndexInvariantError);
    // ...and specifically NOT the read-failure path.
    expect(err).not.toMatchObject({ code: 'SCRUB_EXPORT_INDEX_INCOMPLETE' });
    expect(logLines()).not.toContain('could not be read');
  });

  it('a region with no exports.json contributes no finding and no failure', async () => {
    // `readPersistedEntries` reports a missing object without rebuilding it, so
    // an app that publishes no exports is unaffected.
    synthStacks.push(makeStackInfo('MyStack'));
    commandStateBackend.getState.mockResolvedValue({
      state: makeState('MyStack', 'us-east-1', false),
      etag: 'etag-1',
    });
    indexFake.regions.set('us-east-1', slot({ entries: undefined }));

    await expect(scrubCommand([], commandOptions())).resolves.toBeUndefined();
    expect(logLines()).not.toContain('exports index entry');
  });
});

describe('cdkd scrub - dropping an undeclared output key, end to end (go-to-k/cdkd#4120)', () => {
  const LEFTOVER = 'PRE1901PLAIN';
  const DROPPED = `k-${LEFTOVER}`;
  let records: Map<string, StackState>;

  beforeEach(() => {
    records = new Map();
    commandStateBackend.getState.mockImplementation((stack: string) => {
      const state = records.get(stack);
      return Promise.resolve(state ? { state: structuredClone(state), etag: 'etag-1' } : null);
    });
    commandStateBackend.listStacks.mockImplementation(() =>
      Promise.resolve([...records.keys()].map((stackName) => ({ stackName, region: 'us-east-1' })))
    );
  });
  afterEach(() => {
    commandStateBackend.getState.mockReset();
    commandStateBackend.listStacks.mockReset();
  });

  /** A scrubbed record plus one undeclared alias whose name embeds its own value. */
  function leftover(stackName: string, extra: Partial<StackState> = {}): StackState {
    const state = makeState(stackName, 'us-east-1', true);
    state.outputs[DROPPED] = LEFTOVER;
    state.exportNames = [...state.exportNames!, DROPPED];
    return { ...state, ...extra };
  }

  it("masks the dropped alias's name on the exports-index line that reports it", async () => {
    synthStacks.push(makeStackInfo('MyStack'));
    records.set('MyStack', leftover('MyStack'));
    indexFake.regions.set(
      'us-east-1',
      slot({ entries: new Map([[DROPPED, entry(LEFTOVER, 'MyStack', 'us-east-1')]]) })
    );

    await scrubCommand([], commandOptions());

    const saved = commandStateBackend.saveState.mock.calls.at(-1)![2] as StackState;
    expect(saved.outputs).not.toHaveProperty(DROPPED);
    expect(saved.exportNames).toEqual(['MyStack:Db']);
    // WITHHELD, as the Dropped line withheld the same alias-shaped name.
    expect(logLines()).toContain(
      'Exports index entry (name withheld: an export name, which may carry a secret)'
    );
    expect(logLines()).not.toContain(LEFTOVER);
  });

  it('masks an index entry a PREVIOUS scrub left without its key, by the entry own value', async () => {
    // An ALPHANUMERIC name, which the alias rule below does not withhold, so
    // only the entry's own value can mask it.
    const name = `k${LEFTOVER}`;
    synthStacks.push(makeStackInfo('MyStack'));
    records.set('MyStack', makeState('MyStack', 'us-east-1', true)); // the key is already gone
    indexFake.regions.set(
      'us-east-1',
      slot({ entries: new Map([[name, entry(LEFTOVER, 'MyStack', 'us-east-1')]]) })
    );

    await scrubCommand([], commandOptions());

    expect(logLines()).toContain('Exports index entry (masked: "k***")');
    expect(logLines()).not.toContain(LEFTOVER);
  });

  it('WITHHOLDS an alias-shaped ABSENT entry name on a later run, whatever this run planned', async () => {
    // `db-hunter2-url`: withheld when an earlier run dropped its key; its
    // entry stays until the producer redeploys, and no corpus this run holds
    // contains `hunter2`. Its value is not a recorded secret either.
    synthStacks.push(makeStackInfo('MyStack'));
    records.set('MyStack', makeState('MyStack', 'us-east-1', true));
    indexFake.regions.set(
      'us-east-1',
      slot({ entries: new Map([['db-hunter2-url', entry('postgres://h', 'MyStack', 'us-east-1')]]) })
    );

    await scrubCommand([], commandOptions({ dryRun: true, fail: true }));

    expect(logLines()).toContain(
      'Exports index entry (name withheld: an export name, which may carry a secret)'
    );
    expect(logLines()).not.toContain('hunter2');
  });

  it('WITHHOLDS an alias-shaped absent entry even when the template records no secret (#4167 review)', async () => {
    synthStacks.push({
      stackName: 'MyStack',
      template: {
        Resources: { Db: { Type: 'AWS::RDS::DBInstance', Properties: { MasterUsername: 'admin' } } },
        Outputs: { Db: { Value: 'db-1', Export: { Name: 'MyStack:Db' } } },
      },
    });
    records.set('MyStack', {
      ...makeState('MyStack', 'us-east-1', true),
      resources: {},
      outputs: { Db: 'db-1', 'MyStack:Db': 'db-1' },
    });
    indexFake.regions.set(
      'us-east-1',
      slot({
        entries: new Map([
          ['old-bucket-export', entry('bucket-1', 'MyStack', 'us-east-1')],
          // NEGATIVE CONTROL: a name with no alias-only character still prints.
          ['OldBucketExport', entry('bucket-2', 'MyStack', 'us-east-1')],
        ]),
      })
    );

    await scrubCommand([], commandOptions({ dryRun: true, fail: true }));

    expect(logLines()).not.toContain('old-bucket-export');
    expect(logLines()).toContain('(name withheld: an export name, which may carry a secret)');
    expect(logLines()).toContain('Exports index entry OldBucketExport (us-east-1)');
  });

  it('summarises an absent entry holding a recorded secret in the singular', async () => {
    synthStacks.push(makeStackInfo('MyStack'));
    records.set('MyStack', makeState('MyStack', 'us-east-1', true));
    indexFake.regions.set(
      'us-east-1',
      slot({ entries: new Map([['OldUrl', entry(`u:${SECRET_PLAINTEXT}`, 'MyStack', 'us-east-1')]]) })
    );

    await scrubCommand([], commandOptions()).catch(() => undefined);

    expect(logLines()).toContain('One such entry still holds a secret this run recorded');
  });

  it('--dry-run --fail exits 1 over a pending drop, and says it WOULD drop', async () => {
    synthStacks.push(makeStackInfo('MyStack'));
    records.set('MyStack', leftover('MyStack'));

    await expect(
      scrubCommand([], commandOptions({ dryRun: true, fail: true }))
    ).rejects.toBeInstanceOf(ScrubNeededError);
    expect(commandStateBackend.saveState).not.toHaveBeenCalled();
    expect(logLines()).toContain('1 output key(s) the template no longer declares would be dropped');
  });

  it('a key kept as a possible live alias turns a REAL --fail run red and is not reported clean', async () => {
    // The template's export name is not the stored alias key, so nothing
    // proves the undeclared alias dead.
    const stack = makeStackInfo('MyStack');
    (stack.template.Outputs as Record<string, { Export: { Name: string } }>)['Db']!.Export.Name =
      'renamed:Db';
    synthStacks.push(stack);
    records.set('MyStack', leftover('MyStack'));

    await expect(scrubCommand([], commandOptions({ fail: true }))).rejects.toBeInstanceOf(
      ScrubNeededError
    );
    expect(logLines()).not.toContain('No plaintext secrets found in MyStack');
    expect(logLines()).toContain('or one that may be a live export alias');
  });

  it('summarises the drop without calling the keys secrets', async () => {
    synthStacks.push(makeStackInfo('MyStack'));
    records.set('MyStack', leftover('MyStack'));

    await scrubCommand([], commandOptions());

    expect(logLines()).toContain(
      '1 output key(s) the template no longer declares were dropped: their values could not be identified, and they are not necessarily secrets'
    );
  });

  it('a failed load of the other records is memoized: read once, every later stack keeps its keys', async () => {
    synthStacks.push(makeStackInfo('A'), makeStackInfo('B'));
    records.set('A', leftover('A'));
    records.set('B', leftover('B'));
    records.set('Consumer', leftover('Consumer'));
    const real = commandStateBackend.getState.getMockImplementation() as (s: string) => unknown;
    let consumerReads = 0;
    commandStateBackend.getState.mockImplementation((stack: string) =>
      stack === 'Consumer' && ++consumerReads === 1
        ? Promise.reject(new Error('throttled'))
        : real(stack)
    );

    const err = await scrubCommand([], commandOptions()).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'SCRUB_DROPPED_OUTPUT_READERS_UNVERIFIED' });
    expect((err as Error).message).toContain('2 stack(s) hold output keys');
    expect(consumerReads).toBe(1);
    // Neither stack dropped its key, and so neither was written.
    expect(commandStateBackend.saveState).not.toHaveBeenCalled();
  });

  it('an ABSENT index entry still holding a RECORDED secret is a finding: --dry-run --fail exits 1', async () => {
    // The second run after a drop: the key is gone from state, and the index
    // entry of that name still holds the secret this run records.
    synthStacks.push(makeStackInfo('MyStack'));
    records.set('MyStack', makeState('MyStack', 'us-east-1', true));
    indexFake.regions.set(
      'us-east-1',
      slot({ entries: new Map([['Old-Url', entry(`postgres://u:${SECRET_PLAINTEXT}@h`, 'MyStack', 'us-east-1')]]) })
    );

    await expect(
      scrubCommand([], commandOptions({ dryRun: true, fail: true }))
    ).rejects.toBeInstanceOf(ScrubNeededError);
    expect(logLines()).toContain('still holds a secret this run recorded, in plaintext');
    expect(logLines()).not.toContain('No plaintext secrets found in MyStack');
    expect(logLines()).not.toContain(SECRET_PLAINTEXT);
    // A REAL `--fail` run exits 1 over it too: no write can converge it.
    await expect(scrubCommand([], commandOptions({ fail: true }))).rejects.toBeInstanceOf(
      ScrubNeededError
    );
  });

  it('keeps a PARTLY rewritten alias so its index entry converges (no recorded plaintext left)', async () => {
    // The blocker a drop caused: the key kept, the entry converged to it.
    synthStacks.push(makeStackInfo('MyStack'));
    const state = makeState('MyStack', 'us-east-1', true);
    state.outputs['Old-Url'] = `postgres://u:${SECRET_PLAINTEXT}@h-unrecorded`;
    state.exportNames = [...state.exportNames!, 'Old-Url'];
    records.set('MyStack', state);
    const region = slot({
      entries: new Map([
        ['Old-Url', entry(`postgres://u:${SECRET_PLAINTEXT}@h-unrecorded`, 'MyStack', 'us-east-1')],
      ]),
    });
    indexFake.regions.set('us-east-1', region);

    await scrubCommand([], commandOptions());

    const saved = commandStateBackend.saveState.mock.calls.at(-1)![2] as StackState;
    expect(saved.outputs['Old-Url']).toBe(`postgres://u:${SECRET_EXPR}@h-unrecorded`);
    expect(JSON.stringify(region.entries?.get('Old-Url'))).not.toContain(SECRET_PLAINTEXT);
    expect(JSON.stringify(region.entries?.get('Old-Url'))).toContain(SECRET_EXPR);
  });

  it('reads the other records ONCE per run, however many stacks drop a key', async () => {
    synthStacks.push(makeStackInfo('A'), makeStackInfo('B'));
    records.set('A', leftover('A'));
    records.set('B', leftover('B'));

    await scrubCommand([], commandOptions());

    // One listing for the nested-record check, one for the consumer records.
    expect(commandStateBackend.listStacks).toHaveBeenCalledTimes(2);
    expect(commandStateBackend.saveState).toHaveBeenCalledTimes(2);
  });

  it('a key another stack still reads is kept and turns --fail red, on a real run too', async () => {
    synthStacks.push(makeStackInfo('MyStack'));
    records.set('MyStack', leftover('MyStack'));
    records.set(
      'Consumer',
      leftover('Consumer', {
        imports: [{ sourceStack: 'MyStack', sourceRegion: 'us-east-1', exportName: DROPPED }],
      })
    );

    await expect(scrubCommand([], commandOptions({ fail: true }))).rejects.toBeInstanceOf(
      ScrubNeededError
    );
    // Kept, and the record is otherwise clean, so nothing is written.
    expect(commandStateBackend.saveState).not.toHaveBeenCalled();
    expect(logLines()).not.toContain(`No plaintext secrets found in MyStack`);
    expect(logLines()).toContain(
      '1 stack(s) keep an undeclared output key another stack still reads'
    );
    await expect(scrubCommand([], commandOptions())).resolves.toBeUndefined();
  });

  it('exits 2 when the other records cannot be read, whatever --fail says', async () => {
    synthStacks.push(makeStackInfo('MyStack'));
    records.set('MyStack', leftover('MyStack'));
    records.set('Broken', leftover('Broken'));
    const real = commandStateBackend.getState.getMockImplementation() as (s: string) => unknown;
    commandStateBackend.getState.mockImplementation((stack: string) =>
      stack === 'Broken' ? Promise.reject(new Error('throttled')) : real(stack)
    );

    await expect(scrubCommand([], commandOptions())).rejects.toMatchObject({
      code: 'SCRUB_DROPPED_OUTPUT_READERS_UNVERIFIED',
      exitCode: 2,
    });
    await expect(scrubCommand([], commandOptions({ dryRun: true }))).rejects.toMatchObject({
      code: 'SCRUB_DROPPED_OUTPUT_READERS_UNVERIFIED',
      exitCode: 2,
    });
    // Kept, and the record is otherwise clean, so nothing is written.
    expect(commandStateBackend.saveState).not.toHaveBeenCalled();
    expect(logLines()).not.toContain('No plaintext secrets found in MyStack');
  });
});

/**
 * go-to-k/cdkd#2624: each `patchEntry` PUT supersedes the index body that held
 * the plaintext, so a real run purges the index key's noncurrent versions, once
 * per region it wrote. The index is a derived view with no recovery value of
 * its own. These cases read the KEY the command purges, so a run that purged
 * nothing, or purged the wrong object, fails here.
 */
describe('cdkd scrub purges the exports index versions it superseded (go-to-k/cdkd#2624)', () => {
  const INDEX_DESCRIPTION = expect.stringContaining('exports index');
  const indexPurges = (): unknown[][] =>
    commandStateBackend.purgeNoncurrentVersions.mock.calls.filter((c) =>
      (c[0] as string[]).some((k) => k.includes('/_index/'))
    );

  it('purges the region index key ONCE after a real run converged an entry', async () => {
    synthStacks.push(makeStackInfo('MyStack'));
    commandStateBackend.getState.mockResolvedValue({
      state: makeState('MyStack', 'us-east-1', false),
      etag: 'etag-1',
    });
    indexFake.regions.set(
      'us-east-1',
      slot({ entries: new Map([['MyStack:Db', entry(SECRET_PLAINTEXT, 'MyStack', 'us-east-1')]]) })
    );

    await scrubCommand([], commandOptions());

    expect(indexPurges()).toEqual([
      [['cdkd/_index/us-east-1/exports.json'], { objectDescription: INDEX_DESCRIPTION }],
    ]);
    // The claim rides on the LANDED-write count, and replaces the old one.
    expect(logLines()).toContain(
      "converged to the producer's state.outputs value, and on a VERSIONED bucket the index's earlier versions were purged, unless a warning above says otherwise."
    );
    expect(logLines()).not.toContain('the pre-repair body survives');
  });

  it('the index purge warns ABOVE the summary line', async () => {
    synthStacks.push(makeStackInfo('MyStack'));
    commandStateBackend.getState.mockResolvedValue({
      state: makeState('MyStack', 'us-east-1', false),
      etag: 'etag-1',
    });
    indexFake.regions.set(
      'us-east-1',
      slot({ entries: new Map([['MyStack:Db', entry(SECRET_PLAINTEXT, 'MyStack', 'us-east-1')]]) })
    );
    commandStateBackend.purgeNoncurrentVersions.mockImplementation((keys: string[]) => {
      if (keys[0]!.includes('/_index/')) commandLogger.warn('INDEX PURGE WARNING');
      return Promise.resolve();
    });

    await scrubCommand([], commandOptions());

    const warnAt = commandLogger.warn.mock.invocationCallOrder[
      commandLogger.warn.mock.calls.findIndex((c) => c[0] === 'INDEX PURGE WARNING')
    ]!;
    const doneAt = commandLogger.info.mock.invocationCallOrder[
      commandLogger.info.mock.calls.findIndex((c) => String(c[0]).includes('Done: scrubbed'))
    ]!;
    expect(warnAt).toBeDefined();
    expect(doneAt).toBeDefined();
    expect(warnAt).toBeLessThan(doneAt);
  });

  it('purges after a FAILED index write too, since the attempt may have superseded a body', async () => {
    synthStacks.push(makeStackInfo('MyStack'));
    commandStateBackend.getState.mockResolvedValue({
      state: makeState('MyStack', 'us-east-1', false),
      etag: 'etag-1',
    });
    indexFake.regions.set(
      'us-east-1',
      slot({
        entries: new Map([['MyStack:Db', entry(SECRET_PLAINTEXT, 'MyStack', 'us-east-1')]]),
        patchOk: false,
      })
    );

    await expect(scrubCommand([], commandOptions())).rejects.toMatchObject({
      code: 'SCRUB_EXPORT_INDEX_INCOMPLETE',
    });
    expect(indexPurges()).toHaveLength(1);
    // Purged on the ATTEMPT, but no write landed, so nothing claims one.
    expect(logLines()).toContain('could NOT be written');
    expect(logLines()).not.toContain("the index's earlier versions were purged");
  });

  it('purges each written region once, and never a region it did not write', async () => {
    synthStacks.push(
      makeStackInfo('EastStack'),
      makeStackInfo('EastTwo'),
      makeStackInfo('WestStack', 'eu-west-1')
    );
    commandStateBackend.getState.mockImplementation((name: string, region: string) =>
      Promise.resolve({ state: makeState(name, region, false), etag: 'etag-1' })
    );
    indexFake.regions.set(
      'us-east-1',
      slot({
        entries: new Map([
          ['EastStack:Db', entry(SECRET_PLAINTEXT, 'EastStack', 'us-east-1')],
          ['EastTwo:Db', entry(SECRET_PLAINTEXT, 'EastTwo', 'us-east-1')],
        ]),
      })
    );
    // West's index is already converged: nothing is written there.
    indexFake.regions.set(
      'eu-west-1',
      slot({ entries: new Map([['WestStack:Db', entry(SECRET_EXPR, 'WestStack', 'eu-west-1')]]) })
    );

    await scrubCommand([], commandOptions());

    expect(indexPurges()).toEqual([
      [['cdkd/_index/us-east-1/exports.json'], { objectDescription: INDEX_DESCRIPTION }],
    ]);
  });

  it('--dry-run purges nothing, index or state', async () => {
    synthStacks.push(makeStackInfo('MyStack'));
    commandStateBackend.getState.mockResolvedValue({
      state: makeState('MyStack', 'us-east-1', false),
      etag: 'etag-1',
    });
    indexFake.regions.set(
      'us-east-1',
      slot({ entries: new Map([['MyStack:Db', entry(SECRET_PLAINTEXT, 'MyStack', 'us-east-1')]]) })
    );

    await expect(
      scrubCommand([], commandOptions({ dryRun: true, fail: true }))
    ).rejects.toBeInstanceOf(ScrubNeededError);
    expect(commandStateBackend.purgeNoncurrentVersions).not.toHaveBeenCalled();
  });

  it('--purge-history: the "No state record was rewritten." line carries the history note', async () => {
    // State already clean, index still plaintext: a run that writes the index
    // only, so the summary takes the no-record-rewritten branch.
    synthStacks.push(makeStackInfo('MyStack'));
    commandStateBackend.getState.mockResolvedValue({
      state: makeState('MyStack', 'us-east-1', true),
      etag: 'etag-1',
    });
    indexFake.regions.set(
      'us-east-1',
      slot({ entries: new Map([['MyStack:Db', entry(SECRET_PLAINTEXT, 'MyStack', 'us-east-1')]]) })
    );

    await scrubCommand([], commandOptions({ purgeHistory: true }));

    expect(commandStateBackend.saveState).not.toHaveBeenCalled();
    expect(logLines()).toContain(
      'No state record was rewritten. --purge-history: on a VERSIONED state bucket, the earlier state.json versions of 1 examined record(s)'
    );
  });

  it('an index already converged is not purged, and the summary does not claim it', async () => {
    synthStacks.push(makeStackInfo('MyStack'));
    commandStateBackend.getState.mockResolvedValue({
      state: makeState('MyStack', 'us-east-1', false),
      etag: 'etag-1',
    });
    indexFake.regions.set(
      'us-east-1',
      slot({ entries: new Map([['MyStack:Db', entry(SECRET_EXPR, 'MyStack', 'us-east-1')]]) })
    );

    await scrubCommand([], commandOptions());

    // state.json WAS rewritten, so its own purge ran; the index's did not.
    expect(commandStateBackend.saveState).toHaveBeenCalled();
    expect(indexPurges()).toEqual([]);
    expect(logLines()).toContain('were purged, unless a warning above says otherwise');
    expect(logLines()).not.toContain("the index's earlier versions were purged");
  });
});
