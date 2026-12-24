import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import { ObservedCapture } from '../../../src/deployment/deploy-engine/observed-capture.js';
import { buildReadCurrentStateContext } from '../../../src/deployment/read-current-state-context.js';
import { withRefreshedObservedBaseline } from '../../../src/deployment/rollback-executor/replay-observed-refresh.js';
import { keptUndeclaredKeys } from '../../../src/deployment/unsent-baseline.js';
import { withMirroredMembers } from '../../../src/deployment/mirrored-members.js';
import { getMirroredMembers } from '../../../src/provisioning/providers/dynamodb-globaltable/mirrored-reads.js';
import type { RollbackJournalSegment } from '../../../src/types/rollback-journal.js';
import type { ResourceState } from '../../../src/types/state.js';

const IN_US_EAST_1 = {
  dynamoDBClient: { config: { region: async () => 'us-east-1' } },
} as never;

/**
 * go-to-k/cdkd#8969: the read after a deploy or a rollback may hold a change made outside cdkd at a
 * key neither of them sent. `cdkd drift` keeps reporting it, and an ordinary deploy adds no report.
 *
 * go-to-k/cdkd#8986: a deploy that fails after its update leaves the earlier baseline in the journal
 * only, and the next deploy keeps it from there, whether or not it updates the resource itself.
 *
 * go-to-k/cdkd#9001: a killed deploy writes no journal, and a success deletes it, so the next deploy
 * keeps the earlier baseline from the versions of the state. `versioned-baseline-9001.test.ts` holds
 * the cases that must take none.
 *
 * Property twin of `CdkdCaptureBaseline.tla:270` (NoLaunderedDeclared).
 */

type Bag = Record<string, unknown>;
type Records = Record<string, ResourceState>;
const ID = 'R';
const NAME = 'r-1';
const ADMIN = 'arn:aws:iam::aws:policy/AdministratorAccess';
const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
let unknownPaths: string[] = [];
beforeEach(() => {
  vi.clearAllMocks();
  unknownPaths = [];
});

const record = (resourceType: string, properties: Bag, extra: Partial<ResourceState> = {}): ResourceState => ({
  physicalId: NAME,
  resourceType,
  properties,
  attributes: {},
  dependencies: [],
  ...extra,
});
const providerOf = (live: Bag) => ({
  readCurrentState: vi.fn(async () => structuredClone(live)),
  getDriftUnknownPaths: () => unknownPaths,
  getMirroredMembers: (type: string, declared: Bag, sentFrom: readonly Bag[], read: Bag) =>
    getMirroredMembers.call(IN_US_EAST_1, type, declared, sentFrom, read),
});

const captureOf = (provider: ReturnType<typeof providerOf>): ObservedCapture =>
  new ObservedCapture({
    logger,
    options: { captureObservedState: true, dryRun: false },
    resolver: {} as never,
    providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) } as never,
    printingSecretsFor: () => undefined,
    fingerprintNoEchoValues: () => undefined,
    provenanceCapture: () => ({ drainProvenanceCaptures: async () => 0 }) as never,
    usedSecret: () => false,
  });

/** An in-place update to `properties`, after which AWS answers `live`. */
async function deploy(state: Records, properties: Bag, live: Bag, siblings: Records = {}, extra: Partial<ResourceState> = {}): Promise<Records> {
  const before = state[ID]!;
  const provider = providerOf(live);
  const capture = captureOf(provider);
  const { observedProperties: _was, ...rest } = before;
  const now: Records = { ...structuredClone(siblings), [ID]: { ...structuredClone(rest), properties, ...extra } };
  capture.kickOffObservedCapture(
    provider as never, ID, before.physicalId, before.resourceType, properties,
    { afterOwnWrite: true }, undefined, undefined, { sent: [], inPlace: true }
  );
  await capture.drainObservedCaptures(now, structuredClone(state));
  expect(provider.readCurrentState).toHaveBeenCalledTimes(1);
  return now;
}

const segment = (before: ResourceState, properties: Bag, more: Partial<RollbackJournalSegment> = {}): RollbackJournalSegment => ({
  timestamp: 1,
  runId: 'one',
  reason: 'no-rollback-failure',
  initialDeploy: false,
  operations: [
    { logicalId: ID, changeType: 'UPDATE', resourceType: before.resourceType, physicalId: before.physicalId, previousState: structuredClone(before), properties },
  ],
  ...more,
});

/** What a deploy that failed after an in-place update to `properties` saves. */
function unfinished(state: Records, properties: Bag): Records {
  const { observedProperties: _was, ...rest } = structuredClone(state[ID]!);
  return { ...state, [ID]: { ...rest, properties, observedCaptureMissed: true } };
}

/** The deploy after it: `updated` when it updates the resource again. */
async function deployAfter(state: Records, segments: RollbackJournalSegment[], live: Bag, siblings: Records = {}, updated?: Bag, extra: Bag = {}, versions: Records[] = []): Promise<Records> {
  const provider = providerOf(live);
  const capture = captureOf(provider);
  // A sibling keeps its own baseline, so only the resource is refreshed.
  const others = Object.fromEntries(
    Object.entries(siblings).map(([id, other]) => [id, { ...structuredClone(other), observedProperties: structuredClone(other.properties) }])
  );
  const now: Records = { ...others, [ID]: structuredClone(state[ID]!) };
  capture.kickOffAutoRefreshObservedProperties(now, { stackInstanceId: 'i', ...extra }, segments, async function* () {
    for (const resources of versions) yield structuredClone({ stackInstanceId: 'i', resources });
  });
  const next: Records = updated === undefined ? now : { ...now, [ID]: { ...now[ID]!, properties: updated } };
  if (updated !== undefined) {
    capture.kickOffObservedCapture(
      provider as never, ID, NAME, state[ID]!.resourceType, updated,
      { afterOwnWrite: true }, undefined, undefined, { sent: [], inPlace: true }
    );
  }
  await capture.drainObservedCaptures(next, structuredClone(state));
  return next;
}

const failThenDeploy = (state: Records, properties: Bag, live: Bag, siblings: Records = {}): Promise<Records> =>
  deployAfter(unfinished(state, properties), [segment(state[ID]!, properties)], live, siblings);

const failTwiceThenUpdate = (state: Records, properties: Bag, live: Bag, siblings: Records = {}): Promise<Records> => {
  const middle = { ...state[ID]!.properties, Description: 'between' };
  const once = unfinished(state, middle);
  const last = { ...middle, Description: 'again' };
  const twice = unfinished(once, last);
  const segments = [segment(state[ID]!, middle), segment(once[ID]!, last, { timestamp: 2, runId: 'two' })];
  return deployAfter(twice, segments, live, siblings, properties);
};

const killThenDeploy = (state: Records, properties: Bag, live: Bag, siblings: Records = {}): Promise<Records> =>
  deployAfter(unfinished(state, properties), [], live, siblings, undefined, {}, [state]);

const killTwiceThenUpdate = (state: Records, properties: Bag, live: Bag, siblings: Records = {}): Promise<Records> => {
  const middle = { ...state[ID]!.properties, Description: 'between' };
  const once = unfinished(state, middle);
  const twice = unfinished(once, { ...middle, Description: 'again' });
  return deployAfter(twice, [], live, siblings, properties, {}, [twice, once, once, state, state]);
};

/** The journal of the second holds a record without a baseline; the first left only versions. */
const killThenFailThenDeploy = (state: Records, properties: Bag, live: Bag, siblings: Records = {}): Promise<Records> => {
  const once = unfinished(state, { ...state[ID]!.properties, Description: 'between' });
  return deployAfter(unfinished(once, properties), [segment(once[ID]!, properties)], live, siblings, undefined, {}, [once, state]);
};

/** Only versions hold what the first killed deploy sent; the journal holds the baseline. */
const failThenKillTwiceThenDeploy = (state: Records, properties: Bag, live: Bag, siblings: Records = {}): Promise<Records> => {
  const middle = { ...state[ID]!.properties, Description: 'between' };
  const failed = unfinished(state, middle);
  const killed = unfinished(failed, { ...middle, Description: 'again' });
  return deployAfter(unfinished(killed, properties), [segment(state[ID]!, middle)], live, siblings, undefined, {}, [killed, failed, state]);
};

/** The rollback of a deploy that had sent `forward`, after which AWS answers `live`. */
async function rollBack(state: Records, forward: Bag, live: Bag, siblings: Records = {}, routedTo?: 'sdk' | 'cc-api', forwardSnapshot?: Bag): Promise<Records> {
  const restored = structuredClone(state[ID]!);
  const provider = providerOf(live);
  const stateResources = { ...structuredClone(siblings), [ID]: { ...restored, properties: forward, ...(forwardSnapshot && { observedProperties: forwardSnapshot }) } };
  const next = await withRefreshedObservedBaseline(restored, {
    provider: provider as never,
    op: { logicalId: ID, resourceType: restored.resourceType, properties: forward },
    desiredProps: restored.properties,
    restored,
    stateResources,
    secrets: new Map(),
    noEcho: { substituted: [] },
    mask: (text) => text,
    logger,
    inScope: (fn) => fn(),
    capture: true,
    publicTokens: new Set(),
    ...(routedTo && { routedTo }),
  });
  expect(provider.readCurrentState).toHaveBeenCalledTimes(1);
  return { ...stateResources, [ID]: next };
}

