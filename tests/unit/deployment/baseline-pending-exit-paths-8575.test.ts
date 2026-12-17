/**
 * go-to-k/cdkd#8575, through the real `DeployEngine`: a record cdkd builds
 * right after its own write starts with `observedCaptureMissed` (its baseline
 * pending), and the success path's drain replaces the marker with the
 * baseline. Every other save — the per-resource saves, a failed
 * `--no-rollback` deploy's, the save before an automatic rollback — persists
 * the marker, so `cdkd drift` reports such a record as not compared instead
 * of clean.
 *
 * Generated over the class: exit path (success, `--no-rollback` failure,
 * automatic rollback) x own write (CREATE, in-place UPDATE) x observed capture
 * on / off. The invariant is checked on EVERY save the engine makes, not only
 * the last: a record this deploy wrote holds a baseline or the marker.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});
vi.mock('../../../src/utils/aws-clients.js', () => {
  const clients = (region: string): Record<string, unknown> => ({
    sts: { send: async () => ({ Account: '123456789012' }) },
    credentialConfig: {},
    config: { region: () => Promise.resolve(region) },
    withRegion: (target: string) => clients(target),
  });
  return { getAwsClients: () => clients('us-east-1') };
});
vi.mock('@aws-sdk/client-cloudformation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-cloudformation')>();
  return {
    ...actual,
    CloudFormationClient: vi.fn(() => ({
      send: () => Promise.reject(new Error('DescribeType unavailable in this test')),
    })),
  };
});
vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));

import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { markNonRetryable } from '../../../src/deployment/retryable-errors.js';
import {
  baselinePendingField,
  captureMissedOf,
} from '../../../src/deployment/observed-capture-missed.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

const TYPE = 'AWS::SSM::MaintenanceWindow';
const OLD = { Name: 'w', Schedule: 'cron(0 2 ? * SAT *)', Duration: 2 };
const NEW = { Name: 'w', Schedule: 'cron(0 3 ? * SUN *)', Duration: 3 };
/** A replacement: the diff marks `QueueName` as requiring one. */
const QUEUE = 'AWS::SQS::Queue';
const OLD_QUEUE = { QueueName: 'q-old' };
const NEW_QUEUE = { QueueName: 'q-new' };

type Exit = 'success' | 'noRollback' | 'rollback';
type Write = 'create' | 'update' | 'replace';

async function deploy(exit: Exit, write: Write, capture: boolean) {
  const saves: StackState[] = [];
  const provider = {
    create: vi.fn(async (id: string) => {
      if (id === 'F') throw markNonRetryable(new Error('F refused'));
      return { physicalId: `${id}-new-pid` };
    }),
    update: vi.fn(async (_id: string, pid: string) => ({ physicalId: pid, wasReplaced: false })),
    delete: vi.fn(),
    getAttribute: vi.fn(),
    readCurrentState: vi.fn(async () => ({ Live: true })),
  };
  const type = write === 'replace' ? QUEUE : TYPE;
  const oldProps = write === 'replace' ? OLD_QUEUE : OLD;
  const newProps = write === 'replace' ? NEW_QUEUE : NEW;
  const record = (properties: Record<string, unknown>): ResourceState =>
    ({
      physicalId: 'W-pid',
      resourceType: type,
      properties,
      observedProperties: { ...properties },
      attributes: {},
      dependencies: [],
    }) as ResourceState;
  const state = {
    version: 13,
    stackName: 's',
    region: 'us-east-1',
    resources: write === 'create' ? {} : { W: record(oldProps) },
    outputs: {},
    lastModified: 0,
  } as StackState;
  const template = {
    Resources: {
      W: { Type: type, Properties: newProps },
      ...(exit !== 'success' && { F: { Type: TYPE, Properties: { Name: 'f' } } }),
    },
  } as CloudFormationTemplate;
  const engine = new DeployEngine(
    {
      getState: vi.fn(async () => ({ state, etag: 'e0' })),
      saveState: vi.fn(async (_s: string, _r: string, saved: StackState) => {
        saves.push(JSON.parse(JSON.stringify(saved)) as StackState);
        return 'etag';
      }),
      getStateIfExists: vi.fn(async () => ({ state, etag: 'e0' })),
      loadRollbackJournal: vi.fn().mockResolvedValue(null),
      purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
      rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
      warmConnections: vi.fn().mockResolvedValue(undefined),
      appendRollbackJournalSegment: vi.fn(),
      popRollbackJournalSegment: vi.fn(),
      deleteRollbackJournal: vi.fn(),
    } as never,
    { acquireLockWithRetry: vi.fn().mockResolvedValue(true), releaseLock: vi.fn() } as never,
    {
      buildGraph: vi.fn().mockReturnValue({}),
      getExecutionLevels: vi.fn().mockReturnValue(exit === 'success' ? [['W']] : [['W'], ['F']]),
      getDirectDependencies: vi.fn(() => []),
    } as never,
    write === 'replace' ? new ReplacingDiff() : new DiffCalculator(),
    {
      getProvider: vi.fn().mockReturnValue(provider),
      getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
    } as never,
    {
      dryRun: false,
      forceStatefulRecreation: true,
      captureObservedState: capture,
      ...(exit === 'noRollback' && { noRollback: true }),
    },
    'us-east-1'
  );
  let thrown: unknown;
  await engine.deploy('s', template).catch((e: unknown) => {
    thrown = e;
  });
  return { thrown, saves, provider };
}

