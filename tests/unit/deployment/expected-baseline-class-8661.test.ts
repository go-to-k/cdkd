/**
 * go-to-k/cdkd#8661 (recurrence of #8212 / #8654): the class invariant over
 * every writer that installs a fresh AWS read as a drift baseline while the
 * record claims a value of its own.
 *
 * For each writer kind (the import of a migrated row, the import's re-capture
 * of a record it kept, the deploy-start refresh of a record with no baseline,
 * a rollback's in-place revert) and each value shape (a flat number, a string
 * scalar AWS reads as a number, a struct AWS fills a default into, a key AWS
 * lost, a list of objects AWS adds a generated member to, list and map tags
 * with a tag only AWS holds):
 *  - AWS differing from what the record claims leaves `cdkd drift` reporting
 *    a difference after the write;
 *  - AWS holding the claimed value, in its own spelling and with its own
 *    defaults, leaves drift clean (no phantom).
 * The writer population itself is fenced by the observedProperties critic's
 * BASELINE_WRITERS table (`scripts/check-observed-properties-redaction.ts`).
 *
 * Property twin of `CdkdCaptureBaseline.tla:217` (NoLaunderedDeclared): its
 * Import / Refresh / RevertNotTaken actions are the writers here.
 */
import { describe, expect, it, vi } from 'vite-plus/test';

vi.mock('../../../src/provisioning/create-only-properties.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/provisioning/create-only-properties.js')>()),
  getCreateOnlyPropertyPaths: vi.fn(async () => []),
}));

import {
  captureObservedForImportedResources,
  ObservedBaselineRefusals,
} from '../../../src/cli/commands/import.js';
import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import { ObservedCapture } from '../../../src/deployment/deploy-engine/observed-capture.js';
import { withRefreshedObservedBaseline } from '../../../src/deployment/rollback-executor/replay-observed-refresh.js';
import { STATE_SCHEMA_VERSION_CURRENT, type ResourceState } from '../../../src/types/state.js';
import type { ResourceProvider } from '../../../src/types/resource.js';

const TYPE = 'AWS::SQS::Queue';
const ID = 'Queue';

interface Shape {
  name: string;
  /** What the record claims applied. */
  declared: Record<string, unknown>;
  /** AWS holding the claimed value, in AWS's spelling and with its defaults. */
  held: Record<string, unknown>;
  /** AWS changed out of band. */
  drifted: Record<string, unknown>;
}

const SHAPES: readonly Shape[] = [
  {
    name: 'flat number',
    declared: { VisibilityTimeout: 60 },
    held: { VisibilityTimeout: 60, QueueArn: 'arn' },
    drifted: { VisibilityTimeout: 61, QueueArn: 'arn' },
  },
  {
    name: 'string scalar read as a number',
    declared: { VisibilityTimeout: '60' },
    held: { VisibilityTimeout: 60 },
    drifted: { VisibilityTimeout: 61 },
  },
  {
    name: 'struct with an AWS default member',
    declared: { Cfg: { A: 1 } },
    held: { Cfg: { A: 1, B: 'default' } },
    drifted: { Cfg: { A: 2, B: 'default' } },
  },
  {
    name: 'a key AWS lost',
    declared: { DelaySeconds: 5, VisibilityTimeout: 30 },
    held: { DelaySeconds: 5, VisibilityTimeout: 30 },
    drifted: { VisibilityTimeout: 30 },
  },
  {
    name: 'list of objects with a generated member',
    declared: { Rules: [{ Prefix: 'a', Days: 1 }] },
    held: { Rules: [{ Id: 'gen-1', Prefix: 'a', Days: 1 }] },
    drifted: { Rules: [{ Id: 'gen-1', Prefix: 'a', Days: 2 }] },
  },
  {
    // The comparator sorts a `{Key}` list, so its indexes are not the read's.
    name: 'a keyed list the comparator sorts, with a generated member per element',
    declared: { Items: [{ Key: 'b', V: 1 }, { Key: 'a', V: 1 }] },
    held: { Items: [{ Key: 'b', V: 1, Gen: 'gb' }, { Key: 'a', V: 1, Gen: 'ga' }] },
    drifted: { Items: [{ Key: 'b', V: 1, Gen: 'gb' }, { Key: 'a', V: 2, Gen: 'ga' }] },
  },
  {
    name: 'a list AWS added an element to',
    declared: { Nested: { L: [{ K: 'x' }] } },
    held: { Nested: { L: [{ K: 'x', G: 1 }] } },
    drifted: { Nested: { L: [{ K: 'x', G: 1 }, { K: 'y', G: 2 }] } },
  },
  {
    name: 'a map key holding a dot',
    declared: { Env: { Variables: { 'my.var': '1' } } },
    held: { Env: { Variables: { 'my.var': '1' } } },
    drifted: { Env: { Variables: { 'my.var': '2' } } },
  },
  {
    name: 'list tags beside a tag only AWS holds',
    declared: { Tags: [{ Key: 'team', Value: 'core' }] },
    held: { Tags: [{ Key: 'other', Value: 'y' }, { Key: 'team', Value: 'core' }] },
    drifted: { Tags: [{ Key: 'other', Value: 'y' }, { Key: 'team', Value: 'x' }] },
  },
  {
    name: 'map tags beside a tag only AWS holds',
    declared: { Tags: { team: 'core' } },
    held: { Tags: { team: 'core', other: 'y' } },
    drifted: { Tags: { team: 'x', other: 'y' } },
  },
];

