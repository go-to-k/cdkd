/**
 * go-to-k/cdkd#9609: for every type whose capture takes the declared tags as written, the baseline
 * after a deploy, a rollback or a `--revert` holds AWS's tags or a difference `cdkd drift` reports,
 * never the template's value for a tag no call sent. Only changed and added tags are sent.
 */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const aws = vi.hoisted(() => ({ send: (_c: unknown): Promise<unknown> => Promise.resolve({}) }));
vi.mock('../../../src/utils/aws-clients.js', () => {
  const client = { send: (c: unknown) => aws.send(c), config: { region: () => Promise.resolve('us-east-1') } };
  return { getAwsClients: () => ({ ec2: client, iam: client }) };
});

import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import { buildRevertNewProperties } from '../../../src/cli/commands/drift/revert-payload.js';
import { ObservedCapture } from '../../../src/deployment/deploy-engine/observed-capture.js';
import { buildReadCurrentStateContext } from '../../../src/deployment/read-current-state-context.js';
import { replayRollback, type RollbackExecutorContext } from '../../../src/deployment/rollback-executor.js';
import { ownWriteTagCapture } from '../../../src/provisioning/own-write-tags.js';
import { OWN_WRITE_TAG_TYPES } from '../../../src/provisioning/providers/ec2/tags-errors.js';
import { EC2Provider } from '../../../src/provisioning/providers/ec2-provider.js';
import { IAMUserGroupProvider } from '../../../src/provisioning/providers/iam-user-group-provider.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';

type Bag = Record<string, unknown>;
type Tags = Record<string, string>;

const ID = 'R';
/** Each type's physical id, template and the answer of its describe call for `Tags`. */
const TYPES: Record<string, { id: string; properties?: Bag; answer: (Tags: Bag[]) => Bag }> = {
  'AWS::EC2::VPC': { id: 'vpc-1', answer: (Tags) => ({ Vpcs: [{ VpcId: 'vpc-1', Tags }] }) },
  'AWS::EC2::Subnet': { id: 'subnet-1', answer: (Tags) => ({ Subnets: [{ SubnetId: 'subnet-1', Tags }] }) },
  'AWS::EC2::InternetGateway': {
    id: 'igw-1',
    answer: (Tags) => ({ InternetGateways: [{ InternetGatewayId: 'igw-1', Tags }] }),
  },
  'AWS::EC2::NatGateway': { id: 'nat-1', answer: (Tags) => ({ NatGateways: [{ NatGatewayId: 'nat-1', Tags }] }) },
  'AWS::EC2::RouteTable': {
    id: 'rtb-1',
    answer: (Tags) => ({ RouteTables: [{ RouteTableId: 'rtb-1', Routes: [], Tags }] }),
  },
  'AWS::EC2::NetworkAcl': {
    id: 'acl-1',
    answer: (Tags) => ({ NetworkAcls: [{ NetworkAclId: 'acl-1', Entries: [], Tags }] }),
  },
  'AWS::EC2::EIP': {
    id: '192.0.2.1|eipalloc-1',
    answer: (Tags) => ({ Addresses: [{ AllocationId: 'eipalloc-1', PublicIp: '192.0.2.1', Domain: 'vpc', Tags }] }),
  },
  'AWS::EC2::SecurityGroup': {
    id: 'sg-1',
    properties: { GroupDescription: 'd', VpcId: 'vpc-1' },
    answer: (Tags) => ({
      SecurityGroups: [
        { GroupId: 'sg-1', GroupName: 'g', Description: 'd', VpcId: 'vpc-1', IpPermissions: [], IpPermissionsEgress: [], Tags },
      ],
    }),
  },
  'AWS::IAM::User': { id: 'user-1', answer: (Tags) => ({ User: { UserName: 'user-1', Path: '/', Tags } }) },
};
const TAG_CALLS = ['CreateTagsCommand', 'TagUserCommand', 'DeleteTagsCommand', 'UntagUserCommand'];

