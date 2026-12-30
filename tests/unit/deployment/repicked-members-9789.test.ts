import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { buildRevertNewProperties } from '../../../src/cli/commands/drift/revert-payload.js';
import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import { ANY_VALUE, FILLED_ON_READ } from '../../../src/analyzer/drift-aws-spellings.js';
import { ObservedCapture } from '../../../src/deployment/deploy-engine/observed-capture.js';
import { buildReadCurrentStateContext } from '../../../src/deployment/read-current-state-context.js';
import { withRefreshedObservedBaseline } from '../../../src/deployment/rollback-executor/replay-observed-refresh.js';
import { DLMLifecyclePolicyProvider } from '../../../src/provisioning/providers/dlm-lifecycle-policy-provider.js';
import { REPICKED_MEMBERS } from '../../../src/provisioning/repicked-members.js';
import {
  sentDesiredOf,
  sentValueComparator,
  sentValueUnheld,
} from '../../../src/deployment/unsettled-convergence.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { RollbackJournalSegment } from '../../../src/types/rollback-journal.js';
import type { ResourceState } from '../../../src/types/state.js';

/**
 * go-to-k/cdkd#9789: DLM chooses a schedule's start time again on every update that sends the
 * schedule without one. After such a write the baseline holds AWS's choice; a time the write did
 * not send, or that the template declares, is compared as before.
 *
 * Property twin of `CdkdCaptureBaseline.tla` (NoOwnMoveReported, NoSilentClean).
 */
type Bag = Record<string, any>;
type Records = Record<string, ResourceState>;
type Route = 'sdk' | 'cc-api';

const TYPE = 'AWS::DLM::LifecyclePolicy';
const ID = 'Policy';
const NAME = 'policy-1';
const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
beforeEach(() => vi.clearAllMocks());

const schedule = (Name: string, create: Bag = {}, Count = 1): Bag => ({
  Name,
  CreateRule: { Interval: 12, IntervalUnit: 'HOURS', ...create },
  RetainRule: { Count },
});
const policy = (Schedules: Bag[], more: Bag = {}): Bag => ({
  Description: 'one',
  State: 'DISABLED',
  ExecutionRoleArn: 'arn:aws:iam::<ACCOUNT_ID>:role/r',
  PolicyDetails: {
    PolicyType: 'EBS_SNAPSHOT_MANAGEMENT',
    ResourceTypes: ['VOLUME'],
    TargetTags: [{ Key: 'k', Value: 'v' }],
    Schedules,
  },
  Tags: [{ Key: 't', Value: '1' }],
  ...more,
});

/** Measured on AWS: UpdateLifecyclePolicy replaces the details; Cloud Control sends changed ones. */
class Dlm {
  live: Bag = {};
  private picks = 0;
  constructor(private readonly route: Route) {}
  private pick = (one: Bag): Bag => {
    const { Times, ...rule } = one['CreateRule'];
    const filled = { CopyTags: false, ...one, RetainRule: { Interval: 0, ...one['RetainRule'] } };
    if (rule['CronExpression'] !== undefined) return { ...filled, CreateRule: { Interval: 0, ...rule } };
    const chosen = Times?.length > 0 ? Times : [`0${++this.picks % 10}:${10 + this.picks}`];
    return { ...filled, CreateRule: { Location: 'CLOUD', ...rule, Times: chosen } };
  };
  write(properties: Bag, from?: Bag): void {
    const sent =
      this.route === 'sdk' ||
      JSON.stringify(from?.['PolicyDetails']) !== JSON.stringify(properties['PolicyDetails']);
    const { PolicyDetails, ...rest } = structuredClone(properties);
    this.live = {
      ...rest,
      PolicyDetails: sent
        ? { ...PolicyDetails, Schedules: PolicyDetails.Schedules.map(this.pick) }
        : this.live['PolicyDetails'],
    };
  }
}

function providerOf(live: Bag, route: Route): ResourceProvider {
  const provider = new DLMLifecyclePolicyProvider() as ResourceProvider;
  const readCurrentState = vi.fn(async () => structuredClone(live));
  return route === 'sdk'
    ? Object.assign(provider, { readCurrentState })
    : ({ readCurrentState } as unknown as ResourceProvider);
}

const recordOf = (properties: Bag, provisionedBy: Route, observedProperties?: Bag): ResourceState => ({
  physicalId: NAME,
  resourceType: TYPE,
  properties,
  attributes: {},
  dependencies: [],
  provisionedBy,
  ...(observedProperties && { observedProperties: structuredClone(observedProperties) }),
});