async function drift(state: Records, live: Bag): Promise<string[]> {
  const resource = state[ID]!;
  const changes = await computeDriftChanges({
    resource,
    logicalId: ID,
    provider: providerOf(live) as never,
    comparisonBaseline: resource.observedProperties ?? resource.properties,
    aws: structuredClone(live),
    resolvePrincipalUniqueId: async () => undefined,
    readContext: buildReadCurrentStateContext({ resources: state } as never, ID),
  });
  return changes.map((change) => change.path).sort();
}

interface Outside {
  type: string;
  /** Beside `Description`, which is what the deploy or the rollback sends. */
  declared: Bag;
  snapshot: Bag;
  live: Bag;
  reported: string[];
}

const inline = (PolicyName: string): Bag => ({
  PolicyName,
  PolicyDocument: { Version: '2012-10-17', Statement: [{ Effect: 'Allow', Action: '*', Resource: '*' }] },
});
const GRANTS: Record<string, unknown> = {
  ManagedPolicyArns: [ADMIN],
  PermissionsBoundary: ADMIN,
  Policies: [inline('outside')],
  Groups: ['admins'],
};
const grantKeys: Record<string, string[]> = {
  'AWS::IAM::Role': ['ManagedPolicyArns', 'PermissionsBoundary', 'Policies'],
  'AWS::IAM::User': ['Groups', 'ManagedPolicyArns', 'PermissionsBoundary', 'Policies'],
  'AWS::IAM::Group': ['ManagedPolicyArns', 'Policies'],
};
const rule = (port: number, CidrIp: string): Bag => ({ IpProtocol: 'tcp', FromPort: port, ToPort: port, CidrIp });
const document = (Principal: string): Bag => ({
  Version: '2012-10-17',
  Statement: [{ Effect: 'Allow', Principal, Action: '*', Resource: '*' }],
});
const blocked = (on: boolean): Bag => ({
  BlockPublicAcls: on, BlockPublicPolicy: on, IgnorePublicAcls: on, RestrictPublicBuckets: on,
});

const undeclared = (type: string, key: string, was: unknown, now: unknown, path = key): Outside => ({
  type,
  declared: {},
  snapshot: was === undefined ? {} : { [key]: was },
  live: { [key]: now },
  reported: Array.isArray(path) ? path : [path],
});

const OUTSIDE: Record<string, Outside> = {
  ...Object.fromEntries(
    Object.entries(grantKeys).flatMap(([type, keys]) =>
      keys.map((key) => [`${key} attached to an ${type}`, undeclared(type, key, undefined, GRANTS[key])])
    )
  ),
  'a grant beside an empty list in the snapshot': undeclared('AWS::IAM::Role', 'ManagedPolicyArns', [], [ADMIN]),
  'a grant beside a declared one': {
    type: 'AWS::IAM::Role',
    declared: { ManagedPolicyArns: ['arn:aws:iam::aws:policy/ReadOnlyAccess'] },
    snapshot: { ManagedPolicyArns: ['arn:aws:iam::aws:policy/ReadOnlyAccess'] },
    live: { ManagedPolicyArns: ['arn:aws:iam::aws:policy/ReadOnlyAccess', ADMIN] },
    reported: ['ManagedPolicyArns'],
  },
  'a permissions boundary removed': undeclared('AWS::IAM::Role', 'PermissionsBoundary', ADMIN, undefined),
  'a Lambda variable': {
    type: 'AWS::Lambda::Function',
    declared: { Environment: { Variables: { A: '1' } } },
    snapshot: { Environment: { Variables: { A: '1' } } },
    live: { Environment: { Variables: { A: '1', B: 'outside' } } },
    reported: ['Environment.Variables.B'],
  },
  'a tag': {
    type: 'AWS::Lambda::Function',
    declared: { Tags: [{ Key: 'a', Value: '1' }] },
    snapshot: { Tags: [{ Key: 'a', Value: '1' }] },
    live: { Tags: [{ Key: 'a', Value: '1' }, { Key: 'b', Value: 'outside' }] },
    reported: ['Tags'],
  },
  'a value accepted, then changed again': {
    type: 'AWS::Logs::LogGroup',
    declared: { RetentionInDays: 7 },
    snapshot: { RetentionInDays: 30 },
    live: { RetentionInDays: 90 },
    reported: ['RetentionInDays'],
  },
  'a rule beside a declared one': {
    type: 'AWS::EC2::SecurityGroup',
    declared: { SecurityGroupIngress: [rule(22, '10.0.0.0/8')] },
    snapshot: { SecurityGroupIngress: [rule(22, '10.0.0.0/8')] },
    live: { SecurityGroupIngress: [rule(22, '10.0.0.0/8'), rule(22, '0.0.0.0/0')] },
    reported: ['SecurityGroupIngress'],
  },
  'a rule beside an undeclared one the snapshot holds': undeclared(
    'AWS::EC2::SecurityGroup', 'SecurityGroupIngress',
    [rule(22, '10.0.0.0/8')], [rule(22, '10.0.0.0/8'), rule(22, '0.0.0.0/0')]
  ),
  'a bucket opened to the public': {
    ...undeclared('AWS::S3::Bucket', 'PublicAccessBlockConfiguration', blocked(true), blocked(false)),
    reported: Object.keys(blocked(true)).map((key) => `PublicAccessBlockConfiguration.${key}`),
  },
  'a key policy replaced': {
    ...undeclared('AWS::KMS::Key', 'KeyPolicy', document('own'), document('*')),
    reported: ['KeyPolicy.Statement'],
  },
  'a database made public': undeclared('AWS::RDS::DBInstance', 'PubliclyAccessible', false, true),
  'a subnet that hands out public addresses': undeclared('AWS::EC2::Subnet', 'MapPublicIpOnLaunch', false, true),
};

const WRITERS = {
  deploy,
  rollback: rollBack,
  'failed deploy, then one with nothing to update,': failThenDeploy,
  'deploy after two failed ones': failTwiceThenUpdate,
  'killed deploy, then one with nothing to update,': killThenDeploy,
  'deploy after two killed ones': killTwiceThenUpdate,
  'killed deploy, a failed one, then one with nothing to update,': killThenFailThenDeploy,
  'failed deploy, two killed ones, then one with nothing to update,': failThenKillTwiceThenDeploy,
};

describe.each(Object.entries(WRITERS))('a change made outside cdkd before a %s of another property', (writer, write) => {
  it.each(Object.entries(OUTSIDE))('stays reported: %s', async (_name, c) => {
    const [from, to] = [{ Description: 'one' }, { Description: 'two' }];
    const start: Records = {
      [ID]: record(c.type, { ...c.declared, ...from }, { observedProperties: { ...c.snapshot, ...from } }),
    };
    const after = writer === 'rollback' ? from : to;
    const live = JSON.parse(JSON.stringify({ ...c.live, ...after })) as Bag;
    expect(await drift(start, { ...live, ...from }), 'before').toEqual(c.reported);
    const once = await write(start, { ...c.declared, ...to }, live);
    expect(once[ID]!.observedProperties).toEqual({ ...c.snapshot, ...after });
    expect(await drift(once, live)).toEqual(c.reported);
    const later = writer === 'rollback' ? live : { ...live, Description: 'three' };
    const twice = await write(once, { ...c.declared, Description: 'three' }, later);
    expect(await drift(twice, later), 'after another').toEqual(c.reported);
    // What was accepted, or restored, clears it.
    expect(await drift(once, { ...c.snapshot, ...after })).toEqual([]);
    expect(logger.warn).not.toHaveBeenCalled();
  });
});

/**
 * go-to-k/cdkd#9060: AWS reads a global table's table-level read setting back under `Replicas`, which
 * the write did not send. Where that is what the template says, it is no drift; anything else is.
 *
 * Property twin of `CdkdCaptureBaseline.tla` (NoOwnMoveReported).
 */
