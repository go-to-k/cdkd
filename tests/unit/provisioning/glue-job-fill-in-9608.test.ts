/**
 * go-to-k/cdkd#9608: a job created without `GlueVersion` holds no worker settings and Python 2, and
 * any `UpdateJob` fills them in. The fake below answers what AWS answered for each shape.
 */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  GetJobCommand,
  GetTagsCommand,
  TagResourceCommand,
  UntagResourceCommand,
  UpdateJobCommand,
} from '@aws-sdk/client-glue';

vi.mock('../../../src/utils/logger.js', () => {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => logger };
  return { getLogger: () => logger };
});

import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import { buildRevertNewProperties } from '../../../src/cli/commands/drift/revert-payload.js';
import { ObservedCapture } from '../../../src/deployment/deploy-engine/observed-capture.js';
import { buildReadCurrentStateContext } from '../../../src/deployment/read-current-state-context.js';
import { replayRollback, type RollbackExecutorContext } from '../../../src/deployment/rollback-executor.js';
import { GlueJobProvider } from '../../../src/provisioning/providers/glue-provider.js';
import type { ResourceState } from '../../../src/types/state.js';

type Bag = Record<string, unknown>;
const ID = 'Job';
const TYPE = 'AWS::Glue::Job';
const NAME = 'job-1';
const COMMAND = { Name: 'glueetl', ScriptLocation: 's3://b/x.py' };
const base = (more: Bag = {}): Bag => ({
  Name: NAME,
  Role: 'arn:aws:iam::123456789012:role/r',
  Description: 'one',
  Command: COMMAND,
  Tags: { team: 'core', color: 'red' },
  ...more,
});

const DPU: Record<string, number> = { 'G.1X': 1, 'G.2X': 2 };
let job: Bag;
let tags: Record<string, string>;
let updates: Bag[];

/** `CreateJob` without a version counts one unit more than the workers hold. */
function create(p: Bag): void {
  const { Tags, ...settings } = p;
  const versioned = settings['GlueVersion'] !== undefined;
  const command = { ...(settings['Command'] as Bag) };
  command['PythonVersion'] ??= versioned ? '3' : '2';
  const workers = settings['WorkerType'] as string | undefined;
  const capacity = workers
    ? DPU[workers]! * (settings['NumberOfWorkers'] as number) + (versioned ? 0 : 1)
    : ((settings['MaxCapacity'] as number | undefined) ?? 10);
  job = {
    GlueVersion: '6.0',
    Timeout: 480,
    ...settings,
    Command: command,
    MaxCapacity: capacity,
    AllocatedCapacity: capacity,
    ...(versioned && !workers && { WorkerType: 'G.1X', NumberOfWorkers: capacity }),
  };
  tags = { ...(Tags as Record<string, string>) };
}

/** `UpdateJob` replaces every setting. */
function update(p: Bag): void {
  updates.push(p);
  create({ GlueVersion: '6.0', ...p, Name: NAME, Tags: tags });
}

function provider(): GlueJobProvider {
  const p = new GlueJobProvider();
  const send = async (command: unknown): Promise<unknown> => {
    if (command instanceof GetJobCommand) return { Job: structuredClone(job) };
    if (command instanceof GetTagsCommand) return { Tags: { ...tags } };
    if (command instanceof UpdateJobCommand) update(command.input.JobUpdate as Bag);
    if (command instanceof TagResourceCommand) tags = { ...tags, ...command.input.TagsToAdd };
    if (command instanceof UntagResourceCommand) {
      tags = Object.fromEntries(Object.entries(tags).filter(([k]) => !command.input.TagsToRemove!.includes(k)));
    }
    return {};
  };
  p.client = { send, config: { region: async () => 'us-east-1' } } as never;
  p.createClient = p.client;
  p.cachedAccountId = '123456789012';
  return p;
}

const live = async (properties: Bag): Promise<Bag> =>
  (await provider().readCurrentState!(NAME, ID, TYPE, properties)) as Bag;
const recordOf = async (properties: Bag): Promise<ResourceState> => ({
  physicalId: NAME,
  resourceType: TYPE,
  properties,
  observedProperties: await live(properties),
  attributes: {},
  dependencies: [],
});
async function drift(record: ResourceState): Promise<string[]> {
  const changes = await computeDriftChanges({
    resource: record,
    logicalId: ID,
    provider: provider(),
    comparisonBaseline: record.observedProperties!,
    aws: await live(record.properties),
    resolvePrincipalUniqueId: async () => undefined,
    readContext: buildReadCurrentStateContext({ resources: { [ID]: record } } as never, ID),
  });
  return changes.map((c) => c.path).sort();
}