const captureOf = (provider: ResourceProvider, provisionedBy: Route): ObservedCapture =>
  new ObservedCapture({
    logger,
    options: { captureObservedState: true, dryRun: false },
    resolver: {} as never,
    providerRegistry: { getProviderFor: () => ({ provider, provisionedBy }) } as never,
    printingSecretsFor: () => undefined,
    fingerprintNoEchoValues: () => undefined,
    provenanceCapture: () => ({ drainProvenanceCaptures: async () => 0 }) as never,
    usedSecret: () => false,
  });

const kickOff = (capture: ObservedCapture, provider: ResourceProvider, properties: Bag): void =>
  capture.kickOffObservedCapture(
    provider, ID, NAME, TYPE, properties,
    { afterOwnWrite: true }, undefined, undefined, { sent: [], inPlace: true }
  );

interface Step {
  before: ResourceState;
  to: Bag;
  aws: Dlm;
  route: Route;
}

async function deploy({ before, to, aws, route }: Step): Promise<ResourceState> {
  aws.write(to, before.properties);
  const provider = providerOf(aws.live, route);
  const capture = captureOf(provider, route);
  const now: Records = { [ID]: recordOf(to, route) };
  kickOff(capture, provider, to);
  await capture.drainObservedCaptures(now, structuredClone({ [ID]: before }));
  return now[ID]!;
}

const failed = (before: ResourceState, to: Bag): { state: Records; segments: RollbackJournalSegment[] } => {
  const { observedProperties: _was, ...rest } = structuredClone(before);
  return {
    state: { [ID]: { ...rest, properties: to, observedCaptureMissed: true } },
    segments: [
      {
        timestamp: 1,
        runId: 'one',
        reason: 'no-rollback-failure',
        initialDeploy: false,
        operations: [
          { logicalId: ID, changeType: 'UPDATE', resourceType: TYPE, physicalId: NAME, previousState: structuredClone(before), properties: to },
        ],
      },
    ],
  };
};

/** A deploy that failed after this update, then one with nothing, or something, more to update. */
const failThenDeploy = (again: boolean) => async ({ before, to, aws, route }: Step): Promise<ResourceState> => {
  aws.write(to, before.properties);
  const last = again ? { ...to, Description: 'again' } : to;
  if (again) aws.write(last, to);
  const { state, segments } = failed(before, to);
  const provider = providerOf(aws.live, route);
  const capture = captureOf(provider, route);
  const now = structuredClone(state);
  capture.kickOffAutoRefreshObservedProperties(now, { stackInstanceId: 'i' }, segments, async function* () {});
  const next: Records = { [ID]: { ...now[ID]!, properties: last } };
  if (again) kickOff(capture, provider, last);
  await capture.drainObservedCaptures(again ? next : now, structuredClone(state));
  return (again ? next : now)[ID]!;
};

/** Undoes a deploy that went from `to` to `before`'s template, so `to` is what is restored. */
async function rollBack(
  restored: ResourceState,
  forward: Bag,
  aws: Dlm,
  route: Route,
  forwardSnapshot?: Bag
): Promise<ResourceState> {
  aws.write(restored.properties, forward);
  return withRefreshedObservedBaseline(structuredClone(restored), {
    provider: providerOf(aws.live, route),
    op: { logicalId: ID, resourceType: TYPE, properties: forward },
    desiredProps: restored.properties,
    restored: structuredClone(restored),
    stateResources: { [ID]: { ...restored, properties: forward, ...(forwardSnapshot && { observedProperties: forwardSnapshot }) } },
    secrets: new Map(),
    noEcho: { substituted: [] },
    mask: (text) => text,
    logger,
    inScope: (fn) => fn(),
    capture: true,
    applied: true,
    publicTokens: new Set(),
    routedTo: route,
  });
}

async function drift(resource: ResourceState, live: Bag, route: Route): Promise<string[]> {
  const changes = await computeDriftChanges({
    resource,
    logicalId: ID,
    provider: providerOf(live, route),
    comparisonBaseline: resource.observedProperties ?? resource.properties,
    aws: structuredClone(live),
    resolvePrincipalUniqueId: async () => undefined,
    readContext: buildReadCurrentStateContext({ resources: { [ID]: resource } } as never, ID),
  });
  return changes.map((change) => change.path).sort();
}

