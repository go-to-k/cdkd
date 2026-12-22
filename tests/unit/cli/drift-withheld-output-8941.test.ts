import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import { CASES, PARENT, put, withHiddenParent } from '../provisioning/_redacted-sibling-cases.js';

/**
 * go-to-k/cdkd#8941: what `cdkd drift` prints and stores, for every pair, while the stack that may
 * have written the member is unreadable. Through the real comparator, so a change reported on a
 * nested or an identity-keyed path is covered too.
 */

const secretsManager = vi.hoisted(() => ({ send: async () => ({ SecretString: 'unused' }) }));
const lines = vi.hoisted((): string[] => []);
const saveState = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/logger.js', () => {
  const log = (...args: unknown[]): void => void lines.push(args.map(String).join(' '));
  const logger = { setLevel: () => {}, getLevel: () => 'info', debug: log, info: log, warn: log, error: log };
  return {
    reserveStdoutForPayload: () => {},
    getLogger: () => ({ ...logger, child: () => logger }),
  };
});
vi.mock('../../../src/cli/config-loader.js', () => ({
  resolveStateBucketWithDefault: vi.fn(async () => 'test-bucket'),
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(() => ({ s3: {}, secretsManager, ec2: {}, destroy: vi.fn() })),
  setAwsClients: vi.fn(),
  runWithStackAwsClients: (_clients: unknown, fn: () => unknown) => fn(),
  getAwsClients: () => ({ secretsManager, ec2: {}, ec2SingleSend: {} }),
}));
const mockGetState = vi.hoisted(() => vi.fn());
const listStacks = vi.hoisted(() => vi.fn());
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    getState: mockGetState,
    listStacks,
    verifyBucketExists: vi.fn(async () => undefined),
    saveState,
  })),
}));
vi.mock('../../../src/state/lock-manager.js', () => ({
  LockManager: vi.fn(() => ({
    acquireLock: vi.fn(async () => true),
    releaseLock: vi.fn(async () => undefined),
  })),
}));
const providerOf = vi.hoisted(() => vi.fn());
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProviderFor: (input: { resourceType: string }) => ({
      provider: providerOf(input.resourceType),
      provisionedBy: 'sdk',
    }),
    getProvider: providerOf,
    shouldSkipResource: () => false,
    setCustomResourceResponseBucket: vi.fn(),
  })),
}));
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));
vi.mock('../../../src/provisioning/cloud-control-provider.js', () => ({
  CloudControlProvider: vi.fn(() => ({ readCurrentState: vi.fn(async () => undefined) })),
}));

import { createDriftCommand } from '../../../src/cli/commands/drift.js';

type Bag = Record<string, unknown>;
const pairs = Object.keys(CASES);
let live: Bag;
let parent: ResourceState;
let beside: Record<string, unknown> = {};
async function drift(...flags: string[]): Promise<{ code: number; text: string }> {
  const original = process.stdout.write.bind(process.stdout);
  let stdout = '';
  lines.length = 0;
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdout += String(chunk);
    return true;
  }) as typeof process.stdout.write;
  const before = exitSpy.mock.calls.length;
  try {
    const cmd = createDriftCommand();
    cmd.exitOverride();
    await cmd.parseAsync(['TestStack', ...flags], { from: 'user' });
  } catch {
    // The command exits through the stubbed `process.exit`.
  } finally {
    process.stdout.write = original;
  }
  const calls = exitSpy.mock.calls.slice(before);
  return { code: Number(calls.at(-1)?.[0] ?? 0), text: `${stdout}\n${lines.join('\n')}` };
}


let exitSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.clearAllMocks();
  beside = {};
  saveState.mockResolvedValue('"2"');
  listStacks.mockResolvedValue(['TestStack', 'Theirs'].map((stackName) => ({ stackName, region: 'us-east-1' })));
  mockGetState.mockImplementation(async (name: string) => {
    if (name === 'Theirs') throw new Error('denied');
    const state = { version: 18, stackName: name, region: 'us-east-1', resources: { ...beside, Parent: parent }, outputs: {}, lastModified: 0 };
    return { state: structuredClone(state) as unknown as StackState, etag: '"1"' };
  });
  providerOf.mockImplementation((type: string) => ({
    readCurrentState: async (_p: string, _l: string, _t: string, own: unknown) =>
      structuredClone(type === parent.resourceType ? live : own),
  }));
  exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
    throw new Error('__exit__');
  }) as never);
});
afterEach(() => {
  exitSpy.mockRestore();
});