let live: Tags;
let calls: { name: string; keys: string[]; values?: Tags }[];
const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), setLevel: vi.fn(), child: () => logger } as never;
const list = (tags: Tags): Bag[] => Object.entries(tags).map(([Key, Value]) => ({ Key, Value }));

function install(type: string): void {
  aws.send = (command) => {
    const { name } = (command as object).constructor;
    const input = (command as { input: Bag }).input;
    if (name === 'CreateTagsCommand' || name === 'TagUserCommand') {
      const values = Object.fromEntries((input['Tags'] as Bag[]).map((t) => [t['Key'], t['Value']])) as Tags;
      calls.push({ name, keys: Object.keys(values), values });
      live = { ...live, ...values };
      return Promise.resolve({});
    }
    if (name === 'DeleteTagsCommand' || name === 'UntagUserCommand') {
      const keys = ((input['Tags'] as Bag[] | undefined)?.map((t) => t['Key']) ?? input['TagKeys']) as string[];
      calls.push({ name, keys });
      live = Object.fromEntries(Object.entries(live).filter(([key]) => !keys.includes(key)));
      return Promise.resolve({});
    }
    if (name.startsWith('Describe') || name === 'GetUserCommand') {
      return Promise.resolve(TYPES[type]!.answer([...list(live), { Key: 'aws:cloudformation:stack', Value: 's' }]));
    }
    return Promise.resolve({});
  };
}

const providerOf = (type: string): ResourceProvider =>
  (type === 'AWS::IAM::User' ? new IAMUserGroupProvider() : new EC2Provider()) as unknown as ResourceProvider;
const bagOf = (type: string, tags: Tags): Bag => ({ ...TYPES[type]!.properties, Tags: list(tags) });
const recordOf = (type: string, tags: Tags, baseline: Tags): ResourceState => ({
  physicalId: TYPES[type]!.id,
  resourceType: type,
  properties: bagOf(type, tags),
  observedProperties: { ...readOf(type, baseline) },
  attributes: {},
  dependencies: [],
});
/** The rest of what each read answers does not move here, so a first read settles it. */
const settled = new Map<string, Bag>();
const readOf = (type: string, tags: Tags): Bag => ({ ...settled.get(type), Tags: list(tags) });
async function drift(type: string, record: ResourceState): Promise<string[]> {
  const provider = providerOf(type);
  const context = buildReadCurrentStateContext({ resources: { [ID]: record } } as never, ID);
  const read = (await provider.readCurrentState!(record.physicalId, ID, type, record.properties, context)) as Bag;
  const changes = await computeDriftChanges({
    resource: record,
    logicalId: ID,
    provider,
    comparisonBaseline: record.observedProperties!,
    aws: read,
    resolvePrincipalUniqueId: async () => undefined,
    readContext: context,
  });
  return changes.map((c) => c.path);
}

async function deploy(type: string, before: ResourceState, tags: Tags): Promise<ResourceState> {
  const provider = providerOf(type);
  const properties = bagOf(type, tags);
  await provider.update(ID, before.physicalId, type, properties, before.properties);
  const capture = new ObservedCapture({
    logger,
    options: { captureObservedState: true, dryRun: false },
    resolver: {} as never,
    providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) } as never,
    printingSecretsFor: () => undefined,
    fingerprintNoEchoValues: () => undefined,
    provenanceCapture: () => ({ drainProvenanceCaptures: async () => 0 }) as never,
    usedSecret: () => false,
  });
  const { observedProperties: was, ...rest } = before;
  const now: ResourceState = { ...structuredClone(rest), properties };
  capture.kickOffObservedCapture(
    provider, ID, before.physicalId, type, properties,
    { afterOwnWrite: true, previousProperties: before.properties, previousBaseline: was! },
    undefined, undefined, { sent: [], inPlace: true }
  );
  await capture.drainObservedCaptures({ [ID]: now }, { [ID]: structuredClone(before) });
  return now;
}

