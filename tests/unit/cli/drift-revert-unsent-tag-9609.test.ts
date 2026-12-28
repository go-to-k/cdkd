/**
 * go-to-k/cdkd#9609: a deploy that changes one tag leaves the others alone, so another tag that AWS
 * holds with a different value is no sign that AWS applies the deploy late: `drift --revert` puts it
 * back. A tag the deploy did send, and that the read shows with its old value, still is one, and only
 * the provider can say which tags it sent.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const logged = vi.hoisted(() => [] as string[]);
vi.mock('../../../src/utils/logger.js', () => {
  const push = (...args: unknown[]): void => void logged.push(args.map(String).join(' '));
  const logger: Record<string, unknown> = {
    setLevel: vi.fn(), getLevel: () => 'info', debug: vi.fn(), info: push, warn: push, error: push, child: () => logger,
  };
  return { reserveStdoutForPayload: vi.fn(), getLogger: () => logger };
});
vi.mock('../../../src/cli/config-loader.js', () => ({ resolveStateBucketWithDefault: async () => 'b' }));
const aws = vi.hoisted(() => ({ send: (_c: unknown): Promise<unknown> => Promise.resolve({}) }));
vi.mock('../../../src/utils/aws-clients.js', () => {
  const client = { send: (c: unknown) => aws.send(c), config: { region: () => Promise.resolve('us-east-1') } };
  return {
    AwsClients: class {
      s3 = {};
      destroy(): void {}
    },
    setAwsClients: vi.fn(),
    runWithStackAwsClients: (_clients: unknown, fn: () => unknown) => fn(),
    getAwsClients: () => ({ ec2: client, iam: client }),
  };
});
const store = vi.hoisted(() => ({ state: undefined as unknown, provider: undefined as unknown }));
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: class {
    destroyClient(): void {}
    getState = async () => ({ state: structuredClone(store.state), etag: 'e' });
    listStacks = async () => [{ stackName: 'TestStack', region: 'us-east-1' }];
    verifyBucketExists = async () => undefined;
    saveState = async (_stack: string, _region: string, next: unknown) => {
      store.state = structuredClone(next);
      return 'e2';
    };
  },
}));
vi.mock('../../../src/state/lock-manager.js', () => ({
  LockManager: class {
    acquireLock = async () => true;
    getLockInfo = async () => null;
    releaseLock = async () => undefined;
  },
}));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: class {
    getProvider = () => store.provider;
    getProviderFor = () => ({ provider: store.provider, provisionedBy: 'sdk' });
    shouldSkipResource = () => false;
    setCustomResourceResponseBucket(): void {}
  },
}));
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: async () => ({}),
  registerAllProviders: vi.fn(),
}));

import { createDriftCommand } from '../../../src/cli/commands/drift.js';
import { ObservedCapture } from '../../../src/deployment/deploy-engine/observed-capture.js';
import { sentTagsOnly } from '../../../src/deployment/deploy-engine/untouched-list-entries.js';
import { EC2Provider } from '../../../src/provisioning/providers/ec2-provider.js';
import { IAMUserGroupProvider } from '../../../src/provisioning/providers/iam-user-group-provider.js';
import { sentUnshownKeysOf } from '../../../src/state/sent-unshown-keys.js';
import { STATE_SCHEMA_VERSION_CURRENT, type ResourceState, type StackState } from '../../../src/types/state.js';
import { TYPES } from '../_own-write-tag-types.js';
import { OWN_WRITE_TAG_TYPES } from '../../../src/provisioning/providers/ec2/tags-errors.js';
import type { ResourceProvider } from '../../../src/types/resource.js';

type Bag = Record<string, unknown>;
type Tags = Record<string, string>;
const ID = 'R';
const list = (tags: Tags): Bag[] => Object.entries(tags).map(([Key, Value]) => ({ Key, Value }));
const asIs = (tags: Tags): Tags => ({ ...tags });

let live: Tags;
let answerOf: (tags: Bag[]) => Bag;
/** What a read shows until the test lets AWS catch up. */
let lagging: Tags | undefined;

function answer(command: unknown): Promise<unknown> {
  const { name } = (command as object).constructor;
  const input = (command as { input: Bag }).input;
  if (name === 'CreateTagsCommand' || name === 'TagUserCommand') {
    const sent = (input['Tags'] as Bag[]).map((t) => [t['Key'], t['Value']]);
    live = { ...live, ...(Object.fromEntries(sent) as Tags) };
  }
  if (name === 'DeleteTagsCommand' || name === 'UntagUserCommand') {
    const keys = ((input['Tags'] as Bag[] | undefined)?.map((t) => t['Key']) ?? input['TagKeys']) as string[];
    live = Object.fromEntries(Object.entries(live).filter(([key]) => !keys.includes(key)));
  }
  if (name.startsWith('Describe') || name === 'GetUserCommand') return Promise.resolve(answerOf(list(live)));
  return Promise.resolve({});
}

/** A type whose read is what AWS shows, tags included. It sends every tag, and leaves no note. */
const reader = (key: string, spell: (tags: Tags) => unknown): ResourceProvider => {
  const mapOf = (value: unknown): Tags =>
    Array.isArray(value) ? Object.fromEntries((value as Bag[]).map((t) => [t['Key'], t['Value']])) : (value as Tags);
  return {
    readCurrentState: async () => ({ [key]: spell(lagging ?? live) }),
    update: async (_id: string, physicalId: string, _type: string, to: Bag, from: Bag) => {
      const [next, was] = [mapOf(to[key]), mapOf(from[key])];
      live = { ...Object.fromEntries(Object.entries(live).filter(([name]) => !(name in was))), ...next };
      return { physicalId, wasReplaced: false, attributes: {} };
    },
  } as unknown as ResourceProvider;
};