interface Moved {
  before: Bag;
  after: Bag;
  /** The replica's settings as `readCurrentState` reports them. */
  was: Bag;
  now: Bag;
}
const onDemand = (MaxReadRequestUnits: unknown): Bag => ({ ReadOnDemandThroughputSettings: { MaxReadRequestUnits } });
const provisioned = (ReadCapacityUnits: unknown): Bag => ({ ReadProvisionedThroughputSettings: { ReadCapacityUnits } });
const PAID = { BillingMode: 'PROVISIONED' };
/** The reader leaves out a replica's index that holds no read setting. */
const reported = (...list: [string, Bag][]): Bag => ({
  GlobalSecondaryIndexes: list.map(([IndexName, more]) => ({ IndexName, ...more })),
});
const indexes = (...list: [string, Bag][]): Bag => ({
  GlobalSecondaryIndexes: list.map(([IndexName, more]) => ({
    IndexName, KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }], ...more,
  })),
});
const MOVED: Record<string, Moved> = {
  'an on-demand limit raised': { before: onDemand(50), after: onDemand(55), was: onDemand(50), now: onDemand(55) },
  'a limit written as a string': { before: onDemand('050'), after: onDemand('055'), was: onDemand(50), now: onDemand(55) },
  'a limit added': { before: {}, after: onDemand(55), was: {}, now: onDemand(55) },
  'a limit removed': { before: onDemand(50), after: {}, was: onDemand(50), now: {} },
  'a limit reset': { before: onDemand(50), after: onDemand(-1), was: onDemand(50), now: {} },
  'a provisioned capacity raised': {
    before: { ...PAID, ...provisioned(7) }, after: { ...PAID, ...provisioned(8) }, was: provisioned(7), now: provisioned(8),
  },
  'a billing mode change': {
    before: onDemand(50), after: { ...PAID, ...provisioned(7) }, was: onDemand(50), now: provisioned(7),
  },
  'the billing mode change back, an index beside it': {
    before: { ...PAID, ...provisioned(7), ...indexes(['one', provisioned(7)]) }, after: indexes(['one', {}]),
    was: { ...provisioned(7), ...reported(['one', provisioned(7)]) }, now: {},
  },
  "an index's limit raised": {
    before: indexes(['one', onDemand(50)], ['two', onDemand(20)]), after: indexes(['one', onDemand(55)], ['two', onDemand(20)]),
    was: reported(['one', onDemand(50)], ['two', onDemand(20)]), now: reported(['two', onDemand(20)], ['one', onDemand(55)]),
  },
  "an index's limit added": {
    before: indexes(['one', {}]), after: indexes(['one', onDemand(55)]), was: {}, now: reported(['one', onDemand(55)]),
  },
  "a second index's limit added": {
    before: indexes(['one', onDemand(50)], ['two', {}]), after: indexes(['one', onDemand(50)], ['two', onDemand(55)]),
    was: reported(['one', onDemand(50)]), now: reported(['one', onDemand(50)], ['two', onDemand(55)]),
  },
  "an index's limit removed": {
    before: indexes(['one', onDemand(55)]), after: indexes(['one', {}]), was: reported(['one', onDemand(55)]), now: {},
  },
  'an index added': {
    before: {}, after: indexes(['one', onDemand(55)]), was: {}, now: reported(['one', onDemand(55)]),
  },
  'an index removed': {
    before: indexes(['one', onDemand(50)], ['two', onDemand(20)]), after: indexes(['two', onDemand(20)]),
    was: reported(['one', onDemand(50)], ['two', onDemand(20)]), now: reported(['two', onDemand(20)]),
  },
  'a billing mode change that keeps the capacity block': {
    before: { ...PAID, ...provisioned(7) }, after: provisioned(7), was: provisioned(7), now: {},
  },
  // Left by a cdkd without this rule: the baseline is older than the template before the write.
  'a table whose baseline was already behind': { before: onDemand(55), after: onDemand(60), was: onDemand(50), now: onDemand(60) },
};
const GLOBAL = 'AWS::DynamoDB::GlobalTable';
// AWS does not return the mode, so the template alone never explains the read.
const REPLICAS = { Replicas: [{ Region: 'us-east-1', GlobalTableSettingsReplicationMode: 'ENABLED' }] };
const replicas = (one: Bag, ...others: Bag[]): Bag => ({ Replicas: [{ Region: 'us-east-1', TableClass: 'STANDARD', ...one }, ...others] });

/** The write under test takes a table from `c.before` to `c.after`; AWS then holds `live`. */
async function move(writer: string, write: (typeof WRITERS)[keyof typeof WRITERS], c: Moved, live: Bag, declared: Bag = REPLICAS, others: Bag[] = []): Promise<string[]> {
  const mode = { BillingMode: 'PAY_PER_REQUEST' };
  const from: Bag = { ...declared, ...mode, ...c.before };
  const to: Bag = { ...declared, ...mode, ...c.after };
  for (const side of [from, to]) if (side['BillingMode'] === undefined) delete side['BillingMode'];
  // The top level is what the write sent; only `Replicas` is under test.
  const { Replicas: _r, ...rest } = to;
  const read = { ...rest, ...live };
  const { Replicas: _s, ...before } = from;
  // The record a rollback restores was read under its own template.
  const earlier = writer === 'rollback' ? Object.fromEntries(Object.entries(before).filter(([key]) => Object.hasOwn(to, key))) : before;
  const snapshot = { ...earlier, ...replicas(c.was, ...others) };
  // A rollback restores `after`; the snapshot of the deploy it undoes holds `before`.
  const rollback = writer === 'rollback';
  const start: Records = {
    [ID]: record(GLOBAL, rollback ? to : from, { observedProperties: rollback ? { ...snapshot, ...rest } : snapshot }),
  };
  const next = rollback ? await rollBack(start, from, read, {}, undefined, snapshot) : await write(start, to, read);
  return drift(next, read);
}

