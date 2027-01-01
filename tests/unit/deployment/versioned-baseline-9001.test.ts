import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { ObservedCapture } from '../../../src/deployment/deploy-engine/observed-capture.js';
import { REPLACED_BY_PROVIDER_TYPES } from '../../../src/deployment/deploy-engine/versioned-baseline.js';
import { SecretsRunState, usedSecret } from '../../../src/deployment/deploy-engine/masking.js';
import { OutputsRunState } from '../../../src/deployment/deploy-engine/outputs/run-state.js';
import { recordLogOnlyValue } from '../../../src/deployment/secret-redaction/log-only.js';
import type { RollbackJournalSegment } from '../../../src/types/rollback-journal.js';
import type { ResourceState } from '../../../src/types/state.js';

/**
 * go-to-k/cdkd#9001: which earlier baseline a deploy may take from the versions of the state, after
 * a deploy that left none and no journal. `unsent-baseline-8969.test.ts` runs the class over them.
 */

type Bag = Record<string, unknown>;
type Records = Record<string, ResourceState>;
const ID = 'R';
const BUCKET = 'AWS::S3::Bucket';
const ROLE = 'AWS::IAM::Role';
const KEY = 'PublicAccessBlockConfiguration';
const blocked = (on: boolean): Bag => ({ BlockPublicAcls: on });
const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
beforeEach(() => vi.clearAllMocks());

interface Version {
  lastModified?: number;
  resources: unknown;
  stackInstanceId?: string | undefined;
}
interface Setup {
  now: ResourceState;
  others?: Records;
  /** Newest first; the version the deploy loaded is not among them. */
  versions: unknown[];
  instance?: string | undefined;
  segments?: RollbackJournalSegment[] | null | undefined;
  live?: Bag;
  driftOnly?: string[];
  /** The template of a deploy that updates the resource too. */
  updated?: Bag;
  /** Whether the deploy uses a secret itself. */
  usedSecret?: boolean;
  template?: Bag;
  /** Of the loaded state. */
  outputs?: Bag;
  superseded?: boolean;
  /** When the loaded state was saved; `operation` journals at 1. */
  savedAt?: number;
  /** The refresh at the start of the deploy never answers. */
  stalls?: boolean;
  /** How many reads of the resource AWS refuses first. */
  failing?: number;
}

const base = (extra: Partial<ResourceState> = {}): ResourceState => ({
  physicalId: 'r-1',
  resourceType: BUCKET,
  properties: { Description: 'one' },
  attributes: {},
  dependencies: [],
  provisionedBy: 'sdk',
  ...extra,
});
const held = (extra: Partial<ResourceState> = {}): ResourceState =>
  base({ observedProperties: { Description: 'one', [KEY]: blocked(true) }, ...extra });
const missed = (extra: Partial<ResourceState> = {}): ResourceState =>
  base({ properties: { Description: 'two' }, observedCaptureMissed: true, ...extra });
const at = (record: unknown, more: Partial<Version> = {}, others: Records = {}): Version => ({
  stackInstanceId: 'i',
  resources: { ...others, ...(record !== undefined && { [ID]: record }) },
  ...more,
});

/** The deploy after it, with nothing to update; `reads` counts the versions it asked for. */
async function nextDeploy(setup: Setup, checkBefore?: (capture: ObservedCapture, current: ResourceState) => Promise<void>): Promise<{ record: ResourceState; reads: number; asked: number }> {
  const live = setup.live ?? { Description: 'two', [KEY]: blocked(false) };
  let failing = setup.failing ?? 0;
  const provider = {
    readCurrentState: vi.fn(async () => {
      if (setup.stalls && provider.readCurrentState.mock.calls.length === 1) return new Promise<Bag>(() => {});
      if (failing-- > 0) throw new Error('AccessDenied');
      return structuredClone(live);
    }),
    getDriftUnknownPaths: () => [],
    getDriftOnlyReadKeys: (_type: string, bag: Bag) => (setup.driftOnly ?? []).filter((key) => !(key in bag)),
  };
  const capture = new ObservedCapture({
    logger,
    options: { captureObservedState: true, dryRun: false },
    resolver: {} as never,
    providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) } as never,
    printingSecretsFor: () => undefined,
    fingerprintNoEchoValues: () => undefined,
    provenanceCapture: () => ({ drainProvenanceCaptures: async () => 0 }) as never,
    ...('usedSecret' in setup ? setup.usedSecret !== undefined && { usedSecret: () => setup.usedSecret! } : { usedSecret: () => false }),
  });
  const resources: Records = structuredClone({ ...setup.others, [ID]: setup.now });
  let [reads, asked] = [0, 0];
  capture.kickOffAutoRefreshObservedProperties(
    resources,
    {
      stackInstanceId: 'instance' in setup ? setup.instance : 'i',
      lastModified: setup.savedAt ?? 1,
      outputs: setup.outputs ?? {},
      ...(setup.superseded && { supersededJournalSegments: [{ runId: 'one', timestamp: 1 }] }),
    } as never,
    'segments' in setup ? setup.segments : undefined,
    () => {
      asked++;
      return (async function* () {
        for (const version of setup.versions) {
          reads++;
          if (version instanceof Error) throw version;
          yield structuredClone(version);
        }
      })();
    },
    (setup.template ?? { Resources: {} }) as never
  );
  const loaded = structuredClone(resources);
  await checkBefore?.(capture, loaded[ID]!);
  if (setup.updated !== undefined) {
    const { unsettledProperties: _settled, ...record } = resources[ID]!;
    resources[ID] = { ...record, properties: setup.updated };
    capture.kickOffObservedCapture(
      provider as never, ID, 'r-1', BUCKET, setup.updated,
      { afterOwnWrite: true }, undefined, undefined, { sent: [], inPlace: true }
    );
  }
  await capture.drainObservedCaptures(resources, loaded);
  return { record: resources[ID]!, reads, asked };
}