const TEMPLATE: Tags = { team: 'core', color: 'red', gone: 'x' };
const NEXT: Record<string, Tags> = {
  'changes another tag': { ...TEMPLATE, color: 'blue' },
  'adds a tag': { ...TEMPLATE, more: 'm' },
  'changes one and removes one': { team: 'core', color: 'blue' },
  'only removes a tag': { team: 'core', color: 'red' },
  'changes no tag': TEMPLATE,
};
const BY_HAND: Record<string, Tags> = {
  'edited': { ...TEMPLATE, team: 'handedit' },
  'deleted': { color: 'red', gone: 'x' },
  'left alone': TEMPLATE,
};
const CASES = Object.keys(TYPES).flatMap((type) =>
  Object.keys(NEXT).flatMap((change) =>
    Object.keys(BY_HAND).flatMap((hand) => [true, false].map((accepted) => ({ type, change, hand, accepted })))
  )
);

beforeEach(async () => {
  calls = [];
  for (const type of Object.keys(TYPES)) {
    if (settled.has(type)) continue;
    live = {};
    install(type);
    settled.set(type, (await providerOf(type).readCurrentState!(TYPES[type]!.id, ID, type, bagOf(type, {}))) as Bag);
  }
});

it('covers every type whose capture takes the declared tags', () => {
  expect(Object.keys(TYPES).sort()).toEqual([...OWN_WRITE_TAG_TYPES, 'AWS::IAM::User'].sort());
});

describe('a deploy after a tag was changed by hand', () => {
  it.each(CASES)('$type: $change; team $hand, accepted $accepted', async ({ type, change, hand, accepted }) => {
    install(type);
    live = BY_HAND[hand]!;
    const next = NEXT[change]!;
    const before = recordOf(type, TEMPLATE, accepted ? live : TEMPLATE);
    const now = await deploy(type, before, next);

    const sent = Object.fromEntries(Object.entries(next).filter(([key, value]) => TEMPLATE[key] !== value));
    const sets = Object.keys(sent).length > 0;
    const removes = Object.keys(TEMPLATE).some((key) => !(key in next));
    expect(calls.filter((c) => /^(Create|Tag)/.test(c.name)).map((c) => c.values)).toEqual(sets ? [sent] : []);
    expect(calls).toHaveLength(Number(sets) + Number(removes));
    expect(calls.every((c) => TAG_CALLS.includes(c.name))).toBe(true);
    expect(live['team']).toBe(BY_HAND[hand]!['team']);
    const reported = !accepted && hand !== 'left alone';
    expect(await drift(type, now)).toEqual(reported ? ['Tags'] : []);
  });
});

const ctxOf = (provider: ResourceProvider): RollbackExecutorContext =>
  ({
    region: 'us-east-1',
    logger,
    providerRegistry: { getProviderFor: () => ({ provider }) },
    recordEvent: () => {},
  }) as unknown as RollbackExecutorContext;

describe('a rollback after an accepted tag', () => {
  it.each(Object.keys(TYPES).flatMap((type) => Object.keys(NEXT).slice(0, 4).map((change) => ({ type, change }))))(
    '$type: the failed deploy $change',
    async ({ type, change }) => {
      install(type);
      live = BY_HAND['edited']!;
      const before = recordOf(type, TEMPLATE, live);
      const forward = await deploy(type, before, NEXT[change]!);
      const state = { [ID]: forward };
      const result = await replayRollback(
        [{
          logicalId: ID, changeType: 'UPDATE', resourceType: type, physicalId: before.physicalId,
          previousState: before, properties: forward.properties, oldResourceRetained: false,
        }] as never,
        state, 'S', ctxOf(providerOf(type)), {}
      );
      expect(result.failures).toBe(0);
      expect(state[ID].properties).toEqual(before.properties);
      expect(live).toEqual(BY_HAND['edited']);
      expect(calls.flatMap((c) => c.keys)).not.toContain('team');
      expect(await drift(type, state[ID])).toEqual([]);
    }
  );
});