/** A route that reads every property of these shapes whenever it is set. */
const READ_KEYS = [
  'VisibilityTimeout',
  'DelaySeconds',
  'Cfg',
  'Rules',
  'Items',
  'Nested',
  'Env',
  'Tags',
  'QueueArn',
  'Other',
];

let compareFails = false;

function provider(read: () => Record<string, unknown>): ResourceProvider {
  return {
    readCurrentState: async () => structuredClone(read()),
    getDriftReadbackKeys: () => READ_KEYS,
    getDriftUnknownPaths: () => {
      if (compareFails) throw new Error('compare');
      return [];
    },
  } as unknown as ResourceProvider;
}

function record(properties: Record<string, unknown>, extra: Partial<ResourceState> = {}): ResourceState {
  return {
    physicalId: 'https://sqs.us-east-1.amazonaws.com/123456789012/q',
    resourceType: TYPE,
    properties: structuredClone(properties),
    attributes: {},
    dependencies: [],
    ...extra,
  };
}

const quietLogger = { debug: () => {}, info: () => {}, warn: vi.fn((_message: string) => {}) };

function captureWith(p: ResourceProvider): ObservedCapture {
  return new ObservedCapture({
    logger: quietLogger,
    options: { captureObservedState: true, dryRun: false },
    resolver: {} as never,
    providerRegistry: { getProviderFor: () => ({ provider: p, provisionedBy: 'sdk' }) } as never,
    printingSecretsFor: () => undefined,
    fingerprintNoEchoValues: () => undefined,
    provenanceCapture: () => ({ drainProvenanceCaptures: async () => 0 }) as never,
  });
}

/** A writer: the record after it installs `live` as the baseline. */
type Writer = (shape: Shape, live: Record<string, unknown>) => Promise<ResourceState>;

async function importCapture(
  rec: ResourceState,
  live: Record<string, unknown>,
  rebuilt: boolean
): Promise<ResourceState> {
  const p = provider(() => live);
  const state = {
    version: STATE_SCHEMA_VERSION_CURRENT,
    stackName: 'App',
    region: 'us-east-1',
    resources: { [ID]: rec },
    outputs: {},
    lastModified: 0,
  };
  await captureObservedForImportedResources(
    state,
    { getProviderFor: () => ({ provider: p, provisionedBy: 'sdk' }) } as never,
    quietLogger as never,
    new ObservedBaselineRefusals(new Set()),
    new Set(rebuilt ? [ID] : []),
    new Set()
  );
  return state.resources[ID]!;
}

const WRITERS: Record<string, Writer> = {
  // A migrated row keeps the deployed properties (#8654).
  'import, migrated row': (shape, live) => importCapture(record(shape.declared), live, true),
  // A record the import kept compares against its earlier baseline.
  'import, kept record': (shape, live) =>
    importCapture(record(shape.declared, { observedProperties: structuredClone(shape.held) }), live, false),
  // The deploy-start refresh of a record whose capture was missed.
  'deploy-start refresh': async (shape, live) => {
    const p = provider(() => live);
    const capture = captureWith(p);
    const rec = record(shape.declared, { observedCaptureMissed: true });
    const resources = { [ID]: rec };
    capture.kickOffAutoRefreshObservedProperties(resources, { imports: [], outputReads: [] } as never);
    await capture.drainObservedCaptures(resources, { [ID]: rec });
    return resources[ID]!;
  },
  // A later deploy's in-place update of ANOTHER key: the read right after it.
  'in-place update of another key': async (shape, live) => {
    const p = provider(() => ({ ...live, Other: 'new' }));
    const capture = captureWith(p);
    const prior = record({ ...shape.declared, Other: 'old' }, {
      observedProperties: { ...structuredClone(shape.held), Other: 'old' },
    });
    const rec = record({ ...shape.declared, Other: 'new' });
    const resources = { [ID]: rec };
    capture.kickOffObservedCapture(p, ID, rec.physicalId, TYPE, {}, { afterOwnWrite: true }, undefined, undefined, {
      sent: ['Other'],
      inPlace: true,
    });
    await capture.drainObservedCaptures(resources, { [ID]: prior });
    return resources[ID]!;
  },
  // A rollback's in-place revert of ANOTHER key: the shape's keys are not sent.
  'rollback of another key': (shape, live) => {
    const restored = record({ ...shape.declared, Other: 'old' }, {
      observedProperties: { ...structuredClone(shape.held), Other: 'old' },
    });
    const forward = { ...shape.declared, Other: 'new' };
    return withRefreshedObservedBaseline(structuredClone(restored), {
      provider: provider(() => ({ ...live, Other: 'old' })),
      op: { logicalId: ID, resourceType: TYPE, properties: forward },
      desiredProps: structuredClone(restored.properties),
      restored,
      stateResources: { [ID]: record(forward) },
      secrets: new Map(),
      noEcho: { substituted: [] },
      mask: (t) => t,
      logger: quietLogger,
      inScope: (fn) => fn(),
      capture: true,
      publicTokens: new Set(),
    });
  },
  // A rollback's in-place revert from a forward value at every key.
  'rollback in-place revert': (shape, live) => {
    const restored = record(shape.declared, { observedProperties: structuredClone(shape.held) });
    const forward = Object.fromEntries(Object.keys(shape.declared).map((k) => [k, 'forward']));
    return withRefreshedObservedBaseline(structuredClone(restored), {
      provider: provider(() => live),
      op: { logicalId: ID, resourceType: TYPE, properties: forward },
      desiredProps: structuredClone(shape.declared),
      restored,
      stateResources: { [ID]: record(forward) },
      secrets: new Map(),
      noEcho: { substituted: [] },
      mask: (t) => t,
      logger: quietLogger,
      inScope: (fn) => fn(),
      capture: true,
      publicTokens: new Set(),
    });
  },
};