const OLD = 'SECRET-OLD';
/** What the record knows of the key before the unreadable stack's member shows up in AWS. */
const RECORDS = ['nothing of it', 'another shape there', 'an older member', 'the member with another field', 'no baseline'] as const;

function setUp(pair: string, recorded: (typeof RECORDS)[number]) {
  const [, resourceType, key] = pair.split('|') as [string, string, string];
  const c = CASES[pair]!;
  const secret = c.secret ?? 'SECRET-VALUE';
  const old = c.oldSecret ?? OLD;
  const whole = c.stranger === undefined;
  const bag = (...members: unknown[]): Bag =>
    whole ? (members.length > 0 ? put(key, members[0]) : {}) : put(key, [c.stranger, ...members]);
  const more = (member: unknown): unknown =>
    typeof member === 'object' && member !== null && !Array.isArray(member) ? { ...member, Extra: 'x' } : c.live(old);
  const before = {
    'nothing of it': bag(),
    'another shape there': { [key.split('.')[0]!]: 'x' },
    'an older member': bag(c.live(old)),
    'the member with another field': bag(more(c.live(secret))),
  }[recorded as 'nothing of it'];
  live = { Other: 'live', ...bag(c.live(secret)) };
  parent = {
    physicalId: c.parentId ?? PARENT,
    resourceType,
    properties: { Other: 'declared', ...c.parentProperties },
    ...(before && { observedProperties: { Other: 'recorded', ...before } }),
    attributes: {},
    dependencies: [],
  } as unknown as ResourceState;
  return { key, secret, old };
}

describe.each(RECORDS)('a member of an unreadable stack, when the record holds %s', (recorded) => {
  it.each(pairs)('is printed by no output: %s', async (pair) => {
    const { secret, old } = setUp(pair, recorded);
    for (const flags of [[], ['--json'], ['--accept', '--dry-run'], ['--revert', '--dry-run']]) {
      const { text } = await drift(...flags);
      expect(text, flags.join(' ')).toContain('Other');
      expect(text, flags.join(' ')).not.toContain(secret);
      expect(text, flags.join(' ')).not.toContain(old);
    }
  });

  it.each(pairs)('is stored by no --accept: %s', async (pair) => {
    const { secret } = setUp(pair, recorded);
    await drift('--accept', '--yes');
    if (recorded !== 'the member with another field') {
      expect(JSON.stringify(saveState.mock.calls)).not.toContain(secret);
    }
    // A baseline started now would hide whatever AWS lost beside the member.
    if (recorded === 'no baseline') expect(saveState).not.toHaveBeenCalled();
  });
});

it.each(pairs)('--accept starts no baseline beside a record that may name another parent: %s', async (pair) => {
  const { secret } = setUp(pair, 'no baseline');
  const { stranger } = CASES[pair]!;
  if (stranger !== undefined) Object.assign(parent.properties, put(pair.split('|')[2]!, [stranger]));
  beside = { Hidden: withHiddenParent(pair) };
  const { text } = await drift('--accept', '--yes');
  expect(text).toContain("not accepting 'Other'");
  expect(JSON.stringify(saveState.mock.calls)).not.toContain(secret);
  expect(text).not.toContain(secret);
});

it('is reported as withheld on most keys, so the tests above compare something', async () => {
  let withheld = 0;
  for (const pair of pairs) {
    setUp(pair, 'an older member');
    if ((await drift()).text.includes('<withheld')) withheld++;
  }
  expect(withheld).toBeGreaterThan(pairs.length / 2);
});

it.each([
  ['a group', 'AWS::EC2::SecurityGroupIngress|AWS::EC2::SecurityGroup|SecurityGroupIngress'],
  ['a role', 'AWS::IAM::Policy|AWS::IAM::Role|Policies'],
])('%s keeps reporting a declared member AWS lost after --accept', async (_label, pair) => {
  const { key, secret } = setUp(pair, 'no baseline');
  const c = CASES[pair]!;
  parent.properties = put(key, [c.stranger]);
  live = put(key, [c.live(secret)]);
  const { text } = await drift('--accept', '--yes');
  expect(text).toContain(`not accepting '${key}'`);
  expect(text).toContain('Theirs could not be read');
  expect(saveState).not.toHaveBeenCalled();
  expect((await drift()).code).toBe(1);
});
