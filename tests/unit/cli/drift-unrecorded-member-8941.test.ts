import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { REDACTED_SIBLING_SPECS } from '../../../src/provisioning/sibling-owned-members/redacted-siblings.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import { DECLARED_MEMBERS } from '../provisioning/_declared-member-cases.js';
import { withOmittedDefaults } from '../../../src/provisioning/sibling-owned-members/declared-values.js';
import { put } from '../provisioning/_redacted-sibling-cases.js';

/**
 * go-to-k/cdkd#8941: a member the template declares and the drift snapshot lacks, through the
 * command. No separate record is in the state, and only the last group has a secret.
 */

const off = vi.hoisted(() => ({ rule: false }));
vi.mock('../../../src/provisioning/sibling-owned-members/unrecorded-members.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/provisioning/sibling-owned-members/unrecorded-members.js')>();
  const without: typeof actual.withoutUnrecordedMembers = (type, baseline, aws, properties) =>
    off.rule ? aws : actual.withoutUnrecordedMembers(type, baseline, aws, properties);
  const keys: typeof actual.unrecordedSecretKeys = (...args) => (off.rule ? [] : actual.unrecordedSecretKeys(...args));
  return { ...actual, withoutUnrecordedMembers: without, unrecordedSecretKeys: keys };
});
vi.mock('../../../src/cli/commands/drift/revert-verify.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/cli/commands/drift/revert-verify.js')>();
  const verify: typeof actual.verifyRevertedStack = (stack, region, reverted, redetect, logger) =>
    actual.verifyRevertedStack(stack, region, reverted, redetect, logger, []);
  return { ...actual, verifyRevertedStack: verify };
});
const lines = vi.hoisted((): string[] => []);
const saveState = vi.hoisted(() => vi.fn());
const secretsManager = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock('../../../src/utils/logger.js', () => {
  const log = (...args: unknown[]): void => void lines.push(args.map(String).join(' '));
  const logger = { setLevel: () => {}, getLevel: () => 'info', debug: log, info: log, warn: log, error: log };
  return { reserveStdoutForPayload: () => {}, getLogger: () => ({ ...logger, child: () => logger }) };
});
vi.mock('../../../src/cli/config-loader.js', () => ({
  resolveStateBucketWithDefault: vi.fn(async () => 'test-bucket'),
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(() => ({ s3: {}, secretsManager, destroy: vi.fn() })),
  setAwsClients: vi.fn(),
  runWithStackAwsClients: (_clients: unknown, fn: () => unknown) => fn(),
  getAwsClients: () => ({ secretsManager }),
}));
const mockGetState = vi.hoisted(() => vi.fn());
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    getState: mockGetState,
    listStacks: vi.fn(async () => [{ stackName: 'TestStack', region: 'us-east-1' }]),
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
const provider = vi.hoisted(() => ({ readCurrentState: vi.fn(), update: vi.fn() }));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
    getProvider: () => provider,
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
const c = DECLARED_MEMBERS;
const SECRET = 'SECRET-VALUE';
const FAILING = '{{resolve:secretsmanager:gone:SecretString}}';
const REFERENCE = '{{resolve:secretsmanager:s:SecretString}}';
let live: Bag;
let others: Record<string, Partial<ResourceState>>;
let exitSpy: ReturnType<typeof vi.spyOn>;

function use(
  type: string,
  properties: Bag,
  observedProperties: Bag,
  aws: Bag,
  siblings: Record<string, Partial<ResourceState>> = {}
): void {
  live = aws;
  others = siblings;
  const parent = { physicalId: 'parent-1', resourceType: type, properties, observedProperties, attributes: {} };
  const state = {
    version: 18,
    stackName: 'TestStack',
    region: 'us-east-1',
    resources: { Parent: parent, ...siblings } as unknown as StackState['resources'],
    outputs: {},
    lastModified: 0,
  } as StackState;
  mockGetState.mockImplementation(async () => ({ state: structuredClone(state), etag: '"e"' }));
}

async function run(...flags: string[]): Promise<{ code: number; text: string; stdout: string }> {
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
  const code = Number(exitSpy.mock.calls.slice(before).at(-1)?.[0] ?? 0);
  return { code, stdout, text: `${stdout}\n${lines.join('\n')}` };
}

const asText = (list: unknown[]): string[] =>
  list.map((v) => JSON.stringify(v, (_k, x: unknown) => (typeof x === 'number' ? String(x) : x)));
/** A revert fills in the AWS default of a field the declaration omits. */
const filled = (key: string, member: unknown): unknown => {
  const spec = REDACTED_SIBLING_SPECS.find((s) => s.key === key && s.fields !== undefined && !s.scalarMembers);
  return spec === undefined ? member : withOmittedDefaults(spec, member as Bag);
};
const sentAt = (key: string): unknown =>
  key.split('.').reduce<unknown>((v, k) => (v as Bag)[k], provider.update.mock.calls[0]![3]);