/** What `cdkd drift` reports for `rec` against `live`. */
async function driftPaths(rec: ResourceState, live: Record<string, unknown>): Promise<string[]> {
  const changes = await computeDriftChanges({
    resource: rec,
    logicalId: ID,
    provider: provider(() => live),
    comparisonBaseline: rec.observedProperties ?? rec.properties ?? {},
    aws: live,
    resolvePrincipalUniqueId: async () => undefined,
  });
  return changes.map((c) => c.path).sort();
}

describe('a fresh read installed as a baseline keeps every difference drift reports (#8661)', () => {
  const cases = Object.keys(WRITERS).flatMap((writer) => SHAPES.map((shape) => [writer, shape.name, shape] as const));

  /** What AWS holds beside the shape for a writer that wrote another key. */
  const live = (writer: string, bag: Record<string, unknown>): Record<string, unknown> =>
    writer === 'in-place update of another key'
      ? { ...bag, Other: 'new' }
      : writer === 'rollback of another key'
        ? { ...bag, Other: 'old' }
        : bag;

  it.each(cases)('%s, %s: AWS differing is reported', async (writer, _name, shape) => {
    const rec = await WRITERS[writer]!(shape, shape.drifted);
    expect(rec.observedProperties, 'a baseline was installed').toBeDefined();
    const paths = await driftPaths(rec, live(writer, shape.drifted));
    expect(paths).not.toEqual([]);
    expect(paths.every((p) => Object.keys(shape.declared).some((k) => p === k || p.startsWith(`${k}.`) || p.startsWith(`${k}[`)))).toBe(true);
  });

  it.each(cases)('%s, %s: AWS holding the claim is clean, and stays clean once restored', async (writer, _name, shape) => {
    const rec = await WRITERS[writer]!(shape, shape.held);
    expect(await driftPaths(rec, live(writer, shape.held))).toEqual([]);
    const drifted = await WRITERS[writer]!(shape, shape.drifted);
    expect(await driftPaths(drifted, live(writer, shape.held)), 'restoring the claim clears the report').toEqual([]);
  });

  const SHAPE: Shape = {
    name: 'two properties',
    declared: { VisibilityTimeout: 60 },
    held: { VisibilityTimeout: 60, QueueArn: 'arn' },
    drifted: { VisibilityTimeout: 61, QueueArn: 'moved' },
  };
  const failing = async (writer: string): Promise<ResourceState> => {
    quietLogger.warn.mockClear();
    compareFails = true;
    try {
      return await WRITERS[writer]!(SHAPE, SHAPE.drifted);
    } finally {
      compareFails = false;
    }
  };

  it.each(['in-place update of another key', 'rollback of another key'])(
    '%s: a comparison that fails keeps the earlier value of a declared property',
    async (writer) => {
      const rec = await failing(writer);
      expect(rec.observedProperties).toMatchObject({ VisibilityTimeout: 60, QueueArn: 'moved' });
      expect(await driftPaths(rec, live(writer, SHAPE.drifted))).toEqual(['VisibilityTimeout']);
    }
  );

  it.each(['deploy-start refresh', 'rollback in-place revert'])(
    '%s: a comparison that fails with no earlier value to keep warns with the resource',
    async (writer) => {
      expect((await failing(writer)).observedProperties).toEqual(SHAPE.drifted);
      const warned = quietLogger.warn.mock.calls.flat().filter((m) => /could not compare/.test(m));
      expect(warned).toEqual([expect.stringMatching(/^Queue \(AWS::SQS::Queue\): /)]);
    }
  );

  it.each(['in-place update of another key', 'rollback of another key'])(
    '%s: AWS holding the declared value is stored where an accepted one was reset',
    async (writer) => {
      const accepted = { ...SHAPE, held: { VisibilityTimeout: 90 } };
      const rec = await WRITERS[writer]!(accepted, SHAPE.held);
      expect(rec.observedProperties).toMatchObject(SHAPE.held);
      expect(await driftPaths(rec, live(writer, SHAPE.held))).toEqual([]);
    }
  );
});