async function isKept(setup: Setup, key = KEY): Promise<boolean> {
  const { record } = await nextDeploy(setup);
  expect(record).not.toHaveProperty('observedCaptureMissed');
  const [now, was] = [blocked(false), blocked(true)].map((v) => JSON.stringify(v));
  const got = JSON.stringify(record.observedProperties?.[key]);
  if (key === KEY) expect([now, was]).toContain(got);
  return got === was;
}

describe('the earlier baseline is taken', () => {
  it.each<[string, Setup]>([
    ['past versions the resource did not change in', { now: missed(), versions: [at(missed()), at(missed()), at(held())] }],
    ['past a second unfinished deploy', { now: missed(), versions: [at(missed({ properties: { Description: 'x' } })), at(held())] }],
    ['at one name generation', { now: missed({ nameGeneration: 2 }), versions: [at(held({ nameGeneration: 2 }))] }],
    ['on a stack without an instance id, by an id AWS assigned to the resource', {
      now: missed({ resourceType: ROLE, attributes: { RoleId: 'AROA1' } }),
      versions: [at(held({ resourceType: ROLE, attributes: { RoleId: 'AROA1' } }), { stackInstanceId: undefined })],
      instance: undefined,
    }],
    ['on a stack without an instance id, by a physical id AWS assigned', {
      now: missed({ resourceType: 'AWS::EC2::Subnet', physicalId: 'subnet-1' }),
      versions: [at(held({ resourceType: 'AWS::EC2::Subnet', physicalId: 'subnet-1' }), { stackInstanceId: undefined })],
      instance: undefined,
    }],
    ['at another name generation, by a physical id AWS assigned', {
      now: missed({ resourceType: 'AWS::EC2::Subnet', physicalId: 'subnet-1', nameGeneration: 1 }),
      versions: [at(held({ resourceType: 'AWS::EC2::Subnet', physicalId: 'subnet-1' }))],
    }],
    ['past a journal segment a success superseded', {
      now: missed(), versions: [at(held())], superseded: true, segments: [operation('CREATE', held())],
    }],
    ['beside a secret of another resource', {
      now: missed(),
      others: { S: base({ physicalId: 's', properties: { P: '{{resolve:ssm:p}}' }, observedProperties: {} }) },
      versions: [at(held(), {}, { S: base({ physicalId: 's', properties: { P: '***' } }) })],
    }],
    ['at a value that spells no text, of a resource with a secret', {
      now: missed({ properties: { Description: 'two', P: '***' } }),
      versions: [at(held({ properties: { Description: 'one', P: '***' } }))],
      live: { Description: 'two', P: '***', [KEY]: blocked(false) },
    }],
  ])('%s', async (_name, setup) => {
    expect(await isKept(setup)).toBe(true);
    expect(logger.warn).not.toHaveBeenCalled();
  });
});

const operation = (changeType: string, previousState: ResourceState, properties: Bag = { Description: 'two' }): RollbackJournalSegment =>
  ({
    timestamp: 1, runId: 'one', reason: 'no-rollback-failure', initialDeploy: false,
    operations: [{ logicalId: ID, changeType, resourceType: BUCKET, physicalId: 'r-1', previousState, properties }],
  }) as never;