beforeEach(() => {
  off.rule = false;
  provider.readCurrentState.mockImplementation(async (physicalId: string) =>
    structuredClone(Object.values(others).find((o) => o.physicalId === physicalId)?.properties ?? live)
  );
  provider.update.mockReset().mockImplementation(async (_l: string, physicalId: string, _t: string, sent: Bag) => {
    live = structuredClone(sent);
    return { physicalId, wasReplaced: false, attributes: {} };
  });
  saveState.mockReset().mockResolvedValue('"e2"');
  secretsManager.send.mockReset().mockResolvedValue({ SecretString: SECRET });
  exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
    throw new Error('__exit__');
  }) as never);
});
afterEach(() => {
  exitSpy.mockRestore();
});

it('covers every key whose members two records can name', () => {
  const keys = REDACTED_SIBLING_SPECS.filter((s) => s.fields !== undefined || s.statementId !== undefined).map(
    (s) => `${s.parent}|${s.key}`
  );
  expect(Object.values(c).map((x) => `${x.type}|${x.key.replace('.Statement', '')}`).sort()).toEqual(
    [...new Set(keys)].sort()
  );
});

describe.each(Object.entries(c))('%s', (_name, x) => {
  const snapshots: Array<[string, unknown[]]> = [
    ['empty', []],
    ['holding another member', [x.beside]],
  ];

  describe.each(snapshots)('a snapshot %s', (_label, recorded) => {
    const declared = put(x.key, [x.declared, ...recorded]);
    const snapshot = put(x.key, recorded);

    it('reports nothing where AWS holds the declared member', async () => {
      use(x.type, declared, snapshot, put(x.key, [x.aws, ...recorded]));
      expect((await run()).code).toBe(0);
      const { code, stdout } = await run('--json');
      expect(code).toBe(0);
      expect(stdout).not.toContain('"changes": [\n        {');
    });

    it.runIf(x.changed)('reports another value, and a revert sends the declared one', async () => {
      use(x.type, declared, snapshot, put(x.key, [x.changed, ...recorded]));
      for (const flags of [[], ['--json']]) {
        const { code, stdout } = await run(...flags);
        expect(code).toBe(1);
        expect(stdout).toContain(x.key.split('.')[0]);
      }
      expect((await run('--revert', '--dry-run')).text).toContain('sends as declared');
      await run('--revert', '--yes');
      expect(provider.update).toHaveBeenCalledTimes(1);
      const sent = sentAt(x.key) as unknown[];
      expect(sent).toHaveLength(recorded.length + 1);
      // The revert spells a scalar as AWS returns it.
      expect(asText(sent)).toEqual(expect.arrayContaining(asText([filled(x.key, x.declared), ...recorded])));
      expect((await run()).code).toBe(0);
    });

    it('reports the same as without the rule in every other case', async () => {
      const lives: unknown[][] = [
        recorded,
        [],
        [...(x.changed ? [x.changed] : []), ...recorded],
        [x.beside],
        [x.aws, x.beside, { Sid: 'X', PolicyName: 'X', LifecycleHookName: 'X', Name: 'X' }],
      ];
      for (const [i, members] of lives.entries()) {
        for (const properties of [declared, put(x.key, recorded), {}]) {
          // The members AWS holds as declared are the rows the rule leaves out.
          const isEqual = members.includes(x.aws) && properties === declared;
          if (isEqual) continue;
          use(x.type, properties, snapshot, put(x.key, members));
          const results = [];
          for (const rule of [true, false]) {
            off.rule = rule;
            results.push(await run(), await run('--json'));
          }
          expect(results.slice(0, 2), `case ${i}`).toEqual(results.slice(2));
        }
      }
    });

    describe.runIf(x.secret)('a declared secret', () => {
      const secret = x.secret!;
      it.each(['***', REFERENCE, 'x-{{resolve:other:s}}', FAILING])('is reported without its value (state holds %s)', async (hidden) => {
        const aws = put(x.key, [secret('LIVE-VALUE'), ...recorded]);
        use(x.type, put(x.key, [secret(hidden), ...recorded]), snapshot, aws);
        for (const flags of [[], ['--json'], ['--accept', '--yes'], ['--accept', '--dry-run']]) {
          const { code, text } = await run(...flags);
          expect(text).not.toContain('LIVE-VALUE');
          expect(text).not.toContain(SECRET);
          if (!flags.includes('--accept')) {
            expect(code).toBe(1);
            expect(text).toMatch(/\*\*\*|<withheld: the template declares a secret for it>/);
          } else expect(text).toContain('cdkd state refresh-observed');
        }
        expect(JSON.stringify(saveState.mock.calls)).not.toContain('LIVE-VALUE');
      });

      it('goes out resolved in a revert', async () => {
        const aws = put(x.key, [secret('LIVE-VALUE'), ...recorded]);
        use(x.type, put(x.key, [secret(REFERENCE), ...recorded]), snapshot, aws);
        const { text } = await run('--revert', '--yes');
        const sent = sentAt(x.key) as unknown[];
        // A secret that names the member itself does not name the one AWS holds.
        const isIdentity = x.key === 'Subscription';
        expect(sent).toHaveLength(recorded.length + (isIdentity ? 0 : 1));
        if (!isIdentity) expect(sent).toContainEqual(filled(x.key, secret(SECRET)));
        expect(text).not.toContain(SECRET);
        expect(JSON.stringify(saveState.mock.calls)).not.toContain(SECRET);
      });

      it('is refused by a revert that cannot resolve it', async () => {
        const aws = put(x.key, [secret('LIVE-VALUE'), ...recorded]);
        use(x.type, put(x.key, [secret('***'), ...recorded]), snapshot, aws);
        const { code, text } = await run('--revert', '--yes');
        if (provider.update.mock.calls.length > 0) expect(sentAt(x.key)).toEqual([secret('LIVE-VALUE'), ...recorded]);
        expect(code).toBe(2);
        expect(text).toContain('with a secret value that could not be resolved');
        expect(text).not.toContain('LIVE-VALUE');
      });
    });
  });
});

