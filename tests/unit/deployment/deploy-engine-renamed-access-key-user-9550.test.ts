/**
 * go-to-k/cdkd#9550: renaming an IAM user certainly replaces its access key, so the deploy has a
 * new secret to hand to the key's readers and must not be refused at its plan. Every other change
 * around the user keeps the refusal, and no change ever sends the mask.
 *
 * Real `DiffCalculator`, `DagBuilder` and resolver; only the providers are doubles.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import { deployRefusalWarnings } from '../../../src/cli/commands/diff-recursive/refusals.js';
import { withSkipPrefix } from '../../../src/provisioning/resource-name.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, ResourceState, StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';

vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});

const renderer = {
  start: vi.fn(),
  stop: vi.fn(),
  addTask: vi.fn(),
  removeTask: vi.fn(),
  updateTaskLabel: vi.fn(),
  printAbove: (write: () => void) => write(),
};
vi.mock('../../../src/utils/live-renderer.js', () => ({ getLiveRenderer: () => renderer }));

vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('./_inert-cloudformation-client.js')).withInertCloudFormationClient(importOriginal)
);

vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));

const STACK = 'renamed-user-stack';
const REGION = 'us-east-1';
const NEW_SECRET = 'rotatedSecretValueEXAMPLEonlyForTests0001';
const OLD_KEY = 'AKIAOLDEXAMPLE';
const NEW_KEY = 'AKIANEWEXAMPLE';
const USER = 'AWS::IAM::User';
const KEY = 'AWS::IAM::AccessKey';
const SECRET = 'AWS::SecretsManager::Secret';
const PARAM = 'AWS::SSM::Parameter';
const SECRET_READ = { 'Fn::GetAtt': ['Key', 'SecretAccessKey'] };
const userArn = (name: string): string => `arn:aws:iam::123456789012:user/${name}`;

type Props = Record<string, unknown>;

const rec = (
  physicalId: string,
  resourceType: string,
  properties: Props,
  dependencies: string[],
  extra: Partial<ResourceState> = {}
): ResourceState =>
  ({
    physicalId,
    resourceType,
    properties,
    attributes: {},
    dependencies,
    provisionedBy: 'sdk',
    ...extra,
  }) as ResourceState;

interface Case {
  /** The user as recorded; `ci-user-a` by default. */
  userRecord?: ResourceState;
  user?: Props;
  key?: Props;
  secret?: Props;
  /** Resources added to, or replacing one of, the template's. */
  extra?: CloudFormationTemplate['Resources'];
  extraRecords?: Record<string, ResourceState>;
  keyRecord?: Partial<ResourceState>;
  template?: Partial<CloudFormationTemplate>;
  options?: Record<string, unknown>;
  /** The prefix mode the command runs in; not set by default. */
  skipPrefix?: boolean;
  userRoute?: 'sdk' | 'cc-api';
}

function templateOf(c: Case): CloudFormationTemplate {
  return {
    ...c.template,
    Resources: {
      User: { Type: USER, Properties: c.user ?? { UserName: 'ci-user-a' } },
      Key: { Type: KEY, Properties: c.key ?? { UserName: { Ref: 'User' } } },
      Secret: { Type: SECRET, Properties: c.secret ?? { Name: 'k', SecretString: SECRET_READ } },
      ...c.extra,
    },
  };
}

function stateOf(c: Case): StackState {
  return {
    version: STATE_SCHEMA_VERSION_CURRENT,
    region: REGION,
    stackName: STACK,
    resources: {
      User:
        c.userRecord ??
        rec('ci-user-a', USER, { UserName: 'ci-user-a' }, [], {
          attributes: { Arn: userArn('ci-user-a') },
        }),
      Key: rec(OLD_KEY, KEY, { UserName: 'ci-user-a' }, ['User'], {
        attributes: { SecretAccessKey: '***', Id: OLD_KEY },
        noEchoAttributeNames: ['SecretAccessKey'],
        ...c.keyRecord,
      }),
      Secret: rec('arn:secret', SECRET, { Name: 'k', SecretString: '***' }, ['Key']),
      ...c.extraRecords,
    },
    outputs: {},
    lastModified: 0,
  };
}