it.each(['OntapConfiguration', 'OpenZFSConfiguration'])(
  'keeps only accepted %s routes when the baseline comes from an older version', async (key) => {
    const resourceType = 'AWS::FSx::FileSystem';
    const properties = (ids?: string[]) => ({
      FileSystemType: key.replace('Configuration', '').toUpperCase(),
      [key]: { DeploymentType: 'MULTI_AZ_1', ...(ids && { RouteTableIds: ids }) },
    });
    const prior = held({ resourceType, properties: properties(), observedProperties: properties(['rtb-a']) });
    const now = missed({ resourceType, properties: properties() });
    const { record, reads } = await nextDeploy({
      now, versions: [at(missed({ resourceType, properties: properties(['rtb-b']) })), at(prior)],
      live: properties(['rtb-b', 'rtb-c', 'rtb-a']),
      segments: [{
        ...operation('UPDATE', prior), operations: [],
        failedOperations: [{ logicalId: ID, changeType: 'UPDATE', resourceType, physicalId: 'r-1',
          attemptedProperties: properties(['rtb-c']) }],
      }],
    });
    expect(reads).toBe(2);
    expect(record.observedProperties?.[key]).toMatchObject({ RouteTableIds: ['rtb-b'] });
    const newer = await nextDeploy({
      now, savedAt: 60_000, live: properties(['rtb-a', 'rtb-b', 'rtb-c']),
      versions: [at(missed({ resourceType, properties: properties(['rtb-b']) }), { lastModified: 2 }), at(prior)],
      segments: [{
        ...operation('UPDATE', prior),
        operations: [{ logicalId: ID, resourceType, physicalId: 'r-1', changeType: 'UPDATE',
          previousState: prior, properties: properties(['rtb-c']), provisionedBy: 'sdk' }],
      }],
    });
    expect(newer.reads).toBe(2);
    expect(newer.record.observedProperties?.[key]).toMatchObject({ RouteTableIds: ['rtb-b'] });
    const version = (id: string, lastModified: number) =>
      at(missed({ resourceType, properties: properties([id]) }), { lastModified });
    const sent = (old: ResourceState, id: string, timestamp: number) => ({
      ...operation('UPDATE', old), timestamp,
      operations: [{ logicalId: ID, resourceType, physicalId: 'r-1', changeType: 'UPDATE' as const,
        previousState: old, properties: properties([id]), provisionedBy: 'sdk' as const }],
    });
    const b = missed({ resourceType, properties: properties(['rtb-b']) });
    const unread = await nextDeploy({
      now, versions: [version('rtb-b', 2000)],
      live: properties(['rtb-b', 'rtb-c']),
    });
    expect(unread.record.observedProperties?.[key]).toMatchObject({ RouteTableIds: ['rtb-b'] });
    const latest = await nextDeploy({
      now: missed({ resourceType, properties: properties(['rtb-c']) }),
      updated: properties(), savedAt: 60_000, versions: [],
      live: properties(['rtb-b', 'rtb-c']), segments: [sent(prior, 'rtb-b', 1000)],
    });
    expect(latest.record.observedProperties?.[key]).toMatchObject({ RouteTableIds: ['rtb-c'] });
    const newestJournal = await nextDeploy({
      now, savedAt: 60_000, live: properties(['rtb-b', 'rtb-c']),
      versions: [version('rtb-b', 2000), at(prior)],
      segments: [sent(b, 'rtb-c', 3000)],
    });
    expect(newestJournal.record.observedProperties?.[key]).toMatchObject({ RouteTableIds: ['rtb-c'] });
    const laterOmission = sent(b, 'rtb-c', 3000);
    laterOmission.operations[0]!.properties = properties();
    for (const versions of [[version('rtb-b', 2000), at(prior)], []]) {
      const next = await nextDeploy({
        now, savedAt: 60_000, live: properties(['rtb-b', 'rtb-a']),
        versions, segments: [laterOmission],
      }, async (capture, current) => {
        for (const ids of [[], ['rtb-c']]) {
          const retained = await capture.history.retainedFsxRoutes(ID, current, properties(ids), capture.refreshTasks);
          expect.soft(retained?.[key]).toMatchObject({ RouteTableIds: ['rtb-b'] });
        }
      });
      expect(next.record.observedProperties?.[key]).toMatchObject({ RouteTableIds: ['rtb-b'] });
    }
    const partial = await nextDeploy({
      now, savedAt: 60_000, live: properties(['rtb-c', 'rtb-a']),
      versions: [version('rtb-b', 4000), new Error('denied')],
      segments: [sent(prior, 'rtb-b', 1000), {
        ...operation('UPDATE', b), timestamp: 3000, operations: [],
        failedOperations: [{ logicalId: ID, changeType: 'UPDATE', resourceType, physicalId: 'r-1',
          previousState: b, attemptedProperties: properties(['rtb-c']), acceptedWrite: true }],
      }],
    });
    expect(partial.record.observedProperties?.[key]).toMatchObject({ RouteTableIds: ['rtb-c'] });
    const accepted = await nextDeploy({
      now, savedAt: 60_000, live: properties(['rtb-c', 'rtb-a']),
      versions: [version('rtb-b', 4000), version('rtb-b', 2000), at(prior)],
      segments: [sent(prior, 'rtb-b', 1000), {
        ...operation('UPDATE', b), timestamp: 3000, operations: [],
        failedOperations: [{ logicalId: ID, changeType: 'UPDATE', resourceType, physicalId: 'r-1',
          previousState: b, attemptedProperties: properties(['rtb-c']), acceptedWrite: true }],
      }],
    });
    expect(accepted.record.observedProperties?.[key]).toMatchObject({ RouteTableIds: ['rtb-c'] });
    const afterJournal = await nextDeploy({
      now, savedAt: 60_000, live: properties(['rtb-d', 'rtb-a']),
      versions: [version('rtb-d', 4000), version('rtb-c', 3000), version('rtb-b', 1000), at(prior)],
      segments: [sent(b, 'rtb-c', 2000)],
    });
    expect(afterJournal.record.observedProperties?.[key]).toMatchObject({ RouteTableIds: ['rtb-d'] });
  }
);