/** A W record this deploy wrote (its `properties` are the new ones). */
const writtenW = (saved: StackState): ResourceState | undefined => {
  const w = saved.resources['W'];
  const own =
    w !== undefined &&
    (w.properties['Duration'] === NEW.Duration || w.properties['QueueName'] === 'q-new');
  return own ? w : undefined;
};

/** The real diff, with W's property change marked as requiring replacement. */
class ReplacingDiff extends DiffCalculator {
  override async calculateDiff(
    ...args: Parameters<DiffCalculator['calculateDiff']>
  ): ReturnType<DiffCalculator['calculateDiff']> {
    const changes = await super.calculateDiff(...args);
    for (const pc of changes.get('W')?.propertyChanges ?? []) pc.requiresReplacement = true;
    return changes;
  }
}

const EXITS: readonly Exit[] = ['success', 'noRollback', 'rollback'];
const WRITES: readonly Write[] = ['create', 'update', 'replace'];
const cases = EXITS.flatMap((exit) =>
  WRITES.flatMap((write) => [true, false].map((capture) => ({ exit, write, capture })))
);

describe('every save keeps a written record baselined or marked (#8575)', () => {
  it.each(cases)('%o', async ({ exit, write, capture }) => {
    const { thrown, saves, provider } = await deploy(exit, write, capture);
    if (exit === 'success' && thrown !== undefined) throw thrown;
    expect(thrown !== undefined).toBe(exit !== 'success');
    // The write kind under test is the one that ran.
    if (write === 'update') expect(provider.update).toHaveBeenCalled();
    if (write === 'replace') {
      expect(provider.update).not.toHaveBeenCalled();
      expect(provider.create.mock.calls.some(([id]) => id === 'W')).toBe(true);
    }
    const written = saves.map(writtenW).filter((w) => w !== undefined);
    // The deploy saved W at least once (a per-resource save at the least).
    expect(written.length).toBeGreaterThan(0);
    for (const w of written) {
      if (capture) {
        expect(w.observedProperties !== undefined || w.observedCaptureMissed === true).toBe(true);
      } else {
        // Capture off: no baseline is taken, and none is claimed missing.
        expect(w.observedCaptureMissed).toBeUndefined();
      }
    }
    const last = saves.at(-1)!;
    const w = writtenW(last);
    if (exit === 'success') {
      // The drain installed the baseline and cleared the marker.
      expect(w?.observedCaptureMissed).toBeUndefined();
      expect(w?.observedProperties !== undefined).toBe(capture);
    } else if (exit === 'rollback') {
      // The automatic rollback took the write back: a created W is gone, an
      // updated or replaced one is the pre-deploy record, unmarked.
      const back = last.resources['W'];
      if (write === 'create') expect(back).toBeUndefined();
      else {
        expect(back?.physicalId).toBe('W-pid');
        expect(back?.properties).toEqual(write === 'replace' ? OLD_QUEUE : OLD);
        expect(back?.observedCaptureMissed).toBeUndefined();
      }
    } else if (exit === 'noRollback') {
      // No drain: the record keeps the marker, which drift reads.
      expect(w).toBeDefined();
      expect(w!.observedProperties).toBeUndefined();
      expect(captureMissedOf(w!)).toBe(capture);
    }
  });
});

describe('baselinePendingField: marked exactly when the deploy will take a baseline', () => {
  const rows = [true, false].flatMap((capture) =>
    [true, false].flatMap((reads) => [true, false].map((refused) => ({ capture, reads, refused })))
  );
  it.each(rows)('%o', ({ capture, reads, refused }) => {
    const provider = reads ? { readCurrentState: async () => ({}) } : {};
    const field = baselinePendingField({ captureObservedState: capture }, provider, refused);
    expect(field.observedCaptureMissed === true).toBe(capture && reads && !refused);
  });
});

describe('every own-write record site starts the record with the pending marker', () => {
  // A record is built right before its own-write capture is kicked off; the
  // two travel together, so a new write site cannot record a resource with no
  // baseline and no marker.
  const srcRoot = join(__dirname, '../../../src');
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      return statSync(path).isDirectory() ? files(path) : path.endsWith('.ts') ? [path] : [];
    });
  /** Each `kickOffObservedCapture(` call's argument text. */
  const kickoffArgs = (text: string): string[] => {
    const out: string[] = [];
    for (let at = text.indexOf('.kickOffObservedCapture('); at !== -1; ) {
      let depth = 0;
      let end = at + '.kickOffObservedCapture'.length;
      for (; end < text.length; end++) {
        if (text[end] === '(') depth++;
        else if (text[end] === ')' && --depth === 0) break;
      }
      out.push(text.slice(at, end));
      at = text.indexOf('.kickOffObservedCapture(', end);
    }
    return out;
  };
  const sites = files(srcRoot).flatMap((file) => {
    const text = readFileSync(file, 'utf8');
    const ownWrites = kickoffArgs(text).filter((args) => /afterOwnWrite:\s*true/.test(args)).length;
    const spreads = (text.match(/\.\.\.baselinePendingField\(/g) ?? []).length;
    return ownWrites > 0 ? [{ file: file.slice(srcRoot.length + 1), ownWrites, spreads }] : [];
  });

  it('finds the write sites (floor: create, in-place update, replacement)', () => {
    expect(sites.reduce((n, s) => n + s.ownWrites, 0)).toBeGreaterThanOrEqual(3);
  });
  it('each own-write kickoff has its record spread baselinePendingField', () => {
    expect(sites.filter((s) => s.spreads < s.ownWrites)).toEqual([]);
  });
});