describe('--revert of a tag', () => {
  it.each(Object.keys(TYPES))('%s sends no `aws:` tag and leaves no drift', async (type) => {
    install(type);
    const record = recordOf(type, TEMPLATE, TEMPLATE);
    live = { ...TEMPLATE, color: 'handedit', 'aws:kept': '1' };
    const read = (await providerOf(type).readCurrentState!(record.physicalId, ID, type, record.properties)) as Bag;
    const desired = buildRevertNewProperties([{ path: 'Tags' }] as never, record.observedProperties!, read);
    await providerOf(type).update(ID, record.physicalId, type, desired, read, { desiredFromAwsReadback: true });
    expect(calls.map((c) => c.values)).toEqual([{ color: 'red' }]);
    expect(live).toEqual({ ...TEMPLATE, 'aws:kept': '1' });
    expect(await drift(type, record)).toEqual([]);
  });
});

describe('a tag resolved from a secret, not changed', () => {
  const REF = '{{resolve:secretsmanager:a}}';
  const TAGS: Tags = { color: 'red', secret: 'plain' };

  it.each(Object.keys(TYPES))('%s: a rollback, whose bags are both resolved, does not send it', async (type) => {
    install(type);
    live = { ...TAGS, color: 'blue' };
    await providerOf(type).update(ID, TYPES[type]!.id, type, bagOf(type, TAGS), bagOf(type, live), {
      replayingState: true,
    });
    expect(calls.map((c) => c.values)).toEqual([{ color: 'red' }]);
  });

  it.each(Object.keys(TYPES))('%s: a deploy, whose record holds the reference, sends it again', async (type) => {
    install(type);
    live = TAGS;
    await providerOf(type).update(
      ID, TYPES[type]!.id, type, bagOf(type, { ...TAGS, color: 'blue' }), bagOf(type, { ...TAGS, secret: REF })
    );
    expect(calls.map((c) => c.values)).toEqual([{ color: 'blue', secret: 'plain' }]);
  });

  it.each([REF, '***'])('records the template value, not %s, where AWS holds another one', (recorded) => {
    const note = { removedKeys: new Set<string>(), unsentKeys: new Set(['secret']), earlier: list({ secret: recorded }) };
    expect(ownWriteTagCapture(list({ secret: 'handedit' }), list({ secret: 'plain' }), note)).toEqual(
      list({ secret: 'plain' })
    );
  });
});

describe('a declared tag whose removal was accepted', () => {
  it.each(Object.keys(TYPES))('%s: is not in the baseline again once somebody adds it', async (type) => {
    install(type);
    const before = recordOf(type, TEMPLATE, BY_HAND['deleted']!);
    live = BY_HAND['edited']!;
    const now = await deploy(type, before, NEXT['changes another tag']!);
    expect(now.observedProperties!['Tags']).not.toContainEqual(expect.objectContaining({ Key: 'team' }));
    expect(await drift(type, now)).toEqual(['Tags']);

    const read = (await providerOf(type).readCurrentState!(now.physicalId, ID, type, now.properties)) as Bag;
    const desired = buildRevertNewProperties([{ path: 'Tags' }] as never, now.observedProperties!, read);
    await providerOf(type).update(ID, now.physicalId, type, desired, read, { desiredFromAwsReadback: true });
    expect(live).toEqual({ color: 'blue', gone: 'x' });
  });

  it('is recorded where it has the template value again', () => {
    const note = { removedKeys: new Set<string>(), unsentKeys: new Set(['team']), earlier: [] };
    expect(ownWriteTagCapture(list({ team: 'core' }), list({ team: 'core' }), note)).toEqual(list({ team: 'core' }));
  });
});

describe('a tag the update did not send, with no earlier baseline', () => {
  it.each<[string, Bag, Tags, Tags]>([
    ['no snapshot: a changed value', {}, { team: 'handedit' }, { team: 'core' }],
    ['no snapshot: a deleted tag', {}, {}, { team: 'core' }],
  ])('%s is recorded as the template has it', (_name, earlier, read, recorded) => {
    const note = { removedKeys: new Set<string>(), unsentKeys: new Set(['team']), ...earlier };
    expect(ownWriteTagCapture(list(read), list({ team: 'core' }), note)).toEqual(list(recorded));
  });
});
