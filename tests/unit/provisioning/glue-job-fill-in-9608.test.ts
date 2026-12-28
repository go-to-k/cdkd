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

vi.mock('@aws-sdk/client-secrets-manager', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-secrets-manager')>()),
  SecretsManagerClient: class {
    config = { region: async () => 'us-east-1' };
    send = async (): Promise<unknown> => ({ SecretString: 'secret-one' });
    destroy(): void {}
  },
}));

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
  const changed = Object.keys({ ...properties, ...before.properties }).filter(
    (key) => JSON.stringify(properties[key]) !== JSON.stringify(before.properties[key])
  );
  await p.update(ID, NAME, TYPE, properties, before.properties, {
    changedProperties: new Set(changed),
    ...context,
  });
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

describe('a setting changed by hand before a deploy of a tag alone', () => {
  const DECLARED: Bag = {
    GlueVersion: '5.0',
    MaxRetries: 1,
    Timeout: 60,
    LogUri: 's3://b/log',
    DefaultArguments: { '--a': '1' },
    Connections: { Connections: ['c1'] },
    ExecutionProperty: { MaxConcurrentRuns: 2 },
    WorkerType: 'G.1X',
    NumberOfWorkers: 2,
    ExecutionClass: 'STANDARD',
  };
  const BY_HAND: Record<string, Bag> = {
    Role: { Role: 'arn:aws:iam::123456789012:role/other' },
    'Command.ScriptLocation': { Command: { ...COMMAND, PythonVersion: '3', ScriptLocation: 's3://b/y.py' } },
    Description: { Description: 'by hand' },
    LogUri: { LogUri: 's3://b/other' },
    DefaultArguments: { DefaultArguments: { '--a': '2' } },
    NonOverridableArguments: { NonOverridableArguments: { '--n': '1' } },
    Connections: { Connections: { Connections: ['c2'] } },
    MaxRetries: { MaxRetries: 5 },
    Timeout: { Timeout: 90 },
    ExecutionProperty: { ExecutionProperty: { MaxConcurrentRuns: 9 } },
    NotificationProperty: { NotificationProperty: { NotifyDelayAfter: 7 } },
    GlueVersion: { GlueVersion: '4.0' },
    workers: { NumberOfWorkers: 4, MaxCapacity: 4, AllocatedCapacity: 4 },
    MaxCapacity: { MaxCapacity: 5, AllocatedCapacity: 5 },
    SecurityConfiguration: { SecurityConfiguration: 'sc' },
    ExecutionClass: { ExecutionClass: 'FLEX' },
    JobMode: { JobMode: 'NOTEBOOK' },
    JobRunQueuingEnabled: { JobRunQueuingEnabled: true },
    MaintenanceWindow: { MaintenanceWindow: 'Sun:10' },
    SourceControlDetails: { SourceControlDetails: { Provider: 'GITHUB' } },
  };

  it.each(
    [{}, DECLARED].flatMap((shape) =>
      Object.keys(BY_HAND).map((name) => [name, shape === DECLARED ? 'declared' : 'undeclared', shape] as const)
    )
  )('%s, beside settings %s, is reported as before the deploy', async (name, _how, shape) => {
    create(base(shape));
    const before = await recordOf(base(shape));
    job = { ...job, ...BY_HAND[name] };
    const reported = await drift(before);
    const now = await deploy(before, base({ ...shape, ...OTHER_TAG }));
    expect(updates).toEqual([]);
    expect(await drift(now)).toEqual(reported);
    // Drift never reports source control; AWS keeps the capacity equal to declared workers.
    const silent = name === 'SourceControlDetails' || (name === 'MaxCapacity' && shape === DECLARED);
    expect(reported.length > 0).toBe(!silent);
  });

  it('is recorded where the baseline of an earlier cdkd has no such key', async () => {
    create(base());
    const before = await recordOf(base());
    const { MaintenanceWindow: _none, ...older } = before.observedProperties!;
    job = { ...job, MaintenanceWindow: 'Sun:10', MaxRetries: 5 };
    const now = await deploy({ ...before, observedProperties: older }, base(OTHER_TAG));
    expect(now.observedProperties).toMatchObject({ MaintenanceWindow: 'Sun:10', MaxRetries: 0 });
  });

  it('stays the baseline where it was accepted', async () => {
    create(base());
    job = { ...job, MaxCapacity: 5, AllocatedCapacity: 5 };
    const now = await deploy(await recordOf(base()), base(OTHER_TAG));
    expect(now.observedProperties!['MaxCapacity']).toBe(5);
    expect(await drift(now)).toEqual([]);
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

  const REF = '{{resolve:secretsmanager:s}}';
  const args = (value: string): Bag => ({ DefaultArguments: { '--p': value } });
  it.each([
    ['the same value', REF, 'secret-one'],
    ['a rotated value', REF, 'secret-two'],
    ['a value embedded in text', `jdbc:u:${REF}@h`, 'jdbc:u:secret-two@h'],
    ['a NoEcho value', '***', 'secret-one'],
  ])('sends a secret again with a tag: %s', async (_name, recorded, value) => {
    create(base(args('secret-one')));
    await provider().update(ID, NAME, TYPE, base({ ...args(value), ...OTHER_TAG }), base(args(recorded)), {
      changedProperties: new Set(['Tags']),
    });
    expect(updates).toHaveLength(1);
    expect(job['DefaultArguments']).toEqual({ '--p': value });
  });

  it.each<[string, Bag, number]>([
    ['a baseline that holds a secret', { restoredObservedProperties: args(REF) }, 1],
    ['a baseline without one', { restoredObservedProperties: args('x') }, 0],
    ['no baseline and no record, which could hold one', {}, 1],
    ['no baseline, a record without one', { recordSecretProperties: new Set() }, 0],
    ['no baseline, a record with one', { recordSecretProperties: new Set(['DefaultArguments']) }, 1],
    ['a baseline without one, a record with one',
      { restoredObservedProperties: args('x'), recordSecretProperties: new Set(['DefaultArguments']) }, 1],
    ['no baseline, a record with one in a tag', { recordSecretProperties: new Set(['Tags']) }, 0],
  ])('a rollback of a tag to %s', async (_name, context, sent) => {
    create(base({ ...args('x'), ...OTHER_TAG }));
    await provider().update(ID, NAME, TYPE, base(args('x')), base({ ...args('x'), ...OTHER_TAG }), {
      replayingState: true,
      ...context,
    });
    expect(updates).toHaveLength(sent);
  });

  it.each<[string, Bag, boolean]>([
    ['no secret', {}, false],
    ['a reference', args(REF), true],
  ])('a rollback of a tag on a job with no baseline and %s', async (_name, settings, sent) => {
    create(base({ ...settings, ...OTHER_TAG }));
    job['Description'] = 'handedit';
    const { observedProperties: _none, ...before } = await recordOf(base(settings));
    const now = { ...before, properties: base({ ...settings, ...OTHER_TAG }) };
    const p = provider();
    await replayRollback(
      [{
        logicalId: ID, changeType: 'UPDATE', resourceType: TYPE, physicalId: NAME,
        previousState: before, properties: now.properties, oldResourceRetained: false,
      }] as never,
      { [ID]: now }, 'S',
      { region: 'us-east-1', logger, providerRegistry: { getProviderFor: () => ({ provider: p }) }, recordEvent: () => {} } as unknown as RollbackExecutorContext,
      {}
    );
    expect(tags).toEqual(base()['Tags']);
    expect(updates).toHaveLength(Number(sent));
    expect(job['Description']).toBe(sent ? 'one' : 'handedit');
  });

  it('keeps what its deploy filled in when the rollback then sends only tags', async () => {
    const p = provider();
    create(base());
    await p.update(ID, NAME, TYPE, base({ Description: 'two' }), base());
    const previousBaseline = { ...(await live(base())), GlueVersion: 'earlier' };
    const read = async (): Promise<Bag> =>
      (await p.readCurrentState!(NAME, ID, TYPE, base(), { afterOwnWrite: true, previousBaseline })) as Bag;
    const tagsAlone = (context: Bag): Promise<unknown> =>
      p.update(ID, NAME, TYPE, base(), base(OTHER_TAG), { restoredObservedProperties: {}, ...context });
    await tagsAlone({ replayingState: true });
    expect((await read())['GlueVersion']).toBe('6.0');
    expect(await p.getMirroredMembers!(TYPE, base(), [], await read())).toHaveLength(1);
    await tagsAlone({});
    expect((await read())['GlueVersion']).toBe('earlier');
    expect(await p.getMirroredMembers!(TYPE, base(), [base({ Description: 'x' })], await read())).toEqual([]);
  });

  it('takes only the Python version AWS fills in as its own', async () => {
    const before = await record();
    const [member] = await provider().getMirroredMembers!(
      TYPE, base({ Description: 'two' }), [before.properties], await live(before.properties)
    );
    expect(['3', '2', '3.9', undefined].map((value) => member!.holdsDeclared(value))).toEqual([true, false, false, false]);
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
