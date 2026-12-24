/**
 * go-to-k/cdkd#9082: a statement added by hand to an event bus whose template sets no policy was
 * never reported, because separate `AWS::Events::EventBusPolicy` resources write the same document.
 */
import { describe, expect, it, vi } from 'vite-plus/test';
import {
  EventBridgeClient,
  PutPermissionCommand,
  RemovePermissionCommand,
} from '@aws-sdk/client-eventbridge';
import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import {
  ObservedCapture,
  pruneMembersSiblingsStoppedWriting,
} from '../../../src/deployment/deploy-engine/observed-capture.js';
import { baselineHoldingExpected } from '../../../src/deployment/expected-baseline.js';
import { OtherStackMembers } from '../../../src/deployment/other-stack-members.js';
import { withoutOutsideMembers } from '../../../src/deployment/outside-members.js';
import { buildReadCurrentStateContext } from '../../../src/deployment/read-current-state-context.js';
import {
  busStatementsStoppedWriting,
  withoutSiblingBusStatements,
} from '../../../src/provisioning/event-bus-statements.js';
import {
  withheldAcceptRefusal,
  withholdUnexplained,
} from '../../../src/cli/commands/drift/withheld-members.js';
import { siblingOwnedRevertDesired } from '../../../src/provisioning/sibling-owned-members.js';
import { EventBridgeBusProvider } from '../../../src/provisioning/providers/eventbridge-bus-provider.js';
import {
  busStatementRevertRefusal,
  customWriterRevertRefusal,
} from '../../../src/cli/commands/drift/revert-sibling.js';
import type { ReadCurrentStateContext } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';

type Bag = Record<string, unknown>;
type Siblings = NonNullable<ReadCurrentStateContext['siblings']>;
const BUS = 'the-bus';
const TYPE = 'AWS::Events::EventBus';
const statement = (Sid: string, extra: Bag = {}): Bag => ({
  Sid,
  Effect: 'Allow',
  Principal: { AWS: `arn:aws:iam::123456789012:role/${Sid}` },
  Action: 'events:PutEvents',
  Resource: `arn:aws:events:us-east-1:123456789012:event-bus/${BUS}`,
  ...extra,
});
const OWN = statement('own');
const HAND = statement('hand', { Principal: '*' });
const { Sid: _sid, ...NAMELESS } = statement('nameless');
const policy = (...Statement: Bag[]): Bag | undefined =>
  Statement.length === 0 ? undefined : { Version: '2012-10-17', Statement };
const writer = (properties: Bag): Siblings[string] => ({
  resourceType: 'AWS::Events::EventBusPolicy',
  physicalId: 'p',
  properties,
});
const ownWriter = { P: writer({ EventBusName: BUS, StatementId: 'own', Statement: OWN }) };

const provider = new EventBridgeBusProvider();
const bag = (Policy: unknown): Bag => ({ Name: BUS, ...(Policy !== undefined && { Policy }) });
const record = (observed: Bag, properties: Bag = { Name: BUS }): ResourceState =>
  ({
    resourceType: TYPE,
    physicalId: BUS,
    properties,
    observedProperties: observed,
    attributes: {},
    dependencies: [],
  }) as never;

const compare = (
  live: unknown,
  siblings: Siblings | undefined,
  recorded?: unknown,
  extra: Partial<ResourceState> = {}
) =>
  computeDriftChanges({
    resource: { ...record(bag(recorded)), ...extra },
    logicalId: 'Bus',
    provider,
    comparisonBaseline: bag(recorded),
    aws: bag(live),
    resolvePrincipalUniqueId: async () => undefined,
    ...(siblings !== undefined && { readContext: { siblings } }),
  });