describe('no earlier baseline is taken', () => {
  const roleWith = (RoleId?: string): Partial<ResourceState> => ({ resourceType: ROLE, attributes: RoleId === undefined ? {} : { RoleId } });
  const typed = (resourceType: string): Setup => ({ now: missed({ resourceType }), versions: [at(held({ resourceType }))] });
  it.each<[string, Setup]>([
    ['with no earlier version', { now: missed(), versions: [] }],
    // Another resource.
    ['another physical id', { now: missed(), versions: [at(held({ physicalId: 'old' }))] }],
    ['another type', { now: missed(), versions: [at(held({ resourceType: 'AWS::SQS::Queue' }))] }],
    ['another route', { now: missed({ provisionedBy: 'cc-api' }), versions: [at(held())] }],
    ['another route in between', { now: missed(), versions: [at(missed({ provisionedBy: 'cc-api' })), at(held())] }],
    ['a version without the resource in between', { now: missed(), versions: [at(undefined), at(held())] }],
    ['another id in between', { now: missed(), versions: [at(missed({ physicalId: 'r-2' })), at(held())] }],
    ['an earlier stack of the same name', { now: missed(), versions: [at(held(), { stackInstanceId: 'before' })] }],
    // Created again under the same id.
    ['a replacement under the same id', { now: missed({ nameGeneration: 1 }), versions: [at(held())] }],
    ['a rollback that re-created it', { now: missed({ nameGenerationHigh: 1 }), versions: [at(held())] }],
    ['another id assigned by AWS', { now: missed(roleWith('B')), versions: [at(held(roleWith('A')))] }],
    ['an id assigned by AWS only one of them records', { now: missed(roleWith('B')), versions: [at(held(roleWith()))] }],
    ['an id assigned by AWS only the earlier one records', { now: missed(roleWith()), versions: [at(held(roleWith('A')))] }],
    ['a masked id assigned by AWS', { now: missed(roleWith('***')), versions: [at(held(roleWith('***')))] }],
    ['no evidence, on a stack without an instance id', { now: missed(), versions: [at(held(), { stackInstanceId: undefined })], instance: undefined }],
    ['a type its provider replaces by itself', typed('AWS::EC2::Route')],
    ['a type that goes with its parent', typed('AWS::S3::BucketPolicy')],
    // Not cdkd's own unfinished write.
    ['a baseline an import refused', { now: missed(), versions: [at(held({ observedBaselineRefused: true }))] }],
    ['a refused record in between', { now: missed(), versions: [at(missed({ observedBaselineRefused: true })), at(held())] }],
    ['an import that left no baseline', { now: missed({ awsReadRecordedKeys: [] }), versions: [at(held())] }],
    ['an import that left no baseline, in between', { now: missed(), versions: [at(missed({ awsReadRecordedKeys: [] })), at(held())] }],
    ['a record without the marker in between', { now: missed(), versions: [at(base()), at(held())] }],
    // The journal has the last word.
    ['a create the journal records', { now: missed(), versions: [at(held())], segments: [operation('CREATE', held())] }],
    ['an unreadable journal', { now: missed(), versions: [at(held())], segments: null }],
    ['a malformed segment', { now: missed(), versions: [at(held())], segments: [{ ...operation('UPDATE', held()), operations: undefined as never }] }],
    ['malformed failed operations', { now: missed(), versions: [at(held())], segments: [{ ...operation('UPDATE', held()), operations: [], failedOperations: {} as never }] }],
    // Unreadable versions.
    ['a version that cannot be read', { now: missed(), versions: [new Error('AccessDenied'), at(held())] }],
    ['a malformed body', { now: missed(), versions: [null, at(held())] }],
    ['a malformed record', { now: missed(), versions: [at(null), at(held())] }],
    ['malformed properties', { now: missed(), versions: [at(missed({ properties: null as never })), at(held())] }],
    ['a malformed snapshot', { now: missed(), versions: [at(held({ observedProperties: [] as never }))] }],
  ])('%s', async (_name, setup) => {
    expect(await isKept(setup)).toBe(false);
  });

  it.each<[string, Partial<Setup>]>([
    ['set by a deploy in between, then withdrawn', { versions: [at(missed({ properties: { Description: 'x', [KEY]: blocked(false) } })), at(held())] }],
    ['a deploy in between left unsettled', { versions: [at(missed({ unsettledProperties: [KEY] })), at(held())] }],
    ['the last deploy left unsettled, sent again by an update', {
      now: missed({ unsettledProperties: [KEY] }), versions: [at(held())], updated: { Description: 'three' },
    }],
    ['the last deploy left unsettled', { now: missed({ unsettledProperties: [KEY] }), versions: [at(held())] }],
    // The journal holds the baseline in the next ones.
    ['a failed deploy set, then a killed one withdrew', {
      versions: [], segments: [operation('UPDATE', held(), { Description: 'x', [KEY]: blocked(false) })],
    }],
    ['a killed deploy set after a failed one, then another withdrew', {
      versions: [at(missed({ properties: { [KEY]: blocked(false) } })), at(missed({ properties: { Description: 'x' } })), at(held())],
      segments: [operation('UPDATE', held(), { Description: 'x' })],
    }],
    ['a killed deploy set after a failed one, then another took back', {
      savedAt: 60_000,
      versions: [at(missed({ properties: { [KEY]: blocked(false) } })), at(missed()), at(held())],
      segments: [operation('UPDATE', held())],
    }],
    ['a killed deploy set between two failed ones, and another took back', {
      versions: [at(missed()), at(missed({ properties: { [KEY]: blocked(false) } })), at(missed()), at(held())],
      segments: [operation('UPDATE', held()), { ...operation('UPDATE', missed()), timestamp: 2, runId: 'two' }],
    }],
    ['a killed deploy set after a failed one, in a version that holds the plaintext of a later secret', {
      now: missed({ properties: { Description: 'two', P: '***' } }),
      versions: [at(missed({ properties: { P: 'x', [KEY]: blocked(false) } })), at(held())],
      segments: [operation('UPDATE', held(), { Description: 'x' })],
    }],
    ['a killed deploy set after a failed one, with no version left before it', {
      versions: [at(missed({ properties: { [KEY]: blocked(false) } }))],
      segments: [operation('UPDATE', held(), { Description: 'x' })],
    }],
    ['a killed deploy set after a failed one, with an unreadable version before it', {
      versions: [at(missed({ properties: { [KEY]: blocked(false) } })), new Error('no')],
      segments: [operation('UPDATE', held(), { Description: 'x' })],
    }],
    ['a killed deploy set after a failed one, when only the second read answers', {
      failing: 1,
      versions: [at(missed({ properties: { [KEY]: blocked(false) } })), at(held())],
      segments: [operation('UPDATE', held(), { Description: 'x' })],
    }],
    ['the same, of a resource without evidence that it is the same', {
      instance: undefined,
      versions: [at(missed({ properties: { [KEY]: blocked(false) } })), at(held())].map((v) => ({ ...v, stackInstanceId: undefined })),
      segments: [operation('UPDATE', held(), { Description: 'x' })],
    }],
    ['a first failed deploy set, then a second withdrew', {
      segments: [
        operation('UPDATE', held(), { [KEY]: blocked(false) }),
        { ...operation('UPDATE', missed({ properties: { [KEY]: blocked(false) } })), timestamp: 2, runId: 'two' },
      ],
    }],
    ['a failed update attempted', {
      versions: [at(held())],
      segments: [{
        ...operation('UPDATE', missed()),
        operations: [],
        failedOperations: [{ logicalId: ID, changeType: 'UPDATE', resourceType: BUCKET, physicalId: 'r-1', attemptedProperties: { [KEY]: blocked(false) } }],
      } as never],
    }],
  ])('at a property %s', async (_name, setup) => {
    expect(await isKept({ now: missed(), versions: [], ...setup })).toBe(false);
  });
});