const edited = (live: Bag, edit: (one: Bag) => void): Bag => {
  const out = structuredClone(live);
  edit(out['PolicyDetails'].Schedules.find((one: Bag) => one['Name'] === 'a'));
  return out;
};
const EDITS: Record<string, (one: Bag) => void> = {
  'its start time': (one) => void (one['CreateRule'].Times = ['23:59']),
  'its retention': (one) => void (one['RetainRule'].Count = 9),
  'a member no template has': (one) => void (one['CopyTags'] = true),
};

const [a, b] = [schedule('a'), schedule('b')];
const fixed = schedule('a', { Times: ['09:00'] });
const cron: Bag = { ...a, CreateRule: { CronExpression: 'cron(0 9 * * ? *)' } };
const CHANGES: Record<string, [Bag, Bag]> = {
  'the description': [policy([a, b]), policy([a, b], { Description: 'two' })],
  'the tags': [policy([a, b]), policy([a, b], { Tags: [{ Key: 't', Value: '2' }] })],
  'a schedule': [policy([a, b]), policy([schedule('a', {}, 2), b])],
  'another schedule': [policy([a, b]), policy([a, schedule('b', {}, 2)])],
  'the order of the schedules': [policy([a, b]), policy([b, a])],
  'the schedules, one more': [policy([a]), policy([b, a])],
  'the schedules, one less': [policy([b, a]), policy([a])],
  'a schedule beside one with a declared time': [policy([a, schedule('b', { Times: ['10:00'] })]), policy([a, schedule('b', { Times: ['11:00'] })])],
  'a time, no longer declared': [policy([fixed, b]), policy([a, b])],
  'a time, now declared': [policy([a, b]), policy([fixed, b])],
  'a declared time': [policy([fixed, b]), policy([schedule('a', { Times: ['10:00'] }), b])],
  'the description beside a declared time': [policy([fixed]), policy([fixed], { Description: 'two' })],
  'a cron schedule to an interval': [policy([cron, b]), policy([a, b])],
  'an interval to a cron schedule': [policy([a, b]), policy([cron, b])],
};

const WRITERS: Record<string, (step: Step) => Promise<ResourceState>> = {
  deploy,
  'failed deploy, then one with nothing to update,': failThenDeploy(false),
  'failed deploy, then one more update,': failThenDeploy(true),
  rollback: async ({ before, to, aws, route }) => {
    // The restored record was read under `to`, before the deploy this undoes.
    const own = new Dlm(route);
    own.write(to);
    return rollBack(recordOf(to, route, own.live), before.properties, aws, route, aws.live);
  },
};

const start = (from: Bag, route: Route): { aws: Dlm; before: ResourceState } => {
  const aws = new Dlm(route);
  aws.write(from);
  return { aws, before: recordOf(from, route, aws.live) };
};
const sendsDetails = (route: Route, [from, to]: [Bag, Bag]): boolean =>
  route === 'sdk' || JSON.stringify(from['PolicyDetails']) !== JSON.stringify(to['PolicyDetails']);