const REPORTED: Array<[string, Bag | undefined, Siblings, Bag | undefined]> = [
  ['nothing else writes the bus', policy(HAND), {}, undefined],
  ['a separate statement is there too', policy(OWN, HAND), ownWriter, undefined],
  ['a separate statement was recorded', policy(OWN, HAND), ownWriter, policy(OWN)],
  ['a statement without an id', policy(OWN, NAMELESS), ownWriter, policy(OWN)],
  [
    'only another bus has a separate statement',
    policy(HAND),
    { P: writer({ EventBusName: 'other', StatementId: 'hand' }) },
    undefined,
  ],
  [
    'a recorded statement was changed',
    policy({ ...HAND, Action: 'events:*' }),
    {},
    policy(HAND),
  ],
  ['another one was recorded', policy(HAND, statement('second')), {}, policy(HAND)],
];
const QUIET: Array<[string, Bag | undefined, Siblings | undefined, Bag | undefined]> = [
  ['no policy', undefined, {}, undefined],
  ['only the separate statement', policy(OWN), ownWriter, undefined],
  [
    'the separate statement by the ARN of the bus',
    policy(OWN),
    {
      P: writer({
        EventBusName: `arn:aws:events:us-east-1:123456789012:event-bus/${BUS}`,
        StatementId: 'own',
      }),
    },
    undefined,
  ],
  ['the separate statement gained a condition', policy({ ...OWN, Condition: {} }), ownWriter, policy(OWN)],
  ['the separate resource was removed', undefined, {}, policy(OWN)],
  ['a recorded statement was removed', policy(OWN), ownWriter, policy(OWN, HAND)],
  ['an accepted statement', policy(OWN, HAND), ownWriter, policy(HAND)],
  ['nothing was read about other resources', policy(HAND), undefined, undefined],
  [
    'a separate resource whose bus is redacted',
    policy(HAND),
    { P: writer({ EventBusName: '***', StatementId: 'x' }) },
    undefined,
  ],
  [
    'a separate resource whose statement id is a reference',
    policy(HAND),
    { P: writer({ EventBusName: BUS, StatementId: '{{resolve:secretsmanager:s:SecretString:i}}' }) },
    undefined,
  ],
];