describe('a secret an earlier version holds', () => {
  const SECRET = 'hunter2';
  const said = (): string => JSON.stringify([logger.debug, logger.warn, logger.info].map((f) => f.mock.calls));
  const type = 'AWS::KMS::Key';
  const document = (Principal: string): Bag => ({ Statement: [{ Principal }] });
  const live = { Description: 'two', KeyPolicy: document('now') };
  const older = (properties: Bag, extra: Partial<ResourceState> = {}): ResourceState =>
    held({ resourceType: type, properties: { Description: 'one', ...properties }, observedProperties: { Description: 'one', KeyPolicy: document(SECRET) }, ...extra });
  const now = (properties: Bag = {}, extra: Partial<ResourceState> = {}): ResourceState =>
    missed({ resourceType: type, properties: { Description: 'two', ...properties }, ...extra });
  const run = async (setup: Setup): Promise<void> => {
    const { record } = await nextDeploy({ live, ...setup });
    expect(JSON.stringify(record) + said()).not.toContain(SECRET);
    expect(record.observedProperties?.['KeyPolicy']).toEqual(document('now'));
  };

  it('is the premise: the same value of a resource without one is kept', async () => {
    const { record } = await nextDeploy({ live, now: now(), versions: [at(older({}))] });
    expect(record.observedProperties?.['KeyPolicy']).toEqual(document(SECRET));
  });

  it.each(['***', '{{resolve:ssm-secure:p}}'])('does not come back once scrubbed to %s', async (mask) => {
    await run({ now: now({ P: mask }), versions: [at(older({ P: SECRET }))] });
  });

  it('does not come back when another resource was scrubbed', async () => {
    const other = (P: string): Records => ({ S: base({ physicalId: 's', properties: { P }, observedProperties: {} }) });
    await run({ now: now(), others: other('***'), versions: [at(older({}), {}, other(SECRET))] });
  });

  it('does not come back when only a version in between holds the mask', async () => {
    const other = (P: string): Records => ({ S: base({ physicalId: 's', properties: { P }, observedProperties: {} }) });
    await run({ now: now(), versions: [at(now(), {}, other('***')), at(older({}), {}, other(SECRET))] });
  });

  it.each<[string, Partial<ResourceState>, Bag]>([
    ['a mask', {}, { P: '***' }],
    ['a reference', {}, { P: '{{resolve:secretsmanager:s}}' }],
    ['a position', { noEchoLeaves: [['P']] }, { P: 'x' }],
  ])('is not taken at a key that may echo %s of the same record', async (_name, extra, properties) => {
    await run({ now: now(properties, extra), versions: [at(older(properties, extra))] });
  });

  it.each<[string, Bag, Bag]>([
    ['another key', { P: SECRET }, { Q: '***' }],
    ['a member of the same key', { P: SECRET }, { P: { a: '***' } }],
    ['another item of a list', { L: [SECRET] }, { L: ['x', '***'] }],
  ])('does not come back once moved to %s and masked', async (_name, was, is) => {
    await run({ now: now(is), versions: [at(older(was))] });
    await run({ now: now(), versions: [at(now(is)), at(older(was))] });
  });

  it.each<[string, Bag, Bag]>([
    ['scrubbed', { P: SECRET }, { P: '***' }],
    ['moved to another key and masked', { P: SECRET }, { Q: '***' }],
  ])('does not come back from the journal once %s', async (_name, was, is) => {
    const failed = { ...operation('UPDATE', older(was), now(is).properties) };
    await run({ now: now(is), versions: [], segments: [failed] });
    const killed = now({ Description: 'x', ...is });
    await run({ now: killed, versions: [at(now(is)), at(older(was))], segments: [failed] });
    await run({ now: now(), versions: [], segments: [failed] });
  });

  it.each([[[]], [['Q']]])('does not come back from the journal when only a killed deploy held the mask (unsettled: %j)', async (unsettledProperties) => {
    const failed = operation('UPDATE', older({ P: SECRET }), { Description: 'x' });
    await run({ now: now(), versions: [at(now({ Q: '***' }, { unsettledProperties }))], segments: [failed] });
  });

  it('is looked for in a journaled record without properties too', async () => {
    const failed = operation('UPDATE', older({}, { properties: undefined as never }), { Description: 'x' });
    await run({ now: now({ P: '***' }), versions: [], segments: [failed] });
  });

  it('leaves a journaled baseline as it was when the secret was one then too', async () => {
    const segments = [operation('UPDATE', older({ P: '***' }), now({ P: '***' }).properties)];
    const { record } = await nextDeploy({ live, now: now({ P: '***' }), versions: [], segments });
    expect(record.observedProperties?.['KeyPolicy']).toEqual(document(SECRET));
  });

  it('does not come back once moved to another resource and masked', async () => {
    const others = { S: base({ physicalId: 's', properties: { P: '***' }, observedProperties: {} }) };
    await run({ now: now(), others, versions: [at(older({ P: SECRET }))] });
  });

  it('does not come back when only a failed update attempted it as a secret', async () => {
    const failed = {
      ...operation('UPDATE', now()),
      operations: [],
      failedOperations: [{ logicalId: ID, changeType: 'UPDATE', resourceType: type, physicalId: 'r-1', attemptedProperties: { Tag: '{{resolve:secretsmanager:s}}' } }],
    } as never;
    await run({ now: now(), versions: [at(older({ P: SECRET }))], segments: [failed] });
  });

  it('does not come back when a reference that was there names another secret now', async () => {
    const other = (P: string): Records => ({ S: base({ physicalId: 's', properties: { P }, observedProperties: {} }) });
    await run({ now: now(), others: other('{{resolve:ssm:b}}'), versions: [at(older({ P: SECRET }), {}, other('{{resolve:ssm:a}}'))] });
    const failed = operation('UPDATE', older({ P: SECRET, Q: '{{resolve:ssm:a}}' }), now({ Q: '{{resolve:ssm:b}}' }).properties);
    await run({ now: now({ Q: '{{resolve:ssm:b}}' }), versions: [], segments: [failed] });
  });

  it.each<[string, Partial<Setup>]>([
    ['a failed create of another resource', {
      segments: [{
        ...operation('CREATE', now()),
        operations: [],
        failedOperations: [{ logicalId: 'S', changeType: 'CREATE', resourceType: BUCKET, attemptedProperties: { P: '{{resolve:ssm-secure:p}}' } }],
      } as never],
    }],
    ['an output', { outputs: { O: '***' } }],
    ['the template of this deploy', { template: { Resources: { S: { Properties: { P: { 'Fn::Join': ['', ['{{resolve:secretsmanager:', { Ref: 'X' }, '}}']] } } } } } }],
    ['a NoEcho parameter of this deploy', { template: { Parameters: { P: { Type: 'String', NoEcho: true } }, Resources: {} } }],
    ['an output of a version in between', { versions: [{ ...at(now()), outputs: { O: '***' } } as never, at(older({ P: SECRET }))] }],
  ])('does not come back when only %s holds it as one', async (_name, setup) => {
    await run({ now: now(), versions: [at(older({ P: SECRET }))], ...setup });
  });

  it.each([true, undefined])('does not come back when only the deploy itself used it as one (%s)', async (usedSecret) => {
    await run({ now: now(), versions: [at(older({}))], usedSecret });
  });

  it.each<[string, Bag]>([
    ['another member', { Statement: [{ Principal: SECRET }, { Principal: 'new' }] }],
    ['another value', document('now')],
  ])('beside one, leaves a journaled baseline after two failed deploys as it was, with %s in AWS', async (_name, KeyPolicy) => {
    const others = { S: base({ physicalId: 's', properties: { P: '***' }, observedProperties: {} }) };
    const segments = [operation('UPDATE', older({}), now().properties), { ...operation('UPDATE', now()), timestamp: 2, runId: 'two' }];
    const { record } = await nextDeploy({ live: { Description: 'two', KeyPolicy }, now: now(), others, usedSecret: true, versions: [at(now()), at(older({}))], segments });
    expect(record.observedProperties?.['KeyPolicy']).toEqual(document(SECRET));
  });

  it.each<[string, Bag, unknown[]]>([
    ['a secret new on the record, one member less', { P: '***' }, ['A']],
    ['a secret new on the record, one member more', { P: '***' }, ['A', 'B', 'N']],
    ['a text that only looks like a mask', { P: '*** staging ***' }, ['A', 'N']],
  ])('leaves what the user accepted in a journaled baseline: %s', async (_name, is, KeyPolicy) => {
    const accepted = older({}, { observedProperties: { Description: 'one', KeyPolicy: ['A', 'B'] } });
    const { record } = await nextDeploy({
      live: { Description: 'two', KeyPolicy }, now: now(is), versions: [], segments: [operation('UPDATE', accepted, now(is).properties)],
    });
    expect(record.observedProperties?.['KeyPolicy']).toEqual(['A', 'B']);
  });

  it('does not hide a text that is still in the open inside another one', async () => {
    const accepted = held({ resourceType: type, properties: { Description: 'production' }, observedProperties: { KeyPolicy: document('role/production-app') } });
    const is = { Description: '*** production ***' };
    const { record } = await nextDeploy({
      live: { ...is, KeyPolicy: document('*') }, now: missed({ resourceType: type, properties: is }), versions: [], segments: [operation('UPDATE', accepted, is)],
    });
    expect(record.observedProperties?.['KeyPolicy']).toEqual(document('role/production-app'));
  });

  it('is no reason to report text AWS still answers', async () => {
    const others = { S: base({ physicalId: 's', properties: { P: '***' }, observedProperties: {} }) };
    const accepted = { Description: 'two', KeyPolicy: document(SECRET) };
    const two = [operation('UPDATE', older({}), now().properties), { ...operation('UPDATE', now()), timestamp: 2, runId: 'two' }];
    for (const segments of [undefined, two]) {
      const { record } = await nextDeploy({ live: accepted, now: now(), others, versions: [at(now()), at(older({}))], segments });
      expect(record.observedProperties).toEqual(accepted);
      expect(logger.debug).not.toHaveBeenCalledWith(expect.stringContaining('AWS differs'));
    }
  });

  it('may have been elsewhere, so only what cannot repeat it is kept', async () => {
    const others = { S: base({ physicalId: 's', properties: { P: '***' }, observedProperties: {} }) };
    expect(await isKept({ now: missed(), others, versions: [at(held())] })).toBe(true);
    const same = { Name: 'n' };
    const setup = {
      now: missed({ properties: { Description: 'two', ...same } }), others,
      versions: [at(held({ properties: { Description: 'one', ...same }, observedProperties: { [KEY]: { Of: 'n' } } }))],
      live: { Description: 'two', ...same, [KEY]: { Of: 'other' } },
    };
    expect((await nextDeploy(setup)).record.observedProperties?.[KEY]).toEqual({ Of: 'n' });
  });

  it('is not taken when only the earlier record had it', async () => {
    await run({ now: now(), versions: [at(older({ P: '***' }))] });
  });

  it('is not carried at a key only drift reads', async () => {
    const carried = async (P: Bag): Promise<unknown> => {
      const setup = { now: now(P), versions: [at(older(P))], live: { Description: 'two', ...P }, driftOnly: ['KeyPolicy'] };
      return (await nextDeploy(setup)).record.observedProperties?.['KeyPolicy'];
    };
    expect(await carried({})).toEqual(document(SECRET));
    expect(await carried({ P: '***' })).toBeUndefined();
  });

  it('is not taken from a sibling that has gone since', async () => {
    const own = { LifecycleHookName: 'own', LifecycleTransition: 'launch' };
    const group = { resourceType: 'AWS::AutoScaling::AutoScalingGroup', properties: { LifecycleHookSpecificationList: [own], Cooldown: '1' } };
    const hook: Records = {
      Hook: base({
        resourceType: 'AWS::AutoScaling::LifecycleHook', physicalId: 'r-1|theirs',
        properties: { LifecycleHookName: 'theirs', LifecycleTransition: 'launch', NotificationMetadata: '***', AutoScalingGroupName: 'r-1' },
      }),
    };
    const theirs = { LifecycleHookName: 'theirs', LifecycleTransition: 'launch', NotificationMetadata: SECRET };
    const { record } = await nextDeploy({
      now: missed(group),
      versions: [at(held({ ...group, observedProperties: { LifecycleHookSpecificationList: [own, theirs], Cooldown: '1' } }), {}, hook)],
      live: { LifecycleHookSpecificationList: [{ ...own, HeartbeatTimeout: 60 }], Cooldown: '1' },
    });
    expect(record.observedProperties).toEqual({ LifecycleHookSpecificationList: [{ ...own, HeartbeatTimeout: 60 }], Cooldown: '1' });
  });
});