describe.each(['sdk', 'cc-api'] as const)('through %s', (route) => {
  describe.each(Object.entries(WRITERS))('a %s that changes', (_writer, write) => {
    it.each(Object.entries(CHANGES))('%s: reports no time AWS chose, and every later change', async (_name, [from, to]) => {
      const { aws, before } = start(from, route);
      const after = await write({ before, to, aws, route });
      expect(await drift(after, aws.live, route)).toEqual([]);
      expect(logger.warn).not.toHaveBeenCalled();
      for (const [name, edit] of Object.entries(EDITS)) {
        // AWS takes no start time beside a cron expression.
        if (name === 'its start time' && to === CHANGES['an interval to a cron schedule']![1]) continue;
        expect(await drift(after, edited(aws.live, edit), route), name).not.toEqual([]);
      }
    });
  });

  it.each(Object.entries(CHANGES))('a failed deploy of %s, undone by the next deploy or by one that fails too', async (_name, [from, to]) => {
    for (const failsAgain of [false, true]) {
      const { aws, before } = start(from, route);
      aws.write(to, from);
      aws.write(from, to);
      const one = failed(before, to);
      const two = failed(one.state[ID]!, from);
      const state = failsAgain ? two.state : one.state;
      const segments = failsAgain
        ? [...one.segments, { ...two.segments[0]!, timestamp: 2, runId: 'two' }]
        : one.segments;
      const provider = providerOf(aws.live, route);
      const capture = captureOf(provider, route);
      const now = structuredClone(state);
      capture.kickOffAutoRefreshObservedProperties(now, { stackInstanceId: 'i' }, segments, async function* () {});
      const next: Records = failsAgain ? now : { [ID]: { ...now[ID]!, properties: from } };
      if (!failsAgain) kickOff(capture, provider, from);
      await capture.drainObservedCaptures(next, structuredClone(state));
      expect(await drift(next[ID]!, aws.live, route), `fails again: ${failsAgain}`).toEqual([]);
    }
  });

  it('an update that sends an unsettled property again, unchanged', async () => {
    const [from] = CHANGES['the description']!;
    const { aws, before } = start(from, route);
    before.unsettledProperties = [route === 'sdk' ? 'Description' : 'PolicyDetails'];
    const late = structuredClone(aws.live);
    aws.write(from, route === 'sdk' ? from : {});
    const again = async (live: Bag): Promise<ResourceState> => {
      const provider = providerOf(live, route);
      const capture = captureOf(provider, route);
      const now: Records = { [ID]: recordOf(from, route) };
      kickOff(capture, provider, from);
      await capture.drainObservedCaptures(now, structuredClone({ [ID]: before }));
      return now[ID]!;
    };
    const fresh = await again(aws.live);
    expect(await drift(fresh, aws.live, route)).toEqual([]);
    expect(fresh.sentUnshownKeys).toBeUndefined();
    expect((await again(late)).sentUnshownKeys).toEqual(['PolicyDetails']);
  });

  it('an empty list of times leaves the choice to AWS too', async () => {
    const [from, to] = [1, 2].map((count) => policy([schedule('a', { Times: [] }, count)])) as [Bag, Bag];
    const { aws, before } = start(from, route);
    const after = await deploy({ before, to, aws, route });
    expect(await drift(after, aws.live, route)).toEqual([]);
  });

  it.each(Object.entries(EDITS))('a change of %s before an update of the description', async (_name, edit) => {
    const [from, to] = CHANGES['the description']!;
    const { aws, before } = start(from, route);
    aws.live = edited(aws.live, edit);
    expect(await drift(before, aws.live, route)).not.toEqual([]);
    const after = await deploy({ before, to, aws, route });
    // Sent, the details are AWS's own again; not sent, the change is still there.
    expect((await drift(after, aws.live, route)).length > 0).toBe(!sendsDetails(route, [from, to]));
  });

  it.each(Object.entries(EDITS))('a change of %s stays reported by a deploy that writes nothing', async (_name, edit) => {
    const [from] = CHANGES['the description']!;
    const { aws, before } = start(from, route);
    const live = edited(aws.live, edit);
    const provider = providerOf(live, route);
    const capture = captureOf(provider, route);
    const now = structuredClone({ [ID]: before });
    capture.kickOffAutoRefreshObservedProperties(now, { stackInstanceId: 'i' }, [], async function* () {});
    await capture.drainObservedCaptures(now, structuredClone({ [ID]: before }));
    expect(await drift(now[ID]!, live, route)).not.toEqual([]);
  });

  it.each(['deploy', 'rollback'])('--revert after a %s puts the last chosen time back, --accept records the new one', async (writer) => {
    const [from, to] = CHANGES['another schedule']!;
    const { aws, before } = start(from, route);
    const after = await WRITERS[writer]!({ before, to, aws, route });
    const chosen = structuredClone(aws.live);
    const live = edited(aws.live, EDITS['its start time']!);
    const changes = [{ path: 'PolicyDetails.Schedules', stateValue: undefined, awsValue: undefined }];
    const sent = buildRevertNewProperties(changes, after.observedProperties!, live);
    aws.write(sent, live);
    expect(aws.live).toEqual(chosen);
    expect(await drift(after, aws.live, route)).toEqual([]);
    expect(await drift({ ...after, observedProperties: live }, live, route)).toEqual([]);
  });

  it('a read that still shows the time from before the write is noted, so a revert leaves it alone', async () => {
    for (const [name, [from, to]] of Object.entries(CHANGES)) {
      const { aws, before } = start(from, route);
      const earlier = structuredClone(aws.live);
      const fresh = await deploy({ before, to, aws, route });
      // Only the SDK provider knows AWS's defaults.
      if (route === 'sdk') expect({ name, keys: fresh.sentUnshownKeys }).toEqual({ name, keys: undefined });
      const lagging = { live: earlier, write: () => undefined } as unknown as Dlm;
      const { sentUnshownKeys = [] } = await deploy({ before, to, aws: lagging, route });
      const chosen = to['PolicyDetails'].Schedules.some(
        (one: Bag) =>
          !one['CreateRule'].Times &&
          !one['CreateRule'].CronExpression &&
          earlier['PolicyDetails'].Schedules.some((was: Bag) => was['Name'] === one['Name'] && was['CreateRule'].Times)
      );
      if (chosen && sendsDetails(route, [from, to])) expect({ name, sentUnshownKeys }).toEqual({ name, sentUnshownKeys: ['PolicyDetails'] });
    }
  });

  it('a rollback whose read still shows the time of the failed deploy is noted', async () => {
    for (const forward of [policy([fixed, b]), policy([schedule('a', {}, 2), b])]) {
      const plain = policy([a, b]);
      const { aws, before } = start(plain, route);
      aws.write(forward, plain);
      const held = structuredClone(aws.live);
      // Only the start times are late.
      const lagging = {
        write: () => undefined,
        live: edited(held, (one) => void (one['RetainRule'].Count = 1)),
      } as unknown as Dlm;
      expect((await rollBack(before, forward, lagging, route, held)).sentUnshownKeys).toEqual(['PolicyDetails']);
      // An automatic rollback has no read of the failed deploy's; its own can be older still.
      const older = { write: () => undefined, live: before.observedProperties } as unknown as Dlm;
      const again = await rollBack(before, forward, older, route, {});
      expect(again.sentUnshownKeys).toEqual(['PolicyDetails']);
      expect((await rollBack(before, forward, aws, route, held)).sentUnshownKeys).toBeUndefined();
    }
  });

  it('a late read of a declared time is noted where the property was unsettled', async () => {
    const [from, to] = [policy([fixed, b]), policy([a, b])];
    const { aws, before } = start(from, route);
    const { observedProperties: _none, ...unread } = before;
    const late = { live: aws.live, write: () => undefined } as unknown as Dlm;
    const after = await deploy({ before: { ...unread, unsettledProperties: ['PolicyDetails'] }, to, aws: late, route });
    expect(after.sentUnshownKeys).toEqual(['PolicyDetails']);
  });

  it('a rollback AWS answers no read after is noted, and keeps the time it had', async () => {
    const { aws, before } = start(policy([a, b]), route);
    const unanswered = { live: undefined, write: () => undefined } as unknown as Dlm;
    const after = await rollBack(before, policy([a, b], { Description: 'two', PolicyDetails: policy([fixed, b])['PolicyDetails'] }), unanswered, route, {});
    expect(after.observedProperties!['PolicyDetails']).toEqual(aws.live['PolicyDetails']);
    expect(after.sentUnshownKeys).toEqual(['PolicyDetails']);
  });

  it('a late read of the deploy after a failed one is noted', async () => {
    const [from, to] = [policy([a, b]), policy([schedule('a', {}, 2), b])];
    const { aws, before } = start(from, route);
    const late = {
      write: () => undefined,
      live: edited(aws.live, (one) => void (one['RetainRule'].Count = 2)),
    } as unknown as Dlm;
    for (const again of [false, true]) {
      expect((await failThenDeploy(again)({ before, to, aws: late, route })).sentUnshownKeys, `${again}`).toEqual(expect.arrayContaining(['PolicyDetails']));
    }
  });

  it('a sent value AWS does not show is noted beside its defaults', async () => {
    const [from, to] = [policy([a, b]), policy([schedule('a', {}, 2), b])];
    const { aws, before } = start(from, route);
    const write = aws.write.bind(aws);
    aws.write = (...args) => {
      write(...args);
      aws.live = edited(aws.live, (one) => void (one['RetainRule'].Count = 1));
    };
    expect((await deploy({ before, to, aws, route })).sentUnshownKeys).toEqual(['PolicyDetails']);
  });

  it('a rollback after the time was accepted takes the time DLM then chose, and says nothing of it', async () => {
    const plain = policy([a, b]);
    const { aws, before } = start(plain, route);
    const accepted = { ...before, observedProperties: edited(aws.live, EDITS['its start time']!) };
    aws.live = structuredClone(accepted.observedProperties);
    const forward = policy([fixed, b]);
    aws.write(forward, plain);
    const after = await rollBack(accepted, forward, aws, route, aws.live);
    expect(await drift(after, aws.live, route)).toEqual([]);
    const said = [logger.info, logger.warn].flatMap((log) => log.mock.calls.flat()).join('\n');
    expect(said).not.toContain('CreateRule.Times');
  });

  it('a declared member changed right after the write is reported', async () => {
    const [from, to] = CHANGES['another schedule']!;
    const { aws, before } = start(from, route);
    const write = aws.write.bind(aws);
    aws.write = (...args) => {
      write(...args);
      aws.live = edited(aws.live, EDITS['its retention']!);
    };
    const after = await deploy({ before, to, aws, route });
    expect(await drift(after, aws.live, route)).not.toEqual([]);
  });
});