describe('a statement added to an event bus that sets no policy (#9082)', () => {
  it.each(REPORTED)('is drift: %s', async (_label, live, siblings, recorded) => {
    const changes = await compare(live, siblings, recorded);
    expect(changes.map((change) => change.path.split('.')[0])).toContain('Policy');
    expect(JSON.stringify(changes)).not.toContain('role/own');
  });

  it.each(QUIET)('is not drift: %s', async (_label, live, siblings, recorded) => {
    expect(await compare(live, siblings, recorded)).toEqual([]);
  });

  it('is compared after an update recorded the key as written by another resource', async () => {
    const extra = { undeclaredWrittenKeys: ['Policy'] } as Partial<ResourceState>;
    expect(await compare(policy(OWN, HAND), ownWriter, policy(OWN), extra)).not.toEqual([]);
  });

  it.each(REPORTED)('is not recorded by the next deploy: %s', async (_label, live, siblings, recorded) => {
    const stored = withoutOutsideMembers(record({}), bag(live), bag(recorded), { siblings });
    expect(await compare(live, siblings, stored['Policy'])).not.toEqual([]);
    expect(await compare(policy(OWN), ownWriter, stored['Policy'])).toEqual([]);
  });

  /** Statements only a write of the whole document could put back or take off. */
  const REFUSED = ['a statement without an id', 'a recorded statement was changed'];

  it.each(REPORTED)('a revert takes it off, or says why not: %s', async (label, live, siblings, recorded) => {
    const changes = await compare(live, siblings, recorded);
    const refused = REFUSED.includes(label);
    const report = { state: { resources: { Bus: record(bag(recorded)) } } } as never;
    const outcome = { resourceType: TYPE, logicalId: 'Bus', changes };
    expect(busStatementRevertRefusal(outcome, report) !== undefined).toBe(refused);
    // As the revert builds it: AWS's read, with each reported key back at its recorded value.
    const before = { ...live, Statement: changes[0]!.stateValue };
    const desired = siblingOwnedRevertDesired(
      TYPE, BUS, bag(before), bag(live), { Name: BUS }, { siblings }
    );
    if (refused) {
      expect(desired['Policy']).toEqual(live);
      return;
    }
    const statements = (desired['Policy'] as Bag)['Statement'] as Bag[];
    expect(statements.some((s) => s['Sid'] === 'own')).toBe(JSON.stringify(live).includes('role/own'));
    expect(await compare(desired['Policy'], siblings, recorded)).toEqual([]);
  });

  it('is refused on Cloud Control, which writes the whole policy', async () => {
    const changes = await compare(policy(OWN, HAND), ownWriter);
    const refusal = (provisionedBy: string): string | undefined =>
      busStatementRevertRefusal(
        { resourceType: TYPE, logicalId: 'Bus', changes },
        { state: { resources: { Bus: { ...record({}), provisionedBy } } } } as never
      );
    expect(refusal('cc-api')).toContain('put-permission');
    expect(refusal('sdk')).toBeUndefined();
  });

  it('a Deny is taken off only beside a recorded statement', async () => {
    const deny = statement('deny', { Effect: 'Deny' });
    const refusal = async (recorded: Bag | undefined): Promise<string | undefined> => {
      const live = policy(...((recorded?.['Statement'] as Bag[]) ?? []), deny);
      const changes = await compare(live, {}, recorded);
      expect(changes).not.toEqual([]);
      const desired = siblingOwnedRevertDesired(
        TYPE, BUS, { ...bag(live), Policy: recorded ?? { Statement: [] } }, bag(live), { Name: BUS }, { siblings: {} }
      );
      expect(JSON.stringify(desired).includes('Deny')).toBe(recorded === undefined);
      const beside = siblingOwnedRevertDesired(
        TYPE, BUS, bag(policy(OWN)), bag(policy(OWN, deny)), { Name: BUS }, { siblings: ownWriter }
      );
      expect(beside['Policy']).toEqual(policy(OWN, deny));
      return busStatementRevertRefusal(
        { resourceType: TYPE, logicalId: 'Bus', changes },
        { state: { resources: { Bus: record(bag(recorded)) } } } as never
      );
    };
    expect(await refusal(undefined)).toContain('a Deny on a bus');
    expect(await refusal(policy(HAND))).toBeUndefined();
  });

  it('never grants access again once a separate resource is gone', async () => {
    const reused = policy({ ...OWN, Principal: { AWS: 'arn:aws:iam::123456789012:role/other' } });
    // Recorded by an earlier cdkd, while the resource was there.
    const desired = siblingOwnedRevertDesired(
      TYPE, BUS, bag(policy(OWN)), bag(reused), { Name: BUS }, { siblings: {} }
    );
    expect(desired['Policy']).toEqual(reused);
    // This one records no statement of a separate resource.
    const stored = withoutOutsideMembers(record({}), bag(policy(OWN)), bag(policy(OWN)), { siblings: ownWriter });
    expect(stored).not.toHaveProperty('Policy');
    expect(await compare(policy(OWN), {}, stored['Policy'])).not.toEqual([]);
  });

  it.each(['orphans', 'supersededResources'])('a separate statement left in AWS under %s', async (key) => {
    const kept = { logicalId: 'P', state: { ...ownWriter.P, dependencies: [] } };
    const state = { resources: { Bus: record({}) }, [key]: [kept] };
    const { siblings } = buildReadCurrentStateContext(state as never, 'Bus');
    expect(await compare(policy(OWN), siblings)).toEqual([]);
    expect(await compare(policy(OWN, HAND), siblings)).not.toEqual([]);
  });

  it.each(['***', '{{resolve:secretsmanager:s:SecretString:p}}'])(
    'nothing is compared, sent or lost beside a separate statement that holds %s',
    async (Principal) => {
      const siblings = {
        P: writer({ EventBusName: BUS, StatementId: 'own', Statement: { ...OWN, Principal } }),
      };
      const live = policy(OWN, HAND, statement('second'));
      expect(await compare(live, siblings, policy(OWN, HAND))).toEqual([]);
      const desired = siblingOwnedRevertDesired(
        TYPE, BUS, bag(policy(OWN, HAND)), bag(live), { Name: BUS }, { siblings }
      );
      expect(desired['Policy'] ?? live).toEqual(live);
    }
  );

  it('the snapshot forgets a separate statement with its resource', async () => {
    const bus = record(bag(policy(OWN, HAND)));
    const P = { ...ownWriter.P, dependencies: [] } as never as ResourceState;
    const after = (next: Record<string, ResourceState>, previous = { Bus: bus, P }): unknown => {
      pruneMembersSiblingsStoppedWriting(previous, next);
      return next['Bus']!.observedProperties!['Policy'];
    };
    expect(after({ Bus: bus })).toEqual(policy(HAND));
    expect(after({ Bus: bus, P })).toEqual(policy(OWN, HAND));
    expect(after({ Bus: bus, Q: P })).toEqual(policy(OWN, HAND));
    const retained = { ...P, deletionPolicy: 'Retain' } as ResourceState;
    expect(after({ Bus: bus }, { Bus: bus, P: retained })).toEqual(policy(OWN, HAND));
    const only = record(bag(policy(OWN)));
    expect(after({ Bus: only }, { Bus: only, P })).toBeUndefined();
    expect(only.observedProperties!['Policy']).toEqual(policy(OWN));
  });

  it('an unreadable writer keeps the snapshot only where it may write the statement', () => {
    const bus = record(bag(policy(OWN, HAND)));
    const P = { ...ownWriter.P, dependencies: [] } as never as ResourceState;
    const kept = (properties: Bag): unknown => {
      const next = { Bus: bus, Q: { ...P, properties } as ResourceState };
      pruneMembersSiblingsStoppedWriting({ Bus: bus, P }, next);
      return next.Bus.observedProperties!['Policy'];
    };
    expect(kept({ EventBusName: 'other', StatementId: '***' })).toEqual(policy(HAND));
    expect(kept({ EventBusName: '***', StatementId: 'else' })).toEqual(policy(HAND));
    const stops = (properties: Bag): number =>
      busStatementsStoppedWriting(
        { Bus: bus, P }, { Bus: bus, Q: { ...P, properties } as ResourceState }, () => false, undefined
      ).size;
    expect(stops({ EventBusName: '***', StatementId: 'own' })).toBe(0);
    expect(stops({ EventBusName: BUS, StatementId: '***' })).toBe(0);
  });

  it('a first snapshot records no statement of another resource', async () => {
    const { baseline } = await baselineHoldingExpected({
      logicalId: 'Bus',
      record: { ...record({}), observedProperties: undefined } as never,
      read: bag(policy(OWN, HAND)),
      provider: undefined,
      readContext: { siblings: ownWriter },
    });
    expect(baseline['Policy']).toEqual(policy(HAND));
  });

  it('a selective import seeds no statement of another resource from the old snapshot', async () => {
    const imported = (siblings: Siblings, prior: unknown) =>
      baselineHoldingExpected({
        logicalId: 'Bus',
        record: record(bag(prior)),
        read: bag(policy(OWN, HAND)),
        provider,
        readContext: { siblings },
      });
    const known = await imported(ownWriter, policy(OWN));
    expect(known.compared).toBe(true);
    expect(known.baseline['Policy']).toBeUndefined();
    // Not compared, so the addition must not become expected.
    const hidden = { Q: writer({ EventBusName: '***' }) };
    expect((await imported(hidden, policy(OWN))).baseline['Policy']).toEqual(policy(OWN));
    expect((await imported(hidden, '***')).baseline['Policy']).toBeUndefined();
  });

  it('the first snapshot of a created bus records no statement of another resource', async () => {
    const live = bag(policy(OWN, HAND));
    const capture = new ObservedCapture({
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
      options: { captureObservedState: true, dryRun: false } as never,
      resolver: {} as never,
      providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) } as never,
      printingSecretsFor: () => undefined,
      fingerprintNoEchoValues: () => undefined,
      provenanceCapture: () => ({ drainProvenanceCaptures: async () => 0 }) as never,
    } as never);
    capture.kickOffObservedCapture(
      { readCurrentState: async () => live } as never, 'Bus', BUS, TYPE, { Name: BUS }
    );
    const { observedProperties: _none, ...created } = record({});
    const next = {
      Bus: created,
      P: { ...ownWriter.P, attributes: {}, dependencies: [] },
    } as unknown as Record<string, ResourceState>;
    await capture.drainObservedCaptures(next, {}, {}, undefined, { Resources: {} } as never);
    expect(next['Bus']!.observedProperties!['Policy']).toEqual(policy(HAND));
  });

  it('a first snapshot of a deploy records no statement a readable stack writes', async () => {
    const members = new OtherStackMembers({
      stateBackend: {
        listStacks: async () => [{ stackName: 'Other', region: 'us-east-1' }],
        getState: async () => ({
          state: { stackName: 'Other', region: 'us-east-1', outputs: {}, resources: { P: { ...ownWriter.P, attributes: {} } } },
          etag: 'e',
        }),
      } as never,
      logger: { warn: vi.fn() },
      stackName: 'This',
      region: 'us-east-1',
    });
    const kept = await members.withoutOthersSecrets({
      logicalId: 'Bus',
      record: record(bag(undefined)),
      readback: bag(policy(OWN, HAND)),
      previous: undefined,
      siblings: () => ({}),
      mask: (text) => text,
    });
    expect(kept['Policy']).toEqual(policy(HAND));
  });

  it.each<[string, Bag]>([
    ['bus', { EventBusName: '***' }],
    ['statement id', { EventBusName: BUS, StatementId: '***' }],
  ])('a deploy records no added statement beside a resource whose %s is hidden', (_, properties) => {
    const siblings = { Q: writer(properties) };
    const kept = withoutOutsideMembers(
      record({}), bag(policy(OWN, HAND)), bag(policy(OWN)), { siblings }
    );
    expect(kept['Policy']).toEqual(policy(OWN));
  });

  it('a refresh or an import records no statement of another resource', () => {
    const bus = { resourceType: TYPE, physicalId: BUS, properties: { Name: BUS } };
    const stored = (live: unknown, siblings: Siblings, extra: Bag = {}): unknown =>
      withoutSiblingBusStatements({ ...bus, ...extra }, bag(live), { siblings })['Policy'];
    expect(stored(policy(OWN, HAND), ownWriter)).toEqual(policy(HAND));
    expect(stored(policy(OWN), ownWriter)).toBeUndefined();
    expect(stored(policy(OWN, HAND), {})).toEqual(policy(OWN, HAND));
    // Another writer that cannot be read does not keep it.
    for (const properties of [{ EventBusName: '***' }, { EventBusName: BUS, StatementId: '***' }]) {
      const siblings = { ...ownWriter, Q: writer(properties) };
      expect(stored(policy(OWN, HAND), siblings)).toEqual(policy(HAND));
      const kept = withoutOutsideMembers(record({}), bag(policy(OWN, HAND)), bag(policy(OWN, HAND)), { siblings });
      expect(kept['Policy']).toEqual(policy(HAND));
    }
    const declares = { properties: { Name: BUS, Policy: policy(OWN) } };
    expect(stored(policy(OWN, HAND), ownWriter, declares)).toEqual(policy(OWN, HAND));
  });

  it.each([
    ['a known writer', ownWriter],
    ['no known writer', {}],
  ])('hides a statement that may be of an unreadable stack, beside %s', async (_, siblings) => {
    const live = policy(OWN, statement('theirs', { Principal: { AWS: 'secret-principal' } }));
    const changes = await compare(live, siblings);
    const bags = { baseline: bag(undefined), aws: bag(live) };
    const run = (stacks: string[]) =>
      withholdUnexplained(record(bag(undefined)), bags, changes, { siblings }, stacks);
    expect(JSON.stringify(run([]).changes)).toContain('secret-principal');
    const { changes: shown, withheld } = run(['Other']);
    expect(shown).toHaveLength(changes.length);
    expect(JSON.stringify(shown)).not.toContain('secret-principal');
    for (const change of shown) expect(withheldAcceptRefusal(change, withheld)).toContain('Other');
  });

  it('hides nothing where every statement has a known writer or was recorded', async () => {
    const live = { ...bag(policy(OWN)), Description: 'new' };
    const changes = [{ path: 'Description', stateValue: 'old', awsValue: 'new' }];
    const { changes: shown, withheld } = withholdUnexplained(
      record(bag(undefined)), { baseline: bag(undefined), aws: live }, changes, { siblings: ownWriter }, ['Other']
    );
    expect(shown).toEqual(changes);
    expect(withheld).toBeUndefined();
  });

  it('a revert of another setting leaves the policy as AWS holds it', () => {
    for (const siblings of [ownWriter, { P: writer({ EventBusName: '***' }) }]) {
      const live = bag(policy(OWN, HAND));
      const desired = siblingOwnedRevertDesired(TYPE, BUS, { ...live }, live, { Name: BUS }, { siblings });
      // A key the desired bag lacks is left as AWS has it.
      expect({ ...live, ...desired }).toEqual(live);
    }
  });

  it('a custom resource that names the bus stops the revert', () => {
    const outcome = {
      logicalId: 'Bus',
      changes: [{ path: 'Policy', stateValue: undefined, awsValue: policy(HAND) }],
    };
    const report = (properties: Bag) =>
      ({
        state: {
          resources: {
            Bus: record(bag(policy(OWN))),
            C: { resourceType: 'Custom::AWS', physicalId: 'c', dependencies: [], properties },
          },
        },
      }) as never;
    expect(customWriterRevertRefusal(outcome, report({ B: BUS }))).toContain('Custom::AWS');
    expect(customWriterRevertRefusal(outcome, report({ B: 'x' }))).toBeUndefined();
  });
});