const inMode = <T>(c: Case, fn: () => Promise<T>): Promise<T> =>
  c.skipPrefix === undefined ? fn() : withSkipPrefix(c.skipPrefix, fn);

type Verb = 'create' | 'update' | 'delete' | 'getAttribute';
type Provider = Record<Verb, ReturnType<typeof vi.fn>>;

describe('DeployEngine - an access key whose user is renamed (go-to-k/cdkd#9550)', () => {
  let sdk: Provider;
  let createdUserId: (declared: unknown) => string;

  beforeEach(() => {
    vi.restoreAllMocks();
    createdUserId = (declared) => String(declared ?? 'generated-user');
    sdk = {
      create: vi.fn((logicalId: string, type: string, props: Props) => {
        if (type === USER) {
          const id = createdUserId(props['UserName']);
          return Promise.resolve({ physicalId: id, attributes: { Arn: userArn(id) } });
        }
        if (type === KEY) {
          return Promise.resolve({
            physicalId: NEW_KEY,
            attributes: { SecretAccessKey: NEW_SECRET, Id: NEW_KEY },
            noEchoAttributeNames: ['SecretAccessKey'],
          });
        }
        return Promise.resolve({ physicalId: `${logicalId}-new`, attributes: {} });
      }),
      update: vi.fn((_logicalId: string, physicalId: string) =>
        Promise.resolve({ physicalId, wasReplaced: false })
      ),
      delete: vi.fn().mockResolvedValue(undefined),
      getAttribute: vi.fn(),
    };
  });

  async function deploy(c: Case): Promise<{ error: unknown; changes: Map<string, ResourceChange> }> {
    const stateBackend = {
      getState: vi.fn().mockResolvedValue({ state: stateOf(c), etag: 'etag-old' }),
      saveState: vi.fn().mockResolvedValue('etag-new'),
      appendRollbackJournalSegment: vi.fn().mockResolvedValue(undefined),
      deleteRollbackJournal: vi.fn().mockResolvedValue(undefined),
      loadRollbackJournal: vi.fn().mockResolvedValue(null),
      purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
      rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
      warmConnections: vi.fn().mockResolvedValue(undefined),
      markRollbackJournalSuperseded: vi.fn().mockResolvedValue(undefined),
      popRollbackJournalSegment: vi.fn().mockResolvedValue(0),
    };
    const spy = vi.spyOn(DiffCalculator.prototype, 'calculateDiff');
    const engine = new DeployEngine(
      stateBackend as never,
      {
        acquireLockWithRetry: vi.fn().mockResolvedValue(true),
        releaseLock: vi.fn().mockResolvedValue(undefined),
      } as never,
      new DagBuilder(),
      new DiffCalculator(),
      {
        getProvider: vi.fn().mockReturnValue(sdk),
        getProviderFor: vi.fn(({ resourceType }: { resourceType: string }) => ({
          provider: sdk,
          provisionedBy: resourceType === USER ? (c.userRoute ?? 'sdk') : 'sdk',
        })),
        getRegisteredTypes: vi.fn().mockReturnValue([]),
        validateResourceTypes: vi.fn(),
        validateResourceProperties: vi.fn(),
        ccRouteUnavailableReason: vi.fn().mockReturnValue(undefined),
      } as never,
      { dryRun: false, noRollback: true, forceStatefulRecreation: true, ...c.options } as never,
      REGION,
      {
        updateForStack: vi.fn().mockResolvedValue(undefined),
        prefetch: vi.fn().mockResolvedValue(undefined),
        lookup: vi.fn().mockResolvedValue(null),
        loadCount: 1,
        patchEntry: vi.fn().mockResolvedValue(undefined),
      } as never
    );
    const error = await inMode(c, () => engine.deploy(STACK, templateOf(c))).then(
      () => undefined,
      (e: unknown) => e
    );
    for (const [, , state] of stateBackend.saveState.mock.calls) {
      expect(JSON.stringify(state)).not.toContain(NEW_SECRET);
    }
    const changes = (await spy.mock.results[0]!.value) as Map<string, ResourceChange>;
    return { error, changes };
  }

  const codes = (error: unknown): unknown[] => {
    const out: unknown[] = [];
    for (let e = error; e instanceof Error; e = e.cause) out.push((e as { code?: unknown }).code);
    return out;
  };
  const calls = (verb: Verb): unknown[] => sdk[verb].mock.calls.map((c) => c[0]);
  const updatesOf = (id: string): Props[] =>
    sdk.update.mock.calls.filter((c) => c[0] === id).map((c) => c[3] as Props);
  const expectMaskNeverSent = (): void => {
    const desired = [
      ...sdk.create.mock.calls.map((c) => c[2] as unknown),
      ...sdk.update.mock.calls.map((c) => c[3] as unknown),
    ];
    expect(JSON.stringify(desired)).not.toContain('***');
  };
  const warningsOf = async (c: Case, changes: Map<string, ResourceChange>): Promise<string> =>
    (
      await inMode(c, () => deployRefusalWarnings(changes, stateOf(c).resources, {
        template: templateOf(c),
        stackName: STACK,
        ccRouteUnavailableReason: undefined,
        conditionSettled: () => true,
        stackRegion: REGION,
        createRouteOf: ({ resourceType }) => ({
          provisionedBy: resourceType === USER ? (c.userRoute ?? 'sdk') : 'sdk',
        }),
      }))
    ).join('\n');

  const RENAMED: Props = { UserName: 'ci-user-b' };
  /** Declared `ci-user`, made by a deploy that adds the stack prefix. */
  const PREFIXED_USER: Case = {
    userRecord: rec(`${STACK}-ci-user`, USER, { UserName: 'ci-user' }, []),
    keyRecord: { properties: { UserName: `${STACK}-ci-user` } },
  };
  const UNAVAILABLE = 'CREATE_ONLY_CREDENTIAL_UNAVAILABLE';
  const CREDENTIAL_TEXT = 'needs a credential AWS returns only when it is created';

  it('replaces the user and the key, and hands the reader the new key', async () => {
    const c: Case = { user: RENAMED };
    const { error, changes } = await deploy(c);
    expect(error).toBeUndefined();
    expect(calls('create')).toEqual(['User', 'Key']);
    expect(updatesOf('Secret').map((props) => props['SecretString'])).toEqual([NEW_SECRET]);
    // The old key must go before its user: IAM refuses to delete a user that has one.
    expect(sdk.delete.mock.calls.map((call) => [call[0], call[1]])).toEqual([
      ['Key', OLD_KEY],
      ['User', 'ci-user-a'],
    ]);
    expectMaskNeverSent();
    // The plan row that hides the proof, and the `cdkd diff` that reads the same plan.
    expect(changes.get('Key')?.propertyChanges).toEqual([
      expect.objectContaining({ path: 'UserName', replacementPropagated: true }),
    ]);
    expect(await warningsOf(c, changes)).not.toContain(CREDENTIAL_TEXT);
  });

  it.each([
    ['adds a leading prefix', 'prod-ci-user-a'],
    ['adds a prefix with no hyphen', 'myci-user-a'],
    ['drops a leading prefix', 'user-a'],
    ['adds the stack prefix', `${STACK}-ci-user-a`],
  ])('replaces the key when the rename %s', async (_label, name) => {
    const c: Case = { user: { UserName: name } };
    const { error, changes } = await deploy(c);
    expect(error).toBeUndefined();
    expect(updatesOf('Secret').map((props) => props['SecretString'])).toEqual([NEW_SECRET]);
    expect(await warningsOf(c, changes)).not.toContain(CREDENTIAL_TEXT);
  });

  it.each<[string, Case]>([
    [
      'drops the stack prefix in the default mode',
      {
        skipPrefix: true,
        userRecord: rec(`${STACK}-ci-user`, USER, { UserName: `${STACK}-ci-user` }, []),
        keyRecord: { properties: { UserName: `${STACK}-ci-user` } },
        user: { UserName: 'ci-user' },
      },
    ],
    [
      'spells out the stack prefix in the prefix mode, which adds another',
      { ...PREFIXED_USER, skipPrefix: false, user: { UserName: `${STACK}-ci-user` } },
    ],
  ])('replaces the key when the rename %s', async (_label, c) => {
    if (c.skipPrefix === false) createdUserId = (declared) => `${STACK}-${String(declared)}`;
    const { error, changes } = await deploy(c);
    expect(error).toBeUndefined();
    expect(calls('create')).toEqual(['User', 'Key']);
    expect(updatesOf('Secret').map((props) => props['SecretString'])).toEqual([NEW_SECRET]);
    expect(await warningsOf(c, changes)).not.toContain(CREDENTIAL_TEXT);
  });

  it('hands the new key to a reader that embeds it, and to one added by the same deploy', async () => {
    const { error } = await deploy({
      user: RENAMED,
      secret: { Name: 'k', SecretString: { 'Fn::Join': ['', ['{"k":"', SECRET_READ, '"}']] } },
      extra: { Late: { Type: PARAM, Properties: { Type: 'String', Value: SECRET_READ } } },
    });
    expect(error).toBeUndefined();
    expect(updatesOf('Secret').map((p) => p['SecretString'])).toEqual([`{"k":"${NEW_SECRET}"}`]);
    const late = sdk.create.mock.calls.find((c) => c[0] === 'Late')!;
    expect((late[2] as Props)['Value']).toBe(NEW_SECRET);
    expectMaskNeverSent();
  });

  it('allows the rename for a key recorded on the Cloud Control route', async () => {
    const { error } = await deploy({ user: RENAMED, keyRecord: { provisionedBy: 'cc-api' } });
    expect(error).toBeUndefined();
    expect(updatesOf('Secret').map((p) => p['SecretString'])).toEqual([NEW_SECRET]);
  });

  it('replaces the key when it moves to a user this deploy creates', async () => {
    const { error } = await deploy({
      key: { UserName: { Ref: 'User2' } },
      extra: { User2: { Type: USER, Properties: { UserName: 'ci-user-b' } } },
    });
    expect(error).toBeUndefined();
    expect(updatesOf('Secret').map((p) => p['SecretString'])).toEqual([NEW_SECRET]);
  });

  const refusedCases: Array<[string, Case]> = [
    ['the name is removed', { user: {} }],
    [
      'the name is added',
      { userRecord: rec('ci-user-a', USER, {}, [], {}), user: { UserName: 'ci-user-b' } },
    ],
    ['only the case of the name changes', { user: { UserName: 'CI-user-a' } }],
    [
      'only the stack prefix is dropped, and the create may put it back',
      {
        skipPrefix: false,
        userRecord: rec(`${STACK}-ci-user`, USER, { UserName: `${STACK}-ci-user` }, []),
        keyRecord: { properties: { UserName: `${STACK}-ci-user` } },
        user: { UserName: 'ci-user' },
      },
    ],
    [
      'the prefix mode is on and Cloud Control, which adds no prefix, creates the user',
      {
        ...PREFIXED_USER,
        skipPrefix: false,
        userRoute: 'cc-api',
        user: { UserName: `${STACK}-ci-user` },
      },
    ],
    ['the new name is longer than 63 characters', { user: { UserName: 'u'.repeat(64) } }],
    ['the name holds a character cdkd rewrites', { user: { UserName: 'ci_user_b' } }],
    [
      'the name comes from a parameter',
      {
        user: { UserName: { Ref: 'N' } },
        template: { Parameters: { N: { Type: 'String', Default: 'ci-user-b' } } },
      },
    ],
    ['the name is an intrinsic', { user: { UserName: { 'Fn::Sub': 'ci-user-b' } } }],
    [
      'the name rests on a condition',
      {
        user: { UserName: { 'Fn::If': ['C', 'ci-user-b', 'ci-user-c'] } },
        template: { Conditions: { C: { 'Fn::Equals': ['a', 'a'] } } },
      },
    ],
    [
      'the name reads another renamed resource (a chain of two)',
      {
        user: { UserName: { Ref: 'Role' } },
        extra: { Role: { Type: 'AWS::IAM::Role', Properties: { RoleName: 'ci-user-b' } } },
        extraRecords: { Role: rec('ci-user-a', 'AWS::IAM::Role', { RoleName: 'ci-user-a' }, []) },
      },
    ],
    [
      'the key reads the user through Fn::Sub',
      { user: RENAMED, key: { UserName: { 'Fn::Sub': '${User}' } } },
    ],
    [
      'the key reads the user through Fn::Join',
      { user: RENAMED, key: { UserName: { 'Fn::Join': ['', [{ Ref: 'User' }]] } } },
    ],
    [
      'the logical id held another type',
      {
        user: RENAMED,
        userRecord: rec('ci-user-a', 'AWS::IAM::Role', { RoleName: 'ci-user-a' }, []),
      },
    ],
  ];

  it.each(refusedCases)('still refuses, before any AWS write, when %s', async (_label, c) => {
    const { error, changes } = await deploy(c);
    expect(codes(error)).toContain(UNAVAILABLE);
    expect([...calls('create'), ...calls('update'), ...calls('delete')]).toEqual([]);
    expect(await warningsOf(c, changes)).toContain(CREDENTIAL_TEXT);
  });

  it('still refuses in the prefix mode when --recreate-via-cc-api creates the user', async () => {
    const { error } = await deploy({
      ...PREFIXED_USER,
      skipPrefix: false,
      user: { UserName: `${STACK}-ci-user` },
      options: {
        recreateTargets: {
          stackName: STACK,
          viaCcApi: new Set(['User']),
          viaSdkProvider: new Set<string>(),
        },
      },
    });
    expect(codes(error)).toContain(UNAVAILABLE);
    expect(calls('create')).toEqual([]);
  });

  it('still refuses a new reader when the user is recreated under the same name', async () => {
    const { error } = await deploy({
      extra: { Late: { Type: PARAM, Properties: { Type: 'String', Value: SECRET_READ } } },
      options: {
        recreateTargets: {
          stackName: STACK,
          viaCcApi: new Set<string>(),
          viaSdkProvider: new Set(['User']),
        },
      },
    });
    expect(codes(error)).toContain(UNAVAILABLE);
    expect(calls('create')).toEqual([]);
  });

  it.each<[string, Case, string]>([
    ['a Path change', { user: { UserName: 'ci-user-a', Path: '/x/' } }, 'User'],
    ['a Status change', { key: { UserName: { Ref: 'User' }, Status: 'Inactive' } }, 'Key'],
  ])('updates in place and leaves the reader alone on %s', async (_label, c, updated) => {
    const { error } = await deploy(c);
    expect(error).toBeUndefined();
    expect(calls('update')).toEqual([updated]);
    expect([...calls('create'), ...calls('delete')]).toEqual([]);
  });

  describe('when the key turns out not to be replaced', () => {
    beforeEach(() => {
      // The replaced user comes back under its old name, so the key resolves as recorded.
      createdUserId = () => 'ci-user-a';
    });
    const deployed = (c: Case) =>
      deploy({ ...c, user: RENAMED, options: { replace: true } });

    it('leaves an unchanged reader alone', async () => {
      const { error } = await deployed({});
      expect(error).toBeUndefined();
      expect(calls('create')).not.toContain('Key');
      expect(updatesOf('Secret')).toEqual([]);
    });

    it.each<[string, string, Case]>([
      [
        'a reader the deploy creates',
        'Late',
        { extra: { Late: { Type: PARAM, Properties: { Type: 'String', Value: SECRET_READ } } } },
      ],
      [
        'a reader whose value changes',
        'Secret',
        { secret: { Name: 'k', SecretString: { 'Fn::Join': ['', [SECRET_READ, '-x']] } } },
      ],
    ])('refuses %s instead of sending it the mask', async (_label, reader, c) => {
      const { error } = await deployed(c);
      const messages: string[] = [];
      for (let e = error; e instanceof Error; e = e.cause) messages.push(e.message);
      expect(messages.join('\n')).toContain(`Cannot resolve Key.SecretAccessKey for ${reader}`);
      expect(calls('create')).not.toContain('Key');
      expect(calls('create')).not.toContain(reader);
      expect(updatesOf(reader)).toEqual([]);
    });
  });
});