/**
 * Each member AWS decides for a list element (`FILLED_ON_READ`) that no row says it chooses again:
 * a write that leaves it out does not change it, or something else already takes the new value.
 */
const NOT_CHOSEN_AGAIN: Record<string, string> = {
  'AWS::AutoScaling::AutoScalingGroup MixedInstancesPolicy.LaunchTemplate.Overrides.LaunchTemplateSpecification LaunchTemplateId': 'the declared template',
  'AWS::AutoScaling::AutoScalingGroup MixedInstancesPolicy.LaunchTemplate.Overrides.LaunchTemplateSpecification LaunchTemplateName': 'the declared template',
  'AWS::EC2::SecurityGroup SecurityGroupIngress SourceSecurityGroupOwnerId': 'the account of the declared group',
  'AWS::EFS::FileSystem ReplicationConfiguration.Destinations FileSystemId': 'the file system AWS made once',
  'AWS::ElasticLoadBalancingV2::TargetGroup Targets AvailabilityZone': 'where the declared target is',
  'AWS::EMR::InstanceFleetConfig InstanceTypeConfigs EbsConfiguration': 'fixed at creation',
  'AWS::Lightsail::Instance Hardware.Disks SizeInGb': 'the bundle',
  'AWS::Lightsail::Instance Hardware.Disks IOPS': 'the bundle',
  'AWS::S3::Bucket ReplicationConfiguration.Rules Id': '`isGenerated` in unsent-members.ts',
  'AWS::S3Express::DirectoryBucket LifecycleConfiguration.Rules Id': '`isGenerated` in unsent-members.ts',
  'AWS::SSM::Document Requires Version': 'the declared document',
};