describe('the versions are read', () => {
  it('for no record that holds a baseline, had none to hold, or was refused one', async () => {
    for (const now of [held(), base(), missed({ observedBaselineRefused: true })]) {
      expect((await nextDeploy({ now, versions: [at(held())] })).asked).toBe(0);
    }
  });

  it('not when the journal answers, though its deploy saved the state once more', async () => {
    const setup = { now: missed(), versions: [at(held())], segments: [operation('UPDATE', held())], savedAt: 900 };
    expect((await nextDeploy(setup)).asked).toBe(0);
  });

  it('when a killed deploy came after the one the journal holds, keeping its baseline either way', async () => {
    const segments = [operation('UPDATE', held(), { Description: 'x' })];
    const other = missed({ properties: { Description: 'x' } });
    for (const versions of [[at(other), at(held())], [at(other), at(undefined)], [at(other), new Error('no')], []]) {
      const { record, asked } = await nextDeploy({ now: missed(), versions, segments });
      expect(asked).toBe(1);
      expect(record.observedProperties?.[KEY]).toEqual(blocked(true));
    }
  });

  it('not while AWS refuses the read of the resource, in any deploy', async () => {
    for (const updated of [undefined, { Description: 'three' }]) {
      const { record, asked } = await nextDeploy({ now: missed(), versions: [at(held())], failing: 9, updated });
      expect(asked).toBe(0);
      expect(record).not.toHaveProperty('observedProperties');
    }
  });

  it('without waiting for a refresh that stalls, once an update read the resource', async () => {
    const { record } = await nextDeploy({ now: missed(), versions: [at(held())], stalls: true, updated: { Description: 'three' } });
    expect(record.observedProperties?.[KEY]).toEqual(blocked(true));
  });

  it('when only the read after an update answers', async () => {
    const { record } = await nextDeploy({ now: missed(), versions: [at(held())], failing: 1, updated: { Description: 'three' } });
    expect(record.observedProperties?.[KEY]).toEqual(blocked(true));
  });

  it('up to a failure, keeping what was found before it', async () => {
    const { record } = await nextDeploy({
      now: missed(),
      others: { Other: missed({ physicalId: 'o' }) },
      versions: [at(held(), {}, { Other: missed({ physicalId: 'o' }) }), new Error('no')],
    });
    expect(record.observedProperties?.[KEY]).toEqual(blocked(true));
  });

  it('past a malformed snapshot, for the other records', async () => {
    const { reads } = await nextDeploy({
      now: missed(),
      others: { Other: missed({ physicalId: 'o' }) },
      versions: [at(held({ observedProperties: null as never }), {}, { Other: missed({ physicalId: 'o' }) }), at(held(), {}, { Other: held({ physicalId: 'o' }) })],
    });
    expect(reads).toBe(2);
    expect(logger.debug).not.toHaveBeenCalledWith(expect.stringContaining('earlier versions of the state'));
  });

  it('only until every baseline is found', async () => {
    expect((await nextDeploy({ now: missed(), versions: [at(held()), at(held()), at(held())] })).reads).toBe(1);
  });

  it('with a failure that is logged without stopping the deploy', async () => {
    const { record } = await nextDeploy({ now: missed(), versions: [new Error('no')] });
    expect(record.observedProperties).toBeDefined();
    expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining('earlier versions of the state'));
  });
});