describe('the revert of an added statement (#9082)', () => {
  const sent = async (previous: Bag[], desired: Bag[], revert = true, was = '2012-10-17'): Promise<unknown[]> => {
    const send = vi.spyOn(EventBridgeClient.prototype, 'send').mockResolvedValue({} as never);
    try {
      await new EventBridgeBusProvider().update(
        'Bus', BUS, TYPE,
        { Name: BUS, Policy: { Version: '2012-10-17', Statement: desired } },
        { Name: BUS, Policy: { Version: was, Statement: previous } },
        revert ? { desiredFromAwsReadback: true } : undefined
      );
      return send.mock.calls
        .map(([command]) => command)
        .filter((c) => c instanceof PutPermissionCommand || c instanceof RemovePermissionCommand)
        .map((c) => (c as { input: unknown }).input);
    } finally {
      send.mockRestore();
    }
  };

  it('takes off only what was added, by id', async () => {
    expect(await sent([OWN, HAND], [OWN])).toEqual([{ EventBusName: BUS, StatementId: 'hand' }]);
    expect(await sent([HAND], [])).toEqual([{ EventBusName: BUS, StatementId: 'hand' }]);
  });

  it('sends the document for what an id cannot say, which a declared policy may need', async () => {
    const whole = [expect.objectContaining({ Policy: expect.any(String) })];
    expect(await sent([OWN, NAMELESS], [OWN])).toEqual(whole);
    expect(await sent([{ ...HAND, Action: 'events:*' }], [HAND])).toEqual(whole);
    expect(await sent([OWN, HAND], [OWN], true, '2008-10-17')).toEqual(whole);
  });

  it('a deploy still sends the document', async () => {
    expect(await sent([OWN, HAND], [OWN], false)).toEqual([
      expect.objectContaining({ Policy: expect.any(String) }),
    ]);
  });
});
