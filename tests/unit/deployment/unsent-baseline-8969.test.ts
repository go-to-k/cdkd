import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import { ObservedCapture } from '../../../src/deployment/deploy-engine/observed-capture.js';
import { buildReadCurrentStateContext } from '../../../src/deployment/read-current-state-context.js';
import { withRefreshedObservedBaseline } from '../../../src/deployment/rollback-executor/replay-observed-refresh.js';
import { keptUndeclaredKeys } from '../../../src/deployment/unsent-baseline.js';
import type { RollbackJournalSegment } from '../../../src/types/rollback-journal.js';
import type { ResourceState } from '../../../src/types/state.js';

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
 * the write did not send. What the write moved there is no drift; anything else still is.
 *
 * Property twin of `CdkdCaptureBaseline.tla` (NoOwnMoveReported).
 */
interface Moved {
  before: Bag;
  after: Bag;
  /** The one replica as AWS reads it, beside its Region. */
  was: Bag;
  now: Bag;
}
const onDemand = (MaxReadRequestUnits: number): Bag => ({ ReadOnDemandThroughputSettings: { MaxReadRequestUnits } });
const provisioned = (ReadCapacityUnits: number): Bag => ({ ReadProvisionedThroughputSettings: { ReadCapacityUnits } });
const indexed = (IndexName: string, more: Bag = {}): Bag => ({ IndexName, ...more });
const keyed = (IndexName: string, more: Bag = {}): Bag => ({
  ...indexed(IndexName, more), KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
});
const indexes = (...list: Bag[]): Bag => ({ GlobalSecondaryIndexes: list });
const MOVED: Record<string, Moved> = {
  'an on-demand limit raised': { before: onDemand(50), after: onDemand(55), was: onDemand(50), now: onDemand(55) },
  'a provisioned capacity raised': { before: provisioned(7), after: provisioned(8), was: provisioned(7), now: provisioned(8) },
  'a limit added': { before: {}, after: onDemand(55), was: {}, now: onDemand(55) },
  'a limit removed': { before: onDemand(50), after: {}, was: onDemand(50), now: {} },
  'a billing mode change': {
    before: { BillingMode: 'PAY_PER_REQUEST', ...onDemand(50) }, after: { BillingMode: 'PROVISIONED', ...provisioned(7) },
    was: onDemand(50), now: provisioned(7),
  },
  "an index's limit raised": {
    before: indexes(keyed('one', onDemand(50)), keyed('two')), after: indexes(keyed('one', onDemand(55)), keyed('two')),
    was: indexes(indexed('one', onDemand(50)), indexed('two')), now: indexes(indexed('two'), indexed('one', onDemand(55))),
  },
  'an index added': {
    before: indexes(keyed('one')), after: indexes(keyed('one'), keyed('two', onDemand(55))),
    was: indexes(indexed('one')), now: indexes(indexed('one'), indexed('two', onDemand(55))),
  },
};
const GLOBAL = 'AWS::DynamoDB::GlobalTable';
// AWS does not return the mode, so the template alone never explains the read.
const REPLICAS = { Replicas: [{ Region: 'us-east-1', GlobalTableSettingsReplicationMode: 'ENABLED' }] };
const replicas = (one: Bag, ...others: Bag[]): Bag => ({ Replicas: [{ Region: 'us-east-1', TableClass: 'STANDARD', ...one }, ...others] });

/** The write under test takes a table from `c.before` to `c.after`; `outside` is what AWS holds beside it. */
async function move(writer: string, write: (typeof WRITERS)[keyof typeof WRITERS], c: Moved, live: Bag, snapshot = replicas(c.was)): Promise<string[]> {
  const from = { ...REPLICAS, ...c.before };
  const to = { ...REPLICAS, ...c.after };
  const read = { ...c.after, ...live };
  if (writer !== 'rollback') {
    const start: Records = { [ID]: record(GLOBAL, from, { observedProperties: { ...c.before, ...snapshot } }) };
    return drift(await write(start, to, read), read);
  }
  // It restores `after`; the snapshot of the deploy it undoes holds `before`.
  const start: Records = { [ID]: record(GLOBAL, to, { observedProperties: { ...c.after, ...snapshot } }) };
  return drift(await rollBack(start, from, read, {}, undefined, { ...c.before, ...snapshot }), read);
}

describe.each(Object.entries(WRITERS))("a value a %s moves under a property it did not send", (writer, write) => {
  it.each(Object.entries(MOVED))('is no drift: %s', async (_name, c) => {
    expect(await move(writer, write, c, replicas(c.now))).toEqual([]);
  });

  it.each(Object.entries(MOVED))('hides no outside change beside it: %s', async (_name, c) => {
    expect(await move(writer, write, c, replicas({ ...c.now, TableClass: 'STANDARD_INFREQUENT_ACCESS' }))).toEqual(['Replicas']);
  });

  it('keeps reporting another value at that member', async () => {
    expect(await move(writer, write, MOVED['an on-demand limit raised']!, replicas(onDemand(90)))).toEqual(['Replicas']);
  });

  it('keeps reporting a replica added outside with the value sent', async () => {
    const added = { Region: 'us-west-2', ...onDemand(55) };
    expect(await move(writer, write, MOVED['an on-demand limit raised']!, replicas(onDemand(55), added))).toEqual(['Replicas']);
  });
});

describe('a grant that looks like what the write sent', () => {
  it('stays reported', async () => {
    const nested = (Principal: string): Bag => ({ ResourcePolicy: { PolicyDocument: document(Principal) } });
    const stream = (Principal: string): Bag => ({ ReplicaStreamSpecification: nested(Principal) });
    const c: Moved = { before: stream('own'), after: stream('*'), was: nested('own'), now: nested('*') };
    for (const [writer, write] of [['deploy', deploy], ['rollback', rollBack]] as const) {
      expect(await move(writer, write, c, replicas(c.now)), writer).toEqual(['Replicas']);
    }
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
        siblings: { I: record('AWS::EC2::SecurityGroupIngress', { ...rule(22, '10.0.0.0/8'), GroupId: NAME }, { physicalId: 'sgr-1' }) },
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