const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), setLevel: vi.fn(), child: () => logger } as never;
async function deploy(before: ResourceState, properties: Bag, context?: Bag): Promise<ResourceState> {
  const p = provider();
  await p.update(ID, NAME, TYPE, properties, before.properties, context);
  const capture = new ObservedCapture({
    logger,
    options: { captureObservedState: true, dryRun: false },
    resolver: {} as never,
    providerRegistry: { getProviderFor: () => ({ provider: p, provisionedBy: 'sdk' }) } as never,
    printingSecretsFor: () => undefined,
    fingerprintNoEchoValues: () => undefined,
    provenanceCapture: () => ({ drainProvenanceCaptures: async () => 0 }) as never,
    usedSecret: () => false,
  });
  const { observedProperties: was, ...rest } = before;
  const now: ResourceState = { ...structuredClone(rest), properties };
  capture.kickOffObservedCapture(
    p, ID, NAME, TYPE, properties,
    { afterOwnWrite: true, previousProperties: before.properties, previousBaseline: was! },
    undefined, undefined, { sent: [], inPlace: true }
  );
  await capture.drainObservedCaptures({ [ID]: now }, { [ID]: structuredClone(before) });
  return now;
}
/** What `cdkd drift --revert` sends: AWS's bag with the drifted keys put back. */
async function revert(record: ResourceState, paths: string[]): Promise<void> {
  const read = await live(record.properties);
  const desired = buildRevertNewProperties(
    paths.map((path) => ({ path })) as never, record.observedProperties!, read
  );
  await provider().update(ID, NAME, TYPE, desired, read, { desiredFromAwsReadback: true });
}

const SHAPES: Record<string, Bag> = {
  'nothing declared': {},
  'a capacity': { MaxCapacity: 5 },
  'workers': { WorkerType: 'G.2X', NumberOfWorkers: 2 },
  'Python 3': { Command: { ...COMMAND, PythonVersion: '3' } },
  'Python 2': { Command: { ...COMMAND, PythonVersion: '2' } },
  'a version': { GlueVersion: '6.0' },
};
const OTHER_TAG = { Tags: { team: 'core', color: 'blue' } };

beforeEach(() => {
  updates = [];
});

describe.each(Object.keys(SHAPES))('a job declaring %s', (name) => {
  const shape = SHAPES[name]!;
  const start = async (): Promise<ResourceState> => {
    create(base(shape));
    return recordOf(base(shape));
  };

  it('is sent no UpdateJob for a tag, by a deploy, a revert or a rollback', async () => {
    const before = await start();
    const now = await deploy(before, base({ ...shape, ...OTHER_TAG }));
    expect(tags).toEqual(OTHER_TAG.Tags);
    expect(await drift(now)).toEqual([]);

    tags = { ...tags, color: 'handedit' };
    expect(await drift(now)).toEqual(['Tags']);
    await revert(now, ['Tags']);
    expect(tags).toEqual(OTHER_TAG.Tags);
    expect(await drift(now)).toEqual([]);

    const state = { [ID]: now };
    const p = provider();
    const result = await replayRollback(
      [{
        logicalId: ID, changeType: 'UPDATE', resourceType: TYPE, physicalId: NAME,
        previousState: before, properties: now.properties, oldResourceRetained: false,
      }] as never,
      state, 'S',
      { region: 'us-east-1', logger, providerRegistry: { getProviderFor: () => ({ provider: p }) }, recordEvent: () => {} } as unknown as RollbackExecutorContext,
      {}
    );
    expect(result.failures).toBe(0);
    expect(tags).toEqual(base()['Tags']);
    expect(await drift(state[ID])).toEqual([]);
    expect(updates).toEqual([]);
  });

  it('has no drift after an update of a setting, deployed, reverted or rolled back', async () => {
    const before = await start();
    const now = await deploy(before, base({ ...shape, Description: 'two' }));
    expect(updates).toHaveLength(1);
    expect(await drift(now)).toEqual([]);

    const state = { [ID]: now };
    const p = provider();
    await replayRollback(
      [{
        logicalId: ID, changeType: 'UPDATE', resourceType: TYPE, physicalId: NAME,
        previousState: before, properties: now.properties, oldResourceRetained: false,
      }] as never,
      state, 'S',
      { region: 'us-east-1', logger, providerRegistry: { getProviderFor: () => ({ provider: p }) }, recordEvent: () => {} } as unknown as RollbackExecutorContext,
      {}
    );
    expect(job['Description']).toBe('one');
    expect(await drift(state[ID])).toEqual([]);

    const fresh = await start();
    job['Description'] = 'handedit';
    await revert(fresh, ['Description']);
    expect(job['Description']).toBe('one');
    expect(await drift(fresh)).toEqual([]);
  });

  it('still reports a capacity or Python version changed by hand', async () => {
    const record = await start();
    const { PythonVersion } = job['Command'] as Bag;
    job = { ...job, WorkerType: 'G.1X', NumberOfWorkers: 20, MaxCapacity: 20, AllocatedCapacity: 20 };
    expect(await drift(record)).toEqual(expect.arrayContaining(['MaxCapacity']));
    await start();
    job = { ...job, WorkerType: 'G.2X', NumberOfWorkers: 10 };
    expect((await drift(record)).length).toBeGreaterThan(0);
    await start();
    job['Command'] = { ...(job['Command'] as Bag), PythonVersion: PythonVersion === '3' ? '2' : '3' };
    expect(await drift(record)).toEqual(['Command.PythonVersion']);
    // A deploy of a tag alone sends no job setting, so it does not absorb the change either.
    expect(await drift(await deploy(record, base({ ...shape, ...OTHER_TAG })))).toEqual(['Command.PythonVersion']);
  });
});