describe.each(Object.entries(WRITERS))('a read setting a %s moves under Replicas', (writer, write) => {
  it.each(Object.entries(MOVED))('is no drift: %s', async (_name, c) => {
    expect(await move(writer, write, c, replicas(c.now))).toEqual([]);
  });

  it.each(Object.entries(MOVED))('hides no outside change beside it: %s', async (_name, c) => {
    expect(await move(writer, write, c, replicas({ ...c.now, TableClass: 'STANDARD_INFREQUENT_ACCESS' }))).toEqual(['Replicas']);
  });

  const raised = MOVED['an on-demand limit raised']!;
  const two = MOVED["an index's limit raised"]!;
  it.each<[string, Moved, Bag]>([
    ['another value there', raised, onDemand(90)],
    ['the setting removed outside', raised, {}],
    ["another index raised to the value sent", two, reported(['one', onDemand(55)], ['two', onDemand(55)])],
    ['an index raised to what the table level was', raised, { ...onDemand(55), ...reported(['one', onDemand(55)]) }],
    ['a member beside it', raised, { ReadOnDemandThroughputSettings: { MaxReadRequestUnits: 55, Outside: 1 } }],
  ])('keeps reporting %s', async (_name, c, live) => {
    expect(await move(writer, write, c, replicas(live))).toEqual(['Replicas']);
  });

  it('keeps reporting a setting the replica itself declares, removed outside', async () => {
    const own = { ...onDemand(50), ...reported(['one', onDemand(20)]) };
    const declared = { Replicas: [{ ...REPLICAS.Replicas[0], ...own }] };
    const c: Moved = { before: indexes(['one', {}]), after: { ...indexes(['one', {}]), TableClass: 'x' }, was: own, now: own };
    expect(await move(writer, write, c, replicas(own), declared)).toEqual([]);
    expect(await move(writer, write, c, replicas(onDemand(50)), declared), 'index').toEqual(['Replicas']);
    expect(await move(writer, write, c, replicas(reported(['one', onDemand(20)])), declared), 'table').toEqual(['Replicas']);
  });

  // An earlier cdkd created a table without a mode on demand, and an update keeps that.
  it('reads the mode the template leaves out from AWS', async () => {
    const none = { BillingMode: undefined };
    const declared = indexes(['one', onDemand(50)]);
    const was = reported(['one', onDemand(50)]);
    const c: Moved = { before: { ...none, ...declared }, after: { ...none, ...declared, ...onDemand(55) }, was, now: { ...was, ...onDemand(55) } };
    const live = (now: Bag): Bag => ({ BillingMode: 'PAY_PER_REQUEST', ...replicas(now) });
    expect(await move(writer, write, c, live(c.now))).toEqual([]);
    expect(await move(writer, write, c, live(onDemand(55))), 'limit removed outside').toEqual(['Replicas']);
  });

  it('keeps reporting an accepted limit the template never had, removed outside', async () => {
    const one = MOVED['an on-demand limit raised']!;
    const index = { ...one, ...{ before: { ...one.before, ...indexes(['one', {}]) }, after: { ...one.after, ...indexes(['one', {}]) } } };
    const accepted = { ...index, was: { ...one.was, ...reported(['one', onDemand(20)]) } };
    expect(await move(writer, write, accepted, replicas(one.now))).toEqual(['Replicas']);
  });

  it('keeps reporting an index setting the replica declares, changed to the one of the index', async () => {
    const own = reported(['one', onDemand(20)]);
    const declared = { Replicas: [{ ...REPLICAS.Replicas[0], ...own }] };
    const c: Moved = { before: indexes(['one', onDemand(50)]), after: indexes(['one', onDemand(55)]), was: own, now: own };
    expect(await move(writer, write, c, replicas(own), declared)).toEqual([]);
    expect(await move(writer, write, c, replicas(reported(['one', onDemand(55)])), declared)).toEqual(['Replicas']);
  });

  it('is no drift: a mode declared for the first time', async () => {
    const block = provisioned(7);
    const c: Moved = { before: { BillingMode: undefined, ...block }, after: block, was: block, now: {} };
    expect(await move(writer, write, c, replicas({}))).toEqual([]);
  });

  it('is no drift: a capacity the replica declares, dropped with the billing mode', async () => {
    const block = provisioned(7);
    const own = { ...block, ...reported(['one', block]) };
    const [east, west] = [{ ...REPLICAS.Replicas[0], ...own }, { Region: 'us-west-2', ...own }];
    const c: Moved = { before: { ...PAID, ...indexes(['one', {}]) }, after: indexes(['one', {}]), was: own, now: {} };
    const go = (live: Bag): Promise<string[]> => move(writer, write, c, live, { Replicas: [east, west] }, [west]);
    expect(await go(replicas({}, { Region: 'us-west-2' }))).toEqual([]);
    expect(await go(replicas({}, { Region: 'us-west-2', ...provisioned(9) }))).toEqual(['Replicas']);
  });

  it('is no drift: the write capacity of an index, gone with the billing mode', async () => {
    const write5 = { WriteProvisionedThroughputSettings: { WriteCapacityUnits: 5 } };
    const table = { ...REPLICAS, ...indexes(['one', {}]) };
    const go = async (mode: Bag, now: Bag): Promise<string[]> => {
      const from = { ...table, ...mode };
      const to = { ...table, BillingMode: 'PAY_PER_REQUEST', TimeToLiveSpecification: { Enabled: false } };
      const snapshot = { ...mode, ...replicas({}), ...indexes(['one', write5]) };
      const live = { ...to, ...replicas({}), ...indexes(['one', now]) };
      const rollback = writer === 'rollback';
      const start: Records = { [ID]: record('AWS::DynamoDB::GlobalTable', rollback ? to : from, { observedProperties: snapshot }) };
      const after = rollback ? await rollBack(start, from, live, {}, undefined, snapshot) : await write(start, to, live);
      return drift(after, live);
    };
    expect((await go(PAID, {})).join()).not.toContain('GlobalSecondaryIndexes');
    expect((await go({ BillingMode: 'PAY_PER_REQUEST' }, {})).join(), 'the mode stayed').toContain('GlobalSecondaryIndexes');
  });

  it('is no drift: what another Region showed, gone with the mode or the index', async () => {
    const declared = { Replicas: [...REPLICAS.Replicas, { Region: 'us-west-2' }] };
    const go = (c: Moved, west: Bag, now: Bag): Promise<string[]> =>
      move(writer, write, c, replicas(c.now, { Region: 'us-west-2', ...now }), declared, [{ Region: 'us-west-2', ...west }]);
    const mode: Moved = { before: { ...PAID, ...provisioned(7) }, after: {}, was: provisioned(7), now: {} };
    expect(await go(mode, provisioned(5), {})).toEqual([]);
    expect(await go(mode, provisioned(5), provisioned(6)), 'another value').toEqual(['Replicas']);
    const index: Moved = { before: { ...PAID, ...indexes(['one', provisioned(7)]) }, after: PAID, was: reported(['one', provisioned(7)]), now: {} };
    expect(await go(index, reported(['one', provisioned(5)]), {})).toEqual([]);
    const limit: Moved = MOVED['a limit removed']!;
    expect(await go(limit, onDemand(9), {}), 'removed outside').toEqual(['Replicas']);
  });

  it('is no drift: a default capacity, dropped with the billing mode', async () => {
    const c: Moved = { before: PAID, after: {}, was: provisioned(5), now: {} };
    expect(await move(writer, write, c, replicas({}))).toEqual([]);
  });

  it('judges a setting the replica declares by its own value', async () => {
    const own = (block: Bag): Bag => ({ Replicas: [{ ...REPLICAS.Replicas[0], ...reported(['one', block]) }] });
    const switched: Moved = {
      before: indexes(['one', {}]), after: { ...PAID, ...indexes(['one', provisioned(7)]) },
      was: {}, now: reported(['one', provisioned(8)]),
    };
    expect(await move(writer, write, switched, replicas(switched.now), own(provisioned(8)))).toEqual([]);
    const accepted: Moved = {
      before: indexes(['one', onDemand(50)]), after: indexes(['one', onDemand(55)]),
      was: reported(['one', onDemand(30)]), now: reported(['one', onDemand(20)]),
    };
    expect(await move(writer, write, accepted, replicas(accepted.now), own(onDemand(20)))).toEqual([]);
  });

  // The baseline holds a limit accepted with `--accept`; the write sends the template's again.
  it.each<[string, Moved]>([
    ['the write limit of the table', {
      before: { ...onDemand(50), WriteOnDemandThroughputSettings: { MaxWriteRequestUnits: 100 } },
      after: { ...onDemand(50), WriteOnDemandThroughputSettings: { MaxWriteRequestUnits: 120 } },
      was: onDemand(20), now: onDemand(50),
    }],
    ['the write limit of an index', {
      before: indexes(['one', { ...onDemand(50), WriteOnDemandThroughputSettings: { MaxWriteRequestUnits: 100 } }]),
      after: indexes(['one', { ...onDemand(50), WriteOnDemandThroughputSettings: { MaxWriteRequestUnits: 120 } }]),
      was: reported(['one', onDemand(20)]), now: reported(['one', onDemand(50)]),
    }],
    ['the removal of an index without a limit', {
      before: indexes(['one', {}], ['two', {}]), after: indexes(['two', {}]), was: reported(['one', onDemand(20)]), now: {},
    }],
  ])('is no drift: a read limit moved by %s', async (_name, c) => {
    expect(await move(writer, write, c, replicas(c.now))).toEqual([]);
  });

  it('keeps reporting another Region, which the write does not reach', async () => {
    const declared = { Replicas: [...REPLICAS.Replicas, { Region: 'us-west-2' }] };
    const c = MOVED["an index's limit raised"]!;
    const west = (limit: number): Bag => ({ Region: 'us-west-2', ...reported(['one', onDemand(limit)]) });
    expect(await move(writer, write, c, replicas(c.now, west(50)), declared, [west(50)])).toEqual([]);
    expect(await move(writer, write, c, replicas(c.now, west(55)), declared, [west(50)])).toEqual(['Replicas']);
  });

  it('keeps reporting a replica removed outside that held nothing else', async () => {
    const declared = { Replicas: [...REPLICAS.Replicas, { Region: 'eu-west-1' }] };
    const c = MOVED['a limit removed']!;
    const live = replicas(c.now);
    const other = { Region: 'eu-west-1', ...onDemand(50) };
    expect(await move(writer, write, c, live, declared, [other])).toEqual(['Replicas']);
  });

  it('keeps reporting a replica added outside with the value sent', async () => {
    const live = replicas(onDemand(55), { Region: 'us-west-2', ...onDemand(55) });
    expect(await move(writer, write, raised, live)).toEqual(['Replicas']);
  });
});