it('names every type whose provider replaces a resource by itself without an id AWS assigns', () => {
  const root = fileURLToPath(new URL('../../../src/provisioning/providers/', import.meta.url));
  const files = (readdirSync(root, { recursive: true }) as string[]).filter((f) => f.endsWith('.ts'));
  const replacing = files
    .filter((f) => /wasReplaced(?:: (?!false|boolean)|,)/.test(readFileSync(join(root, f), 'utf8')))
    .sort();
  // A new entry needs a type in REPLACED_BY_PROVIDER_TYPES unless a replacement changes its
  // physical id or an attribute of DELETE_IDENTITY_ATTRIBUTES.
  expect(replacing).toEqual([
    'acm-certificate/update.ts',
    'apigateway/resource-deployment.ts',
    'custom-resource/create-update.ts',
    'ec2/route.ts',
    'ec2/sg-ingress-update.ts',
    'iam-managed-policy/update.ts',
    'iam-role/update.ts',
    'route53/record-set.ts',
    'sns-subscription-provider.ts',
    'wait-condition-handle-provider.ts',
  ]);
  expect([...REPLACED_BY_PROVIDER_TYPES].sort()).toEqual([
    'AWS::EC2::Route', 'AWS::EC2::SecurityGroupIngress', 'AWS::Route53::RecordSet',
  ]);
});