it('sends a policy recorded as text as text, and takes a statement without a list', async () => {
  const x = c['event bus']!;
  const policy = (Statement: unknown): Bag => ({ Policy: JSON.stringify({ Statement }) });
  const declared = { Policy: { Statement: x.declared } };
  use(x.type, declared, policy([]), policy([x.aws]));
  expect((await run()).code).toBe(0);
  use(x.type, declared, policy([x.beside]), policy([x.changed, x.beside]));
  await run('--revert', '--yes');
  expect(provider.update.mock.calls[0]![3]).toEqual(policy([x.beside, x.declared]));
});

const ASG = 'AWS::AutoScaling::AutoScalingGroup';
const HOOKS = 'LifecycleHookSpecificationList';
const hook = (more: Bag): Bag => ({ LifecycleHookName: 'h', LifecycleTransition: 'launch', ...more });

it.each([
  ['the defaults of what the template omits', hook({}), { HeartbeatTimeout: 3600, DefaultResult: 'ABANDON' }],
  ['what the template declares', hook({ HeartbeatTimeout: 60 }), { HeartbeatTimeout: 60, DefaultResult: 'ABANDON' }],
])('replaces a hook re-created outside with %s', async (_label, declared, expected) => {
  use(ASG, { [HOOKS]: [declared] }, { [HOOKS]: [] }, { [HOOKS]: [hook({ HeartbeatTimeout: 90, DefaultResult: 'CONTINUE' })] });
  await run('--revert', '--yes');
  expect(sentAt(HOOKS)).toEqual([hook(expected)]);
  expect((await run()).code).toBe(0);
});

it('does not say it sends a member a separate record owns, which the revert leaves as it is', async () => {
  const policy = (Action: string): Bag => ({
    PolicyName: 'P',
    PolicyDocument: { Statement: [{ Effect: 'Allow', Action, Resource: '*' }] },
  });
  const own = { resourceType: 'AWS::IAM::RolePolicy', physicalId: 'P', attributes: {}, properties: { RoleName: 'parent-1', ...policy('sqs:*') } };
  const [declared, snapshot] = [{ Description: 'd', Policies: [policy('s3:*')] }, { Description: 'd', Policies: [] }];
  const aws = { Description: 'outside', Policies: [policy('sqs:*')] };
  use('AWS::IAM::Role', declared, snapshot, aws, { Own: own });
  expect((await run('--revert', '--dry-run')).text).not.toContain('sends as declared');
  await run('--revert', '--yes');
  expect(sentAt('Policies')).toEqual([policy('sqs:*')]);
  use('AWS::IAM::Role', declared, snapshot, aws);
  expect((await run('--revert', '--dry-run')).text).toContain('sends as declared');
});

it('withholds a declared hook another record with a hidden name may hold a secret of', async () => {
  const other = {
    resourceType: 'AWS::AutoScaling::LifecycleHook',
    physicalId: 'x',
    attributes: {},
    properties: { AutoScalingGroupName: 'parent-1', LifecycleHookName: '***', LifecycleTransition: 'launch', NotificationMetadata: '***' },
  };
  const declared = hook({ NotificationMetadata: 'mine', DefaultResult: 'CONTINUE' });
  const live = (NotificationMetadata: string) => ({
    Cooldown: '2',
    [HOOKS]: [hook({ NotificationMetadata, DefaultResult: 'CONTINUE' })],
  });
  const own = { Cooldown: '1', [HOOKS]: [declared] };
  use(ASG, own, own, live('LIVE-VALUE'), { Other: other });
  for (const flags of [[], ['--json'], ['--accept', '--yes'], ['--revert', '--yes']]) {
    expect((await run(...flags)).text, flags.join()).not.toContain('LIVE-VALUE');
  }
  expect(JSON.stringify(saveState.mock.calls)).not.toContain('LIVE-VALUE');
  for (const call of provider.update.mock.calls) {
    expect((call[3] as Bag)[HOOKS]).toEqual(live('LIVE-VALUE')[HOOKS]);
  }
  // As declared, the hook is this resource's own, and compared.
  use(ASG, { [HOOKS]: [declared] }, { [HOOKS]: [declared] }, { [HOOKS]: [{ ...declared, DefaultResult: 'ABANDON' }] }, { Other: other });
  expect((await run()).code).toBe(1);
});