// go-to-k/cdkd#9060 review: a list entry's undeclared member was judged by its name only.
describe.each(Object.entries(WRITERS))('a list a %s did not send', (writer, write) => {
  const declared = { Replicas: [{ Region: 'us-east-1' }, { Region: 'us-west-2' }] };
  const entry = (Region: string, more: Bag = {}): Bag => ({ Region, TableClass: 'STANDARD', DeletionProtectionEnabled: true, ...more });
  const base = { ...MOVED['an on-demand limit raised']!, was: { DeletionProtectionEnabled: true } };
  const go = (...live: Bag[]): Promise<string[]> => move(writer, write, { ...base, before: {}, after: { TableClass: 'x' } }, { Replicas: live }, declared, [entry('us-west-2')]);

  it('is no drift where nothing changed, in any order', async () => {
    expect(await go(entry('us-west-2'), entry('us-east-1'))).toEqual([]);
  });

  it.each<[string, Bag]>([
    ['the table class', { TableClass: 'STANDARD_INFREQUENT_ACCESS' }],
    ['deletion protection turned off', { DeletionProtectionEnabled: false }],
    ['a member added', { SSESpecification: { KMSMasterKeyId: 'k' } }],
  ])('keeps reporting a member the template leaves out: %s', async (_name, change) => {
    expect(await go(entry('us-east-1', change), entry('us-west-2'))).toEqual(['Replicas']);
    expect(await go(entry('us-east-1'), entry('us-west-2', change))).toEqual(['Replicas']);
  });

  it('keeps reporting it beside an accepted value that is back at the template', async () => {
    const own = { Replicas: [{ Region: 'us-east-1', TableClass: 'STANDARD' }, { Region: 'us-west-2' }] };
    const west = entry('us-west-2');
    const was = { TableClass: 'STANDARD_INFREQUENT_ACCESS', DeletionProtectionEnabled: false };
    const run = (east: Bag): Promise<string[]> => move(writer, write, { before: {}, after: { TimeToLive: 'x' }, was, now: {} }, { Replicas: [east, west] }, own, [entry('us-west-2')]);
    expect(await run(entry('us-east-1', { DeletionProtectionEnabled: false }))).toEqual([]);
    expect(await run(entry('us-east-1'))).toEqual(['Replicas']);
    west['DeletionProtectionEnabled'] = false;
    expect(await run(entry('us-east-1', { DeletionProtectionEnabled: false })), 'the other').toEqual(['Replicas']);
  });

  it('is no drift: encryption turned off by the template, whose key the replicas showed', async () => {
    const key = (on: boolean): Bag => (on ? { SSESpecification: { KMSMasterKeyId: 'k' } } : {});
    const sse = (SSEEnabled: boolean): Bag => ({ SSESpecification: { SSEEnabled } });
    const both = (on: boolean, more: Bag = {}): Bag => ({ Replicas: [entry('us-east-1', { ...key(on), ...more }), entry('us-west-2', key(on))] });
    const off = (before: Bag, after: Bag, live: Bag): Promise<string[]> =>
      move(writer, write, { before, after, was: { DeletionProtectionEnabled: true, ...key(true) }, now: {} }, live, declared, [entry('us-west-2', key(true))]);
    expect(await off(sse(true), sse(false), both(false))).toEqual([]);
    expect(await off(sse(true), {}, both(false))).toEqual([]);
    expect(await off(sse(true), sse(false), both(false, { TableClass: 'OTHER' })), 'outside').toEqual(['Replicas']);
    expect(await off({ ...sse(true), Name: 'a' }, { ...sse(true), Name: 'b' }, both(false)), 'still on').toEqual(['Replicas']);
    expect(await off({ Name: 'a' }, { Name: 'b' }, both(false)), 'never on').toEqual(['Replicas']);
  });

  /** `list` declared by the template, then as AWS held it and holds it, through a write of `Name`. */
  const listDrift = async (own: Bag[], was: Bag[], now: Bag[]): Promise<string[]> => {
    const [old, next] = writer === 'rollback' ? ['new', 'old'] : ['old', 'new'];
    const earlier = { Rules: was, Name: writer === 'rollback' ? 'old' : old };
    const start: Records = { [ID]: record('AWS::Custom::Rules', { Rules: own, Name: old }, { observedProperties: earlier }) };
    const to = { Rules: own, Name: next };
    const read = { Rules: now, Name: next };
    const after = writer === 'rollback' ? await rollBack(start, to, read, {}, undefined, earlier) : await write(start, to, read);
    return (await drift(after, read)).map((path) => path.split(/[.[]/)[0]!);
  };

  it.each<[string, Bag[], Bag[], Bag[]]>([
    ['a number AWS returns for a string', [{ Port: '80' }, { Port: '81' }], [{ Port: 80, U: 1 }, { Port: 81, U: 1 }], [{ Port: 80, U: 2 }, { Port: 81, U: 1 }]],
    ['the only entry, which declares no scalar', [{ By: { A: 'kms' } }], [{ By: { A: 'kms' }, On: true }], [{ By: { A: 'kms' }, On: false }]],
    [
      'one of two rules that share their ports',
      [{ P: 443, V4: '0.0.0.0/0' }, { P: 443, V6: '::/0' }],
      [{ P: 443, V4: '0.0.0.0/0', U: 1 }, { P: 443, V6: '::/0', U: 1 }],
      [{ P: 443, V4: '0.0.0.0/0', U: 2 }, { P: 443, V6: '::/0', U: 1 }],
    ],
    [
      'one of two rules told apart by a list only',
      [{ Origins: ['a'], Methods: ['GET'] }, { Origins: ['b'], Methods: ['GET'] }],
      [{ Origins: ['a'], Methods: ['GET'], Age: 60 }, { Origins: ['b'], Methods: ['GET'], Age: 60 }],
      [{ Origins: ['a'], Methods: ['GET'], Age: 120 }, { Origins: ['b'], Methods: ['GET'], Age: 60 }],
    ],
    [
      'a rule beside one AWS returns too little of',
      [{ P: 1, A: 1 }, { P: 1, B: 1 }], [{ P: 1, A: 1, U: 1 }, { P: 1, U: 1 }], [{ P: 1, A: 1, U: 2 }, { P: 1, U: 1 }],
    ],
    ['a member of a nested list', [{ N: 'a', L: [{ M: 1 }] }], [{ N: 'a', L: [{ M: 1, U: 1 }] }], [{ N: 'a', L: [{ M: 1, U: 2 }] }]],
  ])('keeps reporting %s', async (_name, own, was, now) => {
    expect(await listDrift(own, was, was)).toEqual([]);
    expect([...new Set(await listDrift(own, was, now))]).toEqual(['Rules']);
  });

  it('is no drift: an id AWS generated again', async () => {
    const rule = (Id: string, Days = 1): Bag => ({ Rules: [{ Id, Prefix: 'a', Days }, { Id: `${Id}-2`, Prefix: 'b', Days }] });
    const rules = { Rules: [{ Prefix: 'a' }, { Prefix: 'b' }] };
    const type = 'AWS::Custom::Rules';
    const start: Records = { [ID]: record(type, { ...rules, Name: writer === 'rollback' ? 'new' : 'old' }, { observedProperties: { ...rule('g1'), Name: 'old' } }) };
    const after = (read: Bag): Promise<Records> => {
      const to = { ...rules, Name: writer === 'rollback' ? 'old' : 'new' };
      return writer === 'rollback' ? rollBack(start, to, read, {}, undefined, { ...rule('g1'), Name: 'old' }) : write(start, to, read);
    };
    const Name = writer === 'rollback' ? 'old' : 'new';
    const same = { ...rule('g2'), Name };
    expect(await drift(await after(same), same)).toEqual([]);
    const changed = { ...rule('g2', 2), Name };
    expect(await drift(await after(changed), changed)).not.toEqual([]);
  });
});

/**
 * The class of #8969, #9060 and #9063: which side the baseline takes at one member of an unsent
 * property. Every container by member by change by writer; one rule for all, the change is reported.
 */
const CONTAINERS: Record<string, (member: Bag) => Bag[string]> = {
  'a map': (member) => ({ Name: 'a', ...member }),
  'a map in a map': (member) => ({ Name: 'a', In: { Name: 'b', ...member } }),
  'an entry of a list': (member) => [{ Name: 'a', ...member }, { Name: 'b', V: 1 }],
  'the only entry of a list': (member) => [{ Name: 'a', ...member }],
  'a map in an entry': (member) => [{ Name: 'a', In: { Name: 'c', ...member } }, { Name: 'b', V: 1 }],
  'a list in an entry': (member) => [{ Name: 'a', In: [{ Name: 'c', ...member }, { Name: 'd', V: 1 }] }, { Name: 'b', V: 1 }],
  'a list of maps in a map': (member) => ({ Name: 'a', In: [{ Name: 'c', ...member }, { Name: 'd', V: 1 }] }),
};
const VALUES: Record<string, [Bag[string], Bag[string]]> = {
  scalar: ['old', 'new'],
  flag: [true, false],
  list: [['x'], ['x', 'y']],
  map: [{ K: 'old' }, { K: 'new' }],
};
const CHANGES: Record<string, (old: Bag, now: Bag) => [Bag, Bag]> = {
  'another value': (old, now) => [old, now],
  added: (_old, now) => [{}, now],
  removed: (old) => [old, {}],
};
const TABLE = Object.entries(CONTAINERS).flatMap(([container, wrap]) =>
  Object.entries(VALUES).flatMap(([kind, [old, now]]) =>
    Object.entries(CHANGES).flatMap(([change, apply]) =>
      ['left out of the template', 'declared']
        // The template's own value coming back is no change to report.
        .filter((member) => member !== 'declared' || change !== 'added')
        .map((member) => {
          const [was, live] = apply({ M: old }, { M: now });
          const own = member === 'declared' ? { M: old } : {};
          return [`${kind} ${member}, ${change}, in ${container}`, wrap(own), wrap(was), wrap(live)] as const;
        })
    )
  )
);

describe.each(Object.entries(WRITERS))('an outside change a %s did not send', (writer, write) => {
  it.each(TABLE)('stays reported: %s', async (_name, own, was, now) => {
    const [old, next] = writer === 'rollback' ? ['new', 'old'] : ['old', 'new'];
    const go = async (live: Bag[string]): Promise<string[]> => {
      const earlier = { Box: was, Name: writer === 'rollback' ? 'old' : old };
      const start: Records = { [ID]: record('AWS::Custom::Box', { Box: own, Name: old }, { observedProperties: earlier }) };
      const [to, read] = [{ Box: own, Name: next }, { Box: live, Name: next }];
      const after = writer === 'rollback' ? await rollBack(start, to, read, {}, undefined, earlier) : await write(start, to, read);
      return (await drift(after, read)).map((path) => path.split(/[.[]/)[0]!);
    };
    expect(await go(was), 'nothing changed').toEqual([]);
    expect([...new Set(await go(now))]).toEqual(['Box']);
  });
});

describe('a member that only looks mirrored', () => {
  // `completeLegacyLocalReplica` completes a baseline without the replica; a partial entry stops it.
  it('makes no replica entry of its own', async () => {
    const declared = { ...REPLICAS, BillingMode: 'PAY_PER_REQUEST', ...onDemand(55) };
    const read = { ...declared, ...replicas(onDemand(55)) };
    const mirrored = await getMirroredMembers.call(IN_US_EAST_1, GLOBAL, declared, [{ ...declared, ...onDemand(50) }], read);
    expect(mirrored.length).toBeGreaterThan(0);
    expect(withMirroredMembers({ Replicas: [] }, read, mirrored, new Set(['Replicas']))).toEqual({ Replicas: [] });
  });

  const outside = 'BrokerNodeGroupInfo';
  const auth = (Enabled: boolean): Bag => ({ ClientAuthentication: { Sasl: { Iam: { Enabled } } } });
  it.each([['deploy', deploy], ['rollback', rollBack]] as const)('stays reported after a %s: another setting that took the value sent', async (writer, write) => {
    const [from, to] = [{ [outside]: { BrokerAZDistribution: 'DEFAULT', Unread: 1 }, ...auth(false) }, { [outside]: { BrokerAZDistribution: 'DEFAULT', Unread: 1 }, ...auth(true) }];
    const info = (on: boolean): Bag => ({ [outside]: { BrokerAZDistribution: 'DEFAULT', ConnectivityInfo: { VpcConnectivity: auth(on) } } });
    const [start, sent, live] = writer === 'deploy' ? [from, to, auth(true)] : [to, from, auth(true)];
    const state: Records = { [ID]: record('AWS::MSK::Cluster', start, { observedProperties: { ...info(false), ...live } }) };
    const read = { ...info(true), ...live };
    const next = await write(state, sent, read);
    expect((await drift(next, read)).every((path) => path.startsWith(outside))).toBe(true);
    expect(await drift(next, read)).not.toEqual([]);
  });
});

const ROLE = 'AWS::IAM::Role';
const policyOf = (PolicyName: string, Roles: string[]): ResourceState =>
  record('AWS::IAM::Policy', { ...inline(PolicyName), Roles }, { physicalId: PolicyName });
const managedOf = (Roles: string[]): ResourceState =>
  record('AWS::IAM::ManagedPolicy', { Roles }, { physicalId: 'arn:aws:iam::123456789012:policy/m' });
const MANAGED = 'arn:aws:iam::123456789012:policy/m';

interface Step {
  properties: Bag;
  live: Bag;
  /** Records of this stack, and of another one, which only `cdkd drift` loads. */
  siblings?: Records;
  elsewhere?: Records;
}
interface Clean {
  type: string;
  steps: Step[];
  unknown?: string[];
  start?: Partial<ResourceState>;
}
const step = (n: number, live: Bag = {}, more: Partial<Step> = {}, declared: Bag = {}): Step => ({
  properties: { ...declared, Description: `${n}` },
  live: { ...live, Description: `${n}` },
  ...more,
});

const ASG_TAG = { Key: 'a', Value: '1', PropagateAtLaunch: true };
const ECS_TAG = { Key: 'AmazonECSManaged', Value: '', PropagateAtLaunch: true };
const ATTRIBUTE = { Key: 'deletion_protection.enabled', Value: 'false' };

const CLEAN: Record<string, Clean> = {
  'an inline policy of this stack added, changed and removed': {
    type: ROLE,
    steps: [
      step(1),
      step(2, { Policies: [inline('p')] }, { siblings: { P: policyOf('p', [NAME]) } }),
      step(3, { Policies: [inline('p'), inline('q')] }, { siblings: { P: policyOf('p', [NAME]), Q: policyOf('q', [NAME]) } }),
      step(4, { Policies: [inline('q')] }, { siblings: { Q: policyOf('q', [NAME]) } }),
      step(5, { Policies: [] }, { siblings: { Q: policyOf('q', ['another']) } }),
      step(6, { Policies: [inline('q')] }, { siblings: { Q: policyOf('q', [NAME]) } }),
      step(7, {}),
    ],
  },
  'a managed policy of this stack that names the role, then not': {
    type: ROLE,
    steps: [
      step(1, { ManagedPolicyArns: [] }),
      step(2, { ManagedPolicyArns: [MANAGED] }, { siblings: { M: managedOf([NAME]) } }),
      step(3, { ManagedPolicyArns: [MANAGED] }, { siblings: { M: managedOf([NAME, 'x']) } }),
      step(4, { ManagedPolicyArns: [] }, { siblings: { M: managedOf(['x']) } }),
      step(5, { ManagedPolicyArns: [] }),
    ],
  },
  'a membership of this stack': {
    type: 'AWS::IAM::User',
    steps: [
      step(1, { Groups: [] }),
      step(2, { Groups: ['g'] }, {
        siblings: { G: record('AWS::IAM::UserToGroupAddition', { GroupName: 'g', Users: [NAME] }, { physicalId: 'g' }) },
      }),
      step(3, { Groups: [] }),
    ],
  },
  'a policy of another stack attached, kept and removed': {
    type: ROLE,
    steps: [
      step(1),
      step(2, { Policies: [inline('p')] }, { elsewhere: { P: policyOf('p', [NAME]) } }),
      step(3, { Policies: [inline('p')] }, { elsewhere: { P: policyOf('p', [NAME]) } }),
      step(4, { Policies: [] }),
    ],
  },
  'an inline policy moved to a resource of its own, and back': {
    type: ROLE,
    steps: [
      step(1, { Policies: [inline('p')] }, {}, { Policies: [inline('p')] }),
      step(2, { Policies: [inline('p')] }, { siblings: { P: policyOf('p', [NAME]) } }),
      step(3, { Policies: [inline('p')] }, { siblings: { P: policyOf('p', [NAME]) } }),
      step(4, { Policies: [inline('p')] }, {}, { Policies: [inline('p')] }),
    ],
  },
  'keys the update adds and removes': {
    type: 'AWS::Logs::LogGroup',
    steps: [
      step(1, { RetentionInDays: 7 }, {}, { RetentionInDays: 7 }),
      step(2),
      step(3, { RetentionInDays: 30, KmsKeyId: 'k' }, {}, { RetentionInDays: 30, KmsKeyId: 'k' }),
      step(4, { RetentionInDays: 30 }, {}, { RetentionInDays: 30 }),
    ],
  },
  'grants the update adds and removes': {
    type: ROLE,
    steps: [
      step(1, { ManagedPolicyArns: [] }),
      step(2, { ManagedPolicyArns: [ADMIN], PermissionsBoundary: ADMIN }, {}, { ManagedPolicyArns: [ADMIN], PermissionsBoundary: ADMIN }),
      step(3, { ManagedPolicyArns: [] }),
      step(4, { ManagedPolicyArns: [] }),
    ],
  },
  'rules the update adds and removes': {
    type: 'AWS::EC2::SecurityGroup',
    steps: [
      step(1, { SecurityGroupIngress: [] }),
      step(2, { SecurityGroupIngress: [rule(22, '10.0.0.0/8')] }, {}, { SecurityGroupIngress: [rule(22, '10.0.0.0/8')] }),
      step(3, { SecurityGroupIngress: [] }),
    ],
  },
  'a rule of this stack': {
    type: 'AWS::EC2::SecurityGroup',
    steps: [
      step(1, { SecurityGroupIngress: [] }),
      step(2, { SecurityGroupIngress: [rule(22, '10.0.0.0/8')] }, {
        siblings: { I: record('AWS::EC2::SecurityGroupIngress', { ...rule(22, '10.0.0.0/8'), GroupId: NAME }, { physicalId: `${NAME}|tcp|22|22` }) },
      }),
      step(3, { SecurityGroupIngress: [] }),
    ],
  },
  'the egress rule AWS adds with an IPv6 block': {
    type: 'AWS::EC2::SecurityGroup',
    steps: [
      step(1, { SecurityGroupEgress: [{ IpProtocol: '-1', CidrIp: '0.0.0.0/0' }] }),
      step(2, { SecurityGroupEgress: [{ IpProtocol: '-1', CidrIp: '0.0.0.0/0' }, { IpProtocol: '-1', CidrIpv6: '::/0' }] }),
    ],
  },
  'properties a newer read model returns': {
    type: 'AWS::Lambda::Function',
    steps: [
      step(1, { Timeout: 3 }, {}, { Timeout: 3 }),
      step(2, { Timeout: 3, TracingConfig: { Mode: 'PassThrough' } }, {}, { Timeout: 3 }),
      step(3, { Timeout: 3, TracingConfig: { Mode: 'PassThrough' }, Architectures: ['x86_64'] }, {}, { Timeout: 3 }),
    ],
  },
  'a member AWS moves by itself in a declared map': {
    type: 'AWS::Lambda::Function',
    unknown: ['Config.Moving'],
    steps: [
      step(1, { Config: { A: 1, Moving: 1 } }, {}, { Config: { A: 1 } }),
      step(2, { Config: { A: 1, Moving: 2 } }, {}, { Config: { A: 1 } }),
    ],
  },
  'an engine version AWS upgraded within the declared one': {
    type: 'AWS::RDS::DBInstance',
    steps: [
      step(1, { EngineVersion: '15.4' }, {}, { EngineVersion: '15' }),
      step(2, { EngineVersion: '15.5' }, {}, { EngineVersion: '15' }),
      step(3, { EngineVersion: '15.6' }, {}, { EngineVersion: '15' }),
    ],
  },
  'an engine version AWS upgraded within a declared 6.x': {
    type: 'AWS::ElastiCache::CacheCluster',
    steps: [
      step(1, { EngineVersion: '6.2.5' }, {}, { EngineVersion: '6.x' }),
      step(2, { EngineVersion: '6.2.6' }, {}, { EngineVersion: '6.x' }),
      step(3, { EngineVersion: '6.2.6' }, {}, { EngineVersion: '6.x' }),
    ],
  },
  'the tag a capacity provider puts on its group': {
    type: 'AWS::AutoScaling::AutoScalingGroup',
    steps: [
      step(1, { Tags: [ASG_TAG] }, {}, { Tags: [ASG_TAG] }),
      step(2, { Tags: [ASG_TAG, ECS_TAG] }, {}, { Tags: [ASG_TAG] }),
      step(3, { Tags: [ECS_TAG, ASG_TAG] }, {}, { Tags: [ASG_TAG] }),
    ],
  },
  "a service's tag as the read changes from a map to a list": {
    type: 'AWS::S3::Bucket',
    steps: [
      step(1, { Tags: { a: '1' } }, {}, { Tags: [{ Key: 'a', Value: '1' }] }),
      step(2, { Tags: [{ Key: 'a', Value: '1' }, { Key: 'aws:x', Value: 'y' }] }, {}, { Tags: [{ Key: 'a', Value: '1' }] }),
    ],
  },
  'an attribute a load balancer starts to return': {
    type: 'AWS::ElasticLoadBalancingV2::LoadBalancer',
    steps: [
      step(1, { LoadBalancerAttributes: [ATTRIBUTE] }, {}, { LoadBalancerAttributes: [ATTRIBUTE] }),
      step(2, { LoadBalancerAttributes: [ATTRIBUTE, { Key: 'new', Value: 'x' }] }, {}, { LoadBalancerAttributes: [ATTRIBUTE] }),
    ],
  },
  "a tag AWS's own service adds": {
    type: 'AWS::S3::Bucket',
    steps: [
      step(1, { Tags: [{ Key: 'a', Value: '1' }] }, {}, { Tags: [{ Key: 'a', Value: '1' }] }),
      step(2, { Tags: [{ Key: 'aws:x', Value: 'y' }, { Key: 'a', Value: '1' }] }, {}, { Tags: [{ Key: 'a', Value: '1' }] }),
    ],
  },
  'a record that starts without a baseline': {
    type: ROLE,
    start: { observedProperties: undefined as never },
    steps: [step(1), step(2, { ManagedPolicyArns: [] }), step(3, { ManagedPolicyArns: [] })],
  },
};

const ROUTES = [
  ['sdk', deploy],
  ['cc-api', deploy],
  ['sdk after a failed one', failThenDeploy],
  ['sdk after two failed ones', failTwiceThenUpdate],
  ['sdk after a killed one', killThenDeploy],
  ['sdk after two killed ones', killTwiceThenUpdate],
  ['sdk after a killed and a failed one', killThenFailThenDeploy],
  ['sdk after a failed and two killed ones', failThenKillTwiceThenDeploy],
] as const;
describe.each(ROUTES)('consecutive deploys with no change made outside cdkd, routed to %s', (route, write) => {
  const provisionedBy = route === 'cc-api' ? 'cc-api' : 'sdk';
  it.each(Object.entries(CLEAN))('report nothing, and store what AWS holds: %s', async (_name, c) => {
    unknownPaths = c.unknown ?? [];
    let state: Records = {
      [ID]: record(c.type, { Description: '0' }, { provisionedBy, observedProperties: { Description: '0' }, ...c.start }),
    };
    for (const [n, { properties, live, siblings, elsewhere }] of c.steps.entries()) {
      state = await write(state, properties, live, siblings);
      expect(await drift({ ...state, ...elsewhere }, live), `step ${n + 1}`).toEqual([]);
    }
    // Cloud Control may keep a removed property, which the capture names.
    if (provisionedBy === 'sdk') expect(logger.warn).not.toHaveBeenCalled();
  });
});

it.each(['the tag a capacity provider puts on its group', 'an engine version AWS upgraded within a declared 6.x', 'an attribute a load balancer starts to return'])(
  'a rollback of another property reports nothing either: %s',
  async (name) => {
    const { type, steps } = CLEAN[name]!;
    const [first, second] = steps as [Step, Step];
    const from: Records = { [ID]: record(type, first.properties, { observedProperties: first.live }) };
    const live = { ...second.live, Description: '1' };
    const back = await rollBack(from, second.properties, live);
    expect(await drift(back, live)).toEqual([]);
  }
);

it('keeps a tag added outside beside the one a service adds', async () => {
  const from: Records = {
    [ID]: record('AWS::AutoScaling::AutoScalingGroup', { Tags: [ASG_TAG], Description: '1' }, { observedProperties: { Tags: [ASG_TAG], Description: '1' } }),
  };
  const outside = { Key: 'b', Value: 'outside', PropagateAtLaunch: true };
  const live = { Tags: [ASG_TAG, ECS_TAG, outside], Description: '2' };
  const next = await deploy(from, { Tags: [ASG_TAG], Description: '2' }, live);
  expect(await drift(next, live)).toEqual(['Tags']);
  // What `--revert` leaves.
  expect(await drift(next, { ...live, Tags: [ASG_TAG, ECS_TAG] })).toEqual([]);
});

it('stores what AWS holds at an undeclared property AWS moves with another one', async () => {
  const start = { MinSize: '1', MaxSize: '4' };
  const state: Records = {
    [ID]: record('AWS::AutoScaling::AutoScalingGroup', start, { observedProperties: { ...start, DesiredCapacity: '1' } }),
  };
  const live = { MinSize: '2', MaxSize: '4', DesiredCapacity: '2' };
  const next = await deploy(state, { MinSize: '2', MaxSize: '4' }, live);
  expect(next[ID]!.observedProperties).toEqual(live);
});

it('keeps no secret of a sibling an earlier snapshot holds', async () => {
  const hook = (LifecycleHookName: string, more: Bag = {}): Bag => ({ LifecycleHookName, LifecycleTransition: 'launch', ...more });
  const own = { LifecycleHookSpecificationList: [hook('own')] };
  const siblings: Records = {
    Hook: record(
      'AWS::AutoScaling::LifecycleHook',
      { ...hook('theirs'), NotificationMetadata: '***', AutoScalingGroupName: NAME },
      { physicalId: `${NAME}|theirs` }
    ),
  };
  const state: Records = {
    ...siblings,
    [ID]: record('AWS::AutoScaling::AutoScalingGroup', { ...own, Cooldown: '1' }, {
      observedProperties: { LifecycleHookSpecificationList: [hook('own'), hook('theirs', { NotificationMetadata: 'hunter2' })], Cooldown: '1' },
    }),
  };
  const live = { LifecycleHookSpecificationList: [hook('own', { HeartbeatTimeout: 60 })], Cooldown: '2' };
  const next = await deploy(state, { ...own, Cooldown: '2' }, live, siblings);
  expect(next[ID]!.observedProperties).toEqual({ ...own, Cooldown: '2' });
});

it('stores the declared value where the resource holds exactly that again', async () => {
  const state: Records = {
    [ID]: record('AWS::Logs::LogGroup', { RetentionInDays: 7, Tags: [] }, { observedProperties: { RetentionInDays: 30, Tags: [] } }),
  };
  const live = { RetentionInDays: 7, Tags: [{ Key: 'k', Value: 'v' }] };
  const next = await deploy(state, live, live);
  expect(next[ID]!.observedProperties).toEqual(live);
});

it('keeps the undeclared properties that grant or open access, by type', () => {
  expect(keptUndeclaredKeys('AWS::IAM::Role', {})).toEqual(
    expect.arrayContaining(['ManagedPolicyArns', 'PermissionsBoundary', 'Policies'])
  );
  expect(keptUndeclaredKeys('AWS::IAM::Role', { Policies: [] })).not.toContain('Policies');
  expect(keptUndeclaredKeys('AWS::IAM::User', {})).toEqual(expect.arrayContaining(['Groups', 'LoginProfile']));
  expect(keptUndeclaredKeys('AWS::EC2::SecurityGroup', {})).toEqual(
    expect.arrayContaining(['SecurityGroupIngress', 'SecurityGroupEgress'])
  );
  expect(keptUndeclaredKeys('AWS::AutoScaling::AutoScalingGroup', {})).not.toContain('DesiredCapacity');
});

describe('an earlier baseline that cannot be compared with what AWS holds now', () => {
  const from = { Description: 'one' };
  const to = { Description: 'two' };
  const start = (declared: Bag, snapshot: Bag, extra: Partial<ResourceState> = {}): Records => ({
    [ID]: record('AWS::Logs::LogGroup', { ...declared, ...from }, { observedProperties: { ...snapshot, ...from }, ...extra }),
  });

  it('gives way to the read where the previous deploy left the property unsettled, so this one sent it', async () => {
    const state = start({ RetentionInDays: 7 }, { RetentionInDays: 3 }, { unsettledProperties: ['RetentionInDays'] });
    const next = await deploy(state, { RetentionInDays: 7, ...to }, { RetentionInDays: 5, ...to }, {}, { unsettledProperties: undefined as never });
    expect(next[ID]!.observedProperties).toEqual({ RetentionInDays: 5, ...to });
  });

  it('gives way to the read where it is masked', async () => {
    const next = await deploy(start({ Env: 'e' }, { Env: '***' }), { Env: 'e', ...to }, { Env: 'e', ...to });
    expect(next[ID]!.observedProperties).toEqual({ Env: 'e', ...to });
  });

  it('gives way to the read at a property whose dropped value was accepted', async () => {
    const extra = { acceptedCreateOnlyDrops: ['RetentionInDays'] } as Partial<ResourceState>;
    const next = await deploy(start({ RetentionInDays: 7 }, { RetentionInDays: 30 }, extra), { RetentionInDays: 7, ...to }, { RetentionInDays: 90, ...to });
    expect(next[ID]!.observedProperties).toEqual({ RetentionInDays: 90, ...to });
  });

  const Config = { A: 1 };
  const other = { Config: { A: 1, Spelled: 'here' } };
  it('gives way to the read of another route', async () => {
    const state = start({ Config }, { Config }, { provisionedBy: 'sdk' });
    const next = await deploy(state, { Config, ...to }, { ...other, ...to }, {}, { provisionedBy: 'cc-api' });
    expect(next[ID]!.observedProperties).toEqual({ ...other, ...to });
    const back = await rollBack(state, { Config, ...to }, { ...other, ...from }, {}, 'cc-api');
    expect(back[ID]!.observedProperties).toEqual({ ...other, ...from });
  });
});

describe('the baseline an unfinished deploy leaves in its journal', () => {
  const TYPE = 'AWS::S3::Bucket';
  const [v1, v2] = [{ Description: 'one' }, { Description: 'two' }];
  const was = blocked(true);
  const start: Records = {
    [ID]: record(TYPE, v1, { observedProperties: { ...v1, PublicAccessBlockConfiguration: was } }),
  };
  const live = { ...v2, PublicAccessBlockConfiguration: blocked(false) };
  const failed = unfinished(start, v2);
  const before = start[ID]!;
  const op = segment(before, v2).operations[0]!;
  const heldAfter = async (state: Records, segments: RollbackJournalSegment[], extra: Bag = {}): Promise<boolean> => {
    const next = await deployAfter(state, segments, live, {}, undefined, extra);
    const held = next[ID]!.observedProperties?.['PublicAccessBlockConfiguration'];
    expect([was, blocked(false)]).toContainEqual(held);
    return JSON.stringify(held) === JSON.stringify(was);
  };

  it('is kept', async () => {
    expect(await heldAfter(failed, [segment(before, v2)])).toBe(true);
    expect(await heldAfter(failed, [segment(before, v2, { reason: 'interrupted' })])).toBe(true);
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining('1 resource(s) an earlier deploy left without one'));
  });

  it.each<[string, Records, RollbackJournalSegment[], Bag?]>([
    ['no journal', failed, []],
    ['a journal a later success superseded', failed, [segment(before, v2)], { supersededJournalSegments: [{ timestamp: 1, runId: 'one' }] }],
    ['another physical id', failed, [segment({ ...before, physicalId: 'old' }, v2)]],
    ['another type', failed, [segment({ ...before, resourceType: 'AWS::SQS::Queue' }, v2)]],
    ...[
      { oldDeletedBeforeCreate: true },
      { replacedResourceDeleted: true },
      { pendingReplacementOf: { physicalId: NAME, resourceType: TYPE, deleted: true } },
      { replacementOrphaned: 'delete-first' },
      { changeType: 'CREATE' },
    ].map((how): [string, Records, RollbackJournalSegment[]] => [
      `before a failed operation with ${JSON.stringify(how)}`,
      failed,
      [
        segment(before, v2),
        segment(failed[ID]!, v2, {
          timestamp: 2,
          runId: 'two',
          operations: [],
          failedOperations: [
            { logicalId: ID, changeType: 'UPDATE', resourceType: TYPE, physicalId: NAME, ...how } as never,
          ],
        }),
      ],
    ]),
    ['a replacement under the same id', failed, [segment(before, v2, { operations: [{ ...op, wasReplaced: true }] })]],
    ['a delete-first replacement', failed, [segment(before, v2, { operations: [{ ...op, oldDeletedBeforeCreate: true }] })]],
    ['a create', failed, [segment(before, v2, { operations: [{ ...op, changeType: 'CREATE' }] })]],
    ['a create after the update', failed, [segment(before, v2), segment(before, v2, { timestamp: 2, operations: [{ ...op, changeType: 'CREATE', previousState: undefined }] })]],
    ['an import after the update', failed, [segment(before, v2, { importedResources: [{ logicalId: ID, physicalId: NAME, resourceType: TYPE }] })]],
    ['a baseline an import refused', failed, [segment({ ...before, observedBaselineRefused: true }, v2)]],
    ['a malformed segment', failed, [{ ...segment(before, v2), operations: undefined as never }]],
  ])('is not taken from %s', async (_name, state, segments, extra) => {
    expect(await heldAfter(state, segments, extra)).toBe(false);
  });

  it.each(['completed', 'failed'])('is not taken at a property a %s update in between set and the next one withdrew', async (how) => {
    const set = { ...v2, PublicAccessBlockConfiguration: blocked(false) };
    const between = segment(before, set);
    const once = unfinished(start, set);
    const segments =
      how === 'completed'
        ? [between, segment(once[ID]!, v2, { timestamp: 2, runId: 'two' })]
        : [segment(before, v2, { failedOperations: [{ logicalId: ID, changeType: 'UPDATE', resourceType: TYPE, physicalId: NAME, attemptedProperties: set } as never] })];
    expect(await heldAfter(failed, segments)).toBe(false);
  });

  it.each([
    [{ changeType: 'CREATE', physicalId: 'r-new', replacedPhysicalId: NAME, replacedResourceType: TYPE }],
    [{ changeType: 'CREATE', pendingReplacementOf: { physicalId: NAME, resourceType: TYPE } }],
    [{ replacementOrphaned: 'create-first' }],
  ])('is kept across a failed replacement that left the old resource alone: %j', async (how) => {
    const attemptedProperties = { ...v2, PublicAccessBlockConfiguration: blocked(false) };
    const segments = [
      segment(before, v2),
      segment(failed[ID]!, v2, {
        timestamp: 2,
        runId: 'two',
        operations: [],
        failedOperations: [
          { logicalId: ID, changeType: 'UPDATE', resourceType: TYPE, physicalId: NAME, attemptedProperties, ...how } as never,
        ],
      }),
    ];
    expect(await heldAfter(failed, segments)).toBe(true);
  });

  it.each([
    [false, true],
    [true, false],
  ])('a failed replacement journaled as an update and an unmarked create is judged by the update (old deleted: %s)', async (deleted, kept) => {
    const common = { logicalId: ID, resourceType: TYPE, attemptedProperties: { ...v2, PublicAccessBlockConfiguration: blocked(false) } };
    const update = { ...common, changeType: 'UPDATE', physicalId: NAME, ...(deleted && { oldDeletedBeforeCreate: true }) };
    for (const failedOperations of [
      [update, { ...common, changeType: 'CREATE' }],
      [{ ...common, changeType: 'CREATE' }, update],
    ]) {
      const second = segment(failed[ID]!, v2, { timestamp: 2, runId: 'two', operations: [], failedOperations: failedOperations as never });
      expect(await heldAfter(failed, [segment(before, v2), second])).toBe(kept);
    }
  });

  it.each([true, false])('carries a key only drift reads unless a deploy in between set it (set: %s)', async (set) => {
    const accepted = { ...before, observedProperties: { ...v1, Monitoring: 'on' } };
    const middle = set ? { ...v2, Monitoring: 'on' } : v2;
    const provider = {
      ...providerOf(v2),
      getDriftOnlyReadKeys: (_type: string, bag: Bag) => ('Monitoring' in bag ? [] : ['Monitoring']),
    };
    const capture = captureOf(provider);
    const now = structuredClone(failed);
    const once = unfinished({ [ID]: accepted }, middle);
    capture.kickOffAutoRefreshObservedProperties(now, {}, [
      segment(accepted, middle),
      segment(once[ID]!, v2, { timestamp: 2, runId: 'two' }),
    ]);
    await capture.drainObservedCaptures(now, structuredClone(failed));
    expect('Monitoring' in now[ID]!.observedProperties!).toBe(!set);
  });

  const missing = (times: number) => {
    const provider = providerOf(live);
    for (let n = 0; n < times; n++) provider.readCurrentState.mockRejectedValueOnce(new Error('Rate exceeded'));
    return provider;
  };
  const refresh = async (provider: ReturnType<typeof providerOf>): Promise<ResourceState> => {
    const capture = captureOf(provider);
    const now = structuredClone(failed);
    capture.kickOffAutoRefreshObservedProperties(now, {}, [segment(before, v2)]);
    await capture.drainObservedCaptures(now, structuredClone(failed));
    return now[ID]!;
  };

  it('is kept when the first read of the next deploy fails', async () => {
    const provider = missing(1);
    expect((await refresh(provider)).observedProperties?.['PublicAccessBlockConfiguration']).toEqual(was);
    expect(provider.readCurrentState).toHaveBeenCalledTimes(2);
  });

  it('leaves the record marked when the second read fails too', async () => {
    const provider = missing(2);
    expect(await refresh(provider)).toMatchObject({ observedCaptureMissed: true });
    expect(provider.readCurrentState).toHaveBeenCalledTimes(2);
  });

  it('is kept when the read after a successful update fails once', async () => {
    const provider = missing(1);
    const capture = captureOf(provider);
    const now = structuredClone(failed);
    capture.kickOffObservedCapture(
      provider as never, ID, NAME, TYPE, v2, { afterOwnWrite: true }, undefined, undefined, { sent: [], inPlace: true }
    );
    await capture.drainObservedCaptures(now, structuredClone(start));
    expect(now[ID]!.observedProperties?.['PublicAccessBlockConfiguration']).toEqual(was);
  });

  it('is not taken by a resource the next deploy replaces', async () => {
    const provider = { ...providerOf({ Description: 'three' }), getDriftOnlyReadKeys: () => ['PublicAccessBlockConfiguration'] };
    const capture = captureOf(provider);
    const now = structuredClone(failed);
    capture.kickOffAutoRefreshObservedProperties(now, {}, [segment(before, v2)]);
    const next: Records = { [ID]: record(TYPE, { Description: 'three' }, { physicalId: 'r-2' }) };
    capture.kickOffObservedCapture(
      provider as never, ID, 'r-2', TYPE, { Description: 'three' },
      { afterOwnWrite: true }, undefined, undefined, { sent: [] }
    );
    await capture.drainObservedCaptures(next, structuredClone(failed));
    expect(next[ID]!.observedProperties).toEqual({ Description: 'three' });
  });

  it('gives way to the one the record itself holds', async () => {
    const own = { ...failed, [ID]: { ...failed[ID]!, observedProperties: { ...v2, PublicAccessBlockConfiguration: blocked(false) } } };
    expect(await heldAfter(own, [segment(before, v2)])).toBe(false);
  });

  it('gives way at a property the failed deploy sent', async () => {
    const sent = { ...v2, PublicAccessBlockConfiguration: blocked(false) };
    const next = await deployAfter(unfinished(start, sent), [segment(before, sent)], live);
    expect(next[ID]!.observedProperties).toEqual(live);
  });
});
