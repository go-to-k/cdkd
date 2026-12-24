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
import { withoutOutsideMembers } from '../../../src/deployment/outside-members.js';
import { siblingOwnedRevertDesired } from '../../../src/provisioning/sibling-owned-members.js';
import { EventBridgeBusProvider } from '../../../src/provisioning/providers/eventbridge-bus-provider.js';
import { customWriterRevertRefusal } from '../../../src/cli/commands/drift/revert-sibling.js';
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

  it.each(REPORTED)('a revert sends the policy without it: %s', async (_label, live, siblings, recorded) => {
    const changes = await compare(live, siblings, recorded);
    // As the revert builds it: AWS's read, with each reported key back at its recorded value.
    const before = changes.some((change) => change.path === 'Policy')
      ? changes.find((change) => change.path === 'Policy')!.stateValue
      : { ...live, Statement: changes[0]!.stateValue };
    const desired = siblingOwnedRevertDesired(
      TYPE, BUS, bag(before), bag(live), { Name: BUS }, { siblings }
    );
    const statements = (desired['Policy'] as Bag)['Statement'] as Bag[];
    const own = Object.keys(siblings).length > 0 && JSON.stringify(live).includes('role/own');
    expect(statements.some((s) => s['Sid'] === 'own')).toBe(own);
    expect(await compare(desired['Policy'], siblings, recorded)).toEqual([]);
  });

  it('a revert of another setting leaves the policy as AWS holds it', () => {
    for (const siblings of [ownWriter, { P: writer({ EventBusName: '***' }) }]) {
      const live = bag(policy(OWN, HAND));
      expect(
        siblingOwnedRevertDesired(TYPE, BUS, { ...live }, live, { Name: BUS }, { siblings })
      ).toEqual(live);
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
  const sent = async (previous: Bag[], desired: Bag[], revert = true): Promise<unknown[]> => {
    const send = vi.spyOn(EventBridgeClient.prototype, 'send').mockResolvedValue({} as never);
    try {
      await new EventBridgeBusProvider().update(
        'Bus', BUS, TYPE,
        { Name: BUS, Policy: { Version: '2012-10-17', Statement: desired } },
        { Name: BUS, Policy: { Version: '2012-10-17', Statement: previous } },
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

  it('sends the document where an id cannot say it', async () => {
    expect(await sent([OWN, NAMELESS], [OWN])).toEqual([
      expect.objectContaining({ Policy: expect.not.stringContaining('nameless') }),
    ]);
    expect(await sent([NAMELESS], [])).toEqual([
      { EventBusName: BUS, RemoveAllPermissions: true },
    ]);
    expect(await sent([{ ...HAND, Action: 'events:*' }], [HAND])).toEqual([
      expect.objectContaining({ Policy: expect.stringContaining('"hand"') }),
    ]);
  });

  it('a deploy still sends the document', async () => {
    expect(await sent([OWN, HAND], [OWN], false)).toEqual([
      expect.objectContaining({ Policy: expect.any(String) }),
    ]);
  });
});