it('every member AWS decides for a list element says whether an update chooses it again', () => {
  const nameOf = (path: readonly unknown[]): string =>
    path.filter((step) => typeof step === 'string' && step !== '*').join('.');
  const decided = Object.entries(FILLED_ON_READ).flatMap(([type, rows]) =>
    rows.flatMap(({ path, members }) =>
      Object.entries(members)
        .filter(([, value]) => value === ANY_VALUE)
        .map(([member]) => ({ name: `${type} ${nameOf(path)} ${member}`, path: `${type} ${nameOf(path)}.${member}` }))
    )
  );
  const again = new Set(
    Object.entries(REPICKED_MEMBERS).flatMap(([type, rows]) => rows.map(({ path }) => `${type} ${nameOf(path)}`))
  );
  expect(again.size).toBeGreaterThan(0);
  expect(decided.filter(({ path }) => !again.has(path)).map(({ name }) => name).sort()).toEqual(
    Object.keys(NOT_CHOSEN_AGAIN).sort()
  );
});

const rules = (...copies: Bag[]): Bag => ({
  CrossRegionCopyRules: copies.map((rule, i) => ({ TargetRegion: `r${i}`, Encrypted: false, ...rule })),
});
it.each<[string, Bag, Bag, boolean]>([
  ['a declared false AWS holds as true', { CopyTags: false }, { CopyTags: true }, true],
  ['a declared true AWS holds as false', { CopyTags: true }, { CopyTags: false }, true],
  ['a default AWS fills', {}, { CopyTags: false }, false],
  ['copy rules AWS holds otherwise', rules({ CopyTags: false }, {}), rules({ CopyTags: true }, { CopyTags: true }), true],
  ['copy rules AWS adds members to', rules({}, {}), rules({ CopyTags: true }, { CopyTags: true }), false],
])('whether AWS holds a sent schedule: %s', async (_what, declared, live, unheld) => {
  const sent = policy([{ ...a, ...declared }]);
  const cmp = await sentValueComparator(new DLMLifecyclePolicyProvider() as ResourceProvider, TYPE, NAME, sent);
  const read = policy([{ ...a, CopyTags: false, ...live }]);
  expect(sentValueUnheld(cmp, 'PolicyDetails', sent, sentDesiredOf(cmp, sent), read)).toBe(unheld);
});