describe('when UpdateJob is sent beside a tag change', () => {
  const record = async (): Promise<ResourceState> => {
    create(base());
    return recordOf(base());
  };

  it.each<[string, Bag, number]>([
    ['another key changed by the count of the engine', { changedProperties: new Set(['Tags', 'DefaultArguments']) }, 1],
    ['only the tag changed by that count', { changedProperties: new Set(['Tags']) }, 0],
    ['an earlier update left another key unsettled', { unsettledProperties: new Set(['Description']) }, 1],
    ['an earlier update left the tags unsettled', { unsettledProperties: new Set(['Tags']) }, 0],
  ])('%s', async (_name, context, sent) => {
    const before = await record();
    await provider().update(ID, NAME, TYPE, base(OTHER_TAG), before.properties, context);
    expect(updates).toHaveLength(sent);
  });

  it('an update that changes nothing still sends it', async () => {
    const before = await record();
    await provider().update(ID, NAME, TYPE, base(), before.properties);
    expect(updates).toHaveLength(1);
  });

  it('takes a secret recorded as its reference as unchanged where the engine says so', async () => {
    const args = (value: string): Bag => ({ DefaultArguments: { '--p': value } });
    create(base(args('plain')));
    const before = await recordOf(base(args('{{resolve:secretsmanager:s}}')));
    const p = provider();
    await p.update(ID, NAME, TYPE, base({ ...args('plain'), ...OTHER_TAG }), before.properties, {
      changedProperties: new Set(['Tags']),
    });
    expect(updates).toEqual([]);
    const mirrored = await p.getMirroredMembers!(
      TYPE, base({ ...args('plain'), ...OTHER_TAG }), [before.properties], await live(before.properties)
    );
    expect(mirrored).toEqual([]);
  });

  it('answers for an earlier process that sent it, by what the bags show', async () => {
    const before = await record();
    const read = await live(before.properties);
    const paths = async (from: Bag, to: Bag): Promise<unknown[]> =>
      (await provider().getMirroredMembers!(TYPE, to, [from], read)).map((m) => m.path);
    expect(await paths(base(), base({ Description: 'two' }))).toEqual([['Command', 'PythonVersion']]);
    expect(await paths(base(), base(OTHER_TAG))).toEqual([]);
    const python2 = { Command: { ...COMMAND, PythonVersion: '2' } };
    expect(await paths(base(python2), base({ ...python2, Description: 'two' }))).toEqual([]);
  });
});

describe('what AWS derived from the same capacity', () => {
  const NONE = { WorkerType: '', NumberOfWorkers: 0 };
  const G1X = { WorkerType: 'G.1X', NumberOfWorkers: 3 };
  it.each<[string, Bag, Bag, Bag, boolean]>([
    ['workers of the recorded capacity', {}, { ...NONE, MaxCapacity: 3 }, { ...G1X, MaxCapacity: 3 }, true],
    ['workers of another number', {}, { ...NONE, MaxCapacity: 3 }, { ...G1X, MaxCapacity: 4 }, false],
    ['workers of another type', {}, { ...NONE, MaxCapacity: 3 }, { ...G1X, WorkerType: 'G.2X', MaxCapacity: 3 }, false],
    ['workers the template declares', { WorkerType: 'G.1X' }, { ...NONE, MaxCapacity: 3 }, { ...G1X, MaxCapacity: 3 }, false],
    ['a capacity of the recorded workers', G1X, { ...G1X, MaxCapacity: 4 }, { ...G1X, MaxCapacity: 3 }, true],
    ['a capacity the template declares', { MaxCapacity: 4 }, { ...G1X, MaxCapacity: 4 }, { ...G1X, MaxCapacity: 3 }, false],
    ['a capacity beside other workers', G1X, { ...G1X, MaxCapacity: 4 }, { ...G1X, NumberOfWorkers: 2, MaxCapacity: 2 }, false],
    ['a capacity beside workers no side reads', {}, { MaxCapacity: 4 }, { MaxCapacity: 3 }, false],
    ['a capacity without workers', {}, { ...NONE, MaxCapacity: 4 }, { ...NONE, MaxCapacity: 3 }, false],
  ])('%s', async (_name, declared, baseline, aws, taken) => {
    const pair = await provider().canonicalizeDriftPair!(TYPE, baseline, aws, declared);
    expect(pair).toEqual({ baseline, aws: taken ? baseline : aws });
  });
});