interface Case {
  id: string;
  key: string;
  spell: (tags: Tags) => unknown;
  provider: () => ResourceProvider;
  properties?: Bag;
  answer?: (tags: Bag[]) => Bag;
}
const OWN_WRITE: Record<string, Case> = Object.fromEntries(
  Object.entries(TYPES).map(([type, { id, properties, answer }]) => [
    type,
    {
      id, key: 'Tags', spell: list, answer, ...(properties && { properties }),
      provider: () => (type === 'AWS::IAM::User' ? new IAMUserGroupProvider() : new EC2Provider()) as never,
    },
  ])
);
const READ_BACK: Record<string, Case> = {
  'AWS::SNS::Topic': { id: 't', key: 'Tags', spell: list, provider: () => reader('Tags', list) },
  'AWS::SSM::Parameter': { id: 'p', key: 'Tags', spell: asIs, provider: () => reader('Tags', asIs) },
  'AWS::Route53::HostedZone': {
    id: 'z', key: 'HostedZoneTags', spell: list, provider: () => reader('HostedZoneTags', list),
  },
};
const TEMPLATE: Tags = { color: 'red', team: 'core' };
const NEXT: Tags = { color: 'blue', team: 'core' };

/** A deploy of `NEXT` through the real capture, from a baseline that holds `accepted`. */
async function deploy(type: string, of: Case, accepted: Tags): Promise<ResourceState> {
  const provider = of.provider();
  aws.send = answer;
  answerOf = of.answer ?? (() => ({}));
  const properties = { ...of.properties, [of.key]: of.spell(NEXT) };
  const before: ResourceState = {
    physicalId: of.id,
    resourceType: type,
    properties: { ...of.properties, [of.key]: of.spell(TEMPLATE) },
    attributes: {},
    dependencies: [],
  };
  const held = live;
  live = accepted;
  before.observedProperties = (await provider.readCurrentState!(of.id, ID, type, before.properties)) as Bag;
  live = held;
  await provider.update(ID, of.id, type, properties, before.properties);
  const capture = new ObservedCapture({
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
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
    provider, ID, of.id, type, properties,
    { afterOwnWrite: true, previousProperties: before.properties, previousBaseline: was! },
    undefined, undefined, { sent: [], inPlace: true }
  );
  await capture.drainObservedCaptures({ [ID]: now }, { [ID]: structuredClone(before) });
  store.provider = provider;
  store.state = {
    version: STATE_SCHEMA_VERSION_CURRENT, stackName: 'TestStack', region: 'us-east-1',
    resources: { [ID]: now }, outputs: {}, lastModified: 0,
  } satisfies StackState;
  return now;
}

async function drift(...flags: string[]): Promise<string> {
  logged.length = 0;
  const cmd = createDriftCommand().exitOverride();
  await cmd
    .parseAsync(['TestStack', '--state-bucket', 'b', '--region', 'us-east-1', ...flags], { from: 'user' })
    .catch(() => undefined);
  return logged.join('\n');
}

beforeEach(() => {
  lagging = undefined;
  vi.spyOn(process, 'exit').mockImplementation((() => {
    throw new Error('exit');
  }) as never);
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
});
afterEach(() => {
  vi.restoreAllMocks();
});

it('covers every type that notes its tags', () => {
  expect(Object.keys(OWN_WRITE).sort()).toEqual([...OWN_WRITE_TAG_TYPES, 'AWS::IAM::User'].sort());
});

describe.each(Object.keys(OWN_WRITE))('%s: a tag the deploy did not send', (type) => {
  it.each([
    ['accepted, then changed again', 'accepted'],
    ['changed by hand', 'core'],
  ])('%s: --revert puts it back', async (_name, baseline) => {
    live = { color: 'red', team: 'hand' };
    const record = await deploy(type, OWN_WRITE[type]!, { color: 'red', team: baseline });
    expect(live).toEqual({ color: 'blue', team: 'hand' });
    expect([...sentUnshownKeysOf(record)]).toEqual([]);
    expect(record.unsettledProperties).toBeUndefined();

    const said = await drift('--revert', '--yes');
    expect(said).not.toContain('refused to revert');
    expect(live).toEqual({ color: 'blue', team: baseline });
  });
});

it('a note that names no tag still leaves out one that no template declares', () => {
  const only = sentTagsOnly('Tags', { Tags: list(TEMPLATE) }, { Tags: list(NEXT) }, new Set());
  expect(only({ Tags: list({ color: 'red', team: 'old', extra: 'x' }) })).toEqual({
    Tags: list({ color: 'red', team: 'old' }),
  });
});

describe.each(Object.keys(READ_BACK))('%s: a read that shows the tags', (type) => {
  const of = READ_BACK[type]!;

  it('with the old value of a tag that did not change, sets a mark: --revert does not write it back', async () => {
    live = { color: 'red', team: 'accepted' };
    lagging = { color: 'blue', team: 'accepted' };
    const record = await deploy(type, of, live);
    expect(live).toEqual(NEXT);
    expect([...sentUnshownKeysOf(record), ...(record.unsettledProperties ?? [])]).toContain(of.key);

    lagging = undefined;
    await drift('--revert', '--yes');
    expect(live).toEqual(NEXT);
  });

  it.each([
    ['', 'core'],
    [', and another one for an unchanged tag', 'hand'],
  ])('with the old value of the tag the deploy sent%s, sets one: --revert does not undo the deploy', async (_name, team) => {
    live = { color: 'red', team };
    lagging = live;
    const record = await deploy(type, of, live);
    expect([...sentUnshownKeysOf(record), ...(record.unsettledProperties ?? [])]).toContain(of.key);

    lagging = undefined;
    await drift('--revert', '--yes');
    expect(live).toEqual(NEXT);
  });
});