describe('whether the deploy used a secret', () => {
  const bag = (): Map<string, string> => new Map([['hunter2', '{{resolve:ssm-secure:p}}']]);
  const judge = (fill: (run: SecretsRunState, outputs: OutputsRunState) => void, inheritedSecrets?: Map<string, string>): boolean => {
    const [run, outputs] = [new SecretsRunState(), new OutputsRunState()];
    fill(run, outputs);
    return usedSecret(run, { options: { inheritedSecrets }, outputsRun: () => outputs } as never);
  };
  const named = (): Map<string, string> => {
    const only = new Map<string, string>();
    recordLogOnlyValue(only, 'hunter2');
    return only;
  };

  it('is no without one', () => {
    expect(judge((run) => void run.perResourceSecrets.set('R', new Map()))).toBe(false);
  });

  it.each<[string, (run: SecretsRunState, outputs: OutputsRunState) => void]>([
    ['a resource', (run) => void run.perResourceSecrets.set('S', bag())],
    ['a resource, for printing only', (run) => void run.perResourceSecrets.set('S', named())],
    ['a name', (run) => void run.secretNameNeedles.set('S', named())],
    ['an output', (_run, outputs) => void (outputs.outputSecrets = bag())],
    ['an output that read a part of one', (_run, outputs) => void outputs.outputsPrintingBags.push(named())],
    ['an output not folded yet', (_run, outputs) => void outputs.outputsPassSecretMaps.push(bag())],
    ['a condition', (run) => void (run.conditionsPassSecrets = bag())],
    ['a parameter', (run) => void (run.fingerprintNoEchoValues = named())],
  ])('is yes from %s', (_name, fill) => {
    expect(judge(fill)).toBe(true);
  });

  it('is yes from the parent stack', () => {
    expect(judge(() => undefined, bag())).toBe(true);
  });
});
